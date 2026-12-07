// @effect-diagnostics globalDate:off globalConsole:off globalTimers:off cryptoRandomUUID:off globalFetch:off
// The Session DO (ADR-0005, step 2a plan): one Durable agent's conversation, a pi-durable Harness, per t3 thread. The
// host follows pi-durable's test worker and the Session host rules: the Harness opens in the constructor after a
// fallback alarm is armed, `resume()` runs from the constructor and the alarm, the alarm is armed before work is
// admitted, and a 60 s heartbeat runs while a turn is live.
//
// The Session pushes its committed state to the Environment DO over DO RPC (`sessionPush`), coalesced to about 300 ms
// while streaming and at least every 60 s while a turn is live; the Environment's adapter diffs it into t3's events.
// One alarm, computed in one place (`#arm`): the heartbeat, each turn's Turn limit, the liveness push, a push retry, and
// every push, which goes out from the alarm so it never nests in the Environment's last call (`alarmPlan.ts`).
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  type Conversation,
  type ConversationWatch,
  createRegistry,
  type Cursor,
  type EntryRecord,
  Harness,
  type RegistryReader,
} from "@earendil-works/pi-durable";
import type { CodemodeNamespace } from "@earendil-works/pi-durable/codemode";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import {
  type AbortInput,
  type AnswerInput,
  type ForkAnswer,
  type ForkInput,
  type ForkSourceInput,
  type ForkSourcePage,
  type RollbackAnswer,
  type RollbackInput,
  type ImageInput,
  type InteractionMode,
  interactionModeOf,
  type LinkedWork,
  type T3McpCredential,
  LIVENESS_PUSH_MS,
  type ModelRef,
  type OpenAnswer,
  type OpenInput,
  PUSH_COALESCE_MS,
  PUSH_ENTRIES_BYTES,
  type RuntimeMode,
  runtimeModeOf,
  type SessionPush,
  type SessionPushAnswer,
  type SessionState,
  type SnapshotInput,
  type TodoSlim,
  type SteerInput,
  type SubmitTurnInput,
  sessionNameOf,
  type ThinkingLevel,
  type TurnState,
} from "@t3flare/session-protocol";
import { conversationIdOf, entryIdOf, submissionIdOf } from "../durableIds.ts";
import { ComputerExecutionEnv, ComputerFiles } from "@t3flare/computer-env";
import { COMMAND_ENV } from "@t3flare/sandbox-image/env";
import { type SkillsTaker, takeSkillsForTurn } from "@t3flare/skills";
import { type AgentTerminalRequest, type AgentTerminalResult, REPO_ROOT } from "@t3flare/workspace-client";
import { DurableObject } from "cloudflare:workers";

import {
  DURABLE_RETRIES,
  EMPTY_HARNESS,
  extensionOf,
  ownEntry,
  resolvedToolsOf,
  resolveHarness,
  type ResolvedHarness,
  retriedSpanMs,
  SETTINGS_READ_MS,
} from "@t3flare/harness-registry";

import { type EnvironmentDO, environmentStub, limitsSender, usageSender } from "../environment.ts";
import {
  type CodemodeSandboxNamespace,
  codemodeExtension,
  offeredToolsExtension,
  remoteSandbox,
  toolSearchExtension,
} from "../extensions/codemode.ts";
import { mcpExtension, mcpNamespaces, type McpView } from "../extensions/mcp.ts";
import { codingTools } from "../extensions/coding-tools.ts";
import { fileTools } from "../extensions/files.ts";
import { answerText, ASK_USER_EXTENSION, askUser, QuestionStore } from "../extensions/ask-user.ts";
import { McpQuestions } from "../extensions/mcpQuestions.ts";
import { ApprovalStore, interactionModeSection, permissions, toToolPath } from "../extensions/permissions.ts";
import { projectContext } from "../extensions/project-context.ts";
import { proposePlan } from "../extensions/plan.ts";
import { CONTEXT_EXTENSION, CONTEXT_NAMESPACE, contextExtension } from "../extensions/context.ts";
import { ADVISOR_EXTENSION, AdvisorObserver, advisorExtension, advisorSettings } from "../extensions/advisor.ts";
import { GUARDIAN_EXTENSION, guardianExtension, guardianSettings } from "../extensions/guardian.ts";
import {
  backgroundJobs,
  TERMCTRL_EXTENSION,
  TERMCTRL_NAMESPACE,
  type TermctrlHost,
  termctrlExtension,
} from "../extensions/termctrl.ts";
import {
  TOOL_OUTPUT_EXTENSION,
  toolOutputExtension,
  type ToolOutputLimits,
  toolOutputLimits,
} from "../extensions/toolOutput.ts";
import { SKILLS_EXTENSION, skillsExtension } from "../extensions/skills.ts";
import { TODO_EXTENSION, TodoDoc, todoExtension } from "../extensions/todo.ts";
import { WEB_EXTENSION, WEB_NAMESPACE, webExtension, webLimits } from "../extensions/web.ts";
import { type SearchTarget, searchChoice } from "../extensions/web/search.ts";
import {
  catalogOf,
  T3_EXTENSION,
  t3ListingOf,
  type T3Catalog,
  t3McpExtension,
  t3RegisteredExposure,
  t3ToolName,
} from "../extensions/t3-mcp.ts";
import { RESERVED_SERVER_NAMES } from "@t3flare/harness-registry/mcp";
import { historyImages } from "./historyImages.ts";
import { GatewayMcpClient, gatewayServersVersion } from "./gatewayMcpClient.ts";
import { T3McpClient } from "./t3McpClient.ts";
import { NO_KEY, sessionModels } from "./models.ts";
import { credentialFailure } from "./credentialFailure.ts";
import { modelSettingSlug, perImageBase64Of } from "@t3flare/models/endpoints";
import { SessionEndpoints } from "./endpoints.ts";
import { readWithin } from "../readWithin.ts";
import { noteTurnProvider, runsOn, TURN_PROVIDER_KEY } from "./signOut.ts";
import { newestMatch, suggestionModelOf, suggestPrompt } from "./promptSuggestion.ts";
import {
  armFault,
  compactionLimits,
  type Fault,
  modelLimits,
  type ModelLimitsOptions,
  recordingFetch,
  sessionLimits,
} from "./modelLimits.ts";
import { KILL_RETRY_MS, RunningExecs } from "./runningExecs.ts";
import { FORK_PAGE_BYTES, forkPage, forkPoint, freshConversation, rewind, rollbackPlan, seed } from "./branches.ts";
import type { WorkspaceDO } from "../workspace/WorkspaceDO.ts";
import { liveOf, pushedEntry, turnDetail, usageOf } from "./state.ts";
import { alarmWork, nextAlarm } from "./alarmPlan.ts";
import { isLiveTurn, turnLimitAlarms, turnRecord, turnsPastLimit } from "./turnLimit.ts";
import { collectEntries, entriesStart, pushedTurns, snapshotTurns } from "./pushTurns.ts";
import { TurnStore } from "./turnStore.ts";

export interface SessionEnv {
  readonly ENVIRONMENT: DurableObjectNamespace<EnvironmentDO>;
  /** The Workspace DOs (this Worker's own): the agent's tools work on the thread's Workspace. */
  readonly WORKSPACES: DurableObjectNamespace<WorkspaceDO>;
  /** "1" on a test stage (never prod): the model fault route is accepted. */
  readonly T3FLARE_FAULTS?: string;
  /** Overrides every turn's Turn limit, the setting's and the default (tests and the stage's Turn limit check). */
  readonly T3FLARE_TURN_DEADLINE_MS?: string;
  /** Code mode's sandbox objects (ADR-0027), from the codemode Worker; absent in a deploy's bootstrap pass. */
  readonly CODEMODE_SANDBOX?: CodemodeSandboxNamespace;
  /** The Session DOs (this class's own namespace): a fork reads its source Session's conversation (G6). */
  readonly SESSIONS?: DurableObjectNamespace<SessionDO>;
}

const context = BACKGROUND_CONTEXT;
const HEARTBEAT_MS = 60_000;
const META_KEY = "t3flare:session";
const SEQ_KEY = "t3flare:seq";
const PUSHED_KEY = "t3flare:pushed-entry";
/**
 * SPI-1377: the settle sequence (`TurnStore.lastSettleSeq`) as the last push the Environment took read it, kept beside
 * `PUSHED_KEY`: the next push names the turns settled after it, with the live ones.
 */
const PUSHED_SETTLE_SEQ_KEY = "t3flare:pushed-settle-seq";
const RETRY_KEY = "t3flare:push-retry";
const LAST_PUSH_KEY = "t3flare:last-push";
const DIAG_KEY = "t3flare:diagnostics";
/**
 * t3's MCP credential for this thread's provider session (step 3, ADR-0022): this object's storage only, never a push,
 * a snapshot, a Workspace or a Container (review C8).
 */
const T3_MCP_KEY = "t3flare:t3-mcp";
/** The catalog the `t3-mcp` extension was built from (installed again at each start, before work resumes). */
const T3_CATALOG_KEY = "t3flare:t3-mcp-catalog";
/** When t3 listed that catalog; absent for one kept before it was noted (reported as listed at 0: unknown). */
const T3_LISTED_AT_KEY = "t3flare:t3-mcp-listed-at";
/** The harness settings the Session last took (ADR-0026), so a restart installs the same extensions before resuming. */
const HARNESS_KEY = "t3flare:harness";
/** The MCP tools the Session last installed (ADR-0028), in chunks (review M12): a restart installs the same first. */
const MCP_BUILD_KEY = "t3flare:mcp-build";
/**
 * The characters of one chunk of that list. A sanity bound (ADR-0048 §1) under the 8 MB of one Durable Object KV
 * value, which each chunk is (a string takes at most two bytes a character there): nothing forces 100,000.
 */
const MCP_CHUNK_CHARS = 100_000;
/** This Session started a Terminal or Background job once (SPI-1057): exits are asked for after each tool round. */
const TERMCTRL_USED_KEY = "t3flare:termctrl-used";
/** A test's model fault (stages only). */
const FAULT_KEY = "t3flare:proxy-fault";
/**
 * The most a Stop (or the object's start) waits for an aborted command's processes to be killed. A named constraint on
 * the start's path: it runs inside `blockConcurrencyWhile`, which Cloudflare ends after 30 seconds, resetting the
 * object; 3 s leaves that margin. On a Stop and a stopped command it only bounds the wait, and the alarm retries what
 * is left.
 */
const KILL_BOUND_MS = 3_000;
/**
 * The conversation the Session runs (G6), when not the root: a rollback or a fork moved it. Absent: the Harness's root.
 */
const CONVERSATION_KEY = "t3flare:conversation";
/** The fork this Session was seeded from (G6), so a repeated fork is answered, not seeded twice. */
const FORK_KEY = "t3flare:fork";

interface Meta {
  readonly threadId: string;
  readonly workspaceId: string | null;
  readonly runtimeMode: RuntimeMode;
  /** Step 3 (F-plan); absent in a Session stored before it. */
  readonly interactionMode?: InteractionMode;
  /** Step 3: the thread's link origin (t3's `linkOrigin`), null or absent for the owner's own work. */
  readonly linked?: LinkedWork | null;
  readonly epoch: string;
}

const userContent = (text: string, images: ReadonlyArray<ImageInput>) =>
  images.length === 0
    ? text
    : [
        { type: "text" as const, text },
        ...images.map((image) => ({ type: "image" as const, data: image.data, mimeType: image.mimeType })),
      ];

export class SessionDO extends DurableObject<SessionEnv> {
  #opening: Promise<Harness>;
  #watching: Promise<void> | undefined;
  #pushTimer: ReturnType<typeof setTimeout> | undefined;
  #pushing: Promise<void> = Promise.resolve();
  #dirty = false;
  /**
   * A push waits for the alarm (`alarmPlan.ts`). Memory only: after a restart, a push is sent again from the heartbeat
   * while a turn is live (the liveness push) or a push retry is stored, as before.
   */
  #pushDue = false;
  /** Set by `destroy()`: no alarm is armed again on the emptied object. */
  #destroyed = false;
  /** When `#arm` last put housekeeping (memory only, as `#pushDue`). */
  #housekeepingAt: number | undefined;
  /** Registry the tool extensions install into, before the Harness resumes work that needs them. */
  readonly #registry: RegistryReader;
  readonly #approvals: ApprovalStore;
  /** The agent's questions to the owner (`ask_user`, step 3). */
  readonly #questions: QuestionStore;
  /** MCP servers' questions during the Session's calls (SPI-1079): in memory, never stored. */
  readonly #mcpQuestions: McpQuestions;
  /** Every model request's fetch: the answers recorded, a test fault answered (`modelLimits.ts`). */
  readonly #modelFetch: typeof fetch;
  /** How a failed model answer is classified and recorded: by generation's hook and by compaction's models. */
  readonly #limits: ModelLimitsOptions;
  /** The Container commands running, kept so an aborted one's processes are killed, even after a restart. */
  readonly #execs: RunningExecs;
  /** t3's `/mcp`, through the Environment DO (step 3). */
  readonly #t3: T3McpClient;
  /** Stock t3code MCP gateway servers (`/mcp/up/<name>` and public HTTPS), through `EnvironmentDO.mcp` (ADR-0028). */
  readonly #gatewayMcp: GatewayMcpClient;
  readonly #registryWriter: ReturnType<typeof createRegistry>;
  /** The Advisor (SPI-1059), while the harness settings turn it on; one per object, so a Review under way survives a settings read. */
  #advisor: AdvisorObserver | undefined;
  /** The Session's models: one provider per Model endpoint (SPI-1162), changed in place as they change. */
  readonly #models: ReturnType<typeof sessionModels>;
  /** The Model endpoints' providers in `#models`, their keys in memory only (SPI-1162, `endpoints.ts`). */
  readonly #endpoints: SessionEndpoints;
  /** The thread's turns and their model records, one key each (SPI-1373, `turnStore.ts`). */
  readonly #turns: TurnStore;

  constructor(ctx: DurableObjectState, env: SessionEnv) {
    super(ctx, env);
    this.#turns = new TurnStore(ctx.storage.kv);
    this.#approvals = new ApprovalStore(ctx.storage.kv, () => this.#schedulePush(0));
    this.#questions = new QuestionStore(ctx.storage.kv, () => this.#schedulePush(0));
    this.#mcpQuestions = new McpQuestions(() => this.#schedulePush(0));
    const recorder = recordingFetch({
      fetch: (input, init) => fetch(input, init),
      fault: () => ctx.storage.kv.get<Fault>(FAULT_KEY),
      clearFault: () => void ctx.storage.kv.delete(FAULT_KEY),
      now: () => Date.now(),
      onRequest: () => this.#turns.noteModel((record) => ({ ...record, requests: record.requests + 1 })),
    });
    this.#modelFetch = recorder.fetch;
    // SPI-1367: a stopped command's kills, `KILL_ATTEMPTS` of them (SPI-1387).
    this.#execs = new RunningExecs(ctx.storage.kv, (ids) => this.#killExecs(ids));
    const registry = createRegistry();
    // SPI-1172: each failed answer replaces the turn's record, classified by its Model endpoint's API and auth.
    this.#limits = sessionLimits({
      last: recorder.last,
      note: (update) => this.#turns.noteModel(update),
      endpoints: { endpoint: (id) => this.#endpoints.endpoint(id), secrets: (id) => this.#endpoints.secrets(id) },
      // SPI-1367: the span of the retries pi-durable runs with (`DURABLE_RETRIES`, SPI-1387).
      shortResetMs: () => retriedSpanMs(DURABLE_RETRIES),
    });
    registry.install(modelLimits(this.#limits));
    registry.install(codingTools());
    // Installed here for their place in the registry, then again in place with the harness's settings at each turn.
    registry.install(fileTools(() => this.#files()));
    registry.install(projectContext(REPO_ROOT));
    registry.install(
      permissions({
        store: this.#approvals,
        mode: () => runtimeModeOf(this.#meta()?.runtimeMode),
        interaction: () => interactionModeOf(this.#meta()?.interactionMode),
        turn: () => this.#turns.liveTurn(),
        workspaceId: () => this.#meta()?.workspaceId ?? null,
      }),
    );
    registry.install(interactionModeSection(() => interactionModeOf(this.#meta()?.interactionMode)));
    // SPI-996: plan mode's proposed plan, as t3's proposed-plan item.
    registry.install(proposePlan(() => interactionModeOf(this.#meta()?.interactionMode)));
    this.#t3 = new T3McpClient(
      (request) => environmentStub(env.ENVIRONMENT).mcp(request),
      () => ctx.storage.kv.get<T3McpCredential>(T3_MCP_KEY),
      () => this.#turnPerImageBase64(),
    );
    this.#gatewayMcp = new GatewayMcpClient(
      (request) => environmentStub(env.ENVIRONMENT).mcp(request),
      () => ctx.storage.kv.get<T3McpCredential>(T3_MCP_KEY),
    );
    // SPI-1376: a history image past the turn's model's limit on one image, left out of that request with a note.
    registry.install(historyImages(() => this.#turnPerImageBase64()));
    this.#registryWriter = registry;
    // The tools the last turn had, before work that may call them resumes.
    const catalog = ctx.storage.kv.get<T3Catalog>(T3_CATALOG_KEY);
    if (catalog !== undefined) registry.install(this.#t3Extension(catalog));
    // The MCP tools the last turn had, then code mode and tool search as the settings last taken say (defaults before the
    // first), after every tool they reach.
    const mcp = this.#mcpBuild();
    if (mcp !== undefined) registry.install(this.#mcpExtension(mcp));
    this.#installHarness(ctx.storage.kv.get<ResolvedHarness>(HARNESS_KEY) ?? resolveHarness(EMPTY_HARNESS));
    this.#registry = registry;
    this.#models = compactionLimits(sessionModels(), this.#limits);
    this.#endpoints = new SessionEndpoints({
      kv: ctx.storage.kv,
      models: this.#models,
      source: () => environmentStub(env.ENVIRONMENT),
      fetch: this.#modelFetch,
      // SPI-1164: why the running turn's request got no credential, typed, for the differ.
      onCredential: (failure) =>
        this.#turns.noteModel((record) => {
          if (failure !== undefined) return { ...record, credential: failure };
          const { credential: _cleared, ...rest } = record;
          return rest;
        }),
      // Each answer on an endpoint (a turn's, compaction's, an extension's), kept by the Environment for t3's Usage page
      // (SPI-1173). Sent after the answer; a failed send loses the record only.
      usage: {
        session: () => ctx.id.name ?? ctx.id.toString(),
        record: usageSender(ctx, () => environmentStub(env.ENVIRONMENT)),
      },
      // Each answer's limit windows (its rate-limit headers), kept by the Environment for t3's limit meters (SPI-1174).
      limits: limitsSender(ctx, () => environmentStub(env.ENVIRONMENT)),
    });
    this.#opening = new Promise((resolve, reject) => {
      void ctx.blockConcurrencyWhile(async () => {
        try {
          // A fallback before anything can throw: an object whose open or recovery fails is started again.
          const fallback = Date.now() + HEARTBEAT_MS;
          const current = await ctx.storage.getAlarm();
          if (current === null || current > fallback) await ctx.storage.setAlarm(fallback);
          const storage = await openDurableObjectSqliteStorage(ctx.storage, { prefix: "pi_" });
          const harness = await Harness.open(
            storage,
            {
              models: this.#models,
              registry: this.#registry,
              // SPI-1367: pi-durable's own retries (`DURABLE_RETRIES`, SPI-1387).
              settings: () => ({ retry: { enabled: true, maxRetries: DURABLE_RETRIES } }),
              env: (target) => this.#envAt(target.cwd),
              onReport: (report) => console.warn(JSON.stringify({ t3flare: "pi-durable-report", kind: report.kind })),
            },
            context,
          );
          void harness.closed.then((end) => {
            if (end.kind === "failed") ctx.abort(`Harness failed: ${String(end.error)}`);
          });
          // The commands that were running when this object last died: their calls are cut off (pi-durable reruns or ends
          // them), so their processes are killed. Read before the Harness resumes, so a command it starts is not.
          const orphans = this.#execs.ids();
          await this.#arm();
          this.#noteDiagnostic("constructed");
          harness.resume();
          // Bounded, and never fails the open.
          if (orphans.length > 0) {
            console.warn(JSON.stringify({ t3flare: "kill-orphaned-execs", count: orphans.length }));
            await this.#execs.killAll(KILL_BOUND_MS, orphans).catch(() => undefined);
            await this.#arm();
          }
          if (this.#turns.busy()) void this.#watch();
          resolve(harness);
        } catch (error) {
          reject(error as Error);
          throw error;
        }
      });
    });
  }

  // -------------------------------------------------------------------------------------------------------------------
  // t3's MCP tools (step 3)

  #t3Extension(catalog: T3Catalog) {
    return t3McpExtension(catalog, {
      store: this.#approvals,
      mode: () => runtimeModeOf(this.#meta()?.runtimeMode),
      interaction: () => interactionModeOf(this.#meta()?.interactionMode),
      turn: () => this.#turns.liveTurn(),
      credential: () => this.ctx.storage.kv.get<T3McpCredential>(T3_MCP_KEY)?.providerSessionId,
      instructions: () => this.ctx.storage.kv.get<T3McpCredential>(T3_MCP_KEY)?.instructions,
      call: (tool, args) => this.#t3.callTool(tool, args),
    });
  }

  /** Whether this instance reported t3's catalog to the Environment (the panel's t3-code card). */
  #t3Noted = false;

  /**
   * The panel's t3-code card lists t3's tools as this thread was offered them, when it listed them (the Environment keeps
   * the latest listing); a failure only leaves the card older.
   */
  #noteT3Tools(catalog: T3Catalog, listedAt: number): void {
    this.#t3Noted = true;
    this.ctx.waitUntil(
      environmentStub(this.env.ENVIRONMENT)
        .noteT3Tools(t3ListingOf(catalog, listedAt))
        .then(
          () => undefined,
          () => undefined,
        ),
    );
  }

  /**
   * Keeps the credential t3 issued for this provider session (none: the tools are unavailable), and when it changed
   * lists t3's tools with it and installs the extension again if the catalog changed. Never fails the command.
   */
  async #takeT3Mcp(credential: T3McpCredential | undefined): Promise<void> {
    const kv = this.ctx.storage.kv;
    if (credential === undefined) {
      kv.delete(T3_MCP_KEY);
      return;
    }
    const before = kv.get<T3McpCredential>(T3_MCP_KEY);
    kv.put(T3_MCP_KEY, credential);
    const kept = kv.get<T3Catalog>(T3_CATALOG_KEY);
    if (before?.authorization === credential.authorization && kept !== undefined) {
      // A catalog listed before this instance (or before the panel's card existed) is reported once per instance.
      if (!this.#t3Noted) this.#noteT3Tools(kept, kv.get<number>(T3_LISTED_AT_KEY) ?? 0);
      return;
    }
    try {
      const listed = await this.#t3.listTools();
      if (listed === undefined) return;
      const catalog = catalogOf(listed);
      const listedAt = Date.now();
      kv.put(T3_LISTED_AT_KEY, listedAt);
      this.#noteT3Tools(catalog, listedAt);
      if (kv.get<T3Catalog>(T3_CATALOG_KEY)?.hash === catalog.hash) return;
      kv.put(T3_CATALOG_KEY, catalog);
      this.#registryWriter.install(this.#t3Extension(catalog));
      // tool_search's deferral wraps name every other tool: t3's changed.
      this.#installHarness(kv.get<ResolvedHarness>(HARNESS_KEY) ?? resolveHarness(EMPTY_HARNESS));
      console.log(
        JSON.stringify({
          t3flare: "t3-mcp-catalog",
          tools: catalog.tools.length,
          left: catalog.left.length,
          hash: catalog.hash,
        }),
      );
    } catch (error) {
      console.warn(JSON.stringify({ t3flare: "t3-mcp-catalog-failed", error: String(error) }));
    }
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Harness settings (ADR-0026): code mode, tool search and the offered tools, taken at a turn's start

  /**
   * Where `web_search` searches now: the endpoint and model `searchChoice` picks, with the endpoint's key asked for at use
   * time as a turn's is. Or why it cannot search.
   */
  async #searchTarget(setting: string): Promise<SearchTarget | { readonly error: string }> {
    const choice = searchChoice(setting, this.#endpoints.current());
    if ("error" in choice) return choice;
    const { endpoint, model, slug } = choice;
    if (endpoint.auth === "none")
      return { baseUrl: endpoint.baseUrl, headers: endpoint.headers, apiKey: NO_KEY, slug, modelId: model.id };
    const credential = await this.#endpoints.credential(endpoint);
    if (credential.apiKey === null) return { error: credentialFailure(endpoint, credential).message };
    return { baseUrl: endpoint.baseUrl, headers: endpoint.headers, apiKey: credential.apiKey, slug, modelId: model.id };
  }

  /** The limit on one image of the API the turn runs on (its provider, kept at the turn's start; `perImageBase64Of`). */
  #turnPerImageBase64(): number | undefined {
    const provider = this.ctx.storage.kv.get<string>(TURN_PROVIDER_KEY);
    return perImageBase64Of(provider === undefined ? undefined : this.#endpoints.endpoint(provider)?.api);
  }

  /**
   * Installs (or removes) the switchable extensions (web, SPI-1054; todo, SPI-1055; context, SPI-1056), then code mode and tool search, as `harness` says:
   * code mode's namespaces and tool search's deferral cover the tools installed before them. pi-durable applies it from
   * the next phase.
   */
  #installHarness(harness: ResolvedHarness): void {
    const registry = this.#registryWriter;
    const tools = resolvedToolsOf(harness);
    const namespaces: Array<CodemodeNamespace> = [];
    // SPI-1362: what the model is shown of every tool's result; the tools that size their text to it are built with it.
    const output = toolOutputLimits(extensionOf(harness, TOOL_OUTPUT_EXTENSION).settings);
    const web = extensionOf(harness, WEB_EXTENSION);
    if (web.enabled) {
      const searchModel = String(web.settings.searchModel);
      registry.install(
        webExtension({
          limits: webLimits(web.settings),
          output,
          ...(tools.tools.web_search !== "hidden"
            ? { search: { resolve: () => this.#searchTarget(searchModel) } }
            : {}),
        }),
      );
      namespaces.push(WEB_NAMESPACE);
    } else {
      registry.uninstall({ name: WEB_EXTENSION });
    }
    // The owner's own question tools may come from an MCP server instead.
    if (extensionOf(harness, ASK_USER_EXTENSION).enabled)
      registry.install(askUser({ store: this.#questions, turn: () => this.#turns.liveTurn() }));
    else registry.uninstall({ name: ASK_USER_EXTENSION });
    if (extensionOf(harness, TODO_EXTENSION).enabled) registry.install(todoExtension(() => this.#opening));
    else registry.uninstall({ name: TODO_EXTENSION });
    // SPI-1147: the Repo skills' listing, frozen per context window.
    if (extensionOf(harness, SKILLS_EXTENSION).enabled) registry.install(skillsExtension());
    else registry.uninstall({ name: SKILLS_EXTENSION });
    const termctrl = extensionOf(harness, TERMCTRL_EXTENSION);
    if (termctrl.enabled) {
      const host = this.#termctrlHost(output);
      registry.install(
        termctrlExtension(() => this.#opening, {
          host,
          used: () => this.ctx.storage.kv.get(TERMCTRL_USED_KEY) === true,
        }),
      );
      namespaces.push(TERMCTRL_NAMESPACE);
    } else {
      registry.uninstall({ name: TERMCTRL_EXTENSION });
    }
    // The file tools within the Tool output limit; installed again in place, as codingTools is below.
    registry.install(fileTools(() => this.#files(), output));
    // `bash`'s `background` while Terminals are on (SPI-1388: always offered then); installed again in place, so the
    // permissions' wraps stay outside it.
    registry.install(
      codingTools(termctrl.enabled ? { jobs: backgroundJobs(this.#termctrlHost(output)), output } : { output }),
    );
    const guardian = extensionOf(harness, GUARDIAN_EXTENSION);
    if (guardian.enabled) {
      registry.install(
        guardianExtension(
          {
            harness: () => this.#opening,
            trustUser: () => (this.#meta()?.linked ?? null) === null,
            toToolPath: (text) => toToolPath(text, this.#meta()?.workspaceId ?? null),
            readOnly: (name) => this.#readOnlyTool(name),
            sessionId: () => this.ctx.id.name ?? this.ctx.id.toString(),
            model: (setting) => modelSettingSlug(setting, this.#endpoints.current()),
          },
          guardianSettings(guardian.settings),
        ),
      );
    } else {
      registry.uninstall({ name: GUARDIAN_EXTENSION });
    }
    const advisor = extensionOf(harness, ADVISOR_EXTENSION);
    if (advisor.enabled) {
      const settings = advisorSettings(advisor.settings);
      if (this.#advisor === undefined)
        this.#advisor = new AdvisorObserver(() => this.#opening, this.ctx.storage.kv, settings);
      else this.#advisor.configure(settings);
      registry.install(advisorExtension(this.#advisor));
    } else {
      registry.uninstall({ name: ADVISOR_EXTENSION });
    }
    const contextManagement = extensionOf(harness, CONTEXT_EXTENSION);
    if (contextManagement.enabled) {
      registry.install(
        contextExtension(() => this.#opening, {
          rolloverOnCompaction: contextManagement.settings.rolloverOnCompaction !== false,
          output,
        }),
      );
      namespaces.push(CONTEXT_NAMESPACE);
    } else {
      registry.uninstall({ name: CONTEXT_EXTENSION });
    }
    const sandbox = this.env.CODEMODE_SANDBOX;
    const sessionName = this.ctx.id.name ?? this.ctx.id.toString();
    if (harness.codemode.enabled && sandbox !== undefined) {
      const view = this.#mcpBuild();
      registry.install(
        codemodeExtension(remoteSandbox(sandbox, sessionName, harness.codemode.interruptBudget), {
          inlineBudget: harness.codemode.inlineBudget,
          namespaces: [...namespaces, ...(view === undefined ? [] : mcpNamespaces(view))],
        }),
      );
    } else {
      registry.uninstall({ name: "codemode" });
    }
    if (harness.toolSearch.enabled) registry.install(toolSearchExtension());
    else registry.uninstall({ name: "tool-search" });
    // Every tool's Exposure: a built-in tool's and t3's from the settings, an MCP server's from its own registration.
    // A hidden tool of an extension still installed (a coding tool, one of several) is callable by no one.
    const catalog = this.ctx.storage.kv.get<T3Catalog>(T3_CATALOG_KEY);
    const chosen = registry
      .snapshot()
      .tools()
      .flatMap(({ extension, tool }) => {
        if (extension.name === "tool-search") return [];
        if (extension.name === T3_EXTENSION)
          return [{ name: tool.name, exposure: t3RegisteredExposure(tools.t3, catalog, tool.name) }];
        const own = ownEntry(tools.tools, tool.name);
        return [own === undefined ? { name: tool.name } : { name: tool.name, exposure: own }];
      });
    registry.install(
      offeredToolsExtension(chosen, {
        toolSearch: harness.toolSearch.enabled,
        codemode: harness.codemode.enabled && sandbox !== undefined,
      }),
    );
    // Every tool but code mode's (pi-durable's own limits) within the Tool output limit (SPI-1362).
    registry.install(
      toolOutputExtension(
        registry
          .snapshot()
          .tools()
          .flatMap(({ tool }) => (tool.name === "codemode" ? [] : [tool.name])),
        output,
      ),
    );
  }

  /**
   * Whether a tool only reads (the Guardian's annotation step, SPI-1058): an MCP tool by its class (its hint, or the
   * owner's override in the panel), one of t3's by its `readOnlyHint`; undefined for any other.
   */
  #readOnlyTool(name: string): boolean | undefined {
    for (const server of this.#mcpBuild()?.servers ?? []) {
      const tool = server.tools.find((candidate) => candidate.name === name);
      if (tool !== undefined) return tool.class === "read";
    }
    const t3 = this.ctx.storage.kv.get<T3Catalog>(T3_CATALOG_KEY)?.tools.find((tool) => t3ToolName(tool.name) === name);
    return t3 === undefined ? undefined : t3.annotations?.readOnlyHint === true;
  }

  /** The agent's Terminals in the thread's Workspace (SPI-1057), owned by this Session. */
  #termctrlHost(output: ToolOutputLimits): TermctrlHost {
    const sessionName = this.ctx.id.name ?? this.ctx.id.toString();
    return {
      owner: () => sessionName,
      output: () => output,
      toToolPath: (text) => toToolPath(text, this.#meta()?.workspaceId ?? null),
      call: async <R extends AgentTerminalRequest>(request: R): Promise<AgentTerminalResult<R["op"]>> => {
        const id = this.#meta()?.workspaceId;
        if (id === undefined || id === null)
          return { ok: false, error: "This thread has no Workspace, so it has no container to run a Terminal in." };
        // SAFETY: the stub's RPC typing drops `agentTerminal`'s type parameter (its answer is the union of every op's);
        // the Workspace DO's own signature ties the answer to `request.op`.
        const answer = (await this.env.WORKSPACES.get(this.env.WORKSPACES.idFromName(id)).agentTerminal(
          request,
        )) as AgentTerminalResult<R["op"]>;
        if (request.op === "start" && answer.ok) this.ctx.storage.kv.put(TERMCTRL_USED_KEY, true);
        return answer;
      },
    };
  }

  // MCP tools (ADR-0028)

  #mcpExtension(view: McpView) {
    const gatewayNames = new Set(
      view.servers.filter((server) => server.kind === "gateway").map((server) => server.name),
    );
    return mcpExtension(view, {
      store: this.#approvals,
      mode: () => runtimeModeOf(this.#meta()?.runtimeMode),
      interaction: () => interactionModeOf(this.#meta()?.interactionMode),
      turn: () => this.#turns.liveTurn(),
      // The thread it was opened with (plan D3): the Environment derives everything else about the caller itself.
      call: ({ callId, ...input }) => {
        if (gatewayNames.has(input.server)) {
          const target = this.ctx.storage.kv
            .get<T3McpCredential>(T3_MCP_KEY)
            ?.gatewayServers?.find((server) => server.name === input.server);
          if (target === undefined) {
            return Promise.resolve({
              kind: "unavailable" as const,
              message: `MCP server "${input.server}" is no longer enabled for this thread.`,
              mayHaveRun: false,
            });
          }
          return this.#gatewayMcp.callTool(target, input.tool, input.args);
        }
        return environmentStub(this.env.ENVIRONMENT).mcpCall({
          ...input,
          thread: this.#meta()?.threadId ?? "",
          ...(callId === undefined ? {} : { stopId: this.#mcpStopId(callId) }),
        });
      },
      // A Stop of a Settings server call (plan D9): the Environment withdraws the Open change the call holds.
      stop: (callId) =>
        void environmentStub(this.env.ENVIRONMENT)
          .cancelAsk({ askId: this.#mcpStopId(callId) })
          .catch(() => undefined),
      asker: (callId, signal) => this.#mcpQuestions.asker(this.#turns.liveTurn(), callId, signal),
    });
  }

  /** The Environment's id for one MCP call of this Session: unique across the Sessions it serves. */
  #mcpStopId(callId: string): string {
    return `session:${this.ctx.id.toString()}:${callId}`;
  }

  /** The MCP view the Session last installed, from its chunks. */
  #mcpBuild(): McpView | undefined {
    const kv = this.ctx.storage.kv;
    const meta = kv.get<{ readonly version: string; readonly chunks: number }>(MCP_BUILD_KEY);
    if (meta === undefined) return undefined;
    let text = "";
    for (let index = 0; index < meta.chunks; index++) text += kv.get<string>(`${MCP_BUILD_KEY}:${index}`) ?? "";
    try {
      return JSON.parse(text) as McpView;
    } catch {
      return undefined;
    }
  }

  /**
   * The Environment's MCP view at a turn's start: a new version is kept and installed (with code mode's namespaces and
   * tool search's deferral, once: a positional tools entry), never mid-turn. Waits at most `readMs`, the turn's settings
   * read wait (SPI-1314); never fails the turn.
   */
  async #takeMcp(readMs: number): Promise<void> {
    try {
      const hostView = await readWithin(environmentStub(this.env.ENVIRONMENT).mcpView(), readMs);
      const gatewayConfigured = this.ctx.storage.kv.get<T3McpCredential>(T3_MCP_KEY)?.gatewayServers ?? [];
      if (hostView === undefined && gatewayConfigured.length === 0) {
        return console.warn(JSON.stringify({ t3flare: "mcp-view-timeout" }));
      }
      const previous = this.#mcpBuild();
      // Preserve previously installed host servers (`settings` and direct relay servers) when `mcpView()` times out so
      // a transient timeout never drops them or allows a same-named gateway server to shadow them.
      const hostServers = hostView?.servers ?? (previous?.servers ?? []).filter((server) => server.kind !== "gateway");
      const hostVersion = hostView?.version ?? previous?.version.split("|gw:")[0] ?? "none";
      const blockedNames = new Set([...RESERVED_SERVER_NAMES, ...hostServers.map((server) => server.name)]);
      const previousGatewayByName = new Map(
        (previous?.servers ?? []).filter((server) => server.kind === "gateway").map((server) => [server.name, server]),
      );
      const pendingGateway = gatewayConfigured.filter((server) => !blockedNames.has(server.name));
      const gatewayViews: Array<McpView["servers"][number]> =
        pendingGateway.length === 0
          ? []
          : await Promise.all(
              pendingGateway.map(async (server): Promise<McpView["servers"][number]> => {
                const listed = await readWithin(
                  this.#gatewayMcp.listServer(server).catch(() => undefined),
                  readMs,
                );
                if (listed !== undefined) return listed;
                const prior = previousGatewayByName.get(server.name);
                if (prior !== undefined && prior.tools.length > 0) return { ...prior, state: "stale" };
                return {
                  name: server.name,
                  kind: "gateway",
                  state: "unavailable",
                  listedAt: null,
                  exposure: "deferred",
                  tools: [],
                };
              }),
            );
      const version =
        gatewayViews.length === 0 ? hostVersion : `${hostVersion}|gw:${await gatewayServersVersion(gatewayViews)}`;
      const view: McpView = {
        version,
        servers: [...hostServers, ...gatewayViews],
      };
      const kv = this.ctx.storage.kv;
      if (kv.get<{ version: string }>(MCP_BUILD_KEY)?.version === view.version) return;
      const text = JSON.stringify(view);
      const chunks = Math.max(1, Math.ceil(text.length / MCP_CHUNK_CHARS));
      for (let index = 0; index < chunks; index++)
        kv.put(`${MCP_BUILD_KEY}:${index}`, text.slice(index * MCP_CHUNK_CHARS, (index + 1) * MCP_CHUNK_CHARS));
      kv.put(MCP_BUILD_KEY, { version: view.version, chunks });
      this.#registryWriter.install(this.#mcpExtension(view));
      this.#installHarness(kv.get<ResolvedHarness>(HARNESS_KEY) ?? resolveHarness(EMPTY_HARNESS));
      console.log(
        JSON.stringify({
          t3flare: "mcp-view",
          version: view.version,
          servers: view.servers.map((server) => [server.name, server.tools.length, server.state]),
        }),
      );
    } catch (error) {
      console.warn(JSON.stringify({ t3flare: "mcp-view-failed", error: String(error) }));
    }
  }

  /**
   * The Environment's harness settings at a turn's start: a new revision is kept and installed (applies to this turn's
   * next phase, never one under way). Waits at most `readMs`, the turn's settings read wait (SPI-1314); on failure the
   * Session keeps what it has. Never fails the turn.
   */
  async #takeHarness(readMs: number): Promise<void> {
    try {
      const resolved = await readWithin(environmentStub(this.env.ENVIRONMENT).harnessSettings({}), readMs);
      if (resolved === undefined) return console.warn(JSON.stringify({ t3flare: "harness-settings-timeout" }));
      if (this.ctx.storage.kv.get<ResolvedHarness>(HARNESS_KEY)?.revision === resolved.revision) return;
      this.ctx.storage.kv.put(HARNESS_KEY, resolved);
      this.#installHarness(resolved);
      console.log(JSON.stringify({ t3flare: "harness-settings", revision: resolved.revision }));
    } catch (error) {
      console.warn(JSON.stringify({ t3flare: "harness-settings-failed", error: String(error) }));
    }
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Storage helpers

  #meta(): Meta | undefined {
    return this.ctx.storage.kv.get<Meta>(META_KEY);
  }

  /** The Workspace DO of the thread's Workspace, also computer's `ComputerWorkspaceStub`; undefined without one. */
  #workspaceStub(): DurableObjectStub<WorkspaceDO> | undefined {
    const id = this.#meta()?.workspaceId;
    if (id === undefined || id === null) return undefined;
    return this.env.WORKSPACES.get(this.env.WORKSPACES.idFromName(id));
  }

  /** The thread's Workspace DO as a taker of the Environment skill set (SPI-1148); undefined without one. */
  #skillsTaker(): SkillsTaker | undefined {
    const id = this.#meta()?.workspaceId;
    if (id === undefined || id === null) return undefined;
    // An older Workspace DO rejects `takeEnvironmentSkills`, which is logged.
    return this.env.WORKSPACES.get(this.env.WORKSPACES.idFromName(id));
  }

  /** The agent's environment: its Workspace's files and commands, in `cwd` (the repo by default). */
  #envAt(cwd: string | undefined): ComputerExecutionEnv | undefined {
    const workspace = this.#workspaceStub();
    const id = this.#meta()?.workspaceId;
    if (workspace === undefined || id === undefined || id === null) return undefined;
    const threadId = this.#meta()?.threadId;
    return new ComputerExecutionEnv({
      workspace,
      id: `computer:${id}`,
      cwd: cwd ?? REPO_ROOT,
      reachContainer: true,
      // G11: the thread its commands belong to, as stock t3 launches agents with it (`AGENT_THREAD_ENV`): t3's port
      // discovery attributes a server the agent starts to its thread by it.
      containerEnv: threadId === undefined ? COMMAND_ENV : { ...COMMAND_ENV, T3CODE_THREAD_ID: threadId },
      // What a command cut off before it started waited for: the Global mise config's install (SPI-1150).
      startingNote: async () => (await workspace.containerStartingNote()) ?? undefined,
      ledger: {
        started: (execId) => this.#execs.started(execId),
        ended: (execId) => this.#execs.ended(execId),
        stopped: (execId) => {
          // Not awaited by the command's caller; a kill that does not finish is tried again from the alarm.
          void this.#execs
            .stopped(execId, KILL_BOUND_MS)
            .then(() => this.#arm())
            .catch(() => undefined);
        },
      },
    });
  }

  /** Kills the processes of `execIds` in the thread's Workspace Container (`WorkspaceDO.killExecs`). */
  async #killExecs(execIds: ReadonlyArray<string>): Promise<{ readonly survivors: number }> {
    const id = this.#meta()?.workspaceId;
    if (id === undefined || id === null) return { survivors: 0 };
    const workspace = this.env.WORKSPACES.get(this.env.WORKSPACES.idFromName(id));
    const answer = await workspace.killExecs(execIds);
    console.log(JSON.stringify({ t3flare: "kill-execs", count: execIds.length, ...answer }));
    return answer;
  }

  #files(): ComputerFiles | undefined {
    const workspace = this.#workspaceStub();
    return workspace === undefined ? undefined : new ComputerFiles(workspace, { reachContainer: true });
  }

  /**
   * The conversation the Session runs: the Harness's root (made with `model` when absent), or the one a rollback or a
   * fork moved it to (G6).
   */
  async #conversation(model?: ModelRef, thinking?: ThinkingLevel | null): Promise<Conversation> {
    const harness = await this.#opening;
    const moved = this.ctx.storage.kv.get<number>(CONVERSATION_KEY);
    if (moved !== undefined) {
      const conversation = await harness.conversation(conversationIdOf(moved), context);
      if (conversation !== undefined) return conversation;
      console.error(JSON.stringify({ t3flare: "session-conversation-missing", conversation: moved }));
    }
    return harness.root(
      context,
      model === undefined ? undefined : { agent: { model, thinkingLevel: thinking ?? null } },
    );
  }

  /** Runs `next` from now on (G6): the watch of the previous one ends, and the next push reads `next`. */
  async #moveTo(next: Conversation): Promise<void> {
    this.ctx.storage.kv.put(CONVERSATION_KEY, Number(next.id));
    const watch = this.#watchHandle;
    this.#watchHandle = undefined;
    this.#lastView = undefined;
    await watch?.stop();
  }

  // -------------------------------------------------------------------------------------------------------------------
  // The one alarm

  /** Arms the alarm for a due push (now), else the earliest of: heartbeat (a turn live), each live turn's Turn limit, a push retry. */
  async #arm(): Promise<void> {
    if (this.#destroyed) return;
    const now = Date.now();
    const live = this.#turns.live();
    const candidates: Array<number> = [];
    if (live.length > 0) {
      candidates.push(now + Math.min(HEARTBEAT_MS, LIVENESS_PUSH_MS));
      // Each turn by the Turn limit it started with (SPI-1315): a lowered setting reaches only the next turn.
      candidates.push(...turnLimitAlarms(live, this.env.T3FLARE_TURN_DEADLINE_MS));
    }
    const retry = this.ctx.storage.kv.get<number>(RETRY_KEY);
    if (retry !== undefined) candidates.push(retry);
    if (this.#execs.retryDue()) candidates.push(now + KILL_RETRY_MS);
    const { at, housekeepingAt } = nextAlarm(now, { pushDue: this.#pushDue, candidates });
    this.#housekeepingAt = housekeepingAt;
    if (at === null) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    await this.ctx.storage.setAlarm(at);
  }

  override async alarm(): Promise<void> {
    const harness = await this.#opening;
    const now = Date.now();
    const work = alarmWork(now, { pushDue: this.#pushDue, housekeepingAt: this.#housekeepingAt });
    let push = work.push;
    // A failed housekeeping still lets a due push leave; its error is rethrown after, so the platform retries the alarm.
    let failed: { readonly error: unknown } | undefined;
    if (work.housekeeping) {
      try {
        if (await this.#housekeeping(harness, now)) {
          this.#dirty = true;
          push = true;
        }
      } catch (error) {
        failed = { error };
      }
    }
    // From inside the alarm, this request: see `alarmPlan.ts`. A Session destroyed meanwhile sends nothing.
    if (push && !this.#destroyed) {
      // Cleared only now, so a housekeeping failure (the platform retries the alarm) cannot lose a due push.
      this.#pushDue = false;
      this.#pushing = this.#pushing.then(() => this.#push()).catch(() => undefined);
      await this.#pushing;
    }
    if (failed !== undefined) throw failed.error;
    await this.#arm();
  }

  /** The alarm's housekeeping: resume, Turn limits, kill retries, the watch. Whether a push is due (retry, liveness). */
  async #housekeeping(harness: Harness, now: number): Promise<boolean> {
    this.#noteDiagnostic("alarms");
    harness.resume();
    // Each live turn past its own Turn limit ends (the reason keeps its wire name, `turn_deadline`).
    for (const providerTurnId of turnsPastLimit(this.#turns.live(), now, this.env.T3FLARE_TURN_DEADLINE_MS)) {
      console.warn(JSON.stringify({ t3flare: "turn-limit", providerTurnId }));
      await this.#abortTurn(providerTurnId, "turn_deadline");
    }
    if (this.#execs.retryDue()) await this.#execs.retry(KILL_BOUND_MS);
    const live = this.#turns.busy();
    if (live) void this.#watch();
    const lastPush = this.ctx.storage.kv.get<number>(LAST_PUSH_KEY) ?? 0;
    return (
      this.ctx.storage.kv.get<number>(RETRY_KEY) !== undefined || (live && now - lastPush >= LIVENESS_PUSH_MS - 5_000)
    );
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Commands (RPC from the Environment's adapter)

  async open(input: OpenInput): Promise<OpenAnswer> {
    const meta = this.#meta();
    const epoch = meta?.epoch ?? crypto.randomUUID();
    this.ctx.storage.kv.put(META_KEY, {
      threadId: input.threadId,
      workspaceId: input.workspaceId,
      runtimeMode: input.runtimeMode,
      interactionMode: interactionModeOf(input.interactionMode),
      linked: input.linked ?? null,
      epoch,
    } satisfies Meta);
    await this.#takeT3Mcp(input.t3Mcp);
    const conversation = await this.#conversation(input.model, input.thinking);
    // The agent works in its Workspace's repo (t3's `/w/<id>`), or a folder in it (a scratch thread's), or nowhere without one.
    const cwd =
      input.cwd !== undefined &&
      (input.cwd === REPO_ROOT || (input.cwd.startsWith(`${REPO_ROOT}/`) && !input.cwd.split("/").includes("..")))
        ? input.cwd
        : REPO_ROOT;
    if (input.workspaceId !== null) await conversation.configure({ cwd }, context);
    // SPI-1377: the live turns only; the adapter reads `busy`, and a snapshot or a push names what else it needs.
    const turns = this.#turns.withModels(Object.fromEntries(this.#turns.live()));
    return { epoch, busy: this.#turns.busy(), turns };
  }

  async submitTurn(input: SubmitTurnInput): Promise<{ readonly submissionId: string }> {
    const existing = this.#turns.get(input.providerTurnId);
    if (existing !== undefined) return { submissionId: existing.submissionId };
    const meta = this.#meta();
    if (meta !== undefined) {
      this.ctx.storage.kv.put(META_KEY, {
        ...meta,
        runtimeMode: input.runtimeMode,
        interactionMode: interactionModeOf(input.interactionMode),
        linked: input.linked ?? meta.linked ?? null,
      } satisfies Meta);
    }
    await this.#takeT3Mcp(input.t3Mcp);
    // SPI-1314: the settings read wait (`SETTINGS_READ_MS`, SPI-1387) bounds each read of the newest settings below.
    const readMs = SETTINGS_READ_MS;
    await this.#takeHarness(readMs);
    await this.#endpoints.take(readMs);
    // SPI-1148: the turn's Environment skill set, in the Workspace before the agent runs (bounded; never fails the turn).
    await takeSkillsForTurn(input.environmentSkillsHash, this.#skillsTaker());
    await this.#takeMcp(readMs);
    const conversation = await this.#conversation(input.model, input.thinking);
    await conversation.configure({ model: input.model, thinkingLevel: input.thinking ?? null }, context);
    // SPI-1164: kept in storage, so a sign-out of this endpoint stops the turn even after a restart of either object.
    noteTurnProvider(this.ctx.storage.kv, input.model.provider);
    const startedAt = Date.now();
    // Recorded with a placeholder before the submit, so the alarm armed below covers it if the process dies after it.
    // SPI-1315: the Turn limit the start carried, kept with the turn, so a setting changed while it runs never moves it.
    this.#turns.put(input.providerTurnId, turnRecord(input, startedAt, this.env.T3FLARE_TURN_DEADLINE_MS));
    await this.#arm();
    const submission = await conversation.submit(
      {
        type: "input",
        content: userContent(input.text, input.images),
        requestId: input.providerTurnId,
        whenBusy: "followUp",
      },
      context,
    );
    this.#turns.update(input.providerTurnId, (turn) => ({ ...turn, submissionId: String(submission.id) }));
    void this.#watch();
    this.#schedulePush(0);
    return { submissionId: String(submission.id) };
  }

  async steer(input: SteerInput): Promise<{ readonly submissionId: string }> {
    const turn = this.#turns.get(input.providerTurnId);
    if (turn === undefined || !isLiveTurn(turn)) throw new Error(`t3flare: turn ${input.providerTurnId} is not live`);
    const conversation = await this.#conversation();
    const submission = await conversation.submit(
      // Only into a run in progress: a steer that finds the Session idle is refused, never a run t3 did not start.
      {
        type: "input",
        content: userContent(input.text, input.images),
        requestId: input.key,
        whenBusy: "steer",
        whenIdle: "reject",
      },
      context,
    );
    this.#turns.update(input.providerTurnId, (turn) => ({
      ...turn,
      steers: [...(turn.steers ?? []), String(submission.id)],
    }));
    this.#schedulePush(0);
    return { submissionId: String(submission.id) };
  }

  async abort(input: AbortInput): Promise<{ readonly aborted: boolean }> {
    const named = input.providerTurnId === undefined ? undefined : this.#turns.get(input.providerTurnId);
    const targets =
      input.all === true
        ? this.#turns.live().map(([id]) => id)
        : input.providerTurnId !== undefined && named !== undefined && isLiveTurn(named)
          ? [input.providerTurnId]
          : [];
    for (const id of targets) await this.#abortTurn(id, input.reason);
    this.#schedulePush(0);
    return { aborted: targets.length > 0 };
  }

  /**
   * SPI-1164: a sign-in endpoint was signed out (the Environment's panel): any access token this Session holds for it is
   * dropped, so nothing more is sent with it, and when its turns run on that endpoint (as its storage says) its live
   * turns stop (`signed_out`).
   */
  async endpointSignedOut(input: {
    readonly endpointId: string;
  }): Promise<{ readonly dropped: boolean; readonly stopped: boolean }> {
    const endpointId = String(input.endpointId);
    const dropped = this.#endpoints.drop(endpointId);
    const stopped = runsOn(this.ctx.storage.kv, endpointId)
      ? (await this.abort({ all: true, reason: "signed_out" })).aborted
      : false;
    console.log(JSON.stringify({ t3flare: "endpoint-signed-out", endpoint: endpointId, dropped, stopped }));
    return { dropped, stopped };
  }

  async #abortTurn(providerTurnId: string, reason: string): Promise<void> {
    const harness = await this.#opening;
    const turn = this.#turns.get(providerTurnId);
    if (turn === undefined) return;
    const record =
      turn.submissionId === "" ? undefined : await harness.submission(submissionIdOf(turn.submissionId), context);
    const status = record === undefined ? undefined : (await record.status(context)).status;
    if (record !== undefined && status === "queued") await record.abort(context);
    else if (status === "placed") {
      await (await this.#conversation()).abort(context);
      // The run's calls are aborted: their commands' processes are killed before the Stop returns (bounded).
      await this.#execs.killAll(KILL_BOUND_MS);
      await this.#arm();
    }
    this.#turns.update(providerTurnId, (turn) =>
      isLiveTurn(turn) ? { ...turn, status: "aborted", reason, settledAt: Date.now() } : undefined,
    );
    this.#dropAbandonedApprovals();
  }

  /** Answers a pending approval (the waiting call runs or returns the decline) or question (step 3: its answer is the result). */
  answer(input: AnswerInput): Promise<{ readonly applied: boolean }> {
    if (this.#mcpQuestions.has(input.requestId)) {
      const applied = this.#mcpQuestions.answer(input);
      // The decision only: an MCP form's answers are never logged or kept (SPI-1079).
      console.log(
        JSON.stringify({
          t3flare: "mcp-question-answer",
          requestId: input.requestId,
          decision: input.decision,
          answered: input.answers !== undefined,
          applied,
        }),
      );
      return Promise.resolve({ applied });
    }
    if (this.#questions.pending().some((question) => question.requestId === input.requestId)) {
      const given = Object.values(input.answers ?? {})
        .map(answerText)
        .find((text) => text !== undefined && text.trim() !== "");
      const text =
        given ??
        (input.decision === "decline" || input.decision === "cancel"
          ? "(no answer: the owner dismissed the question)"
          : "(no answer)");
      const applied = this.#questions.answer(input.requestId, text);
      console.log(JSON.stringify({ t3flare: "question-answer", requestId: input.requestId, applied }));
      return Promise.resolve({ applied });
    }
    const applied = this.#approvals.answer(input.requestId, input.decision, input.feedback);
    console.log(
      JSON.stringify({ t3flare: "approval-answer", requestId: input.requestId, decision: input.decision, applied }),
    );
    return Promise.resolve({ applied });
  }

  /**
   * With `turns` (the adapter's open turns, on a gap or a silent turn; SPI-1377): the live turns and those of `turns` the
   * Session still has, and every entry from the oldest one's input entry, or the last entry when none was placed. Its
   * size follows the turns the adapter has open, never the thread's length.
   *
   * Without (a diagnostic's read): every turn, and every entry after `fromEntry` (all of them for `{}`), unpaged. Its
   * size grows with the thread, each tool result up to `TOOL_OUTPUT_BYTES`: past the 32 MiB an RPC carries
   * (`RPC_MESSAGE_BYTES`) it fails.
   */
  async snapshot(input: SnapshotInput = {}): Promise<SessionState> {
    await this.#refreshTurns();
    const asked = input.turns;
    if (asked === undefined) {
      const fromEntry = input.fromEntry === undefined ? undefined : Number(input.fromEntry) + 1;
      return this.#state(fromEntry, Number.POSITIVE_INFINITY, (turns) => turns);
    }
    return this.#state("open", Number.POSITIVE_INFINITY, (turns) => snapshotTurns(turns, asked));
  }

  /**
   * SPI-996: the owner's likely next message after `providerTurnId` answered (t3's labs flag; the adapter asks only then),
   * predicted by a small model from the turn's request and final answer; "" when there is none. Outside the turn's
   * usage-limit records: its own models, its own fetch.
   */
  async suggestPrompt(input: { readonly providerTurnId: string }): Promise<{ readonly text: string }> {
    const turn = this.#turns.get(input.providerTurnId);
    if (turn?.status !== "answered" || turn.inputEntry === undefined) return { text: "" };
    if (this.#turns.busy()) return { text: "" };
    const conversation = await this.#conversation();
    const textOf = (entry: EntryRecord): { readonly role: string; readonly text: string } => {
      const pushed = pushedEntry(entry, null);
      return {
        role: pushed.role,
        text: pushed.content
          .flatMap((block) => (block.type === "text" && typeof block.text === "string" ? [block.text] : []))
          .join(""),
      };
    };
    const first = (
      await conversation.entries({ minEntryId: entryIdOf(turn.inputEntry), order: "ascending" }, 1, undefined, context)
    ).items[0];
    const user = first === undefined ? "" : textOf(first);
    // Paged back from the newest entry until the turn's last assistant text (SPI-1366): any number of tool entries.
    const answer = await newestMatch(
      async (cursor: Cursor | undefined) => {
        const read = await conversation.entries(
          { minEntryId: entryIdOf(turn.inputEntry!), order: "descending" },
          20,
          cursor,
          context,
        );
        return { items: read.items.map(textOf), next: read.next };
      },
      (entry) => entry.role === "assistant" && entry.text.trim() !== "",
    );
    if (user === "" || user.role !== "user" || answer === undefined) return { text: "" };
    const models = this.#endpoints.sideModels();
    const ref = suggestionModelOf(this.#endpoints.current());
    const model = ref === undefined ? undefined : models.getModel(ref.provider, ref.modelId);
    if (model === undefined) return { text: "" };
    const text = await suggestPrompt(models, model, user.text, answer.text);
    console.log(JSON.stringify({ t3flare: "prompt-suggestion", suggested: text !== "" }));
    return { text };
  }

  /** A test's fault (the inverse guard's check): forgets every turn, as a Session that lost its state would. */
  async dropTurns(): Promise<{ readonly dropped: number }> {
    const dropped = this.#turns.clear();
    await (await this.#conversation()).abort(context);
    await this.#arm();
    return { dropped };
  }

  /**
   * G6 (SPI-987): t3's checkpoint rollback. Refused while a turn is live (t3 refuses it too). The conversation goes back to
   * just before the first dropped turn the Session placed: a fork at the entry before it (its documents, code mode's
   * `store` among them, as they were there), or a fresh conversation at the thread's start. The old conversation is
   * aborted and kept as history; the dropped turns, their model records and any request they left are forgotten. A
   * repeated call finds nothing to drop and changes nothing.
   */
  async rollback(input: RollbackInput): Promise<RollbackAnswer> {
    await this.#refreshTurns();
    if (this.#turns.busy()) throw new Error("t3flare: a turn is running; roll back after it ends");
    const turns = this.#turns.all();
    const harness = await this.#opening;
    const { boundary, drop } = rollbackPlan(turns, input.dropTurns);
    let conversation = await this.#conversation();
    if (boundary !== undefined) {
      const next = await rewind(harness, conversation, boundary, context);
      await conversation.abort(context);
      await this.#moveTo(next);
      conversation = next;
    }
    if (drop.size > 0) this.#turns.drop(drop);
    this.#dropAbandonedApprovals();
    console.log(
      JSON.stringify({
        t3flare: "session-rollback",
        conversation: Number(conversation.id),
        boundary: boundary ?? null,
        dropped: drop.size,
      }),
    );
    this.#schedulePush(0);
    return { conversation: String(conversation.id), rewound: boundary !== undefined, dropped: drop.size };
  }

  /**
   * G6 (SPI-997): seeds this new thread's Session with the source Session's model context through the end of
   * `providerTurnId` (t3's native fork), in a new conversation the Session then runs. Refused once the Session has turns
   * of its own; a repeated call for the same fork answers the first's result.
   */
  async fork(input: ForkInput): Promise<ForkAnswer> {
    const kv = this.ctx.storage.kv;
    const done = kv.get<ForkInput & ForkAnswer>(FORK_KEY);
    if (done !== undefined) {
      if (done.source === input.source && done.providerTurnId === input.providerTurnId)
        return { conversation: done.conversation, messages: done.messages };
      throw new Error("t3flare: this Session was already forked from another conversation");
    }
    if (this.#turns.any()) throw new Error("t3flare: this Session has turns of its own; only a new thread is forked");
    if (input.source === (this.ctx.id.name ?? "")) throw new Error("t3flare: a Session cannot fork itself");
    const sessions = this.env.SESSIONS;
    if (sessions === undefined) throw new Error("t3flare: this Worker has no SESSIONS binding");
    // SAFETY: the stub's RPC typing resolves `forkSource` to `never`, because `ForkSourcePage`'s `ReadonlyArray<unknown>`
    // messages are not `Serializable`; the call itself is a plain RPC, and the messages are JSON that structured clone
    // carries. The class's own signature is the one that holds.
    const source = sessions.get(sessions.idFromName(input.source)) as Pick<SessionDO, "forkSource">;
    const harness = await this.#opening;
    const target = await freshConversation(harness, await this.#conversation(), context);
    let messages = 0;
    if (input.providerTurnId !== undefined) {
      let page: ForkSourcePage | undefined;
      let offset: number | null = 0;
      while (offset !== null) {
        page = await source.forkSource({
          providerTurnId: input.providerTurnId,
          offset,
          ...(page === undefined ? {} : { at: page.at }),
        });
        await seed(target, page.messages, { source: input.source, at: page.at }, context);
        messages += page.messages.length;
        offset = page.next;
      }
    }
    await this.#moveTo(target);
    const answer: ForkAnswer = { conversation: String(target.id), messages };
    kv.put(FORK_KEY, { ...input, ...answer });
    console.log(
      JSON.stringify({ t3flare: "session-fork", source: input.source, conversation: Number(target.id), messages }),
    );
    this.#schedulePush(0);
    return answer;
  }

  /** G6: a page of this Session's model context for a fork that ends with `providerTurnId` (another Session asks). */
  async forkSource(input: ForkSourceInput): Promise<ForkSourcePage> {
    await this.#refreshTurns();
    const conversation = await this.#conversation();
    const at =
      input.at === undefined
        ? await forkPoint(conversation, this.#turns.all(), input.providerTurnId, context)
        : entryIdOf(input.at);
    return forkPage(conversation, at, input.offset, FORK_PAGE_BYTES, context);
  }

  /** Counts of this object's starts and alarms (the approval-survives-restarts check, step 2a M3). */
  #noteDiagnostic(what: "constructed" | "alarms"): void {
    const diag = this.ctx.storage.kv.get<Record<string, number>>(DIAG_KEY) ?? {};
    this.ctx.storage.kv.put(DIAG_KEY, { ...diag, [what]: (diag[what] ?? 0) + 1, [`${what}At`]: Date.now() });
  }

  /** Step 3: the T3 tools offered and those left out (names only, never the credential). */
  t3Tools(): Promise<{
    readonly tools: ReadonlyArray<string>;
    readonly left: ReadonlyArray<string>;
    readonly hash: string | null;
    readonly credential: boolean;
  }> {
    const catalog = this.ctx.storage.kv.get<T3Catalog>(T3_CATALOG_KEY);
    return Promise.resolve({
      tools: (catalog?.tools ?? []).map((tool) => tool.name),
      left: catalog?.left ?? [],
      hash: catalog?.hash ?? null,
      credential: this.ctx.storage.kv.get(T3_MCP_KEY) !== undefined,
    });
  }

  diagnostics(): Promise<Readonly<Record<string, number>>> {
    return Promise.resolve(this.ctx.storage.kv.get<Record<string, number>>(DIAG_KEY) ?? {});
  }

  /**
   * A test's fault, on a stage only (`T3FLARE_FAULTS`): every model request is answered with `fixture` until `resetAt`,
   * in the endpoint's place (`modelLimits.ts`). Refused on prod. (`proxy-fault` is a kept route name.)
   */
  proxyFault(input: { readonly fixture: string; readonly resetAt: number }): Promise<{ readonly armed: Fault }> {
    const armed = armFault(this.env.T3FLARE_FAULTS, input);
    if (armed instanceof Error) return Promise.reject(armed);
    this.ctx.storage.kv.put(FAULT_KEY, armed);
    return Promise.resolve({ armed });
  }

  /**
   * Step 2b (review F4): the Session of a deleted thread goes with its Workspace's purge: its live turns are aborted
   * (their commands' processes killed, bounded), then its alarm and storage, and the object restarts empty.
   */
  async destroy(): Promise<{ readonly destroyed: true }> {
    try {
      await this.abort({ all: true, reason: "workspace_deleted" } as AbortInput);
    } catch (error) {
      console.warn(JSON.stringify({ t3flare: "session-destroy-abort-failed", error: String(error) }));
    }
    // The abort's push is not sent (the thread is going): no alarm is armed again for it after the delete.
    if (this.#pushTimer !== undefined) clearTimeout(this.#pushTimer);
    this.#pushTimer = undefined;
    this.#pushDue = false;
    this.#destroyed = true;
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    setTimeout(() => this.ctx.abort("t3flare: session destroyed"), 0);
    return { destroyed: true };
  }

  /** A test's fault: the object restarts (as an eviction does), with whatever work it had in memory cut off. */
  restart(): Promise<{ readonly restarting: true }> {
    setTimeout(() => this.ctx.abort("t3flare: session restart requested"), 0);
    return Promise.resolve({ restarting: true });
  }

  /** M0's check: the Environment calls this, and it calls the Environment back over its own binding. */
  async ping(
    echo: string,
  ): Promise<{ readonly session: string; readonly echo: string; readonly environment: unknown }> {
    return {
      session: this.ctx.id.toString(),
      echo,
      environment: await environmentStub(this.env.ENVIRONMENT).agentsPing(`from session ${echo}`),
    };
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Turn states

  /** Reads each live turn's submissions (its own and its steers') and settles the turns whose submissions settled. */
  async #refreshTurns(): Promise<void> {
    const harness = await this.#opening;
    // Only live turns change here: O(live turns), however long the thread (SPI-1373).
    for (const [id, turn] of this.#turns.live()) {
      if (turn.submissionId === "") continue;
      const submission = await harness.submission(submissionIdOf(turn.submissionId), context);
      if (submission === undefined) continue;
      const status = await submission.status(context);
      // A steer still queued or placed keeps the turn running, whatever its own submission says.
      let steering = false;
      for (const steer of turn.steers ?? []) {
        const record = await harness.submission(submissionIdOf(steer), context);
        const steerStatus = record === undefined ? undefined : (await record.status(context)).status;
        if (steerStatus === "queued" || steerStatus === "placed") steering = true;
      }
      let next: TurnState = turn;
      if (status.status === "placed" || (status.status === "done" && steering)) {
        next = { ...turn, status: "running", inputEntry: String(status.entry) };
      } else if (status.status === "done") {
        next = { ...turn, status: "answered", inputEntry: String(status.entry), settledAt: Date.now() };
      } else if (status.status === "unanswered") {
        const reason = String(status.reason);
        // Redacted again here (SPI-1172): a failure the hook did not see (a tool's, the run's) never carries a credential to t3.
        const detail = turnDetail(status.detail);
        next = {
          ...turn,
          status: reason === "aborted" ? "aborted" : "failed",
          reason,
          ...(detail === undefined ? {} : { detail }),
          ...("entry" in status && status.entry !== undefined ? { inputEntry: String(status.entry) } : {}),
          settledAt: Date.now(),
        };
      }
      if (JSON.stringify(next) !== JSON.stringify(turn)) this.#turns.put(id, next);
    }
    this.#dropAbandonedApprovals();
  }

  /** Requests of turns no longer live are withdrawn (their calls were aborted or ended). */
  #dropAbandonedApprovals(): void {
    const live = new Set(this.#turns.live().map(([id]) => id));
    this.#approvals.dropAbandoned(live);
    this.#questions.dropAbandoned(live);
    this.#mcpQuestions.dropAbandoned(live);
  }

  // -------------------------------------------------------------------------------------------------------------------
  // State and pushes

  /**
   * The Session's state: the turns `report` picks of every turn, and the entries from `from` (every entry when
   * undefined; for `"open"`, from the oldest reported turn's input entry, else the last entry), up to `bound`.
   */
  async #state(
    from: number | "open" | undefined,
    bound: number,
    report: (turns: Readonly<Record<string, TurnState>>) => Record<string, TurnState>,
  ): Promise<SessionState & { readonly lastEntry: number | undefined }> {
    const conversation = await this.#conversation();
    // Every turn, to name the turn of each entry; only the reported ones go on the wire (SPI-1377).
    const all = this.#turns.all();
    const turns = this.#turns.withModels(report(all));
    const start = entriesStart(from, turns);
    const fromEntry = start === "last" ? await this.#lastEntry(conversation) : start;
    const { entries, more, lastEntry } = await collectEntries(
      (minEntry, cursor: Cursor | undefined) =>
        conversation.entries(
          { ...(minEntry === undefined ? {} : { minEntryId: entryIdOf(minEntry) }), order: "ascending" },
          100,
          cursor,
          context,
        ),
      fromEntry,
      all,
      bound,
    );
    const view = await this.#view();
    const liveTurn = Object.entries(turns).find(([, turn]) => turn.status === "running")?.[0] ?? null;
    const meta = this.#meta();
    const agentDoc = (view?.docs["pi.agent"] ?? {}) as { model?: ModelRef; thinkingLevel?: string };
    const inbox = (view?.docs["pi.inbox"] ?? {}) as { items?: ReadonlyArray<unknown> };
    return {
      sessionId: meta === undefined ? this.ctx.id.toString() : sessionNameOf(meta.threadId),
      epoch: meta?.epoch ?? "",
      entries,
      more,
      live: liveOf(view?.docs["pi.live"], () => liveTurn),
      agent: { model: agentDoc.model ?? null, thinking: agentDoc.thinkingLevel ?? null },
      usage:
        usageOf((view?.docs["pi.usage"] as { total?: unknown } | undefined)?.total ?? view?.docs["pi.usage"]) ?? null,
      inbox: { pending: inbox.items?.length ?? 0 },
      approvals: [...this.#approvals.shown(), ...this.#mcpQuestions.approvals()],
      questions: [...this.#questions.pending(), ...this.#mcpQuestions.questions()],
      todo: await this.#todo(conversation),
      turns,
      lastEntry,
    };
  }

  /** The conversation's last entry's id, or undefined when it has none. */
  async #lastEntry(conversation: Conversation): Promise<number | undefined> {
    const page = await conversation.entries({ order: "descending" }, 1, undefined, context);
    const last = page.items[0];
    return last === undefined ? undefined : Number(last.id);
  }

  /** The conversation's Todo List (SPI-1055), as t3's todo list shows it; null when it never had one. */
  async #todo(conversation: Conversation): Promise<TodoSlim | null> {
    const state = await (await this.#opening).snapshot(TodoDoc, conversation.id, context);
    if (state === undefined || state.rev === 0) return null;
    return {
      rev: state.rev,
      tasks: state.tasks.map((task) => ({ id: task.id, title: task.title, status: task.status })),
    };
  }

  /** The conversation's current view (documents), read through a one-shot watch. */
  #lastView: { readonly docs: Readonly<Record<string, unknown>> } | undefined;
  /** The watch `#watch` holds, so a move to another conversation (G6) can end it. */
  #watchHandle: ConversationWatch | undefined;
  async #view(): Promise<{ readonly docs: Readonly<Record<string, unknown>> } | undefined> {
    if (this.#lastView !== undefined && this.#watching !== undefined) return this.#lastView;
    const conversation = await this.#conversation();
    const handle = await conversation.watch(context, { min: 1 });
    const value = handle.value as { docs: Readonly<Record<string, unknown>> };
    await handle.stop();
    return value;
  }

  /** Watches the conversation while turns are live: each commit makes a push due. */
  #watch(): Promise<void> {
    this.#watching ??= (async () => {
      const conversation = await this.#conversation();
      const handle = await conversation.watch(context, { min: 1 });
      this.#watchHandle = handle;
      this.#lastView = handle.value as { docs: Readonly<Record<string, unknown>> };
      handle.start(async (call) => {
        if (call.kind !== "value" || this.#watchHandle !== handle) return;
        this.#lastView = call.value as { docs: Readonly<Record<string, unknown>> };
        this.#schedulePush(PUSH_COALESCE_MS);
      });
      const end = await handle.closed;
      console.log(JSON.stringify({ t3flare: "session-watch-ended", kind: end.kind }));
      if (this.#watchHandle === handle) this.#watchHandle = undefined;
      this.#watching = undefined;
      this.#lastView = undefined;
    })().catch((error: unknown) => {
      console.error(JSON.stringify({ t3flare: "session-watch-failed", error: String(error) }));
      this.#watching = undefined;
    });
    return this.#watching;
  }

  #schedulePush(delayMs: number): void {
    this.#dirty = true;
    if (this.#pushTimer !== undefined && delayMs > 0) return;
    if (this.#pushTimer !== undefined) clearTimeout(this.#pushTimer);
    // The push itself goes out from the alarm, never from here: a timer runs inside whichever call came in last.
    this.#pushTimer = setTimeout(() => {
      this.#pushTimer = undefined;
      this.#pushDue = true;
      void this.#arm().catch((error: unknown) =>
        console.warn(JSON.stringify({ t3flare: "session-push-arm-failed", error: String(error) })),
      );
    }, delayMs);
  }

  async #push(): Promise<void> {
    if (!this.#dirty) return;
    this.#dirty = false;
    if (this.#meta() === undefined) return;
    await this.#refreshTurns();
    const pushed = this.ctx.storage.kv.get<number>(PUSHED_KEY);
    const settledThrough = this.ctx.storage.kv.get<number>(PUSHED_SETTLE_SEQ_KEY);
    // SPI-1377: the settle sequence as this push's turns were read, in the same synchronous step as `all()` (no await
    // between): every turn settled after it has a higher `settledSeq` and goes in the next push.
    let readSeq = 0;
    const state = await this.#state(pushed === undefined ? undefined : pushed + 1, PUSH_ENTRIES_BYTES, (turns) => {
      readSeq = this.#turns.lastSettleSeq();
      return pushedTurns(turns, settledThrough);
    });
    const prevSeq = this.ctx.storage.kv.get<number>(SEQ_KEY) ?? 0;
    const { lastEntry, ...rest } = state;
    const push: SessionPush = { ...rest, seq: prevSeq + 1, prevSeq, liveness: state.entries.length === 0 };
    let answer: SessionPushAnswer;
    try {
      answer = (await environmentStub(this.env.ENVIRONMENT).sessionPush(push)) as SessionPushAnswer;
    } catch (error) {
      // The Environment is resetting or unreachable: the push is due again from the alarm (it also wakes the Environment).
      const retries = (this.ctx.storage.kv.get<number>("t3flare:push-retries") ?? 0) + 1;
      this.ctx.storage.kv.put("t3flare:push-retries", retries);
      this.ctx.storage.kv.put(RETRY_KEY, Date.now() + Math.min(30_000, 1000 * 2 ** Math.min(retries, 5)));
      console.warn(JSON.stringify({ t3flare: "session-push-failed", retries, error: String(error) }));
      this.#dirty = true;
      await this.#arm();
      return;
    }
    this.ctx.storage.kv.put(SEQ_KEY, push.seq);
    this.ctx.storage.kv.put(LAST_PUSH_KEY, Date.now());
    this.ctx.storage.kv.delete(RETRY_KEY);
    this.ctx.storage.kv.delete("t3flare:push-retries");
    if (lastEntry !== undefined) this.ctx.storage.kv.put(PUSHED_KEY, lastEntry);
    // Only once the Environment took the push: a failed one names the same settled turns again.
    this.ctx.storage.kv.put(PUSHED_SETTLE_SEQ_KEY, readSeq);
    if (state.more) this.#dirty = true;
    for (const orphan of answer.orphans ?? []) {
      console.warn(JSON.stringify({ t3flare: "session-orphan-abort", providerTurnId: orphan }));
      await this.#abortTurn(orphan, "orphaned_by_environment");
      this.#dirty = true;
    }
    if (this.#dirty) this.#schedulePush(PUSH_COALESCE_MS);
    await this.#arm();
  }
}
