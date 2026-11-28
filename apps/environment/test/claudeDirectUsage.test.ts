// @effect-diagnostics nodeBuiltinImport:off
// Unit tests for Claude Code direct CLI sign-in usage recording (ADR-0051, SPI-1466):
// verifies ACP v2 `state_update` (`idle`) and v1 `PromptResponse` usage extraction, SQLite `t3flare_usage`
// persistence, and zero double-counting for relayed Model endpoint turns.
import { DatabaseSync } from "node:sqlite";

import type { SqlStorage } from "@cloudflare/workers-types/index.ts";
import { EMPTY_ENDPOINTS } from "@t3flare/models/endpoints";
import type { UsageEntry } from "@t3flare/models/usage";
import * as Effect from "effect/Effect";
import type * as EffectAcpSchema from "effect-acp/compat";
import { describe, expect, it } from "vitest";

import { guardedRuntime } from "../src/provider/cli/acpFlavor.ts";
import {
  CLAUDE_CLI_SIGN_IN_ENDPOINT,
  extractClaudeAcpNotificationUsage,
  extractClaudePromptResponseUsage,
} from "../src/provider/cli/claudeUsage.ts";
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

describe("claudeUsage extraction", () => {
  it("extracts per-model incremental usage from ACP v2 idle state_update _meta.quota.model_usage", () => {
    const notification = {
      sessionId: "s-1",
      update: {
        sessionUpdate: "state_update",
        state: "idle",
        stopReason: "end_turn",
        usage: {
          inputTokens: 120,
          outputTokens: 45,
          cachedReadTokens: 1_000,
          cachedWriteTokens: 200,
          totalTokens: 1_365,
        },
        _meta: {
          quota: {
            token_count: {
              totalTokens: 1_365,
              inputTokens: 120,
              cachedInputTokens: 1_000,
              cachedWriteTokens: 200,
              outputTokens: 45,
              reasoningOutputTokens: 0,
            },
            model_usage: [
              {
                model: "claude-opus-5-5[1m]",
                token_count: {
                  totalTokens: 1_200,
                  inputTokens: 100,
                  cachedInputTokens: 900,
                  cachedWriteTokens: 160,
                  outputTokens: 40,
                  reasoningOutputTokens: 0,
                },
              },
              {
                model: "claude-haiku-5-5",
                token_count: {
                  totalTokens: 165,
                  inputTokens: 20,
                  cachedInputTokens: 100,
                  cachedWriteTokens: 40,
                  outputTokens: 5,
                  reasoningOutputTokens: 0,
                },
              },
            ],
          },
        },
      },
    } as unknown as EffectAcpSchema.SessionNotification;

    expect(
      extractClaudeAcpNotificationUsage(notification, {
        session: "proc-1",
        fallbackModel: "claude-opus-5-5",
        now: 1_700_000_000_000,
      }),
    ).toEqual([
      {
        agent: "claude",
        endpointId: CLAUDE_CLI_SIGN_IN_ENDPOINT,
        modelId: "claude-opus-5-5",
        at: 1_700_000_000_000,
        session: "proc-1",
        input: 100,
        cacheRead: 900,
        cacheWrite: 160,
        output: 40,
        reasoning: 0,
        costUsd: null,
      },
      {
        agent: "claude",
        endpointId: CLAUDE_CLI_SIGN_IN_ENDPOINT,
        modelId: "claude-haiku-5-5",
        at: 1_700_000_000_000,
        session: "proc-1",
        input: 20,
        cacheRead: 100,
        cacheWrite: 40,
        output: 5,
        reasoning: 0,
        costUsd: null,
      },
    ]);
  });

  it("falls back to update.usage with fallbackModel when _meta.quota.model_usage is absent, and ignores non-idle/zero turns", () => {
    const fallbackNotification = {
      sessionId: "s-1",
      update: {
        sessionUpdate: "state_update",
        state: "idle",
        stopReason: "end_turn",
        usage: { inputTokens: 50, outputTokens: 25, cachedReadTokens: 10, cachedWriteTokens: 5, totalTokens: 90 },
      },
    } as unknown as EffectAcpSchema.SessionNotification;

    expect(
      extractClaudeAcpNotificationUsage(fallbackNotification, {
        session: "proc-2",
        fallbackModel: "claude-sonnet-5-5",
        now: 1_700_000_000_000,
      }),
    ).toEqual([
      {
        agent: "claude",
        endpointId: CLAUDE_CLI_SIGN_IN_ENDPOINT,
        modelId: "claude-sonnet-5-5",
        at: 1_700_000_000_000,
        session: "proc-2",
        input: 50,
        cacheRead: 10,
        cacheWrite: 5,
        output: 25,
        reasoning: 0,
        costUsd: null,
      },
    ]);

    const runningNotification = {
      sessionId: "s-1",
      update: { sessionUpdate: "state_update", state: "running" },
    } as unknown as EffectAcpSchema.SessionNotification;
    expect(
      extractClaudeAcpNotificationUsage(runningNotification, {
        session: "proc-2",
        fallbackModel: "claude-sonnet-5-5",
        now: 1_700_000_000_000,
      }),
    ).toEqual([]);

    const promptResponse = {
      stopReason: "end_turn",
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    } as unknown as EffectAcpSchema.PromptResponse;
    expect(
      extractClaudePromptResponseUsage(promptResponse, {
        session: "proc-2",
        fallbackModel: "claude-sonnet-5-5",
        now: 1_700_000_000_000,
      }),
    ).toEqual([]);
  });
});

describe("guardedRuntime direct vs relayed usage recording", () => {
  const makeStubRuntime = (
    onPromptUpdate: () => EffectAcpSchema.SessionNotification | undefined,
    promptResult: EffectAcpSchema.PromptResponse,
  ) => {
    let updateHandler: ((n: EffectAcpSchema.SessionNotification) => Effect.Effect<void>) | undefined;
    return {
      runtime: {
        getModeState: Effect.undefined,
        getConfigOptions: Effect.succeed([]),
        setMode: () => Effect.void,
        prompt: Effect.fn("prompt")(function* () {
          const notification = onPromptUpdate();
          if (updateHandler !== undefined && notification !== undefined) {
            yield* updateHandler(notification);
          }
          return promptResult;
        }),
        handleSessionUpdate: (handler: (n: EffectAcpSchema.SessionNotification) => Effect.Effect<void>) =>
          Effect.sync(() => {
            updateHandler = handler;
          }),
        handleRequestPermission: () => Effect.void,
      } as never,
      dispatchUpdate: (n: EffectAcpSchema.SessionNotification) => updateHandler?.(n) ?? Effect.void,
    };
  };

  it("records direct CLI sign-in turns into t3flare_usage once (no v2+v1 double-count) and skips relayed turns completely", async () => {
    resetUsageStoreForTests();
    const store = usageStore(fakeSql());
    const now = 1_700_000_000_000;
    const idleNotification = {
      sessionId: "s-1",
      update: {
        sessionUpdate: "state_update",
        state: "idle",
        stopReason: "end_turn",
        _meta: {
          quota: {
            model_usage: [
              {
                model: "claude-opus-5-5",
                token_count: {
                  totalTokens: 300,
                  inputTokens: 200,
                  cachedInputTokens: 50,
                  cachedWriteTokens: 0,
                  outputTokens: 50,
                  reasoningOutputTokens: 0,
                },
              },
            ],
          },
        },
      },
    } as unknown as EffectAcpSchema.SessionNotification;
    const promptResult = {
      stopReason: "end_turn",
      usage: { inputTokens: 200, outputTokens: 50, cachedReadTokens: 50, totalTokens: 300 },
    } as unknown as EffectAcpSchema.PromptResponse;

    let directActive = true;
    const recordedBatches: Array<ReadonlyArray<UsageEntry>> = [];
    const stub = makeStubRuntime(() => idleNotification, promptResult);
    const wrapped = guardedRuntime("claude", stub.runtime, {
      directUsage: {
        active: () => directActive,
        sessionId: () => "proc-direct-1",
        fallbackModel: () => "claude-opus-5-5",
        now: () => now,
        record: (entries) => {
          recordedBatches.push(entries);
          store.record(entries, EMPTY_ENDPOINTS, now);
        },
      },
    });

    await Effect.runPromise(wrapped.handleSessionUpdate(() => Effect.void));

    // Direct turn: state_update emitted during prompt() records once; prompt() sees turnUsageRecorded=true and does not double-record.
    await Effect.runPromise(wrapped.prompt([] as never));
    expect(recordedBatches).toHaveLength(1);

    // Relayed turn (`active() === false`): neither state_update nor prompt() records anything (relayUsage owns it).
    directActive = false;
    await Effect.runPromise(stub.dispatchUpdate(idleNotification));
    await Effect.runPromise(wrapped.prompt([] as never));
    expect(recordedBatches).toHaveLength(1);

    const rows = store.read(now - 60_000);
    expect(rows).toHaveLength(1);
    expect(usageRecordOfRow(rows[0]!)).toMatchObject({
      provider: "claude",
      model: `${CLAUDE_CLI_SIGN_IN_ENDPOINT}/claude-opus-5-5`,
      rateModel: "claude-opus-5-5",
      sessionId: "claude:proc-direct-1",
      totals: {
        uncachedInputTokens: 200,
        cachedInputTokens: 50,
        cacheCreationTokens: 0,
        outputTokens: 50,
        reasoningTokens: 0,
      },
      reportedCostUsd: null,
    });
  });
});
