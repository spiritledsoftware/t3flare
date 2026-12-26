// @effect-diagnostics effectFnOpportunity:off
// The Codex CLI in the Cloud Environment (step 4a, plan §3, §3.1): t3's own Codex adapter (`makeCodexAdapter`) with
// t3flare's readiness (the image's version and the OpenAI Responses Model endpoints; it needs setup without one,
// SPI-1176; never a spawning probe), its own app-server client factory (a spawn in the thread's Workspace, the request
// guard), t3's MCP credential withheld (OD-3), text generation on the Model endpoints (Pi Durable's), and the wrapper
// (one Workspace per session, review F1). Registered by the `builtInDrivers.ts` Shadow.
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";
import { CodexSettings } from "@t3tools/contracts/settings";
import { toWorkspace } from "@t3flare/workspace-client";
import * as CodexClient from "effect-codex-app-server/client";
import * as CodexErrors from "effect-codex-app-server/errors";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { buildServerProvider } from "@t3tools/provider-core/server/snapshotProbe";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
} from "@t3tools/provider-core/server/snapshotSettings";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { type CodexAdapterOptions, makeCodexAdapter } from "t3/src/orchestration-v2/Adapters/CodexAdapter.ts";
import * as CodexSampleUsage from "t3/src/usage/CodexSampleUsage.ts";
import { ServerConfig } from "t3/src/config.ts";

import { effectiveCliVersionNow, environmentServices } from "../../agents/bindings.ts";
import { traceProtocol } from "../../agents/processRouter.ts";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import { runText } from "../textGeneration.ts";
import { refreshOnCliOverridesChanged } from "../../updates/cliOverrides.ts";
import { cliMaintenance, cliVersionAdvisory } from "../../updates/cliUpdate.ts";
import { readinessOf } from "../readiness.ts";
import { noEndpointFor } from "../../agents/cliProfiles.ts";
import { withCodexInvestigation } from "./codexInvestigation.ts";
import { declinesInPlan, guardRequest } from "./codexGuard.ts";
import { codexModelsOf, codexRouteFor } from "./codexEndpoints.ts";
import { refreshOnEndpointsChanged } from "../../endpoints/changes.ts";
import { cliSnapshotForCwdOf } from "../skills.ts";
import { CLI_BUILT_IN_COMMANDS } from "./builtInCommands.ts";
import { t3McpForCli } from "./relayedMcp.ts";
import { type CliSession, type CliSessions, sessionFor, wrapCliAdapter } from "./wrapper.ts";
import { workersLog } from "../../platform/workersLog.ts";

export const CODEX_DRIVER = ProviderDriverKind.make("codex");

/** t3's Codex presentation (`CodexProvider.ts` `CODEX_PRESENTATION`): every mode, `auto` with Codex's reviewer (back to stock, owner 2026-11-12). */
const PRESENTATION = {
  displayName: "Codex",
  showInteractionModeToggle: true,
  supportedRuntimeModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
  reportsContextWindow: true,
} as const;

const decodeSettings = Schema.decodeSync(CodexSettings);

export type CodexCliDriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | Digest.Digest
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | ProviderContinuationRequests.ProviderContinuationRequests
  | ServerConfig;

/** The OpenAI Responses endpoints' models as `<endpointId>/<modelId>` (SPI-1167), reached through the model relay. */
export const codexModels = (): ReadonlyArray<ServerProviderModel> =>
  codexModelsOf(environmentServices().modelEndpoints?.());

/** The thread request methods whose answer names the thread's provider. */
const THREAD_OPENERS = new Set(["thread/start", "thread/resume", "thread/fork"]);

const refusedError = (method: string, why: string) =>
  new CodexErrors.CodexAppServerRequestError({ code: -32601, errorMessage: why, method });

/** The client t3's adapter talks to: every request through the guard, plan mode's file changes declined. */
export const guardClient = (
  client: CodexClient.CodexAppServerClient["Service"],
  session: CliSession,
): CodexClient.CodexAppServerClient["Service"] => {
  // SPI-1167: each thread's provider, as Codex answered its start, resume or fork.
  const providers = new Map<string, string>();
  const route = codexRouteFor(() => environmentServices().modelEndpoints?.());
  const context = () => ({
    ...(session.runtimeMode === undefined ? {} : { runtimeMode: session.runtimeMode }),
    ...(session.interactionMode === undefined ? {} : { interactionMode: session.interactionMode }),
    sandbox: session.process?.sandbox === true,
    route,
    threadProvider: (threadId: string) => providers.get(threadId),
  });
  const remember = (answer: unknown) => {
    const { thread, modelProvider } = (answer ?? {}) as { thread?: { id?: unknown }; modelProvider?: unknown };
    if (typeof thread?.id === "string" && typeof modelProvider === "string") providers.set(thread.id, modelProvider);
  };
  const guarded = <A, E>(method: string, params: unknown, send: (params: never) => Effect.Effect<A, E>) => {
    const answer = guardRequest(method, params, context());
    if ("refused" in answer) {
      workersLog("warn", { t3flare: "codex-request-refused", method });
      return Effect.fail(refusedError(method, answer.refused));
    }
    const opened = send(answer.params as never);
    const sent = THREAD_OPENERS.has(method)
      ? opened.pipe(Effect.tap((result) => Effect.sync(() => remember(result))))
      : opened;
    if (method === "turn/start") {
      // SPI-1167: a turn Codex refuses to start names why in the Environment's log (t3 shows a generic failure).
      return sent.pipe(
        Effect.tapError((error) =>
          Effect.sync(() => workersLog("warn", { t3flare: "codex-turn-start-failed", error: String(error) })),
        ),
      );
    }
    // The resume proof (M5): Codex resumed this native thread itself, not a handoff.
    if (method !== "thread/resume") return sent;
    const threadId = (answer.params as { threadId?: unknown }).threadId;
    return sent.pipe(
      Effect.tap(() => Effect.sync(() => traceProtocol("codex", "thread/resume", `ok ${String(threadId)}`))),
      Effect.tapError((error) =>
        Effect.sync(() => traceProtocol("codex", "thread/resume", `failed ${String(threadId)}: ${String(error)}`)),
      ),
    );
  };
  return {
    ...client,
    request: ((method: string, payload: unknown) =>
      guarded(method, payload, (params) => client.request(method as never, params))) as typeof client.request,
    raw: {
      ...client.raw,
      request: ((method: string, payload: unknown) =>
        guarded(method, payload, (params) => client.raw.request(method as never, params))) as typeof client.raw.request,
    },
    handleServerRequest: ((
      method: string,
      handler: (payload: unknown) => Effect.Effect<unknown, CodexErrors.CodexAppServerError>,
    ) =>
      client.handleServerRequest(
        method as never,
        ((payload: unknown) =>
          declinesInPlan(method) && session.interactionMode === "plan"
            ? Effect.succeed({ decision: "decline" })
            : handler(payload)) as never,
      )) as typeof client.handleServerRequest,
  };
};

/** Spawns `codex app-server` in the thread's Workspace (cwd: t3's spawn has none) and guards its client. */
export const cliClientFactory = (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  sessions: CliSessions,
): CodexAdapterOptions["clientFactory"] => ({
  open: Effect.fn("CodexCliDriver.open")(function* (input) {
    const cwd = input.runtimePolicy.cwd;
    const openError = (cause: unknown) =>
      new ProviderAdapter.ProviderAdapterOpenSessionError({
        driver: CODEX_DRIVER,
        providerSessionId: input.providerSessionId,
        cause,
      });
    if (cwd === null || toWorkspace(cwd) === null)
      return yield* openError("t3flare: Codex runs in a Workspace's Container; start the thread in a project");
    const session = sessionFor(sessions, input.providerSessionId, cwd, input.threadId);
    session.runtimeMode = input.runtimePolicy.runtimeMode;
    session.interactionMode = input.runtimePolicy.interactionMode;
    const handle = yield* spawner
      .spawn(
        ChildProcess.make("codex", ["app-server"], {
          cwd,
          env: { T3CODE_THREAD_ID: input.threadId },
          stdin: { stream: "pipe", endOnDone: false },
        }),
      )
      .pipe(Effect.mapError(openError));
    const context = yield* Layer.build(CodexClient.layerChildProcess(handle, {}));
    const client = yield* Effect.service(CodexClient.CodexAppServerClient).pipe(Effect.provide(context));
    return guardClient(client, session);
  }),
});

/** Codex's snapshot: the OpenAI Responses endpoints' models, else needing setup (SPI-1176). */
export const snapshotOf = (enabled: boolean, setupMode: string | undefined) =>
  Effect.gen(function* () {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const managed = setupMode === "managed";
    const models = codexModels();
    const version = effectiveCliVersionNow("codex");
    return buildServerProvider({
      presentation: PRESENTATION,
      enabled,
      checkedAt,
      models,
      // SPI-1151: stock's static commands, without `/feedback`.
      slashCommands: CLI_BUILT_IN_COMMANDS.codex,
      probe: managed
        ? {
            installed: true,
            version,
            status: "error",
            auth: { status: "unauthenticated" },
            message:
              "Codex's own ChatGPT sign-in is not offered here; sign in to ChatGPT as a Model endpoint on the Settings page instead (and set Codex's setup mode back).",
          }
        : readinessOf(models, version, `${noEndpointFor("Codex", "OpenAI Responses")}.`),
    });
  });

export const CodexCliDriver: ProviderDriver<CodexSettings, CodexCliDriverEnv> = {
  driverKind: CODEX_DRIVER,
  metadata: { displayName: "Codex", supportsMultipleInstances: false, hasDefaultInstance: true },
  configSchema: CodexSettings,
  defaultConfig: () => decodeSettings({}),
  create: Effect.fn("CodexCliDriver.create")(function* ({ instanceId, displayName, accentColor, enabled, config }) {
    const continuationIdentity = defaultProviderContinuationIdentity({ driverKind: CODEX_DRIVER, instanceId });
    const stamp = (draft: Omit<ServerProvider, "instanceId" | "driver">): ServerProvider => ({
      ...draft,
      instanceId,
      driver: CODEX_DRIVER,
      ...(displayName ? { displayName } : {}),
      ...(accentColor ? { accentColor } : {}),
      continuation: { groupKey: continuationIdentity.continuationKey },
    });
    const effective = { ...config, enabled };
    const settingsSource = yield* makeProviderSnapshotSettingsSource(effective);
    // In-app updates (ADR-0037, plan D21): on prod, t3's provider-update button lands a CLI bump.
    const maintenance = cliMaintenance(CODEX_DRIVER, "codex");
    const enrichSnapshot = yield* cliVersionAdvisory(maintenance);
    const snapshot = yield* makeManagedServerProvider({
      resolveMaintenance: () => Effect.succeed(maintenance),
      ...(enrichSnapshot === undefined ? {} : { enrichSnapshot }),
      getSettings: settingsSource.getSettings,
      streamSettings: settingsSource.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) => snapshotOf(settings.provider.enabled, config.setupMode).pipe(Effect.map(stamp)),
      checkProvider: Effect.suspend(() => snapshotOf(effective.enabled, config.setupMode)).pipe(Effect.map(stamp)),
    }).pipe(Effect.orDie);
    yield* Effect.forkScoped(snapshot.refresh);
    // SPI-1167: a change to the Model endpoints reaches Codex's model list at once, as it does Pi Durable's picker.
    yield* refreshOnEndpointsChanged(snapshot.refresh);
    yield* refreshOnCliOverridesChanged(snapshot.refresh);
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const realMcpSessions = yield* McpProviderSessions.McpProviderSessions;
    const sessions: CliSessions = new Map();
    // t3's own tools with t3's per-thread bearer, as stock t3 hands them, at t3's public `/mcp` (owner, 2026-11-12, back
    // to stock; relayedMcp.ts).
    const relayed = t3McpForCli(realMcpSessions, () => environmentServices().t3McpUrl());
    // binaryPath, homePath and launchArgs are not used: the image's binary and the CLI profile decide (plan §3).
    const settings = {
      ...config,
      enabled,
      setupMode: "existing" as const,
      binaryPath: "codex",
      homePath: "",
      launchArgs: "",
    } satisfies CodexSettings;
    const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    const fileSystem = yield* FileSystem.FileSystem;
    const adapter = yield* makeCodexAdapter({
      instanceId,
      settings,
      environment: {},
      clientFactory: cliClientFactory(spawner, sessions),
      digest: yield* Digest.Digest,
      fileSystem,
      idAllocator: yield* IdAllocator.IdAllocatorV2,
      serverConfig: yield* ServerConfig,
      // t3flare: Codex usage comes from the Model relay's `UsageStore` (not stock transcript scanning, which
      // `builtInDrivers.ts` shadows), so skip writing unread `.jsonl` receipts into DO SQLite.
      sampleUsage: CodexSampleUsage.CodexSampleUsage.of({ record: () => Effect.void }),
      continuationRequests,
    }).pipe(Effect.provideService(McpProviderSessions.McpProviderSessions, relayed));
    return {
      instanceId,
      driverKind: CODEX_DRIVER,
      continuationIdentity,
      displayName,
      accentColor,
      enabled: enabled && config.setupMode !== "managed",
      snapshot,
      // SPI-1151: the Workspace's Repo skills at Codex's roots, from the Workspace DO (never a spawn in the project).
      snapshotForCwd: cliSnapshotForCwdOf({
        machine: snapshot.getSnapshot,
        driver: CODEX_DRIVER,
        instanceId,
        agent: "codex",
      }),
      orchestrationAdapter: wrapCliAdapter(adapter, { sessions }),
      // Pi Durable's text generation on the Model endpoints; a review guide's investigation runs `codex exec` read-only in
      // the checkout (G7).
      textGeneration: TextGenerationOperations.fromRunner(
        "CodexTextGeneration",
        withCodexInvestigation(spawner, fileSystem, runText),
      ),
    } satisfies ProviderInstance;
  }),
};
