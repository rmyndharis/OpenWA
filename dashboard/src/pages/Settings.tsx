import { useTranslation } from 'react-i18next';
import { ModuleVisibilityCard } from '../components/ModuleVisibilityCard';
import { PageHeader } from '../components/PageHeader';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import './Settings.css';

// General admin settings surface. Hosts the dashboard-menus (module
// visibility) card, which used to sit on the Email Settings page even though
// it has nothing to do with email. This route is admin-only and never hidden
// by module visibility, so the toggles can always be reached to undo a change.
export function Settings() {
  const { t } = useTranslation();
  useDocumentTitle(t('settings.title'));

  return (
    <div className="settings-page">
      <PageHeader title={t('settings.title')} subtitle={t('settings.subtitle')} />
      <ModuleVisibilityCard />
    </div>
  );
}
