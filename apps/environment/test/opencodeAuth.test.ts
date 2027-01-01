// OpenCode ProviderAuthController, dynamic catalog mapping/coexistence, and direct ACP usage invariants (Option B2b).
import type { ModelEndpoints } from "@t3flare/models/endpoints";
import type { UsageEntry } from "@t3flare/models/usage";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type * as EffectAcpSchema from "effect-acp/compat";
import { describe, expect, it } from "vitest";

import type { OpenCodeBroker, OpenCodeSignInStatus } from "../src/credentials/opencodeBroker.ts";
import { guardedRuntime } from "../src/provider/cli/acpFlavor.ts";
import { makeOpenCodeBrokerAuth } from "../src/provider/cli/opencodeAuth.ts";
import { mapOpenCodeCatalogResponse } from "../src/provider/cli/opencodeCatalog.ts";
import { isOpenCodeRelayModel, opencodeModelId, opencodeModelsOf } from "../src/provider/cli/opencodeEndpoints.ts";

const INSTANCE_ID = ProviderInstanceId.make("opencode");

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
          const auth = yield* makeOpenCodeBrokerAuth({
            instanceId: INSTANCE_ID,
            broker: () => fake.broker,
            sleep: () => Effect.sleep(5),
            onChanged: Effect.sync(() => {
              changedCount++;
            }),
            onSignedIn: Effect.sync(() => {
              signedInCount++;
            }),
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

          // Wait for polling fiber to reach succeeded.
          const finalState = yield* auth.subscribe("client-1").pipe(
            Stream.filter((s) => s.phase === "succeeded" || s.phase === "failed"),
            Stream.take(1),
            Stream.runHead,
          );
          expect(finalState._tag).toBe("Some");
          if (finalState._tag === "Some") {
            expect(finalState.value.phase).toBe("succeeded");
          }
          expect(fake.pollCalls).toBe(2);
          expect(signedInCount).toBe(1);
          expect(changedCount).toBeGreaterThanOrEqual(1);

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
  });
});

describe("OpenCode direct ACP usage recording", () => {
  it("records one deduped row with USD cost on direct turns and zero rows on relay turns", async () => {
    const recorded: Array<UsageEntry> = [];
    let directActive = true;
    let notifyHandler: ((notification: EffectAcpSchema.SessionNotification) => Effect.Effect<void>) | undefined;

    const fakeRuntime = {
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
          // OpenCode v2.6.7 emits usage_update (with USD cost) before PromptResponse.usage resolves.
          if (notifyHandler !== undefined) {
            yield* notifyHandler({
              sessionId: "s1",
              update: {
                sessionUpdate: "usage_update",
                used: 150,
                size: 100_000,
                cost: { amount: 0.0125, currency: "USD" },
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
        fallbackModel: () => "opencode-go/glm-5.4",
        record: (entries) => recorded.push(...entries),
        now: () => 1_700_000_000_000,
      },
    });

    await Effect.runPromise(
      Effect.gen(function* () {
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
        costUsd: 0.0125,
      },
    ]);
  });
});
