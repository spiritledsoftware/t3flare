// @effect-diagnostics globalConsole:off
// The environment Worker (ADR-0014): the front door, the Environment DO, and the stock t3 web client as
// static assets. Kept tiny: t3 itself loads inside the DO, on first use.
import * as Access from "./access.ts";
import type { EnvironmentEnv } from "./environmentDO.ts";
import type { AccessCaller } from "./access.ts";
import { isSettingsPagePath } from "./harness/panel.ts";
import { movedSettingsPagePath } from "./harness/paths.ts";
import {
  isSettingsMcpPath,
  SETTINGS_MCP_PATH,
  SETTINGS_PROTECTED_RESOURCE_PATH,
  settingsProtectedResourceMetadata,
} from "./settings/endpointLayout.ts";
import { type PollBumpResult, runScheduledTagPoll } from "./updates/tagPoll.ts";

/** Declared by the build (build.ts `define`): stamped Server version, t3 track, and commit for the hourly tag poller. */
declare const __T3FLARE_BUILD__:
  | {
      readonly t3?: string;
      readonly serverVersion?: string;
      readonly t3Track?: string;
      readonly commit?: string;
      readonly builtAt?: string;
    }
  | undefined;

export { EnvironmentDO } from "./environmentDO.ts";
// G11 (ADR-0031): Browser Run's `outboundByHost` target for the Container preview hosts; no public route reaches it.
export { ContainerPreviews } from "./preview/containerPreviews.ts";

export interface Env extends EnvironmentEnv {
  readonly ENVIRONMENT: {
    getByName(name: string): {
      fetch(request: Request): Promise<Response>;
      harness(request: Request, caller: AccessCaller): Promise<Response>;
      settingsMcp(request: Request, caller: AccessCaller): Promise<Response>;
      pollBump(tag: string, buildCommit: string): Promise<PollBumpResult>;
    };
  };
  readonly ASSETS: { fetch(request: Request): Promise<Response> };
  readonly T3FLARE_ADMIN_TOKEN?: string;
  readonly T3FLARE_ACCESS_TEAM_DOMAIN?: string;
  readonly T3FLARE_ACCESS_AUD?: string;
  readonly T3FLARE_OWNER_EMAIL?: string;
  readonly T3FLARE_ACCESS_SERVICE_CLIENT_ID?: string;
  /** The `aud` of the Owner-client endpoint's own Access application (ADR-0035, plan D13). */
  readonly T3FLARE_ACCESS_SETTINGS_AUD?: string;
  /** Set only by wrangler.local.jsonc: there is no Access in front of localhost. */
  readonly T3FLARE_LOCAL_MODE?: string;
}

/** The hosts local workerd serves on, with an optional port and nothing else. */
const LOOPBACK_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i;

/** Paths t3's server answers; everything else is the web client (t3's DEV_PROXIED_PATH_PREFIXES). */
const SERVER_PREFIXES = ["/api", "/oauth", "/.well-known", "/ws", "/mcp", "/_t3flare"];
const isServerPath = (pathname: string) =>
  SERVER_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));

/** One Environment DO per deploy (ADR-0002). */
const ENVIRONMENT_NAME = "environment";

const guardConfig = (env: Env): Access.GuardConfig => ({
  teamDomain: env.T3FLARE_ACCESS_TEAM_DOMAIN,
  audience: env.T3FLARE_ACCESS_AUD,
  ownerEmail: env.T3FLARE_OWNER_EMAIL,
  serviceTokenClientId: env.T3FLARE_ACCESS_SERVICE_CLIENT_ID,
  adminToken: env.T3FLARE_ADMIN_TOKEN,
});

// Per isolate: the team's signing keys, kept an hour.
let keys: { readonly team: string; readonly lookup: Access.TeamKeyLookup } | undefined;
const keysFor = (team: string) => {
  if (keys?.team !== team) keys = { team, lookup: Access.teamKeys(Access.loadTeamKeysFrom(team)) };
  return keys.lookup;
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    // RFC 9728 path-inserted protected-resource metadata for the Owner-client endpoint (ADR-0036): public, GET/HEAD,
    // exact path, answered here without booting the DO. Root `/.well-known/oauth-*` documents stay t3's own.
    if (url.pathname === SETTINGS_PROTECTED_RESOURCE_PATH) {
      if (!env.T3FLARE_ACCESS_SETTINGS_AUD || !env.T3FLARE_ACCESS_TEAM_DOMAIN) {
        return new Response("Not found\n", { status: 404, headers: { "cache-control": "no-store" } });
      }
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response("Method not allowed\n", {
          status: 405,
          headers: { allow: "GET, HEAD", "cache-control": "no-store" },
        });
      }
      const body =
        request.method === "HEAD"
          ? null
          : JSON.stringify(settingsProtectedResourceMetadata(url.host, env.T3FLARE_ACCESS_TEAM_DOMAIN));
      return new Response(body, {
        status: 200,
        headers: { "content-type": "application/json", "cache-control": "no-store" },
      });
    }
    // The Owner-client endpoint (ADR-0035, ADR-0036, plan D11, D13; layout (B), settings/endpointLayout.ts) at
    // `/_t3flare/mcp`, behind its own Access application with managed OAuth: verified against that application's
    // audience, never the panel's. That Access keeps one application's token from the other's paths was tested with a
    // service-token stand-in and then with an OAuth bearer (owner step 1, passed 2026-11-15; m5a-stage-run.md items 1-4);
    // this branch's own check is test/workerRouting.test.ts. Before the generic `/_t3flare` branch, which would ask for the admin
    // token.
    if (isSettingsMcpPath(url.pathname)) {
      const config = { ...guardConfig(env), audience: env.T3FLARE_ACCESS_SETTINGS_AUD };
      // Local mode (local workerd only): the admin token alone, on loopback, as the service-token caller (plan D17).
      const local = env.T3FLARE_LOCAL_MODE === "true" && LOOPBACK_HOST.test(url.host);
      const verdict = local
        ? Access.verifyAdminToken(request, config)
        : await Access.verifySettingsRequest(request, config, keysFor(config.teamDomain ?? ""));
      if (!verdict.admitted || url.pathname !== SETTINGS_MCP_PATH) {
        console.log(
          JSON.stringify({
            t3flare: "settings-refused",
            via: "mcp",
            door: "owner",
            reason: verdict.admitted ? "path" : verdict.reason,
            path: url.pathname,
          }),
        );
        return new Response("Not found\n", { status: 404, headers: { "cache-control": "no-store" } });
      }
      const caller: AccessCaller =
        !local && verdict.caller.kind === "owner"
          ? { kind: "owner", subject: verdict.caller.subject ?? "" }
          : { kind: "service-token" };
      return env.ENVIRONMENT.getByName(ENVIRONMENT_NAME).settingsMcp(request, caller);
    }
    // The Settings page (ADR-0026) at `/_t3flare/settings`, behind the `/_t3flare` Access application (owner, 2026-11-12,
    // back to stock: no admin host). The owner's own Access identity reaches the Settings page without the admin token;
    // every other admin route still needs it. Its old `/_t3flare/harness` paths redirect there, past the same check.
    const moved = movedSettingsPagePath(url.pathname);
    if (isSettingsPagePath(url.pathname) || moved !== undefined) {
      const config = guardConfig(env);
      const verdict = await Access.verifyHarnessRequest(request, config, keysFor(config.teamDomain ?? ""));
      if (!verdict.admitted) {
        console.log(JSON.stringify({ t3flare: "harness-refused", reason: verdict.reason, path: url.pathname }));
        return new Response("Not found\n", { status: 404 });
      }
      if (moved !== undefined)
        return new Response(null, {
          status: 308,
          headers: { location: `${moved}${url.search}`, "cache-control": "no-store" },
        });
      const caller: AccessCaller =
        verdict.caller.kind === "owner"
          ? { kind: "owner", subject: verdict.caller.subject ?? "" }
          : { kind: "service-token" };
      return env.ENVIRONMENT.getByName(ENVIRONMENT_NAME).harness(request, caller);
    }
    if (url.pathname === "/_t3flare" || url.pathname.startsWith("/_t3flare/")) {
      const config = guardConfig(env);
      // Local mode (local workerd only): no Access assertion, but still the admin token, and only on loopback.
      const local = env.T3FLARE_LOCAL_MODE === "true" && LOOPBACK_HOST.test(url.host);
      const verdict = local
        ? Access.verifyAdminToken(request, config)
        : await Access.verifyAdminRequest(request, config, keysFor(config.teamDomain ?? ""));
      if (!verdict.admitted) {
        // The caller learns nothing; the log says why.
        console.log(JSON.stringify({ t3flare: "admin-refused", reason: verdict.reason, path: url.pathname }));
        return new Response("Not found\n", { status: 404 });
      }
      // Step 3+ (review finding 6): the DO admits the Connect mutations by who was admitted here, so the header is
      // always ours, never the caller's.
      const headers = new Headers(request.headers);
      headers.set(Access.ADMIN_CALLER_HEADER, verdict.caller.kind);
      return env.ENVIRONMENT.getByName(ENVIRONMENT_NAME).fetch(new Request(request, { headers }));
    }
    if (isServerPath(url.pathname)) return env.ENVIRONMENT.getByName(ENVIRONMENT_NAME).fetch(request);
    return env.ASSETS.fetch(request);
  },

  async scheduled(_controller: { readonly cron?: string; readonly scheduledTime?: number }, env: Env): Promise<void> {
    try {
      const outcome = await runScheduledTagPoll(env, {
        build: typeof __T3FLARE_BUILD__ === "undefined" ? undefined : __T3FLARE_BUILD__,
        environmentName: ENVIRONMENT_NAME,
      });
      if (outcome.outcome === "do-invoked") {
        console.log(JSON.stringify({ t3flare: "tag-poll", ...outcome.result }));
      } else if (outcome.reason === "missing-build-info" || outcome.reason === "no-track-tag") {
        console.warn(JSON.stringify({ t3flare: "tag-poll-skipped", reason: outcome.reason }));
      }
    } catch (error) {
      console.error(
        JSON.stringify({ t3flare: "tag-poll-failed", error: error instanceof Error ? error.message : String(error) }),
      );
      throw error;
    }
  },
};
