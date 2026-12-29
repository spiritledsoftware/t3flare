// @effect-diagnostics globalDate:off globalConsole:off
// The Settings page's routes (ADR-0026, plan §6): the page and its JSON API at `/_t3flare/settings` on the t3 host, behind
// the `/_t3flare` Access application (worker.ts verifies it before this runs; owner, 2026-11-12, back to stock: no admin
// host). Pure over its deps, so the safety rules are tested without a Worker:
//
// - `GET` never changes state. A change is a `POST` with `Content-Type: application/json` (a form post from elsewhere is
//   refused before anything else), an `Origin` (when sent) equal to the configured t3 host (`T3FLARE_HOST`), never the request's, and
//   `Sec-Fetch-Site` (when sent) `same-origin`.
// - The owner in a browser (Access assertion, no admin token) must also send the page's CSRF token (csrf.ts). A script
//   (the stage's service token plus the admin token, checked by worker.ts) sends no cookie a page could ride, so it
//   needs none.
// - Every change is validated against the registry, bumps its entity's revision (the Harness settings' or the
//   Environment settings', ADR-0032), and is written to the audit log with its entity. The changes themselves are the
//   ops called by both doors (ops.ts, plan D1); this file parses a request into one and answers its outcome. A body may
//   carry `expectedRevision` (plan D15): a moved revision is refused with 409.
// - The Change page (plan D10, M4): `GET …/changes/<id>` renders one Open change; `POST …/api/changes/<id>`
//   `{ action, value? }`, behind the same write guard, answers it, and is what applies it. A header value goes from its
//   body to the secret store alone; a sign-in's authorization URL is in its answer alone. `GET …/api/changes` lists them.
// - The Owner clients' Elicitation modes (ADR-0035's 2026-11-15 refinement): `GET …/api/mcp/clients` lists them and
//   `POST …/api/mcp/clients` `{ key, clientName, mode }` or `{ key, clientName, remove: true }`, behind the same write
//   guard, changes one, audited. This is the only place a client's mode is set: the endpoint only reads it.
// - The Workspaces (ADR-0044 §4): `GET …/api/workspaces` (the view), `…/usage?id=` (one row's Files, ADR-0044 §1)
//   and `…/sweep` (the dry Sweep); `POST …/api/workspaces/purge` `{ id, confirm }`, `/restore` `{ id }`, `/stop` `{ id }`
//   and `/sweep`, behind the same write guard: the Owner's own acts (workspaceActions.ts), audited, never Open changes.
import {
  type BaseBuildRecord,
  BUILTIN_TOOLS,
  imageSetupTooLong,
  CONTAINER_SETUP_OUTPUT_STATUS,
  describeBaseBuild,
  describeContainerSetup,
  describeGlobalMise,
  describeStagedCliUpdate,
  ENVIRONMENT_SETTINGS,
  EXTENSIONS,
  mcpServersOf,
  mcpToolName,
  ownEntry,
  PAGE_TOKEN_HOURS,
  readStoredEnvironment,
  readStoredHarness,
  resolveHarness,
  SETTINGS_SERVER,
} from "@t3flare/harness-registry";

import type { AccessCaller } from "../access.ts";
import type { ValueSealer } from "../credentials/sealed.ts";
import { SETTINGS_TOOLS } from "../settings/tools.ts";
import { resolvedForRead } from "./variableSeal.ts";

import { decodeHarnessChange, decodeMcpChange, decodeToolsChange, withoutNulls } from "./changeBodies.ts";

import {
  SKILLS_WRITE_ROUTES,
  type SkillsAnswer,
  type SkillsApiDeps,
  skillsOverview,
  viewSkill,
} from "../skills/api.ts";
import {
  ENDPOINTS_PATHS,
  endpointsChange,
  endpointsDiscover,
  type EndpointsAnswer,
  type EndpointsApiDeps,
  endpointsOverview,
  endpointsSignIn,
} from "../endpoints/api.ts";
import { containerCostTable } from "./containerCost.ts";
import { csrfToken, csrfValid } from "./csrf.ts";
import {
  auditPage,
  changeEnvironment,
  changeExtension,
  changeTools,
  changeMcp,
  changeSkills,
  type OpOptions,
  type OpsDeps,
  type Outcome,
} from "./ops.ts";
import { purgeNow, restore, stop, type ActionOutcome, type WorkspacesApi } from "../agents/workspaceActions.ts";
import { confirmNameOf, sweepPreview, workspacesView } from "../agents/workspaceView.ts";
import { isChangeId } from "../settings/changes.ts";
import { clientNameOf, isOwnerMode, type OwnerClients } from "../settings/clients.ts";
import {
  isRedirectUrisDeployInFlight,
  NO_REDIRECT_URI_DISPATCH,
  type RedirectUrisApi,
  type RedirectUrisDeployRecord,
  redirectUrisViewOf,
  sameRedirectUriList,
  validateRedirectUris,
} from "../settings/redirectUris.ts";
import { CLI_OVERRIDE_LABELS, type CliOverridesStore, describeCliOverrides } from "../updates/cliOverrides.ts";
import { type CliUpdateView, describeCliUpdate } from "../updates/inPlaceCliUpdate.ts";
import { isUpdatableCli, UPDATABLE_CLIS } from "../updates/pins.ts";
import { type Answerer, type ChangesApi, openChangeSummary } from "../settings/openChanges.ts";
import type { OutOfBandConflict } from "../settings/scope.ts";
import { renderChangePage, renderGonePage } from "./changePage.ts";
import { CHANGE_SCRIPT } from "./changePageScript.ts";
import {
  CHANGES_API_PATH,
  CHANGES_PATH,
  changePagePath,
  isSettingsSlug,
  SETTINGS_PAGE_PATH,
  type SettingsSlug,
  settingsPagePath,
} from "./paths.ts";
import {
  pageCsp,
  REDIRECT_SCRIPT,
  renderAuditPage,
  renderChangesPage,
  renderEndpointsPage,
  renderEnvironmentPage,
  renderExtensionsPage,
  renderRedirectShim,
  renderSettingsServerPage,
  renderSkillsPage,
  renderStatusPage,
  renderToolsPage,
  renderWorkspacesPage,
  type ShellMeta,
  SWITCHED_EXTENSIONS_COUNT,
  testBuildView,
} from "./page.ts";
import { AUDIT_API_PATH, TOKEN_PATH } from "./pageScript.ts";
import { type AuditActor, auditWorkspace, type HarnessStore } from "./store.ts";

export const CSRF_HEADER = "x-t3flare-csrf";
/** Where the page asks for a new token (SPI-1366). */
export const TOKEN_API_PATH = TOKEN_PATH;
/**
 * How many audit entries the page shows at once: a page, not a cap (SPI-1366). Show older loads the next from
 * `/api/audit`.
 */
export const AUDIT_PAGE = 50;

export interface HarnessDeps {
  readonly caller: AccessCaller;
  /** The t3 host as configured (`T3FLARE_HOST`): what `Origin` must name. */
  readonly host: string;
  readonly store: HarnessStore;
  /** Seals a secret Variable's value with the Stage's credentials key (ADR-0046). */
  readonly variableSealer?: ValueSealer;
  readonly now?: () => number;
  /** The Container budget DO's state (ADR-0032): its leases, each with the Workspace that holds it when known. */
  readonly budget?: () => Promise<{
    readonly max: number;
    readonly leases: ReadonlyArray<{ readonly holder: string; readonly workspace?: string | null }>;
  }>;
  /** The Environment skills (SPI-1148): their store and GitHub reads. */
  readonly skills?: Omit<SkillsApiDeps, "caller" | "now">;
  /** The Model endpoints (SPI-1162): their store, their model lists' read, and who to tell of a change. */
  readonly endpoints?: EndpointsApiDeps;
  /** The Open changes (plan D8, D10): the Change page, its answers, and the panel's list. */
  readonly changes?: ChangesApi;
  /** The Owner clients' Elicitation modes (clients.ts): listed, set and removed here alone. */
  readonly clients?: OwnerClients;
  /** The Owner-client endpoint's URL, when it is deployed (ADR-0036): what the owner adds to his clients. */
  readonly ownerEndpoint?: string;
  /** The Owner-client redirect URIs (ADR-0053): seeded in DO KV, edited here alone, synced at deploy time. */
  readonly redirectUris?: RedirectUrisApi;
  /** Sparse per-CLI version overrides in DO KV (ADR-0054, #384): displayed and reset on the Status page. */
  readonly cliOverrides?: CliOverridesStore;
  /** Active or most recent staged in-place CLI update status (live Builder phase or persisted outcome). */
  readonly stagedCliUpdate?: () => CliUpdateView | null | Promise<CliUpdateView | null>;
  /** A change moved the Grace (ADR-0043 §5): the Environment DO brings the Sweep forward. */
  readonly sweepSettingsChanged?: () => void;
  /** A change moved what a Base build is made from (ADR-0047 §5): the Environment DO pokes the Builder. */
  readonly baseInputsChanged?: (reason: string) => void;
  /** The Owner's Rebuild of the Base snapshot (ADR-0047 §5): the Builder's record after it. */
  readonly rebuildBase?: () => Promise<BaseBuildRecord>;
  /** The Owner's Test of a proposed Image setup (SPI-1334, ADR-0047 §8): the test Builder's record after it. */
  readonly testBase?: (imageSetup: string) => Promise<BaseBuildRecord>;
  /** The test Builder's own record (SPI-1334): read again while the kept one says building (`refreshedTestRecord`). */
  readonly readTestBase?: () => Promise<BaseBuildRecord>;
  /** The Workspaces section (ADR-0044 §4): the view, the Owner's acts, each Workspace's usage, and the Sweep. */
  readonly workspaces?: WorkspacesApi;
}

export const WORKSPACES_API_PATH = `${SETTINGS_PAGE_PATH}/api/workspaces`;
const WORKSPACES_ACTIONS = ["/purge", "/restore", "/stop", "/sweep"] as const;

export const CLIENTS_API_PATH = `${SETTINGS_PAGE_PATH}/api/mcp/clients`;
export const REDIRECT_URIS_API_PATH = `${SETTINGS_PAGE_PATH}/api/mcp/redirect-uris`;
export const REDIRECT_URIS_APPLIED_API_PATH = `${REDIRECT_URIS_API_PATH}/applied`;
export const CLI_OVERRIDES_API_PATH = `${SETTINGS_PAGE_PATH}/api/cli-overrides`;
export const CLI_OVERRIDES_RESET_API_PATH = `${CLI_OVERRIDES_API_PATH}/reset`;

/** The Owner's Rebuild of the Base snapshot (SPI-1332). */
export const REBUILD_BASE_PATH = `${SETTINGS_PAGE_PATH}/api/base/rebuild`;

/** The Owner's Test of the Image setup in the box (SPI-1334): POST starts one, GET reads the last one's view. */
export const TEST_BASE_PATH = `${SETTINGS_PAGE_PATH}/api/base/test`;

/**
 * The last Test base build's record (SPI-1334), read again from the test Builder while the kept one says building: its
 * reports are not awaited, so a lost one (the last above all) would otherwise leave a test building forever. A read that
 * fails keeps the record kept; the next read tries again.
 */
export const refreshedTestRecord = async (
  store: Pick<HarnessStore, "lastTestBaseBuild" | "noteTestBaseBuild">,
  read: (() => Promise<BaseBuildRecord>) | undefined,
): Promise<BaseBuildRecord | undefined> => {
  const kept = store.lastTestBaseBuild();
  if (kept?.state !== "building" || read === undefined) return kept;
  try {
    store.noteTestBaseBuild(await read());
  } catch (error) {
    console.warn(JSON.stringify({ t3flare: "test-builder-read-failed", error: String(error) }));
  }
  return store.lastTestBaseBuild();
};

/** The last Test base build's record and its view, as the page's script shows it. */
const testAnswer = (record: BaseBuildRecord | undefined) => ({ record: record ?? null, view: testBuildView(record) });

/** The Containers running now, by their Workspaces (a holder's DO id when its Workspace is unknown); null without the budget. */
export const runningContainers = async (
  deps: Pick<HarnessDeps, "budget">,
): Promise<{ readonly count: number; readonly holders: ReadonlyArray<string> } | null> => {
  if (deps.budget === undefined) return null;
  try {
    const { leases } = await deps.budget();
    return { count: leases.length, holders: leases.map((lease) => lease.workspace ?? lease.holder) };
  } catch {
    return null;
  }
};

/** The built-in Settings MCP server as the panel shows it. */
export const mcpOverview = async (deps: HarnessDeps) => {
  const server = mcpServersOf(deps.store.load())[SETTINGS_SERVER]!;
  return [
    {
      name: SETTINGS_SERVER,
      setting: server,
      status: "ok",
      listedAt: null,
      error: null,
      tools: SETTINGS_TOOLS.map((tool) => ({
        name: mcpToolName(SETTINGS_SERVER, tool.name),
        upstream: tool.name,
        class: tool.class,
        hinted: tool.class,
        exposure: ownEntry(server.toolExposure, tool.name) ?? server.exposure,
      })),
      toolExposure: server.toolExposure ?? {},
      refused: [],
    },
  ];
};

export const isSettingsPagePath = (pathname: string) =>
  pathname === SETTINGS_PAGE_PATH || pathname.startsWith(`${SETTINGS_PAGE_PATH}/`);

const SECURITY_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
};

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: SECURITY_HEADERS });
const refused = (status: number, reason: string) =>
  new Response(`${reason}\n`, {
    status,
    headers: { ...SECURITY_HEADERS, "content-type": "text/plain; charset=utf-8" },
  });

const callerName = (caller: AccessCaller) => (caller.kind === "owner" ? `owner:${caller.subject}` : "service-token");

/** The panel's Status (the Settings server's `get_status` reads it too). */
export const harnessStatus = (
  deps: Pick<HarnessDeps, "store" | "skills" | "cliOverrides"> & {
    readonly stagedCliUpdate?: CliUpdateView | null;
  },
) => {
  const stored = deps.store.load();
  const read = deps.store.lastRead();
  const environmentRead = deps.store.lastEnvironmentRead();
  const globalMise = deps.store.lastGlobalMise();
  const containerSetup = deps.store.lastContainerSetup();
  const baseBuild = deps.store.lastBaseBuild();
  const cliOverrides = deps.cliOverrides?.view();
  const cliUpdateText =
    deps.stagedCliUpdate !== undefined
      ? deps.stagedCliUpdate === null
        ? null
        : describeCliUpdate(deps.stagedCliUpdate)
      : baseBuild?.stagedCliUpdate === undefined
        ? null
        : describeStagedCliUpdate(baseBuild.stagedCliUpdate);
  return {
    "settings revision": stored.revision,
    "last taken by a Session (revision)": read?.revision ?? null,
    "last taken by a Session (at)": read === undefined ? null : new Date(read.at).toISOString(),
    "Environment settings revision": deps.store.loadEnvironment().revision,
    ...(deps.skills === undefined ? {} : { "Environment skills revision": deps.skills.store.revision() }),
    "last taken by a Workspace (revision)": environmentRead?.revision ?? null,
    "last taken by a Workspace (at)": environmentRead === undefined ? null : new Date(environmentRead.at).toISOString(),
    // The last lay-down across all Workspaces (SPI-1150, ADR-0032's Global mise config refinement): a file not laid down shows here.
    "last Global mise lay-down": globalMise === undefined ? null : describeGlobalMise(globalMise),
    // The last Container setup across all Workspaces (ADR-0047 §7): its exit and the end of its output, secrets blanked.
    "last Container setup": containerSetup === undefined ? null : describeContainerSetup(containerSetup),
    [CONTAINER_SETUP_OUTPUT_STATUS]: containerSetup === undefined ? null : containerSetup.output,
    // The Builder's record (SPI-1332, ADR-0047 §4); a failed build's output is the page's block and `get_status`'s own field.
    "Base snapshot": baseBuild === undefined ? null : describeBaseBuild(baseBuild),
    ...(cliOverrides === undefined ? {} : { "CLI overrides": describeCliOverrides(cliOverrides) }),
    ...(cliUpdateText !== null || cliOverrides !== undefined ? { "CLI update": cliUpdateText } : {}),
    Skills: skillsStatus(deps),
    "last Environment skill set refused": latestRefusal(deps) ?? null,
  };
};

/** Status's word on skills: Repo skills, and the Environment skills kept, enabled and their set's hash. */
const skillsStatus = (deps: Pick<HarnessDeps, "skills">): string => {
  if (deps.skills === undefined) return "Repo skills on (SPI-1147)";
  const { totals, hash } = skillsOverview(deps.skills);
  return `Repo skills on; ${totals.count} Environment ${totals.count === 1 ? "skill" : "skills"}, ${totals.enabled} enabled, set ${hash.slice(0, 12)}`;
};

/** The latest Workspace refusal of the Environment skill set (plan §4.5), as one line. */
const latestRefusal = (deps: Pick<HarnessDeps, "skills">): string | undefined => {
  const refusal = deps.skills?.store.refusals().at(-1);
  return refusal === undefined
    ? undefined
    : `${refusal.workspace} at ${new Date(refusal.at).toISOString()}: ${refusal.message}`;
};

/** Why a state-changing request is refused before its body is read, or undefined. */
const unsafeWrite = async (request: Request, deps: HarnessDeps): Promise<string | undefined> => {
  const type = (request.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (type !== "application/json") return "a change is JSON (Content-Type: application/json)";
  const origin = request.headers.get("origin");
  if (origin !== null && origin !== `https://${deps.host}`) return "wrong origin";
  const site = request.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin") return "not same-origin";
  if (deps.caller.kind === "owner") {
    if (origin === null) return "a browser change needs its Origin";
    const now = deps.now?.() ?? Date.now();
    // The token lasts `PAGE_TOKEN_HOURS` (SPI-1366, SPI-1387).
    const hours = PAGE_TOKEN_HOURS;
    if (!(await csrfValid(deps.store.csrfKey(), deps.caller.subject, request.headers.get(CSRF_HEADER), now, hours)))
      return "bad CSRF token";
  }
  return undefined;
};

/** A page of the audit log as the page takes it: the entries, and where Show older starts when more are kept. */
const auditOfPage = (page: ReturnType<typeof auditPage>) => ({
  audit: page.entries,
  ...(page.before === undefined ? {} : { auditBefore: page.before }),
});

/** Lightweight sidebar audit count without copying or rendering the full log on non-audit routes. */
const lightweightAuditCount = (store: HarnessStore): string => {
  const slice = store.auditLog(AUDIT_PAGE + 1);
  return slice.length > AUDIT_PAGE ? `${AUDIT_PAGE}+` : String(slice.length);
};

/** Lightweight sidebar Workspaces count: degrades to omitted on registry failure (ADR-0044 §1) so other routes never 500. */
const lightweightWorkspacesCount = (deps: HarnessDeps): number | undefined => {
  if (deps.workspaces === undefined) return undefined;
  try {
    return deps.workspaces.deps.registry.list().length;
  } catch {
    return undefined;
  }
};

/** Renders one of the 10 dedicated Settings routes, loading only the active route's data plus lightweight sidebar counts. */
const renderRoute = async (slug: SettingsSlug, deps: HarnessDeps): Promise<string> => {
  const subject = deps.caller.kind === "owner" ? deps.caller.subject : "";
  const now = deps.now?.() ?? Date.now();
  const csrf = subject === "" ? "" : await csrfToken(deps.store.csrfKey(), subject, now);
  const storedHarness = deps.store.load();
  const storedEnvironment = deps.store.loadEnvironment();
  const openChangesCount = deps.changes === undefined ? undefined : deps.changes.list().length;
  const workspacesCount = lightweightWorkspacesCount(deps);
  const auditData = slug === "audit" ? auditPage(deps.store, { limit: AUDIT_PAGE }) : undefined;
  const auditCount =
    auditData !== undefined
      ? `${auditData.entries.length}${auditData.before === undefined ? "" : "+"}`
      : lightweightAuditCount(deps.store);
  const meta: ShellMeta = {
    csrf,
    harnessRevision: storedHarness.revision,
    environmentRevision: storedEnvironment.revision,
    hasOpenChanges: deps.changes !== undefined,
    hasSkills: deps.skills !== undefined,
    hasEndpoints: deps.endpoints !== undefined,
    hasWorkspaces: deps.workspaces !== undefined,
    hasSettingsServer: true,
    counts: {
      ...(openChangesCount === undefined ? {} : { openChanges: openChangesCount }),
      ...(deps.skills === undefined ? {} : { skills: deps.skills.store.list().length }),
      tools: BUILTIN_TOOLS.length,
      extensions: SWITCHED_EXTENSIONS_COUNT,
      ...(deps.endpoints === undefined ? {} : { endpoints: deps.endpoints.store.load().endpoints.length }),
      ...(workspacesCount === undefined ? {} : { workspaces: workspacesCount }),
      audit: auditCount,
    },
  };
  switch (slug) {
    case "status": {
      const stagedCliUpdate = await deps.stagedCliUpdate?.();
      const baseBuild = deps.store.lastBaseBuild();
      return renderStatusPage(meta, {
        status: harnessStatus({
          store: deps.store,
          ...(deps.skills === undefined ? {} : { skills: deps.skills }),
          ...(deps.cliOverrides === undefined ? {} : { cliOverrides: deps.cliOverrides }),
          ...(stagedCliUpdate === undefined ? {} : { stagedCliUpdate }),
        }),
        ...(baseBuild === undefined ? {} : { baseBuild }),
        ...(deps.rebuildBase === undefined ? {} : { canRebuild: true }),
        ...(deps.cliOverrides === undefined
          ? {}
          : {
              cliOverrides: {
                ...deps.cliOverrides.view(),
                stagedCliUpdate: stagedCliUpdate ?? null,
              },
            }),
      });
    }
    case "changes": {
      const changes = deps.changes;
      return renderChangesPage(
        meta,
        changes === undefined
          ? {}
          : {
              openChanges: changes.list().map((record) => ({
                ...openChangeSummary(record, undefined, changes.conflictsOf?.(record)),
                ...(record.shown === undefined ? {} : { shown: record.shown }),
              })),
            },
      );
    }
    case "environment": {
      // A secret Variable as set, or as unreadable when this credentials key does not open it (ADR-0046).
      const environment = await resolvedForRead(storedEnvironment, deps.variableSealer);
      const testBuild = await refreshedTestRecord(deps.store, deps.readTestBase);
      return renderEnvironmentPage(meta, {
        environment,
        costs: containerCostTable(environment),
        running: await runningContainers(deps),
        ...(testBuild === undefined ? {} : { testBuild }),
        ...(deps.testBase === undefined ? {} : { canTest: true }),
      });
    }
    case "skills":
      return renderSkillsPage(meta, deps.skills === undefined ? {} : { skills: skillsOverview(deps.skills) });
    case "tools":
      return renderToolsPage(meta, {
        resolved: resolveHarness(storedHarness),
        ...(deps.store.lastT3Tools() === undefined ? {} : { t3Tools: deps.store.lastT3Tools()! }),
      });
    case "extensions":
      return renderExtensionsPage(meta, { resolved: resolveHarness(storedHarness) });
    case "endpoints":
      return renderEndpointsPage(
        meta,
        deps.endpoints === undefined ? {} : { endpoints: await endpointsOverview(deps.endpoints) },
      );
    case "workspaces":
      // A failed read is the section's error, not the page's (ADR-0044 §1): the shell still serves.
      return renderWorkspacesPage(
        meta,
        deps.workspaces === undefined
          ? {}
          : {
              workspaces: await workspacesView(deps.workspaces.deps, now).catch((error: unknown) => ({
                error: String(error),
              })),
            },
      );
    case "settings-server":
      return renderSettingsServerPage(meta, {
        mcp: await mcpOverview(deps),
        ...(deps.clients === undefined && deps.ownerEndpoint === undefined
          ? {}
          : {
              ownerClients: {
                ...(deps.ownerEndpoint === undefined ? {} : { endpoint: deps.ownerEndpoint }),
                clients: deps.clients?.list() ?? [],
                viewer: subject,
              },
            }),
        ...(deps.redirectUris === undefined ? {} : { redirectUris: await redirectUrisViewOf(deps.redirectUris) }),
      });
    case "audit":
      return renderAuditPage(meta, auditOfPage(auditData!));
  }
};

/** The panel's answer to `request`. */
export const handleHarness = async (request: Request, deps: HarnessDeps): Promise<Response> => {
  const url = new URL(request.url);
  const path = url.pathname;
  if (request.method === "GET") {
    if (path === SETTINGS_PAGE_PATH || path === `${SETTINGS_PAGE_PATH}/`) {
      const hasOpenChanges = (deps.changes?.list().length ?? 0) > 0;
      const defaultTarget = settingsPagePath(hasOpenChanges ? "changes" : "status");
      return new Response(renderRedirectShim(defaultTarget), {
        headers: {
          ...SECURITY_HEADERS,
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": await pageCsp(REDIRECT_SCRIPT),
        },
      });
    }
    if (path.startsWith(`${CHANGES_PATH}/`) && path.length > `${CHANGES_PATH}/`.length && deps.changes !== undefined) {
      const id = path.slice(`${CHANGES_PATH}/`.length);
      const subject = deps.caller.kind === "owner" ? deps.caller.subject : "";
      const csrf = subject === "" ? "" : await csrfToken(deps.store.csrfKey(), subject, deps.now?.() ?? Date.now());
      const record = isChangeId(id) ? deps.changes.get(id) : undefined;
      const conflicts =
        record !== undefined && record.state === "open" ? deps.changes.conflictsOf?.(record) : undefined;
      const html =
        record === undefined || record.tier !== "asked"
          ? renderGonePage(csrf, deps.changes.keptMs())
          : renderChangePage(record, {
              csrf,
              now: deps.now?.() ?? Date.now(),
              environment: deps.store.loadEnvironment(),
              harness: deps.store.load(),
              ...(conflicts === undefined || conflicts.length === 0 ? {} : { conflicts }),
            });
      return new Response(html, {
        status: record === undefined ? 404 : 200,
        headers: {
          ...SECURITY_HEADERS,
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": await pageCsp(CHANGE_SCRIPT),
        },
      });
    }
    const relative = path.startsWith(`${SETTINGS_PAGE_PATH}/`) ? path.slice(`${SETTINGS_PAGE_PATH}/`.length) : "";
    const slug = relative.endsWith("/") ? relative.slice(0, -1) : relative;
    if (slug !== "" && !slug.includes("/") && isSettingsSlug(slug)) {
      const html = await renderRoute(slug, deps);
      return new Response(html, {
        headers: {
          ...SECURITY_HEADERS,
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": await pageCsp(),
        },
      });
    }
    if (path === CHANGES_API_PATH && deps.changes !== undefined) {
      const changes = deps.changes;
      return json({
        changes: changes.list().map((record) => ({
          ...openChangeSummary(
            record,
            `https://${deps.host}${changePagePath(record.id)}`,
            changes.conflictsOf?.(record),
          ),
          ...(record.shown === undefined ? {} : { shown: record.shown }),
        })),
      });
    }
    if (path === `${SETTINGS_PAGE_PATH}/api/settings`) {
      const stored = deps.store.load();
      return json({
        revision: stored.revision,
        resolved: resolveHarness(stored),
        registry: EXTENSIONS,
        tools: BUILTIN_TOOLS,
        t3Tools: deps.store.lastT3Tools() ?? null,
        stored: readStoredHarness(stored),
      });
    }
    if (path === `${SETTINGS_PAGE_PATH}/api/environment`) {
      const stored = deps.store.loadEnvironment();
      const resolved = await resolvedForRead(stored, deps.variableSealer);
      // `stored` as read (ADR-0046): a secret Variable's sealed value is shown as its fingerprint, as `resolved` shows it.
      return json({
        revision: stored.revision,
        resolved,
        schema: ENVIRONMENT_SETTINGS,
        costs: containerCostTable(resolved),
        running: await runningContainers(deps),
        stored: readStoredEnvironment(stored),
      });
    }
    if (path === `${SETTINGS_PAGE_PATH}/api/status`) {
      const stagedCliUpdate = await deps.stagedCliUpdate?.();
      return json(
        harnessStatus({
          store: deps.store,
          ...(deps.skills === undefined ? {} : { skills: deps.skills }),
          ...(deps.cliOverrides === undefined ? {} : { cliOverrides: deps.cliOverrides }),
          ...(stagedCliUpdate === undefined ? {} : { stagedCliUpdate }),
        }),
      );
    }
    // The last Test base build (SPI-1334): the page polls it while a test runs. A read: it starts nothing.
    if (path === TEST_BASE_PATH) return json(testAnswer(await refreshedTestRecord(deps.store, deps.readTestBase)));
    if (path === `${SETTINGS_PAGE_PATH}/api/mcp`) return json({ servers: await mcpOverview(deps) });
    if (path === AUDIT_API_PATH) {
      // A page of the log (SPI-1366): the page's Show older asks for the next with the last one's `before`.
      const number = (name: string) => {
        const value = Number(url.searchParams.get(name));
        return url.searchParams.has(name) && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
      };
      const before = number("before");
      return json(
        auditPage(deps.store, { limit: number("limit") ?? AUDIT_PAGE, ...(before === undefined ? {} : { before }) }),
      );
    }
    // The page's token, new (SPI-1366): the page asks for it when a change is refused for a token that ran out.
    if (path === TOKEN_API_PATH) {
      const subject = deps.caller.kind === "owner" ? deps.caller.subject : "";
      return json({
        token: subject === "" ? "" : await csrfToken(deps.store.csrfKey(), subject, deps.now?.() ?? Date.now()),
      });
    }
    if (path === CLIENTS_API_PATH && deps.clients !== undefined) return json({ clients: deps.clients.list() });
    if (path === REDIRECT_URIS_API_PATH && deps.redirectUris !== undefined)
      return json(await redirectUrisViewOf(deps.redirectUris, { settle: deps.caller.kind !== "service-token" }));
    if (path === CLI_OVERRIDES_API_PATH && deps.cliOverrides !== undefined) {
      const stagedCliUpdate = (await deps.stagedCliUpdate?.()) ?? null;
      return json({ ...deps.cliOverrides.view(), stagedCliUpdate });
    }
    if (path.startsWith(WORKSPACES_API_PATH) && deps.workspaces !== undefined) {
      const workspaces = deps.workspaces;
      try {
        if (path === WORKSPACES_API_PATH)
          return json(await workspacesView(workspaces.deps, deps.now?.() ?? Date.now()));
        if (path === `${WORKSPACES_API_PATH}/usage`) {
          // ADR-0044 §1: one row's size and Container state, loaded after the table renders; never starts a Container.
          const id = url.searchParams.get("id") ?? "";
          if (workspaces.deps.registry.get(id) === undefined) return refused(404, `no Workspace ${id}`);
          return json(await workspaces.usage(id));
        }
        // ADR-0044 §1: the dry Sweep, which writes nothing.
        if (path === `${WORKSPACES_API_PATH}/sweep`) return json(sweepPreview(await workspaces.runSweep(true)));
      } catch (error) {
        return refused(503, `the Workspaces could not be read: ${String(error)}`);
      }
    }
    if (path === `${SETTINGS_PAGE_PATH}/api/skills` && deps.skills !== undefined)
      return json(skillsOverview(deps.skills));
    if (path === `${SETTINGS_PAGE_PATH}/api/skills/view` && deps.skills !== undefined)
      return skillsResponse(viewSkill(deps.skills, url.searchParams.get("name") ?? ""));
    if (path === `${SETTINGS_PAGE_PATH}${ENDPOINTS_PATHS.list}` && deps.endpoints !== undefined)
      return json(await endpointsOverview(deps.endpoints));
    return refused(404, "Not found");
  }
  if (request.method !== "POST") return refused(405, "Method not allowed");
  const routes = [
    `${SETTINGS_PAGE_PATH}/api/extensions`,
    `${SETTINGS_PAGE_PATH}/api/tools`,
    `${SETTINGS_PAGE_PATH}/api/environment`,
    `${SETTINGS_PAGE_PATH}/api/mcp`,
  ];
  const skillsRoute = SKILLS_WRITE_ROUTES.find((route) => path === `${SETTINGS_PAGE_PATH}/api/skills${route}`);
  const endpointsRoute =
    deps.endpoints === undefined
      ? undefined
      : Object.values(ENDPOINTS_PATHS).find((route) => path === `${SETTINGS_PAGE_PATH}${route}`);
  const approveAllRoute = path === `${CHANGES_API_PATH}/approve-all` && deps.changes !== undefined;
  const changeRoute =
    !approveAllRoute && path.startsWith(`${CHANGES_API_PATH}/`) && deps.changes !== undefined
      ? path.slice(`${CHANGES_API_PATH}/`.length)
      : undefined;
  const clientsRoute = path === CLIENTS_API_PATH && deps.clients !== undefined;
  const redirectUrisRoute = path === REDIRECT_URIS_API_PATH && deps.redirectUris !== undefined;
  const redirectUrisAppliedRoute = path === REDIRECT_URIS_APPLIED_API_PATH && deps.redirectUris !== undefined;
  const cliOverridesResetRoute = path === CLI_OVERRIDES_RESET_API_PATH && deps.cliOverrides !== undefined;
  const workspacesRoute =
    deps.workspaces === undefined
      ? undefined
      : WORKSPACES_ACTIONS.find((route) => path === `${WORKSPACES_API_PATH}${route}`);
  const rebuildRoute = path === REBUILD_BASE_PATH && deps.rebuildBase !== undefined;
  const testRoute = path === TEST_BASE_PATH && deps.testBase !== undefined;
  if (
    !routes.includes(path) &&
    (skillsRoute === undefined || deps.skills === undefined) &&
    endpointsRoute === undefined &&
    !approveAllRoute &&
    changeRoute === undefined &&
    !clientsRoute &&
    !redirectUrisRoute &&
    !redirectUrisAppliedRoute &&
    !cliOverridesResetRoute &&
    workspacesRoute === undefined &&
    !rebuildRoute &&
    !testRoute
  ) {
    return refused(404, "Not found");
  }
  const why = await unsafeWrite(request, deps);
  if (why !== undefined) {
    console.log(JSON.stringify({ t3flare: "harness-refused", reason: why, caller: deps.caller.kind }));
    return refused(403, why);
  }
  if (approveAllRoute && deps.changes !== undefined)
    return approveAllChanges(deps.changes, await optionalBodyOf(request), deps.caller);
  if (changeRoute !== undefined && deps.changes !== undefined)
    return answerChange(deps.changes, changeRoute, await bodyOf(request), deps.caller);
  if (clientsRoute && deps.clients !== undefined) return changeClient(deps, deps.clients, await bodyOf(request));
  if (redirectUrisRoute && deps.redirectUris !== undefined)
    return changeRedirectUris(deps, deps.redirectUris, await bodyOf(request));
  if (redirectUrisAppliedRoute && deps.redirectUris !== undefined)
    return markRedirectUrisApplied(deps, deps.redirectUris, await bodyOf(request));
  if (cliOverridesResetRoute && deps.cliOverrides !== undefined)
    return await resetCliOverrides(deps, deps.cliOverrides, await optionalBodyOf(request));
  if (rebuildRoute && deps.rebuildBase !== undefined) {
    // Free (ADR-0047 §5): it builds the settings already saved, a build under way goes on.
    try {
      const record = await deps.rebuildBase();
      deps.store.noteBaseBuild(record);
      return json({ ok: true, record, status: describeBaseBuild(record) });
    } catch (error) {
      return refused(503, `the Builder could not be reached: ${String(error)}`);
    }
  }
  if (testRoute && deps.testBase !== undefined) {
    // Free (ADR-0047 §8): the text in the box, unsaved, bounded as the Image setup is; a test under way is canceled.
    const imageSetup = (await bodyOf(request))?.imageSetup;
    if (typeof imageSetup !== "string") return refused(400, "imageSetup is the Image setup to test, as text");
    const tooLong = imageSetupTooLong(imageSetup);
    if (tooLong !== undefined) return refused(413, tooLong);
    try {
      const record = await deps.testBase(imageSetup);
      deps.store.noteTestBaseBuild(record);
      return json({ ok: true, ...testAnswer(record) });
    } catch (error) {
      return refused(503, `the test Builder could not be reached: ${String(error)}`);
    }
  }
  if (workspacesRoute !== undefined && deps.workspaces !== undefined) {
    const body = await bodyOf(request);
    try {
      return await workspacesAction(deps, deps.workspaces, workspacesRoute, body);
    } catch (error) {
      // A Purge's failed reference read is its own refusal (purgeNow); what throws here may have come after some of the
      // act was done (an audit write), so the answer says nothing about what was left.
      return refused(503, `the act could not finish: ${String(error)}; the Workspaces section shows what is left`);
    }
  }
  const ops = opsOf(deps);
  if (skillsRoute !== undefined && deps.skills !== undefined) {
    const body = await bodyOf(request);
    if (body === undefined) return refused(400, "the body is a JSON object");
    const options = optionsOf(deps, body);
    if (options === undefined) return refused(400, EXPECTED_REVISION);
    return skillsResponse(await changeSkills(ops, skillsRoute, withoutNulls(body), options));
  }
  if (endpointsRoute !== undefined && deps.endpoints !== undefined) {
    const body = await bodyOf(request);
    if (body === undefined) return refused(400, "the body is a JSON object");
    const endpoints = deps.endpoints;
    const audit: Parameters<typeof endpointsChange>[2] = (entry) =>
      deps.store.audit({
        ...entry,
        entity: "endpoints",
        at: deps.now?.() ?? Date.now(),
        caller: callerName(deps.caller),
      });
    return endpointsResponse(
      endpointsRoute === ENDPOINTS_PATHS.discover
        ? await endpointsDiscover(endpoints, body)
        : endpointsRoute === ENDPOINTS_PATHS.signIn
          ? await endpointsSignIn({ ...endpoints, now: () => deps.now?.() ?? Date.now() }, body, audit)
          : await endpointsChange(endpoints, body, audit),
    );
  }
  const body = await bodyOf(request);
  const options = body === undefined ? { actor: actorOf(deps) } : optionsOf(deps, body);
  if (options === undefined) return refused(400, EXPECTED_REVISION);
  if (path === `${SETTINGS_PAGE_PATH}/api/environment`) {
    const settings = body?.settings;
    if (settings === undefined || settings === null) return refused(400, "the body is one change: { settings: { … } }");
    if (typeof settings !== "object" || Array.isArray(settings))
      return refused(400, "the body is one change: { settings: { … } }");
    return answer(await changeEnvironment(ops, withoutNulls(settings as Record<string, unknown>), options));
  }
  if (path === `${SETTINGS_PAGE_PATH}/api/tools`) {
    if (body === undefined) return refused(400, "the body is one change: { preset?, tools?, t3? }");
    const decoded = decodeToolsChange(changeOf(body));
    if (!decoded.ok) return refused(400, decoded.error);
    return answer(changeTools(ops, decoded.change, options));
  }
  if (path === `${SETTINGS_PAGE_PATH}/api/mcp`) {
    if (body === undefined || typeof body.op !== "string" || typeof body.server !== "string")
      return refused(400, "the body is one change: { op, server, … }");
    const decoded = decodeMcpChange(changeOf(body));
    if (!decoded.ok) return refused(400, `the body is one change: { op, server, … }: ${decoded.error}`);
    return answer(changeMcp(ops, decoded.change, options));
  }
  if (body === undefined || typeof body.extension !== "string")
    return refused(400, "the body is one change: { extension, enabled?, settings? }");
  const decoded = decodeHarnessChange(changeOf(body));
  if (!decoded.ok) return refused(400, `the body is one change: { extension, enabled?, settings? }: ${decoded.error}`);
  return answer(await changeExtension(ops, decoded.change, options));
};

const answererOf = (caller: AccessCaller): Answerer =>
  caller.kind === "owner" ? { kind: "owner", subject: caller.subject } : { kind: "service-token" };

const conflictPayload = (conflict: OutOfBandConflict, error: string) => ({
  status: "conflict" as const,
  reason: conflict.kind,
  error,
  changeId: conflict.changeId,
  entity: conflict.entity,
  expectedRevision: conflict.expectedRevision,
  currentRevision: conflict.currentRevision,
  conflicts: conflict.conflicts,
});

/**
 * The Change page's answer (plan D10, #366): approve, decline or withdraw Open change `id` as the identity the panel
 * admitted. Supports `applyOver` to explicitly apply over out-of-band edits; otherwise an out-of-band conflict returns
 * HTTP 409 JSON with the moved-key diff while keeping the change `open`.
 */
const answerChange = async (
  changes: ChangesApi,
  id: string,
  body: Record<string, unknown> | undefined,
  caller: AccessCaller,
): Promise<Response> => {
  if (!isChangeId(id)) return refused(404, "no such change");
  if (body === undefined || (body.action !== "approve" && body.action !== "decline" && body.action !== "withdraw"))
    return refused(400, "the body is { action: approve | decline | withdraw, value?, applyOver? }");
  if (body.value !== undefined && typeof body.value !== "string")
    return refused(400, "value is the header's value, a string");
  if (body.applyOver !== undefined && typeof body.applyOver !== "boolean")
    return refused(400, "applyOver is true or false");
  const applyOver = body.applyOver === true;
  const answered = await changes.answer(id, {
    answerer: answererOf(caller),
    action: body.action,
    ...(typeof body.value === "string" && body.action === "approve" ? { secret: body.value } : {}),
    ...(applyOver && body.action === "approve" ? { applyOver: true } : {}),
  });
  if (!answered.ok) {
    if (answered.conflict !== undefined) return json(conflictPayload(answered.conflict, answered.error), 409);
    return refused(answered.status, answered.error);
  }
  const { outcome } = answered;
  return json({
    status: outcome.state,
    ...(outcome.revision === undefined ? {} : { revision: outcome.revision }),
    ...(outcome.error === undefined ? {} : { error: outcome.error }),
    ...(outcome.rebased === true ? { rebased: true } : {}),
    ...(outcome.appliedOver === true ? { appliedOver: true } : {}),
    ...(answered.authorizationUrl === undefined ? {} : { authorizationUrl: answered.authorizationUrl }),
  });
};

/**
 * Batch approval hook (`POST /_t3flare/settings/api/changes/approve-all`, #366/#367): approves open changes sequentially
 * (disjoint pending changes silently rebase and apply; any change with an out-of-band conflict stays `open` and is
 * returned in `conflicts` unless `applyOver: true` is passed).
 */
const approveAllChanges = async (
  changes: ChangesApi,
  parsed:
    | { readonly ok: true; readonly body: Record<string, unknown> }
    | { readonly ok: false; readonly error: string },
  caller: AccessCaller,
): Promise<Response> => {
  if (!parsed.ok) return refused(400, parsed.error);
  const { body } = parsed;
  if (body.applyOver !== undefined && typeof body.applyOver !== "boolean")
    return refused(400, "applyOver is true or false");
  if (
    body.ids !== undefined &&
    (!Array.isArray(body.ids) || !body.ids.every((id) => typeof id === "string" && isChangeId(id)))
  )
    return refused(400, "ids is an array of change ids");
  const applyOver = body.applyOver === true;
  const answerer = answererOf(caller);
  const targetIds: ReadonlyArray<string> =
    body.ids !== undefined
      ? [...new Set(body.ids as ReadonlyArray<string>)]
      : changes
          .list()
          .filter((record) => record.state === "open")
          .map((record) => record.id);

  const applied: Array<string> = [];
  const conflicts: Array<Record<string, unknown>> = [];
  const failed: Array<Record<string, unknown>> = [];
  const results: Array<Record<string, unknown>> = [];

  for (const id of targetIds) {
    const answered = await changes.answer(id, {
      answerer,
      action: "approve",
      ...(applyOver ? { applyOver: true } : {}),
    });
    if (answered.ok) {
      const { outcome } = answered;
      if (outcome.state === "applied") applied.push(id);
      else
        failed.push({
          changeId: id,
          status: outcome.state,
          ...(outcome.error === undefined ? {} : { error: outcome.error }),
        });
      results.push({
        changeId: id,
        status: outcome.state,
        ...(outcome.revision === undefined ? {} : { revision: outcome.revision }),
        ...(outcome.error === undefined ? {} : { error: outcome.error }),
        ...(outcome.rebased === true ? { rebased: true } : {}),
        ...(outcome.appliedOver === true ? { appliedOver: true } : {}),
        ...(answered.authorizationUrl === undefined ? {} : { authorizationUrl: answered.authorizationUrl }),
      });
    } else if (answered.conflict !== undefined) {
      const entry = conflictPayload(answered.conflict, answered.error);
      conflicts.push(entry);
      results.push(entry);
    } else {
      const entry = { changeId: id, status: "refused", httpStatus: answered.status, error: answered.error };
      failed.push(entry);
      results.push(entry);
    }
  }

  return json({ applied, conflicts, failed, results });
};

/**
 * An Owner client's mode set or the client forgotten (ADR-0035's 2026-11-15 refinement), as the identity the panel
 * admitted; audited as the panel's other changes are (entity `owner-clients`, target the client's name, the mode alone
 * before and after: the caller's key is the owner's Access subject, which `read_audit` must not carry, plan D14). It
 * applies at the client's next request (a change to or from `model` shows at its reconnect); an Open change keeps the
 * mode it was asked in.
 */
const changeClient = (
  deps: HarnessDeps,
  clients: OwnerClients,
  body: Record<string, unknown> | undefined,
): Response => {
  const key = body?.key;
  const clientName = clientNameOf(body?.clientName);
  if (typeof key !== "string" || key === "" || clientName === undefined || clientName !== body?.clientName) {
    return refused(
      400,
      "the body is { key, clientName, mode: browser | native | model } or { key, clientName, remove: true }",
    );
  }
  const audit = (action: string, before: unknown, after: unknown) =>
    deps.store.audit({
      at: deps.now?.() ?? Date.now(),
      entity: "owner-clients",
      ...actorOf(deps),
      action,
      target: clientName,
      before,
      after,
    });
  if (body?.remove === true) {
    const was = clients.list().find((entry) => entry.key === key && entry.clientName === clientName)?.mode;
    if (!clients.remove(key, clientName)) return refused(404, "no such client");
    audit("client-remove", was === undefined ? null : { mode: was }, null);
    return json({ removed: true, key, clientName });
  }
  const mode = body?.mode;
  if (!isOwnerMode(mode)) return refused(400, "mode is browser, native or model");
  const before = clients.setMode(key, clientName, mode);
  if (before === undefined)
    return refused(404, "no such client: a client is listed at its first request to the Owner-client endpoint");
  if (before !== mode) audit("client-mode", { mode: before }, { mode });
  return json({ key, clientName, mode });
};

/**
 * Owner-client redirect URIs saved or deployed (ADR-0053): strictly Settings page / admin API only, audited under
 * `owner-clients`, with integer `expectedRevision` optimistic concurrency and single in-flight CI deploy protection.
 */
const changeRedirectUris = async (
  deps: HarnessDeps,
  api: RedirectUrisApi,
  body: Record<string, unknown> | undefined,
): Promise<Response> => {
  const expectedRevision = body?.expectedRevision;
  if (typeof expectedRevision !== "number" || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
    return refused(400, "expectedRevision must be a non-negative integer");
  }
  // Settle any in-flight deploy first so a finished run does not block the next save or retry.
  await api.deployer.settle().catch(() => undefined);
  // Re-read synchronously after the await so concurrent POSTs cannot slip past the single-deploy lock.
  const existingDeploy = api.deployer.record();
  if (isRedirectUrisDeployInFlight(existingDeploy)) {
    return json(
      {
        error: `A redirect URI deploy is already in progress${existingDeploy.run === null ? "" : `: ${existingDeploy.run.url}`}.`,
        state: await redirectUrisViewOf(api, { settle: false, deploy: existingDeploy }),
      },
      409,
    );
  }
  const audit = (action: string, before: unknown, after: unknown) =>
    deps.store.audit({
      at: deps.now?.() ?? Date.now(),
      entity: "owner-clients",
      ...actorOf(deps),
      action,
      target: "redirect-uris",
      ...(before === undefined ? {} : { before }),
      after,
    });

  if (body?.action === "deploy") {
    const current = api.store.load();
    if (expectedRevision !== current.revision) {
      return json(
        {
          error: `Redirect URIs moved to revision ${current.revision}; reload and try again.`,
          state: await redirectUrisViewOf(api, { settle: false, deploy: existingDeploy }),
        },
        409,
      );
    }
    if (!api.deployer.configured) return refused(400, NO_REDIRECT_URI_DISPATCH);
    const deploy = await api.deployer.dispatch(current.revision);
    const dispatched = deploy.outcome === null;
    audit("redirect-uris-deploy", undefined, {
      revision: current.revision,
      uris: current.uris,
      deployId: deploy.id,
      dispatched,
    });
    return json({ ...(await redirectUrisViewOf(api, { settle: false, deploy })), dispatched });
  }

  const validated = validateRedirectUris(body?.uris);
  if (!validated.ok) return refused(400, validated.error);
  const current = api.store.load();
  if (
    expectedRevision === current.revision &&
    current.revision === current.appliedRevision &&
    sameRedirectUriList(validated.uris, current.uris)
  ) {
    return json({ ...(await redirectUrisViewOf(api, { settle: false, deploy: existingDeploy })), dispatched: false });
  }
  const saved = api.store.save(validated.uris, expectedRevision);
  if (!saved.ok) {
    if (saved.kind === "too_large") return refused(400, saved.error);
    return json(
      {
        error: `Redirect URIs moved to revision ${saved.current.revision}; reload and try again.`,
        state: await redirectUrisViewOf(api, { settle: false, deploy: existingDeploy }),
      },
      409,
    );
  }
  let deploy: RedirectUrisDeployRecord | undefined = existingDeploy;
  let deployId: string | null = null;
  let dispatched = false;
  if (api.deployer.configured) {
    const started = await api.deployer.dispatch(saved.state.revision);
    deploy = started;
    deployId = started.id;
    dispatched = started.outcome === null;
  }
  audit(
    "redirect-uris-save",
    { revision: saved.previous.revision, uris: saved.previous.uris },
    {
      revision: saved.state.revision,
      uris: saved.state.uris,
      ...(deployId === null ? {} : { deployId, dispatched }),
    },
  );
  return json({ ...(await redirectUrisViewOf(api, { settle: false, deploy })), dispatched });
};

/**
 * Post-deploy confirmation from `stage.ts` (ADR-0053): strictly service-token only, advances `appliedRevision` and
 * `appliedUris` monotonically without modifying `uris` or `revision`.
 */
const markRedirectUrisApplied = (
  deps: HarnessDeps,
  api: RedirectUrisApi,
  body: Record<string, unknown> | undefined,
): Response => {
  if (deps.caller.kind !== "service-token") {
    return refused(403, "only the stage deploy service token may mark redirect URIs applied");
  }
  const revision = body?.revision;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) {
    return refused(400, "revision must be a non-negative integer");
  }
  const validated = validateRedirectUris(body?.uris);
  if (!validated.ok) return refused(400, validated.error);
  const previous = api.store.load();
  const result = api.store.markApplied(revision, validated.uris);
  if (!result.ok) return refused(400, result.error);
  if (result.changed) {
    deps.store.audit({
      at: deps.now?.() ?? Date.now(),
      entity: "owner-clients",
      ...actorOf(deps),
      action: "redirect-uris-applied",
      target: "redirect-uris",
      before: { appliedRevision: previous.appliedRevision, appliedUris: previous.appliedUris },
      after: { appliedRevision: result.state.appliedRevision, appliedUris: result.state.appliedUris },
    });
  }
  return json({ appliedRevision: result.state.appliedRevision, appliedUris: result.state.appliedUris });
};

/**
 * Reset one or all CLI overrides back to the deployed Workspace image floor (ADR-0054, #384).
 * Owner-only Settings page / admin API route (never exposed on the Settings MCP server).
 */
const resetCliOverrides = async (
  deps: HarnessDeps,
  store: CliOverridesStore,
  parsed:
    | { readonly ok: true; readonly body: Record<string, unknown> }
    | { readonly ok: false; readonly error: string },
): Promise<Response> => {
  if (!parsed.ok) return refused(400, parsed.error);
  const { cli } = parsed.body;
  if (cli !== undefined && !isUpdatableCli(cli)) {
    return refused(400, `cli must be one of: ${UPDATABLE_CLIS.join(", ")}`);
  }
  const outcome = store.reset(cli);
  if (outcome.changed) {
    deps.store.audit({
      at: deps.now?.() ?? Date.now(),
      entity: "cli-overrides",
      ...actorOf(deps),
      action: cli === undefined ? "cli-overrides.reset-all" : "cli-overrides.reset",
      target: cli ?? "all",
      before: outcome.before,
      after: outcome.after,
    });
    deps.baseInputsChanged?.(
      cli === undefined
        ? "CLI overrides reset to Workspace image floor"
        : `${CLI_OVERRIDE_LABELS[cli]} CLI override reset to Workspace image floor`,
    );
  }
  const stagedCliUpdate = (await deps.stagedCliUpdate?.()) ?? null;
  return json({ ok: true, changed: outcome.changed, removed: outcome.removed, ...store.view(), stagedCliUpdate });
};

/**
 * One of the Owner's acts on the Workspaces (ADR-0044 §4), after the write guard: never an Open change, each
 * its own audit entry (workspaceActions.ts). A Purge needs the Workspace's own name typed, compared here (ADR-0044 §4); the
 * page has no force.
 */
const workspacesAction = async (
  deps: HarnessDeps,
  workspaces: WorkspacesApi,
  route: (typeof WORKSPACES_ACTIONS)[number],
  body: Record<string, unknown> | undefined,
): Promise<Response> => {
  const actor = actorOf(deps);
  if (route === "/sweep") {
    const report = await workspaces.runSweep(false);
    const preview = sweepPreview(report);
    const purged = report.purged.filter((entry) => entry.destroyed).map((entry) => entry.id);
    workspaces.deps.audit(
      auditWorkspace({
        at: deps.now?.() ?? Date.now(),
        actor,
        action: "sweep.run",
        target: "sweep",
        after: { ok: report.ok, purged, sessions: preview.sessions.length, containers: preview.containers.length },
      }),
    );
    return json(preview);
  }
  const id = body?.id;
  if (typeof id !== "string" || id === "")
    return refused(400, route === "/purge" ? "the body is { id, confirm }" : "the body is { id }");
  if (route === "/purge") {
    const name = confirmNameOf(id);
    if (body?.confirm !== name) return refused(400, `type ${name}, the Workspace's own name, to purge it`);
    return actionResponse(await purgeNow(workspaces.deps, id, { force: false, actor }));
  }
  return actionResponse(
    route === "/restore" ? await restore(workspaces.deps, id, { actor }) : await stop(workspaces.deps, id, { actor }),
  );
};

const actionResponse = <T extends object>(outcome: ActionOutcome<T>): Response =>
  outcome.ok ? json(outcome) : refused(outcome.status, outcome.error);

const skillsResponse = (answer: SkillsAnswer): Response =>
  "json" in answer ? json(answer.json, answer.status) : refused(answer.status, answer.text);

/** An op's outcome as the panel answers it: the outcome as JSON, or the refusal's words with its status. */
const answer = <T extends object>(outcome: Outcome<T>): Response =>
  outcome.ok ? json(outcome) : refused(outcome.status, outcome.error);

const endpointsResponse = (answer: EndpointsAnswer): Response =>
  "json" in answer ? json(answer.json, answer.status) : refused(answer.status, answer.text);

const bodyOf = async (request: Request): Promise<Record<string, unknown> | undefined> => {
  try {
    const body: unknown = await request.json();
    return body !== null && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
};

/** Parses an optional JSON object body: accepts an empty body or `{}`, and refuses malformed or non-object JSON. */
const optionalBodyOf = async (
  request: Request,
): Promise<
  { readonly ok: true; readonly body: Record<string, unknown> } | { readonly ok: false; readonly error: string }
> => {
  const text = (await request.text()).trim();
  if (text === "") return { ok: true, body: {} };
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { ok: true, body: parsed as Record<string, unknown> };
    }
    return { ok: false, error: "the body is a JSON object" };
  } catch {
    return { ok: false, error: "the body is malformed JSON" };
  }
};

const EXPECTED_REVISION = "expectedRevision, when sent, is the revision read: a whole number";

/** The panel's actor: who the admin Access application admitted. An entry without `via` reads as the panel's (plan D15). */
const actorOf = (deps: HarnessDeps): AuditActor => ({ caller: callerName(deps.caller) });

/** The change's options from its body: the panel's actor and the optional `expectedRevision`; undefined when that is malformed. */
const optionsOf = (deps: HarnessDeps, body: Record<string, unknown>): OpOptions | undefined => {
  const expected = body.expectedRevision;
  if (expected === undefined || expected === null) return { actor: actorOf(deps) };
  if (typeof expected !== "number" || !Number.isSafeInteger(expected) || expected < 0) return undefined;
  return { actor: actorOf(deps), expectedRevision: expected };
};

/** The body without `expectedRevision`: the change itself. */
const changeOf = (body: Record<string, unknown>): Record<string, unknown> => {
  const { expectedRevision: _expected, ...change } = body;
  return change;
};

/** The ops' dependencies from the panel's. */
const opsOf = (deps: HarnessDeps): OpsDeps => ({
  store: deps.store,
  now: () => deps.now?.() ?? Date.now(),
  ...(deps.variableSealer === undefined ? {} : { variableSealer: deps.variableSealer }),
  ...(deps.skills === undefined ? {} : { skills: deps.skills }),
  ...(deps.sweepSettingsChanged === undefined ? {} : { sweepSettingsChanged: deps.sweepSettingsChanged }),
  ...(deps.baseInputsChanged === undefined ? {} : { baseInputsChanged: deps.baseInputsChanged }),
});
