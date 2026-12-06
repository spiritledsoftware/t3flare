// @effect-diagnostics effectFnOpportunity:off globalDate:off cryptoRandomUUID:off
// Google Antigravity CLI (`agy`) in the Cloud Environment (SPI-1463, SPI-1464; ADR-0051, ADR-0001): layers over stock
// t3code's Antigravity ACP stack (`AntigravityAdapterV2`, `AntigravityProtocol`, `AntigravityAcpSupport`,
// `AntigravityProvider`) while keeping host-bound pieces off workerd (`clientFileReads: false`, no host `node:sqlite`,
// pinned Workspace image version without spawning a Container, `makePiDurableTextGeneration()`, and `wrapCliAdapter`
// for Container holds, Turn limit, Park after, and HTTP MCP relay for `t3-code` and Direct servers).
//
// Supported auth modes:
// - `oauth-personal` & `oauth-business`: CLI sign-in via the Auth runner Container (`antigravityAuth.ts`),
//   opaque token sealed in `cliSignInStore` (`cli-sign-in/antigravity/<instanceId>`), materialized at mode 0600 inside
//   each `agy` process's ephemeral Container-local home (direct to Google, zero Model relay), with ACP usage recorded
//   in `t3flare_usage` (`antigravityUsage.ts`) and model refresh running in the Auth runner Container (zero Projects
//   required).
// - `gemini-api-key`: routed through the Model relay (`ag-<hash>` target + per-process Handle; ADR-0016), with usage
//   counted solely by the Model relay (zero ACP double-counting) and `auth: undefined`.
// - `agent-platform`: refused per M0 verification (ADR-0051 §4, ADR-0024, ADR-0016).
//
// Secret-free discovered models, `thought_level` capabilities, and `rememberedRuntimeModes` are cached in DO KV so
// provider snapshots stay warm across Environment DO restarts without spawning a Container.
import {
  AntigravitySettings,
  isSecretReference,
  ProviderDriverKind,
  type ProviderInstanceId,
  ProviderSetupError,
  RuntimeMode,
  type ServerProvider,
  ServerProviderModel,
  settingsSecretLiteral,
} from "@t3tools/contracts";
import { EMPTY_ENDPOINTS } from "@t3flare/models/endpoints";
import { ANTIGRAVITY_AGENT_PLATFORM_REFUSED_MESSAGE, antigravityRelayTargetId } from "@t3flare/models/relay";
import type { UsageEntry } from "@t3flare/models/usage";
import { CLIS } from "@t3flare/sandbox-image/clis";
import { CLI_HOMES } from "@t3flare/sandbox-image/process";
import { fromWorkspace, REPO_ROOT } from "@t3flare/workspace-client";
import { makeAcpAdapterV2 } from "@t3tools/provider-acp/server/adapter";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { unknownRecord, type AcpRuntimePolicy } from "@t3tools/provider-acp/server/clientPolicy";
import { makeAcpNativeLoggerFactory } from "@t3tools/provider-acp/server/nativeLogging";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import type { ProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { ServerProviderDraft } from "@t3tools/provider-core/server/snapshotProbe";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as AcpErrors from "effect-acp/errors";
import {
  makeAntigravityAcpAdapterFlavor,
  type AntigravityAdapterV2RuntimeInput,
} from "t3/src/orchestration-v2/Adapters/AntigravityAdapterV2.ts";
import type { AntigravityAuth } from "t3/src/provider/AntigravityAuth.ts";
import { makeAntigravityProvider } from "t3/src/provider/AntigravityProvider.ts";
import { antigravityAuthLabel, isAntigravitySignInRequiredError } from "t3/src/provider/antigravityAuthSupport.ts";
import {
  antigravityModelOptions,
  antigravityPermissionDisposition,
  antigravitySessionMode,
  antigravityThinkingConfig,
  makeAntigravityAcpRuntime,
} from "t3/src/provider/acp/AntigravityAcpSupport.ts";

import { type AntigravityLaunchConfig, T3_MCP_URL_PATTERN } from "../../agents/acpProfiles.ts";
import { type AuthRunnerHandle, type AuthRunnerRunInput, startAuthRunnerSession } from "../../agents/authRunner.ts";
import { environmentServices } from "../../agents/bindings.ts";
import type { CliSignInStore } from "../../credentials/cliSignIn.ts";
import type { KvStorage } from "../../harness/keys.ts";
import { workersLog } from "../../platform/workersLog.ts";
import { cliSnapshotForCwd, environmentSkillsAccess, type SkillsAccess } from "../skills.ts";
import { makePiDurableTextGeneration } from "../textGeneration.ts";
import { cliMaintenance, withCliVersionAdvisory } from "../../updates/cliUpdate.ts";
import {
  ANTIGRAVITY_AUTH_TOKEN_FILE,
  ANTIGRAVITY_SIGN_IN_DRIVER,
  antigravityAuthRunnerInput,
  makeAntigravityCliAuth,
  type AntigravityOAuthMethod,
} from "./antigravityAuth.ts";
import {
  extractAntigravityPromptResponseUsage,
  extractAntigravityUsageUpdateNotification,
  normalizeAntigravityUsageModel,
} from "./antigravityUsage.ts";
import { t3McpForCli } from "./relayedMcp.ts";
import { CliSpawn, type CliSessions, wrapCliAdapter } from "./wrapper.ts";

export const ANTIGRAVITY_CLI_DRIVER = ProviderDriverKind.make("antigravity");

/** DO KV key prefix for secret-free cached Antigravity model catalogs and runtime modes (`…:<relayTargetId>`). */
export const ANTIGRAVITY_CATALOG_CACHE_PREFIX = "t3flare:antigravity:catalog:";

const decodeSettings = Schema.decodeSync(AntigravitySettings);
const isAcpRequestError = Schema.is(AcpErrors.AcpRequestError);
const isProviderSetupError = Schema.is(ProviderSetupError);
const isAcpErrorDetails = Schema.is(Schema.Struct({ details: Schema.String }));
const RememberedRuntimeModes = Schema.fromJsonString(
  Schema.Struct({ authMethod: Schema.String, modes: Schema.Array(RuntimeMode) }),
);
const decodeRememberedRuntimeModes = Schema.decodeUnknownOption(RememberedRuntimeModes);
const encodeRememberedRuntimeModes = Schema.encodeSync(RememberedRuntimeModes);

const CachedAntigravityCatalog = Schema.Struct({
  v: Schema.Literal(1),
  authMethod: Schema.String,
  models: Schema.Array(ServerProviderModel),
  supportedRuntimeModes: Schema.Array(RuntimeMode),
  updatedAt: Schema.Number,
});
type CachedAntigravityCatalog = Schema.Schema.Type<typeof CachedAntigravityCatalog>;
const decodeCachedCatalog = Schema.decodeUnknownOption(CachedAntigravityCatalog);

const SELF_INVOCATION = { command: "t3flare-no-self-invocation", entrypoint: undefined } as const;
const REFRESH_FAILED = "Could not refresh Antigravity models. The previous model list is unchanged.";
const PYTHON_SOCKS_REQUIRED = "python-socks is required to use a SOCKS proxy";
// Caps a disposable `agy acp` model-catalog probe so a stalled Container or upstream cannot wedge Settings refresh.
export const MODEL_REFRESH_TIMEOUT_MS = 90_000;

const LIFECYCLE: ReadonlySet<string> = new Set([
  "initialize",
  "authenticate",
  "session/new",
  "session/load",
  "session/resume",
  "session/fork",
  "session/close",
]);

/**
 * The Antigravity provider-instance launch configuration carried through Effect context to `spawnCli` (`cliProcess.ts`),
 * keeping instance identity and relay routing strictly off untrusted spawn Variables.
 */
export const AntigravitySpawn = Context.Reference<AntigravityLaunchConfig | undefined>("t3flare/AntigravitySpawn", {
  defaultValue: () => undefined,
});

const isOAuthAuthMethod = (method: AntigravitySettings["authMethod"]): method is AntigravityOAuthMethod =>
  method === "oauth-personal" || method === "oauth-business";

/** Validates `AntigravitySettings` for the Cloud Environment; returns null when runnable, else the reason. */
export const antigravityCloudAuthIssue = (
  settings: Pick<AntigravitySettings, "authMethod" | "apiKey" | "gcpProject" | "gcpLocation">,
): string | null => {
  switch (settings.authMethod) {
    case "agent-platform":
      return ANTIGRAVITY_AGENT_PLATFORM_REFUSED_MESSAGE;
    case "oauth-personal":
      return null;
    case "oauth-business":
      return settings.gcpProject.trim() !== "" && settings.gcpLocation.trim() !== ""
        ? null
        : "Gemini Enterprise needs a GCP project and location in the Antigravity provider settings.";
    case "gemini-api-key": {
      if (isSecretReference(settings.apiKey)) {
        return "Antigravity host secret-provider references are not available in the Cloud Environment (ADR-0024); enter the Gemini API key directly in Settings → Providers → Antigravity.";
      }
      const apiKey = settingsSecretLiteral(settings.apiKey).trim();
      if (apiKey === "") return "Enter a Gemini API key in Settings → Providers → Antigravity.";
      if (/\s/.test(apiKey)) return "Antigravity API key must be a single word without whitespace.";
      return null;
    }
  }
};

// Matches `agy` 1.5.19's `MCP Tool <tool>` proxied form; rawInput carries `ServerName` and `ToolName`.
const PROXIED_MCP_TITLE = /^MCP Tool (?<tool>[A-Za-z0-9_]+)\??$/;
// Matches `agy` 1.5.19's `Run mcp_<server>_<tool>` direct form (M0 §4.3).
const DIRECT_MCP_PREFIX = "Run mcp_";
// Native filesystem/mode tool kinds can never be a relayed Direct MCP call (`execute` is allowed because `agy` 1.5.19
// sends MCP permission requests with `kind: "execute"`, matching `AntigravityAcpSupport.test.ts`).
const NON_MCP_TOOL_KINDS: ReadonlySet<string> = new Set(["edit", "delete", "move", "switch_mode"]);
// Shell command fields from `t3code`'s `AntigravityProtocol.ts` (`COMMAND_LINE_FIELDS`): presence rejects MCP auto-allow.
const NATIVE_COMMAND_FIELDS = ["CommandLine", "command_line", "commandLine", "command"] as const;

const isHttpMcpServer = (
  server: EffectAcpSchema.McpServer,
): server is Extract<EffectAcpSchema.McpServer, { readonly type: "http" }> =>
  "type" in server && server.type === "http";

const normalizeHeaders = (
  headers: ReadonlyArray<{ readonly name: string; readonly value: string }> | undefined,
): string =>
  JSON.stringify(
    [...(headers ?? [])]
      .map((header) => [header.name.toLowerCase(), header.value] as const)
      .sort(([a], [b]) => a.localeCompare(b)),
  );

const sameHttpMcpServer = (
  a: Extract<EffectAcpSchema.McpServer, { readonly type: "http" }>,
  b: Extract<EffectAcpSchema.McpServer, { readonly type: "http" }>,
): boolean => a.name === b.name && a.url === b.url && normalizeHeaders(a.headers) === normalizeHeaders(b.headers);

const T3_MCP_TOOL_EXPOSURE_MODES: ReadonlySet<string> = new Set(["deferred", "deferred-proxy"]);

/**
 * Extracts the spawn-time `t3-code` HTTP MCP server (and its raw bearer token for `T3_MCP_BEARER_TOKEN`).
 * Enforces the same `T3_MCP_URL_PATTERN` boundary as `acpProfiles.ts` and normalizes `server.headers` to
 * `Authorization` plus any valid `t3-tool-exposure` (matching what `t3flare-antigravity` writes into
 * `mcp_config.json`), so any activation carrying an unsupported URL or other extra headers is not silently stripped
 * from ACP.
 */
export const resolveAntigravityT3Mcp = (
  inputHttpMcpServers: ReadonlyArray<EffectAcpSchema.McpServer> | undefined,
  processEnvironment: NodeJS.ProcessEnv | undefined,
): {
  readonly server: Extract<EffectAcpSchema.McpServer, { readonly type: "http" }>;
  readonly url: string;
  readonly bearerToken: string;
  readonly toolExposure?: "deferred" | "deferred-proxy";
} | null => {
  const fromInput = inputHttpMcpServers?.find((server) => isHttpMcpServer(server) && server.name === "t3-code");
  if (fromInput !== undefined && isHttpMcpServer(fromInput) && T3_MCP_URL_PATTERN.test(fromInput.url)) {
    const auth = fromInput.headers?.find((header) => header.name.toLowerCase() === "authorization")?.value;
    const bearerToken = typeof auth === "string" ? auth.replace(/^Bearer\s+/i, "") : "";
    const rawExposure = fromInput.headers?.find((header) => header.name.toLowerCase() === "t3-tool-exposure")?.value;
    const toolExposure =
      typeof rawExposure === "string" && T3_MCP_TOOL_EXPOSURE_MODES.has(rawExposure)
        ? (rawExposure as "deferred" | "deferred-proxy")
        : undefined;
    if (typeof auth === "string" && bearerToken !== "") {
      return {
        server: {
          type: "http",
          name: "t3-code",
          url: fromInput.url,
          headers: [
            { name: "Authorization", value: auth },
            ...(toolExposure === undefined ? [] : [{ name: "t3-tool-exposure", value: toolExposure }]),
          ],
        } as Extract<EffectAcpSchema.McpServer, { readonly type: "http" }>,
        url: fromInput.url,
        bearerToken,
        ...(toolExposure === undefined ? {} : { toolExposure }),
      };
    }
  }
  const endpoint = processEnvironment?.T3_ACP_MCP_ENDPOINT;
  const authorization = processEnvironment?.T3_ACP_MCP_AUTHORIZATION;
  if (typeof endpoint === "string" && T3_MCP_URL_PATTERN.test(endpoint) && typeof authorization === "string") {
    const bearerToken = authorization.replace(/^Bearer\s+/i, "");
    if (bearerToken !== "") {
      return {
        server: {
          type: "http",
          name: "t3-code",
          url: endpoint,
          headers: [{ name: "Authorization", value: authorization }],
        } as Extract<EffectAcpSchema.McpServer, { readonly type: "http" }>,
        url: endpoint,
        bearerToken,
      };
    }
  }
  return null;
};

/**
 * Filters a caller-supplied ACP activation's MCP servers for Antigravity:
 * - In `agy` 1.5.19, ACP `session/new` `mcpServers` are eager-loaded into a ~48 KB budget and overflow tools are
 *   silently dropped, whereas `${GEMINI_HOME}/config/mcp_config.json` enables lazy loading (`call_mcp_tool`) with zero
 *   drops. `t3flare-antigravity` writes both `t3-code` and all Direct MCP relay servers into `mcp_config.json` at spawn
 *   time, so normal `start()`/`loadSession()`/`resumeSession()` activations pass empty ACP MCP arrays.
 * - Drops stdio/ACP bridge entries so `t3flare-no-self-invocation` never reaches `agy`.
 * - Only forwards an HTTP server when an activation overrides the spawn-time `t3-code` entry (e.g. a future
 *   `forkSession` supplying a different target-thread bearer token) or adds a distinct non-relay HTTP server.
 */
export const mergeAntigravityMcpActivation = (
  activation: AcpSessionRuntime.AcpSessionActivationOptions | undefined,
  spawnT3Own: Extract<EffectAcpSchema.McpServer, { readonly type: "http" }> | null,
  directRelayServerNames: ReadonlyArray<string> = [],
): AcpSessionRuntime.AcpSessionActivationOptions => {
  const relaySet = new Set(directRelayServerNames);
  const overrides = (activation?.httpMcpServers ?? []).filter((server) => {
    if (!isHttpMcpServer(server)) return false;
    if (server.name !== "t3-code" && relaySet.has(server.name)) return false;
    if (server.name === "t3-code" && spawnT3Own !== null && sameHttpMcpServer(server, spawnT3Own)) return false;
    return true;
  });
  return {
    ...activation,
    mcpServers: overrides,
    acpMcpServers: [],
    httpMcpServers: overrides,
  };
};

/**
 * Whether an Antigravity permission request is for a Direct MCP server routed through t3flare's MCP relay (ADR-0028).
 * Those calls are allowed unasked here because the MCP relay itself enforces Tool class and raises the Owner's approval
 * card (matching Claude Code, OpenCode, and Codex).
 */
export const isAntigravityRelayedMcpRequest = (
  request: EffectAcpSchema.RequestPermissionRequest,
  relayServers: ReadonlyArray<string>,
): boolean => {
  if (relayServers.length === 0) return false;
  if (typeof request.toolCall.kind === "string" && NON_MCP_TOOL_KINDS.has(request.toolCall.kind)) return false;
  if (Array.isArray(request.toolCall.locations) && request.toolCall.locations.length > 0) return false;
  const meta = unknownRecord(request.toolCall._meta);
  if (meta?.is_mcp_tool_call === false) return false;
  const rawInput = unknownRecord(request.toolCall.rawInput);
  if (rawInput !== undefined) {
    for (const field of NATIVE_COMMAND_FIELDS) {
      if (rawInput[field] !== undefined && rawInput[field] !== null) return false;
    }
  }
  const title = request.toolCall.title?.trim() ?? "";
  const proxiedTool = PROXIED_MCP_TITLE.exec(title)?.groups?.tool;
  if (proxiedTool !== undefined) {
    return (
      typeof rawInput?.ServerName === "string" &&
      rawInput.ServerName !== "t3-code" &&
      relayServers.includes(rawInput.ServerName) &&
      rawInput.ToolName === proxiedTool
    );
  }
  if (!title.startsWith(DIRECT_MCP_PREFIX)) return false;
  const body = title.slice(DIRECT_MCP_PREFIX.length).replace(/\?$/, "");
  for (const server of relayServers) {
    if (server === "t3-code" || server === "") continue;
    const prefix = `${server}_`;
    if (body.startsWith(prefix) && /^[A-Za-z0-9_]+$/.test(body.slice(prefix.length))) {
      return true;
    }
  }
  return false;
};

/**
 * Propagates `CliSpawn` captured at `openSession` to every method of the returned session runtime so ACP respawns
 * during `ensureThread`/`resumeThread`/`startTurn`/`forkThread` keep `session.toolHandle` and bind `session.process`.
 */
const provideSessionSpawn = (
  inner: ProviderAdapter.ProviderAdapterV2["Service"],
): ProviderAdapter.ProviderAdapterV2["Service"] =>
  ProviderAdapter.ProviderAdapterV2.of({
    ...inner,
    openSession: (openInput) =>
      Effect.gen(function* () {
        const session = yield* CliSpawn;
        const runtime = yield* inner.openSession(openInput);
        if (session === undefined) return runtime;
        const withSpawn = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(Effect.provideService(CliSpawn, session));
        return {
          ...runtime,
          ensureThread: (arg) => withSpawn(runtime.ensureThread(arg)),
          resumeThread: (arg) => withSpawn(runtime.resumeThread(arg)),
          startTurn: (arg) => withSpawn(runtime.startTurn(arg)),
          steerTurn: (arg) => withSpawn(runtime.steerTurn(arg)),
          interruptTurn: (arg) => withSpawn(runtime.interruptTurn(arg)),
          respondToRuntimeRequest: (arg) => withSpawn(runtime.respondToRuntimeRequest(arg)),
          readThreadSnapshot: (arg) => withSpawn(runtime.readThreadSnapshot(arg)),
          forkThread: (arg) => withSpawn(runtime.forkThread(arg)),
          rollbackThread: (arg) => withSpawn(runtime.rollbackThread(arg)),
          ...(runtime.injectHistory === undefined
            ? {}
            : { injectHistory: (arg) => withSpawn(runtime.injectHistory!(arg)) }),
          ...(runtime.resumeTurn === undefined ? {} : { resumeTurn: (arg) => withSpawn(runtime.resumeTurn!(arg)) }),
          ...(runtime.compactThread === undefined
            ? {}
            : { compactThread: (arg) => withSpawn(runtime.compactThread!(arg)) }),
          ...(runtime.applyModelSelection === undefined
            ? {}
            : { applyModelSelection: (arg) => withSpawn(runtime.applyModelSelection!(arg)) }),
          ...(runtime.applyThreadTitle === undefined
            ? {}
            : { applyThreadTitle: (arg) => withSpawn(runtime.applyThreadTitle!(arg)) }),
          ...(runtime.stopTask === undefined ? {} : { stopTask: (arg) => withSpawn(runtime.stopTask!(arg)) }),
          ...(runtime.awaitBackgroundTasks === undefined
            ? {}
            : { awaitBackgroundTasks: (arg) => withSpawn(runtime.awaitBackgroundTasks!(arg)) }),
          ...(runtime.stopSubagent === undefined
            ? {}
            : { stopSubagent: (arg) => withSpawn(runtime.stopSubagent!(arg)) }),
          ...(runtime.unloadThread === undefined
            ? {}
            : { unloadThread: (arg) => withSpawn(runtime.unloadThread!(arg)) }),
        };
      }),
  });

/**
 * Permission disposition for Antigravity in t3flare: auto-allows relayed Direct MCP servers (the MCP relay itself
 * decides and asks the Owner), and delegates every other call to stock `antigravityPermissionDisposition`.
 */
export const antigravityCloudPermissionDisposition =
  (relayServers: () => ReadonlyArray<string>) =>
  (policy: AcpRuntimePolicy, request: EffectAcpSchema.RequestPermissionRequest) => {
    const stock = antigravityPermissionDisposition(policy, request);
    if (stock === "deny") return "deny";
    if (isAntigravityRelayedMcpRequest(request, relayServers())) return "allow";
    return stock;
  };

const refreshFailureDetail = (cause: unknown): string =>
  isAcpRequestError(cause) &&
  cause.operation === "receive-response" &&
  isAcpErrorDetails(cause.data) &&
  cause.data.details.includes(PYTHON_SOCKS_REQUIRED)
    ? `${REFRESH_FAILED} Antigravity reported: ${PYTHON_SOCKS_REQUIRED}`
    : REFRESH_FAILED;

/** Picks a ready Project Workspace path for `gemini-api-key` disposable refresh sessions (needs Model relay Handle). */
const defaultDisposableCwd = (): string | undefined => {
  try {
    const project = environmentServices()
      .workspaces.list()
      .find((workspace) => workspace.state === "ready" && workspace.kind === "project");
    return project === undefined ? undefined : fromWorkspace(project.id, REPO_ROOT);
  } catch {
    return undefined;
  }
};

const defaultStartAuthSession = (input: AuthRunnerRunInput): Promise<AuthRunnerHandle> => {
  const runner = environmentServices().authRunner;
  if (runner === undefined) {
    return Promise.reject(new Error("the Auth runner is not available in this Environment"));
  }
  return startAuthRunnerSession({ remote: runner.remote, environmentEpoch: runner.environmentEpoch }, input);
};

const readModelFromConfigOptions = (
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null | undefined,
): string | undefined => {
  const option = configOptions?.find((entry) => entry.id === "model" || entry.category === "model");
  return option?.type === "select" ? normalizeAntigravityUsageModel(option.currentValue) : undefined;
};

const readModelFromStartResult = (started: AcpSessionRuntime.AcpSessionRuntimeStartResult): string | undefined =>
  readModelFromConfigOptions(started.sessionSetupResult.configOptions) ??
  normalizeAntigravityUsageModel(started.sessionSetupResult.models?.currentModelId);

/**
 * Adapts an Auth runner one-shot process (`startAuthRunnerSession`) into an Effect `ChildProcessSpawner`, so
 * `makeAntigravityAcpRuntime` can run model refresh directly inside the short-lived Auth runner Container with zero
 * Projects or Workspaces and guaranteed `handle.stop()` Container cleanup on scope release.
 */
export const makeAuthRunnerChildProcessSpawner = (
  runnerInput: AuthRunnerRunInput,
  startSession: (input: AuthRunnerRunInput) => Promise<AuthRunnerHandle> = defaultStartAuthSession,
): ChildProcessSpawner.ChildProcessSpawner["Service"] =>
  ChildProcessSpawner.make(() =>
    Effect.gen(function* () {
      const handle = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () => startSession(runnerInput),
          catch: (cause) =>
            PlatformError.systemError({
              _tag: "Unknown",
              module: "ChildProcess",
              method: "spawn",
              description: `t3flare: Auth runner start failed: ${cause instanceof Error ? cause.message : String(cause)}`,
              pathOrDescriptor: "antigravity",
            }),
        }),
        (acquired) => Effect.promise(() => acquired.stop().catch(() => undefined)),
      );
      let running = true;
      const exitPromise = handle.exit.then((code) => {
        running = false;
        return code;
      });
      const streamOf = (queue: AuthRunnerHandle["stdout"]) =>
        Stream.fromAsyncIterable(queue, (cause) =>
          PlatformError.systemError({
            _tag: "Unknown",
            module: "ChildProcess",
            method: "spawn",
            description: `t3flare: reading Auth runner stream: ${String(cause)}`,
            pathOrDescriptor: "antigravity",
          }),
        );
      const stdout = streamOf(handle.stdout);
      const stderr = streamOf(handle.stderr);
      const exitCode = Effect.map(
        Effect.promise(() => exitPromise),
        (code) => ChildProcessSpawner.ExitCode(code),
      );
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode,
        exitStatus: Effect.map(exitCode, (code): ChildProcessSpawner.ExitStatus => ({ _tag: "Exited", code })),
        isRunning: Effect.sync(() => running),
        kill: () => Effect.promise(() => handle.stop().catch(() => undefined)),
        stdin: Sink.forEach((chunk: Uint8Array) => Effect.promise(() => handle.write(chunk))).pipe(
          Sink.ensuring(Effect.promise(() => handle.closeStdin().catch(() => undefined))),
        ),
        stdout,
        stderr,
        all: Stream.merge(stdout, stderr),
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });
    }),
  );

/** CLI sign-in usage recording hook for Antigravity OAuth/Enterprise runtimes (ADR-0051 §5, SPI-1464). */
export interface AntigravityDirectUsageRecorder {
  /** True ONLY for direct OAuth/Enterprise turns (never for Model-relayed `gemini-api-key` turns). */
  readonly active: () => boolean;
  readonly sessionId: () => string;
  readonly fallbackModel: () => string | undefined;
  readonly record: (entries: ReadonlyArray<UsageEntry>) => void;
  readonly now?: () => number;
}

/**
 * Wraps an Antigravity ACP runtime to record per-turn ACP usage (`usage_update` token payloads or `PromptResponse.usage`)
 * into `t3flare_usage` ONLY when `recorder.active()` is true (`oauth-personal` / `oauth-business`), deduping per turn
 * and tracking the resolved model id across `start`, `setModel`, `setConfigOption`, and `config_option_update`.
 */
export const wrapAntigravityDirectUsageRuntime = (
  runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
  recorder: AntigravityDirectUsageRecorder,
): AcpSessionRuntime.AcpSessionRuntime["Service"] => {
  let activeModel: string | undefined;
  let turnUsageRecorded = false;

  const modelNow = (): string | undefined => activeModel ?? normalizeAntigravityUsageModel(recorder.fallbackModel());

  const recordEntries = (entries: ReadonlyArray<UsageEntry>): void => {
    if (entries.length === 0) return;
    turnUsageRecorded = true;
    try {
      recorder.record(entries);
    } catch {
      // Usage recording must never break or fail an active agent turn.
    }
  };

  const noteStart = (started: AcpSessionRuntime.AcpSessionRuntimeStartResult) => {
    const model = readModelFromStartResult(started);
    if (model !== undefined) activeModel = model;
  };

  return {
    ...runtime,
    start: () => runtime.start().pipe(Effect.tap((started) => Effect.sync(() => noteStart(started)))),
    loadSession: (sessionId, activation) =>
      runtime.loadSession(sessionId, activation).pipe(Effect.tap((started) => Effect.sync(() => noteStart(started)))),
    resumeSession: (sessionId, activation) =>
      runtime.resumeSession(sessionId, activation).pipe(Effect.tap((started) => Effect.sync(() => noteStart(started)))),
    forkSession: (sessionId, activation, meta) =>
      runtime
        .forkSession(sessionId, activation, meta)
        .pipe(Effect.tap((started) => Effect.sync(() => noteStart(started)))),
    setModel: (modelId) =>
      runtime.setModel(modelId).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            const normalized = normalizeAntigravityUsageModel(modelId);
            if (normalized !== undefined) activeModel = normalized;
          }),
        ),
      ),
    setSessionModel: (modelId) =>
      runtime.setSessionModel(modelId).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            const normalized = normalizeAntigravityUsageModel(modelId);
            if (normalized !== undefined) activeModel = normalized;
          }),
        ),
      ),
    setConfigOption: (optionId, value, optionConfig) =>
      runtime.setConfigOption(optionId, value, optionConfig).pipe(
        Effect.tap((result) =>
          Effect.sync(() => {
            const fromResult = readModelFromConfigOptions(result.configOptions);
            if (fromResult !== undefined) {
              activeModel = fromResult;
            } else if (optionId === "model" && typeof value === "string") {
              const normalized = normalizeAntigravityUsageModel(value);
              if (normalized !== undefined) activeModel = normalized;
            }
          }),
        ),
      ),
    handleSessionUpdate: (handler) =>
      runtime.handleSessionUpdate((notification) => {
        const update = notification.update as unknown as Record<string, unknown>;
        if (update.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
          const updatedModel = readModelFromConfigOptions(
            update.configOptions as ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
          );
          if (updatedModel !== undefined) activeModel = updatedModel;
        }
        if (!turnUsageRecorded && recorder.active()) {
          recordEntries(
            extractAntigravityUsageUpdateNotification(notification, {
              session: recorder.sessionId(),
              fallbackModel: modelNow(),
              now: (recorder.now ?? Date.now)(),
            }),
          );
        }
        return handler(notification);
      }),
    prompt: (payload, promptOptions) =>
      Effect.gen(function* () {
        turnUsageRecorded = false;
        const result = yield* runtime.prompt(payload, promptOptions);
        if (!turnUsageRecorded && recorder.active()) {
          recordEntries(
            extractAntigravityPromptResponseUsage(result, {
              session: recorder.sessionId(),
              fallbackModel: modelNow(),
              now: (recorder.now ?? Date.now)(),
            }),
          );
        }
        return result;
      }),
  };
};

export type AntigravityCliDriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | ModelCatalog.ModelCatalog
  | Path.Path
  | ProviderContinuationRequests.ProviderContinuationRequests
  | ProviderEventLoggers.ProviderEventLoggers
  | ProviderHost.ProviderHost
  | SecureRandom.SecureRandom;

export interface AntigravityCliInstanceOverrides {
  /** Override for tests: supplies a disposable runtime cwd (for `gemini-api-key` or mock OAuth runtimes). */
  readonly disposableCwd?: () => string | undefined;
  /** Override for tests: supplies the unguarded runtime instead of spawning `antigravity acp`. */
  readonly makeRuntime?: (
    input: AntigravityAdapterV2RuntimeInput & { readonly spawnConfig: AntigravityLaunchConfig },
  ) => Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    AcpErrors.AcpError | ProviderSetupError,
    Scope.Scope
  >;
  /** Override for tests: relayed Direct MCP server names. */
  readonly relayServers?: () => ReadonlyArray<string>;
  /** Override for tests: Skills access for `snapshotForCwd`. */
  readonly skillsAccess?: SkillsAccess;
  /** Override for tests: CLI sign-in store (`cli-sign-in/antigravity/<instanceId>`). */
  readonly cliSignIns?: () => CliSignInStore | undefined;
  /** Override for tests: Auth runner session starter (for sign-in, logout, and OAuth `refreshModels`). */
  readonly startAuthSession?: (input: AuthRunnerRunInput) => Promise<AuthRunnerHandle>;
  /** Override for tests: deterministic key generator for Auth runner processes. */
  readonly newAuthKey?: () => string;
  /** Override for tests: DO KV storage for warm secret-free catalog caching. */
  readonly kv?: KvStorage & { delete(key: string): unknown };
  /** Override for tests: CLI sign-in usage recorder (defaults to `environmentServices().usage.record`). */
  readonly recordDirectUsage?: (entries: ReadonlyArray<UsageEntry>) => void;
  /** Override for tests: clock for direct usage timestamps. */
  readonly now?: () => number;
  /** Override for tests: custom maintenance capabilities (defaults to `cliMaintenance(..., "antigravity")`). */
  readonly maintenance?: ProviderMaintenanceCapabilities;
}

const safeServices = () => {
  try {
    return environmentServices();
  } catch {
    return undefined;
  }
};

/** One instance of `AntigravityCliDriver` (`ProviderDriver.create`'s body), testable with optional overrides. */
export const createAntigravityCliInstance = Effect.fn("AntigravityCliDriver.create")(function* (
  input: {
    readonly instanceId: ProviderInstanceId;
    readonly displayName: string | undefined;
    readonly accentColor?: string | undefined;
    readonly enabled: boolean;
    readonly config: AntigravitySettings;
  },
  overrides: AntigravityCliInstanceOverrides = {},
) {
  const { instanceId, displayName, accentColor, enabled, config } = input;
  const random = yield* SecureRandom.SecureRandom;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const host = yield* ProviderHost.ProviderHost;
  const loggers = yield* ProviderEventLoggers.ProviderEventLoggers;
  const modelCatalog = yield* ModelCatalog.ModelCatalog;
  const currentCatalog = modelCatalog.current(ANTIGRAVITY_CLI_DRIVER);
  const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
  const makeNativeLogger = yield* makeAcpNativeLoggerFactory();
  const realMcpSessions = yield* McpProviderSessions.McpProviderSessions;

  const settings = { ...config, enabled } satisfies AntigravitySettings;
  const isOAuth = isOAuthAuthMethod(settings.authMethod);
  const authConfigIssue = antigravityCloudAuthIssue(settings);
  const relayTargetId = yield* Effect.promise(() => antigravityRelayTargetId(instanceId));
  const relayServers = overrides.relayServers ?? (() => environmentServices().relayServers());
  const skillsAccess = overrides.skillsAccess ?? environmentSkillsAccess();
  const getCliSignIns = overrides.cliSignIns ?? (() => safeServices()?.cliSignIns);
  const getKv = () => overrides.kv ?? safeServices()?.kv;
  const catalogKvKey = `${ANTIGRAVITY_CATALOG_CACHE_PREFIX}${relayTargetId}`;

  const spawnConfig: AntigravityLaunchConfig = {
    authMethod: settings.authMethod,
    instanceId,
    ...(settings.authMethod === "gemini-api-key" ? { relayTargetId } : {}),
    ...(settings.gcpProject ? { gcpProject: settings.gcpProject } : {}),
    ...(settings.gcpLocation ? { gcpLocation: settings.gcpLocation } : {}),
  };

  // Load secret-free cached models, thought_level options, and runtime modes from DO KV (zero Container spawn).
  const loadCachedCatalog = (): CachedAntigravityCatalog | undefined => {
    try {
      const raw = getKv()?.get<unknown>(catalogKvKey);
      return decodeCachedCatalog(raw).pipe(
        Option.filter((saved) => saved.authMethod === settings.authMethod),
        Option.getOrUndefined,
      );
    } catch {
      return undefined;
    }
  };
  let cachedCatalog: CachedAntigravityCatalog | undefined = loadCachedCatalog();
  let authExpired = false;

  const persistCachedCatalog = (
    models: ReadonlyArray<ServerProviderModel>,
    supportedRuntimeModes: ReadonlyArray<RuntimeMode>,
  ): void => {
    if (models.length === 0) return;
    const record: CachedAntigravityCatalog = {
      v: 1,
      authMethod: settings.authMethod,
      models: [...models],
      supportedRuntimeModes: [...supportedRuntimeModes],
      updatedAt: (overrides.now ?? Date.now)(),
    };
    cachedCatalog = record;
    try {
      getKv()?.put(catalogKvKey, record);
    } catch {
      // Cache persistence is best-effort and must never fail a session or refresh.
    }
  };

  const clearCachedCatalog = (): void => {
    cachedCatalog = undefined;
    try {
      getKv()?.delete(catalogKvKey);
    } catch {
      // Best-effort cleanup.
    }
  };

  // Persist last advertised runtime modes in State directory as secondary fallback beside DO KV.
  const runtimeModesPath = path.join(
    host.paths.stateDir,
    "providers",
    "antigravity",
    relayTargetId,
    "t3-runtime-modes.json",
  );
  const fileRememberedRuntimeModes = yield* fileSystem.readFileString(runtimeModesPath).pipe(
    Effect.map((contents) =>
      decodeRememberedRuntimeModes(contents).pipe(
        Option.filter((saved) => saved.authMethod === settings.authMethod),
        Option.map((saved) => saved.modes),
        Option.getOrUndefined,
      ),
    ),
    Effect.orElseSucceed(() => undefined),
  );
  const rememberedRuntimeModes = cachedCatalog?.supportedRuntimeModes ?? fileRememberedRuntimeModes;

  const continuationIdentity = defaultProviderContinuationIdentity({
    driverKind: ANTIGRAVITY_CLI_DRIVER,
    instanceId,
  });
  const stampIdentity = withInstanceIdentity({
    instanceId,
    driverKind: ANTIGRAVITY_CLI_DRIVER,
    displayName,
    accentColor,
    continuationGroupKey: continuationIdentity.continuationKey,
  });
  const sessions: CliSessions = new Map();

  const classifyModels = (draft: ServerProviderDraft): Effect.Effect<ServerProvider> =>
    currentCatalog.pipe(
      Effect.map((catalog) => {
        if (isOAuth) {
          const store = getCliSignIns();
          const signIn = store?.status(ANTIGRAVITY_SIGN_IN_DRIVER, instanceId);
          const signedIn = signIn?.signedIn === true;
          const effectiveSignedIn = signedIn && !authExpired;
          const canAuthenticate = authConfigIssue === null && store?.available === true;
          const hydratedDraft: ServerProviderDraft =
            effectiveSignedIn && authConfigIssue === null && draft.models.length === 0 && cachedCatalog !== undefined
              ? {
                  ...draft,
                  models: cachedCatalog.models,
                  supportedRuntimeModes: cachedCatalog.supportedRuntimeModes,
                }
              : !effectiveSignedIn
                ? { ...draft, models: [] }
                : draft;
          const stamped = stampIdentity(ModelCatalog.applyModelCatalog(hydratedDraft, catalog));
          if (authConfigIssue !== null) {
            return {
              ...stamped,
              auth: {
                ...stamped.auth,
                status: effectiveSignedIn ? ("authenticated" as const) : ("unauthenticated" as const),
                type: settings.authMethod,
                label: antigravityAuthLabel(settings.authMethod),
                canLogout: signedIn,
              },
              setup: { canAuthenticate: false, canInstall: false },
            };
          }
          if (effectiveSignedIn) {
            const { message: _uncheckedMessage, ...withoutMessage } = stamped;
            return {
              ...(stamped.status === "error" ? stamped : withoutMessage),
              status: stamped.status === "error" ? ("error" as const) : ("ready" as const),
              auth: {
                status: "authenticated" as const,
                type: settings.authMethod,
                label: antigravityAuthLabel(settings.authMethod),
                canLogout: true,
                ...(signIn?.accountHint ? { email: signIn.accountHint } : {}),
              },
              setup: { canAuthenticate, canInstall: false },
            };
          }
          const signInPrompt =
            settings.authMethod === "oauth-business"
              ? "Sign in with Gemini Enterprise to use Antigravity."
              : "Sign in with Google to use Antigravity.";
          return {
            ...stamped,
            status: stamped.status === "error" ? ("error" as const) : ("warning" as const),
            message: stamped.status === "error" ? stamped.message : signInPrompt,
            auth: {
              status: "unauthenticated" as const,
              type: settings.authMethod,
              label: antigravityAuthLabel(settings.authMethod),
              canLogout: signedIn,
            },
            setup: { canAuthenticate, canInstall: false },
          };
        }

        // `gemini-api-key` and refused `agent-platform`: never expose OAuth sign-in / Sign out button.
        const hydratedApiDraft: ServerProviderDraft =
          settings.authMethod === "gemini-api-key" &&
          authConfigIssue === null &&
          draft.status !== "error" &&
          draft.models.length === 0 &&
          cachedCatalog !== undefined
            ? {
                ...draft,
                status: "ready",
                models: cachedCatalog.models,
                supportedRuntimeModes: cachedCatalog.supportedRuntimeModes,
              }
            : draft;
        const stamped = stampIdentity(ModelCatalog.applyModelCatalog(hydratedApiDraft, catalog));
        const { message: _msg, ...withoutMsg } = stamped;
        const base =
          settings.authMethod === "gemini-api-key" &&
          authConfigIssue === null &&
          hydratedApiDraft.status === "ready" &&
          draft.models.length === 0 &&
          cachedCatalog !== undefined
            ? withoutMsg
            : stamped;
        return {
          ...base,
          auth: { ...base.auth, canLogout: false },
          setup: {
            canAuthenticate: false,
            canInstall: false,
          },
        };
      }),
    );

  const recordDirectUsage =
    overrides.recordDirectUsage ??
    ((entries: ReadonlyArray<UsageEntry>) => {
      const services = environmentServices();
      services.usage.record(
        entries,
        services.modelEndpoints?.() ?? EMPTY_ENDPOINTS,
        DateTime.toEpochMillis(DateTime.nowUnsafe()),
      );
    });

  const makeRuntime = Effect.fn("AntigravityCliDriver.makeRuntime")(function* (
    runtimeInput: AntigravityAdapterV2RuntimeInput,
  ): Effect.fn.Return<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    AcpErrors.AcpError | ProviderSetupError,
    Scope.Scope
  > {
    if (authConfigIssue !== null) {
      return yield* new ProviderSetupError({
        instanceId,
        operation: "configure",
        detail: authConfigIssue,
      });
    }
    const {
      processEnvironment,
      mcpServers: _mcp,
      acpMcpServers: _acp,
      httpMcpServers: inputHttpMcpServers,
      ...options
    } = runtimeInput;
    const threadId = processEnvironment?.T3CODE_THREAD_ID;
    const spawnT3Mcp = resolveAntigravityT3Mcp(inputHttpMcpServers, processEnvironment);
    const fromContext = yield* CliSpawn;
    const session =
      fromContext ??
      (typeof threadId === "string"
        ? [...sessions.values()].reverse().find((candidate) => candidate.thread === threadId)
        : undefined);
    const directRelayServerNames = session === undefined ? [] : relayServers();
    const runtimeSpawnConfig: AntigravityLaunchConfig = {
      ...spawnConfig,
      mcpRelay: session !== undefined,
    };
    // Both `t3-code` and Direct MCP relay servers are written into `${GEMINI_HOME}/config/mcp_config.json` by
    // `t3flare-antigravity` so `agy` 1.5.19 lazy-loads all tools via `call_mcp_tool` instead of silently dropping
    // tools past its 48 KB ACP eager-loading cutoff. Pass only non-config overrides (empty on normal session start).
    const relayActivation = mergeAntigravityMcpActivation(
      inputHttpMcpServers === undefined ? undefined : { httpMcpServers: inputHttpMcpServers },
      spawnT3Mcp?.server ?? null,
      directRelayServerNames,
    );
    const spawnEnv: Record<string, string> = {
      ...(typeof threadId === "string" ? { T3CODE_THREAD_ID: threadId } : {}),
      ...(spawnT3Mcp === null
        ? {}
        : {
            T3_MCP_URL: spawnT3Mcp.url,
            T3_MCP_BEARER_TOKEN: spawnT3Mcp.bearerToken,
            ...(spawnT3Mcp.toolExposure === undefined ? {} : { T3_MCP_TOOL_EXPOSURE: spawnT3Mcp.toolExposure }),
          }),
    };

    const rawRuntime =
      overrides.makeRuntime !== undefined
        ? yield* overrides.makeRuntime({
            ...options,
            ...relayActivation,
            clientFileReads: false,
            ...(processEnvironment === undefined ? {} : { processEnvironment }),
            spawnConfig: runtimeSpawnConfig,
          })
        : yield* Effect.gen(function* () {
            const scopedSpawner = ChildProcessSpawner.make((command) => {
              const spawned = spawner.spawn(command).pipe(Effect.provideService(AntigravitySpawn, runtimeSpawnConfig));
              return session === undefined ? spawned : spawned.pipe(Effect.provideService(CliSpawn, session));
            });
            return yield* makeAntigravityAcpRuntime({
              ...options,
              ...relayActivation,
              authMethod: settings.authMethod,
              // Host-bound fs/read_text_file is disabled: `agy` uses its own native tools inside the Container.
              clientFileReads: false,
              requestLogger: (event) =>
                Effect.andThen(
                  LIFECYCLE.has(event.method) && event.status !== "started"
                    ? Effect.sync(() =>
                        workersLog("log", {
                          t3flare: "acp-request",
                          cli: "antigravity",
                          method: event.method,
                          status: event.status,
                        }),
                      )
                    : Effect.void,
                  options.requestLogger?.(event) ?? Effect.void,
                ),
              childProcessSpawner: scopedSpawner,
              spawn: {
                command: "antigravity",
                args: ["acp"],
                cwd: options.cwd,
                env: spawnEnv,
                extendEnv: false,
                shell: false,
              },
              ownDetachedProcessGroup: true,
              ownDescendantProcessGroups: false,
              linuxCgroupController: null,
              processGroupPlatform: "linux",
            }).pipe(Effect.provideService(SecureRandom.SecureRandom, random));
          });

    const baseRuntime = {
      ...rawRuntime,
      setMode: (modeId: string) =>
        rawRuntime.getModeState.pipe(
          Effect.flatMap((modeState) => rawRuntime.setMode(antigravitySessionMode(modeId, modeState))),
        ),
      start: () =>
        rawRuntime
          .start()
          .pipe(
            Effect.tapError((cause): Effect.Effect<void> =>
              options.onAuthorizationUrl === undefined && isAntigravitySignInRequiredError(cause)
                ? onAuthRequired
                : Effect.void,
            ),
          ),
      loadSession: (sessionId, activation) =>
        rawRuntime.loadSession(
          sessionId,
          mergeAntigravityMcpActivation(activation, spawnT3Mcp?.server ?? null, directRelayServerNames),
        ),
      resumeSession: (sessionId, activation) =>
        rawRuntime.resumeSession(
          sessionId,
          mergeAntigravityMcpActivation(activation, spawnT3Mcp?.server ?? null, directRelayServerNames),
        ),
      forkSession: (sessionId, activation, meta) =>
        rawRuntime.forkSession(
          sessionId,
          mergeAntigravityMcpActivation(activation, spawnT3Mcp?.server ?? null, directRelayServerNames),
          meta,
        ),
    } satisfies typeof rawRuntime;

    // ADR-0051 §5, SPI-1464: record ACP usage ONLY for direct OAuth/Enterprise turns; `gemini-api-key` turns are
    // counted solely by the Model relay so there is zero double-counting.
    return isOAuth
      ? wrapAntigravityDirectUsageRuntime(baseRuntime, {
          active: () => session?.directCliSignIn !== false,
          sessionId: () => session?.process?.key ?? session?.thread ?? "",
          fallbackModel: () => session?.model,
          record: recordDirectUsage,
          ...(overrides.now === undefined ? {} : { now: overrides.now }),
        })
      : baseRuntime;
  });

  const makeDisposableRuntime = Effect.fn("AntigravityCliDriver.makeDisposableRuntime")(function* (input: {
    readonly onAuthorizationUrl?: (url: string) => Effect.Effect<void, AcpErrors.AcpError>;
  }) {
    if (isOAuth) {
      if (authConfigIssue !== null) {
        return yield* new ProviderSetupError({
          instanceId,
          operation: "configure",
          detail: authConfigIssue,
        });
      }
      if (overrides.makeRuntime !== undefined) {
        return yield* makeRuntime({
          cwd: overrides.disposableCwd?.() ?? `${CLI_HOMES}/auth-refresh`,
          mcpServers: [],
          ...(input.onAuthorizationUrl ? { onAuthorizationUrl: input.onAuthorizationUrl } : {}),
        });
      }
      const store = getCliSignIns();
      const bundle =
        store === undefined
          ? undefined
          : yield* Effect.promise(() => store.load(ANTIGRAVITY_SIGN_IN_DRIVER, instanceId).catch(() => undefined));
      const tokenFile = bundle?.files[ANTIGRAVITY_AUTH_TOKEN_FILE];
      if (bundle === undefined || typeof tokenFile !== "string" || tokenFile.length === 0) {
        return yield* new ProviderSetupError({
          instanceId,
          operation: "start",
          detail: "Sign in to Antigravity in provider settings before refreshing models.",
        });
      }
      const key = (overrides.newAuthKey ?? (() => `proc-${crypto.randomUUID()}`))();
      const runnerInput = antigravityAuthRunnerInput({
        action: "refresh",
        key,
        authMethod: settings.authMethod as AntigravityOAuthMethod,
        ...(settings.gcpProject ? { gcpProject: settings.gcpProject } : {}),
        ...(settings.gcpLocation ? { gcpLocation: settings.gcpLocation } : {}),
        authFiles: bundle.files,
        timeoutMs: MODEL_REFRESH_TIMEOUT_MS,
      });
      const authSpawner = makeAuthRunnerChildProcessSpawner(
        runnerInput,
        overrides.startAuthSession ?? defaultStartAuthSession,
      );
      const rawRuntime = yield* makeAntigravityAcpRuntime({
        cwd: `${CLI_HOMES}/${key}`,
        mcpServers: [],
        authMethod: settings.authMethod,
        clientFileReads: false,
        ...(input.onAuthorizationUrl ? { onAuthorizationUrl: input.onAuthorizationUrl } : {}),
        childProcessSpawner: authSpawner,
        spawn: {
          command: "antigravity",
          args: ["acp"],
          cwd: `${CLI_HOMES}/${key}`,
          env: {},
          extendEnv: false,
          shell: false,
        },
        ownDetachedProcessGroup: true,
        ownDescendantProcessGroups: false,
        linuxCgroupController: null,
        processGroupPlatform: "linux",
      }).pipe(Effect.provideService(SecureRandom.SecureRandom, random));
      return {
        ...rawRuntime,
        setMode: (modeId: string) =>
          rawRuntime.getModeState.pipe(
            Effect.flatMap((modeState) => rawRuntime.setMode(antigravitySessionMode(modeId, modeState))),
          ),
      } satisfies typeof rawRuntime;
    }

    const cwd = (overrides.disposableCwd ?? defaultDisposableCwd)();
    if (cwd === undefined) {
      return yield* new ProviderSetupError({
        instanceId,
        operation: "start",
        detail: "Create a Project first to connect or refresh Antigravity models.",
      });
    }
    return yield* makeRuntime({
      cwd,
      mcpServers: [],
      ...(input.onAuthorizationUrl ? { onAuthorizationUrl: input.onAuthorizationUrl } : {}),
    });
  });

  const saveCurrentCatalog = Effect.fn("AntigravityCliDriver.saveCurrentCatalog")(function* () {
    const snap = yield* provider.snapshot.getSnapshot;
    if (snap.models.length > 0) {
      persistCachedCatalog(snap.models, snap.supportedRuntimeModes ?? []);
    }
  });

  const publishCatalog = Effect.fn("AntigravityCliDriver.publishCatalog")(function* (
    started: AcpSessionRuntime.AcpSessionRuntimeStartResult,
    runtime: Pick<AcpSessionRuntime.AcpSessionRuntime["Service"], "getEvents" | "drainEvents" | "setModel">,
  ): Effect.fn.Return<void, never, Scope.Scope> {
    authExpired = false;
    yield* provider.onSessionStarted(started);
    yield* authFlow.onSignedInElsewhere;
    yield* Stream.runForEach(runtime.getEvents(), (event) => {
      if (event._tag === "EventStreamBarrier") {
        return Deferred.succeed(event.acknowledge, undefined).pipe(Effect.asVoid);
      }
      if (event._tag === "ConfigOptionsUpdated") {
        return provider.onConfigOptionsUpdated(event.configOptions, { fromCatalogProbe: true });
      }
      return event._tag === "AvailableCommandsUpdated"
        ? provider.onAvailableCommands(event.availableCommands)
        : Effect.void;
    }).pipe(Effect.forkScoped);
    const configOptions = started.sessionSetupResult.configOptions ?? [];
    const current = configOptions.find((option) => option.id === "model")?.currentValue;
    if (antigravityThinkingConfig(configOptions) !== undefined && typeof current === "string") {
      for (const model of [...antigravityModelOptions(configOptions), { value: current }]) {
        yield* runtime.setModel(model.value).pipe(Effect.ignore);
      }
    }
    yield* runtime.drainEvents;
    yield* saveCurrentCatalog();
  }, Effect.scoped);

  const probeModelsOnce = Effect.fn("AntigravityCliDriver.probeModelsOnce")(function* (): Effect.fn.Return<
    void,
    AcpErrors.AcpError | ProviderSetupError,
    Scope.Scope
  > {
    const runtime = yield* makeDisposableRuntime({});
    const started = yield* runtime.start();
    yield* publishCatalog(started, runtime);
  }, Effect.scoped);

  const onAuthRequired: Effect.Effect<void> = Effect.suspend(() => {
    authExpired = true;
    clearCachedCatalog();
    return provider.onAuthRequired;
  });

  const noopAuthFlow: Pick<AntigravityAuth, "withProcess" | "onSignedInElsewhere"> = {
    withProcess: (_stop, task) => task,
    onSignedInElsewhere: Effect.void,
  };

  const cliAuthFlow: AntigravityAuth | undefined = isOAuth
    ? yield* makeAntigravityCliAuth({
        instanceId,
        authMethod: settings.authMethod as AntigravityOAuthMethod,
        gcpProject: settings.gcpProject,
        gcpLocation: settings.gcpLocation,
        onSignedIn: Effect.suspend(() => {
          authExpired = false;
          return provider.snapshot.refresh.pipe(
            Effect.asVoid,
            Effect.andThen(
              probeModelsOnce().pipe(
                Effect.timeoutOrElse({
                  duration: Duration.millis(MODEL_REFRESH_TIMEOUT_MS),
                  orElse: () => Effect.void,
                }),
                Effect.ignore,
              ),
            ),
          );
        }),
        onSignedOut: Effect.suspend(() => {
          authExpired = false;
          clearCachedCatalog();
          return provider.onSignedOut;
        }),
        ...(overrides.cliSignIns === undefined ? {} : { cliSignIns: overrides.cliSignIns }),
        ...(overrides.startAuthSession === undefined ? {} : { startSession: overrides.startAuthSession }),
        ...(overrides.newAuthKey === undefined ? {} : { newKey: overrides.newAuthKey }),
      })
    : undefined;

  const authFlow: Pick<AntigravityAuth, "withProcess" | "onSignedInElsewhere"> = cliAuthFlow ?? noopAuthFlow;

  // Never spawns a Container: readiness comes from the pinned Workspace image version, config validation,
  // `cliSignInStore` status, and warm DO KV catalog cache.
  const probe = Effect.gen(function* () {
    yield* modelCatalog.refreshInBackground;
    if (authConfigIssue !== null) {
      return yield* new ProviderSetupError({
        instanceId,
        operation: "configure",
        detail: authConfigIssue,
      });
    }
    return {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true, audio: true, embeddedContext: true },
        sessionCapabilities: { list: {}, resume: {} },
      },
      authMethods: [{ id: settings.authMethod, name: antigravityAuthLabel(settings.authMethod) }],
      agentInfo: {
        name: "antigravity-acp",
        title: "Google Antigravity",
        version: CLIS.antigravity.version,
      },
    };
  });

  // In-app updates (ADR-0037, SPI-1465): on prod, t3's provider-update button lands an Antigravity CLI bump and the
  // provider card shows version advisories from Google's official manifest.
  const maintenance = overrides.maintenance ?? cliMaintenance(ANTIGRAVITY_CLI_DRIVER, "antigravity");
  const provider = yield* makeAntigravityProvider(settings, {
    stampIdentity: classifyModels,
    probe,
    auth: { type: settings.authMethod, label: antigravityAuthLabel(settings.authMethod) },
    resolveMaintenance: Effect.succeed(maintenance),
    ...(rememberedRuntimeModes ? { rememberedRuntimeModes } : {}),
    rememberRuntimeModes: (modes) =>
      Effect.sync(() => {
        if (cachedCatalog !== undefined) {
          persistCachedCatalog(cachedCatalog.models, modes);
        }
      }).pipe(
        Effect.andThen(
          writeFileStringAtomically({
            filePath: runtimeModesPath,
            contents: encodeRememberedRuntimeModes({ authMethod: settings.authMethod, modes }),
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
            Effect.catch(() => Effect.logWarning("Could not save Antigravity permission modes.")),
          ),
        ),
      ),
    supportsTextGeneration: Effect.succeed(false),
  }).pipe(
    Effect.mapError(
      (cause) =>
        new ProviderDriverError({
          driver: ANTIGRAVITY_CLI_DRIVER,
          instanceId,
          detail: "Could not prepare the Antigravity provider status.",
          cause,
        }),
    ),
  );
  const snapshot = yield* withCliVersionAdvisory(provider.snapshot, maintenance, host);

  const defaultModel = currentCatalog.pipe(Effect.map((catalog) => catalog?.defaultChatModel));
  const relayed = t3McpForCli(realMcpSessions, () => environmentServices().t3McpUrl());

  // Layer over stock `makeAntigravityAcpAdapterFlavor` (omitting `profileDirectory` so no host `node:sqlite` runs),
  // adding only auto-allow for relayed Direct MCP servers so the MCP relay owns their approval cards.
  const stockFlavor = makeAntigravityAcpAdapterFlavor({
    instanceId,
    selfInvocation: SELF_INVOCATION,
    makeRuntime,
    withProcess: authFlow.withProcess,
    defaultModel,
    supportsNativeGoals: provider.snapshot.getSnapshot.pipe(
      Effect.map((snapshot) => snapshot.slashCommands?.some((command) => command.name === "goal") === true),
    ),
    onSessionStarted: (started, cwd, session) =>
      Effect.suspend(() => {
        authExpired = false;
        return provider
          .onSessionStarted(started, cwd, session)
          .pipe(Effect.andThen(saveCurrentCatalog()), Effect.andThen(authFlow.onSignedInElsewhere));
      }),
    onSessionEvent: (event, cwd) => {
      if (event._tag === "ConfigOptionsUpdated") {
        return provider.onConfigOptionsUpdated(event.configOptions).pipe(Effect.andThen(saveCurrentCatalog()));
      }
      return event._tag === "AvailableCommandsUpdated"
        ? provider.onAvailableCommands(event.availableCommands, cwd)
        : Effect.void;
    },
    continuationRequests,
    nativeLogging: (threadId) =>
      makeNativeLogger({
        nativeEventLogger: loggers.native,
        provider: ANTIGRAVITY_CLI_DRIVER,
        threadId,
      }),
    random,
    fileSystem,
    path,
    host,
  });

  const adapter = yield* makeAcpAdapterV2({
    instanceId,
    flavor: {
      ...stockFlavor,
      permissionDisposition: antigravityCloudPermissionDisposition(relayServers),
    },
    selfInvocation: SELF_INVOCATION,
    continuationRequests,
    nativeLogging: (threadId) =>
      makeNativeLogger({
        nativeEventLogger: loggers.native,
        provider: ANTIGRAVITY_CLI_DRIVER,
        threadId,
      }),
  }).pipe(Effect.provideService(McpProviderSessions.McpProviderSessions, relayed));

  const refreshModels = Effect.fn("AntigravityCliDriver.refreshModels")(
    function* () {
      const processScope = yield* Scope.make();
      yield* Effect.addFinalizer((exit) => Scope.close(processScope, exit));
      yield* authFlow
        .withProcess(Scope.close(processScope, Exit.void), probeModelsOnce())
        .pipe(Effect.provideService(Scope.Scope, processScope));
    },
    Effect.scoped,
    Effect.timeoutOrElse({
      duration: Duration.millis(MODEL_REFRESH_TIMEOUT_MS),
      orElse: () =>
        Effect.fail(
          new ProviderDriverError({
            driver: ANTIGRAVITY_CLI_DRIVER,
            instanceId,
            detail: `Antigravity model refresh timed out after ${MODEL_REFRESH_TIMEOUT_MS / 1_000} s (MODEL_REFRESH_TIMEOUT_MS). Try again or check your Antigravity settings.`,
          }),
        ),
    }),
    Effect.tapError((cause) => (isAntigravitySignInRequiredError(cause) ? onAuthRequired : Effect.void)),
    Effect.mapError((cause) =>
      cause._tag === "ProviderDriverError"
        ? cause
        : new ProviderDriverError({
            driver: ANTIGRAVITY_CLI_DRIVER,
            instanceId,
            detail: isAntigravitySignInRequiredError(cause)
              ? isOAuth
                ? "Sign in to Antigravity in provider settings before refreshing models."
                : "Connect Antigravity in provider settings before refreshing models."
              : cause._tag === "ProviderSetupError" &&
                  (cause.operation === "configure" || cause.operation === "resolve" || cause.operation === "start")
                ? cause.detail
                : cause._tag === "AcpTransportError" &&
                    isProviderSetupError(cause.cause) &&
                    cause.cause.operation === "runtime"
                  ? cause.cause.detail
                  : refreshFailureDetail(cause),
            cause,
          }),
    ),
  );

  return {
    instanceId,
    driverKind: ANTIGRAVITY_CLI_DRIVER,
    continuationIdentity,
    displayName,
    accentColor,
    enabled,
    snapshot,
    snapshotForCwd: (cwd) =>
      !enabled
        ? snapshot.getSnapshot
        : provider.snapshotForCwd(cwd).pipe(
            Effect.flatMap((machine) => cliSnapshotForCwd(machine, cwd, skillsAccess, "antigravity", false)),
            Effect.mapError(
              (cause) =>
                new ProviderDriverError({
                  driver: ANTIGRAVITY_CLI_DRIVER,
                  instanceId,
                  detail: "Failed to read the Workspace's skills.",
                  cause,
                }),
            ),
          ),
    // `agy` 1.5.19 steers a running turn with the next prompt in-place (`steerRestartsTurn: false`).
    orchestrationAdapter: wrapCliAdapter(provideSessionSpawn(adapter), {
      sessions,
      steerRestartsTurn: false,
    }),
    textGeneration: makePiDurableTextGeneration(),
    ...(cliAuthFlow === undefined ? {} : { auth: cliAuthFlow.controller }),
    refreshModels,
  } satisfies ProviderInstance;
});

export const AntigravityCliDriver: ProviderDriver<AntigravitySettings, AntigravityCliDriverEnv> = {
  driverKind: ANTIGRAVITY_CLI_DRIVER,
  metadata: { displayName: "Antigravity", supportsMultipleInstances: true },
  configSchema: AntigravitySettings,
  defaultConfig: () => decodeSettings({}),
  create: (input) => createAntigravityCliInstance(input),
};
