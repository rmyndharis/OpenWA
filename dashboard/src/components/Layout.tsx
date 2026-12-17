import { useState, useEffect, useRef } from 'react';
import { NavLink, Outlet, useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
  LayoutDashboard,
  Smartphone,
  Webhook,
  FileText,
  ClipboardList,
  LogOut,
  Send,
  Server,
  Puzzle,
  Sun,
  Moon,
  Monitor,
  Palette,
  Menu,
  X,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  LayoutGrid,
  Languages,
  BookUser,
  Users,
  History,
  Receipt,
  Package,
  MessagesSquare,
  ClipboardCheck,
  Timer,
  Shuffle,
  Workflow,
  Bot,
  Mail,
  Rocket,
  Settings as SettingsIcon,
} from 'lucide-react';
import { useTheme, type Theme } from '../hooks/useTheme';
import { type UserRole } from '../hooks/useRole';
import { useUiSettingsQuery } from '../hooks/queries';
import { filterNavItemsByModules } from '../utils/moduleVisibility';
import { languageOptions, resolveSupportedLanguage, rtlLanguages, type SupportedLanguage } from '../i18n';
import { healthApi } from '../services/api';
import './Layout.css';

interface LayoutProps {
  onLogout: () => void;
  userRole: UserRole | null;
  // Session-confined credentials (allowedSessions set) cannot reach @RequireUnscopedKey routes.
  scoped: boolean;
}

const allNavItems = [
  { to: '/', icon: LayoutDashboard, key: 'dashboard' as const, adminOnly: false, scopedHidden: false },
  // Guided first-setup wizard; always reachable so a dismissed/completed wizard can be reopened.
  { to: '/onboarding', icon: Rocket, key: 'onboarding' as const, adminOnly: false, scopedHidden: false },
  { to: '/sessions', icon: Smartphone, key: 'sessions' as const, adminOnly: false, scopedHidden: false },
  { to: '/webhooks', icon: Webhook, key: 'webhooks' as const, adminOnly: true, scopedHidden: false },
  { to: '/templates', icon: ClipboardList, key: 'templates' as const, adminOnly: false, scopedHidden: false },
  { to: '/send', icon: Send, key: 'send' as const, adminOnly: false, scopedHidden: false },
  { to: '/phonebook', icon: BookUser, key: 'phonebook' as const, adminOnly: false, scopedHidden: false },
  { to: '/autoreply', icon: MessagesSquare, key: 'autoreply' as const, adminOnly: false, scopedHidden: false },
  { to: '/submission', icon: ClipboardCheck, key: 'submission' as const, adminOnly: false, scopedHidden: false },
  { to: '/follow-up', icon: Timer, key: 'followUp' as const, adminOnly: false, scopedHidden: false },
  { to: '/rotator', icon: Shuffle, key: 'rotator' as const, adminOnly: false, scopedHidden: false },
  { to: '/flow', icon: Workflow, key: 'flow' as const, adminOnly: false, scopedHidden: false },
  { to: '/ai', icon: Bot, key: 'ai' as const, adminOnly: false, scopedHidden: false },
  { to: '/message-history', icon: History, key: 'messageHistory' as const, adminOnly: false, scopedHidden: false },
  { to: '/invoices', icon: Receipt, key: 'invoices' as const, adminOnly: false, scopedHidden: false },
  // Logs is an operational page, so it sits with the operational items above
  // the Settings group — not underneath it, where it read as a submenu child.
  { to: '/logs', icon: FileText, key: 'logs' as const, adminOnly: true, scopedHidden: false },
  // Users and Packages are account/billing management, not system settings,
  // so they stay top-level with the operational group above the divider.
  { to: '/users', icon: Users, key: 'users' as const, adminOnly: true, scopedHidden: true },
  { to: '/packages', icon: Package, key: 'packages' as const, adminOnly: true, scopedHidden: true },
  // Settings is a parent menu for system configuration only (dashboard
  // menus, email, infrastructure, plugins). The parent itself is admin-only
  // and never hidden by module visibility, so the toggles stay reachable to
  // undo a change; each child still follows its own module-visibility key.
  {
    to: '/settings',
    icon: SettingsIcon,
    key: 'settings' as const,
    adminOnly: true,
    scopedHidden: true,
    children: [
      { to: '/settings', icon: LayoutGrid, key: 'dashboardMenus' as const, adminOnly: true, scopedHidden: true },
      { to: '/settings/email', icon: Mail, key: 'emailSettings' as const, adminOnly: true, scopedHidden: true },
      { to: '/infrastructure', icon: Server, key: 'infrastructure' as const, adminOnly: true, scopedHidden: true },
      { to: '/plugins', icon: Puzzle, key: 'plugins' as const, adminOnly: true, scopedHidden: true },
    ],
  },
];

const themeIcons = { light: Sun, dark: Moon, beacon: Palette, system: Monitor };

const themeOptions: { value: Theme; icon: typeof Sun }[] = [
  { value: 'light', icon: Sun },
  { value: 'dark', icon: Moon },
  { value: 'beacon', icon: Palette },
  { value: 'system', icon: Monitor },
];

export function Layout({ onLogout, userRole, scoped }: LayoutProps) {
  const { t, i18n } = useTranslation();
  const { theme, setTheme } = useTheme();
  const ThemeIcon = themeIcons[theme];
  const themeLabel = t(`theme.${theme}`);

  // Admin-chosen module visibility (Settings → Dashboard menus).
  // Missing data (loading or a failed fetch) means "all enabled" — a transient
  // error must never lock menus away.
  const uiSettingsQuery = useUiSettingsQuery();
  const enabledModules = uiSettingsQuery.data?.enabledModules ?? null;

  const visibleByRole = <T extends { adminOnly: boolean; scopedHidden: boolean }>(item: T) =>
    (!item.adminOnly || userRole === 'admin') && !(item.scopedHidden && scoped);
  const navItems = filterNavItemsByModules(
    allNavItems
      .filter(visibleByRole)
      .map(item =>
        'children' in item && item.children
          ? { ...item, children: filterNavItemsByModules(item.children.filter(visibleByRole), enabledModules) }
          : item,
      ),
    enabledModules,
  );

  // Settings submenu: open by default when the current route is one of its
  // children, toggleable otherwise. Collapsed sidebar expands on click so
  // the submenu labels stay reachable.
  const location = useLocation();
  const settingsChildPaths = ['/settings', '/settings/email', '/infrastructure', '/plugins'];
  const inSettings = settingsChildPaths.some(path => location.pathname === path);
  const [settingsOpen, setSettingsOpen] = useState<boolean | null>(null);
  const isSettingsOpen = settingsOpen ?? inSettings;

  const [isCollapsed, setIsCollapsed] = useState(false);
  const [isMobileOpen, setIsMobileOpen] = useState(false);
  const [isMobile, setIsMobile] = useState(window.innerWidth < 768);
  // Show the build-time version immediately, then replace it with the live running version from the
  // backend so a stale-built bundle can't display the wrong number. Falls back silently on error.
  const [version, setVersion] = useState(__APP_VERSION__);
  const [isLanguageMenuOpen, setIsLanguageMenuOpen] = useState(false);
  const languageMenuRef = useRef<HTMLDivElement>(null);
  const [isAppearanceMenuOpen, setIsAppearanceMenuOpen] = useState(false);
  const appearanceMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleResize = () => {
      const mobile = window.innerWidth < 768;
      setIsMobile(mobile);
      if (!mobile) setIsMobileOpen(false);
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  useEffect(() => {
    let active = true;
    healthApi
      .check()
      .then(info => {
        if (active && info?.version) setVersion(info.version);
      })
      .catch(() => {
        /* keep the build-time fallback */
      });
    return () => {
      active = false;
    };
  }, []);

  const handleNavClick = () => {
    if (isMobile) setIsMobileOpen(false);
  };

  useEffect(() => {
    document.body.style.overflow = isMobileOpen ? 'hidden' : '';
    return () => {
      document.body.style.overflow = '';
    };
  }, [isMobileOpen]);

  useEffect(() => {
    if (!isLanguageMenuOpen && !isAppearanceMenuOpen) return;

    const closeOnOutsideClick = (event: MouseEvent) => {
      if (
        !languageMenuRef.current?.contains(event.target as Node) &&
        !appearanceMenuRef.current?.contains(event.target as Node)
      ) {
        setIsLanguageMenuOpen(false);
        setIsAppearanceMenuOpen(false);
      }
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsLanguageMenuOpen(false);
        setIsAppearanceMenuOpen(false);
      }
    };

    document.addEventListener('mousedown', closeOnOutsideClick);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('mousedown', closeOnOutsideClick);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [isLanguageMenuOpen, isAppearanceMenuOpen]);

  const toggleCollapse = () => setIsCollapsed(!isCollapsed);
  const toggleMobile = () => setIsMobileOpen(!isMobileOpen);

  const currentLang = resolveSupportedLanguage(i18n.resolvedLanguage || i18n.language);
  const languageLabel = languageOptions.find(option => option.value === currentLang)?.compactLabel ?? 'EN';
  const changeLanguage = (language: SupportedLanguage) => {
    setIsLanguageMenuOpen(false);
    void i18n.changeLanguage(language);
  };
  const isRtl = rtlLanguages.includes(currentLang);

  return (
    <div className="layout">
      {isMobile && (
        <header className="mobile-header">
          <button className="mobile-menu-btn" onClick={toggleMobile} aria-label={t('common.expand')}>
            {isMobileOpen ? <X size={24} /> : <Menu size={24} />}
          </button>
          <div className="mobile-brand">
            <img src="/goffi-beacon-icon.svg" alt="Goffi Beacon" className="sidebar-logo" />
            <span className="brand-name">{t('common.appName')}</span>
          </div>
          <div style={{ width: 40 }} />
        </header>
      )}

      {isMobile && isMobileOpen && <div className="sidebar-overlay" onClick={() => setIsMobileOpen(false)} />}

      <aside
        className={`sidebar ${isCollapsed ? 'collapsed' : ''} ${isMobile ? 'mobile' : ''} ${isMobileOpen ? 'open' : ''}`}
      >
        <div className="sidebar-header">
          <img src="/goffi-beacon-icon.svg" alt="Goffi Beacon" className="sidebar-logo" />
          {!isCollapsed && (
            <div className="sidebar-brand">
              <span className="brand-name">{t('common.appName')}</span>
              <span className="brand-version">v{version}</span>
            </div>
          )}
        </div>

        {!isMobile && (
          <button
            className="collapse-toggle"
            onClick={toggleCollapse}
            title={isCollapsed ? t('common.expand') : t('common.collapse')}
            aria-label={isCollapsed ? t('common.expand') : t('common.collapse')}
          >
            {isCollapsed ? (
              isRtl ? (
                <ChevronLeft size={16} />
              ) : (
                <ChevronRight size={16} />
              )
            ) : isRtl ? (
              <ChevronRight size={16} />
            ) : (
              <ChevronLeft size={16} />
            )}
          </button>
        )}

        <nav className="sidebar-nav">
          {navItems.map(item => {
            const { to, icon: Icon, key } = item;
            const label = t(`nav.${key}`);
            const children = 'children' in item ? item.children : undefined;
            if (children) {
              return (
                <div key={key} className="nav-group">
                  <div className="nav-divider" aria-hidden="true" />
                  <button
                    type="button"
                    className={`nav-item nav-parent ${inSettings ? 'active' : ''}`}
                    aria-expanded={isSettingsOpen && !isCollapsed}
                    onClick={() => {
                      if (isCollapsed) {
                        setIsCollapsed(false);
                        setSettingsOpen(true);
                      } else {
                        setSettingsOpen(!isSettingsOpen);
                      }
                    }}
                    title={isCollapsed ? label : undefined}
                  >
                    <Icon size={20} />
                    {!isCollapsed && <span className="nav-parent-label">{label}</span>}
                    {!isCollapsed && (
                      <ChevronDown size={16} className={`nav-chevron ${isSettingsOpen ? 'open' : ''}`} />
                    )}
                  </button>
                  {!isCollapsed && isSettingsOpen && (
                    <div className="nav-submenu">
                      {children.map(child => {
                        const ChildIcon = child.icon;
                        return (
                          <NavLink
                            key={child.to}
                            to={child.to}
                            className={({ isActive }) => `nav-item nav-child ${isActive ? 'active' : ''}`}
                            end={child.to === '/settings'}
                            onClick={handleNavClick}
                          >
                            <ChildIcon size={18} />
                            <span>{t(`nav.${child.key}`)}</span>
                          </NavLink>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            }
            return (
              <NavLink
                key={to}
                to={to}
                className={({ isActive }) => `nav-item ${isActive ? 'active' : ''}`}
                end={to === '/'}
                onClick={handleNavClick}
                title={isCollapsed ? label : undefined}
              >
                <Icon size={20} />
                {!isCollapsed && <span>{label}</span>}
              </NavLink>
            );
          })}
        </nav>

        <div className="sidebar-footer">
          <div className="language-menu" ref={languageMenuRef}>
            <button
              className="theme-toggle-btn"
              onClick={() => setIsLanguageMenuOpen(open => !open)}
              title={t('common.language')}
              aria-label={t('common.language')}
              aria-haspopup="menu"
              aria-expanded={isLanguageMenuOpen}
            >
              <Languages size={18} />
              {!isCollapsed && <span>{languageLabel}</span>}
            </button>
            {isLanguageMenuOpen && (
              <div className="language-menu-list" role="menu" aria-label={t('common.language')}>
                {languageOptions.map(option => (
                  <button
                    key={option.value}
                    className={`language-menu-item ${option.value === currentLang ? 'active' : ''}`}
                    onClick={() => changeLanguage(option.value)}
                    role="menuitemradio"
                    aria-checked={option.value === currentLang}
                  >
                    <span>{option.label}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className="appearance-menu" ref={appearanceMenuRef}>
            <button
              className="theme-toggle-btn"
              onClick={() => setIsAppearanceMenuOpen(open => !open)}
              title={t('theme.appearance')}
              aria-label={t('theme.appearance')}
              aria-haspopup="menu"
              aria-expanded={isAppearanceMenuOpen}
            >
              <span className="appearance-button-cue" aria-hidden="true">
                <ThemeIcon size={16} />
              </span>
              {!isCollapsed && <span>{themeLabel}</span>}
            </button>
            {isAppearanceMenuOpen && (
              <div className="appearance-menu-list" role="menu" aria-label={t('theme.appearance')}>
                {themeOptions.map(option => (
                  <button
                    key={option.value}
                    className={`appearance-menu-item ${option.value === theme ? 'active' : ''}`}
                    onClick={() => {
                      setTheme(option.value);
                      setIsAppearanceMenuOpen(false);
                    }}
                    role="menuitemradio"
                    aria-checked={option.value === theme}
                  >
                    <option.icon size={16} />
                    <span>{t(`theme.${option.value}`)}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
          <button className="logout-btn" onClick={onLogout} title={isCollapsed ? t('common.logout') : undefined}>
            <LogOut size={20} />
            {!isCollapsed && <span>{t('common.logout')}</span>}
          </button>
        </div>
      </aside>

      <main className={`main-content ${isCollapsed ? 'expanded' : ''} ${isMobile ? 'mobile' : ''}`}>
        <Outlet />
      </main>
    </div>
  );
}
