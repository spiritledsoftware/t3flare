// @effect-diagnostics globalDate:off globalConsole:off globalTimers:off extendsNativeError:off cryptoRandomUUID:off globalFetch:off
// The host is plain DO code around t3's Effect runtime, so it uses the platform's timers and errors.
// The Environment DO (ADR-0002): the host around t3's runtime. It boots t3 lazily (the 1 s startup
// limit), counts boots and falls back to safe mode (bootState.ts), seeds t3's bootstrap grant only while
// pairing is armed (ADR-0010), resets itself when idle and wakes on one alarm (ADR-0003), and answers the
// admin routes the Worker has already verified (admin.ts).
import { DurableObject } from "cloudflare:workers";
import type { DurableObjectState, WebSocket as CfWebSocket } from "@cloudflare/workers-types/index.ts";

import type { McpRpcAnswer, McpRpcRequest, SessionPush, SessionPushAnswer } from "@t3flare/session-protocol";
import type { TerminalPush, TerminalPushAnswer } from "@t3flare/workspace-client";
import type { SkillSet } from "@t3flare/skills";
import {
  type BaseBuildRecord,
  BUILDERS,
  CLIENTS_PER_KEY,
  extensionOf,
  GITHUB_RETRY_SECONDS,
  MCP_RESULT_KIB,
  OUTSIDE_REQUEST_MS,
  parkAfterMsOf,
  REMOTE_RETRY_MINUTES,
  SAFE_MODE_AFTER_FAILURES,
  type ResolvedEnvironment,
  resolveHarness,
  ENVIRONMENT_SETTINGS,
  fitPorts,
  type ResolvedHarness,
  settingsServerElicitationModeOf,
  settingsServerLimitsOf,
} from "@t3flare/harness-registry";

import { bindEnvironmentServices, environmentServices } from "./agents/bindings.ts";
import { type ParkedCards, parkedCards } from "./provider/cli/parked.ts";
import { noteChangeClosed, parkedChangeRecheck } from "./provider/cli/parkedChanges.ts";
import { graceMoved, ownerSweep, SweepWake } from "./agents/sweepWake.ts";
import { GitHubTokens } from "./agents/github.ts";
import { deliverPush } from "./agents/sessionSink.ts";
import { SWEEP_EVERY_MS, sweepSettingsOf } from "./agents/deletionSettings.ts";
import { sweptSessionsIn } from "./agents/sweptSessions.ts";
import { ProcessChannel } from "./agents/processChannel.ts";
import { scratchProjectOf } from "./agents/scratch.ts";
import { authRunnerRemoteOf } from "./agents/authRunner.ts";
import { locate, workspaceRpc } from "./agents/workspaceClient.ts";
import { workspaceRegistry } from "./agents/workspaces.ts";
import type { AgentsBindings } from "./agents/rpc.ts";
import type { PurgingSince, SweepReport, SweptSessions } from "./agents/deletion.ts";
import type { WorkspacesApi } from "./agents/workspaceActions.ts";
import * as BootState from "./host/bootState.ts";
import * as Idle from "./host/idle.ts";
import * as ModuleState from "./host/moduleState.ts";
import * as Pairing from "./host/pairing.ts";
import { isRefusedRelayRoute } from "./host/relayRoutes.ts";
import { bindStateStorage, readFile as readStateFile } from "./platform/stateStore.ts";
import { HibernatingSocketHub } from "./platform/hibernatingSockets.ts";
import { resetLocks } from "./shims/proper-lockfile.ts";
import { readSecretText } from "./platform/secretStore.ts";
import type { AccessCaller } from "./access.ts";
import { openVariables } from "./harness/variableSeal.ts";
import { auditWorkspace, harnessStore, resolveEnvironmentCached } from "./harness/store.ts";
import { type CredentialBroker, credentialBroker } from "./credentials/broker.ts";
import { type CliSignInStore, cliSignInStore } from "./credentials/cliSignIn.ts";
import {
  createOpenCodeBroker,
  type OpenCodeBroker,
  type OpenCodeDirectAccessResult,
} from "./credentials/opencodeBroker.ts";
import { REPOSITORY_LOOKUP_GITHUB_PERMISSIONS } from "@t3flare/github-app/permissions";
import { cliOverridesChanged, cliOverridesStore, type CliOverridesStore } from "./updates/cliOverrides.ts";
import {
  type CliUpdateView,
  inPlaceCliUpdater,
  type InPlaceCliUpdater,
  readCliUpdateView,
} from "./updates/inPlaceCliUpdate.ts";
import { resolveCliRelease } from "./updates/npmRelease.ts";
import { updateRepoOf } from "./updates/actions.ts";
import { chatgptSignIn } from "./credentials/chatgpt.ts";
import { copilotSignIn } from "./credentials/copilot.ts";
import { sealedStore, type ValueSealer, valueSealer } from "./credentials/sealed.ts";
import {
  ANTIGRAVITY_SETTINGS_PATH,
  antigravityRelayTargetIds,
  resolveAntigravityRelayTarget,
} from "./endpoints/antigravityRelay.ts";
import { expireOnStage } from "./endpoints/expireHook.ts";
import type { SignInLeakPatterns } from "./endpoints/leak.ts";
import { endpointStore, type EndpointStore } from "./endpoints/store.ts";
import type { EndpointCredential, EndpointCredentialRequest, ModelEndpoints } from "@t3flare/models/endpoints";
import { isAntigravityRelayTargetId, type ModelRelayTarget, relayTargetOf } from "@t3flare/models/relay";
import type { SkillsApiDeps } from "./skills/api.ts";
import type { SettingsMcpCaller } from "./settings/caller.ts";
import type { OwnerClients } from "./settings/clients.ts";
import type { ChangeState } from "./settings/changes.ts";
import {
  makeCoordinatedSecretRefConsumer,
  type RuntimeSecretRefConsume,
  type SecretRefConsumer,
  type SecretRefConsumeResult,
  threadProjectIdFrom,
} from "./settings/secretRefs.ts";
import type { SettingsServerDeps } from "./settings/server.ts";
import { githubReader, readAccessFor } from "./skills/contents.ts";
import { type SkillStore, skillStore } from "./skills/store.ts";
import { isInternalSettingsHost, makeGatewayFetch, type McpGatewayFetchBinding } from "./t3/mcpGateway.ts";
import { currentTerminals, resetTerminals } from "./terminal/current.ts";
import { runRuntimeCleanups } from "./host/memoryCleanup.ts";
import type { Runtime } from "./runtime.ts";
import type { BrowserRunBinding, BrowserRunFetcher } from "./preview/browserRun.ts";
import type { ContainerPreviewProps } from "./preview/containerPreviews.ts";
import { closeLeftoverSessions } from "./preview/sessions.ts";
import { previewStore } from "./preview/store.ts";
import { limitStore, limitWiring } from "./usage/limits.ts";
import { acceptUsage, usageStore } from "./usage/records.ts";
import { environmentUpdates, updateActionsClient } from "./updates/environment.ts";
import { pollBumpDispatcher, type PollBumpResult } from "./updates/tagPoll.ts";

/** SPI-1163: the model the text-generation setting was last pointed at as its default. */
const SEEDED_TEXT_MODEL_KEY = "t3flare:text-generation-default";

/** The loopback bindings of this Worker's entry (`worker.ts`) the Environment DO hands Browser Run (G11). */
interface EnvironmentExports {
  readonly ContainerPreviews: (options: { readonly props: ContainerPreviewProps }) => BrowserRunFetcher;
}

export interface EnvironmentEnv extends AgentsBindings {
  readonly T3_BOOTSTRAP_TOKEN?: string;
  /** Set when the Owner-client endpoint is deployed (ADR-0036): the panel then shows its URL and its clients. */
  readonly T3FLARE_ACCESS_SETTINGS_AUD?: string;
  /** The GitHub App (ADR-0013): only this Worker holds its key; the Environment DO mints every token. */
  readonly T3FLARE_GITHUB_APP_ID?: string;
  readonly T3FLARE_GITHUB_APP_PRIVATE_KEY?: string;
  /** Overrides IDLE_AFTER_MS (tests and the acceptance stage). */
  readonly T3FLARE_IDLE_AFTER_MS?: string;
  /** Optional override for t3's Effect `MinimumLogLevel` (default `"Warn"`). */
  readonly T3FLARE_LOG_LEVEL?: string;
  /** Overrides the Grace's days, in milliseconds (a Stage's tests, ADR-0043 §3): the Settings page says so. */
  readonly T3FLARE_SWEEP_GRACE_MS?: string;
  /**
   * Step 3+ (ADR-0025): "1" keeps the T3 Connect account token after the link (stages). Unset, as on prod, it is
   * discarded (owner decision D2).
   */
  readonly T3FLARE_CONNECT_KEEP_ACCOUNT_TOKEN?: string;
  /**
   * Step 3+ (review finding 6): "1" lets the stage's Access service token run the Connect mutations (stages). Unset,
   * as on prod, only the owner's own Access identity may.
   */
  readonly T3FLARE_CONNECT_SERVICE_TOKEN?: string;
  /** Test stages: the stage-only probes and faults answer (step 4a's process probe). */
  readonly T3FLARE_FAULTS?: string;
  /** In-app Updates' target (ADR-0037, plan D14): `owner/name` of the repository whose CI lands an Update (the Deployment repository); set only when the deploy sets `T3FLARE_UPDATE_REPO` (docs/deploy.md). */
  readonly T3FLARE_UPDATE_REPO?: string;
  /** The t3 host as deployed (alchemy.run.ts): the panel's Origin, the OAuth redirect's host, the CLIs' `/mcp`. */
  readonly T3FLARE_HOST?: string;
  /** Local workerd only (`wrangler.local.jsonc`, no Container Builder). */
  readonly T3FLARE_LOCAL_MODE?: string;
  /** The MCP Worker's gateway fetch entrypoint (ADR-0028): every outbound MCP gateway, OAuth, and icon request runs there. */
  readonly MCP_GATEWAY?: McpGatewayFetchBinding;
  /** G11 (ADR-0031): Browser Run, t3's server browser and HTML renders. */
  readonly BROWSER?: BrowserRunBinding;
  /**
   * SPI-1162: the stage's credentials key (alchemy.run.ts, made once per stage and kept in its state), under which the
   * Model endpoints' API keys are sealed. Without it no key is stored.
   */
  readonly T3FLARE_CREDENTIALS_KEY?: string;
}

/** Module state that outlives `ctx.abort()` in a warm isolate (ADR-0003); reported by the health route. */
export const isolate = {
  /** When the first object was constructed here (workerd's clock reads 0 at global scope). */
  startedAt: 0,
  /** DO instances constructed in this isolate: more than one means resets reused a warm isolate. */
  constructions: 0,
  /** t3 boots in this isolate. */
  boots: 0,
};

// Before t3's modules evaluate (they load on the first request): the build's module-state registrations
// call this.
ModuleState.install();

const HOST_KEY = "t3flare/host";

export class SafeModeError extends Error {
  readonly safeMode: BootState.SafeMode;
  constructor(safeMode: BootState.SafeMode) {
    super(`t3flare: safe mode (${safeMode.reason ?? "unknown"})`);
    this.safeMode = safeMode;
  }
}

export interface BootReport {
  readonly at: string;
  readonly trigger: string;
  readonly wallMs: number;
  readonly bootstrapSeeded: boolean;
  readonly isolateBoot: number;
}

/** When the Workspace sweep is next due, and its last report (step 2b, plan section 5.5). */
const NEXT_SWEEP_KEY = "t3flare:next-sweep";
const LAST_SWEEP_KEY = "t3flare:last-sweep";
/** When purging was last turned on (ADR-0043 §4): nothing is purged before one Grace after it. */
const PURGING_SINCE_KEY = "t3flare:purging-since";

/** Step 4a (review F6): this object's boot counter, the process channel's Environment epoch. */
const BOOT_COUNT_KEY = "t3flare:boot-count";
/** True while t3's runtime is active (or before first clean hibernate); false after clean idle hibernation. */
const RUNTIME_ACTIVE_KEY = "t3flare:runtime-active";

export class EnvironmentDO extends DurableObject<EnvironmentEnv> {
  #runtime: Promise<Runtime> | undefined;
  #disposing: Promise<void> = Promise.resolve();
  #hibernating = false;
  #host: string | undefined;
  #idleTimer: ReturnType<typeof setInterval> | undefined;
  /** Capped idle delay for a PR-watch-only alarm wake; cleared on any real activity or runtime reset. */
  #alarmWakeIdleAfterMs: number | undefined;
  /** `Idle.activity.events` snapshot when `#alarmWakeIdleAfterMs` was armed, to detect any subsequent real activity. */
  #alarmWakeActivitySeq: number | undefined;
  #lastBoot: BootReport | undefined;
  #constructedAt = Date.now();
  /** The stored `previewPorts` whose dropped ports were last logged, so each such list is named once (SPI-1390). */
  #previewPortsLogged: string | undefined;
  #github: GitHubTokens | undefined;
  /**
   * Step 3 (review C2): delegated tasks' questions a restart cut, raised again once t3 takes commands after this boot.
   * `/mcp` waits for it, so a linked environment following such a task never reads the cut run as its end.
   */
  #reraised: Promise<unknown> = Promise.resolve();
  /** True once storage/service bindings have been initialized for a non-hibernated wake. */
  #initialized = false;
  /** Step 4a: this instance's CLI processes in the Workspaces' Containers (lazy so idle WS wakes do zero SQLite/KV work). */
  #processes: ProcessChannel | undefined;
  /** Hibernatable WebSocket hub: bridges `/ws` and preview sockets and answers idle polls without waking t3. */
  readonly #sockets: HibernatingSocketHub;
  /** The Owner clients' table (settings/clients.ts), one per instance so its DDL runs once, not per request. */
  #ownerClients: OwnerClients | undefined;
  /** Serialized one-use T3 Code `secretRef` consumer over this DO's KV storage (issue #363). */
  #secretRefConsumer: SecretRefConsumer | undefined;
  /** SPI-1389: CLI agents' parked cards, in this object's SQLite (lazy so idle WS wakes do zero SQLite/KV work). */
  #parked: ParkedCards | undefined;
  /** SPI-1404: the runs that bring parked change cards in line with their closed changes, one at a time. */
  #parkedChangesCleared: Promise<void> = Promise.resolve();
  /** Serializes hourly `pollBump` dispatches (#388) so concurrent RPCs cannot interleave across `await`. */
  #pollBumper: ((tag: string, buildCommit: string) => Promise<PollBumpResult>) | undefined;

  constructor(ctx: DurableObjectState, env: EnvironmentEnv) {
    super(ctx, env);
    isolate.constructions++;
    if (isolate.startedAt === 0) isolate.startedAt = Date.now();
    // Sockets and requests of a reset object are gone even if the isolate is not.
    Idle.activity.sockets = 0;
    Idle.activity.rpcSockets = 0;
    Idle.activity.inFlight = 0;
    Idle.activity.adminInFlight = 0;
    Idle.activity.idleSince = Date.now();
    // The sign-in's poll and the publishes the holds stood for went with the reset (step 3+).
    Idle.holds.clear();
    currentTerminals()?.dispose();
    resetTerminals();
    resetLocks();
    this.#sockets = new HibernatingSocketHub(ctx, {
      onRpcOpened: () => Idle.rpcSocketOpened(),
      onRpcClosed: () => Idle.rpcSocketClosed(),
      onRpcDetached: () => Idle.rpcSocketDetached(),
      onRpcActivity: () => Idle.activityTouched(),
      onPreviewOpened: () => Idle.socketOpened(),
      onPreviewClosed: () => Idle.socketClosed(),
      onWake: () => {
        Idle.activityTouched();
        const boot = this.boot("ws-wake").catch((error: unknown) => {
          if (!(error instanceof SafeModeError)) {
            console.error(JSON.stringify({ t3flare: "ws-wake-boot-failed", error: String(error) }));
          }
        });
        this.ctx.waitUntil(boot);
      },
    });
    this.#sockets.installAutoResponse();
  }

  /** Ensures storage bindings and services are initialized (called lazily by non-hibernated entry points and admin routes). */
  ensureInitialized(): void {
    this.#ensureInitialized();
  }

  /**
   * Initializes storage bindings, SQLite tables, and service handles on the first non-hibernated wake.
   * Keeping this out of the constructor ensures hibernated `webSocketMessage` idle-poll wakes execute
   * zero SQLite DDL/reads and zero KV reads/writes before returning to hibernation.
   */
  #ensureInitialized(): void {
    if (this.#initialized) return;
    this.#initialized = true;
    const { ctx, env } = this;
    // Before any t3 code runs: the `node:fs` shim and FileSystem Layer read this.
    bindStateStorage({ sql: ctx.storage.sql, transactionSync: (closure) => ctx.storage.transactionSync(closure) });
    const wokeFromCleanHibernate = ctx.storage.kv.get<boolean>(RUNTIME_ACTIVE_KEY) === false;
    const prevBoot = ctx.storage.kv.get<number>(BOOT_COUNT_KEY) ?? 0;
    const boot = wokeFromCleanHibernate && prevBoot > 0 ? prevBoot : prevBoot + 1;
    if (boot !== prevBoot) ctx.storage.kv.put(BOOT_COUNT_KEY, boot);
    this.#processes = new ProcessChannel({
      environmentEpoch: boot,
      place: (cwd) => {
        // A scratch checkout (parity G7) is in its project's Container: the process starts there, in the checkout.
        const scratch = scratchProjectOf(cwd);
        const at = locate(scratch === undefined ? cwd : `/w/${scratch}`);
        if (at === undefined || at.record.state !== "ready") return undefined;
        // A fresh stub for every call: a stub to a Workspace DO that reset stays broken (its heartbeats would fail forever).
        const rpc = () => workspaceRpc(at.id);
        return {
          workspace: at.id,
          t3Path: `/w/${at.id}`,
          remote: {
            processStart: (input) => rpc().processStart(input),
            processInput: (key, seq, data) => rpc().processInput(key, seq, data),
            processTurn: (key, active) => rpc().processTurn(key, active),
            processSignal: (key) => rpc().processSignal(key),
            processHeartbeat: (keys) => rpc().processHeartbeat(keys),
            processRead: (input) => rpc().processRead(input),
            processModelFailure: (key) => rpc().processModelFailure(key),
          },
        };
      },
      newKey: () => `proc-${crypto.randomUUID()}`,
    });
    // SPI-1389: a CLI agent's parked cards, which outlive its process and this object's reset. An allowance is for its
    // answer turn's process, which ended with the old instance: none outlives a boot.
    const parked = parkedCards(ctx.storage.sql, (run) => ctx.storage.transactionSync(run));
    this.#parked = parked;
    if (!wokeFromCleanHibernate) {
      try {
        parked.dropAllAllowances();
      } catch (error) {
        console.warn(JSON.stringify({ t3flare: "park-allowances-undropped", error: String(error) }));
      }
    }
    bindEnvironmentServices({
      agents: env,
      // The Model endpoints as stored now (SPI-1162), secret-free: every agent's models (ADR-0034). Absent: none.
      modelEndpoints: () => this.#endpointStore().load(),
      cliSignIns: this.#cliSignInStore(),
      openCodeAuth: this.#openCodeBroker(),
      kv: ctx.storage.kv,
      ...(env.WORKSPACES === undefined
        ? {}
        : { authRunner: { remote: authRunnerRemoteOf(env.WORKSPACES), environmentEpoch: boot } }),
      github: () => this.github,
      workspaces: workspaceRegistry(ctx.storage.sql),
      sql: ctx.storage.sql,
      // Read at each use (ADR-0043 §2–3): a change to the Grace applies at the next Sweep, without a reset.
      sweep: () => sweepSettingsOf(this.#environmentNow(), env.T3FLARE_SWEEP_GRACE_MS),
      // Read at each CLI spawn (ADR-0047 §9): a change applies at each CLI agent's next start.
      agentsReadDotfiles: () => this.#environmentNow().agentsReadDotfiles,
      // Read at each CLI spawn (SPI-1323): a change applies at each pi or Claude Code start.
      piSessionRetentionDays: () => this.#environmentNow().piSessionRetentionDays,
      // Read at each turn's start (SPI-1315): a change applies at each thread's next turn; a running turn keeps its limit.
      turnLimitMs: () => this.#environmentNow().turnLimitMinutes * 60_000,
      // Read at each clone and checkpoint operation (SPI-1324) and carried as its `timeoutMs`: one already running keeps it.
      cloneMs: () => this.#environmentNow().cloneMinutes * 60_000,
      checkpointMs: () => this.#environmentNow().checkpointMinutes * 60_000,
      // SPI-1364: read at each preview browser's acquisition and URL translation, and at each routed command.
      previewPorts: () => this.#previewPortsNow(),
      // Read at each CLI spawn (SPI-1389): the process keeps it, and its MCP tool timeout is made from it.
      parkAfterMs: () => parkAfterMsOf(this.#environmentNow()),
      parked,
      answerParkedChange: async (changeId, approve) => {
        const { answerParkedChange } = await import("./settings/server.ts");
        return answerParkedChange(await this.#settingsDeps(), changeId, approve);
      },
      recheckParkedChange: (changeId) => this.#recheckParkedChange(changeId),
      // Read at each use (SPI-1366): the settings read at their own next use, not at a Container start.
      environment: () => this.#environmentNow(),
      // The deletion wake's Layer (`t3/deletionWake.ts`, ADR-0043 §5) asks for a Sweep here.
      wakeSweep: () => this.wakeSweep(),
      marks: { has: (key) => ctx.storage.kv.get(key) !== undefined, set: (key) => ctx.storage.kv.put(key, Date.now()) },
      seededTextModel: {
        get: () => ctx.storage.kv.get<string>(SEEDED_TEXT_MODEL_KEY),
        set: (slug) => ctx.storage.kv.put(SEEDED_TEXT_MODEL_KEY, slug),
      },
      processes: this.#processes,
      faults: env.T3FLARE_FAULTS === "1",
      skillsEnabled: () => extensionOf(resolveHarness(harnessStore(ctx.storage.kv).load()), "skills").enabled,
      environmentSkills: () => this.skills,
      // t3's own `/mcp` as a Container reaches it (public, behind t3's bearer, ADR-0010): what a CLI is given in place of
      // t3's in-isolate address (owner, 2026-11-12, back to stock: t3's bearer goes to the CLI as stock t3 hands it).
      t3McpUrl: () => `https://${this.#configuredHost()}/mcp`,
      publicOrigin: () => (this.env.T3FLARE_HOST === undefined ? null : `https://${this.env.T3FLARE_HOST}`),
      // Read at each record and prune (SPI-1323): a change applies at the next prune and to entries recorded from then on.
      usage: usageStore(ctx.storage.sql, {
        retentionDays: () => this.#environmentNow().usageRetentionDays,
      }),
      limits: limitStore(ctx.storage.sql),
      browserRun: env.BROWSER,
      // SAFETY: the Worker's entry (`worker.ts`) exports `ContainerPreviews`; `ctx.exports` is untyped here.
      containerPreviews: (workspace) =>
        (ctx.exports as unknown as EnvironmentExports).ContainerPreviews({ props: { workspace } }),
      previewStore: previewStore(ctx.storage.sql),
      updates: environmentUpdates({
        target: env.T3FLARE_UPDATE_REPO,
        store: ctx.storage.kv,
        github: () => this.github,
        timeoutMs: () => this.#outsideRequestMs(),
      }),
      ...(env.WORKSPACES !== undefined && env.T3FLARE_LOCAL_MODE !== "true"
        ? { inPlaceCliUpdates: this.#inPlaceCliUpdater() }
        : {}),
      cliOverrides: this.#cliOverridesStore(),
    });
    // Prune any stored CLI overrides now superseded by a newer deployed Workspace image floor (ADR-0054, #384).
    this.#cliOverridesStore().load();
    // G11 (review M5): the browsers an earlier instance of this object acquired went with its sockets; Browser Run would
    // keep them until their keep-alive. Closed now, from this object's own list (never Browser Run's account-wide one).
    if (!wokeFromCleanHibernate && env.BROWSER !== undefined)
      ctx.waitUntil(closeLeftoverSessions(env.BROWSER, previewStore(ctx.storage.sql)));
  }

  #processChannel(): ProcessChannel {
    this.#ensureInitialized();
    return this.#processes!;
  }

  #parkedCards(): ParkedCards {
    this.#ensureInitialized();
    return this.#parked!;
  }

  /** Hibernatable WebSocket handlers (ADR-0002): active sockets route to Effect, hibernating sockets handle idle polls. */
  override webSocketMessage(ws: CfWebSocket, message: string | ArrayBuffer): void {
    this.#sockets.onMessage(ws, message);
  }

  override webSocketClose(ws: CfWebSocket, code: number, reason: string, wasClean: boolean): void {
    this.#sockets.onClose(ws, code, reason, wasClean);
  }

  override webSocketError(ws: CfWebSocket, error: unknown): void {
    this.#sockets.onError(ws, error);
  }

  /** Number of WebSockets currently parked in hibernation (reported by `/_t3flare/health`). */
  get hibernatingSockets(): number {
    return this.#sockets.hibernatingCount();
  }

  get ctxStorage(): DurableObjectState["storage"] {
    return this.ctx.storage;
  }

  /** The agents Worker's Durable Objects (ADR-0014). */
  get agents(): AgentsBindings {
    return this.env;
  }

  /** The GitHub App's minter (ADR-0013, ADR-0018). */
  get github(): GitHubTokens {
    this.#github ??= new GitHubTokens(
      { appId: this.env.T3FLARE_GITHUB_APP_ID, privateKey: this.env.T3FLARE_GITHUB_APP_PRIVATE_KEY },
      // Read at each request and each failure (SPI-1366).
      {
        requestTimeoutMs: () => this.#outsideRequestMs(),
        retryMs: () => GITHUB_RETRY_SECONDS * 1000,
      },
    );
    return this.#github;
  }

  /**
   * A Session's committed state (ADR-0005), RPC from the agents Worker: boots t3 if it is not running (the Session is
   * the durable party, so its push wakes the Environment), waits until t3's startup recovery has run, then hands the
   * push to the adapter's open provider session for that thread (`sessionSink.ts`). Counted as a request for the idle
   * check (step 2a plan, section 3).
   */
  async sessionPush(push: SessionPush): Promise<SessionPushAnswer> {
    Idle.requestStarted();
    try {
      const runtime = await this.boot("session-push");
      await runtime.commandReady();
      return await deliverPush(push.sessionId, push);
    } finally {
      Idle.requestEnded();
    }
  }

  /**
   * A Session's call of t3's `/mcp` or an MCP gateway upstream (`/mcp/up/<server>` or headerless public HTTPS via
   * `MCP_GATEWAY`, step 3 / ADR-0022 / ADR-0028), RPC from the agents Worker. Boots t3 as a push does, waits for its
   * startup recovery, and counts as a request for the idle check while it is held.
   */
  async mcp(input: McpRpcRequest): Promise<McpRpcAnswer> {
    Idle.requestStarted();
    try {
      const readBoundedBody = async (response: Response, maxBytes: number): Promise<string | undefined> => {
        if (response.body === null) return "";
        const reader = response.body.getReader();
        const chunks: Array<Uint8Array> = [];
        let size = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > maxBytes) {
              await reader.cancel();
              return undefined;
            }
            chunks.push(value);
          }
        } finally {
          reader.releaseLock();
        }
        const merged = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          merged.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return new TextDecoder().decode(merged);
      };

      const boundedRpcAnswer = async (response: Response): Promise<McpRpcAnswer> => {
        const body = await readBoundedBody(response, MCP_RESULT_KIB * 1024);
        if (body === undefined) {
          return {
            status: 502,
            contentType: "application/json",
            body: JSON.stringify({
              error: "mcp_result_too_large",
              message: `The MCP server's response exceeded t3flare's fixed ${MCP_RESULT_KIB} KiB limit (MCP_RESULT_KIB).`,
            }),
          };
        }
        const sessionId = response.headers.get("mcp-session-id") ?? undefined;
        return {
          status: response.status,
          contentType: response.headers.get("content-type") ?? "",
          ...(sessionId === undefined ? {} : { sessionId }),
          body,
        };
      };

      if (input.target?.kind === "public") {
        if (isInternalSettingsHost(input.target.url)) {
          return { status: 404, contentType: "application/json", body: "" };
        }
        // Headerless public HTTPS MCP server: executed exclusively through the bindings-free `MCP_GATEWAY` Worker.
        const gatewayFetch = makeGatewayFetch(this.env.MCP_GATEWAY);
        try {
          const response = await gatewayFetch(input.target.url, {
            method: "POST",
            headers: {
              accept: "application/json, text/event-stream",
              "content-type": "application/json",
              ...(input.sessionId === undefined ? {} : { "mcp-session-id": input.sessionId }),
              ...(input.protocolVersion === undefined ? {} : { "mcp-protocol-version": input.protocolVersion }),
            },
            body: input.body,
            redirect: "manual",
          });
          if (response.status >= 300 && response.status < 400) {
            return {
              status: 502,
              contentType: "application/json",
              body: JSON.stringify({
                error: "mcp_upstream_redirect",
                message: "The MCP server answered with a redirect.",
              }),
            };
          }
          return await boundedRpcAnswer(response);
        } catch {
          return {
            status: 502,
            contentType: "application/json",
            body: JSON.stringify({ error: "mcp_upstream_unreachable", message: "The MCP server couldn't be reached." }),
          };
        }
      }

      if (input.target?.kind === "gateway") {
        if (
          input.target.server.length === 0 ||
          input.target.server.includes("/") ||
          input.target.server.includes("..")
        ) {
          return { status: 404, contentType: "application/json", body: "" };
        }
        const runtime = await this.boot("mcp");
        await runtime.commandReady();
        const host = await this.#publicHost();
        const response = await runtime.fetch(
          new Request(`https://${host}/mcp/up/${input.target.server}`, {
            method: "POST",
            headers: {
              accept: "application/json, text/event-stream",
              "content-type": "application/json",
              authorization: input.authorization,
              ...(input.sessionId === undefined ? {} : { "mcp-session-id": input.sessionId }),
              ...(input.protocolVersion === undefined ? {} : { "mcp-protocol-version": input.protocolVersion }),
            },
            body: input.body,
          }),
        );
        return await boundedRpcAnswer(response);
      }

      // SPI-1079: an MCP server's question is the owner's; an agent's `t3_pending_request` on its card never reaches t3.
      const [{ refuseOwnerOnly }, { ownerOnlyLookupsOf }] = await Promise.all([
        import("./mcp/ownerOnly.ts"),
        import("./mcp/ownerOnlyLookups.ts"),
      ]);
      const refused = refuseOwnerOnly(input.body, ownerOnlyLookupsOf(this.ctx.storage.sql));
      if (refused !== undefined)
        return {
          status: 200,
          contentType: "application/json",
          ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
          body: refused,
        };
      const runtime = await this.boot("mcp");
      await runtime.commandReady();
      const host = await this.#publicHost();
      const response = await runtime.fetch(
        new Request(`https://${host}/mcp`, {
          method: "POST",
          headers: {
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
            authorization: input.authorization,
            ...(input.sessionId === undefined ? {} : { "mcp-session-id": input.sessionId }),
            ...(input.protocolVersion === undefined ? {} : { "mcp-protocol-version": input.protocolVersion }),
          },
          body: input.body,
        }),
      );
      const sessionId = response.headers.get("mcp-session-id") ?? undefined;
      return {
        status: response.status,
        contentType: response.headers.get("content-type") ?? "",
        ...(sessionId === undefined ? {} : { sessionId }),
        body: await response.text(),
      };
    } finally {
      Idle.requestEnded();
    }
  }

  /**
   * RPC from the agents Worker, M0's check of the binding back. Counted as a request for the idle check, as every call
   * from the agents Worker is (step 2a plan, section 3).
   */
  async agentsPing(message: string): Promise<{ readonly environment: string; readonly message: string }> {
    Idle.requestStarted();
    try {
      return { environment: this.ctx.id.toString(), message };
    } finally {
      Idle.requestEnded();
    }
  }

  /**
   * RPC from a Workspace DO: a token for its one repo (ADR-0013), with the repo and its expiry, for the git credential
   * helper in its Container (`contents: write`; `workflows` only when the Workspace is opted in). Null for a Workspace
   * the registry does not list or without a GitHub remote. Counted as a request for the idle check.
   */
  async workspaceToken(id: string): Promise<{
    readonly token: string | null;
    readonly expiresAt?: number;
    readonly repo?: { readonly owner: string; readonly name: string };
  }> {
    this.#ensureInitialized();
    Idle.requestStarted();
    try {
      const { workspaceGitHubToken } = await import("./agents/processRouter.ts");
      const minted = await workspaceGitHubToken(id);
      return minted === null ? { token: null } : minted;
    } finally {
      Idle.requestEnded();
    }
  }

  /**
   * This boot's epoch, the process channel's (SPI-1382): a Workspace's alarm asks it while a git run t3 can cancel is
   * open, and ends the runs sent under an older one. Never boots t3, and is not activity (ADR-0003).
   */
  async environmentEpoch(): Promise<number> {
    return this.#processChannel().environmentEpoch;
  }

  /**
   * A Workspace DO's terminal output (step 2b, ADR-0021), RPC from the agents Worker. Never boots t3 and is not counted
   * as activity (ADR-0003's refinement): a chatty shell with no client cannot keep the Environment awake. Answers the
   * terminals this instance does not know (t3 not running, restarted, or the terminal closed): the Workspace DO kills
   * them.
   */
  async terminalOutput(push: TerminalPush): Promise<TerminalPushAnswer> {
    const terminals = currentTerminals();
    if (terminals === undefined)
      return {
        unknown: [...new Set(push.frames.filter((frame) => frame.exit === undefined).map((frame) => frame.key))],
      };
    return terminals.deliver(push);
  }

  /**
   * The Settings page (ADR-0026) at `/_t3flare/settings` on the t3 host, RPC from the Worker after it verified Access.
   * Never boots t3. Not reachable through `fetch`.
   */
  async harness(request: Request, caller: AccessCaller): Promise<Response> {
    this.#ensureInitialized();
    const [
      { handleHarness },
      { changesApiOf },
      clients,
      { settingsMcpUrl },
      { redirectUrisDeployer, redirectUrisStore },
    ] = await Promise.all([
      import("./harness/panel.ts"),
      import("./settings/server.ts"),
      this.#clientsTable(),
      import("./settings/endpointLayout.ts"),
      import("./settings/redirectUris.ts"),
    ]);
    return handleHarness(request, {
      caller,
      host: this.#configuredHost(),
      store: harnessStore(this.ctx.storage.kv),
      variableSealer: this.#variableSealer(),
      sweepSettingsChanged: () => this.#sweepSettingsChanged(),
      baseInputsChanged: (reason) => this.#pokeBuilder(reason),
      ...(this.env.WORKSPACES === undefined
        ? {}
        : {
            rebuildBase: () => this.#rebuildBase("the Owner's Rebuild"),
            testBase: (imageSetup: string) => this.#testBase(imageSetup, "the Owner's Test"),
            readTestBase: () => this.#builder("test").builderRecord(),
          }),
      // The Workspaces section (ADR-0044): the view, the Owner's acts, each Workspace's usage, and the Sweep.
      workspaces: await this.workspacesApi(),
      // The Container budget's leases (ADR-0032): the Environment section shows the running count and holders.
      budget: () => this.#budgetState(),
      skills: this.#skillsApi(),
      endpoints: {
        store: this.#endpointStore(),
        discover: async (target, apiKey, signIn) =>
          (await import("./endpoints/discover.ts")).discoverModels(
            target,
            apiKey,
            (input, init) => fetch(input, init),
            signIn,
            // The whole listing, every page, at the Outside request time limit (SPI-1366), read at each discovery.
            this.#outsideRequestMs(),
          ),
        changed: () => void import("./endpoints/changes.ts").then(({ endpointsChanged }) => endpointsChanged()),
        signIns: this.#credentialBroker(),
        signedOut: (endpointId) => this.#stopSessionsOn(endpointId),
        // A removed endpoint's limit readings go with it: one added again under its id starts with none (SPI-1174).
        removed: this.#limits().removed,
      },
      // The Open changes (plan D10): the Change page answers them through the Settings server's own apply.
      changes: changesApiOf(await this.#settingsDeps()),
      // The Owner clients' modes (ADR-0035's 2026-11-15 refinement): set here alone, read by the endpoint.
      clients,
      cliOverrides: this.#cliOverridesStore(),
      stagedCliUpdate: () => this.#readStagedCliUpdate(),
      ...(this.env.T3FLARE_ACCESS_SETTINGS_AUD === undefined
        ? {}
        : (() => {
            const store = redirectUrisStore(this.ctx.storage.kv);
            return {
              ownerEndpoint: settingsMcpUrl(this.#configuredHost()),
              redirectUris: {
                store,
                deployer: redirectUrisDeployer({
                  kv: this.ctx.storage.kv,
                  actions: updateActionsClient({
                    target: this.env.T3FLARE_UPDATE_REPO,
                    github: () => this.github,
                    timeoutMs: () => this.#outsideRequestMs(),
                  }),
                  appliedRevision: () => store.load().appliedRevision,
                  now: () => Date.now(),
                  newId: () => crypto.randomUUID(),
                }),
              },
            };
          })()),
    });
  }

  /** The Model endpoints (SPI-1162): their entity, and their keys sealed under the stage's credentials key. */
  #endpointStore(): EndpointStore {
    this.#endpointStoreInstance ??= endpointStore(
      this.ctx.storage.kv,
      sealedStore(this.ctx.storage.kv, this.env.T3FLARE_CREDENTIALS_KEY),
      this.#credentialBroker(),
    );
    return this.#endpointStoreInstance;
  }

  #endpointStoreInstance: EndpointStore | undefined;
  #broker: CredentialBroker | undefined;
  #cliSignIns: CliSignInStore | undefined;
  #openCodeAuth: OpenCodeBroker | undefined;
  #cliOverrides: CliOverridesStore | undefined;
  #inPlaceCliUpdates: InPlaceCliUpdater | undefined;

  /** Sparse per-CLI version overrides in DO KV (ADR-0054, #384). */
  #cliOverridesStore(): CliOverridesStore {
    this.#cliOverrides ??= cliOverridesStore(this.ctx.storage.kv, {
      onChanged: () => {
        cliOverridesChanged();
      },
    });
    return this.#cliOverrides;
  }

  /** Read-only (`metadata: "read"`) GitHub App token for Codex release digest lookups; undefined if unconfigured. */
  async #readOnlyGitHubToken(): Promise<string | undefined> {
    if (!this.github.configured) return undefined;
    const candidates: Array<{ readonly owner: string; readonly name: string }> = [];
    const targetRepo = updateRepoOf(this.env.T3FLARE_UPDATE_REPO);
    if (targetRepo !== undefined) candidates.push(targetRepo);
    for (const ws of workspaceRegistry(this.ctx.storage.sql).list()) {
      if (ws.host === "github.com" && ws.owner !== null && ws.name !== null) {
        candidates.push({ owner: ws.owner, name: ws.name });
      }
    }
    const seen = new Set<string>();
    for (const repo of candidates) {
      const key = `${repo.owner}/${repo.name}`.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        const minted = await this.github.mint({
          owner: repo.owner.toLowerCase(),
          repositories: [repo.name],
          permissions: REPOSITORY_LOOKUP_GITHUB_PERMISSIONS,
        });
        return minted.token;
      } catch {
        // Try the next installed repo, else proceed unauthenticated.
      }
    }
    return undefined;
  }

  /** In-place Base snapshot Builder CLI updater for all five CLI agents (ADR-0054 #385, #386). */
  #inPlaceCliUpdater(): InPlaceCliUpdater {
    this.#inPlaceCliUpdates ??= inPlaceCliUpdater({
      kv: this.ctx.storage.kv,
      cliOverrides: this.#cliOverridesStore(),
      builder: () => this.#builder("base"),
      noteBaseBuild: (record) => void harnessStore(this.ctx.storage.kv).noteBaseBuild(record),
      audit: (entry) => harnessStore(this.ctx.storage.kv).audit(entry),
      holdIdle: () => {
        Idle.activity.adminInFlight++;
        let released = false;
        return () => {
          if (released) return;
          released = true;
          Idle.activity.adminInFlight = Math.max(0, Idle.activity.adminInFlight - 1);
        };
      },
      resolveRelease: (cli) =>
        resolveCliRelease(cli, {
          fetch: (url, init) => fetch(url, init),
          githubToken: () => this.#readOnlyGitHubToken(),
          timeoutMs: () => this.#outsideRequestMs(),
        }),
    });
    return this.#inPlaceCliUpdates;
  }

  /**
   * Reads the active or most recent staged CLI update, refreshing the Builder's record while an update is in flight so
   * Settings and `get_status` stay live even if an async Builder report was dropped.
   */
  async #readStagedCliUpdate(): Promise<CliUpdateView | null> {
    const store = harnessStore(this.ctx.storage.kv);
    const active = this.#inPlaceCliUpdates?.isActive() === true;
    const initial = readCliUpdateView(this.ctx.storage.kv, store.lastBaseBuild(), { active });
    const needsRefresh = initial?.state === "building" || (initial?.state === "ready" && active);
    if (this.env.WORKSPACES !== undefined && needsRefresh) {
      try {
        store.noteBaseBuild(await this.#builder("base").builderRecord());
      } catch {
        // Keep last stored state when the Builder cannot be reached transiently.
      }
      return readCliUpdateView(this.ctx.storage.kv, store.lastBaseBuild(), { active });
    }
    return initial;
  }

  /** Sealed CLI sign-in store (ADR-0051 §2, SPI-1461): opaque vendor auth files sealed under T3FLARE_CREDENTIALS_KEY. */
  #cliSignInStore(): CliSignInStore {
    this.#cliSignIns ??= cliSignInStore({
      kv: this.ctx.storage.kv,
      sealed: sealedStore(this.ctx.storage.kv, this.env.T3FLARE_CREDENTIALS_KEY),
    });
    return this.#cliSignIns;
  }

  /** Single-flight OpenCode Console OAuth broker (ADR-0051): owns rotating Console refresh tokens in DO storage. */
  #openCodeBroker(): OpenCodeBroker {
    this.#openCodeAuth ??= createOpenCodeBroker({
      kv: this.ctx.storage.kv,
      sealed: sealedStore(this.ctx.storage.kv, this.env.T3FLARE_CREDENTIALS_KEY),
      vendor: this.#vendorAccess(),
    });
    return this.#openCodeAuth;
  }

  /**
   * The Credential broker (SPI-1164; ADR-0018): the sign-ins' tokens, sealed under the stage's credentials key, refreshed
   * here only. One per object, so its per-endpoint lock is one.
   */
  #credentialBroker(): CredentialBroker {
    this.#broker ??= credentialBroker({
      kv: this.ctx.storage.kv,
      sealed: sealedStore(this.ctx.storage.kv, this.env.T3FLARE_CREDENTIALS_KEY),
      vendors: {
        chatgpt: chatgptSignIn(this.#vendorAccess()),
        copilot: copilotSignIn(this.#vendorAccess()),
      },
    });
    return this.#broker;
  }

  /** The Outside request time limit as stored now, in ms: the Connect admin calls' deadline (SPI-1366). */
  outsideRequestMs(): number {
    return this.#outsideRequestMs();
  }

  /** The Outside request time limit, in ms (SPI-1365, SPI-1387): each request to GitHub or a vendor. */
  #outsideRequestMs(): number {
    return OUTSIDE_REQUEST_MS;
  }

  /** A sign-in vendor's fetch, clock and request bound; `timeoutMs` is read at each request, so a change applies at the next. */
  #vendorAccess(): {
    readonly fetch: typeof fetch;
    readonly now: () => number;
    readonly timeoutMs: number;
    readonly retryMs: number;
  } {
    const outsideRequestMs = () => this.#outsideRequestMs();
    const retryMs = () => GITHUB_RETRY_SECONDS * 1000;
    return {
      fetch: (input, init) => fetch(input, init),
      now: () => Date.now(),
      get timeoutMs() {
        return outsideRequestMs();
      },
      // Read at each rate-limited renewal (SPI-1366): the GitHub retry when GitHub names no time.
      get retryMs() {
        return retryMs();
      },
    };
  }

  /** A sign-in endpoint was signed out (SPI-1164): every open Session drops its token, and its turns on it stop. */
  async #stopSessionsOn(endpointId: string): Promise<void> {
    const [{ stopSessionsOn }, { registeredSessions }, { byName }, { environmentServices }] = await Promise.all([
      import("./endpoints/sessions.ts"),
      import("./agents/sessionSink.ts"),
      import("./agents/rpc.ts"),
      import("./agents/bindings.ts"),
    ]);
    await stopSessionsOn(endpointId, {
      open: registeredSessions,
      session: (name) => byName(environmentServices().agents.SESSIONS, name, "SESSIONS"),
    });
  }

  /** The Model endpoints for a Session's turn (SPI-1162), secret-free. Never boots t3. */
  async modelEndpoints(): Promise<ModelEndpoints> {
    return this.#endpointStore().load();
  }

  /**
   * A Model endpoint's API key for a Session's request (SPI-1162; ADR-0018: the Session asks at use time and keeps it in
   * memory only). Given only for the target the Session will send it to, when that is the endpoint's target now:
   * `changed` for an endpoint moved or gone, `unreadable` for a stored key this Environment's credentials key no longer
   * opens. Never boots t3.
   */
  async endpointCredential(input: EndpointCredentialRequest): Promise<EndpointCredential> {
    return this.#endpointStore().credential({ endpointId: String(input.endpointId), target: input.target });
  }

  /** Reads stock t3's persisted `settings.json` from the State directory without booting t3 (undefined when absent). */
  #readSettingsJson(): string | undefined {
    try {
      return new TextDecoder().decode(readStateFile(ANTIGRAVITY_SETTINGS_PATH));
    } catch {
      return undefined;
    }
  }

  /**
   * The model relay's target for an endpoint (SPI-1167) or Antigravity API-key provider instance (SPI-1462), for a
   * Workspace DO that has checked a CLI process's model handle: the target's base URL and headers with its credential.
   * Never logs the key. Never boots t3.
   */
  async modelRelayTarget(input: { readonly endpointId: string }): Promise<ModelRelayTarget> {
    this.#ensureInitialized();
    const endpointId = String(input.endpointId);
    if (isAntigravityRelayTargetId(endpointId)) {
      return resolveAntigravityRelayTarget(endpointId, {
        readSettings: () => this.#readSettingsJson(),
        readSecret: (name) => readSecretText(this.ctx.storage, name),
      });
    }
    return relayTargetOf(await this.#endpointStore().resolve(endpointId), endpointId);
  }

  /**
   * Single-flight OpenCode Console access token for a Workspace Container's refresh bridge (ADR-0051).
   * Returns ONLY a fresh access token, expiry, and optional orgId (never the rotating `refresh_token`). Never boots t3.
   */
  async opencodeDirectAccess(input: {
    readonly instanceId: string;
    readonly force?: boolean;
  }): Promise<OpenCodeDirectAccessResult> {
    const instanceId = String(input.instanceId ?? "").trim();
    if (instanceId === "") {
      return { ok: false, reason: "signed_out", message: "missing OpenCode provider instance id" };
    }
    return this.#openCodeBroker().directAccess(instanceId, { force: input.force === true });
  }

  /**
   * Hashed pattern for OpenCode Console's sealed rotating `refresh_token` for the admin leak check
   * (`POST /_t3flare/check/leak`, ADR-0016): read without renewing; never leaves this DO by value.
   */
  async openCodeLeakPatterns(): Promise<SignInLeakPatterns> {
    const { signInLeakPatterns } = await import("./endpoints/leak.ts");
    return signInLeakPatterns(await this.#openCodeBroker().secrets("opencode"));
  }

  /** Every configured Antigravity provider instance's `ag-<hash>` relay target id, for the admin leak check (SPI-1462). */
  async antigravityRelayTargetIds(): Promise<ReadonlyArray<string>> {
    this.#ensureInitialized();
    return antigravityRelayTargetIds(() => this.#readSettingsJson());
  }

  /**
   * A sign-in's tokens as the Credential broker holds them, hashed for the admin leak check (SPI-1171): no token leaves
   * this object by value, and one too short to hash is only named. Renews nothing.
   */
  async signInLeakPatterns(endpointId: string): Promise<SignInLeakPatterns> {
    const { signInLeakPatterns } = await import("./endpoints/leak.ts");
    return signInLeakPatterns(await this.#credentialBroker().secrets(endpointId));
  }

  /**
   * Marks a sign-in's access token expired, so its next use renews it (SPI-1171). Only where the faults are on (every
   * stage but prod): elsewhere it touches nothing and answers false, whoever calls it.
   */
  async expireSignIn(endpointId: string): Promise<boolean> {
    return expireOnStage(this.env.T3FLARE_FAULTS, () => this.#credentialBroker().expire(endpointId));
  }

  /**
   * Usage records, RPC from the agents Worker (SPI-1173): a Session's, text generation's or the model relay's, each a
   * model answer's counts on a Model endpoint, kept for t3's Usage page (`usage/records.ts` `acceptUsage`). Entries that
   * are not valid are dropped. Every endpoint is counted, Commissary's included (SPI-1176). Never boots t3.
   */
  async recordUsage(input: unknown): Promise<{ readonly kept: number }> {
    this.#ensureInitialized();
    const { environmentServices } = await import("./agents/bindings.ts");
    return acceptUsage(input, {
      store: environmentServices().usage,
      endpoints: this.#endpointStore().load(),
      now: () => Date.now(),
    });
  }

  /**
   * Limit readings, RPC from the agents Worker (SPI-1174): a Session's, text generation's or the model relay's, each the
   * windows an answer on a Model endpoint reported in its headers, kept for t3's limit meters (`usage/limits.ts`): each
   * window's reading of the latest answer, on an endpoint that exists now. Invalid ones are dropped. Never boots t3; a
   * running t3 pushes kept readings to its clients within a few seconds (a burst once).
   */
  async recordLimits(input: unknown): Promise<{ readonly kept: number }> {
    this.#ensureInitialized();
    return this.#limits().record(input);
  }

  /** The limit readings' wiring (SPI-1174): the store, against the endpoints stored now. */
  #limits() {
    return limitWiring({
      store: () => environmentServices().limits,
      endpoints: () => this.#endpointStore().load(),
      now: () => Date.now(),
    });
  }

  /**
   * The Owner-client endpoint (ADR-0035, plan D11), RPC from the Worker after it verified the endpoint's own Access
   * application (D13). Never boots t3. Open work while it runs, and while a held stream is open (plan D17).
   */
  async settingsMcp(request: Request, caller: AccessCaller): Promise<Response> {
    return this.#handleSettingsMcp(request, caller);
  }

  /**
   * Hourly tag-poller RPC from the Worker's `scheduled()` handler (ADR-0037 §8, #388). Called only when a newer t3 tag
   * exists on the Deployment's track; serializes dispatches, deduplicates per `(tag, buildCommit)` in DO KV, and
   * dispatches `bump.yml` with `poll: "true"`. Protected from `checkIdle()` via `adminInFlight`; never boots t3.
   */
  async pollBump(tag: string, buildCommit: string): Promise<PollBumpResult> {
    this.#pollBumper ??= pollBumpDispatcher({
      store: this.ctx.storage.kv,
      actions: () =>
        updateActionsClient({
          target: this.env.T3FLARE_UPDATE_REPO,
          github: () => this.github,
          timeoutMs: () => this.#outsideRequestMs(),
        }),
      now: () => Date.now(),
    });
    Idle.activity.adminInFlight++;
    try {
      return await this.#pollBumper(tag, buildCommit);
    } finally {
      Idle.activity.adminInFlight = Math.max(0, Idle.activity.adminInFlight - 1);
    }
  }

  /**
   * Handles Streamable HTTP MCP requests to the Settings server, either from the external Owner-client door
   * (`/_t3flare/mcp`, behind Access) or from an in-process agent via stock t3's MCP gateway (`/mcp/up/settings`).
   */
  async #handleSettingsMcp(request: Request, caller: SettingsMcpCaller): Promise<Response> {
    this.#ensureInitialized();
    Idle.requestStarted();
    try {
      const [{ handleSettingsMcp }, { settingsStateKey }, clients] = await Promise.all([
        import("./settings/endpoint.ts"),
        import("./settings/tokens.ts"),
        this.#clientsTable(),
      ]);
      return await handleSettingsMcp(request, caller, {
        server: await this.#settingsDeps(),
        // The client's kept mode, read and recorded as seen; never set through this door.
        clients: { seen: (key, clientName) => clients.seen(key, clientName) },
        stateKey: () => settingsStateKey(this.ctx.storage.kv),
        now: () => Date.now(),
        work: () => {
          Idle.requestStarted();
          let open = true;
          return () => {
            if (open) Idle.requestEnded();
            open = false;
          };
        },
        background: (work) => this.ctx.waitUntil(work),
      });
    } finally {
      Idle.requestEnded();
    }
  }

  /** The Container budget DO's state: its leases, each with the Workspace that holds it when known. */
  async #budgetState() {
    const { environmentServices } = await import("./agents/bindings.ts");
    const { byName } = await import("./agents/rpc.ts");
    const services = environmentServices();
    const state = await byName(services.agents.CONTAINER_BUDGET, "budget", "CONTAINER_BUDGET").state();
    const names = new Map(
      services.workspaces.list().map((ws) => [String(services.agents.WORKSPACES?.idFromName(ws.id)), ws.id]),
    );
    return {
      max: state.max,
      leases: state.leases.map((lease) => ({ holder: lease.holder, workspace: names.get(lease.holder) ?? null })),
    };
  }

  /** The Owner clients' table: the one instance of this object (its DDL runs on its first call). */
  async #clientsTable(): Promise<OwnerClients> {
    if (this.#ownerClients === undefined) {
      const { ownerClients } = await import("./settings/clients.ts");
      const store = harnessStore(this.ctx.storage.kv);
      this.#ownerClients ??= ownerClients(
        this.ctx.storage.sql,
        Date.now,
        // SPI-1366, SPI-1387: a fixed count.
        () => CLIENTS_PER_KEY,
        () => settingsServerElicitationModeOf(store.load()),
      );
    }
    return this.#ownerClients;
  }

  /**
   * The Settings server's deps (ADR-0035, plan D2, D8): its writes go through the same ops as the panel's, and its Open
   * changes live in this object's SQLite.
   */
  async #settingsDeps(): Promise<SettingsServerDeps> {
    // threadCaller.ts, not provider/adapter.ts: the panel's GET on a cold object must not load the provider modules.
    const [
      { settingsChanges },
      { harnessStatus, refreshedTestRecord, runningContainers },
      { durableModes },
      { cliThreadState },
    ] = await Promise.all([
      import("./settings/changes.ts"),
      import("./harness/panel.ts"),
      import("./provider/threadCaller.ts"),
      import("./provider/cli/cliAsk.ts"),
    ]);
    const store = harnessStore(this.ctx.storage.kv);
    const skills = this.#skillsApi();
    return {
      ops: {
        store,
        variableSealer: this.#variableSealer(),
        skills,
        sweepSettingsChanged: () => this.#sweepSettingsChanged(),
        baseInputsChanged: (reason) => this.#pokeBuilder(reason),
        now: () => Date.now(),
      },
      // A Durable thread's modes are the adapter's record; a CLI thread's are its live session's (plan D3).
      modes: (caller) =>
        caller.thread === undefined ? undefined : (durableModes(caller.thread) ?? cliThreadState(caller.thread)),
      changes: settingsChanges(this.ctx.storage.sql, {
        log: (event) => console.log(JSON.stringify(event)),
        // SPI-1322: the Settings server's limits as stored now, which a closed row's keeping covers.
        limits: () => settingsServerLimitsOf(store.load()),
      }),
      origin: () =>
        this.env.T3FLARE_HOST === undefined && this.#host === undefined
          ? undefined
          : `https://${this.#configuredHost()}`,
      status: () =>
        harnessStatus({
          store,
          skills,
          cliOverrides: this.#cliOverridesStore(),
          stagedCliUpdate: readCliUpdateView(this.ctx.storage.kv, store.lastBaseBuild(), {
            active: this.#inPlaceCliUpdates?.isActive() === true,
          }),
        }),
      // The Base snapshot (SPI-1332): `get_status` reads its record, `rebuild_base` asks the Builder.
      baseBuild: () => store.lastBaseBuild(),
      // Read-only CLI floor vs. active CLI override visibility (ADR-0054, #384).
      cliOverrides: () => this.#cliOverridesStore().view(),
      stagedCliUpdate: () => this.#readStagedCliUpdate(),
      // A Test base build (SPI-1334): `test_base_build` asks the test Builder, `get_status` reads its last result.
      // Read again from the test Builder while it says building: its reports are not awaited (`refreshedTestRecord`).
      testBaseBuild: () =>
        refreshedTestRecord(
          store,
          this.env.WORKSPACES === undefined ? undefined : () => this.#builder("test").builderRecord(),
        ),
      ...(this.env.WORKSPACES === undefined
        ? {}
        : {
            rebuildBase: (reason: string) => this.#rebuildBase(reason),
            testBase: (imageSetup: string, reason: string) => this.#testBase(imageSetup, reason),
          }),
      running: () => runningContainers({ budget: () => this.#budgetState() }),
      log: (event) => console.log(JSON.stringify(event)),
      changeClosed: (id, state) => this.#parkedChangeClosed(id, state),
      // `list_workspaces` and `purge_workspace` (ADR-0044 §5): the Settings page's reads and acts.
      workspaces: (await this.workspacesApi()).deps,
      // Issue #363: coordinated one-use `secretRef` consumption (live `SecretRequests.consume` when booted, shared
      // per-storage lock when cold) and thread-to-project binding.
      consumeSecretRef: (this.#secretRefConsumer ??= makeCoordinatedSecretRefConsumer({
        storage: this.ctx.storage,
        now: () => Date.now(),
        liveConsume: async (): Promise<RuntimeSecretRefConsume | undefined> => {
          const runtimePromise = this.#runtime;
          if (runtimePromise === undefined) return undefined;
          let runtime: Runtime;
          try {
            runtime = await runtimePromise;
          } catch {
            return undefined;
          }
          const [{ SecretRequests }, { ProjectId, SecretRef }, Effect] = await Promise.all([
            import("t3/src/secrets/SecretRequests.ts"),
            import("@t3tools/contracts/baseSchemas"),
            import("effect/Effect"),
          ]);
          return (input) =>
            runtime.run(
              Effect.flatMap(SecretRequests, (service) =>
                service.consume({
                  ref: SecretRef.make(input.ref),
                  projectId: ProjectId.make(input.projectId),
                }),
              ).pipe(
                Effect.match({
                  onSuccess: (value): SecretRefConsumeResult => ({ ok: true, value }),
                  onFailure: (error): SecretRefConsumeResult => ({
                    ok: false,
                    reason:
                      error.reason === "invalid_ref" ||
                      error.reason === "ref_unavailable" ||
                      error.reason === "ref_expired" ||
                      error.reason === "consume_failed" ||
                      error.reason === "read_failed"
                        ? error.reason
                        : "consume_failed",
                    error: error.message,
                  }),
                }),
              ),
            );
        },
      })),
      threadProjectId: threadProjectIdFrom(this.ctx.storage.sql),
    };
  }

  /**
   * SPI-1404: an Open change closed. When a CLI turn parked on it, its park question is brought in line once t3 takes
   * commands: at once when t3 runs; when it does not, an answer boots it for the delivery, as answering on the question
   * would, and an expiry or a withdrawal waits for the next boot. Never delays the close; a failure is logged.
   */
  #parkedChangeClosed(id: string, state: ChangeState): void {
    let parked: boolean;
    try {
      // An answer's decision is noted on the parked cards now, so a delivery retried after the change's row is pruned
      // still answers with it.
      parked = noteChangeClosed(this.#parkedCards(), id, state);
    } catch (error) {
      console.warn(JSON.stringify({ t3flare: "cli-park-clear-failed", change: id, error: String(error) }));
      return;
    }
    if (!parked) return;
    const running = this.#runtime;
    if (running === undefined && (state === "expired" || state === "withdrawn")) return;
    this.ctx.waitUntil(
      (running ?? this.boot("park-answer")).then(
        (runtime) => this.#clearParkedChanges(runtime),
        (error: unknown) =>
          console.warn(JSON.stringify({ t3flare: "cli-park-clear-failed", change: id, error: String(error) })),
      ),
    );
  }

  /**
   * SPI-1435: a parked change's question was raised again, its new record kept after the change was read open. A close
   * in between found no record to note, so the change is read again: closed, it is brought in line as its close is
   * (`#parkedChangeClosed`); gone, the cleanup runs, which dismisses its question.
   */
  async #recheckParkedChange(id: string): Promise<void> {
    const recheck = parkedChangeRecheck((await this.#settingsDeps()).changes.get(id));
    if (recheck.kind === "closed") return this.#parkedChangeClosed(id, recheck.state);
    const running = this.#runtime;
    if (recheck.kind === "gone" && running !== undefined)
      this.ctx.waitUntil(
        running.then(
          (runtime) => this.#clearParkedChanges(runtime),
          (error: unknown) =>
            console.warn(JSON.stringify({ t3flare: "cli-park-clear-failed", change: id, error: String(error) })),
        ),
      );
  }

  /** SPI-1404: once t3 takes commands, brings every parked change card in line with its change (`parkedChanges.ts`). */
  #clearParkedChanges(runtime: Runtime): Promise<void> {
    this.#parkedChangesCleared = this.#parkedChangesCleared.then(async () => {
      try {
        await runtime.commandReady();
        const [{ clearClosedParkedChanges }, questions, settings] = await Promise.all([
          import("./provider/cli/parkedChanges.ts"),
          import("./agents/parkQuestions.ts"),
          this.#settingsDeps(),
        ]);
        const cleared = await clearClosedParkedChanges({
          parked: this.#parkedCards(),
          change: (changeId) => settings.changes.get(changeId),
          question: (requestId) => questions.parkQuestionOf(this.ctx.storage.sql, requestId),
          answer: (card, approve) =>
            runtime.run(questions.dispatchParkCommand(questions.parkAnswerCommand(card, approve))),
          dismiss: (card) => runtime.run(questions.dispatchParkCommand(questions.parkDismissCommand(card))),
          log: (event) => console.warn(JSON.stringify(event)),
        });
        if (cleared.answered + cleared.dismissed + cleared.dropped > 0)
          console.log(JSON.stringify({ t3flare: "cli-park-changes-cleared", ...cleared }));
      } catch (error) {
        console.warn(JSON.stringify({ t3flare: "cli-park-clear-failed", error: String(error) }));
      }
    });
    return this.#parkedChangesCleared;
  }

  /** The harness settings for a Session's turn (ADR-0026), resolved and secret-free. Never boots t3. */
  async harnessSettings(input: { readonly projectId?: string }): Promise<ResolvedHarness> {
    const store = harnessStore(this.ctx.storage.kv);
    const stored = store.load();
    store.noteRead(stored.revision, Date.now());
    return resolveHarness(stored, input);
  }

  /** Seals and opens a secret Variable's value with the Stage's credentials key (ADR-0046). */
  #variableSealer(): ValueSealer {
    return valueSealer(this.env.T3FLARE_CREDENTIALS_KEY);
  }

  /** The Environment settings for a Workspace's Container start (ADR-0032), resolved. Never boots t3. */
  async environmentSettings(input?: { readonly reader?: "builder" }): Promise<ResolvedEnvironment> {
    const store = harnessStore(this.ctx.storage.kv);
    const stored = store.loadEnvironment();
    // The Builder's read (SPI-1332) is not a Workspace's: Status's "last taken by a Workspace" stays a Workspace's.
    if (input?.reader !== "builder") store.noteEnvironmentRead(stored.revision, Date.now());
    // The one read that opens a secret Variable (ADR-0046 §2): the Container start needs its value. One this credentials
    // key does not open is left out, logged by name only.
    const { variables, unreadable } = await openVariables(stored, this.#variableSealer());
    if (unreadable.length > 0) console.warn(JSON.stringify({ t3flare: "variables-unreadable", names: unreadable }));
    const cliOverrides = this.#cliOverridesStore().builderOverrides();
    return {
      ...resolveEnvironmentCached(this.ctx.storage.kv),
      variables,
      ...(cliOverrides.length === 0 ? {} : { cliOverrides }),
    };
  }

  /** The Environment skills this Environment keeps (SPI-1148, ADR-0033). */
  #skills: SkillStore | undefined;
  get skills(): SkillStore {
    this.#skills ??= skillStore({
      sql: this.ctx.storage.sql,
      transactionSync: (closure) => this.ctx.storage.transactionSync(closure),
      harness: harnessStore(this.ctx.storage.kv),
      kv: this.ctx.storage.kv,
    });
    return this.#skills;
  }

  /** The panel's GitHub reads for Environment skills (plan §3.2): the token never leaves this object. */
  #skillsApi(): Omit<SkillsApiDeps, "caller" | "now"> {
    const installed = () =>
      workspaceRegistry(this.ctx.storage.sql)
        .list()
        .flatMap((ws) => (ws.owner === null || ws.name === null ? [] : [{ owner: ws.owner, name: ws.name }]));
    return {
      store: this.skills,
      reader: async (repo) => {
        const access = await readAccessFor(this.github, installed(), repo);
        const timeoutMs = this.#outsideRequestMs();
        return { reader: githubReader({ fetch: (url, init) => fetch(url, init), access, timeoutMs }), how: access.how };
      },
      unauthenticated: () => installed().length === 0 || !this.github.configured,
    };
  }

  /**
   * The Environment skill set (SPI-1148), RPC from a Workspace DO taking it: every enabled skill's files and the set's
   * hash. The Workspace names itself, so its last refusal is dropped (it reports again if it refuses this one). Never
   * boots t3.
   */
  async environmentSkillSet(input?: { readonly workspace?: string }): Promise<SkillSet> {
    if (typeof input?.workspace === "string") this.skills.noteTaken(input.workspace);
    return this.skills.set();
  }

  /** A Workspace refused or could not mount the set `hash` (SPI-1148, plan §4.5): shown on the panel's Status. */
  async skillSetRefused(input: {
    readonly workspace: string;
    readonly hash: string;
    readonly message: string;
  }): Promise<void> {
    this.skills.noteRefusal({
      workspace: String(input.workspace),
      hash: String(input.hash).slice(0, 64),
      message: String(input.message),
      at: Date.now(),
    });
  }

  /**
   * A Workspace DO's Global mise lay-down at a Container start (SPI-1150): the panel's Status shows the last one. A
   * malformed report (another Worker's) is dropped. Never boots t3.
   */
  async noteGlobalMise(report: unknown): Promise<{ readonly kept: boolean }> {
    return { kept: harnessStore(this.ctx.storage.kv).noteGlobalMise(report) };
  }

  /**
   * A Workspace DO's Container setup in a new Container (ADR-0047 §7): the panel's Status shows the last one, its output
   * already blanked of secret Variables' values. A malformed report (another Worker's) is dropped. Never boots t3.
   */
  async noteContainerSetup(report: unknown): Promise<{ readonly kept: boolean }> {
    return { kept: harnessStore(this.ctx.storage.kv).noteContainerSetup(report) };
  }

  /** The Builder's record of the Base build (SPI-1332), on each change: the panel's Status. Never boots t3. */
  async noteBaseBuild(record: unknown): Promise<{ readonly kept: boolean }> {
    return { kept: harnessStore(this.ctx.storage.kv).noteBaseBuild(record) };
  }

  /** The test Builder's record of a Test base build (SPI-1334), on each change: the Image setup's test result. Never boots t3. */
  async noteTestBaseBuild(record: unknown): Promise<{ readonly kept: boolean }> {
    return { kept: harnessStore(this.ctx.storage.kv).noteTestBaseBuild(record) };
  }

  /**
   * A Builder (SPI-1332, SPI-1334; ADR-0047 §1, §8): a reserved-name instance of the Workspace DO class, over the agents
   * Worker's binding. `test` is the Test base build's, its own object, so a test never touches a real build.
   */
  #builder(kind: keyof typeof BUILDERS = "base") {
    const namespace = this.env.WORKSPACES;
    if (namespace === undefined) throw new Error("t3flare: the environment Worker has no WORKSPACES binding");
    return namespace.get(namespace.idFromName(BUILDERS[kind]));
  }

  /**
   * Pokes the Builder (ADR-0047 §5): what a Base build is made from changed, or the Environment booted. Not awaited; its
   * record is kept for Status. A failure is logged: the next trigger pokes again.
   */
  #pokeBuilder(reason: string): void {
    if (this.env.WORKSPACES === undefined) return;
    this.ctx.waitUntil(
      this.#builder()
        .builderPoke({ reason })
        .then(
          (record) => void harnessStore(this.ctx.storage.kv).noteBaseBuild(record),
          (error: unknown) =>
            console.warn(
              JSON.stringify({
                t3flare: "builder-poke-failed",
                reason,
                error: String(error),
              }),
            ),
        ),
    );
  }

  /** The Owner's Rebuild or an agent's (`rebuild_base`, ADR-0047 §5): free; a build under way goes on. */
  async #rebuildBase(reason: string): Promise<BaseBuildRecord> {
    const record = await this.#builder().builderRebuild({ reason });
    harnessStore(this.ctx.storage.kv).noteBaseBuild(record);
    return record;
  }

  /** A Test base build (SPI-1334, ADR-0047 §8): free; the proposed Image setup is not saved, a test under way is canceled. */
  async #testBase(imageSetup: string, reason: string): Promise<BaseBuildRecord> {
    const record = await this.#builder("test").builderTest({ imageSetup, reason });
    harnessStore(this.ctx.storage.kv).noteTestBaseBuild(record);
    return record;
  }

  /** t3's tools as a Session listed them (the panel's t3-code card). A malformed listing is dropped. Never boots t3. */
  async noteT3Tools(listing: unknown): Promise<{ readonly kept: boolean }> {
    return { kept: harnessStore(this.ctx.storage.kv).noteT3Tools(listing) };
  }

  /** Diagnosis and the reboot check: this instance's channel. */
  get processChannel(): ProcessChannel {
    return this.#processChannel();
  }

  /** Resets the object, as an eviction or deploy does: memory and sockets go, storage stays. */
  abort(reason: string): void {
    this.ctx.abort(reason);
  }

  /** Step 3+ (review finding 6): whether the stage's service token may run the Connect mutations (never on prod). */
  get connectServiceTokenAllowed(): boolean {
    return this.env.T3FLARE_CONNECT_SERVICE_TOKEN === "1";
  }

  get runtimeIfBooted(): Promise<Runtime> | undefined {
    return this.#runtime;
  }

  get lastBoot(): BootReport | undefined {
    return this.#lastBoot;
  }

  get constructedAt(): number {
    return this.#constructedAt;
  }

  armedUntil(): Promise<Date | null> {
    return Pairing.armedUntil(this.ctx.storage);
  }

  isArmed(now = new Date()): Promise<boolean> {
    return Pairing.isArmed(this.ctx.storage, now);
  }

  /** The t3 host as deployed (`T3FLARE_HOST`), never a request's; local workerd falls back to the last seen. */
  #configuredHost(): string {
    return this.env.T3FLARE_HOST ?? this.#host ?? "t3flare.invalid";
  }

  /** The public origin for pairing links: `https://<T3FLARE_HOST>` when deployed, else the request's origin (local workerd). */
  publicOrigin(request?: Request): string {
    if (this.env.T3FLARE_HOST !== undefined) return `https://${this.env.T3FLARE_HOST}`;
    if (request !== undefined) return new URL(request.url).origin;
    return `https://${this.#configuredHost()}`;
  }

  async #publicHost(request?: Request): Promise<string> {
    if (request !== undefined) {
      const host = new URL(request.url).host;
      if (host !== this.#host) {
        this.#host = host;
        await this.ctx.storage.put(HOST_KEY, host);
      }
    }
    this.#host ??= (await this.ctx.storage.get<string>(HOST_KEY)) ?? "t3flare.invalid";
    return this.#host;
  }

  /** Boots t3 if it is not running. Throws SafeModeError in safe mode. */
  boot(trigger: string, request?: Request): Promise<Runtime> {
    this.#ensureInitialized();
    if (trigger !== "alarm-pr-watch") {
      this.#alarmWakeIdleAfterMs = undefined;
      this.#alarmWakeActivitySeq = undefined;
    }
    if (this.#runtime === undefined) {
      if (trigger === "alarm-pr-watch" && Idle.activity.inFlight === 0 && Idle.activity.sockets === 0) {
        this.#alarmWakeIdleAfterMs = Idle.PR_WATCH_ALARM_IDLE_AFTER_MS;
        this.#alarmWakeActivitySeq = Idle.activity.events;
      }
      const starting: Promise<Runtime> = this.#startRuntime(
        trigger,
        request,
        (): boolean => this.#runtime === starting,
      ).catch((error) => {
        if (this.#runtime === starting) {
          this.#runtime = undefined;
          this.#alarmWakeIdleAfterMs = undefined;
          this.#alarmWakeActivitySeq = undefined;
        }
        throw error;
      });
      this.#runtime = starting;
      return starting;
    }
    return this.#runtime;
  }

  async #startRuntime(trigger: string, request: Request | undefined, isCurrent: () => boolean): Promise<Runtime> {
    await this.#disposing;
    const kv = this.ctx.storage;
    const decision = await BootState.beginBoot(kv, new Date(), SAFE_MODE_AFTER_FAILURES);
    if (!decision.start) {
      console.log(JSON.stringify({ t3flare: "safe-mode", ...decision.safeMode }));
      throw new SafeModeError(decision.safeMode);
    }
    const started = Date.now();
    try {
      if (await BootState.takeInjectedFailure(kv))
        throw new Error("t3flare: injected boot failure (admin fault route)");
      this.ctx.storage.kv.put(RUNTIME_ACTIVE_KEY, true);
      const host = await this.#publicHost(request);
      const armed = await this.isArmed();
      const { boot } = await import("./runtime.ts");
      const runtime = await boot({
        storage: this.ctx.storage,
        sockets: this.#sockets,
        bootstrapToken: armed ? this.env.T3_BOOTSTRAP_TOKEN : undefined,
        host,
        connect: {
          keepAccountToken: this.env.T3FLARE_CONNECT_KEEP_ACCOUNT_TOKEN === "1",
          // Read at each request to T3 Connect (SPI-1366).
          requestMs: () => this.#outsideRequestMs(),
        },
        mcpGatewayFetch: this.env.MCP_GATEWAY,
        settingsMcp: (req, caller) => this.#handleSettingsMcp(req, caller),
        logLevel: this.env.T3FLARE_LOG_LEVEL,
      });
      await BootState.bootSucceeded(kv, new Date());
      // If `stopRuntime()` superseded this boot while it was starting, return immediately so
      // `stopRuntime()` can dispose `runtime` without starting idle timers or post-boot tasks.
      if (!isCurrent()) return runtime;
      isolate.boots++;
      Idle.activity.idleSince = Date.now();
      this.#lastBoot = {
        at: new Date(started).toISOString(),
        trigger,
        wallMs: Date.now() - started,
        bootstrapSeeded: runtime.bootstrapSeeded,
        isolateBoot: isolate.boots,
      };
      console.log(JSON.stringify({ t3flare: "booted", ...this.#lastBoot, constructions: isolate.constructions }));
      // Any client socket still parked from an earlier hibernation has torn-down RPC subscriptions:
      // close it with 1012 so it immediately reconnects and re-subscribes to this freshly booted runtime.
      this.#sockets.closeHibernatedSockets("Environment woke");
      // A boot follows a deploy, which may bring a new Workspace image: the Builder checks its key (ADR-0047 §5).
      // Alarm wakes cannot introduce a new deployed image, so skip poking the Builder on them.
      if (!trigger.startsWith("alarm")) this.#pokeBuilder("the Environment booted");
      this.#startIdleChecks();
      // SPI-1404: a parked change answered on its page while t3 was down, or expired since, is brought in line.
      void this.#clearParkedChanges(runtime);
      this.#reraised = runtime
        .commandReady()
        .then(async () => {
          const { reraiseQuestionsAfterRestart } = await import("./agents/questionRestart.ts");
          const raised = await runtime.run(reraiseQuestionsAfterRestart);
          if (raised > 0) console.log(JSON.stringify({ t3flare: "questions-raised-again", count: raised }));
        })
        .catch((error: unknown) =>
          console.warn(JSON.stringify({ t3flare: "questions-reraise-failed", error: String(error) })),
        );
      // Step 3+ (review finding 4): once the questions are raised again, what the phone last heard of each live thread
      // is published again as it is now (a tombstone for a run the restart cancelled).
      void this.#reraised
        .then(async () => {
          const [{ Connect }, Effect] = await Promise.all([import("./connect/service.ts"), import("effect/Effect")]);
          const republished = await runtime.run(Effect.flatMap(Connect, (connect) => connect.republishLastLive));
          if (republished.length > 0)
            console.log(JSON.stringify({ t3flare: "connect-republished", count: republished.length }));
        })
        .catch((error: unknown) =>
          console.warn(JSON.stringify({ t3flare: "connect-republish-failed", error: String(error) })),
        );
      if (runtime.bootstrapSeeded) await Pairing.keepWindowClosing(this.ctx.storage);
      return runtime;
    } catch (error) {
      await BootState.bootFailed(kv, error);
      console.error(JSON.stringify({ t3flare: "boot-failed", trigger, error: String(error) }));
      throw error;
    }
  }

  /** Disposes t3's runtime in place: same object, same isolate. The next request or `boot` starts it again. */
  async stopRuntime(options: { readonly preserveSockets?: boolean } = {}): Promise<void> {
    this.#ensureInitialized();
    const runtime = this.#runtime;
    this.#runtime = undefined;
    this.#alarmWakeIdleAfterMs = undefined;
    this.#alarmWakeActivitySeq = undefined;
    this.#stopIdleChecks();
    if (!options.preserveSockets) this.#sockets.closeAllLiveSockets("Environment restarting");
    if (runtime === undefined) {
      runRuntimeCleanups();
      return;
    }
    const finish = (async () => {
      try {
        await (await runtime).dispose();
      } catch {
        // A runtime that failed to boot has nothing to dispose.
      } finally {
        if (this.#runtime === undefined) this.#stopIdleChecks();
        currentTerminals()?.dispose();
        resetTerminals();
        runRuntimeCleanups();
      }
    })();
    this.#disposing = this.#disposing.then(() => finish);
    await finish;
  }

  /** Restarts t3 in place, so a change to what boot seeds (arming pairing) takes effect. */
  async restartRuntime(trigger: string): Promise<Runtime> {
    await this.stopRuntime();
    return this.boot(trigger);
  }

  async arm(minutes: number): Promise<Date> {
    // Arming restarts t3 in place, which would end a T3 Connect sign-in's poll (step 3+, review finding 4).
    if (Idle.activeHolds(Date.now()).includes(Idle.CONNECT_SIGN_IN_HOLD))
      throw new Error("t3flare: a T3 Connect sign-in is pending; arm after it ends");
    const until = await Pairing.arm(this.ctx.storage, minutes, new Date());
    const runtime = this.#runtime === undefined ? undefined : await this.#runtime.catch(() => undefined);
    if (runtime !== undefined && !runtime.bootstrapSeeded) await this.restartRuntime("arm-bootstrap");
    else if (runtime !== undefined) await Pairing.keepWindowClosing(this.ctx.storage);
    return until;
  }

  async disarm(): Promise<void> {
    await Pairing.disarm(this.ctx.storage);
    const runtime = this.#runtime === undefined ? undefined : await this.#runtime.catch(() => undefined);
    if (runtime?.bootstrapSeeded) await this.restartRuntime("disarm-bootstrap");
  }

  /** The Environment settings as stored now (SPI-1366): the Sleep and wake settings read at each use. */
  #environmentNow(): ResolvedEnvironment {
    return resolveEnvironmentCached(this.ctx.storage.kv);
  }

  /**
   * The Owner's preview ports now (SPI-1390). A stored list that no longer fits keeps the ports that still do
   * (`resolveEnvironment`), and the ports it lost are named once in a log line.
   */
  #previewPortsNow(): ReadonlyArray<number> {
    const resolved = this.#environmentNow();
    const stored = harnessStore(this.ctx.storage.kv).loadEnvironment().settings.previewPorts;
    if (stored !== undefined) {
      const { schema } = ENVIRONMENT_SETTINGS.previewPorts;
      const { ports, dropped } = fitPorts(stored, schema.maxCount, schema.reserved);
      const key = JSON.stringify(stored);
      if (dropped.length > 0 && this.#previewPortsLogged !== key) {
        this.#previewPortsLogged = key;
        console.warn(JSON.stringify({ t3flare: "preview-ports-dropped", dropped, kept: ports }));
      }
    }
    return resolved.previewPorts;
  }

  /** The idle delay: a test's or the acceptance stage's `T3FLARE_IDLE_AFTER_MS`, else the setting (SPI-1366). */
  #idleAfterMs(settings?: ResolvedEnvironment): number {
    const value = Number(this.env.T3FLARE_IDLE_AFTER_MS);
    const configured =
      Number.isFinite(value) && value > 0 ? value : (settings ?? this.#environmentNow()).idleAfterSeconds * 1000;
    if (this.#alarmWakeIdleAfterMs !== undefined && Idle.activity.events !== this.#alarmWakeActivitySeq) {
      this.#alarmWakeIdleAfterMs = undefined;
      this.#alarmWakeActivitySeq = undefined;
    }
    return this.#alarmWakeIdleAfterMs === undefined ? configured : Math.min(configured, this.#alarmWakeIdleAfterMs);
  }

  #startIdleChecks() {
    if (this.#idleTimer !== undefined) return;
    const every = Math.min(Idle.IDLE_CHECK_EVERY_MS, Math.max(1000, Math.floor(this.#idleAfterMs() / 4)));
    this.#idleTimer = setInterval(() => {
      void this.checkIdle().catch((error) =>
        console.error(JSON.stringify({ t3flare: "idle-check-failed", error: String(error) })),
      );
    }, every);
  }

  #stopIdleChecks() {
    if (this.#idleTimer !== undefined) clearInterval(this.#idleTimer);
    this.#idleTimer = undefined;
  }

  /** Every non-dry Sweep runs through this, one at a time (ADR-0043 §5): the scheduled ones and the Owner's. */
  readonly #sweepWake = new SweepWake<SweepReport>({
    now: () => Date.now(),
    nextSweep: () => this.#nextSweep(),
    setNextSweep: (at) => this.ctx.storage.kv.put(NEXT_SWEEP_KEY, at),
    arm: () => this.#armSweep(),
    sweep: () => this.runSweep({ dry: false }),
    failed: (what, error) =>
      what === "sweep"
        ? console.error(JSON.stringify({ t3flare: "sweep-failed", error: String(error) }))
        : console.warn(JSON.stringify({ t3flare: "sweep-arm-failed", error: String(error) })),
  });

  /**
   * When the sweep is next due: the first one Sweep cadence after the first look (SPI-1366), as every later one is. A
   * deletion in t3 brings it forward (the deletion wake, ADR-0043 §5).
   */
  #nextSweep(now = Date.now()): number {
    const stored = this.ctx.storage.kv.get<number>(NEXT_SWEEP_KEY);
    if (stored !== undefined) return stored;
    this.ctx.storage.kv.put(NEXT_SWEEP_KEY, now + SWEEP_EVERY_MS);
    return now + SWEEP_EVERY_MS;
  }

  /**
   * The deleted threads' Sessions already destroyed, kept here so neither the Sweep nor a Purge now destroys or counts one
   * twice across runs; written at each destroy, so a Purge now during a Sweep loses nothing. One key a thread (SPI-1366),
   * forgotten once t3 no longer holds the thread, so no count bounds it. A list kept under the old single key (at most
   * 5,000 threads) moves into them at first use.
   */
  readonly #sweptSessions: SweptSessions = sweptSessionsIn(this.ctx.storage.kv);

  /** When purging was last turned on (ADR-0043 §4), for the Sweep, the Workspaces section and a change to the Grace. */
  readonly #purgingSince: PurgingSince = {
    get: () => this.ctx.storage.kv.get<number>(PURGING_SINCE_KEY) ?? null,
    set: (at) =>
      at === null ? void this.ctx.storage.kv.delete(PURGING_SINCE_KEY) : this.ctx.storage.kv.put(PURGING_SINCE_KEY, at),
  };

  /** Runs the Workspace sweep (step 2b); `dry` only reports. Never boots t3: it reads t3's tables directly. */
  async runSweep(options: { readonly dry: boolean }): Promise<SweepReport> {
    this.#ensureInitialized();
    const { sweep } = await import("./agents/deletion.ts");
    const { environmentServices } = await import("./agents/bindings.ts");
    const store = harnessStore(this.ctx.storage.kv);
    const now = Date.now();
    const workspaceReport = await sweep(
      this.ctx.storage.sql,
      { ...environmentServices().sweep(), dry: options.dry },
      now,
      this.#sweptSessions,
      this.#purgingSince,
      // ADR-0044 §4: each Workspace the Sweep purges is its own audit entry, beside the Owner's purges.
      (purged, why) =>
        store.audit(
          auditWorkspace({
            at: Date.now(),
            actor: { caller: "sweep" },
            action: "sweep.purge",
            target: purged.id,
            after: { purged: [purged.id], sessions: purged.sessions, why },
          }),
        ),
    );
    let replayMarkers: SweepReport["replayMarkers"];
    try {
      const { pruneReplayMarkers } = await import("./platform/replayMarkers.ts");
      replayMarkers = await pruneReplayMarkers(this.ctx.storage, { dry: options.dry, now });
      if (replayMarkers.removed > 0 || (options.dry && replayMarkers.expired > 0)) {
        console.log(
          JSON.stringify({
            t3flare: "replay-markers-pruned",
            dry: options.dry,
            scanned: replayMarkers.scanned,
            expired: replayMarkers.expired,
            removed: replayMarkers.removed,
          }),
        );
      }
      if (replayMarkers.unparseable > 0) {
        console.warn(
          JSON.stringify({
            t3flare: "replay-markers-unparseable",
            count: replayMarkers.unparseable,
            sampleKey: replayMarkers.sampleUnparseableKey,
          }),
        );
      }
    } catch (error) {
      console.error(
        JSON.stringify({
          t3flare: "replay-markers-prune-failed",
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
    const report: SweepReport = replayMarkers === undefined ? workspaceReport : { ...workspaceReport, replayMarkers };
    if (!options.dry) {
      this.ctx.storage.kv.put(LAST_SWEEP_KEY, report);
      this.ctx.storage.kv.put(NEXT_SWEEP_KEY, Date.parse(report.nextDue));
      await this.#armSweep();
    }
    return report;
  }

  /**
   * The Workspaces section's reads and acts (ADR-0044 §1, §2–3, §4), for the Settings page, the admin routes and the
   * Settings server: t3's projection here, the registry, the Grace as stored now, and each Workspace DO.
   */
  async workspacesApi(): Promise<WorkspacesApi> {
    this.#ensureInitialized();
    const { openTerminals, purgeWorkspace, restoreWorkspace } = await import("./agents/deletion.ts");
    const services = environmentServices();
    const store = harnessStore(this.ctx.storage.kv);
    return {
      deps: {
        sql: this.ctx.storage.sql,
        registry: services.workspaces,
        settings: services.sweep,
        purgingSince: () => this.#purgingSince.get(),
        terminals: openTerminals,
        purge: purgeWorkspace,
        restore: restoreWorkspace,
        stop: (id) => workspaceRpc(id).stopContainer(),
        audit: (entry) => store.audit(entry),
        now: () => Date.now(),
        sweptSessions: this.#sweptSessions,
      },
      usage: (id) => workspaceRpc(id).usage(),
      // The preview runs directly (it writes nothing); "Run the Sweep" waits its turn behind a scheduled one.
      runSweep: this.ownerSweep,
    };
  }

  /** The Owner's Sweep (the Settings page, the admin route): `dry` directly, a real one through the wake's queue. */
  readonly ownerSweep = ownerSweep(this.#sweepWake, () => this.runSweep({ dry: true }));

  get lastSweep(): unknown {
    return this.ctx.storage.kv.get(LAST_SWEEP_KEY) ?? null;
  }

  async #sweepIfDue(): Promise<void> {
    await this.#sweepWake.runIfDue();
  }

  /**
   * A deletion in t3 or a change to the Grace (ADR-0043 §5) asks for a Sweep: it runs after 5 s
   * with no other wake, and the next-sweep time and the alarm are written now, so a reset inside the 5 s loses
   * nothing. A wake while a Sweep runs asks for one more after it (`agents/sweepWake.ts`).
   */
  wakeSweep(): void {
    this.#sweepWake.wake();
  }

  /** A change moved the Grace (`graceDays`, ADR-0043 §5): every purge date moved; never (0) clears `purgingSince`. */
  #sweepSettingsChanged(): void {
    graceMoved({
      purging: environmentServices().sweep().purging,
      clearPurgingSince: () => this.#purgingSince.set(null),
      wake: () => this.wakeSweep(),
    });
  }

  /** The one alarm also wakes the sweep (ADR-0003's refinement). */
  async #armSweep(): Promise<void> {
    const at = this.#nextSweep();
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) await this.ctx.storage.setAlarm(Math.max(at, Date.now() + 1000));
  }

  /** The last unreadable-tables failure logged, so a failure that stays is logged once. */
  #unreadableLogged: string | undefined;

  #activityResumedSince(checkedIdleSince: number): string | undefined {
    if (this.#runtime === undefined) return "t3 is no longer running";
    if (Idle.activity.inFlight > 0) return `${Idle.activity.inFlight} requests in flight`;
    if (Idle.activity.adminInFlight > 0) return `${Idle.activity.adminInFlight} admin requests in flight`;
    if (Idle.activity.sockets > 0) return `${Idle.activity.sockets} open preview sockets`;
    const processes = this.#processChannel().size;
    if (processes > 0) return `${processes} active CLI processes`;
    if (Idle.activity.idleSince !== checkedIdleSince) return "activity resumed during idle check";
    const now = new Date();
    const holds = Idle.activeHolds(now.getTime());
    if (holds.length > 0) return `held by ${holds.join(", ")}`;
    try {
      const work = Idle.openWork(this.ctx.storage.sql, now);
      if (Idle.hasOpenWork(work)) return `open work ${JSON.stringify(work)}`;
    } catch (error) {
      if (!(error instanceof Idle.UnreadableTables)) throw error;
      return "t3's tables are unreadable";
    }
    return undefined;
  }

  /**
   * ADR-0003 + Hibernation: when idle, set one alarm for t3's next due work. If hibernatable
   * WebSockets are connected, detach them and dispose t3 in place so Cloudflare hibernates the DO
   * with edge auto-pong; with no sockets connected, reset via `ctx.abort()` as before.
   */
  async checkIdle(options: { readonly force?: boolean } = {}): Promise<Idle.IdleVerdict & { alarm?: string | null }> {
    this.#ensureInitialized();
    if (this.#runtime === undefined) return { reset: false, why: "t3 is not running" };
    if (this.#hibernating) return { reset: false, why: "idle transition already in progress" };
    const processes = this.#processChannel().size;
    if (processes > 0) return { reset: false, why: `${processes} active CLI processes` };
    void this.#sweepIfDue().catch(() => undefined);
    const now = new Date();
    const settings = this.#environmentNow();
    const checkedIdleSince = Idle.activity.idleSince;
    const verdict = Idle.idleVerdict(
      this.ctx.storage.sql,
      now,
      options.force ? 0 : this.#idleAfterMs(settings),
      settings.prWatchWakeMinutes * 60_000,
    );
    if (!verdict.reset) {
      if (verdict.work !== undefined) await this.#keepRemoteTasksAlarm(verdict.work, now.getTime());
      // Fail safe (fragility U2): the Environment stays up. Read again at each check; logged, as an error, when what
      // failed changes, not at every check.
      if (verdict.unreadable !== undefined && verdict.unreadable !== this.#unreadableLogged)
        console.error(JSON.stringify({ t3flare: "idle-check-unreadable", error: verdict.unreadable }));
      this.#unreadableLogged = verdict.unreadable;
      return verdict;
    }
    this.#hibernating = true;
    try {
      // A pending arm window needs no alarm: the next boot reads it, and seeds the grant only if still armed.
      // The sweep's due time joins t3's (step 2b), and so does the retry of Remote tasks whose machine does not answer
      // (SPI-1061 D7), kept in storage across the reset.
      const planned = Idle.planReset(
        verdict.work,
        {
          t3Due: verdict.due.at?.getTime() ?? null,
          sweep: this.#nextSweep(now.getTime()),
          retry: this.ctx.storage.kv.get<Idle.RemoteRetry>(Idle.REMOTE_RETRY_KEY),
        },
        now.getTime(),
        REMOTE_RETRY_MINUTES * 60_000,
      );
      if (planned.retry === undefined) this.ctx.storage.kv.delete(Idle.REMOTE_RETRY_KEY);
      else this.ctx.storage.kv.put(Idle.REMOTE_RETRY_KEY, planned.retry);
      // Parity G12: the PR watch's wake, for the alarm to read with t3 down.
      const prWatch = verdict.due.sources.pullRequestWatch;
      if (prWatch === null || prWatch === undefined) this.ctx.storage.kv.delete(Idle.PR_WATCH_WAKE_KEY);
      else this.ctx.storage.kv.put(Idle.PR_WATCH_WAKE_KEY, Date.parse(prWatch));
      await this.ctx.storage.setAlarm(planned.alarm);
      // G11 (review M5): the reset ends t3's preview browsers with their tabs (ADR-0031); their Browser Run sessions are
      // closed now, not left to Browser Run's 10-minute keep-alive.
      if (this.env.BROWSER !== undefined)
        await closeLeftoverSessions(this.env.BROWSER, previewStore(this.ctx.storage.sql)).catch(() => 0);

      // `ctx.abort()` discards writes not yet durable: on production the alarm was lost without this.
      await this.ctx.storage.sync();
      const stored = await this.ctx.storage.getAlarm();
      const alarm = stored === null ? null : new Date(stored).toISOString();

      // Re-check activity and open work after the async storage/browser awaits so a request, RPC
      // frame, preview socket, CLI process, or new run that arrived mid-transition aborts idling cleanly.
      const resumedReason = this.#activityResumedSince(checkedIdleSince);
      if (resumedReason !== undefined) {
        return { reset: false, why: resumedReason };
      }

      this.#stopIdleChecks();
      this.#sweepWake.cancelQuiet();

      if (this.#sockets.connectedCount() > 0) {
        try {
          this.#parkedCards().dropAllAllowances();
        } catch {
          // Best-effort cleanup before hibernation.
        }
        this.ctx.storage.kv.put(RUNTIME_ACTIVE_KEY, false);
        const detached = this.#sockets.detachRpcSocketsForHibernation();
        await this.stopRuntime({ preserveSockets: true });
        await this.ctx.storage.sync();
        console.log(
          JSON.stringify({
            t3flare: "idle-hibernate",
            detached,
            hibernatingSockets: this.#sockets.hibernatingCount(),
            alarm,
            work: verdict.work,
            sources: verdict.due.sources,
            remoteRetry: planned.retry ?? null,
          }),
        );
        return { ...verdict, alarm };
      }

      console.log(
        JSON.stringify({
          t3flare: "idle-reset",
          alarm,
          work: verdict.work,
          sources: verdict.due.sources,
          remoteRetry: planned.retry ?? null,
        }),
      );
      // Reset outside this call, so the caller's I/O completes first.
      setTimeout(() => this.ctx.abort("t3flare: idle reset"), 0);
      return { ...verdict, alarm };
    } finally {
      this.#hibernating = false;
    }
  }

  /**
   * SPI-1061 D7, while t3 is up: a Remote task whose machine answers is work, so its retry state ends; and while any is
   * open, an alarm stands no later than REMOTE_STANDING_ALARM_MS ahead, so a deploy or an eviction cannot strand it.
   */
  async #keepRemoteTasksAlarm(work: Idle.OpenWork, now: number): Promise<void> {
    if (work.remoteTasksUnanswered === 0) this.ctx.storage.kv.delete(Idle.REMOTE_RETRY_KEY);
    const at = Idle.standingAlarm(
      await this.ctx.storage.getAlarm(),
      work.remoteTasksAnswering + work.remoteTasksUnanswered,
      now,
    );
    if (at !== undefined) await this.ctx.storage.setAlarm(at);
  }

  override async alarm(): Promise<void> {
    this.#ensureInitialized();
    const runtime = this.#runtime === undefined ? undefined : await this.#runtime.catch(() => undefined);
    // An earlier alarm may have displaced the window's close: onAlarm sets it again while the window is open.
    if (
      (await Pairing.onAlarm(this.ctx.storage, { seeded: runtime?.bootstrapSeeded ?? false }, new Date())) ===
      "close-window"
    ) {
      console.log(JSON.stringify({ t3flare: "bootstrap-disarmed", action: "restart-in-place" }));
      await this.restartRuntime("bootstrap-window-closed");
      return;
    }
    await this.#sweepIfDue().catch(() => undefined);
    if (runtime === undefined) {
      // A wake for the sweep alone does not boot t3: it is armed again for t3's own due work, if any.
      // If t3's tables cannot be read, the due work is unknown: boot t3 rather than miss a wake (fragility U2).
      // Remote tasks (SPI-1061 D7): their retry, or at once for one left open by a deploy or an eviction.
      let due: Date | null;
      let prWatchOnly = false;
      const now = Date.now();
      const dueCutoffMs = now + 1000;
      try {
        // A watch with no stored wake (one a reset before G12 left) is due now.
        const t3NextDue = Idle.nextDue(
          this.ctx.storage.sql,
          new Date(now),
          this.ctx.storage.kv.get<number>(Idle.PR_WATCH_WAKE_KEY) ?? now,
        );
        const t3Due = t3NextDue.at;
        const remote = Idle.remoteWakeAt(
          this.ctx.storage.kv.get<Idle.RemoteRetry>(Idle.REMOTE_RETRY_KEY),
          Idle.openRemoteTaskCount(this.ctx.storage.sql),
        );
        due = remote === null ? t3Due : new Date(Math.min(remote, t3Due?.getTime() ?? Number.POSITIVE_INFINITY));
        prWatchOnly = Idle.isPrWatchOnlyDue(t3NextDue, remote, dueCutoffMs);
      } catch (error) {
        if (!(error instanceof Idle.UnreadableTables)) throw error;
        console.error(JSON.stringify({ t3flare: "alarm-due-unreadable", error: error.message }));
        due = new Date(0);
      }
      if (due === null || due.getTime() > dueCutoffMs) {
        const at = Math.min(due?.getTime() ?? Number.POSITIVE_INFINITY, this.#nextSweep());
        await this.ctx.storage.setAlarm(Math.max(at, Date.now() + 1000));
        return;
      }
      const trigger = prWatchOnly ? "alarm-pr-watch" : "alarm";
      console.log(
        JSON.stringify({
          t3flare: "alarm-wake",
          trigger,
          remoteRetry: this.ctx.storage.kv.get<Idle.RemoteRetry>(Idle.REMOTE_RETRY_KEY) ?? null,
        }),
      );
      try {
        await this.boot(trigger);
      } catch (error) {
        // Safe mode or a failed boot: the alarm is not retried; the owner sees it in the health route.
        console.error(JSON.stringify({ t3flare: "alarm-wake-failed", trigger, error: String(error) }));
      }
    }
  }

  override async fetch(request: Request): Promise<Response> {
    this.#ensureInitialized();
    const url = new URL(request.url);
    if (url.pathname.startsWith("/_t3flare/")) {
      // The Worker verified the caller (access.ts) before forwarding. An admin call holds the Environment up while in
      // flight, without counting as activity (SPI-1145); the idle check itself is not counted, or it could never find the
      // Environment idle.
      return Idle.countedAdminRequest(request, async () => {
        const { handleAdmin } = await import("./host/admin.ts");
        return handleAdmin(request, this);
      });
    }
    // Step 3+ (plan section 5, review finding 1): T3 Connect's relay-initiated routes are not served, for any method,
    // before t3 boots. t3's own app refuses them too (connect/service.ts).
    if (isRefusedRelayRoute(url.pathname)) return new Response("Not found\n", { status: 404 });
    Idle.requestStarted();
    try {
      if (Pairing.BOOTSTRAP_EXCHANGE_PATHS.has(url.pathname) && request.method === "POST") {
        const refused = await this.#refuseDisarmedBootstrap(request);
        if (refused !== undefined) return refused;
      }
      if (url.pathname === "/mcp" && request.method === "POST") {
        // SPI-1079: an MCP server's question is the owner's; an agent's `t3_pending_request` on its card never reaches t3.
        const [{ refuseOwnerOnly }, { ownerOnlyLookupsOf }] = await Promise.all([
          import("./mcp/ownerOnly.ts"),
          import("./mcp/ownerOnlyLookups.ts"),
        ]);
        const refused = refuseOwnerOnly(await request.clone().text(), ownerOnlyLookupsOf(this.ctx.storage.sql));
        if (refused !== undefined)
          return new Response(refused, { status: 200, headers: { "content-type": "application/json" } });
      }
      const runtime = await this.boot("request", request);
      if (url.pathname === "/mcp") await this.#reraised;
      return await runtime.fetch(request);
    } catch (error) {
      if (error instanceof SafeModeError) {
        return Response.json(
          { t3flare: "safe-mode", ...error.safeMode },
          { status: 503, headers: { "retry-after": "60" } },
        );
      }
      console.error(JSON.stringify({ t3flare: "request-failed", path: url.pathname, error: String(error) }));
      return new Response("t3flare: the Environment failed to start; see the admin health route.\n", { status: 500 });
    } finally {
      Idle.requestEnded();
    }
  }

  /**
   * Belt and braces for ADR-0010: outside the armed window, an exchange that presents the bootstrap token is
   * refused here, even if a grant seeded during the window is still in t3's memory.
   */
  async #refuseDisarmedBootstrap(request: Request): Promise<Response | undefined> {
    const token = this.env.T3_BOOTSTRAP_TOKEN;
    if (!token || (await this.isArmed())) return undefined;
    if (!Pairing.presentsBootstrapToken(await request.clone().text(), token)) return undefined;
    console.log(JSON.stringify({ t3flare: "bootstrap-refused", reason: "pairing is not armed" }));
    return Response.json({ error: "pairing is not armed" }, { status: 401 });
  }
}
