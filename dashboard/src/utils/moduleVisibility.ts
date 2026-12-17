// Dashboard module visibility (GET /settings/ui): the admin picks which sidebar
// menus are shown; everyone else just sees the result. `enabledModules: null`
// means every module is enabled (the pre-feature default). The dashboard home
// and the general Settings page (which hosts these toggles) are core and
// always shown; the Sessions route stays reachable even when its menu is
// hidden because Send depends on session connection/QR.

/** Every sidebar nav key, in sidebar order (mirrors backend UI_MODULE_KEYS). */
export const MODULE_KEYS = [
  'dashboard',
  'onboarding',
  'sessions',
  'webhooks',
  'templates',
  'users',
  'send',
  'phonebook',
  'autoreply',
  'submission',
  'followUp',
  'rotator',
  'flow',
  'ai',
  'messageHistory',
  'invoices',
  'packages',
  'infrastructure',
  'emailSettings',
  'plugins',
  'logs',
] as const;

export type ModuleKey = (typeof MODULE_KEYS)[number];

/** Modules the admin can toggle (everything except the always-on dashboard home). */
export const TOGGLEABLE_MODULE_KEYS = MODULE_KEYS.filter(key => key !== 'dashboard');

/** True when the module's menu should render. Null list = all enabled. */
export function isModuleEnabled(key: string, enabledModules: string[] | null | undefined): boolean {
  if (key === 'dashboard' || key === 'settings' || key === 'dashboardMenus') return true;
  if (!enabledModules) return true;
  return enabledModules.includes(key);
}

/**
 * True when the module's route may render. Same as the menu rule, except
 * Sessions stays routable while menu-hidden (Send needs its QR/connect flow).
 * The Settings route is never gated: it hosts the visibility toggles, so
 * hiding menus must never lock the admin out of undoing the change.
 */
export function isRouteEnabled(key: string, enabledModules: string[] | null | undefined): boolean {
  if (key === 'sessions' || key === 'settings') return true;
  return isModuleEnabled(key, enabledModules);
}

/** Filter nav items by module visibility (role/scoped filters apply separately). */
export function filterNavItemsByModules<T extends { key: string }>(
  items: readonly T[],
  enabledModules: string[] | null | undefined,
): T[] {
  return items.filter(item => isModuleEnabled(item.key, enabledModules));
}

/**
 * The PUT payload for a checkbox selection: when every toggleable module is
 * selected, send null ("all enabled") so modules added in future releases
 * appear by default instead of being silently hidden by an old list.
 */
export function moduleSelectionPayload(selected: ReadonlySet<string>): string[] | null {
  const keys = TOGGLEABLE_MODULE_KEYS.filter(key => selected.has(key));
  return keys.length === TOGGLEABLE_MODULE_KEYS.length ? null : keys;
}

/** Checkbox selection for an effective list (null = everything selected). */
export function moduleSelectionFromEnabled(enabledModules: string[] | null | undefined): Set<string> {
  if (!enabledModules) return new Set(TOGGLEABLE_MODULE_KEYS);
  return new Set(TOGGLEABLE_MODULE_KEYS.filter(key => enabledModules.includes(key)));
}
