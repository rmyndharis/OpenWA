import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, CheckCircle2, ExternalLink, KeyRound, Loader2, Mail, Save, Send } from 'lucide-react';
import type { EmailTestResult } from '../services/api';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { useEmailSettingsQuery, useTestEmailMutation, useUpdateEmailSettingsMutation } from '../hooks/queries';
import { useToast } from '../hooks/useToast';
import { friendlyErrorFrom, showFriendlyError, type FriendlyErrorInfo } from '../utils/friendlyError';
import { FriendlyErrorNotice } from '../components/FriendlyErrorNotice';
import { PageHeader } from '../components/PageHeader';
import {
  EMAIL_PROVIDER_PRESETS,
  applyEmailProvider,
  buildEmailSettingsPayload,
  buildEmailTestPayload,
  emailPasswordPlaceholder,
  emailSettingsFormFromSettings,
  validateEmailSettingsForm,
  type EmailProviderId,
  type EmailSettingsFormState,
} from '../utils/emailForms';
import './EmailSettings.css';

// Admin-only SMTP settings for disconnect-alert emails (route is gated in
// App.tsx like Infrastructure). The password follows the write-only contract:
// the form never displays the stored password, an untouched field sends
// nothing, and only the explicit "remove password" action sends null.
export function EmailSettings() {
  const { t } = useTranslation();
  useDocumentTitle(t('emailSettings.title'));
  const toast = useToast();
  const settingsQuery = useEmailSettingsQuery();
  const updateMutation = useUpdateEmailSettingsMutation();
  const testMutation = useTestEmailMutation();

  const settings = settingsQuery.data;
  const [form, setForm] = useState<EmailSettingsFormState | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const [testTo, setTestTo] = useState('');
  const [testError, setTestError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<EmailTestResult | null>(null);
  const [testFailure, setTestFailure] = useState<FriendlyErrorInfo | null>(null);

  // Unsaved edits must survive a background refetch (window-focus refetch is global): hydrate
  // only while the form is pristine. A successful save clears the flag, so the cache-seeded
  // settings re-hydrate the form (and clear the typed password) as before.
  const dirtyRef = useRef(false);
  const hydratedSettingsRef = useRef<unknown>(null);

  useEffect(() => {
    if (!settings || settings === hydratedSettingsRef.current) return;
    hydratedSettingsRef.current = settings;
    if (form === null || !dirtyRef.current) setForm(emailSettingsFormFromSettings(settings));
  }, [settings, form]);

  // Error BEFORE the spinner gate: on an initial failure form/settings stay null, so checking
  // the spinner first would spin forever with the error branch unreachable.
  if (settingsQuery.isError && !form) {
    return (
      <div className="email-settings-page">
        <PageHeader title={t('emailSettings.title')} subtitle={t('emailSettings.subtitle')} />
        <section className="es-card">
          <div className="es-alert error" role="alert">
            <AlertTriangle size={18} />
            <span>{settingsQuery.error instanceof Error ? settingsQuery.error.message : t('common.unknownError')}</span>
            <button type="button" className="btn-secondary" onClick={() => void settingsQuery.refetch()}>
              {t('common.retry')}
            </button>
          </div>
        </section>
      </div>
    );
  }

  if (settingsQuery.isLoading || !form || !settings) {
    return (
      <div className="email-settings-page">
        <PageHeader title={t('emailSettings.title')} subtitle={t('emailSettings.subtitle')} />
        <section className="es-card es-loading">
          <Loader2 className="animate-spin" size={32} />
        </section>
      </div>
    );
  }

  const patch = (next: Partial<EmailSettingsFormState>) => {
    dirtyRef.current = true;
    setForm(current => (current ? { ...current, ...next } : current));
  };

  // A field the environment overrides (SMTP_* / EMAIL_ENABLED) keeps its stored
  // value shadowed; say so under the field, like Infrastructure's env-pin note,
  // so a save that "did nothing" explains itself.
  const envNote = (field: string) =>
    settings.envOverrides?.includes(field) ? (
      <p className="es-env-note">
        <AlertTriangle size={14} /> {t('emailSettings.form.envOverrideNote')}
      </p>
    ) : null;

  const handleSave = async (event: FormEvent) => {
    event.preventDefault();
    if (updateMutation.isPending) return;
    const validationError = validateEmailSettingsForm(form, { passwordSet: settings.passwordSet });
    if (validationError) {
      setFormError(t(`emailSettings.errors.${validationError.key}`));
      return;
    }
    setFormError(null);
    try {
      await updateMutation.mutateAsync(buildEmailSettingsPayload(form));
      dirtyRef.current = false;
      toast.success(t('emailSettings.toasts.saved'));
    } catch (err) {
      showFriendlyError(toast, t('emailSettings.toasts.actionFailedTitle'), err, t('common.unknownError'));
    }
  };

  const handleTest = async (event: FormEvent) => {
    event.preventDefault();
    if (testMutation.isPending) return;
    const built = buildEmailTestPayload(testTo);
    if ('errorKey' in built) {
      setTestError(t(`emailSettings.errors.${built.errorKey}`));
      setTestResult(null);
      return;
    }
    setTestError(null);
    setTestResult(null);
    setTestFailure(null);
    try {
      const result = await testMutation.mutateAsync(built.to);
      if (result.ok) {
        setTestResult(result);
      } else {
        // Defensive: the API reports SMTP failures as HTTP errors (handled below), but an
        // ok:false body must still surface as a failure, never as silence.
        setTestFailure(friendlyErrorFrom(new Error(result.message), t('common.unknownError')));
      }
    } catch (err) {
      setTestFailure(friendlyErrorFrom(err, t('common.unknownError')));
    }
  };

  return (
    <div className="email-settings-page">
      <PageHeader title={t('emailSettings.title')} subtitle={t('emailSettings.subtitle')} />

      <section className="es-card">
        <div className="es-card-head">
          <Mail size={20} />
          <h2 className="es-section-title">{t('emailSettings.form.title')}</h2>
          <span className={`es-badge ${form.enabled ? 'on' : ''}`}>
            {form.enabled ? t('emailSettings.form.enabledBadge') : t('emailSettings.form.disabledBadge')}
          </span>
        </div>

        <form className="es-form" onSubmit={handleSave} noValidate>
          {formError && (
            <div className="es-alert error" role="alert">
              <AlertTriangle size={18} />
              <span>{formError}</span>
            </div>
          )}

          <div className="es-toggle-row">
            <div className="es-toggle-info">
              <span>{t('emailSettings.form.enabled')}</span>
              <small>{t('emailSettings.form.enabledHint')}</small>
            </div>
            <label className="es-toggle-switch">
              <input
                type="checkbox"
                checked={form.enabled}
                onChange={event => patch({ enabled: event.target.checked })}
                aria-label={t('emailSettings.form.enabled')}
              />
              <span className="es-toggle-slider"></span>
            </label>
          </div>
          {envNote('enabled')}

          <div className="es-field">
            <label htmlFor="es-provider">{t('emailSettings.form.provider')}</label>
            <select
              id="es-provider"
              className="es-select"
              value={form.provider}
              onChange={event => {
                dirtyRef.current = true;
                setForm(current =>
                  current ? applyEmailProvider(current, event.target.value as EmailProviderId) : current,
                );
              }}
            >
              <option value="gmail">{t('emailSettings.form.providers.gmail')}</option>
              <option value="outlook">{t('emailSettings.form.providers.outlook')}</option>
              <option value="yahoo">{t('emailSettings.form.providers.yahoo')}</option>
              <option value="manual">{t('emailSettings.form.providers.manual')}</option>
            </select>
            <p className="es-hint">{t('emailSettings.form.providerHint')}</p>
          </div>

          {form.provider !== 'manual' ? (
            <>
              <div className="es-grid two">
                <div className="es-field">
                  <label htmlFor="es-sender-email">{t('emailSettings.form.senderEmail')}</label>
                  <input
                    id="es-sender-email"
                    type="email"
                    inputMode="email"
                    autoComplete="email"
                    value={form.senderEmail}
                    onChange={event => patch({ senderEmail: event.target.value })}
                    placeholder={t('emailSettings.form.senderEmailPlaceholder')}
                    maxLength={254}
                  />
                  <p className="es-hint">{t('emailSettings.form.senderEmailHint')}</p>
                  {envNote('username')}
                  {envNote('fromAddress')}
                </div>
                <div className="es-field">
                  <label htmlFor="es-app-password">{t('emailSettings.form.appPassword')}</label>
                  <div className="es-password-row">
                    <input
                      id="es-app-password"
                      type="password"
                      autoComplete="new-password"
                      value={form.password}
                      onChange={event => patch({ password: event.target.value, clearPassword: false })}
                      placeholder={emailPasswordPlaceholder(settings) || t('emailSettings.form.appPasswordPlaceholder')}
                      maxLength={512}
                      disabled={form.clearPassword}
                    />
                    {settings.passwordSet && !form.clearPassword && (
                      <button
                        type="button"
                        className="btn-secondary"
                        onClick={() => patch({ clearPassword: true, password: '' })}
                      >
                        <KeyRound size={16} />
                        {t('emailSettings.form.removePassword')}
                      </button>
                    )}
                    {form.clearPassword && (
                      <button type="button" className="btn-secondary" onClick={() => patch({ clearPassword: false })}>
                        {t('emailSettings.form.keepPassword')}
                      </button>
                    )}
                  </div>
                  <p className="es-hint">
                    {form.clearPassword
                      ? t('emailSettings.form.passwordWillBeRemoved')
                      : settings.passwordSet
                        ? t('emailSettings.form.passwordSetHint')
                        : t('emailSettings.form.appPasswordHint')}
                  </p>
                  {envNote('password')}
                </div>
              </div>

              <div className="es-field">
                <label htmlFor="es-simple-from-name">{t('emailSettings.form.fromName')}</label>
                <input
                  id="es-simple-from-name"
                  value={form.fromName}
                  onChange={event => patch({ fromName: event.target.value })}
                  placeholder={t('emailSettings.form.fromNamePlaceholder')}
                  maxLength={255}
                />
                <p className="es-hint">{t('emailSettings.form.fromNameOptionalHint')}</p>
                {envNote('fromName')}
              </div>

              <div className="es-help-box">
                <p>{t(`emailSettings.form.providerHelp.${form.provider}`)}</p>
                <a href={EMAIL_PROVIDER_PRESETS[form.provider].appPasswordUrl} target="_blank" rel="noreferrer">
                  {t('emailSettings.form.appPasswordLink')} <ExternalLink size={14} />
                </a>
                <p className="es-hint">{t('emailSettings.form.simpleTransportHint')}</p>
                {envNote('host')}
                {envNote('port')}
                {envNote('secure')}
              </div>
            </>
          ) : (
            <>
              <div className="es-grid host-port">
                <div className="es-field">
                  <label htmlFor="es-host">{t('common.host')}</label>
                  <input
                    id="es-host"
                    value={form.host}
                    onChange={event => patch({ host: event.target.value })}
                    placeholder={t('emailSettings.form.hostPlaceholder')}
                    maxLength={255}
                    autoComplete="off"
                  />
                  {envNote('host')}
                </div>
                <div className="es-field">
                  <label htmlFor="es-port">{t('common.port')}</label>
                  <input
                    id="es-port"
                    type="number"
                    min={1}
                    max={65535}
                    step={1}
                    value={form.port}
                    onChange={event => patch({ port: event.target.value })}
                  />
                  {envNote('port')}
                </div>
              </div>

              <div className="es-toggle-row">
                <div className="es-toggle-info">
                  <span>{t('emailSettings.form.secure')}</span>
                  <small>{t('emailSettings.form.secureHint')}</small>
                </div>
                <label className="es-toggle-switch">
                  <input
                    type="checkbox"
                    checked={form.secure}
                    onChange={event => patch({ secure: event.target.checked })}
                    aria-label={t('emailSettings.form.secure')}
                  />
                  <span className="es-toggle-slider"></span>
                </label>
              </div>
              {envNote('secure')}

              <div className="es-grid two">
                <div className="es-field">
                  <label htmlFor="es-username">{t('common.username')}</label>
                  <input
                    id="es-username"
                    value={form.username}
                    onChange={event => patch({ username: event.target.value })}
                    placeholder={t('emailSettings.form.usernamePlaceholder')}
                    maxLength={255}
                    autoComplete="off"
                  />
                  {envNote('username')}
                </div>
                <div className="es-field">
                  <label htmlFor="es-password">{t('common.password')}</label>
                  <div className="es-password-row">
                    <input
                      id="es-password"
                      type="password"
                      autoComplete="new-password"
                      value={form.password}
                      onChange={event => patch({ password: event.target.value, clearPassword: false })}
                      placeholder={emailPasswordPlaceholder(settings) || t('emailSettings.form.passwordPlaceholder')}
                      maxLength={512}
                      disabled={form.clearPassword}
                    />
                    {settings.passwordSet && !form.clearPassword && (
                      <button
                        type="button"
                        className="btn-secondary"
                        onClick={() => patch({ clearPassword: true, password: '' })}
                      >
                        <KeyRound size={16} />
                        {t('emailSettings.form.removePassword')}
                      </button>
                    )}
                    {form.clearPassword && (
                      <button type="button" className="btn-secondary" onClick={() => patch({ clearPassword: false })}>
                        {t('emailSettings.form.keepPassword')}
                      </button>
                    )}
                  </div>
                  <p className="es-hint">
                    {form.clearPassword
                      ? t('emailSettings.form.passwordWillBeRemoved')
                      : settings.passwordSet
                        ? t('emailSettings.form.passwordSetHint')
                        : t('emailSettings.form.passwordHint')}
                  </p>
                  {envNote('password')}
                </div>
              </div>

              <div className="es-grid two">
                <div className="es-field">
                  <label htmlFor="es-from-name">{t('emailSettings.form.fromName')}</label>
                  <input
                    id="es-from-name"
                    value={form.fromName}
                    onChange={event => patch({ fromName: event.target.value })}
                    placeholder={t('emailSettings.form.fromNamePlaceholder')}
                    maxLength={255}
                  />
                  {envNote('fromName')}
                </div>
                <div className="es-field">
                  <label htmlFor="es-from-address">{t('emailSettings.form.fromAddress')}</label>
                  <input
                    id="es-from-address"
                    type="email"
                    inputMode="email"
                    value={form.fromAddress}
                    onChange={event => patch({ fromAddress: event.target.value })}
                    placeholder={t('emailSettings.form.fromAddressPlaceholder')}
                    maxLength={254}
                  />
                  <p className="es-hint">{t('emailSettings.form.fromAddressHint')}</p>
                  {envNote('fromAddress')}
                </div>
              </div>
            </>
          )}

          <div className="es-field narrow">
            <label htmlFor="es-cooldown">{t('emailSettings.form.cooldown')}</label>
            <input
              id="es-cooldown"
              type="number"
              min={0}
              max={1440}
              step={1}
              value={form.alertCooldownMinutes}
              onChange={event => patch({ alertCooldownMinutes: event.target.value })}
            />
            <p className="es-hint">{t('emailSettings.form.cooldownHint')}</p>
          </div>

          <div className="es-toggle-row">
            <div className="es-toggle-info">
              <span>{t('emailSettings.form.failureAlert')}</span>
              <small>{t('emailSettings.form.failureAlertHint')}</small>
            </div>
            <label className="es-toggle-switch">
              <input
                type="checkbox"
                checked={form.failureAlertEnabled}
                onChange={event => patch({ failureAlertEnabled: event.target.checked })}
                aria-label={t('emailSettings.form.failureAlert')}
              />
              <span className="es-toggle-slider"></span>
            </label>
          </div>

          <div className="es-grid">
            <div className="es-field narrow">
              <label htmlFor="es-failure-threshold">{t('emailSettings.form.failureThreshold')}</label>
              <input
                id="es-failure-threshold"
                type="number"
                min={1}
                max={100}
                step={1}
                value={form.failureAlertThresholdPercent}
                onChange={event => patch({ failureAlertThresholdPercent: event.target.value })}
              />
              <p className="es-hint">{t('emailSettings.form.failureThresholdHint')}</p>
            </div>
            <div className="es-field narrow">
              <label htmlFor="es-failure-window">{t('emailSettings.form.failureWindow')}</label>
              <input
                id="es-failure-window"
                type="number"
                min={5}
                max={1440}
                step={1}
                value={form.failureAlertWindowMinutes}
                onChange={event => patch({ failureAlertWindowMinutes: event.target.value })}
              />
              <p className="es-hint">{t('emailSettings.form.failureWindowHint')}</p>
            </div>
            <div className="es-field narrow">
              <label htmlFor="es-failure-min-attempts">{t('emailSettings.form.failureMinAttempts')}</label>
              <input
                id="es-failure-min-attempts"
                type="number"
                min={1}
                max={10000}
                step={1}
                value={form.failureAlertMinAttempts}
                onChange={event => patch({ failureAlertMinAttempts: event.target.value })}
              />
              <p className="es-hint">{t('emailSettings.form.failureMinAttemptsHint')}</p>
            </div>
            <div className="es-field narrow">
              <label htmlFor="es-failure-cooldown">{t('emailSettings.form.failureCooldown')}</label>
              <input
                id="es-failure-cooldown"
                type="number"
                min={0}
                max={1440}
                step={1}
                value={form.failureAlertCooldownMinutes}
                onChange={event => patch({ failureAlertCooldownMinutes: event.target.value })}
              />
              <p className="es-hint">{t('emailSettings.form.failureCooldownHint')}</p>
            </div>
          </div>

          <div className="es-field">
            <label htmlFor="es-logo-url">{t('emailSettings.form.logoUrl')}</label>
            <input
              id="es-logo-url"
              type="url"
              inputMode="url"
              autoComplete="off"
              value={form.logoUrl}
              onChange={event => patch({ logoUrl: event.target.value })}
              placeholder={t('emailSettings.form.logoUrlPlaceholder')}
              maxLength={1024}
            />
            <p className="es-hint">{t('emailSettings.form.logoUrlHint')}</p>
            {envNote('logoUrl')}
          </div>

          <div className="es-actions">
            <button type="submit" className="btn-primary" disabled={updateMutation.isPending}>
              {updateMutation.isPending ? <Loader2 size={16} className="animate-spin" /> : <Save size={16} />}
              {t('emailSettings.form.save')}
            </button>
          </div>
        </form>
      </section>

      <section className="es-card">
        <h2 className="es-section-title">{t('emailSettings.test.title')}</h2>
        <p className="es-hint">{t('emailSettings.test.hint')}</p>

        <form className="es-test-form" onSubmit={handleTest} noValidate>
          <div className="es-field grow">
            <label htmlFor="es-test-to">{t('emailSettings.test.recipient')}</label>
            <input
              id="es-test-to"
              type="email"
              inputMode="email"
              autoComplete="email"
              value={testTo}
              onChange={event => {
                setTestTo(event.target.value);
                setTestError(null);
              }}
              placeholder={t('emailSettings.test.recipientPlaceholder')}
              maxLength={254}
              aria-invalid={testError !== null}
            />
            {testError && (
              <span className="es-field-error" role="alert">
                {testError}
              </span>
            )}
          </div>
          <button type="submit" className="btn-primary" disabled={testMutation.isPending}>
            {testMutation.isPending ? <Loader2 size={16} className="animate-spin" /> : <Send size={16} />}
            {t('emailSettings.test.send')}
          </button>
        </form>

        {testResult?.ok && (
          <div className="es-alert success" role="alert">
            <CheckCircle2 size={18} />
            <div>
              <p>{t('emailSettings.test.success')}</p>
              {testResult.message && <p className="es-server-message">{testResult.message}</p>}
            </div>
          </div>
        )}
        {testFailure && (
          <div>
            <p className="es-test-failed-label">{t('emailSettings.test.failed')}</p>
            <FriendlyErrorNotice error={testFailure} />
          </div>
        )}
      </section>
    </div>
  );
}
