import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { localizePlugin } from '../utils/localizePlugin';
import {
  configUiSafeConfig,
  isPlainObject,
  missingRequiredConfig,
  sparseSessionOverride,
} from '../utils/pluginConfigRules';
import { coerceFieldInput, emptyForField, fillClearedFields, seedForField } from '../utils/pluginConfigForm';
import { useQueryClient } from '@tanstack/react-query';
import {
  Puzzle,
  Power,
  PowerOff,
  Settings,
  CheckCircle,
  AlertCircle,
  Loader2,
  RefreshCw,
  Cpu,
  Database,
  Server,
  Shield,
  Zap,
  Upload,
  Trash2,
  Globe,
  Download,
  Plus,
  Search,
  ArrowUpCircle,
} from 'lucide-react';
import { pluginsApi } from '../services/api';
import type { Plugin, CatalogPlugin, PluginConfigField } from '../services/api';
import { hardenConfigUiHtml } from '../utils/pluginFrameSecurity';
import { onTabListKeyDown } from '../utils/tabKeys';
import { wordReadError, wordRequestError } from '../utils/timeoutText';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { useTheme } from '../hooks/useTheme';
import { usePluginsQuery, useSessionsQuery, queryKeys } from '../hooks/queries';
import { useDeniedPermissions } from '../hooks/useRole';
import { PageHeader } from '../components/PageHeader';
import { Modal } from '../components/Modal';
import { useToast } from '../hooks/useToast';
import { PluginInstances } from '../components/PluginInstances';
import './Plugins.css';

type PluginType = 'engine' | 'storage' | 'queue' | 'auth' | 'extension';

const pluginTypeIcons: Record<PluginType, typeof Puzzle> = {
  engine: Cpu,
  storage: Database,
  queue: Server,
  auth: Shield,
  extension: Zap,
};

/**
 * Renders one config field from a plugin's schema and reports edits via `onChange`. Recurses for
 * nested objects and array-of-rows. Module-scope (stable identity) so inputs keep focus across
 * keystrokes. The secret redact/restore round-trip lives server-side (PUT /plugins/:id/config).
 */
function ConfigField({
  field,
  label,
  value,
  onChange,
}: {
  field: PluginConfigField;
  label: string;
  value: unknown;
  onChange: (next: unknown) => void;
}) {
  const { t } = useTranslation();
  // Per-instance id: ConfigField renders once per schema property (and recurses), so a hardcoded
  // id would collide on any schema with two boolean fields - the second label would toggle the
  // first checkbox. useId is stable across re-renders and unique per instance.
  const fieldId = React.useId();
  const desc = field.description ? <small>{field.description}</small> : null;
  // Bound to the control it names. The boolean branch below builds its own pair because its caption
  // and its checkbox sit in different containers.
  const labelEl = (
    <label htmlFor={fieldId}>
      {label}
      {field.required && <span className="required-mark"> *</span>}
    </label>
  );
  // An array renders one control PER ROW, so there is no single input for a label to point at; a
  // `<label>` here would be an orphan that names nothing. It is a caption, so it is marked up as one.
  const captionEl = (
    <span className="config-array-label">
      {label}
      {field.required && <span className="required-mark"> *</span>}
    </span>
  );

  if (field.type === 'boolean') {
    return (
      <div className="form-group toggle-group">
        <div className="toggle-info">
          <label htmlFor={fieldId}>{label}</label>
          {desc}
        </div>
        <label className="toggle-switch">
          <input id={fieldId} type="checkbox" checked={Boolean(value)} onChange={e => onChange(e.target.checked)} />
          <span className="toggle-slider"></span>
        </label>
      </div>
    );
  }

  if (field.enum && field.enum.length > 0) {
    const options = field.enum.includes(value) ? field.enum : [value, ...field.enum];
    return (
      <div className="form-group">
        {labelEl}
        <select
          id={fieldId}
          value={String(value ?? '')}
          // Restore the option's original type (e.g. a number/boolean enum), not the raw string value.
          onChange={e => onChange(options[e.target.selectedIndex])}
        >
          {options.map((opt, index) => (
            <option key={index} value={String(opt ?? '')}>
              {String(opt ?? '')}
            </option>
          ))}
        </select>
        {desc}
      </div>
    );
  }

  if (field.type === 'object') {
    const obj = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
    const props = field.properties ?? {};
    return (
      <fieldset className="config-fieldset">
        <legend>{label}</legend>
        {desc}
        {Object.entries(props).map(([k, sub]) => (
          <ConfigField
            key={k}
            field={sub}
            label={sub.title || k}
            value={obj[k]}
            onChange={v => onChange({ ...obj, [k]: v })}
          />
        ))}
      </fieldset>
    );
  }

  if (field.type === 'array') {
    const rows = Array.isArray(value) ? value : [];
    const item = field.items;
    if (!item) {
      // No element schema declared — nothing to render safely (don't fall through to a text input
      // that would stringify the array to "[object Object]"/"" and corrupt it).
      return (
        <div className="config-array">
          {captionEl}
          {desc}
        </div>
      );
    }
    return (
      <div className="config-array">
        {captionEl}
        {desc}
        {rows.map((row, i) => (
          <div className="config-array-row" key={i}>
            <div className="config-array-row-body">
              <ConfigField
                field={item}
                label={`#${i + 1}`}
                value={row}
                onChange={v => onChange(rows.map((r, j) => (j === i ? v : r)))}
              />
            </div>
            <button
              type="button"
              className="config-array-remove"
              title={t('common.delete')}
              aria-label={t('common.delete')}
              onClick={() => onChange(rows.filter((_, j) => j !== i))}
            >
              <Trash2 size={14} />
            </button>
          </div>
        ))}
        <button type="button" className="config-array-add" onClick={() => onChange([...rows, emptyForField(item)])}>
          <Plus size={14} /> {t('plugins.config.addItem')}
        </button>
      </div>
    );
  }

  if (field.type === 'textarea') {
    return (
      <div className="form-group">
        {labelEl}
        <textarea
          id={fieldId}
          value={value === undefined || value === null ? '' : String(value)}
          placeholder={field.default !== undefined ? String(field.default) : undefined}
          required={field.required}
          minLength={field.min}
          maxLength={field.max}
          rows={4}
          onChange={e => onChange(coerceFieldInput(field, e.target.value))}
        />
        {desc}
      </div>
    );
  }

  const inputType = field.type === 'number' ? 'number' : field.secret ? 'password' : 'text';
  return (
    <div className="form-group">
      {labelEl}
      <input
        id={fieldId}
        type={inputType}
        value={value === undefined || value === null ? '' : String(value)}
        placeholder={field.default !== undefined ? String(field.default) : undefined}
        autoComplete={field.secret ? 'new-password' : undefined}
        required={field.required}
        min={field.type === 'number' ? field.min : undefined}
        max={field.type === 'number' ? field.max : undefined}
        // min/max are value bounds only; without step="any" the default step of 1 rejects 0.7.
        step={field.type === 'number' ? 'any' : undefined}
        minLength={field.type !== 'number' ? field.min : undefined}
        maxLength={field.type !== 'number' ? field.max : undefined}
        // A stored secret reads back as the mask '***', which no pattern describes: it is only checked once typed over.
        pattern={field.type !== 'number' && !(field.secret && value === '***') ? field.pattern : undefined}
        onChange={e => onChange(coerceFieldInput(field, e.target.value))}
      />
      {desc}
    </div>
  );
}

/**
 * Renders a plugin's sandboxed-iframe config editor. The entry HTML is fetched WITH the API key
 * (which never enters the iframe), hardened (script nonces + a per-document CSP that pins media
 * to 'self'/data: and forbids connections/forms — see utils/pluginFrameSecurity), and injected
 * as `srcdoc` into a `sandbox="allow-scripts"` iframe (opaque origin — no access to the parent).
 * The editor talks to the host over a postMessage bridge:
 *   iframe → host  { type: 'config:get' }          → host → iframe { type: 'config:value', config, schema, locale, theme }
 *   iframe → host  { type: 'config:save', config }  → host → iframe { type: 'config:saved' } | { type: 'config:error', message }
 * The host makes the authenticated PUT (secret redact/restore applies); the iframe only ever sees the
 * already-redacted config.
 *
 * `theme` is 'light' | 'dark', already resolved (so 'system' arrives as one of the two). The iframe has
 * an opaque origin and cannot read the parent's theme itself, so without this an editor can only guess —
 * which is how the Chat Flow editor ended up a glaring white panel inside a dark modal. Additive: an
 * editor that ignores the field renders exactly as it did before.
 *
 * `locale` is the dashboard language code ('es', 'zh-CN', ...), and `schema` arrives with field titles and
 * descriptions localized from the manifest `i18n` block, the same text the generated form shows. The
 * iframe cannot read the parent's language setting either, and the manifest block covers only top-level
 * field text, so `locale` is what lets an editor translate its own strings. Additive, like `theme`.
 *
 * They are sent once, with the handshake. The theme and language controls sit behind the modal overlay,
 * so neither setting can change while an editor is open, and reopening re-runs the handshake. The OS
 * appearance can, though: under the 'system' theme the dashboard repaints when it flips, while the
 * handshake theme stays as sent, so an editor that follows it should also watch `prefers-color-scheme`.
 */
function PluginConfigUi({
  plugin,
  sessionId,
  onBusyDelta,
}: {
  plugin: Plugin;
  sessionId?: string;
  onBusyDelta?: (delta: 1 | -1) => void;
}) {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const queryClient = useQueryClient();
  const { resolvedTheme } = useTheme();
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [html, setHtml] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [handshakeReceived, setHandshakeReceived] = useState(false);
  const [handshakeError, setHandshakeError] = useState<string | null>(null);
  const savingRef = useRef(false);
  const mountedRef = useRef(true);
  const onBusyDeltaRef = useRef(onBusyDelta);
  useEffect(() => {
    onBusyDeltaRef.current = onBusyDelta;
  }, [onBusyDelta]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const hardenedHtml = useMemo(() => (html === null ? null : hardenConfigUiHtml(html)), [html]);

  useEffect(() => {
    let cancelled = false;
    setHtml(null);
    setError(null);
    setHandshakeReceived(false);
    setHandshakeError(null);
    pluginsApi
      .getConfigUi(plugin.id)
      .then(h => {
        if (!cancelled) setHtml(h);
      })
      .catch(e => {
        if (!cancelled) setError(e instanceof Error ? e.message : t('common.unknownError'));
      });
    return () => {
      cancelled = true;
    };
  }, [plugin.id, t]);

  useEffect(() => {
    if (html === null || handshakeReceived) return;
    const timer = window.setTimeout(() => setHandshakeError(t('plugins.config.uiHandshakeError')), 5000);
    return () => window.clearTimeout(timer);
  }, [html, handshakeReceived, t]);

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      const frame = iframeRef.current?.contentWindow;
      if (!frame || e.source !== frame) return; // only our sandboxed iframe (its origin is opaque 'null')
      const msg = e.data as { type?: string; config?: Record<string, unknown> };
      const post = (m: unknown) => frame.postMessage(m, '*');
      if (msg?.type === 'config:get') {
        setHandshakeReceived(true);
        setHandshakeError(null);
        // Only expose schema-DECLARED fields (already secret-redacted by the API). An undeclared key
        // may hold a secret the host can't mask, so it never reaches the untrusted iframe; with no
        // schema there is nothing safe to send. The plugin must declare its fields to pre-fill them.
        // For a per-session editor (sessionId set), expose the resolved slice: the session's override
        // value where set, else the base value.
        post({
          type: 'config:value',
          config: configUiSafeConfig(plugin, sessionId),
          schema: localizePlugin(plugin, i18n.language).configSchema,
          locale: i18n.language,
          theme: resolvedTheme,
        });
      } else if (msg?.type === 'config:save') {
        if (savingRef.current) return;
        if (!isPlainObject(msg.config)) {
          const message = t('plugins.toasts.saveFailed');
          post({ type: 'config:error', message });
          toast.error(message);
          return;
        }
        const rawConfig = msg.config;
        savingRef.current = true;
        onBusyDeltaRef.current?.(1);
        void (async () => {
          try {
            // These endpoints report a failure as 200 + {success:false}, so the result has to be read.
            // Taking the absence of a throw as success told the operator "Saved!" — and told the editor
            // its values were stored — for a save the server had rejected.
            const res = sessionId
              ? await pluginsApi.updateSessionConfig(plugin.id, sessionId, sparseSessionOverride(rawConfig, plugin))
              : await pluginsApi.updateConfig(plugin.id, rawConfig);
            if (!res.success) throw new Error(res.message);
            if (!mountedRef.current) return;
            post({ type: 'config:saved' });
            toast.success(t('plugins.toasts.savedTitle'), t('plugins.toasts.savedDesc'));
          } catch (err) {
            if (!mountedRef.current) return;
            const message = err instanceof Error ? err.message : t('common.unknownError');
            post({ type: 'config:error', message: wordRequestError(message, t) });
            toast.error(t('plugins.toasts.saveFailed'), message);
          } finally {
            void queryClient.invalidateQueries({ queryKey: queryKeys.plugins });
            savingRef.current = false;
            onBusyDeltaRef.current?.(-1);
          }
        })();
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [plugin, sessionId, queryClient, t, i18n.language, toast, resolvedTheme]);

  if (error) return <div className="config-ui-status config-ui-error">{wordReadError(error, t)}</div>;
  if (hardenedHtml === null)
    return (
      <div className="config-ui-status">
        <Loader2 size={24} className="animate-spin" />
      </div>
    );
  return (
    <>
      {handshakeError && <div className="config-ui-status config-ui-error">{handshakeError}</div>}
      <iframe
        ref={iframeRef}
        className="plugin-config-ui-frame"
        sandbox="allow-scripts"
        srcDoc={hardenedHtml}
        title={localizePlugin(plugin, i18n.language).name}
        style={{ height: plugin.configUi?.height ?? 600 }}
      />
    </>
  );
}

/**
 * The config modal's "Sessions" tab for a session-scoped plugin: set which sessions it runs for
 * (activation), and optionally a per-session config OVERRIDE on top of the Global (`'*'`) config.
 * Activation → PUT /plugins/:id/sessions; overrides → PUT /plugins/:id/config/:sessionId.
 */
function SessionsTab({ plugin, onBusyDelta }: { plugin: Plugin; onBusyDelta?: (delta: 1 | -1) => void }) {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const queryClient = useQueryClient();
  // The picker reads GET /sessions, which a key blocked from sessions:read is not sent.
  const sessionsReadable = !useDeniedPermissions().includes('sessions:read');
  const { data: sessions = [] } = useSessionsQuery(undefined, sessionsReadable);
  const mountedRef = useRef(true);
  const onBusyDeltaRef = useRef(onBusyDelta);
  useEffect(() => {
    onBusyDeltaRef.current = onBusyDelta;
  }, [onBusyDelta]);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // ── Activation ────────────────────────────────────────────────────────────
  const [mode, setMode] = useState<'all' | 'specific'>(plugin.activeSessions.includes('*') ? 'all' : 'specific');
  const [picked, setPicked] = useState<Set<string>>(new Set(plugin.activeSessions.filter(s => s !== '*')));
  const [savingAct, setSavingAct] = useState(false);
  const savingActRef = useRef(false);

  const saveActivation = async () => {
    if (savingActRef.current || savingAct) return;
    savingActRef.current = true;
    setSavingAct(true);
    onBusyDeltaRef.current?.(1);
    try {
      await pluginsApi.setSessions(plugin.id, mode === 'all' ? ['*'] : Array.from(picked));
      if (mountedRef.current) toast.success(t('plugins.toasts.savedTitle'), t('plugins.toasts.savedDesc'));
    } catch (err) {
      if (mountedRef.current) {
        toast.error(t('plugins.toasts.saveFailed'), err instanceof Error ? err.message : t('common.unknownError'));
      }
    } finally {
      void queryClient.invalidateQueries({ queryKey: queryKeys.plugins });
      savingActRef.current = false;
      if (mountedRef.current) setSavingAct(false);
      onBusyDeltaRef.current?.(-1);
    }
  };

  // ── Per-session config override ───────────────────────────────────────────
  // `properties` is optional in practice: the gateway does not validate a manifest's configSchema.
  const hasSchema = Object.keys(plugin.configSchema?.properties ?? {}).length > 0;
  const hasUi = !!plugin.configUi;
  const lzProps = localizePlugin(plugin, i18n.language).configSchema?.properties;
  const [selSession, setSelSession] = useState<string>('');
  const [overrideCfg, setOverrideCfg] = useState<Record<string, unknown>>({});
  const [savingOverride, setSavingOverride] = useState(false);
  const savingOverrideRef = useRef(false);
  const [uiBusyCount, setUiBusyCount] = useState(0);
  const overrideFormRef = useRef<HTMLFormElement>(null);
  const onUiBusyDelta = useCallback((delta: 1 | -1) => {
    if (mountedRef.current) setUiBusyCount(c => Math.max(0, c + delta));
    onBusyDeltaRef.current?.(delta);
  }, []);
  const uiBusy = uiBusyCount > 0;

  // The session selected now, read by a request that resolves after the operator may have switched.
  const selSessionRef = useRef(selSession);
  useEffect(() => {
    selSessionRef.current = selSession;
  }, [selSession]);

  // Seed the override form from the resolved slice (the session's override value where set, else base).
  // Keyed on selSession + plugin.id (NOT the plugin object): `configPlugin` is derived from the live
  // query, so it gets a new reference on every refetch (refetchOnWindowFocus) — re-running on that
  // would wipe the operator's in-progress edits. Reseed only when the selected session/plugin changes.
  useEffect(() => {
    const props = plugin.configSchema?.properties;
    if (!selSession || !props) {
      setOverrideCfg({});
      return;
    }
    const ov = plugin.sessionConfig?.[selSession] ?? {};
    const seeded: Record<string, unknown> = {};
    for (const [key, field] of Object.entries(props)) {
      seeded[key] = key in ov ? ov[key] : seedForField(field, plugin.config, key);
    }
    setOverrideCfg(seeded);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selSession, plugin.id]);

  // A clear that failed can have been made all the same. Once a read shows no override, the fields that are still as
  // they were then go back to Global, as after a clear that was answered: the next save would store them again.
  const [failedClear, setFailedClear] = useState<{ sid: string; form: Record<string, unknown> } | null>(null);
  useEffect(() => {
    const props = plugin.configSchema?.properties;
    if (!props || failedClear?.sid !== selSession) return;
    if (Object.keys(plugin.sessionConfig?.[selSession] ?? {}).length > 0) return;
    setFailedClear(null);
    setOverrideCfg(current =>
      Object.fromEntries(
        Object.entries(props).map(([key, field]) => [
          key,
          current[key] === failedClear.form[key] ? seedForField(field, plugin.config, key) : current[key],
        ]),
      ),
    );
  }, [plugin, selSession, failedClear]);

  const saveOverride = async () => {
    if (savingOverrideRef.current || savingOverride || !selSession || !plugin.configSchema?.properties) return;
    // Enforce the schema's HTML constraint hints (required/min/max/pattern) before saving.
    if (overrideFormRef.current && !overrideFormRef.current.reportValidity()) return;
    savingOverrideRef.current = true;
    setSavingOverride(true);
    setFailedClear(null);
    onBusyDeltaRef.current?.(1);
    try {
      // A rejected save answers 200 + {success:false}; the absence of a throw is not success.
      const res = await pluginsApi.updateSessionConfig(
        plugin.id,
        selSession,
        sparseSessionOverride(overrideCfg, plugin),
      );
      if (!res.success) throw new Error(res.message);
      if (mountedRef.current) toast.success(t('plugins.toasts.savedTitle'), t('plugins.toasts.savedDesc'));
    } catch (err) {
      if (mountedRef.current) {
        toast.error(t('plugins.toasts.saveFailed'), err instanceof Error ? err.message : t('common.unknownError'));
      }
    } finally {
      void queryClient.invalidateQueries({ queryKey: queryKeys.plugins });
      savingOverrideRef.current = false;
      if (mountedRef.current) setSavingOverride(false);
      onBusyDeltaRef.current?.(-1);
    }
  };

  const clearOverride = async () => {
    const sid = selSession;
    if (savingOverrideRef.current || savingOverride || !sid) return;
    savingOverrideRef.current = true;
    setSavingOverride(true);
    setFailedClear(null);
    onBusyDeltaRef.current?.(1);
    try {
      const res = await pluginsApi.updateSessionConfig(plugin.id, sid, {});
      if (!res.success) throw new Error(res.message);
      // The seed effect does not re-run on the refetch, so reseed from Global here (the seed with an empty
      // override). Left as it was, the form keeps the cleared values and the next save pins them back.
      // Skipped when the operator has since picked another session: the form now holds that one's values.
      const props = plugin.configSchema?.properties;
      if (mountedRef.current && props && selSessionRef.current === sid) {
        setOverrideCfg(
          Object.fromEntries(
            Object.entries(props).map(([key, field]) => [key, seedForField(field, plugin.config, key)]),
          ),
        );
      }
      if (mountedRef.current) toast.success(t('plugins.toasts.savedTitle'), t('plugins.toasts.savedDesc'));
    } catch (err) {
      if (mountedRef.current) {
        setFailedClear({ sid, form: overrideCfg });
        toast.error(t('plugins.toasts.saveFailed'), err instanceof Error ? err.message : t('common.unknownError'));
      }
    } finally {
      void queryClient.invalidateQueries({ queryKey: queryKeys.plugins });
      savingOverrideRef.current = false;
      if (mountedRef.current) setSavingOverride(false);
      onBusyDeltaRef.current?.(-1);
    }
  };

  const hasOverride = (sid: string): boolean => Object.keys(plugin.sessionConfig?.[sid] ?? {}).length > 0;

  return (
    <div className="sessions-tab">
      <section className="sessions-section">
        <h3>{t('plugins.sessions.activationTitle')}</h3>
        <small>{t('plugins.sessions.activationDesc')}</small>
        <label className="sessions-radio">
          <input type="radio" name="activation" checked={mode === 'all'} onChange={() => setMode('all')} />
          <span>{t('plugins.sessions.allSessions')}</span>
        </label>
        <label className="sessions-radio">
          <input type="radio" name="activation" checked={mode === 'specific'} onChange={() => setMode('specific')} />
          <span>{t('plugins.sessions.specificSessions')}</span>
        </label>
        {mode === 'specific' &&
          (sessions.length === 0 ? (
            <p className="sessions-empty">{t('plugins.sessions.noSessions')}</p>
          ) : (
            <div className="sessions-checklist">
              {sessions.map(s => (
                <label key={s.id} className="sessions-check">
                  <input
                    type="checkbox"
                    checked={picked.has(s.id)}
                    onChange={e => {
                      const next = new Set(picked);
                      if (e.target.checked) next.add(s.id);
                      else next.delete(s.id);
                      setPicked(next);
                    }}
                  />
                  <span>{s.name || s.id}</span>
                </label>
              ))}
            </div>
          ))}
        <button className="btn-primary" onClick={() => void saveActivation()} disabled={savingAct}>
          {savingAct ? <Loader2 size={16} className="animate-spin" /> : t('plugins.sessions.saveActivation')}
        </button>
      </section>

      {(hasSchema || hasUi) && (
        <section className="sessions-section">
          <h3>{t('plugins.sessions.perSessionTitle')}</h3>
          <small>{t('plugins.sessions.perSessionDesc')}</small>
          {/* The heading above is a sibling, not a label, so the select had no accessible name of its
              own: a screen reader announced an unnamed combobox. */}
          <select
            className="sessions-select"
            aria-label={t('plugins.sessions.selectSession')}
            value={selSession}
            disabled={savingOverride || uiBusy}
            onChange={e => setSelSession(e.target.value)}
          >
            <option value="">{t('plugins.sessions.selectSession')}</option>
            {sessions.map(s => (
              <option key={s.id} value={s.id}>
                {(s.name || s.id) + (hasOverride(s.id) ? ' ●' : '')}
              </option>
            ))}
          </select>
          {selSession && hasUi ? (
            <PluginConfigUi key={selSession} plugin={plugin} sessionId={selSession} onBusyDelta={onUiBusyDelta} />
          ) : selSession && hasSchema ? (
            <>
              <form ref={overrideFormRef} className="config-form" onSubmit={e => e.preventDefault()}>
                {Object.entries(lzProps ?? plugin.configSchema?.properties ?? {}).map(([key, field]) => (
                  <ConfigField
                    key={key}
                    field={field}
                    label={field.title || key}
                    value={overrideCfg[key]}
                    onChange={v => setOverrideCfg({ ...overrideCfg, [key]: v })}
                  />
                ))}
              </form>
              <div className="sessions-override-actions">
                <button className="btn-secondary" onClick={() => void clearOverride()} disabled={savingOverride}>
                  {t('plugins.sessions.clearOverride')}
                </button>
                <button className="btn-primary" onClick={() => void saveOverride()} disabled={savingOverride}>
                  {savingOverride ? <Loader2 size={16} className="animate-spin" /> : t('plugins.sessions.saveOverride')}
                </button>
              </div>
            </>
          ) : null}
        </section>
      )}
    </div>
  );
}

/**
 * The remote catalog and its read. The mount prefetch can still be in flight when a later read starts (an install or
 * an uninstall changes the installed flags), so only the latest read may publish: an older answer finishing after it
 * would put back flags from before.
 */
function useCatalog() {
  const [catalog, setCatalog] = useState<CatalogPlugin[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const latestRead = useRef(0);

  const loadCatalog = useCallback(async () => {
    const read = ++latestRead.current;
    setCatalogLoading(true);
    setCatalogError(null);
    try {
      const entries = await pluginsApi.catalog();
      if (read === latestRead.current) setCatalog(entries);
    } catch (err) {
      // The error renders only inside the Catalog tab, next to a Refresh button, so a failed
      // page-mount prefetch stays quiet on the page itself (it just means no update chips). It
      // must still be recorded: a tab opened while that prefetch was in flight would otherwise
      // settle on "No plugins in the catalog." with no way to retry.
      if (read === latestRead.current) setCatalogError(err instanceof Error ? err.message : String(err));
    } finally {
      if (read === latestRead.current) setCatalogLoading(false);
    }
  }, []);

  return { catalog, catalogLoading, catalogError, loadCatalog };
}

export default function Plugins() {
  const { t, i18n } = useTranslation();
  useDocumentTitle(t('plugins.title'));
  const toast = useToast();
  const deniedPermissions = useDeniedPermissions();
  // Integration instance routes require an unblocked key (no denied capabilities).
  const canManageIntegrations = deniedPermissions.length === 0;
  const queryClient = useQueryClient();
  const {
    data: plugins = [],
    isLoading: loadingPlugins,
    error: queryError,
    // A read that never produced a list says nothing about what is installed. A failed refetch keeps its data.
    isLoadingError: neverLoaded,
  } = usePluginsQuery();
  const loading = loadingPlugins;
  const error = queryError instanceof Error ? queryError.message : null;
  // Ids of plugins with a lifecycle action in flight. One per plugin, so another plugin's action
  // settling first does not re-enable this plugin's buttons while its own request is pending.
  const [actionLoading, setActionLoading] = useState<ReadonlySet<string>>(new Set());
  const actionLoadingRef = useRef(new Set<string>());
  const startAction = (id: string) => {
    actionLoadingRef.current.add(id);
    setActionLoading(s => new Set(s).add(id));
  };
  const endAction = (id: string) => {
    actionLoadingRef.current.delete(id);
    setActionLoading(s => {
      const next = new Set(s);
      next.delete(id);
      return next;
    });
  };
  const schemaFormRef = useRef<HTMLFormElement>(null);

  const [showConfigModal, setShowConfigModal] = useState(false);
  const [configPluginId, setConfigPluginId] = useState<string | null>(null);
  // Derive the open plugin from the LIVE query so the modal (esp. the Sessions tab) reflects the
  // latest activeSessions/sessionConfig after a save + invalidate — not a stale open-time snapshot.
  const configPlugin = configPluginId ? (plugins.find(p => p.id === configPluginId) ?? null) : null;
  const [configTab, setConfigTab] = useState<'config' | 'sessions' | 'instances'>('config');
  const [savingConfig, setSavingConfig] = useState(false);
  const savingConfigRef = useRef(false);
  const [childBusyCount, setChildBusyCount] = useState(0);
  const childBusyCountRef = useRef(0);
  const onChildBusyDelta = useCallback((delta: number) => {
    childBusyCountRef.current = Math.max(0, childBusyCountRef.current + delta);
    setChildBusyCount(c => Math.max(0, c + delta));
  }, []);
  // Values for a schema-driven (non-engine) plugin's config form, keyed by configSchema property.
  const [schemaConfig, setSchemaConfig] = useState<Record<string, unknown>>({});
  const [showInstallModal, setShowInstallModal] = useState(false);
  const [installFile, setInstallFile] = useState<File | null>(null);
  const [installing, setInstalling] = useState(false);
  const installBusyRef = useRef(false);
  const [installMode, setInstallMode] = useState<'upload' | 'catalog'>('upload');
  const { catalog, catalogLoading, catalogError, loadCatalog } = useCatalog();
  const [catalogSearch, setCatalogSearch] = useState('');
  const [installingId, setInstallingId] = useState<string | null>(null);
  // The plugin its Uninstall button asks about.
  const [uninstallTarget, setUninstallTarget] = useState<Plugin | null>(null);
  const uninstalling = uninstallTarget !== null && actionLoading.has(uninstallTarget.id);
  const installModalBusy = installing || installingId !== null;
  const configModalBusy = savingConfig || childBusyCount > 0;

  // After a change that failed as well: one that got no answer can have been made all the same.
  const refetchAll = () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.plugins });
  };

  // Required-config gate: a plugin whose schema declares required fields that are still unset fails
  // INSIDE the sandbox with a raw "<id>: <field> is required" error and flips the card to ERROR.
  // Open the config modal instead so the user completes the fields first — cures the whole class
  // (after-hours `schedule`/`awayMessage`, faq-bot `rules`, any catalog plugin with required fields).
  const handleToggle = async (plugin: Plugin) => {
    if (actionLoadingRef.current.has(plugin.id)) return;
    if (plugin.status !== 'enabled') {
      const missing = missingRequiredConfig(plugin);
      if (missing.length > 0) {
        // Interpolation, not a template literal: with the field list baked into the default string the
        // key could never be translated without silently dropping it.
        toast.warning(
          t('plugins.toasts.configRequiredTitle'),
          t('plugins.toasts.configRequiredDesc', { fields: missing.join(', ') }),
        );
        handleOpenConfig(plugin);
        return;
      }
    }
    startAction(plugin.id);
    try {
      // Both endpoints report lifecycle failures as 200 + {success:false} — surface them instead of
      // silently refetching. The card flips to ERROR either way, but without the message the operator
      // has to go to the logs to learn why.
      const res =
        plugin.status === 'enabled' ? await pluginsApi.disable(plugin.id) : await pluginsApi.enable(plugin.id);
      if (!res.success) {
        toast.warning(
          plugin.status === 'enabled' ? t('plugins.toasts.disableFailedTitle') : t('plugins.toasts.enableFailedTitle'),
          res.message,
        );
      }
    } catch (err) {
      toast.error(
        t('plugins.toasts.errorTitle'),
        err instanceof Error ? err.message : t('plugins.toasts.errorDefault'),
      );
    } finally {
      refetchAll();
      endAction(plugin.id);
    }
  };

  const handleHealthCheck = async (pluginId: string) => {
    if (actionLoadingRef.current.has(pluginId)) return;
    startAction(pluginId);
    try {
      const result = await pluginsApi.healthCheck(pluginId);
      if (result.healthy) {
        toast.success(t('plugins.toasts.healthOk'), result.message);
      } else {
        toast.warning(t('plugins.toasts.healthFail'), result.message);
      }
    } catch (err) {
      toast.error(t('plugins.toasts.healthError'), err instanceof Error ? err.message : t('common.unknownError'));
    } finally {
      endAction(pluginId);
    }
  };

  const handleOpenConfig = (plugin: Plugin) => {
    setConfigPluginId(plugin.id);
    setConfigTab('config');
    // Seed the schema form from the plugin's saved config, falling back to each field's default.
    if (plugin.configSchema?.properties) {
      const initial: Record<string, unknown> = {};
      for (const [key, field] of Object.entries(plugin.configSchema.properties)) {
        initial[key] = seedForField(field, plugin.config, key);
      }
      setSchemaConfig(initial);
    }
    setShowConfigModal(true);
  };

  const handleSaveSchemaConfig = async () => {
    if (savingConfigRef.current || savingConfig || !configPlugin) return;
    // Enforce the schema's HTML constraint hints (required/min/max/pattern) before saving.
    if (schemaFormRef.current && !schemaFormRef.current.reportValidity()) return;
    savingConfigRef.current = true;
    setSavingConfig(true);
    try {
      // 200 + {success:false} is how a rejected save arrives; without this the modal closed on a
      // "Saved!" toast and the operator's edit was silently gone on the next open.
      const res = await pluginsApi.updateConfig(
        configPlugin.id,
        fillClearedFields(schemaConfig, configPlugin.config, configPlugin.configSchema?.properties ?? {}),
      );
      if (!res.success) throw new Error(res.message);
      toast.success(t('plugins.toasts.savedTitle'), t('plugins.toasts.savedDesc'));
      setShowConfigModal(false);
    } catch (err) {
      toast.error(t('plugins.toasts.saveFailed'), err instanceof Error ? err.message : t('common.unknownError'));
    } finally {
      refetchAll();
      savingConfigRef.current = false;
      setSavingConfig(false);
    }
  };

  const handleInstall = async () => {
    if (installBusyRef.current || installing || installingId !== null) return;
    if (!installFile) return;
    if (installFile.size > 5 * 1024 * 1024) {
      toast.error(
        t('plugins.toasts.installFailed', 'Install failed'),
        t('plugins.installModal.tooLarge', 'The file exceeds the 5 MB limit.'),
      );
      return;
    }
    installBusyRef.current = true;
    setInstalling(true);
    try {
      const installed = await pluginsApi.install(installFile);
      toast.success(t('plugins.toasts.installed', 'Plugin installed'), installed.name);
      setShowInstallModal(false);
      setInstallFile(null);
    } catch (err) {
      toast.error(t('plugins.toasts.installFailed', 'Install failed'), err instanceof Error ? err.message : '');
    } finally {
      refetchAll();
      // The catalog's installed and update flags are computed per request, so they changed too.
      void loadCatalog();
      installBusyRef.current = false;
      setInstalling(false);
    }
  };

  // Load the catalog when the Catalog tab opens with nothing to show: the first time, or again
  // after an earlier load failed.
  useEffect(() => {
    if (showInstallModal && installMode === 'catalog' && catalog.length === 0 && !catalogLoading) {
      void loadCatalog();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showInstallModal, installMode]);

  // Prefetch once on mount so installed-plugin cards can flag newer catalog versions without the
  // user having to open the Install drawer first. An unreachable catalog just hides the chips.
  useEffect(() => {
    void loadCatalog();
  }, [loadCatalog]);

  // Catalog entries with a strictly newer version than the installed one, keyed by plugin id —
  // drives both the per-card update chip and the counter on the Install button.
  const updatesById = useMemo(
    () => new Map(catalog.filter(entry => entry.updateAvailable).map(entry => [entry.id, entry])),
    [catalog],
  );
  const filteredCatalog = useMemo(() => {
    const q = catalogSearch.trim().toLowerCase();
    return q
      ? catalog.filter(e => [e.name, e.description, e.author, e.id].some(f => f?.toLowerCase().includes(q)))
      : catalog;
  }, [catalog, catalogSearch]);

  const handleInstallFromCatalog = async (entry: CatalogPlugin) => {
    if (installBusyRef.current || installing || installingId !== null) return;
    if (!entry.download) {
      toast.error(
        t('plugins.toasts.installFailed', 'Install failed'),
        t('plugins.catalog.noDownload', 'This catalog entry has no download URL.'),
      );
      return;
    }
    installBusyRef.current = true;
    setInstallingId(entry.id);
    try {
      const installed = await pluginsApi.installFromUrl(entry.download);
      refetchAll();
      await loadCatalog();
      toast.success(t('plugins.toasts.installed', 'Plugin installed'), installed.name);
    } catch (err) {
      toast.error(t('plugins.toasts.installFailed', 'Install failed'), err instanceof Error ? err.message : '');
      refetchAll();
      void loadCatalog();
    } finally {
      installBusyRef.current = false;
      setInstallingId(null);
    }
  };

  const handleUpdateFromCatalog = async (entry: CatalogPlugin) => {
    if (installBusyRef.current || installing || installingId !== null) return;
    if (!entry.download) {
      toast.error(
        t('plugins.toasts.updateFailed', 'Update failed'),
        t('plugins.catalog.noDownload', 'This catalog entry has no download URL.'),
      );
      return;
    }
    installBusyRef.current = true;
    setInstallingId(entry.id);
    try {
      const updated = await pluginsApi.updateFromUrl(entry.id, entry.download);
      refetchAll();
      await loadCatalog();
      toast.success(t('plugins.catalog.updated', 'Plugin updated'), `${updated.name} v${updated.version}`);
    } catch (err) {
      toast.error(t('plugins.toasts.updateFailed', 'Update failed'), err instanceof Error ? err.message : '');
      refetchAll();
      void loadCatalog();
    } finally {
      installBusyRef.current = false;
      setInstallingId(null);
    }
  };

  const handleUninstall = async (plugin: Plugin) => {
    if (actionLoadingRef.current.has(plugin.id)) return;
    startAction(plugin.id);
    try {
      const res = await pluginsApi.uninstall(plugin.id);
      // The server ships with this page, so any answer but its plain one reports work left behind (a registry entry
      // the uninstall could not drop), and with the card gone the answer is all that is left to say so. It stays until
      // closed: it names the call left to make, and is too long to read before a timed toast leaves.
      if (res.message === `Plugin ${plugin.id} uninstalled successfully`) {
        toast.success(
          t('plugins.toasts.uninstalled', 'Plugin uninstalled'),
          localizePlugin(plugin, i18n.language).name,
        );
      } else {
        toast.addToast({
          type: 'warning',
          title: t('plugins.toasts.uninstalledWithWarning'),
          message: res.message,
          duration: 0,
        });
      }
    } catch (err) {
      toast.error(t('plugins.toasts.uninstallFailed', 'Uninstall failed'), err instanceof Error ? err.message : '');
    } finally {
      refetchAll();
      void loadCatalog();
      endAction(plugin.id);
      setUninstallTarget(null);
    }
  };

  if (loading) {
    return (
      <div
        className="plugins-page"
        style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '400px' }}
      >
        <Loader2 className="animate-spin" size={32} />
      </div>
    );
  }

  // Engines are configured under Infrastructure (Engine Configuration tile), not here — keep them
  // out of the plugin grid, the counts and the rail so the Plugins page is extensions-only.
  const visiblePlugins = plugins.filter(p => p.type !== 'engine');
  const enabledCount = visiblePlugins.filter(p => p.status === 'enabled').length;
  const activePlugins = visiblePlugins.filter(p => p.status === 'enabled');

  return (
    <div className="plugins-page">
      <PageHeader
        title={t('plugins.title')}
        subtitle={t('plugins.subtitle')}
        actions={
          <>
            <button className="btn-secondary" onClick={refetchAll}>
              <RefreshCw size={16} />
              {t('plugins.refresh')}
            </button>
            <button className="btn-primary" onClick={() => setShowInstallModal(true)}>
              <Upload size={16} />
              {t('plugins.install', 'Install plugin')}
              {updatesById.size > 0 && (
                <span className="install-update-count" title={t('plugins.catalog.updateAvailable', 'Update available')}>
                  {updatesById.size}
                </span>
              )}
            </button>
          </>
        }
      />

      {error && (
        <div className="error-banner">
          <AlertCircle size={20} />
          <span className="error-banner-text">{wordReadError(error, t)}</span>
        </div>
      )}

      <div className="plugins-layout">
        <aside className="plugins-rail">
          <div className="rail-stats">
            <div className="rail-stat">
              <span className="rail-stat-num">{neverLoaded ? '-' : enabledCount}</span>
              <span className="rail-stat-label">{t('plugins.rail.enabled', 'enabled')}</span>
            </div>
            <div className="rail-stat">
              <span className="rail-stat-num">{neverLoaded ? '-' : visiblePlugins.length}</span>
              <span className="rail-stat-label">{t('plugins.rail.installed', 'installed')}</span>
            </div>
          </div>

          <div className="rail-section">
            <p className="rail-label">{t('plugins.rail.active', 'Active plugins')}</p>
            {neverLoaded ? null : activePlugins.length === 0 ? (
              <p className="rail-empty">{t('plugins.rail.none', 'None enabled yet')}</p>
            ) : (
              <ul className="rail-active-list">
                {activePlugins.map(p => (
                  <li key={p.id} className="rail-active-item">
                    <span className="status-dot enabled" />
                    <span className="rail-active-name">{localizePlugin(p, i18n.language).name}</span>
                    <span className="rail-active-type">{t(`plugins.types.${p.type}`, { defaultValue: p.type })}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </aside>

        <div className="plugins-main">
          <div className="plugins-grid">
            {visiblePlugins.map(plugin => {
              const TypeIcon = pluginTypeIcons[plugin.type as PluginType] || Puzzle;
              const isLoading = actionLoading.has(plugin.id);
              const lz = localizePlugin(plugin, i18n.language);

              return (
                <div key={plugin.id} className="plugin-card">
                  <div className={`plugin-card-header type-${plugin.type}`}>
                    <div className="plugin-info">
                      <div className="plugin-icon-wrapper">
                        <TypeIcon size={20} />
                      </div>
                      <div>
                        <h3 className="plugin-name">{lz.name}</h3>
                        <span className="plugin-version">v{plugin.version}</span>
                        {updatesById.has(plugin.id) && (
                          <button
                            type="button"
                            className="plugin-update-chip"
                            title={`${t('plugins.catalog.updateAvailable', 'Update available')} (v${plugin.version} → v${updatesById.get(plugin.id)!.version})`}
                            aria-label={t('common.joinedName', {
                              first: `v${updatesById.get(plugin.id)!.version}`,
                              second: t('plugins.catalog.updateAvailable', 'Update available'),
                            })}
                            onClick={() => {
                              // Land the user directly on this plugin's catalog entry, where the
                              // existing Update button (and its confirmation flow) lives.
                              setInstallMode('catalog');
                              setCatalogSearch(plugin.id);
                              setShowInstallModal(true);
                            }}
                          >
                            <ArrowUpCircle size={12} />v{updatesById.get(plugin.id)!.version}
                          </button>
                        )}
                      </div>
                    </div>
                    {plugin.builtIn && <span className="plugin-builtin-badge">{t('plugins.builtIn')}</span>}
                  </div>

                  <div className="plugin-card-body">
                    <p className="plugin-description">{lz.description || t('plugins.noDescription')}</p>

                    <div className="plugin-status-row">
                      <div className="plugin-status">
                        <span className={`status-dot ${plugin.status}`} />
                        <span className="status-text">
                          {t(`plugins.statuses.${plugin.status}`, { defaultValue: plugin.status })}
                        </span>
                      </div>
                      <span className="plugin-type-label">
                        {t(`plugins.types.${plugin.type}`, { defaultValue: plugin.type })}
                      </span>
                    </div>

                    {plugin.error && (
                      <div className="plugin-error">
                        <p className="plugin-error-text">{plugin.error}</p>
                      </div>
                    )}

                    {plugin.provides && plugin.provides.length > 0 && (
                      <div className="plugin-provides">
                        {plugin.provides.map(item => (
                          <span key={item} className="provides-tag">
                            {item}
                          </span>
                        ))}
                      </div>
                    )}

                    <div className="plugin-actions">
                      <button
                        onClick={() => handleToggle(plugin)}
                        disabled={isLoading}
                        className={`btn-toggle ${plugin.status === 'enabled' ? 'disable' : 'enable'}`}
                      >
                        {isLoading ? (
                          <Loader2 size={16} className="animate-spin" />
                        ) : plugin.status === 'enabled' ? (
                          <>
                            <PowerOff size={16} />
                            {t('plugins.disable')}
                          </>
                        ) : (
                          <>
                            <Power size={16} />
                            {t('plugins.enable')}
                          </>
                        )}
                      </button>

                      <button
                        onClick={() => handleHealthCheck(plugin.id)}
                        disabled={isLoading}
                        className="btn-action"
                        title={t('plugins.healthCheck')}
                      >
                        <CheckCircle size={16} />
                      </button>

                      <button
                        className="btn-action"
                        title={t('plugins.configure')}
                        onClick={() => handleOpenConfig(plugin)}
                      >
                        <Settings size={16} />
                      </button>

                      {!plugin.builtIn && (
                        <button
                          className="btn-action btn-action-danger"
                          title={t('plugins.uninstall', 'Uninstall')}
                          onClick={() => setUninstallTarget(plugin)}
                          disabled={isLoading}
                        >
                          <Trash2 size={16} />
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {visiblePlugins.length === 0 && !loading && !neverLoaded && (
        <div className="empty-state">
          <Puzzle size={64} />
          <h3>{t('plugins.empty.title')}</h3>
          <p>{t('plugins.empty.description')}</p>
        </div>
      )}

      {uninstallTarget && (
        <Modal
          open
          onClose={() => !actionLoadingRef.current.has(uninstallTarget.id) && setUninstallTarget(null)}
          hideCloseButton={uninstalling}
          title={t('plugins.uninstall')}
          closeLabel={t('common.close')}
          footer={
            <>
              <button className="btn-secondary" onClick={() => setUninstallTarget(null)} disabled={uninstalling}>
                {t('common.cancel')}
              </button>
              <button
                className="btn-danger"
                onClick={() => void handleUninstall(uninstallTarget)}
                disabled={uninstalling}
              >
                {uninstalling ? <Loader2 size={16} className="animate-spin" /> : t('plugins.uninstall')}
              </button>
            </>
          }
        >
          <p>{t('plugins.uninstallConfirm', { name: localizePlugin(uninstallTarget, i18n.language).name })}</p>
        </Modal>
      )}

      {showInstallModal && (
        <Modal
          open
          onClose={() => !installBusyRef.current && !installModalBusy && setShowInstallModal(false)}
          hideCloseButton={installModalBusy}
          title={t('plugins.installModal.title', 'Install a plugin')}
          className="install-modal"
          closeLabel={t('common.close')}
          headerExtra={
            <div className="install-tabs" role="tablist" onKeyDown={onTabListKeyDown}>
              <button
                role="tab"
                aria-selected={installMode === 'upload'}
                tabIndex={installMode === 'upload' ? 0 : -1}
                disabled={installModalBusy}
                className={`install-tab${installMode === 'upload' ? ' active' : ''}`}
                onClick={() => !installBusyRef.current && !installModalBusy && setInstallMode('upload')}
              >
                <Upload size={15} /> {t('plugins.installModal.tabUpload', 'Upload .zip')}
              </button>
              <button
                role="tab"
                aria-selected={installMode === 'catalog'}
                tabIndex={installMode === 'catalog' ? 0 : -1}
                disabled={installModalBusy}
                className={`install-tab${installMode === 'catalog' ? ' active' : ''}`}
                onClick={() => !installBusyRef.current && !installModalBusy && setInstallMode('catalog')}
              >
                <Globe size={15} /> {t('plugins.installModal.tabCatalog', 'Catalog')}
              </button>
            </div>
          }
          footer={
            installMode === 'upload' ? (
              <>
                <button
                  className="btn-secondary"
                  onClick={() => !installBusyRef.current && !installModalBusy && setShowInstallModal(false)}
                  disabled={installModalBusy}
                >
                  {t('common.cancel', 'Cancel')}
                </button>
                <button
                  className="btn-primary"
                  onClick={() => void handleInstall()}
                  disabled={!installFile || installModalBusy}
                >
                  {installing ? <Loader2 size={16} className="animate-spin" /> : <Upload size={16} />}
                  {t('plugins.install', 'Install plugin')}
                </button>
              </>
            ) : (
              <button
                className="btn-secondary"
                onClick={() => !installBusyRef.current && !installModalBusy && setShowInstallModal(false)}
                disabled={installModalBusy}
              >
                {t('common.close', 'Close')}
              </button>
            )
          }
        >
          {/* Trusted-code warning sits ABOVE the tab conditional: upload and catalog land the
              same payload in the same process, so it must show on both. */}
          <p className="install-hint install-hint-warning">
            <AlertCircle size={15} />
            {t(
              'plugins.installModal.trustWarning',
              "Plugins run with the gateway's full process privileges — the sandbox contains crashes, not malicious code. Install only plugins you trust.",
            )}
          </p>
          {installMode === 'upload' ? (
            <>
              <p className="install-hint">
                {t(
                  'plugins.installModal.hint',
                  'Upload a plugin packaged as a .zip (with a manifest.json). It runs sandboxed once enabled.',
                )}
              </p>
              <label className={`install-drop${installFile ? ' has-file' : ''}`}>
                <input
                  type="file"
                  accept=".zip,application/zip"
                  onChange={e => setInstallFile(e.target.files?.[0] ?? null)}
                />
                <Upload size={28} />
                <span className="install-drop-name">
                  {installFile ? installFile.name : t('plugins.installModal.choose', 'Choose a .zip file…')}
                </span>
              </label>
              {/* Point first-time users at the Catalog tab — otherwise the marketplace is invisible
                  and an operator only ever discovers plugins by hearing about one out-of-band. */}
              <p className="install-hint install-hint-sub">
                {t('plugins.installModal.catalogTeaser', 'Looking for plugins?')}{' '}
                <button
                  type="button"
                  className="install-inline-link"
                  disabled={installModalBusy}
                  onClick={() => !installBusyRef.current && !installModalBusy && setInstallMode('catalog')}
                >
                  {t('plugins.installModal.tabCatalog', 'Catalog')}
                </button>{' '}
                {t('plugins.installModal.catalogTeaserSuffix', 'browses the official marketplace.')}
              </p>
            </>
          ) : (
            <>
              <p className="install-hint">
                {t(
                  'plugins.installModal.catalogHint',
                  'Install directly from the OpenWA plugin catalog. The .zip is fetched server-side through the SSRF guard, then validated and sandboxed.',
                )}
              </p>
              {catalogError && (
                <div className="catalog-empty catalog-error">
                  <AlertCircle size={16} /> {wordReadError(catalogError, t)}
                  <button className="btn-secondary" onClick={() => void loadCatalog()} disabled={installModalBusy}>
                    {t('plugins.refresh', 'Refresh')}
                  </button>
                </div>
              )}
              {/* A catalog that was read stays while it is read again, and when that fails. */}
              {catalogLoading && catalog.length === 0 ? (
                <div className="catalog-empty">
                  <Loader2 size={20} className="animate-spin" />
                </div>
              ) : catalog.length === 0 ? (
                !catalogError && (
                  <div className="catalog-empty">{t('plugins.catalog.empty', 'No plugins in the catalog.')}</div>
                )
              ) : (
                <>
                  <div className="catalog-search">
                    <Search size={15} />
                    <input
                      type="text"
                      value={catalogSearch}
                      onChange={e => setCatalogSearch(e.target.value)}
                      placeholder={t('plugins.catalog.searchPlaceholder', 'Search plugins…')}
                    />
                  </div>
                  {filteredCatalog.length === 0 ? (
                    <div className="catalog-empty">{t('plugins.catalog.noMatch', 'No plugins match your search.')}</div>
                  ) : (
                    <div className="catalog-list">
                      {filteredCatalog.map(entry => {
                        const lz = localizePlugin(entry, i18n.language);
                        return (
                          <div className="catalog-row" key={entry.id}>
                            <div className="catalog-row-info">
                              <div className="catalog-row-name">
                                {lz.name} <span className="catalog-row-version">v{entry.version}</span>
                              </div>
                              {lz.description && <div className="catalog-row-desc">{lz.description}</div>}
                              <div className="catalog-row-meta">
                                {entry.author && <span className="catalog-row-author">{entry.author}</span>}
                                {entry.updateAvailable && (
                                  <span className="catalog-badge update">
                                    {t('plugins.catalog.updateAvailable', 'Update available')} (v
                                    {entry.installedVersion} → v{entry.version})
                                  </span>
                                )}
                              </div>
                            </div>
                            <div className="catalog-row-action">
                              {entry.installed ? (
                                entry.updateAvailable ? (
                                  <button
                                    className="btn-update"
                                    disabled={installModalBusy || !entry.download}
                                    onClick={() => void handleUpdateFromCatalog(entry)}
                                  >
                                    {installingId === entry.id ? (
                                      <Loader2 size={15} className="animate-spin" />
                                    ) : (
                                      <Download size={15} />
                                    )}
                                    {t('plugins.catalog.update', 'Update')}
                                  </button>
                                ) : (
                                  <span className="catalog-installed">
                                    <CheckCircle size={15} /> {t('plugins.catalog.installed', 'Installed')}
                                  </span>
                                )
                              ) : (
                                <button
                                  className="btn-primary"
                                  disabled={installModalBusy || !entry.download}
                                  onClick={() => void handleInstallFromCatalog(entry)}
                                >
                                  {installingId === entry.id ? (
                                    <Loader2 size={15} className="animate-spin" />
                                  ) : (
                                    <Download size={15} />
                                  )}
                                  {t('plugins.catalog.install', 'Install')}
                                </button>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </>
              )}
            </>
          )}
        </Modal>
      )}

      {showConfigModal &&
        configPlugin &&
        (() => {
          const lz = localizePlugin(configPlugin, i18n.language);
          const showInstancesTab = configPlugin.ingressCapable && canManageIntegrations;
          // Session-scoped plugins get a Configuration/Sessions split; ingress-capable plugins add an
          // Instances tab when the key can manage integrations. Either (or both) turns the modal into a tabbed view.
          const showTabs = configPlugin.sessionScoped !== false || showInstancesTab;
          const activeConfigTab = configTab === 'instances' && !showInstancesTab ? 'config' : configTab;
          const isConfigModalBusyNow = () =>
            savingConfigRef.current || childBusyCountRef.current > 0 || configModalBusy;
          return (
            <Modal
              open
              onClose={() => !isConfigModalBusyNow() && setShowConfigModal(false)}
              hideCloseButton={configModalBusy}
              title={t('plugins.config.title', { name: lz.name })}
              className="config-modal"
              closeLabel={t('common.close')}
              subheader={
                showTabs ? (
                  <div className="modal-tabs" role="tablist" onKeyDown={onTabListKeyDown}>
                    <button
                      role="tab"
                      aria-selected={activeConfigTab === 'config'}
                      tabIndex={activeConfigTab === 'config' ? 0 : -1}
                      disabled={configModalBusy}
                      className={`modal-tab ${activeConfigTab === 'config' ? 'active' : ''}`}
                      onClick={() => !isConfigModalBusyNow() && setConfigTab('config')}
                    >
                      {t('plugins.config.tabConfig')}
                    </button>
                    {configPlugin.sessionScoped !== false && (
                      <button
                        role="tab"
                        aria-selected={activeConfigTab === 'sessions'}
                        tabIndex={activeConfigTab === 'sessions' ? 0 : -1}
                        disabled={configModalBusy}
                        className={`modal-tab ${activeConfigTab === 'sessions' ? 'active' : ''}`}
                        onClick={() => !isConfigModalBusyNow() && setConfigTab('sessions')}
                      >
                        {t('plugins.config.tabSessions')}
                      </button>
                    )}
                    {showInstancesTab && (
                      <button
                        role="tab"
                        aria-selected={activeConfigTab === 'instances'}
                        tabIndex={activeConfigTab === 'instances' ? 0 : -1}
                        disabled={configModalBusy}
                        className={`modal-tab ${activeConfigTab === 'instances' ? 'active' : ''}`}
                        onClick={() => !isConfigModalBusyNow() && setConfigTab('instances')}
                      >
                        {t('plugins.instances.title')}
                      </button>
                    )}
                  </div>
                ) : undefined
              }
              footer={
                <>
                  <button
                    className="btn-secondary"
                    onClick={() => !isConfigModalBusyNow() && setShowConfigModal(false)}
                    disabled={configModalBusy}
                  >
                    {t('common.close')}
                  </button>
                  {/* The Sessions and Instances tabs have their own actions; the footer Save is config-tab
                      only. A plugin with its own editor saves through that editor, so the footer Save is
                      omitted rather than left to save a form the operator cannot see. */}
                  {(showTabs && (activeConfigTab === 'sessions' || activeConfigTab === 'instances')) ||
                  configPlugin.configUi ? null : Object.keys(lz.configSchema?.properties ?? {}).length > 0 ? (
                    <button className="btn-primary" onClick={handleSaveSchemaConfig} disabled={configModalBusy}>
                      {savingConfig ? <Loader2 size={16} className="animate-spin" /> : t('plugins.config.save')}
                    </button>
                  ) : null}
                </>
              }
            >
              {showTabs && activeConfigTab === 'instances' && showInstancesTab ? (
                <PluginInstances pluginId={configPlugin.id} onBusyDelta={onChildBusyDelta} />
              ) : showTabs && activeConfigTab === 'sessions' && configPlugin.sessionScoped !== false ? (
                <SessionsTab plugin={configPlugin} onBusyDelta={onChildBusyDelta} />
              ) : /* A plugin that ships its own editor owns the whole config: rendering the generic
                     form underneath it too produced a second copy of every field and a second Save
                     button with different semantics, which is what the Chat Flow modal looked like. */
              configPlugin.configUi ? (
                <PluginConfigUi plugin={configPlugin} onBusyDelta={onChildBusyDelta} />
              ) : lz.configSchema && Object.keys(lz.configSchema.properties ?? {}).length > 0 ? (
                <form ref={schemaFormRef} className="config-form" onSubmit={e => e.preventDefault()}>
                  {Object.entries(lz.configSchema.properties).map(([key, field]) => (
                    <ConfigField
                      key={key}
                      field={field}
                      label={field.title || key}
                      value={schemaConfig[key]}
                      onChange={v => setSchemaConfig({ ...schemaConfig, [key]: v })}
                    />
                  ))}
                </form>
              ) : (
                <div className="no-config">
                  <Settings size={48} style={{ opacity: 0.3 }} />
                  <p>{t('plugins.config.noOptions')}</p>
                </div>
              )}
            </Modal>
          );
        })()}
    </div>
  );
}
