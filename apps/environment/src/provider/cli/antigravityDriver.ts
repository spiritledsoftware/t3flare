// @effect-diagnostics effectFnOpportunity:off
// Google Antigravity CLI (`agy`) in the Cloud Environment (SPI-1463; ADR-0051, ADR-0001): layers over stock t3code's
// Antigravity ACP stack (`AntigravityAdapterV2`, `AntigravityProtocol`, `AntigravityAcpSupport`, `AntigravityProvider`,
// `AntigravityAuth`) while keeping host-bound pieces off workerd (`clientFileReads: false`, no host `node:sqlite`,
// pinned Workspace image version without spawning a Container, `makePiDurableTextGeneration()`, and `wrapCliAdapter`
// for Container holds, Turn limit, Park after, and HTTP MCP relay for `t3-code` and Direct servers).
//
// Supported in SPI-1463: `gemini-api-key` routed through the Model relay (`ag-<hash>` target + per-process Handle;
// ADR-0016). `agent-platform` is refused per M0 verification (ADR-0051 §4, ADR-0024). `oauth-personal` and
// `oauth-business` direct CLI sign-in belong to SPI-1464 (after SPI-1461 Auth runner) and fail gracefully here without
// affecting boot.
import {
  AntigravitySettings,
  isSecretReference,
  ProviderDriverKind,
  type ProviderInstanceId,
  ProviderSetupError,
  RuntimeMode,
  type ServerProvider,
  settingsSecretLiteral,
} from "@t3tools/contracts";
import { ANTIGRAVITY_AGENT_PLATFORM_REFUSED_MESSAGE, antigravityRelayTargetId } from "@t3flare/models/relay";
import { CLIS } from "@t3flare/sandbox-image/clis";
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
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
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
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as AcpErrors from "effect-acp/errors";
import {
  makeAntigravityAcpAdapterFlavor,
  type AntigravityAdapterV2RuntimeInput,
} from "t3/src/orchestration-v2/Adapters/AntigravityAdapterV2.ts";
import { makeAntigravityAuth, type AntigravityAuth } from "t3/src/provider/AntigravityAuth.ts";
import { makeAntigravityProvider } from "t3/src/provider/AntigravityProvider.ts";
import { antigravityAuthLabel, isAntigravitySignInRequiredError } from "t3/src/provider/antigravityAuthSupport.ts";
import {
  antigravityModelOptions,
  antigravityPermissionDisposition,
  antigravitySessionMode,
  antigravityThinkingConfig,
  makeAntigravityAcpRuntime,
} from "t3/src/provider/acp/AntigravityAcpSupport.ts";

import { ANTIGRAVITY_OAUTH_UNAVAILABLE_MESSAGE, type AntigravityLaunchConfig } from "../../agents/acpProfiles.ts";
import { environmentServices } from "../../agents/bindings.ts";
import { relayUrl } from "../../agents/cliProfiles.ts";
import { workersLog } from "../../platform/workersLog.ts";
import { cliSnapshotForCwd, environmentSkillsAccess, type SkillsAccess } from "../skills.ts";
import { makePiDurableTextGeneration } from "../textGeneration.ts";
import { t3McpForCli } from "./relayedMcp.ts";
import { CliSpawn, type CliSessions, wrapCliAdapter } from "./wrapper.ts";

export const ANTIGRAVITY_CLI_DRIVER = ProviderDriverKind.make("antigravity");

const decodeSettings = Schema.decodeSync(AntigravitySettings);
const isAcpRequestError = Schema.is(AcpErrors.AcpRequestError);
const isProviderSetupError = Schema.is(ProviderSetupError);
const isAcpErrorDetails = Schema.is(Schema.Struct({ details: Schema.String }));
const RememberedRuntimeModes = Schema.fromJsonString(
  Schema.Struct({ authMethod: Schema.String, modes: Schema.Array(RuntimeMode) }),
);
const decodeRememberedRuntimeModes = Schema.decodeUnknownOption(RememberedRuntimeModes);
const encodeRememberedRuntimeModes = Schema.encodeSync(RememberedRuntimeModes);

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

/** Validates `AntigravitySettings` for the Cloud Environment; returns null when runnable in SPI-1463, else the reason. */
export const antigravityCloudAuthIssue = (
  settings: Pick<AntigravitySettings, "authMethod" | "apiKey" | "gcpProject" | "gcpLocation">,
): string | null => {
  switch (settings.authMethod) {
    case "agent-platform":
      return ANTIGRAVITY_AGENT_PLATFORM_REFUSED_MESSAGE;
    case "oauth-personal":
    case "oauth-business":
      return ANTIGRAVITY_OAUTH_UNAVAILABLE_MESSAGE;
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

const isHttpMcpServer = (server: EffectAcpSchema.McpServer): boolean => "type" in server && server.type === "http";

/**
 * Merges a caller-supplied ACP activation's HTTP MCP servers (such as `forkSession`'s target-thread `t3-code` token)
 * with t3flare's Direct MCP relay servers, dropping any stdio bridge entries so `t3flare-no-self-invocation` never
 * reaches `agy`.
 */
export const mergeAntigravityMcpActivation = (
  activation: AcpSessionRuntime.AcpSessionActivationOptions | undefined,
  fallbackT3Own: ReadonlyArray<EffectAcpSchema.McpServer>,
  directRelayServers: ReadonlyArray<EffectAcpSchema.McpServer>,
): AcpSessionRuntime.AcpSessionActivationOptions => {
  const baseHttp =
    activation?.httpMcpServers !== undefined ? activation.httpMcpServers.filter(isHttpMcpServer) : fallbackT3Own;
  const seenNames = new Set(baseHttp.map((server) => server.name));
  const merged: ReadonlyArray<EffectAcpSchema.McpServer> = [
    ...baseHttp,
    ...directRelayServers.filter((server) => server.name !== "t3-code" && !seenNames.has(server.name)),
  ];
  return {
    ...activation,
    mcpServers: merged,
    acpMcpServers: [],
    httpMcpServers: merged,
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

/** Picks a ready Project Workspace path for disposable connect/refresh sessions until SPI-1461 Auth runner lands. */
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
  /** Override for tests or SPI-1464 Auth runner: supplies a disposable runtime cwd (e.g. an Auth runner Container). */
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
}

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
  const authConfigIssue = antigravityCloudAuthIssue(settings);
  const relayTargetId = yield* Effect.promise(() => antigravityRelayTargetId(instanceId));
  const relayServers = overrides.relayServers ?? (() => environmentServices().relayServers());
  const skillsAccess = overrides.skillsAccess ?? environmentSkillsAccess();

  const spawnConfig: AntigravityLaunchConfig = {
    authMethod: settings.authMethod,
    ...(settings.authMethod === "gemini-api-key" ? { relayTargetId } : {}),
    ...(settings.gcpProject ? { gcpProject: settings.gcpProject } : {}),
    ...(settings.gcpLocation ? { gcpLocation: settings.gcpLocation } : {}),
  };

  // Persist last advertised runtime modes (whether `agy` offers Auto) in the State directory across DO evictions.
  const runtimeModesPath = path.join(
    host.paths.stateDir,
    "providers",
    "antigravity",
    relayTargetId,
    "t3-runtime-modes.json",
  );
  const rememberedRuntimeModes = yield* fileSystem.readFileString(runtimeModesPath).pipe(
    Effect.map((contents) =>
      decodeRememberedRuntimeModes(contents).pipe(
        Option.filter((saved) => saved.authMethod === settings.authMethod),
        Option.map((saved) => saved.modes),
        Option.getOrUndefined,
      ),
    ),
    Effect.orElseSucceed(() => undefined),
  );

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
        const stamped = stampIdentity(ModelCatalog.applyModelCatalog(draft, catalog));
        // Binary is baked into the Workspace image (never host-installed, ADR-0024).
        // For API-key modes, keys are configured in Settings (no OAuth sign-in / Sign out button);
        // OAuth `canAuthenticate` / `canLogout` come online in SPI-1464.
        return {
          ...stamped,
          auth: { ...stamped.auth, canLogout: false },
          setup: {
            canAuthenticate: false,
            canInstall: false,
          },
        };
      }),
    );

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
    const t3Endpoint = processEnvironment?.T3_ACP_MCP_ENDPOINT;
    const t3Authorization = processEnvironment?.T3_ACP_MCP_AUTHORIZATION;
    const t3Own: ReadonlyArray<EffectAcpSchema.McpServer> =
      typeof t3Endpoint === "string" && typeof t3Authorization === "string"
        ? [
            {
              type: "http",
              name: "t3-code",
              url: t3Endpoint,
              headers: [{ name: "Authorization", value: t3Authorization }],
            } as EffectAcpSchema.McpServer,
          ]
        : [];
    const fromContext = yield* CliSpawn;
    const session =
      fromContext ??
      (typeof threadId === "string"
        ? [...sessions.values()].reverse().find((candidate) => candidate.thread === threadId)
        : undefined);
    const directRelayServers: ReadonlyArray<EffectAcpSchema.McpServer> =
      session === undefined
        ? []
        : relayServers().map(
            (name) =>
              ({
                type: "http" as const,
                name,
                url: relayUrl(name),
                headers: [{ name: "Authorization", value: `Bearer ${session.toolHandle}` }],
              }) as EffectAcpSchema.McpServer,
          );
    const relayActivation = mergeAntigravityMcpActivation(
      inputHttpMcpServers === undefined ? undefined : { httpMcpServers: inputHttpMcpServers },
      t3Own,
      directRelayServers,
    );

    const rawRuntime =
      overrides.makeRuntime !== undefined
        ? yield* overrides.makeRuntime({
            ...options,
            ...relayActivation,
            clientFileReads: false,
            ...(processEnvironment === undefined ? {} : { processEnvironment }),
            spawnConfig,
          })
        : yield* Effect.gen(function* () {
            const scopedSpawner = ChildProcessSpawner.make((command) => {
              const spawned = spawner.spawn(command).pipe(Effect.provideService(AntigravitySpawn, spawnConfig));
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
                env: typeof threadId === "string" ? { T3CODE_THREAD_ID: threadId } : {},
                extendEnv: false,
                shell: false,
              },
              ownDetachedProcessGroup: true,
              ownDescendantProcessGroups: false,
              linuxCgroupController: null,
              processGroupPlatform: "linux",
            }).pipe(Effect.provideService(SecureRandom.SecureRandom, random));
          });

    return {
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
                ? provider.onAuthRequired
                : Effect.void,
            ),
          ),
      loadSession: (sessionId, activation) =>
        rawRuntime.loadSession(sessionId, mergeAntigravityMcpActivation(activation, t3Own, directRelayServers)),
      resumeSession: (sessionId, activation) =>
        rawRuntime.resumeSession(sessionId, mergeAntigravityMcpActivation(activation, t3Own, directRelayServers)),
      forkSession: (sessionId, activation, meta) =>
        rawRuntime.forkSession(sessionId, mergeAntigravityMcpActivation(activation, t3Own, directRelayServers), meta),
    } satisfies typeof rawRuntime;
  });

  const makeDisposableRuntime = Effect.fn("AntigravityCliDriver.makeDisposableRuntime")(function* (input: {
    readonly onAuthorizationUrl?: (url: string) => Effect.Effect<void, AcpErrors.AcpError>;
  }) {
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

  const publishCatalog = Effect.fn("AntigravityCliDriver.publishCatalog")(function* (
    started: AcpSessionRuntime.AcpSessionRuntimeStartResult,
    runtime: Pick<AcpSessionRuntime.AcpSessionRuntime["Service"], "getEvents" | "drainEvents" | "setModel">,
  ) {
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
  }, Effect.scoped);

  const authFlow: AntigravityAuth = yield* makeAntigravityAuth({
    instanceId,
    makeRuntime: makeDisposableRuntime,
    onAuthenticated: publishCatalog,
    onSignedOut: Effect.suspend(() => provider.onSignedOut),
    usesBrowser: false,
  });

  // Never spawns a Container: readiness comes from the pinned Workspace image version and config validation.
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

  const provider = yield* makeAntigravityProvider(settings, {
    stampIdentity: classifyModels,
    probe,
    auth: { type: settings.authMethod, label: antigravityAuthLabel(settings.authMethod) },
    maintenanceCapabilities: makeManualOnlyProviderMaintenanceCapabilities({
      provider: ANTIGRAVITY_CLI_DRIVER,
      packageName: null,
    }),
    ...(rememberedRuntimeModes ? { rememberedRuntimeModes } : {}),
    rememberRuntimeModes: (modes) =>
      writeFileStringAtomically({
        filePath: runtimeModesPath,
        contents: encodeRememberedRuntimeModes({ authMethod: settings.authMethod, modes }),
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.catch(() => Effect.logWarning("Could not save Antigravity permission modes.")),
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
      provider.onSessionStarted(started, cwd, session).pipe(Effect.andThen(authFlow.onSignedInElsewhere)),
    onSessionEvent: (event, cwd) => {
      if (event._tag === "ConfigOptionsUpdated") {
        return provider.onConfigOptionsUpdated(event.configOptions);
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
        .withProcess(
          Scope.close(processScope, Exit.void),
          Effect.gen(function* () {
            const runtime = yield* makeDisposableRuntime({});
            const started = yield* runtime.start();
            yield* publishCatalog(started, runtime);
          }),
        )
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
    Effect.tapError((cause) => (isAntigravitySignInRequiredError(cause) ? provider.onAuthRequired : Effect.void)),
    Effect.mapError((cause) =>
      cause._tag === "ProviderDriverError"
        ? cause
        : new ProviderDriverError({
            driver: ANTIGRAVITY_CLI_DRIVER,
            instanceId,
            detail: isAntigravitySignInRequiredError(cause)
              ? "Connect Antigravity in provider settings before refreshing models."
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
    snapshot: provider.snapshot,
    snapshotForCwd: (cwd) =>
      !enabled
        ? provider.snapshot.getSnapshot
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
    // API-key instances have no OAuth sign-in or `/logout` prompt interception; SPI-1464 wires `authFlow.controller` for OAuth modes.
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
