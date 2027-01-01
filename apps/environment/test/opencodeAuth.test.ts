// OpenCode ProviderAuthController, dynamic catalog mapping/coexistence, failure attribution, and direct ACP usage invariants (ADR-0051).
import type { ModelEndpoints } from "@t3flare/models/endpoints";
import type { UsageEntry } from "@t3flare/models/usage";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";
import { describe, expect, it } from "vitest";

import type { OpenCodeBroker, OpenCodeSignInStatus } from "../src/credentials/opencodeBroker.ts";
import { bindEnvironmentServices } from "../src/agents/bindings.ts";
import { acpFlavor, runOpenCodeModelRefresh, shouldRestartAcpSelection } from "../src/provider/cli/acpDriver.ts";
import { cliPromptFailure, guardedRuntime } from "../src/provider/cli/acpFlavor.ts";
import { makeOpenCodeBrokerAuth } from "../src/provider/cli/opencodeAuth.ts";
import {
  mapOpenCodeCatalogResponse,
  probeOpenCodeCatalogEffect,
  readCachedOpenCodeCatalog,
  writeCachedOpenCodeCatalog,
} from "../src/provider/cli/opencodeCatalog.ts";
import { isOpenCodeRelayModel, opencodeModelId, opencodeModelsOf } from "../src/provider/cli/opencodeEndpoints.ts";
import { CliSpawn, type CliSession, type CliSessions } from "../src/provider/cli/wrapper.ts";

const INSTANCE_ID = ProviderInstanceId.make("opencode");
const DRIVER_KIND = ProviderDriverKind.make("opencode");

const makeFakeBroker = () => {
  let pollCalls = 0;
  let signedIn = false;
  let cancelled = false;
  let signedOutCalls = 0;
  const statusOf = (): OpenCodeSignInStatus => ({
    signedIn,
    accountId: signedIn ? "u1" : null,
    email: signedIn ? "owner@example.com" : null,
    orgId: signedIn ? "org_1" : null,
    orgName: signedIn ? "Acme" : null,
    signedInAt: signedIn ? 1_000 : null,
    expiresAt: signedIn ? 3_600_000 : null,
    refreshedAt: null,
    pendingSince: null,
    problem: null,
    problemAt: null,
  });
  const broker: OpenCodeBroker = {
    available: true,
    status: () => statusOf(),
    start: async () => ({
      authorizeUrl: "https://opencode.ai/console/device?user_code=ABCD-1234&client_id=opencode-cli",
      userCode: "ABCD-1234",
      expiresAt: Date.now() + 600_000,
      intervalSeconds: 1,
    }),
    poll: async () => {
      pollCalls++;
      if (pollCalls === 1) {
        return {
          ok: false,
          waiting: true,
          nextPollAt: Date.now() + 10,
          intervalMs: 10,
          problem: "Waiting...",
        };
      }
      signedIn = true;
      return { ok: true, status: statusOf() };
    },
    cancelPending: async () => {
      cancelled = true;
    },
    access: async () => ({ ok: false, reason: "signed_out", message: "signed out" }),
    directAccess: async () => ({ ok: false, reason: "signed_out", message: "signed out" }),
    directLaunchCredential: async () => ({ ok: false, reason: "signed_out", message: "signed out" }),
    secrets: async () => [],
    signOut: async () => {
      signedOutCalls++;
      signedIn = false;
      return { signedOut: true, revoked: true };
    },
  };
  return {
    broker,
    get pollCalls() {
      return pollCalls;
    },
    get cancelled() {
      return cancelled;
    },
    get signedOutCalls() {
      return signedOutCalls;
    },
  };
};

describe("OpenCode Broker ProviderAuthController", () => {
  it("emits deviceCode interaction, polls until approval, triggers catalog refresh, and clears on logout", async () => {
    const fake = makeFakeBroker();
    let changedCount = 0;
    let signedInCount = 0;
    let signedOutCount = 0;

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const observedPhases: Array<string> = [];
          const auth = yield* makeOpenCodeBrokerAuth({
            instanceId: INSTANCE_ID,
            broker: () => fake.broker,
            sleep: () => Effect.sleep(5),
            onChanged: Effect.sync(() => {
              changedCount++;
            }),
            onSignedIn: Effect.sleep(10).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  signedInCount++;
                }),
              ),
            ),
            onSignedOut: Effect.sync(() => {
              signedOutCount++;
            }),
          });

          const started = yield* auth.start("client-1");
          expect(started.phase).toBe("waiting");
          expect(started.authorizationUrl).toBe(
            "https://opencode.ai/console/device?user_code=ABCD-1234&client_id=opencode-cli",
          );
          expect(started.interaction).toEqual({
            type: "deviceCode",
            id: started.flowId,
            url: started.authorizationUrl,
            userCode: "ABCD-1234",
          });

          // Wait for polling fiber to transition through verifying -> succeeded.
          const states = yield* auth.subscribe("client-1").pipe(
            Stream.tap((s) => Effect.sync(() => observedPhases.push(s.phase))),
            Stream.takeUntil((s) => s.phase === "succeeded" || s.phase === "failed"),
            Stream.runCollect,
          );
          const list = Array.from(states);
          expect(list.at(-1)?.phase).toBe("succeeded");
          expect(observedPhases).toContain("verifying");
          const verifying = list.find((s) => s.phase === "verifying");
          expect(verifying?.interaction).toBeNull();
          expect(verifying?.authorizationUrl).toBeNull();
          expect(fake.pollCalls).toBe(2);
          expect(signedInCount).toBe(1);
          expect(changedCount).toBeGreaterThanOrEqual(2);

          // Logout calls broker.signOut and onSignedOut.
          const afterLogout = yield* auth.logout(Effect.void);
          expect(afterLogout.phase).toBe("idle");
          expect(fake.signedOutCalls).toBe(1);
          expect(signedOutCount).toBe(1);
        }),
      ).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
    );
  });

  it("cancels an in-flight device sign-in and clears pending broker state", async () => {
    const fake = makeFakeBroker();
    // Keep polling forever so cancel interrupts it cleanly.
    fake.broker.poll = async () => ({
      ok: false,
      waiting: true,
      nextPollAt: Date.now() + 60_000,
      intervalMs: 60_000,
      problem: "waiting",
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const auth = yield* makeOpenCodeBrokerAuth({
            instanceId: INSTANCE_ID,
            broker: () => fake.broker,
            sleep: () => Effect.sleep(5_000),
            onChanged: Effect.void,
          });
          const started = yield* auth.start("client-1");
          const cancelled = yield* auth.cancel("client-1", started.flowId!);
          expect(cancelled.phase).toBe("cancelled");
          expect(fake.cancelled).toBe(true);
        }),
      ).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
    );
  });
});

describe("OpenCode catalog mapping & direct/relay model coexistence", () => {
  it("maps enabled opencode/* and opencode-go/* models with exact effort variants and merges relay endpoints after direct", () => {
    const catalog = mapOpenCodeCatalogResponse({
      providers: [
        { id: "opencode", name: "OpenCode" },
        { id: "opencode-go", name: "OpenCode Go" },
        { id: "ignored", name: "Ignored" },
      ],
      models: [
        {
          id: "claude-sonnet-5-6",
          providerID: "opencode",
          name: "Claude Sonnet 5.6",
          enabled: true,
          variants: [{ id: "low" }, { id: "xhigh" }],
        },
        {
          id: "glm-5.4",
          providerID: "opencode-go",
          name: "GLM-5.4",
          enabled: true,
          variants: [{ id: "high" }],
        },
        {
          id: "longcat-2.5",
          providerID: "opencode-go",
          name: "Longcat 2.5",
          enabled: true,
          variants: [],
        },
        { id: "disabled-model", providerID: "opencode", enabled: false, variants: [] },
        { id: "other", providerID: "ignored", enabled: true, variants: [] },
      ],
      defaultModel: { providerID: "opencode", id: "claude-sonnet-5-6" },
    });

    expect(catalog.map((m) => m.slug)).toEqual([
      "opencode/claude-sonnet-5-6",
      "opencode-go/glm-5.4",
      "opencode-go/longcat-2.5",
    ]);
    expect(catalog[0]).toMatchObject({ subProvider: "OpenCode", isDefault: true });
    expect(catalog[0]!.capabilities?.optionDescriptors).toEqual([
      {
        id: "effort",
        label: "Effort",
        type: "select",
        options: [
          { id: "default", label: "Default", isDefault: true },
          { id: "low", label: "Low" },
          { id: "xhigh", label: "Extra high" },
        ],
      },
    ]);
    expect(catalog[1]).toMatchObject({ subProvider: "OpenCode Go" });
    expect(catalog[2]!.capabilities?.optionDescriptors).toEqual([]);

    const endpoints: ModelEndpoints = {
      revision: 1,
      endpoints: [
        {
          id: "comm",
          label: "Commissary",
          api: "anthropic-messages",
          baseUrl: "https://comm.example",
          auth: "api-key",
          headers: {},
          models: [
            {
              id: "claude-haiku-5-5",
              name: "Claude Haiku",
              reasoning: false,
              input: ["text"],
              contextWindow: 100_000,
              maxTokens: 8_000,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              known: false,
            },
          ],
        },
      ],
    };

    const merged = opencodeModelsOf(endpoints, { directSignedIn: true, catalog });
    expect(merged.map((m) => m.slug)).toEqual([
      "opencode/claude-sonnet-5-6",
      "opencode-go/glm-5.4",
      "opencode-go/longcat-2.5",
      "comm/claude-haiku-5-5",
    ]);
    expect(merged.filter((m) => m.isDefault)).toHaveLength(1);
    expect(merged[0]!.isDefault).toBe(true);

    // Model id routing: native passes through unchanged, relay maps to t3flare-endpoint-<id>/<model>.
    expect(isOpenCodeRelayModel("opencode-go/glm-5.4", endpoints)).toBe(false);
    expect(isOpenCodeRelayModel("comm/claude-haiku-5-5", endpoints)).toBe(true);
    expect(opencodeModelId("opencode-go/glm-5.4", endpoints, { directSignedIn: true, catalog })).toBe(
      "opencode-go/glm-5.4",
    );
    expect(opencodeModelId("comm/claude-haiku-5-5", endpoints, { directSignedIn: true, catalog })).toBe(
      "t3flare-endpoint-comm/claude-haiku-5-5",
    );
    expect(opencodeModelId("default", endpoints, { directSignedIn: true, catalog })).toBe("opencode/claude-sonnet-5-6");
    // When direct-signed-in with an empty/cold catalog, "default" stays "default" (never falls back to an unconfigured relay slug).
    expect(opencodeModelId("default", endpoints, { directSignedIn: true, catalog: [] })).toBe("default");

    // Switching between direct and relay models restarts the ACP session; direct -> direct does not.
    const sessions: CliSessions = new Map();
    expect(
      shouldRestartAcpSelection(
        "opencode",
        { current: { model: "opencode-go/glm-5.4" }, target: { model: "comm/claude-haiku-5-5" } },
        endpoints,
        sessions,
      ),
    ).toBe(true);
    expect(
      shouldRestartAcpSelection(
        "opencode",
        { current: { model: "comm/claude-haiku-5-5" }, target: { model: "opencode/claude-sonnet-5-6" } },
        endpoints,
        sessions,
      ),
    ).toBe(true);
    expect(
      shouldRestartAcpSelection(
        "opencode",
        { current: { model: "opencode-go/glm-5.4" }, target: { model: "opencode/claude-sonnet-5-6" } },
        endpoints,
        sessions,
      ),
    ).toBe(false);
  });

  it("stops the Auth-runner Container on interruption, fails on zero models, and treats unsigned-in refresh as a no-op", async () => {
    let stopped = 0;
    const hangingHandle = {
      stdout: {
        [Symbol.asyncIterator]: () => ({ next: () => new Promise<IteratorResult<Uint8Array>>(() => undefined) }),
      },
      stderr: {
        [Symbol.asyncIterator]: () => ({
          next: async (): Promise<IteratorResult<Uint8Array>> => ({ done: true, value: undefined }),
        }),
      },
      complete: () => new Promise<never>(() => undefined),
      stop: async () => {
        stopped++;
      },
      write: async () => undefined,
      closeStdin: async () => undefined,
      exit: new Promise<number>(() => undefined),
    };

    const timedOut = await Effect.runPromise(
      Effect.scoped(
        probeOpenCodeCatalogEffect({ access: "syn-access" }, { startSession: async () => hangingHandle as never }),
      ).pipe(
        Effect.timeoutOrElse({
          duration: 20,
          orElse: () => Effect.succeed("timed-out" as const),
        }),
      ),
    );
    expect(timedOut).toBe("timed-out");
    expect(stopped).toBe(1);

    // Zero models fails the probe (preserving warm DO KV cache).
    let zeroStopped = 0;
    const emptyHandle = {
      ...hangingHandle,
      stdout: (async function* () {
        yield new TextEncoder().encode(JSON.stringify({ providers: [], models: [], defaultModel: null }) + "\n");
      })(),
      complete: async () => ({ exitCode: 0 }),
      stop: async () => {
        zeroStopped++;
      },
    };
    await expect(
      Effect.runPromise(
        Effect.scoped(
          probeOpenCodeCatalogEffect({ access: "syn-access" }, { startSession: async () => emptyHandle as never }),
        ),
      ),
    ).rejects.toThrow(/zero opencode/i);
    expect(zeroStopped).toBe(1);

    // Unsigned-in global Refresh clears stale catalog and succeeds as a no-op (never throws ProviderDriverError).
    const kvMap = new Map<string, unknown>();
    const kv = {
      get: <T>(key: string) => kvMap.get(key) as T | undefined,
      put: <T>(key: string, value: T) => void kvMap.set(key, value),
      delete: (key: string) => kvMap.delete(key),
      list: () => new Map(kvMap),
    };
    writeCachedOpenCodeCatalog(kv, INSTANCE_ID, [
      { slug: "opencode/stale", name: "Stale", isCustom: false, isDefault: true, capabilities: null },
    ]);
    const fake = makeFakeBroker();
    bindEnvironmentServices({ kv, openCodeAuth: fake.broker } as never);
    let refreshed = 0;
    await Effect.runPromise(
      runOpenCodeModelRefresh(
        DRIVER_KIND,
        INSTANCE_ID,
        Effect.sync(() => {
          refreshed++;
        }),
      ),
    );
    expect(refreshed).toBe(1);
    expect(readCachedOpenCodeCatalog(kv, INSTANCE_ID)).toBeUndefined();
  });
});

describe("OpenCode direct ACP usage recording & mid-session failure attribution", () => {
  it("records per-turn rows with costUsd: null, resolves 'default' model from configOptions, and records zero rows on relay turns", async () => {
    const recorded: Array<UsageEntry> = [];
    let directActive = true;
    let notifyHandler: ((notification: EffectAcpSchema.SessionNotification) => Effect.Effect<void>) | undefined;

    const fakeRuntime = {
      start: () =>
        Effect.succeed({
          sessionId: "s1",
          sessionSetupResult: {
            configOptions: [
              { id: "model", category: "model", type: "select", currentValue: "opencode-go/glm-5.4", options: [] },
            ],
          },
        } as unknown as AcpSessionRuntime.AcpSessionRuntimeStartResult),
      loadSession: () => Effect.die("unused"),
      resumeSession: () => Effect.die("unused"),
      forkSession: () => Effect.die("unused"),
      setModel: () => Effect.void,
      setSessionModel: () => Effect.void,
      setConfigOption: () => Effect.succeed({ configOptions: [] }),
      handleSessionUpdate: (handler: (notification: EffectAcpSchema.SessionNotification) => Effect.Effect<void>) => {
        notifyHandler = handler;
        return Effect.void;
      },
      handleRequestPermission: () => Effect.void,
      setMode: () => Effect.void,
      getModeState: Effect.succeed(undefined),
      getConfigOptions: Effect.succeed([]),
      prompt: () =>
        Effect.gen(function* () {
          // OpenCode v2.6.7 emits cumulative session cost in usage_update; costUsd MUST stay null so per-turn tokens are priced.
          if (notifyHandler !== undefined) {
            yield* notifyHandler({
              sessionId: "s1",
              update: {
                sessionUpdate: "usage_update",
                used: 150,
                size: 100_000,
                cost: { amount: 0.99, currency: "USD" },
              } as unknown as EffectAcpSchema.SessionNotification["update"],
            });
          }
          return {
            stopReason: "end_turn",
            usage: {
              inputTokens: 100,
              outputTokens: 50,
              thoughtTokens: 20,
              cachedReadTokens: 10,
              totalTokens: 180,
            },
          } as unknown as EffectAcpSchema.PromptResponse;
        }),
    } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];

    const wrapped = guardedRuntime("opencode", fakeRuntime, {
      directUsage: {
        active: () => directActive,
        sessionId: () => "proc-oc-1",
        // Even when session.model is "default", activeModel captured from start() configOptions records usage!
        fallbackModel: () => "default",
        record: (entries) => recorded.push(...entries),
        now: () => 1_700_000_000_000,
      },
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* wrapped.start();
        yield* wrapped.handleSessionUpdate(() => Effect.void);
        yield* wrapped.prompt({ prompt: [] });
        // Switch to relay mode: MUST record zero rows (preventing relay double-counting).
        directActive = false;
        yield* wrapped.prompt({ prompt: [] });
      }),
    );

    expect(recorded).toEqual([
      {
        agent: "opencode",
        endpointId: "cli-sign-in",
        modelId: "glm-5.4",
        at: 1_700_000_000_000,
        session: "proc-oc-1",
        input: 100,
        output: 50,
        cacheRead: 10,
        cacheWrite: 0,
        reasoning: 20,
        costUsd: null,
      },
    ]);
  });

  it("attributes mid-session OpenCode Console revocation to OpenCode sign-in even after global signedIn flips false", async () => {
    const signedOutCause = new EffectAcpErrors.AcpRequestError({
      code: -32603,
      errorMessage: "Reconnect OpenCode Console to continue.",
    });
    expect(cliPromptFailure(signedOutCause, { cli: "opencode", directCliSignIn: true })).toMatchObject({
      class: "permission_error",
      message: "OpenCode's sign-in expired or was refused. Sign in again in Settings → Providers → OpenCode.",
    });

    let globalSignedIn = false; // Broker already flipped signedIn=false on invalid_grant!
    const directSession: CliSession = {
      thread: "t-direct",
      process: undefined,
      runtimeMode: "approval-required",
      interactionMode: "default",
      workspace: null,
      turnActive: false,
      limitFiber: undefined,
      model: "opencode-go/glm-5.4",
      directCliSignIn: true,
    };
    const flavor = acpFlavor("opencode", DRIVER_KIND, {
      directSignedIn: () => globalSignedIn,
      spawn: () =>
        Effect.succeed({
          start: () => Effect.die("unused"),
          loadSession: () => Effect.die("unused"),
          resumeSession: () => Effect.die("unused"),
          forkSession: () => Effect.die("unused"),
          setModel: () => Effect.void,
          setSessionModel: () => Effect.void,
          setConfigOption: () => Effect.succeed({ configOptions: [] }),
          setMode: () => Effect.void,
          getModeState: Effect.succeed(undefined),
          getConfigOptions: Effect.succeed([]),
          handleSessionUpdate: () => Effect.void,
          handleRequestPermission: () => Effect.void,
          prompt: () => Effect.fail(signedOutCause),
        } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"]),
    });

    const caught = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* flavor.makeRuntime({ cwd: "/w/demo", mcpServers: [] } as never);
          return yield* runtime.prompt({ prompt: [] }).pipe(Effect.flip);
        }).pipe(
          Effect.provideService(CliSpawn, directSession),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, {} as never),
        ),
      ),
    );
    expect(flavor.promptFailure?.(caught)).toMatchObject({
      class: "permission_error",
      message: "OpenCode's sign-in expired or was refused. Sign in again in Settings → Providers → OpenCode.",
    });

    // Conversely, a relay session failing with 401 while globalSignedIn is true still reports the Model-endpoint message.
    globalSignedIn = true;
    const relayCause = new EffectAcpErrors.AcpRequestError({ code: -32603, errorMessage: "HTTP 401 unauthorized" });
    const relaySession: CliSession = { ...directSession, thread: "t-relay", directCliSignIn: false };
    const relayFlavor = acpFlavor("opencode", DRIVER_KIND, {
      directSignedIn: () => globalSignedIn,
      spawn: () =>
        Effect.succeed({
          start: () => Effect.die("unused"),
          loadSession: () => Effect.die("unused"),
          resumeSession: () => Effect.die("unused"),
          forkSession: () => Effect.die("unused"),
          setModel: () => Effect.void,
          setSessionModel: () => Effect.void,
          setConfigOption: () => Effect.succeed({ configOptions: [] }),
          setMode: () => Effect.void,
          getModeState: Effect.succeed(undefined),
          getConfigOptions: Effect.succeed([]),
          handleSessionUpdate: () => Effect.void,
          handleRequestPermission: () => Effect.void,
          prompt: () => Effect.fail(relayCause),
        } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"]),
    });
    const relayCaught = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* relayFlavor.makeRuntime({ cwd: "/w/demo", mcpServers: [] } as never);
          return yield* runtime.prompt({ prompt: [] }).pipe(Effect.flip);
        }).pipe(
          Effect.provideService(CliSpawn, relaySession),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, {} as never),
        ),
      ),
    );
    expect(relayFlavor.promptFailure?.(relayCaught)).toMatchObject({
      class: "permission_error",
      message:
        "The Model endpoint refused the agent's credential. Check the endpoint's key or sign-in on the Settings page; this agent never signs in to a vendor itself.",
    });
  });
});
