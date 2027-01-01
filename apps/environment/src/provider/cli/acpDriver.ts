// @effect-diagnostics effectFnOpportunity:off
// Claude Code and OpenCode in the Cloud Environment (step 4b, plan §3 with the review's F1, F2, F4, F7, F9): t3's own
// kinds (`claudeAgent` "Claude", `opencode` "OpenCode"), so the stock clients' names and icons apply, each built on
// t3's generic ACP adapter (`makeAcpAdapter`) with a flavor of ours, running `claude-agent-acp` or `opencode acp` in
// the Workspace's Container through 4a's process channel. Readiness is the image's version and the Model endpoints whose
// API the CLI speaks (it needs setup without one, SPI-1176), never a spawning probe; t3's MCP credential is withheld
// (OD-3); text generation is Pi Durable's; 4a's wrapper runs around the adapter (one process per session, the hold, the
// Turn limit).
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";
import { defaultProviderContinuationIdentity, type ProviderInstance } from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import { refreshOnCliOverridesChanged } from "../../updates/cliOverrides.ts";
import { cliMaintenance, cliVersionAdvisory } from "../../updates/cliUpdate.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { buildServerProvider, type ServerProviderPresentation } from "@t3tools/provider-core/server/snapshotProbe";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
} from "@t3tools/provider-core/server/snapshotSettings";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  AcpProviderCapabilities,
  makeAcpAdapter,
  type AcpAdapterFlavor,
  type AcpAdapterOptions,
  type AcpAdapterRuntimeInput,
} from "@t3tools/provider-acp/server/adapter";
import { collectSessionConfigOptionValues, findModelConfigOption } from "@t3tools/provider-acp/server/runtimeModel";
import { ACP_SESSION_MODE_OPTION_ID } from "@t3tools/provider-acp/server/sessionConfig";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";

import {
  extractClaudeSubagentUpdate,
  isClaudeProvisionalSubagentTool,
} from "../../../../../t3code/packages/provider-acp-registry/src/server/claudeAcp.ts";
import { extractAcpSubagentSessionEvent } from "../../../../../t3code/packages/provider-acp-registry/src/server/subagentSessions.ts";
import { environmentServices } from "../../agents/bindings.ts";
import { ACP_PROMPT_BYTES, attachmentReader, NO_BUDGET, turnPrompt } from "../attachments.ts";
import { cliSnapshotForCwdOf, environmentSkillsAccess, messageSkillsFor, type SkillsAccess } from "../skills.ts";
import { claudeMentionRewrite } from "./claudeSkills.ts";
import { CLI_BUILT_IN_COMMANDS } from "./builtInCommands.ts";
import { makePiDurableTextGeneration } from "../textGeneration.ts";
import { readinessOf } from "../readiness.ts";
import { noEndpointFor } from "../../agents/cliProfiles.ts";
import {
  type AcpCli,
  cliPermissionDisposition,
  cliPromptFailure,
  cliRuntimeModeForSessionMode,
  cliSessionModeForPolicy,
  guardedRuntime,
  PINNED_MODE,
  resolveCauseDirectCliSignIn,
} from "./acpFlavor.ts";
import { RESERVED_SERVER_NAMES } from "@t3flare/harness-registry/mcp";
import { t3McpForCli } from "./relayedMcp.ts";
import {
  claudeEndpoints,
  claudeModelId,
  claudeModelsOf,
  isClaudeRelayModel,
  isClaudeVersionedModel,
} from "./claudeEndpoints.ts";
import { CLAUDE_SIGN_IN_DRIVER, makeClaudeCliAuth } from "./claudeAuth.ts";
import { makeOpenCodeBrokerAuth } from "./opencodeAuth.ts";
import {
  clearCachedOpenCodeCatalog,
  OPENCODE_CATALOG_PROBE_TIMEOUT_MS,
  probeOpenCodeCatalogEffect,
  readCachedOpenCodeCatalog,
  writeCachedOpenCodeCatalog,
} from "./opencodeCatalog.ts";
import { isOpenCodeRelayModel, opencodeEndpoints, opencodeModelId, opencodeModelsOf } from "./opencodeEndpoints.ts";
import { refreshOnEndpointsChanged } from "../../endpoints/changes.ts";
import { EMPTY_ENDPOINTS, type ModelEndpoints } from "@t3flare/models/endpoints";
import type { UsageEntry } from "@t3flare/models/usage";
import { jsonTextBytes } from "@t3flare/session-protocol";
import { CliSpawn, CliTurn, type CliSessions, wrapCliAdapter } from "./wrapper.ts";
import { workersLog } from "../../platform/workersLog.ts";

export type AcpCliDriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | ProviderContinuationRequests.ProviderContinuationRequests
  | ProviderHost.ProviderHost
  | SecureRandom.SecureRandom;

/**
 * The capabilities t3 reads (plan §1.4): t3's ACP set, rollback on (SPI-1037, once SPI-1100 made the checkpoints hold
 * what the CLI wrote; the wrapper spawns the replacement agent as the session's), Claude's proposed plan recovered (F1).
 */
export const acpCapabilities = (cli: AcpCli) => ({
  ...AcpProviderCapabilities,
  planning: { ...AcpProviderCapabilities.planning, emitsProposedPlan: cli === "claude" },
});

/** Never used: only t3's MCP bridge reads it, and t3's MCP is withheld (OD-3). */
const SELF_INVOCATION = { command: "t3flare-no-self-invocation", entrypoint: undefined } as const;

const LIFECYCLE: ReadonlySet<string> = new Set([
  "initialize",
  "session/new",
  "session/load",
  "session/resume",
  "session/fork",
  "session/close",
]);

const isHttpMcpServer = (
  server: EffectAcpSchema.McpServer,
): server is Extract<EffectAcpSchema.McpServer, { readonly type: "http" }> =>
  "type" in server && server.type === "http";

/**
 * Merges HTTP MCP servers from t3's ACP adapter (`t3-code` and MCP gateway servers, including `settings`).
 * Drops stdio/ACP bridge entries (never run in a Container) and reserved server names that cannot shadow `t3-code`.
 */
export const mergeAcpMcpActivation = (
  t3Own: ReadonlyArray<EffectAcpSchema.McpServer>,
  activationHttpMcpServers: ReadonlyArray<EffectAcpSchema.McpServer> | undefined,
): AcpSessionRuntime.AcpSessionActivationOptions => {
  const httpServers = (activationHttpMcpServers ?? []).filter(isHttpMcpServer);
  const t3FromActivation = httpServers.find((server) => server.name === "t3-code");
  const gatewayHttpServers = httpServers.filter((server) => !RESERVED_SERVER_NAMES.has(server.name));
  const merged: ReadonlyArray<EffectAcpSchema.McpServer> = [
    ...(t3FromActivation === undefined ? t3Own : [t3FromActivation]),
    ...gatewayHttpServers,
  ];
  return { mcpServers: merged, acpMcpServers: [], httpMcpServers: merged };
};

/** The runtime each session runs: the CLI through t3's spawner (the process channel). */
const spawnRuntime = (cli: AcpCli) => (input: AcpAdapterRuntimeInput) =>
  Effect.gen(function* () {
    // t3's environment and policy are not passed on: the profile decides the environment (4a §4.6) and the flavor applies
    // the policy. Stdio/ACP MCP bridges are dropped (never run in a Container), while HTTP MCP servers (`t3-code` and
    // MCP gateway upstreams) are kept.
    const {
      processEnvironment,
      runtimePolicy: _policy,
      mcpServers: _mcp,
      acpMcpServers: _acp,
      httpMcpServers: inputHttpMcpServers,
      ...options
    } = input;
    // Fallback `t3-code` HTTP entry from the process environment (the endpoint `relayedMcp.ts` rewrote), used when
    // `httpMcpServers` did not carry one.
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
    const initialActivation = mergeAcpMcpActivation(t3Own, inputHttpMcpServers);
    const context = yield* Layer.build(
      AcpSessionRuntime.layer({
        ...options,
        ...initialActivation,
        // The session lifecycle in the log (method and outcome, never a payload): review F8's resume proof is a
        // `session/load` or `session/resume` that succeeded.
        requestLogger: (event) =>
          Effect.andThen(
            LIFECYCLE.has(event.method) && event.status !== "started"
              ? Effect.sync(() =>
                  workersLog("log", { t3flare: "acp-request", cli, method: event.method, status: event.status }),
                )
              : Effect.void,
            options.requestLogger?.(event) ?? Effect.void,
          ),
        spawn:
          cli === "claude"
            ? { command: "claude-agent-acp", args: [], cwd: input.cwd, env: {}, extendEnv: false, shell: false }
            : { command: "opencode", args: ["acp"], cwd: input.cwd, env: {}, extendEnv: false, shell: false },
        // A sign-in is never offered (ADR-0016): an auth_required is the endpoint credential's failure (cliPromptFailure).
        authenticateOnAuthRequired: false,
      }),
    );
    const runtime = yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(Effect.provide(context));
    const withActivation = (activation: AcpSessionRuntime.AcpSessionActivationOptions | undefined) => ({
      ...activation,
      ...mergeAcpMcpActivation(t3Own, activation?.httpMcpServers ?? inputHttpMcpServers),
    });
    return {
      ...runtime,
      loadSession: (sessionId, activation) => runtime.loadSession(sessionId, withActivation(activation)),
      resumeSession: (sessionId, activation) => runtime.resumeSession(sessionId, withActivation(activation)),
      forkSession: (sessionId, activation, meta) => runtime.forkSession(sessionId, withActivation(activation), meta),
    } satisfies typeof runtime;
  });

export interface AcpCliDriverSpec {
  readonly cli: AcpCli;
  readonly driver: ProviderDriverKind;
  readonly presentation: ServerProviderPresentation;
  readonly version: string | (() => string);
}

const resolveSpecVersion = (version: string | (() => string) | undefined): string | undefined =>
  typeof version === "function" ? version() : version;

/** The snapshot's note on what of t3's settings form is ignored here (plan §3.1). */
const IGNORED_SETTINGS: Readonly<Record<AcpCli, string>> = {
  claude:
    "Runs Claude Code in the Workspace's Container on the Anthropic Messages Model endpoints; the binary, home, launch arguments and custom models settings are not used.",
  opencode:
    "Runs OpenCode in the Workspace's Container on the Anthropic Messages, OpenAI Responses and OpenAI-compatible Model endpoints; the binary, server URL, password and custom models settings are not used.",
};

/** Each CLI's status without an endpoint for its API (SPI-1176): it needs setup. */
const NEEDS_SETUP: Readonly<Record<AcpCli, string>> = {
  claude: `${noEndpointFor("Claude Code", "Anthropic Messages")}.`,
  opencode: `${noEndpointFor("OpenCode", "Anthropic Messages, OpenAI Responses or OpenAI-compatible Completions")}.`,
};

/** A Claude Code or OpenCode snapshot: its direct CLI sign-in / endpoints' models, else needing setup (SPI-1176, SPI-1466, ADR-0051). */
export const snapshotOf = (spec: AcpCliDriverSpec, enabled: boolean, instanceId?: string) =>
  Effect.gen(function* () {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const services = environmentServices();
    const version = resolveSpecVersion(spec.version)!;
    const endpoints = services.modelEndpoints?.();
    if (spec.cli === "opencode") {
      const openCodeAuth = services.openCodeAuth;
      const openCodeInstanceId = instanceId ?? spec.driver;
      const signIn = openCodeAuth?.status(openCodeInstanceId);
      const directSignedIn = signIn?.signedIn === true;
      const cachedCatalog = readCachedOpenCodeCatalog(services.kv, openCodeInstanceId);
      const models = opencodeModelsOf(endpoints, {
        directSignedIn,
        ...(cachedCatalog === undefined ? {} : { catalog: cachedCatalog.models }),
      });
      const hasRelay = opencodeEndpoints(endpoints).length > 0;
      const readyNote =
        directSignedIn && hasRelay
          ? "Runs OpenCode in the Workspace's Container using your OpenCode Console sign-in (direct to OpenCode) or Model endpoints; the binary, server URL, password and custom models settings are not used."
          : directSignedIn
            ? "Runs OpenCode in the Workspace's Container using your OpenCode Console sign-in directly to OpenCode; the binary, server URL, password and custom models settings are not used."
            : IGNORED_SETTINGS.opencode;
      const setupNote =
        openCodeAuth?.available === true
          ? directSignedIn && models.length === 0
            ? "Signed in to OpenCode. Click Refresh above to load your OpenCode and OpenCode Go models, or add a Model endpoint on the Settings page (/_t3flare/settings)."
            : "Sign in with your OpenCode account above (OpenCode Console / Go), or add an Anthropic Messages, OpenAI Responses or OpenAI-compatible Model endpoint on the Settings page (/_t3flare/settings), under Model endpoints."
          : NEEDS_SETUP.opencode;
      const baseProbe = readinessOf(models, version, setupNote, readyNote);
      // Always expose explicit `auth` status when the OpenCode broker is available (even when relay endpoints keep
      // provider `status: "ready"`), so stock `ProviderAuthenticationSection` offers Sign in / Signed in accurately.
      const auth =
        openCodeAuth?.available === true
          ? directSignedIn
            ? {
                status: "authenticated" as const,
                canLogout: true,
                label: signIn.orgName ? `OpenCode (${signIn.orgName})` : "OpenCode sign-in",
                ...(signIn.email === null ? {} : { email: signIn.email }),
              }
            : { status: "unauthenticated" as const, canLogout: false }
          : baseProbe.auth;
      const draft = buildServerProvider({
        presentation: spec.presentation,
        enabled,
        checkedAt,
        models,
        slashCommands: CLI_BUILT_IN_COMMANDS[spec.cli],
        probe: { ...baseProbe, auth },
      });
      return openCodeAuth?.available === true
        ? { ...draft, setup: { canAuthenticate: true, canInstall: false } }
        : draft;
    }
    const cliSignIns = services.cliSignIns;
    const signIn = cliSignIns?.status(CLAUDE_SIGN_IN_DRIVER, instanceId ?? spec.driver);
    const directSignedIn = signIn?.signedIn === true;
    const hasRelay = claudeEndpoints(endpoints).length > 0;
    const models = claudeModelsOf(endpoints, { directSignedIn, version });
    const readyNote =
      directSignedIn && hasRelay
        ? "Runs Claude Code in the Workspace's Container using your Claude CLI sign-in (direct to Anthropic) or Anthropic Messages Model endpoints; the binary, home, launch arguments and custom models settings are not used."
        : directSignedIn
          ? "Runs Claude Code in the Workspace's Container using your Claude CLI sign-in directly to Anthropic; the binary, home, launch arguments and custom models settings are not used."
          : IGNORED_SETTINGS.claude;
    const setupNote =
      cliSignIns?.available === true
        ? "Sign in with your Claude account above (CLI sign-in), or add an Anthropic Messages Model endpoint on the Settings page (/_t3flare/settings), under Model endpoints."
        : NEEDS_SETUP.claude;
    const baseProbe = readinessOf(models, version, setupNote, readyNote);
    // Keep `auth.status: "unauthenticated"` whenever no Claude CLI sign-in is stored (even if Model endpoints keep the
    // provider `status: "ready"`), so stock t3's `ProviderAuthenticationSection` offers "Sign in" instead of "Signed in.".
    const auth =
      cliSignIns?.available === true
        ? directSignedIn
          ? {
              status: "authenticated" as const,
              canLogout: true,
              label: "Claude CLI sign-in",
              ...(signIn.accountHint === null ? {} : { email: signIn.accountHint }),
            }
          : { status: "unauthenticated" as const, canLogout: false }
        : baseProbe.auth;
    const draft = buildServerProvider({
      presentation: spec.presentation,
      enabled,
      checkedAt,
      models,
      // SPI-1151: the built-ins that run here (none: t3's ACP adapter refuses `/compact` without a compacting flavor).
      slashCommands: CLI_BUILT_IN_COMMANDS[spec.cli],
      probe: { ...baseProbe, auth },
    });
    return cliSignIns?.available === true ? { ...draft, setup: { canAuthenticate: true, canInstall: false } } : draft;
  });

export interface AcpFlavorOptions {
  readonly prompt?: AcpPromptHooks;
  /** The unguarded runtime (tests replay a recorded agent); by default the CLI through the process channel. */
  readonly spawn?: AcpAdapterFlavor["makeRuntime"];
  /** SPI-1168, SPI-1169: the Model endpoints as stored now, for the CLI's model ids (an endpoint's by its slug). Absent: none. */
  readonly modelEndpoints?: () => ModelEndpoints | undefined;
  /** ADR-0051, SPI-1466: whether the CLI has an active direct sign-in. */
  readonly directSignedIn?: () => boolean;
  /** ADR-0051: cached direct OpenCode Console/Go models from DO KV. */
  readonly openCodeCatalog?: () => ReadonlyArray<ServerProviderModel> | undefined;
  /** Effective CLI version (for Claude Code direct model catalog resolution). */
  readonly version?: string | (() => string);
  /** Override for recording direct CLI sign-in usage entries (tests); defaults to `environmentServices().usage.record`. */
  readonly recordDirectUsage?: (entries: ReadonlyArray<UsageEntry>) => void;
}

/**
 * Applies a Claude Code model selection over ACP. Direct Claude CLI sign-in sessions may advertise only family aliases
 * (`sonnet`, `opus`, `haiku`) while accepting exact bundled catalog IDs (`claude-*`), so those catalog IDs are sent
 * with `allowUnlistedValue: true` and judged by `claude-agent-acp`. Relay sessions and non-catalog IDs stay gated to
 * advertised values.
 */
const applyClaudeModelSelection = (
  options: Pick<AcpFlavorOptions, "modelEndpoints" | "directSignedIn" | "version">,
): NonNullable<AcpAdapterFlavor["applyModelSelection"]> =>
  Effect.fn("AcpCliDriver.applyClaudeModelSelection")(function* ({ runtime, startResult, modelSelection }) {
    const version = resolveSpecVersion(options.version);
    const requestedModel = claudeModelId(modelSelection.model, options.modelEndpoints?.(), {
      directSignedIn: options.directSignedIn?.() === true,
      ...(version === undefined ? {} : { version }),
    });
    if (requestedModel.length === 0) return undefined;
    const session = yield* CliSpawn;
    const allowUnlistedValue = session?.directCliSignIn === true && isClaudeVersionedModel(requestedModel, version);
    const modelOption = findModelConfigOption(yield* runtime.getConfigOptions);
    if (modelOption !== undefined) {
      const isListed = collectSessionConfigOptionValues(modelOption).includes(requestedModel);
      if (!isListed && !allowUnlistedValue) {
        if (requestedModel === "default" || requestedModel === "auto") return undefined;
        return yield* EffectAcpErrors.AcpRequestError.invalidParams(
          "The requested model is not available in this session.",
        );
      }
      yield* runtime.setConfigOption(modelOption.id, requestedModel, {
        allowUnlistedValue: !isListed && allowUnlistedValue,
      });
      return requestedModel;
    }
    const modelState = startResult.sessionSetupResult.models;
    if (modelState != null) {
      const isListed = modelState.availableModels.some((entry) => entry.modelId === requestedModel);
      if (!isListed && !allowUnlistedValue) {
        if (requestedModel === "default" || requestedModel === "auto") return undefined;
        return yield* EffectAcpErrors.AcpRequestError.invalidParams(
          "The requested model is not available in this session.",
        );
      }
      if (modelState.currentModelId !== requestedModel) {
        yield* runtime.setSessionModel(requestedModel);
      }
      return requestedModel;
    }
    return undefined;
  });

/**
 * Applies an OpenCode model selection over ACP after translating t3's model slug to the endpoint's OpenCode model id
 * (or passing native `opencode/*` & `opencode-go/*` model ids through unchanged when signed in directly).
 */
const applyOpenCodeModelSelection = (
  options: Pick<AcpFlavorOptions, "modelEndpoints" | "directSignedIn" | "openCodeCatalog">,
): NonNullable<AcpAdapterFlavor["applyModelSelection"]> =>
  Effect.fn("AcpCliDriver.applyOpenCodeModelSelection")(function* ({ runtime, startResult, modelSelection }) {
    const catalog = options.openCodeCatalog?.();
    const requestedModel = opencodeModelId(modelSelection.model, options.modelEndpoints?.(), {
      directSignedIn: options.directSignedIn?.() === true,
      ...(catalog === undefined ? {} : { catalog }),
    });
    if (requestedModel.length === 0) return undefined;
    const modelOption = findModelConfigOption(yield* runtime.getConfigOptions);
    if (modelOption !== undefined) {
      const isListed = collectSessionConfigOptionValues(modelOption).includes(requestedModel);
      if (!isListed) {
        if (requestedModel === "default" || requestedModel === "auto") return undefined;
        return yield* EffectAcpErrors.AcpRequestError.invalidParams(
          "The requested model is not available in this session.",
        );
      }
      yield* runtime.setConfigOption(modelOption.id, requestedModel);
      return requestedModel;
    }
    const modelState = startResult.sessionSetupResult.models;
    if (modelState != null) {
      const isListed = modelState.availableModels.some((entry) => entry.modelId === requestedModel);
      if (!isListed) {
        if (requestedModel === "default" || requestedModel === "auto") return undefined;
        return yield* EffectAcpErrors.AcpRequestError.invalidParams(
          "The requested model is not available in this session.",
        );
      }
      if (modelState.currentModelId !== requestedModel) {
        yield* runtime.setSessionModel(requestedModel);
      }
      return requestedModel;
    }
    return undefined;
  });

/** The flavor: plan §3.2's table, back to t3's own modes (owner, 2026-11-12). Every runtime is wrapped (`guardedRuntime`). */
export const acpFlavor = (
  cli: AcpCli,
  driver: ProviderDriverKind,
  options: AcpFlavorOptions = {},
): AcpAdapterFlavor => {
  let lastFailureDirectMode: boolean | undefined;
  return {
    driver,
    capabilities: acpCapabilities(cli),
    // Carry HTTP MCP servers (`t3-code` and MCP gateway upstreams) in `httpMcpServers` rather than stdio bridges.
    mcpOverHttp: true,
    makeRuntime: (input) =>
      Effect.gen(function* () {
        const session = yield* CliSpawn;
        const runtime = yield* (options.spawn ?? spawnRuntime(cli))(input);
        const directUsage = {
          active: () => session?.directCliSignIn === true,
          sessionId: () => session?.process?.key ?? session?.thread ?? "",
          fallbackModel: () => session?.model,
          record:
            options.recordDirectUsage ??
            ((entries: ReadonlyArray<UsageEntry>) => {
              const services = environmentServices();
              services.usage.record(
                entries,
                services.modelEndpoints?.() ?? EMPTY_ENDPOINTS,
                DateTime.toEpochMillis(DateTime.nowUnsafe()),
              );
            }),
        };
        return guardedRuntime(cli, runtime, {
          directUsage,
          onFailureDirectMode: (direct) => {
            lastFailureDirectMode = direct;
          },
        });
      }),
    // The agent is pinned to its asking mode (Claude's auto for t3's auto); t3's plan handling moves it to plan for a plan
    // turn and back (plan §5.1).
    ...(cli === "claude"
      ? { sessionModeForPolicy: cliSessionModeForPolicy("claude") }
      : { sessionConfigForPolicy: () => [{ id: "mode", value: PINNED_MODE.opencode }] }),
    runtimeModeForSessionMode: cliRuntimeModeForSessionMode(cli),
    // Native mode choices in a model selection are never applied (plan §3.3): the generic option loop skips owned ids.
    ownedModelOptionIds: ["mode", ACP_SESSION_MODE_OPTION_ID],
    permissionDisposition: cliPermissionDisposition,
    promptFailure: (cause) =>
      cliPromptFailure(cause, {
        cli,
        directCliSignIn:
          resolveCauseDirectCliSignIn(cause) ?? lastFailureDirectMode ?? options.directSignedIn?.() === true,
      }),
    requiresSignIn: () => false,
    ...options.prompt,
    // Standard ACP v2 work state and subagent session events (take effect only when the agent negotiates ACP v2).
    followAgentWorkState: true,
    extractSubagentSessionEvent: extractAcpSubagentSessionEvent,
    ...(cli === "claude"
      ? {
          applyModelSelection: applyClaudeModelSelection(options),
          extractSubagentUpdate: extractClaudeSubagentUpdate,
          isProvisionalSubagentTool: isClaudeProvisionalSubagentTool,
        }
      : {
          applyModelSelection: applyOpenCodeModelSelection(options),
        }),
  };
};

/** The prompt hooks of a flavor (`acpPromptBuilder`'s). */
export type AcpPromptHooks = Pick<AcpAdapterFlavor, "buildAttachmentPrompt" | "rewriteUserText">;

/**
 * Prompts (plan §3.5): SPI-993's rules for Durable agents, images inline when the agent takes them, text files inline.
 * t3's adapter writes the message's text itself (its instructions, and a line per attachment) and appends what
 * `buildAttachmentPrompt` returns: here, each attachment's note, a readable file's text, and the images.
 * SPI-1151: with `opencodeSkills` (OpenCode's flavor only), a message's Skill mentions embed as OpenCode's skill tool
 * returns them, read for the turn's thread (`CliTurn`: t3's adapter gives the hooks no cwd), through `rewriteUserText`.
 */
export const acpPromptBuilder = (
  host: ProviderHost.ProviderHost["Service"],
  fileSystem: FileSystem.FileSystem,
  opencodeSkills?: SkillsAccess,
): AcpPromptHooks => {
  const reader = attachmentReader(host, fileSystem);
  const buildAttachmentPrompt: NonNullable<AcpAdapterFlavor["buildAttachmentPrompt"]> = (input) =>
    turnPrompt(
      { text: "", attachments: input.attachments as ReadonlyArray<ChatAttachment> },
      // The message's text is t3's block, already in the prompt: the attachments get what is left of the budget.
      {
        acceptsImages: input.promptCapabilities?.image === true,
        reader,
        budgetBytes: ACP_PROMPT_BYTES,
        reservedBytes: jsonTextBytes(input.text),
      },
    ).pipe(
      Effect.map(({ text, images }): ReadonlyArray<EffectAcpSchema.ContentBlock> => [
        ...(text.length === 0 ? [] : [{ type: "text" as const, text }]),
        ...images.map((image) => ({ type: "image" as const, data: image.data, mimeType: image.mimeType })),
      ]),
    );
  if (opencodeSkills === undefined) return { buildAttachmentPrompt };
  const rewriteUserText: NonNullable<AcpAdapterFlavor["rewriteUserText"]> = (text) =>
    Effect.gen(function* () {
      const turn = yield* CliTurn;
      if (turn === undefined) return text;
      // The expanded text goes to OpenCode's stdin, never to a row, and OpenCode's own skill tool embeds a whole file.
      const expanded = yield* turnPrompt(
        { text, attachments: [] },
        {
          acceptsImages: false,
          reader,
          budgetBytes: NO_BUDGET,
          skills: messageSkillsFor(turn.cwd, opencodeSkills, true),
        },
      );
      return expanded.text;
    });
  return { buildAttachmentPrompt, rewriteUserText };
};

/**
 * The flavor an instance runs (`createAcpCliInstance`'s): SPI-1151, only OpenCode's prompts embed a message's Skill
 * mentions; Claude Code's are rewritten by the wrapper (`claudeMentionRewrite`) instead.
 */
export const acpInstanceFlavor = (
  spec: Pick<AcpCliDriverSpec, "cli" | "driver"> & { readonly version?: string | (() => string) },
  host: ProviderHost.ProviderHost["Service"],
  fileSystem: FileSystem.FileSystem,
  skills: SkillsAccess,
  instanceId?: ProviderInstanceId,
): AcpAdapterFlavor =>
  acpFlavor(spec.cli, spec.driver, {
    prompt: acpPromptBuilder(host, fileSystem, spec.cli === "opencode" ? skills : undefined),
    modelEndpoints: () => environmentServices().modelEndpoints?.(),
    ...(spec.version === undefined ? {} : { version: spec.version }),
    ...(spec.cli === "claude"
      ? {
          directSignedIn: () =>
            environmentServices().cliSignIns?.has(CLAUDE_SIGN_IN_DRIVER, instanceId ?? spec.driver) === true,
        }
      : {
          directSignedIn: () => environmentServices().openCodeAuth?.status(instanceId ?? spec.driver).signedIn === true,
          openCodeCatalog: () => readCachedOpenCodeCatalog(environmentServices().kv, instanceId ?? spec.driver)?.models,
        }),
  });

/**
 * The options t3's ACP adapter runs with here. Never `clientTerminals`: with it the adapter would run the agent's
 * terminal commands itself, in t3's process (the Environment DO, which runs no processes), outside the Workspace.
 */
export const acpAdapterOptions = (
  instanceId: ProviderInstanceId,
  flavor: AcpAdapterFlavor,
  continuationRequests: AcpAdapterOptions["continuationRequests"],
): AcpAdapterOptions => ({
  instanceId,
  flavor,
  selfInvocation: SELF_INVOCATION,
  ...(continuationRequests === undefined ? {} : { continuationRequests }),
});

/**
 * Decides whether changing a Claude or OpenCode thread's model selection must restart the ACP session because the
 * selection crosses between direct CLI sign-in and a Model endpoint relay (or leaves `"default"`, or conflicts with a
 * live session's actual `directCliSignIn` mode).
 */
export const shouldRestartAcpSelection = (
  cli: AcpCli,
  transition: { readonly current: { readonly model: string }; readonly target: { readonly model: string } },
  endpoints: ModelEndpoints | undefined,
  sessions: CliSessions,
): boolean => {
  const isRelayModelForCli = cli === "claude" ? isClaudeRelayModel : isOpenCodeRelayModel;
  const currentIsRelay = isRelayModelForCli(transition.current.model, endpoints);
  const targetIsRelay = isRelayModelForCli(transition.target.model, endpoints);
  const liveModeMismatch = [...sessions.values()].some(
    (liveSession) =>
      liveSession.model === transition.current.model &&
      liveSession.directCliSignIn !== undefined &&
      liveSession.directCliSignIn === targetIsRelay,
  );
  return (
    currentIsRelay !== targetIsRelay ||
    (transition.current.model === "default" && transition.target.model !== "default") ||
    liveModeMismatch
  );
};

/**
 * Refreshes OpenCode's cached Console/Go model catalog. When not signed in (or the broker is unavailable), clears any
 * stale catalog and succeeds as a no-op so global Settings → Providers Refresh never aborts other providers.
 */
export const runOpenCodeModelRefresh = (
  driver: ProviderDriverKind,
  instanceId: ProviderInstanceId,
  refreshSnapshot: Effect.Effect<unknown, unknown>,
): Effect.Effect<void, ProviderDriverError> =>
  Effect.gen(function* () {
    const services = environmentServices();
    const broker = services.openCodeAuth;
    if (broker === undefined || !broker.available || !broker.status(instanceId).signedIn) {
      clearCachedOpenCodeCatalog(services.kv, instanceId);
      yield* refreshSnapshot.pipe(Effect.ignore);
      return;
    }
    const access = yield* Effect.tryPromise({
      try: () => broker.access(instanceId),
      catch: (cause) =>
        new ProviderDriverError({
          driver,
          instanceId,
          detail: "Could not refresh OpenCode credentials before probing models.",
          cause,
        }),
    });
    if (!access.ok) {
      if (access.reason === "signed_out") {
        clearCachedOpenCodeCatalog(services.kv, instanceId);
        yield* refreshSnapshot.pipe(Effect.ignore);
        return;
      }
      return yield* new ProviderDriverError({
        driver,
        instanceId,
        detail: access.message,
      });
    }
    const models = yield* Effect.scoped(
      probeOpenCodeCatalogEffect({
        access: access.access,
        accountId: access.accountId,
        email: access.email,
        orgId: access.orgId,
        orgName: access.orgName,
        timeoutMs: OPENCODE_CATALOG_PROBE_TIMEOUT_MS,
      }),
    ).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver,
            instanceId,
            detail: `Could not refresh OpenCode models from Console: ${cause instanceof Error ? cause.message : String(cause)}`,
            cause,
          }),
      ),
    );
    if (models.length > 0) {
      writeCachedOpenCodeCatalog(services.kv, instanceId, models, DateTime.toEpochMillis(yield* DateTime.now));
    }
    yield* refreshSnapshot.pipe(Effect.ignore);
  }).pipe(
    Effect.timeoutOrElse({
      duration: Duration.millis(OPENCODE_CATALOG_PROBE_TIMEOUT_MS),
      orElse: () =>
        Effect.fail(
          new ProviderDriverError({
            driver,
            instanceId,
            detail: `OpenCode model refresh timed out after ${OPENCODE_CATALOG_PROBE_TIMEOUT_MS / 1_000} s (OPENCODE_CATALOG_PROBE_TIMEOUT_MS).`,
          }),
        ),
    }),
  );

/** One instance of an ACP CLI driver (`ProviderDriver.create`'s body). */
export const createAcpCliInstance = Effect.fn("AcpCliDriver.create")(function* <
  Config extends { readonly enabled: boolean },
>(
  spec: AcpCliDriverSpec,
  input: {
    readonly instanceId: ProviderInstanceId;
    readonly displayName: string | undefined;
    readonly accentColor?: string | undefined;
    readonly enabled: boolean;
    readonly config: Config;
  },
) {
  const { instanceId, displayName, accentColor, enabled, config } = input;
  const continuationIdentity = defaultProviderContinuationIdentity({ driverKind: spec.driver, instanceId });
  const stamp = (draft: Omit<ServerProvider, "instanceId" | "driver">): ServerProvider => ({
    ...draft,
    instanceId,
    driver: spec.driver,
    ...(displayName ? { displayName } : {}),
    ...(accentColor ? { accentColor } : {}),
    continuation: { groupKey: continuationIdentity.continuationKey },
  });
  const effective = { ...config, enabled };
  const settingsSource = yield* makeProviderSnapshotSettingsSource(effective);
  // In-app updates (ADR-0037, plan D21; #278): on prod, t3's provider-update button lands a CLI bump of Claude Code
  // or OpenCode.
  const maintenance = cliMaintenance(spec.driver, spec.cli);
  const enrichSnapshot = yield* cliVersionAdvisory(maintenance);
  const snapshot = yield* makeManagedServerProvider({
    resolveMaintenance: () => Effect.succeed(maintenance),
    ...(enrichSnapshot === undefined ? {} : { enrichSnapshot }),
    getSettings: settingsSource.getSettings,
    streamSettings: settingsSource.streamSettings,
    haveSettingsChanged: haveProviderSnapshotSettingsChanged,
    initialSnapshot: (settings) => snapshotOf(spec, settings.provider.enabled, instanceId).pipe(Effect.map(stamp)),
    checkProvider: Effect.suspend(() => snapshotOf(spec, effective.enabled, instanceId)).pipe(Effect.map(stamp)),
  }).pipe(Effect.orDie);
  yield* Effect.forkScoped(snapshot.refresh);
  // SPI-1168, SPI-1169: the model list follows the Model endpoints at once, as Codex's does.
  yield* refreshOnEndpointsChanged(snapshot.refresh);
  yield* refreshOnCliOverridesChanged(snapshot.refresh);
  const realMcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const sessions: CliSessions = new Map();
  // t3's own tools with t3's per-thread bearer, as stock t3 hands them, at t3's public `/mcp` (owner, 2026-11-12, back
  // to stock; relayedMcp.ts).
  const relayed = t3McpForCli(realMcpSessions, () => environmentServices().t3McpUrl());
  const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
  const host = yield* ProviderHost.ProviderHost;
  const fileSystem = yield* FileSystem.FileSystem;
  // SPI-1151: a picked Skill reaches the CLI as its own: Claude Code's mention rewritten (the wrapper), OpenCode's embedded.
  const skillsAccess = environmentSkillsAccess();
  const adapter = yield* makeAcpAdapter(
    acpAdapterOptions(
      instanceId,
      acpInstanceFlavor(spec, host, fileSystem, skillsAccess, instanceId),
      continuationRequests,
    ),
  ).pipe(Effect.provideService(McpProviderSessions.McpProviderSessions, relayed));
  const wrappedAdapter = wrapCliAdapter(adapter, {
    sessions,
    // SPI-1389: t3's ACP adapter steers by interrupting the turn and starting another.
    steerRestartsTurn: true,
    ...(spec.cli === "claude" ? { rewriteTurnText: claudeMentionRewrite(skillsAccess) } : {}),
  });
  // ADR-0051, SPI-1466: switching a Claude or OpenCode thread between a direct sign-in model and a
  // Model endpoint relay model must restart the session so the replacement process launches in the matching profile
  // mode. Also restart when leaving `"default"` (which could have opened in either mode) or when a live session's
  // actual `directCliSignIn` mode differs from the target model's mode.
  const orchestrationAdapter = {
    ...wrappedAdapter,
    planSelectionTransition: (transition: Parameters<typeof wrappedAdapter.planSelectionTransition>[0]) => {
      if (shouldRestartAcpSelection(spec.cli, transition, environmentServices().modelEndpoints?.(), sessions)) {
        return Effect.succeed({ type: "restart_session" as const });
      }
      return wrappedAdapter.planSelectionTransition(transition);
    },
  };
  const refreshOpenCodeModels = runOpenCodeModelRefresh(spec.driver, instanceId, snapshot.refresh);
  const auth =
    spec.cli === "claude"
      ? yield* makeClaudeCliAuth({ instanceId, onChanged: snapshot.refresh.pipe(Effect.asVoid) })
      : yield* makeOpenCodeBrokerAuth({
          instanceId,
          onChanged: snapshot.refresh.pipe(Effect.asVoid),
          onSignedIn: refreshOpenCodeModels.pipe(Effect.ignore),
          onSignedOut: Effect.sync(() => clearCachedOpenCodeCatalog(environmentServices().kv, instanceId)),
        });
  return {
    instanceId,
    driverKind: spec.driver,
    continuationIdentity,
    displayName,
    accentColor,
    enabled,
    snapshot,
    auth,
    ...(spec.cli === "opencode" ? { refreshModels: () => refreshOpenCodeModels } : {}),
    // SPI-1151: the Workspace's Repo skills and commands at the CLI's roots, from the Workspace DO (never a spawn).
    // OpenCode's repo commands are not listed: over ACP their reply never reaches t3 (stage pcli).
    snapshotForCwd: cliSnapshotForCwdOf({
      machine: snapshot.getSnapshot,
      driver: spec.driver,
      instanceId,
      agent: spec.cli,
      access: skillsAccess,
      repoCommands: spec.cli !== "opencode",
    }),
    orchestrationAdapter,
    textGeneration: makePiDurableTextGeneration(),
  } satisfies ProviderInstance;
});
