// The Settings page's paths on the t3 host (ADR-0026), and the Change page's under them (ADR-0035, plan D10): one place,
// so its routes, its page, the Change page, its script and the Settings server's links cannot drift apart.

/** The Settings page, behind the `/_t3flare` Access application. */
export const SETTINGS_PAGE_PATH = "/_t3flare/settings";

/** The 10 dedicated per-sidebar-item Settings routes, in sidebar order. */
export const SETTINGS_SLUGS = [
  "status",
  "changes",
  "environment",
  "skills",
  "tools",
  "extensions",
  "endpoints",
  "workspaces",
  "settings-server",
  "audit",
] as const;

export type SettingsSlug = (typeof SETTINGS_SLUGS)[number];

export const isSettingsSlug = (value: string): value is SettingsSlug =>
  (SETTINGS_SLUGS as ReadonlyArray<string>).includes(value);

/** One Settings route's path: `/_t3flare/settings/<slug>`. */
export const settingsPagePath = (slug: SettingsSlug): string => `${SETTINGS_PAGE_PATH}/${slug}`;

/** Where the Settings page was (as the Harness panel) until 2026-11-20: its old links (bookmarks, past refusals, sent Change links) redirect. */
const MOVED_FROM_PATH = "/_t3flare/harness";

/** The Settings page path an old one moved to, or `undefined` for any other path. */
export const movedSettingsPagePath = (pathname: string): string | undefined =>
  pathname === MOVED_FROM_PATH || pathname.startsWith(`${MOVED_FROM_PATH}/`)
    ? `${SETTINGS_PAGE_PATH}${pathname.slice(MOVED_FROM_PATH.length)}`
    : undefined;

/** The Settings page's Open changes route. */
export const OPEN_CHANGES_PATH = settingsPagePath("changes");

/** The Change pages: `<CHANGES_PATH>/<id>`. */
export const CHANGES_PATH = `${SETTINGS_PAGE_PATH}/changes`;

/** The Change pages' API: `GET` lists them, `POST <CHANGES_API_PATH>/<id>` answers one. */
export const CHANGES_API_PATH = `${SETTINGS_PAGE_PATH}/api/changes`;

/** One Change page's path. */
export const changePagePath = (id: string): string => `${CHANGES_PATH}/${encodeURIComponent(id)}`;
