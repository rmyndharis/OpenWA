import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, LayoutGrid, Loader2, Save } from 'lucide-react';
import { useUiSettingsQuery, useUpdateUiSettingsMutation } from '../hooks/queries';
import { useToast } from '../hooks/useToast';
import { showFriendlyError } from '../utils/friendlyError';
import { TOGGLEABLE_MODULE_KEYS, moduleSelectionFromEnabled, moduleSelectionPayload } from '../utils/moduleVisibility';
import './ModuleVisibilityCard.css';

// Admin card (Settings → Dashboard menus) for choosing which sidebar
// menus the dashboard shows. Unchecked menus disappear
// from the sidebar for everyone and their routes redirect home; the dashboard
// home is core and always shown. Saving with everything checked stores "all
// enabled" (null), so menus added by future releases appear by default.
export function ModuleVisibilityCard() {
  const { t } = useTranslation();
  const toast = useToast();
  const settingsQuery = useUiSettingsQuery();
  const updateMutation = useUpdateUiSettingsMutation();

  const settings = settingsQuery.data;
  const [selected, setSelected] = useState<Set<string> | null>(null);

  // Pristine-hydration rule: a background refetch must not clobber unsaved
  // checkbox edits.
  const dirtyRef = useRef(false);
  const hydratedRef = useRef<unknown>(null);

  useEffect(() => {
    if (!settings || settings === hydratedRef.current) return;
    hydratedRef.current = settings;
    if (selected === null || !dirtyRef.current) {
      setSelected(moduleSelectionFromEnabled(settings.enabledModules));
    }
  }, [settings, selected]);

  const toggle = (key: string, checked: boolean) => {
    dirtyRef.current = true;
    setSelected(current => {
      const next = new Set(current ?? []);
      if (checked) next.add(key);
      else next.delete(key);
      return next;
    });
  };

  const save = async (payload: string[] | null) => {
    if (updateMutation.isPending) return;
    try {
      await updateMutation.mutateAsync(payload);
      dirtyRef.current = false;
      toast.success(t('settings.modules.saved'));
    } catch (err) {
      showFriendlyError(toast, t('emailSettings.toasts.actionFailedTitle'), err, t('common.unknownError'));
    }
  };

  return (
    <section className="module-visibility-card">
      <div className="mvc-card-head">
        <LayoutGrid size={20} />
        <h2 className="mvc-section-title">{t('settings.modules.title')}</h2>
      </div>
      <p className="mvc-hint">{t('settings.modules.hint')}</p>

      {settingsQuery.isError && !settings ? (
        <div className="mvc-alert error" role="alert">
          <AlertTriangle size={18} />
          <span>{t('settings.modules.loadError')}</span>
          <button type="button" className="btn-secondary" onClick={() => void settingsQuery.refetch()}>
            {t('common.retry')}
          </button>
        </div>
      ) : !settings || !selected ? (
        <div className="mvc-modules-loading">
          <Loader2 className="animate-spin" size={24} />
        </div>
      ) : (
        <>
          {settings.envOverride && (
            <p className="mvc-env-note">
              <AlertTriangle size={14} /> {t('settings.modules.envOverrideNote')}
            </p>
          )}

          <div className="mvc-modules-grid">
            <label className="mvc-module-check is-core">
              <input type="checkbox" checked disabled aria-label={t('nav.dashboard')} />
              <span>{t('nav.dashboard')}</span>
              <small>{t('settings.modules.alwaysShown')}</small>
            </label>
            <label className="mvc-module-check is-core">
              <input type="checkbox" checked disabled aria-label={t('nav.settings')} />
              <span>{t('nav.settings')}</span>
              <small>{t('settings.modules.alwaysShown')}</small>
            </label>
            {TOGGLEABLE_MODULE_KEYS.map(key => (
              <label key={key} className="mvc-module-check">
                <input
                  type="checkbox"
                  checked={selected.has(key)}
                  onChange={event => toggle(key, event.target.checked)}
                  aria-label={t(`nav.${key}`)}
                />
                <span>{t(`nav.${key}`)}</span>
              </label>
            ))}
          </div>

          <div className="mvc-actions">
            <button
              type="button"
              className="btn-primary"
              disabled={updateMutation.isPending}
              onClick={() => void save(moduleSelectionPayload(selected))}
            >
              {updateMutation.isPending ? <Loader2 size={16} className="animate-spin" /> : <Save size={16} />}
              {t('settings.modules.save')}
            </button>
            <button
              type="button"
              className="btn-secondary"
              disabled={updateMutation.isPending}
              onClick={() => void save(null)}
            >
              {t('settings.modules.showAll')}
            </button>
          </div>
        </>
      )}
    </section>
  );
}
