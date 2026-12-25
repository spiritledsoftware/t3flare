// @effect-diagnostics nodeBuiltinImport:off
// The environment Worker (ADR-0014): the front door, the Environment DO and the stock t3 web client as static
// assets, plus the Access application that guards the admin routes. Deployed by scripts/stage.ts, which
// builds first and supplies the stage's secrets:
//
//   node scripts/stage.ts deploy <stage>      (build, web client, alchemy deploy)
//   node scripts/stage.ts destroy <stage>
//
// The Worker is prebuilt by build.ts and uploaded with `bundle: false` (ADR-0020): alchemy 2.0.0-beta.85 drops
// `build.input.plugins` on every update after the first deploy.
//
// The Owner's own values (the Access team, the Owner's email, the account's workers.dev subdomain, prod's domain, the
// update target) are Deployment settings (docs/deploy.md), read from the environment with no default: a missing or
// malformed one stops the deploy with its message (scripts/lib/deploymentSettings.ts; stage.ts checks them first).
//
// Prod alone has a custom domain (`T3FLARE_DOMAIN`; any other stage with one is refused below, a hostname in a Cloudflare
// zone of the account, from the GitHub environment `prod` in CI and the laptop's environment otherwise). When set, it is
// attached as a Workers Custom Domain and becomes the stage's only host: its workers.dev URL and preview URLs are
// turned off, so the domain's rate limit (below) cannot be sidestepped. A stage without a domain is served at workers.dev.
//
// Access (ADR-0010): `/ws`, `/mcp` and t3's auth routes are public (stock clients cannot pass Access); only
// `<host>/_t3flare` (and below) has an Access application, admitting the owner by email and the stage's own service
// token (for the acceptance test and the bump job). The Worker verifies the assertion itself against the application's
// `aud` (src/access.ts), and also requires the admin token. `<host>/_t3flare/mcp`, the Settings server's Owner-client
// endpoint (ADR-0035), has an application of its own with managed OAuth (`SettingsAccess` below) on every stage but
// prod, which stays out of layout (B) until the owner turns it on, and `bump`, the t3 bump's (ADR-0036;
// `ownerEndpointOn`).
//
// A stage with a domain also rate-limits t3's credential-presenting auth routes on that host (ADR-0010), as the
// `http_ratelimit` phase of the domain's zone: see `AUTH_RATE_LIMIT` below.
//
// The agents Worker (ADR-0014, step 2a) deploys in the same stack: its Session DOs, Workspace DOs with their Container
// (the image in apps/sandbox-image, built here with Docker), and the Container budget. It has no public URL. The two
// Workers bind each other's Durable Objects by script name, so their names are fixed per stage.
import * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Output from "alchemy/Output";
import * as State from "alchemy/State";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as fs from "node:fs";
import * as path from "node:path";

import { sandboxImageContext } from "@t3flare/sandbox-image";

import { MCP_WORKER_COMPATIBILITY } from "../mcp-worker/src/compatibility.ts";

import { COMPATIBILITY } from "./build.ts";
import { type DeploymentSettingName, optionalSetting, requiredSetting } from "./scripts/lib/deploymentSettings.ts";
import { fetchLiveRedirectUris } from "./scripts/lib/redirectUrisSync.ts";
import { credentialsFile, redirectUrisHandoffFile, standinFile } from "./stage-files.ts";
import { stageNames } from "./stage-names.ts";
import {
  ownerEndpointOn,
  SETTINGS_MCP_PATH,
  SETTINGS_OAUTH_GRANT,
  SETTINGS_OAUTH_REDIRECT_URIS,
  settingsMcpUrl,
} from "./src/settings/endpointLayout.ts";

const here = import.meta.dirname;

/** A Deployment setting from the environment, unset when it is unset or empty; a malformed one dies with its message. */
const optional = Effect.fn("optional")(function* (name: DeploymentSettingName) {
  const result = optionalSetting({ [name]: Option.getOrUndefined(yield* Config.option(Config.String(name))) }, name);
  return result.ok ? result.value : yield* Effect.die(new Error(result.error));
});

/** A Deployment setting from the environment, with no default: a missing or malformed one dies with its message. */
const required = Effect.fn("required")(function* (name: DeploymentSettingName) {
  const result = requiredSetting({ [name]: Option.getOrUndefined(yield* Config.option(Config.String(name))) }, name);
  return result.ok ? result.value : yield* Effect.die(new Error(result.error));
});

/**
 * The routes of t3's server (t3code, pinned) that take a credential from a caller who has no session yet, and so are
 * what a guesser or a flood would hit. All are POSTs:
 *
 *   /oauth/token               token exchange: pairing a desktop/mobile client (bearer or DPoP-bound) and hourly
 *                              DPoP access-token renewal (packages/contracts/src/environmentHttp.ts, auth/http.ts)
 *   /api/auth/browser-session  bootstrap token -> session cookie: pairing the web client
 *                              (environmentHttp.ts:570, auth/http.ts:300)
 *   /oauth/mcp/register        MCP OAuth dynamic client registration (environmentHttp.ts:648, auth/mcpOAuthHttp.ts:103)
 *   /oauth/mcp/approval        MCP OAuth consent: the owner's session approves a client (environmentHttp.ts:656,
 *                              mcpOAuthHttp.ts:149)
 *   /oauth/mcp/decision        MCP OAuth consent decision (environmentHttp.ts:665, mcpOAuthHttp.ts:174)
 *   /oauth/mcp/token           MCP OAuth authorization code -> token (environmentHttp.ts:674, mcpOAuthHttp.ts:187)
 *
 * Not limited, because a paired client calls them on every (re)connect and they need its session anyway:
 * GET /api/auth/session, POST /api/auth/websocket-ticket[/:use] (environmentHttp.ts:563, 585, 592), `/ws` and `/mcp`.
 * Guest links (/api/guest/redeem) are not mounted here (src/t3/composition.ts). Paired DPoP clients renew their 1-hour
 * access token at `/oauth/token` (~1 POST/hour per device, rolling 30-day inactivity window, ADR-0010), browser
 * sessions last 30 days, and MCP Peer links renew on use, so normal traffic stays far below 10 POSTs / 10 s per IP.
 */
const AUTH_PATHS = [
  "/oauth/token",
  "/api/auth/browser-session",
  "/oauth/mcp/register",
  "/oauth/mcp/approval",
  "/oauth/mcp/decision",
  "/oauth/mcp/token",
];

/**
 * 10 such requests per 10 s from one IP (per Cloudflare data center), then 429 for 10 s. The zone (prod's, at first) is
 * on the Free plan, which allows one rate limiting rule, a 10 s period and a 10 s block, counted by IP. Normal use
 * peaks well below: pairing is 1 request per client (desktop and web paired at once from one network: 2), an MCP
 * client's sign-in 3 to 4 (register, approval, decision, token), so even all of those at once from one network (6)
 * stays under 10, and a blocked caller waits only 10 s.
 * A guesser is held to 1 request a second per IP against 256-bit bootstrap tokens; the limit is there to keep floods
 * off the Environment DO, which every auth request wakes.
 */
const AUTH_RATE_LIMIT = { requestsPerPeriod: 10, period: 10, mitigationTimeout: 10 };

/** SPI-1061: the port a test stage's stand-in t3 listens on in its container (its zone is `T3FLARE_STANDIN_ZONE`). */
const STANDIN_PORT = 3773;

export default Alchemy.Stack(
  "t3flare",
  { providers: Cloudflare.providers(), state: Cloudflare.state() },
  Effect.gen(function* () {
    const stage = yield* Alchemy.Stage;
    // The names derived from the stage, kept with the bound they put on a Stage name (stage-names.ts).
    const names = stageNames(stage);
    const {
      environment: name,
      agents: agentsName,
      codemode: codemodeName,
      mcp: mcpName,
      mcpFixture: fixtureName,
      probe: probeName,
    } = names;
    // Test stages: the tools step's fixture MCP server, when the stage has its bearer (scripts/stage.ts).
    const fixtureBearer =
      stage === "prod" ? "" : yield* Config.String("T3FLARE_FIXTURE_BEARER").pipe(Config.withDefault(""));
    // The account's workers.dev subdomain: the Worker's host has to be known to name the Access destination.
    const workersDevHost = `${name}.${yield* required("T3FLARE_WORKERS_DEV_SUBDOMAIN")}.workers.dev`;
    // The stage's custom domain, if it has one (unset or empty: workers.dev only).
    const domain = (yield* optional("T3FLARE_DOMAIN")) ?? "";
    // SPI-1175: only prod has one. Another stage given prod's domain would take over prod's Access application (alchemy
    // finds it by domain) and the zone's rate-limit ruleset (owned whole by one stage); stage.ts refuses it first
    // (scripts/lib/deployPlan.ts), and this refuses a direct alchemy run.
    if (domain !== "" && stage !== "prod") {
      return yield* Effect.die(
        new Error(`T3FLARE_DOMAIN is set (to ${domain}) for the stage ${stage}: only prod has a custom domain`),
      );
    }
    const host = domain === "" ? workersDevHost : domain;
    // The Access team (`<team>.cloudflareaccess.com`) of the Owner's account, and the one person it admits.
    const teamDomain = yield* required("T3FLARE_ACCESS_TEAM_DOMAIN");
    const ownerEmail = yield* required("T3FLARE_OWNER_EMAIL");
    // In-app Updates (ADR-0037, plan D14): the repository whose CI an Update dispatches (the Deployment repository), on
    // prod; unset, the Environment has no update target. A press lands a bump on that repository's main, which deploys
    // its prod, so another stage given one is refused (stage.ts refuses it first, scripts/lib/deployPlan.ts).
    const updateRepo = yield* optional("T3FLARE_UPDATE_REPO");
    if (stage !== "prod" && updateRepo !== undefined) {
      return yield* Effect.die(
        new Error(`T3FLARE_UPDATE_REPO is set for the stage ${stage}: only prod has an update target`),
      );
    }
    // A shorter idle delay for test stages (ADR-0003's default is 60 s).
    const idleAfterMs = yield* Config.String("T3FLARE_IDLE_AFTER_MS").pipe(Config.withDefault(""));
    // Optional override for t3's Effect MinimumLogLevel (default "Warn"; e.g. "Info" when debugging).
    const logLevel = yield* Config.String("T3FLARE_LOG_LEVEL").pipe(Config.withDefault(""));
    // The first pass of a deploy to a new stage: no Durable Object bindings across the two Workers (scripts/stage.ts).
    const bootstrapPass = (yield* Config.String("T3FLARE_DEPLOY_BOOTSTRAP").pipe(Config.withDefault(""))) === "1";
    // Overrides every Durable turn's Turn limit (the setting's and its default), shortened on a stage for its check (step
    // 2a M5): unset in normal deploys.
    const turnDeadlineMs = yield* Config.String("T3FLARE_TURN_DEADLINE_MS").pipe(Config.withDefault(""));
    // The terminal hold (30 min) and the Grace (an Environment setting, ADR-0043) shortened on a stage for their checks.
    const terminalIdleMs = yield* Config.String("T3FLARE_TERMINAL_IDLE_MS").pipe(Config.withDefault(""));
    const terminalPromptIdleMs = yield* Config.String("T3FLARE_TERMINAL_PROMPT_IDLE_MS").pipe(Config.withDefault(""));
    const sweepGraceMs = yield* Config.String("T3FLARE_SWEEP_GRACE_MS").pipe(Config.withDefault(""));
    // A test stage's way to replace the codemode sandbox's code (its objects reset), for the sandbox-loss probe (M0 P14).
    const sandboxGeneration = yield* Config.String("T3FLARE_SANDBOX_GEN").pipe(Config.withDefault(""));

    // The Owner-client endpoint (layout (B), ADR-0036) on this stage: every stage but `bump` (the t3 bump's CI token); one switch, `OWNER_ENDPOINT_EXCLUDED_STAGES` in src/settings/endpointLayout.ts.
    const ownerEndpoint = ownerEndpointOn(stage);

    const serviceToken = yield* Cloudflare.Access.ServiceToken("AdminServiceToken", {
      name: `${name}-admin`,
      duration: "8760h",
      // Prod's secret was rotated on 2026-11-15, after it was printed in an agent's session; the old one stopped working
      // within the hour. Bump the version to rotate again.
      ...(stage === "prod" ? { clientSecretVersion: 2, previousClientSecretExpiresAt: "2026-11-15T13:00:00Z" } : {}),
    });
    const admin = yield* Cloudflare.Access.Application("AdminAccess", {
      name: `${name} admin`,
      type: "self_hosted",
      // `domain` too: Cloudflare keeps the application's primary domain unless it is given, and refuses one that is not
      // among the destinations (prod's was its workers.dev host).
      domain: `${host}/_t3flare`,
      destinations: [{ type: "public", uri: `${host}/_t3flare` }],
      sessionDuration: "24h",
      appLauncherVisible: false,
      // Its cookie is scoped to `/_t3flare`, so it never meets the Owner-client endpoint's (below; ADR-0035, plan D13).
      // Not on a stage without the endpoint (`bump`): its admin application stays as it was.
      ...(ownerEndpoint ? { pathCookieAttribute: true } : {}),
      policies: [
        { name: "owner", decision: "allow", include: [{ email: ownerEmail }] },
        {
          name: "stage service token",
          decision: "non_identity",
          include: [{ serviceToken: serviceToken.serviceTokenId }],
        },
      ],
    } as never);
    // The Owner-client endpoint's own Access application (ADR-0036, ADR-0053, plan D13; layout (B),
    // src/settings/endpointLayout.ts), on every stage but `bump` (`ownerEndpoint`): `<host>/_t3flare/mcp` with managed
    // OAuth. On a brand-new stage (`SettingsAccess` absent from Alchemy state), seed `SETTINGS_OAUTH_REDIRECT_URIS`.
    // On an existing stage, read the live Environment's redirect URIs via the stage service token + admin token; on a
    // pre-feature Worker (404) or recovery deploy (5xx/timeout), omit `allowedUris` so Alchemy preserves Cloudflare's
    // live `observed.allowedUris` untouched.
    type SettingsRedirectUrisPlan = {
      readonly allowedUris: ReadonlyArray<string> | undefined;
      readonly applied: { readonly revision: number; readonly uris: ReadonlyArray<string> } | undefined;
    };
    const PRESERVE_OBSERVED: SettingsRedirectUrisPlan = { allowedUris: undefined, applied: undefined };
    const adminTokenRedacted = ownerEndpoint ? yield* Config.Redacted("T3FLARE_ADMIN_TOKEN") : undefined;
    const liveRedirectUris = ownerEndpoint
      ? Output.all(serviceToken.clientId, serviceToken.clientSecret).pipe(
          Output.mapEffect(([clientId, clientSecret]) =>
            Effect.gen(function* () {
              const stateStore = yield* yield* State.State;
              const existingSettingsAccess = yield* stateStore
                .get({ stack: "t3flare", stage, fqn: "SettingsAccess" })
                .pipe(Effect.orDie);
              if (existingSettingsAccess === undefined || existingSettingsAccess.status === "creating") {
                const seeded: SettingsRedirectUrisPlan = {
                  allowedUris: [...SETTINGS_OAUTH_REDIRECT_URIS],
                  applied: undefined,
                };
                return seeded;
              }
              if (clientSecret === undefined || adminTokenRedacted === undefined) {
                console.warn(
                  "t3flare: SettingsAccess service token secret unavailable; preserving observed allowedUris",
                );
                return PRESERVE_OBSERVED;
              }
              const live = yield* Effect.promise(() =>
                fetchLiveRedirectUris({
                  host,
                  clientId,
                  clientSecret: Redacted.value(clientSecret as Redacted.Redacted<string>),
                  adminToken: Redacted.value(adminTokenRedacted),
                }),
              );
              if (live.kind === "ok") {
                const synced: SettingsRedirectUrisPlan = {
                  allowedUris: [...live.uris],
                  applied: { revision: live.revision, uris: [...live.uris] },
                };
                return synced;
              }
              if (live.kind === "upgrade") {
                console.log(
                  "t3flare: redirect-uris endpoint returned 404 (pre-feature Worker); preserving observed allowedUris",
                );
              } else {
                console.warn(
                  `t3flare: could not read live redirect URIs from https://${host} (${live.reason}); preserving observed allowedUris`,
                );
              }
              return PRESERVE_OBSERVED;
            }),
          ),
        )
      : undefined;
    const settingsAccess = ownerEndpoint
      ? yield* Cloudflare.Access.Application("SettingsAccess", {
          name: `${name} settings`,
          type: "self_hosted",
          domain: `${host}${SETTINGS_MCP_PATH}`,
          destinations: [{ type: "public", uri: `${host}${SETTINGS_MCP_PATH}` }],
          sessionDuration: "24h",
          appLauncherVisible: false,
          pathCookieAttribute: true,
          oauthConfiguration: {
            enabled: true,
            grant: { ...SETTINGS_OAUTH_GRANT },
            dynamicClientRegistration: {
              enabled: true,
              allowAnyOnLocalhost: true,
              allowAnyOnLoopback: true,
              allowedUris:
                liveRedirectUris === undefined
                  ? [...SETTINGS_OAUTH_REDIRECT_URIS]
                  : Output.map(liveRedirectUris, (r) => r.allowedUris),
            },
          },
          policies: [
            { name: "owner", decision: "allow", include: [{ email: ownerEmail }] },
            {
              name: "stage service token",
              decision: "non_identity",
              include: [{ serviceToken: serviceToken.serviceTokenId }],
            },
          ],
        } as never)
      : undefined;

    // Models are the owner's Model endpoints (ADR-0034), set on the Settings page; no Worker holds a model setting. The GitHub App (ADR-0013) comes from
    // ~/.config/t3flare/dev.env or CI's environment.
    // SPI-1162: the stage's credentials key, under which the Environment seals the Model endpoints' API keys. 256 random
    // bits made once per stage on its first deploy after this, kept in the stage's alchemy state (Cloudflare's, so CI and
    // the laptop share it), and gone with the stage: prod gets its own at its next deploy, with nothing for the owner to
    // do. Losing the state means entering the keys again.
    const credentialsKey = yield* Alchemy.Random("CredentialsKey", { bytes: 32 });

    const workspaceContainer = Cloudflare.Container("WorkspaceContainer", {
      schedulingPolicy: "durable_object",
      context: sandboxImageContext,
    } as never);

    // Code mode's sandbox (ADR-0027): pi-codemode's QuickJS Durable Object, one object per Session, in a Worker of its own
    // so a computing script holds this isolate's thread rather than the Session's. Bundled by alchemy (ADR-0020's
    // refinement: a wasm module, nothing of t3). No URL; only the agents Worker's binding reaches it.
    yield* Cloudflare.Worker("CodemodeSandbox", {
      name: codemodeName,
      main: path.join(here, "../codemode-sandbox/src/worker.ts"),
      compatibility: COMPATIBILITY,
      workersDev: { enabled: false, previewsEnabled: false },
      env: {
        CODEMODE_SANDBOX: Cloudflare.DurableObject("CodemodeSandbox", { className: "CodemodeSandbox" }),
        ...(sandboxGeneration === "" || stage === "prod" ? {} : { T3FLARE_SANDBOX_GEN: sandboxGeneration }),
      },
      observability: { enabled: true, logs: { enabled: true, invocationLogs: true } },
    } as never);

    // The MCP Worker (ADR-0028): runs every outbound HTTP request for stock t3's MCP gateway, `McpClientOAuth`, and
    // `McpServerIcons`. No bindings, `global_fetch_strictly_public`, no URL: only the Environment's `MCP_GATEWAY`
    // binding reaches it. Bundled by alchemy (ADR-0020's refinement: nothing of t3).
    const mcpWorker = yield* Cloudflare.Worker("McpWorker", {
      name: mcpName,
      main: path.join(here, "../mcp-worker/src/worker.ts"),
      compatibility: { date: MCP_WORKER_COMPATIBILITY.date, flags: [...MCP_WORKER_COMPATIBILITY.flags] },
      workersDev: { enabled: false, previewsEnabled: false },
      observability: { enabled: true, logs: { enabled: true, invocationLogs: true } },
    } as never);

    if (fixtureBearer !== "") {
      yield* Cloudflare.Worker("McpFixture", {
        name: fixtureName,
        main: path.join(here, "scripts/tools/fixtureMcp.ts"),
        compatibility: COMPATIBILITY,
        workersDev: { enabled: true, previewsEnabled: false },
        env: {
          FIXTURE_BEARER: Config.Redacted("T3FLARE_FIXTURE_BEARER"),
          LOG: Cloudflare.DurableObject("FixtureLog", { className: "FixtureLog" }),
        },
      } as never);
    }

    // Parity batch 2: a test stage's probe Worker (scripts/pbatch2/probe.ts), made when the stage asks (`T3FLARE_PROBE=1`),
    // never for prod: an OTLP receiver.
    // The harness points t3's OTLP settings at it.
    const probe = stage !== "prod" && (yield* Config.String("T3FLARE_PROBE").pipe(Config.withDefault(""))) === "1";
    if (probe) {
      yield* Cloudflare.Worker("Probe", {
        name: probeName,
        main: path.join(here, "scripts/pbatch2/probe.ts"),
        compatibility: COMPATIBILITY,
        workersDev: { enabled: true, previewsEnabled: false },
        env: {
          PROBE_KEY: Config.Redacted("T3FLARE_PROBE_KEY"),
          LOG: Cloudflare.DurableObject("ProbeLog", { className: "ProbeLog" }),
        },
      } as never);
    }
    const agents = yield* Cloudflare.Worker("Agents", {
      name: agentsName,
      main: path.join(here, "../agents/dist/worker/worker.js"),
      bundle: false,
      compatibility: COMPATIBILITY,
      workersDev: { enabled: false, previewsEnabled: false },
      env: {
        SESSIONS: Cloudflare.DurableObject("SessionDO", { className: "SessionDO" }),
        WORKSPACES: Cloudflare.DurableObject("WorkspaceDO", {
          className: "WorkspaceDO",
          containers: [workspaceContainer],
        } as never),
        CONTAINER_BUDGET: Cloudflare.DurableObject("ContainerBudget", { className: "ContainerBudget" }),
        ...(bootstrapPass
          ? {}
          : {
              ENVIRONMENT: Cloudflare.DurableObject("EnvironmentDO", { className: "EnvironmentDO", scriptName: name }),
              CODEMODE_SANDBOX: Cloudflare.DurableObject("CodemodeSandbox", {
                className: "CodemodeSandbox",
                scriptName: codemodeName,
              }),
            }),
        LOADER: Cloudflare.WorkerLoader(),
        // The model fault route (step 2a part 2) answers on test stages only.
        ...(stage === "prod" ? {} : { T3FLARE_FAULTS: "1" }),
        ...(turnDeadlineMs === "" ? {} : { T3FLARE_TURN_DEADLINE_MS: turnDeadlineMs }),
        ...(terminalIdleMs === "" ? {} : { T3FLARE_TERMINAL_IDLE_MS: terminalIdleMs }),
        ...(terminalPromptIdleMs === "" ? {} : { T3FLARE_TERMINAL_PROMPT_IDLE_MS: terminalPromptIdleMs }),
      },
      observability: { enabled: true, logs: { enabled: true, invocationLogs: true } },
    } as never);

    const environment = yield* Cloudflare.Worker("Environment", {
      name,
      main: path.join(here, "dist/worker/worker.js"),
      bundle: false,
      compatibility: COMPATIBILITY,
      // Cloudflare defers a Durable Object's code update by up to five minutes while it is active (an open client socket),
      // so a deploy would otherwise leave the Environment on its old code, and a check made right after it would see the
      // old build. The Environment adopts new code at once, as a restart does (ADR-0004): clients reconnect, and running
      // turns continue from their Sessions. The agents Worker keeps the default: its Sessions finish in-flight work first.
      codeUpdateStrategy: { mode: "immediate" },
      // Hourly t3code tag poller (ADR-0037 §8, #388): enabled only when an update target is configured (prod);
      // throwaway and laptop stages without T3FLARE_UPDATE_REPO run no Cron Trigger.
      crons: updateRepo !== undefined ? ["17 * * * *"] : [],
      // A stage with a domain is served there only (no workers.dev URL, no version preview URLs).
      ...(domain === "" ? {} : { domain, workersDev: false }),
      env: {
        ENVIRONMENT: Cloudflare.DurableObject("EnvironmentDO", { className: "EnvironmentDO" }),
        T3_BOOTSTRAP_TOKEN: Config.Redacted("T3_BOOTSTRAP_TOKEN"),
        T3FLARE_ADMIN_TOKEN: Config.Redacted("T3FLARE_ADMIN_TOKEN"),
        T3FLARE_CREDENTIALS_KEY: credentialsKey.text,
        T3FLARE_ACCESS_TEAM_DOMAIN: teamDomain,
        T3FLARE_ACCESS_AUD: admin.aud,
        // Unset without the endpoint: the Worker then answers `/_t3flare/mcp` 404 `not_configured`.
        ...(settingsAccess === undefined ? {} : { T3FLARE_ACCESS_SETTINGS_AUD: settingsAccess.aud }),
        // The t3 host as deployed (ADR-0026): what the panel's `Origin` must name, the OAuth redirect's host, and the
        // `/mcp` a CLI is given (never taken from a request).
        T3FLARE_HOST: host,
        T3FLARE_OWNER_EMAIL: ownerEmail,
        T3FLARE_ACCESS_SERVICE_CLIENT_ID: serviceToken.clientId,
        MCP_GATEWAY: Cloudflare.WorkerEntrypoint(mcpWorker as never, "McpGatewayFetch"),
        // G11 (ADR-0031): Browser Run, t3's server browser and HTML renders. No recording, no Live View (src/preview).
        BROWSER: Cloudflare.Browser(),
        ...(bootstrapPass
          ? {}
          : {
              SESSIONS: Cloudflare.DurableObject("SessionDO", { className: "SessionDO", scriptName: agentsName }),
              WORKSPACES: Cloudflare.DurableObject("WorkspaceDO", { className: "WorkspaceDO", scriptName: agentsName }),
              CONTAINER_BUDGET: Cloudflare.DurableObject("ContainerBudget", {
                className: "ContainerBudget",
                scriptName: agentsName,
              }),
              // G11 (ADR-0031): the Container previews' way in, one method of the Workspace DO (`WorkspaceContainerPreviews`).
              WORKSPACE_PREVIEWS: Cloudflare.WorkerEntrypoint(agents as never, "WorkspaceContainerPreviews"),
              // SPI-1163: text generation on a Model endpoint's model, one pi-ai request (`EndpointTextGeneration`).
              TEXT_GENERATION: Cloudflare.WorkerEntrypoint(agents as never, "EndpointTextGeneration"),
            }),
        T3FLARE_GITHUB_APP_ID: Config.String("T3FLARE_GITHUB_APP_ID"),
        T3FLARE_GITHUB_APP_PRIVATE_KEY: Config.Redacted("T3FLARE_GITHUB_APP_PRIVATE_KEY"),
        ...(idleAfterMs === "" ? {} : { T3FLARE_IDLE_AFTER_MS: idleAfterMs }),
        ...(logLevel === "" ? {} : { T3FLARE_LOG_LEVEL: logLevel }),
        // Step 3+ (ADR-0025): test stages keep the T3 Connect account token and let the service token run the Connect
        // routes; prod discards the token after the link and admits only the owner's own identity there.
        ...(stage === "prod" ? {} : { T3FLARE_CONNECT_KEEP_ACCOUNT_TOKEN: "1", T3FLARE_CONNECT_SERVICE_TOKEN: "1" }),
        // Step 4a: the process channel's probe program and stage-only checks answer on test stages only.
        ...(stage === "prod" ? {} : { T3FLARE_FAULTS: "1" }),
        // In-app Updates (ADR-0037, plan D14): the update target, when the deploy sets one (above).
        ...(updateRepo === undefined ? {} : { T3FLARE_UPDATE_REPO: updateRepo }),
        ...(sweepGraceMs === "" ? {} : { T3FLARE_SWEEP_GRACE_MS: sweepGraceMs }),
      },
      assets: {
        directory: path.join(here, "dist/web"),
        notFoundHandling: "single-page-application",
        // t3's server paths (DEV_PROXIED_PATH_PREFIXES) reach the Worker before the assets.
        runWorkerFirst: ["/api/*", "/ws", "/oauth/*", "/.well-known/*", "/mcp", "/mcp/*", "/_t3flare", "/_t3flare/*"],
      },
      observability: { enabled: true, logs: { enabled: true, invocationLogs: true } },
    });

    if (domain !== "") {
      // Owns the zone's whole http_ratelimit entrypoint (one per zone; the Free plan allows one rule in it), so only one
      // stage may have a domain in a given zone.
      const { accountId } = yield* yield* Cloudflare.CloudflareEnvironment;
      const zoneId = yield* Cloudflare.Zone.resolveZoneId({ accountId, zone: undefined, hostname: domain }).pipe(
        Effect.orDie,
      );
      yield* Cloudflare.Ruleset.Ruleset("AuthRateLimit", {
        zone: { zoneId } as never,
        phase: "http_ratelimit",
        name: "t3flare auth rate limit",
        description: `t3's auth routes on ${domain} (apps/environment/alchemy.run.ts)`,
        rules: [
          {
            ref: names.authRule,
            description: `t3flare ${stage}: t3's auth routes on ${domain}`,
            expression: `(http.host eq "${domain}" and http.request.method eq "POST" and http.request.uri.path in {${AUTH_PATHS.map((p) => `"${p}"`).join(" ")}})`,
            action: "block",
            ratelimit: { characteristics: ["cf.colo.id", "ip.src"], ...AUTH_RATE_LIMIT },
          },
        ],
      });
    }

    // SPI-1061 (plan §8, D21): a test stage's stand-in laptop, a stock t3 in Docker on the machine running the stage
    // scripts, is exposed by a named Cloudflare Tunnel at one open hostname with no Access in front, as every real Route
    // is. Made only when the stage asks (`T3FLARE_STANDIN=1`), never for prod. Its token goes to a 0600 file for the
    // container's `cloudflared` (scripts/lib/standin.ts), never printed; the tunnel and its record go with the stage.
    const standin = stage !== "prod" && (yield* Config.String("T3FLARE_STANDIN").pipe(Config.withDefault(""))) === "1";
    let standinHost: string | undefined;
    let standinCredentials: unknown;
    if (standin) {
      standinHost = `${names.standin}.${yield* required("T3FLARE_STANDIN_ZONE")}`;
      const tunnel = yield* Cloudflare.Tunnel.Tunnel("StandinTunnel", {
        name: names.standin,
        // cloudflared runs in the stand-in's container, beside t3; `Host` is passed as it is, which t3 needs.
        ingress: [
          { hostname: standinHost, service: `http://localhost:${STANDIN_PORT}` },
          { service: "http_status:404" },
        ],
      });
      const { accountId } = yield* yield* Cloudflare.CloudflareEnvironment;
      const zoneId = yield* Cloudflare.Zone.resolveZoneId({ accountId, zone: undefined, hostname: standinHost }).pipe(
        Effect.orDie,
      );
      yield* Cloudflare.DNS.Record("StandinDns", {
        zoneId,
        name: standinHost,
        type: "CNAME",
        content: Output.map(tunnel.tunnelId, (id) => `${id}.cfargotunnel.com`),
        proxied: true,
        comment: `t3flare ${stage} stand-in (SPI-1061); destroyed with the stage`,
      } as never);
      const host = standinHost;
      standinCredentials = Output.map(tunnel.token, (token) => {
        const file = standinFile(stage);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(
          file,
          JSON.stringify({ host, port: STANDIN_PORT, token: Redacted.value(token as Redacted.Redacted<string>) }),
          { mode: 0o600 },
        );
        return path.relative(here, file);
      });
    }

    // The stage's service-token credentials and URL (its custom domain when it has one), for the stage scripts; never
    // printed.
    const credentials = Output.map(
      Output.all(serviceToken.clientId, serviceToken.clientSecret, environment.url),
      ([clientId, clientSecret]) => {
        const url = `https://${host}`;
        const file = credentialsFile(stage);
        if (clientSecret !== undefined) {
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(
            file,
            JSON.stringify({
              url,
              ...(ownerEndpoint ? { settingsMcpUrl: settingsMcpUrl(host) } : {}),
              clientId,
              clientSecret: Redacted.value(clientSecret as Redacted.Redacted<string>),
            }),
            { mode: 0o600 },
          );
        }
        return path.relative(here, file);
      },
    );
    const redirectUrisHandoff =
      settingsAccess !== undefined && liveRedirectUris !== undefined
        ? Output.map(Output.all(settingsAccess.aud, liveRedirectUris), ([, resolved]) => {
            const file = redirectUrisHandoffFile(stage);
            if (resolved.applied !== undefined) {
              fs.mkdirSync(path.dirname(file), { recursive: true });
              fs.writeFileSync(file, JSON.stringify(resolved.applied), { mode: 0o600 });
              return path.relative(here, file);
            }
            fs.rmSync(file, { force: true });
            return null;
          })
        : undefined;
    return {
      url: environment.url,
      host,
      accessAud: admin.aud,
      ...(settingsAccess === undefined
        ? {}
        : { settingsAccessAud: settingsAccess.aud, settingsMcpUrl: settingsMcpUrl(host) }),
      ...(redirectUrisHandoff === undefined ? {} : { redirectUrisHandoff }),
      credentials,
      agents: agents.workerName,
      ...(standin ? { standin: standinCredentials as never, standinHost } : {}),
    };
  }),
);
