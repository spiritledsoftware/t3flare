// The Settings page's paths on the t3 host (ADR-0026), and the Change page's under them (ADR-0035, plan D10): one place,
// so its routes, its page, the Change page, its script and the Settings server's links cannot drift apart.

/** The Settings page, behind the `/_t3flare` Access application. */
export const SETTINGS_PAGE_PATH = "/_t3flare/settings";

export type SettingsNavGroup = "overview" | "agent" | "operations";

export interface SettingsRouteMeta {
  readonly slug: SettingsSlug;
  readonly title: string;
  readonly group: SettingsNavGroup;
  readonly icon: "status" | "alert" | "container" | "skills" | "extensions" | "key" | "folder" | "server" | "audit";
  /** Legacy `#<id>` prefixes on the old single-page Settings URL that redirect to this route. */
  readonly legacyPrefixes?: ReadonlyArray<string>;
}

/** The 10 dedicated per-sidebar-item Settings routes, in sidebar order (single source of truth). */
export const SETTINGS_ROUTES = [
  { slug: "status", title: "Status", group: "overview", icon: "status" },
  { slug: "changes", title: "Open changes", group: "overview", icon: "alert" },
  {
    slug: "environment",
    title: "Environment",
    group: "agent",
    icon: "container",
    legacyPrefixes: ["environment-"],
  },
  {
    slug: "skills",
    title: "Skills",
    group: "agent",
    icon: "skills",
    legacyPrefixes: ["skill-", "install-skill"],
  },
  {
    slug: "tools",
    title: "Tools",
    group: "agent",
    icon: "extensions",
    legacyPrefixes: ["mcp-t3-code"],
  },
  {
    slug: "extensions",
    title: "Extensions",
    group: "agent",
    icon: "extensions",
    legacyPrefixes: ["ext-"],
  },
  {
    slug: "endpoints",
    title: "Model endpoints",
    group: "agent",
    icon: "key",
    legacyPrefixes: ["endpoint-", "sign-in-"],
  },
  {
    slug: "workspaces",
    title: "Workspaces",
    group: "operations",
    icon: "folder",
    legacyPrefixes: ["grace-"],
  },
  {
    slug: "settings-server",
    title: "Settings server",
    group: "operations",
    icon: "server",
    legacyPrefixes: ["srv-"],
  },
  { slug: "audit", title: "Audit log", group: "operations", icon: "audit" },
] as const;

export type SettingsSlug = (typeof SETTINGS_ROUTES)[number]["slug"];

export const SETTINGS_SLUGS: ReadonlyArray<SettingsSlug> = SETTINGS_ROUTES.map((route) => route.slug);

export const SETTINGS_ROUTE_BY_SLUG: Readonly<Record<SettingsSlug, SettingsRouteMeta>> = Object.fromEntries(
  SETTINGS_ROUTES.map((route) => [route.slug, route]),
) as Readonly<Record<SettingsSlug, SettingsRouteMeta>>;

export const isSettingsSlug = (value: string): value is SettingsSlug =>
  Object.prototype.hasOwnProperty.call(SETTINGS_ROUTE_BY_SLUG, value);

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
