// @effect-diagnostics nodeBuiltinImport:off
// Unit tests for Antigravity CLI sign-in ACP usage extraction and recording (ADR-0051 §5, SPI-1464):
// verifies `PromptResponse.usage` (`geminiPromptUsage` uncached input + cachedRead + thoughtTokens), `usage_update`
// token breakdowns vs pure context-window updates, model tracking across `start`/`setModel`, SQLite `t3flare_usage`
// persistence, and zero double-counting for Model-relayed `gemini-api-key` turns.
import { DatabaseSync } from "node:sqlite";

import type { SqlStorage } from "@cloudflare/workers-types/index.ts";
import { EMPTY_ENDPOINTS } from "@t3flare/models/endpoints";
import type { UsageEntry } from "@t3flare/models/usage";
import { ANTIGRAVITY_DEFAULT_MODEL } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as EffectAcpSchema from "effect-acp/compat";
import { describe, expect, it } from "vitest";

import { wrapAntigravityDirectUsageRuntime } from "../src/provider/cli/antigravityDriver.ts";
import {
  ANTIGRAVITY_CLI_SIGN_IN_ENDPOINT,
  extractAntigravityPromptResponseUsage,
  extractAntigravityUsageUpdateNotification,
  normalizeAntigravityUsageModel,
} from "../src/provider/cli/antigravityUsage.ts";
import { resetUsageStoreForTests, usageRecordOfRow, usageStore } from "../src/usage/records.ts";

const fakeSql = (): SqlStorage => {
  const db = new DatabaseSync(":memory:");
  return {
    exec: (query: string, ...bindings: Array<unknown>) => {
      const stmt = db.prepare(query);
      if (/^\s*SELECT\b/i.test(query)) {
        const rows = stmt.all(...(bindings as Array<string | number | null | Uint8Array>));
        return { toArray: () => rows };
      }
      stmt.run(...(bindings as Array<string | number | null | Uint8Array>));
      return { toArray: () => [] };
    },
  } as unknown as SqlStorage;
};

describe("antigravityUsage pure extraction (SPI-1464)", () => {
  it("normalizes model ids and rejects placeholder defaults", () => {
    expect(normalizeAntigravityUsageModel("  gemini-3-pro  ")).toBe("gemini-3-pro");
    expect(normalizeAntigravityUsageModel("")).toBeUndefined();
    expect(normalizeAntigravityUsageModel("default")).toBeUndefined();
    expect(normalizeAntigravityUsageModel(ANTIGRAVITY_DEFAULT_MODEL)).toBeUndefined();
  });

  it("extracts per-turn usage from PromptResponse.usage (uncached input, cacheRead, thoughtTokens clamped to output)", () => {
    const response = {
      stopReason: "end_turn",
      usage: {
        inputTokens: 1_200,
        cachedReadTokens: 8_000,
        cachedWriteTokens: 0,
        outputTokens: 350,
        thoughtTokens: 120,
        totalTokens: 9_550,
      },
    } as unknown as EffectAcpSchema.PromptResponse;

    expect(
      extractAntigravityPromptResponseUsage(response, {
        session: "proc-ag-1",
        fallbackModel: "gemini-3-pro",
        now: 1_700_000_000_000,
      }),
    ).toEqual([
      {
        agent: "antigravity",
        endpointId: ANTIGRAVITY_CLI_SIGN_IN_ENDPOINT,
        modelId: "gemini-3-pro",
        at: 1_700_000_000_000,
        session: "proc-ag-1",
        input: 1_200,
        cacheRead: 8_000,
        cacheWrite: 0,
        output: 350,
        reasoning: 120,
        costUsd: null,
      },
    ]);
  });

  it("ignores context-window-only usage_update notifications and extracts structured token usage_update payloads", () => {
    const contextOnly = {
      sessionId: "ag-s-1",
      update: { sessionUpdate: "usage_update", used: 9_000, size: 1_048_576 },
    } as unknown as EffectAcpSchema.SessionNotification;
    expect(
      extractAntigravityUsageUpdateNotification(contextOnly, {
        session: "proc-ag-1",
        fallbackModel: "gemini-3-pro",
        now: 1_700_000_000_000,
      }),
    ).toEqual([]);

    const withUsageMeta = {
      sessionId: "ag-s-1",
      update: {
        sessionUpdate: "usage_update",
        used: 9_500,
        size: 1_048_576,
        _meta: {
          model: "gemini-3-flash",
          usage: {
            inputTokens: 400,
            cachedReadTokens: 100,
            outputTokens: 80,
            thoughtTokens: 20,
          },
        },
      },
    } as unknown as EffectAcpSchema.SessionNotification;
    expect(
      extractAntigravityUsageUpdateNotification(withUsageMeta, {
        session: "proc-ag-1",
        fallbackModel: ANTIGRAVITY_DEFAULT_MODEL,
        now: 1_700_000_000_000,
      }),
    ).toEqual([
      {
        agent: "antigravity",
        endpointId: ANTIGRAVITY_CLI_SIGN_IN_ENDPOINT,
        modelId: "gemini-3-flash",
        at: 1_700_000_000_000,
        session: "proc-ag-1",
        input: 400,
        cacheRead: 100,
        cacheWrite: 0,
        output: 80,
        reasoning: 20,
        costUsd: null,
      },
    ]);
  });
});

describe("wrapAntigravityDirectUsageRuntime dedupe & SQLite persistence (SPI-1464)", () => {
  it("tracks resolved model from start()/setModel(), dedupes usage_update vs PromptResponse, and skips relayed turns", async () => {
    resetUsageStoreForTests();
    const store = usageStore(fakeSql());
    const now = 1_700_000_000_000;
    let updateHandler: ((n: EffectAcpSchema.SessionNotification) => Effect.Effect<void>) | undefined;
    let nextNotifications: ReadonlyArray<EffectAcpSchema.SessionNotification> = [];
    let nextPromptResponse: EffectAcpSchema.PromptResponse = {
      stopReason: "end_turn",
      usage: { inputTokens: 300, cachedReadTokens: 50, outputTokens: 90, thoughtTokens: 15, totalTokens: 440 },
    } as unknown as EffectAcpSchema.PromptResponse;

    const stubRuntime = {
      start: () =>
        Effect.succeed({
          initializeResult: { protocolVersion: 1 },
          sessionSetupResult: {
            sessionId: "ag-s-1",
            configOptions: [
              {
                id: "model",
                name: "Model",
                category: "model",
                type: "select",
                currentValue: "gemini-3-pro",
                options: [{ value: "gemini-3-pro", name: "Gemini 3 Pro" }],
              },
            ],
          },
          sessionId: "ag-s-1",
          modelConfigId: "model",
        }),
      loadSession: () => Effect.die("unused"),
      resumeSession: () => Effect.die("unused"),
      forkSession: () => Effect.die("unused"),
      setModel: () => Effect.succeed({}),
      setSessionModel: () => Effect.succeed({}),
      setConfigOption: () => Effect.succeed({ configOptions: [] }),
      handleSessionUpdate: (handler: (n: EffectAcpSchema.SessionNotification) => Effect.Effect<void>) =>
        Effect.sync(() => {
          updateHandler = handler;
        }),
      prompt: Effect.fn("prompt")(function* () {
        if (updateHandler !== undefined) {
          for (const notification of nextNotifications) {
            yield* updateHandler(notification);
          }
        }
        return nextPromptResponse;
      }),
    } as never;

    let directActive = true;
    const batches: Array<ReadonlyArray<UsageEntry>> = [];
    const wrapped = wrapAntigravityDirectUsageRuntime(stubRuntime, {
      active: () => directActive,
      sessionId: () => "proc-ag-direct-1",
      fallbackModel: () => ANTIGRAVITY_DEFAULT_MODEL,
      now: () => now,
      record: (entries) => {
        batches.push(entries);
        store.record(entries, EMPTY_ENDPOINTS, now);
      },
    });

    await Effect.runPromise(wrapped.handleSessionUpdate(() => Effect.void));
    await Effect.runPromise(wrapped.start());

    // Turn 1: context-only usage_update + PromptResponse.usage -> recorded once using resolved model `gemini-3-pro`!
    nextNotifications = [
      {
        sessionId: "ag-s-1",
        update: { sessionUpdate: "usage_update", used: 500, size: 1_048_576 },
      } as unknown as EffectAcpSchema.SessionNotification,
    ];
    await Effect.runPromise(wrapped.prompt([] as never));
    expect(batches).toHaveLength(1);
    expect(batches[0]?.[0]?.modelId).toBe("gemini-3-pro");

    // Turn 2: switch model via setModel, send TWO token-bearing usage_update notifications + PromptResponse -> deduped (recorded once)!
    await Effect.runPromise(wrapped.setModel("gemini-3-flash"));
    nextNotifications = [
      {
        sessionId: "ag-s-1",
        update: {
          sessionUpdate: "usage_update",
          used: 900,
          size: 1_048_576,
          _meta: { usage: { inputTokens: 100, outputTokens: 40 } },
        },
      } as unknown as EffectAcpSchema.SessionNotification,
      {
        sessionId: "ag-s-1",
        update: {
          sessionUpdate: "usage_update",
          used: 950,
          size: 1_048_576,
          _meta: { usage: { inputTokens: 100, outputTokens: 40 } },
        },
      } as unknown as EffectAcpSchema.SessionNotification,
    ];
    await Effect.runPromise(wrapped.prompt([] as never));
    expect(batches).toHaveLength(2);
    expect(batches[1]?.[0]).toMatchObject({ modelId: "gemini-3-flash", input: 100, output: 40 });

    // Turn 3: directActive=false (relayed gemini-api-key turn) -> ZERO ACP recording!
    directActive = false;
    await Effect.runPromise(wrapped.prompt([] as never));
    expect(batches).toHaveLength(2);

    const rows = store.read(now - 60_000);
    expect(rows).toHaveLength(2);
    const proRow = rows.find((r) => r.model === "gemini-3-pro")!;
    expect(usageRecordOfRow(proRow)).toMatchObject({
      provider: "antigravity",
      model: `${ANTIGRAVITY_CLI_SIGN_IN_ENDPOINT}/gemini-3-pro`,
      rateModel: "gemini-3-pro",
      sessionId: "antigravity:proc-ag-direct-1",
      totals: {
        uncachedInputTokens: 300,
        cachedInputTokens: 50,
        cacheCreationTokens: 0,
        outputTokens: 90,
        reasoningTokens: 15,
      },
      reportedCostUsd: null,
    });
  });
});
