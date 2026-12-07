// Core Session-state -> t3 OrchestrationV2 event differ invariants: idempotency, restart ID determinism,
// >100-item ordinal monotonicity, secret-safe failure classification, and upstream `makeProviderFailureTurnItem` parity.
import type { SessionState, TurnState } from "@t3flare/session-protocol";
import { makeProviderFailureTurnItem } from "@t3tools/provider-core/server/failure";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vitest";

import { diff, failureOf, makeDifferState, type DifferState, type TurnContext } from "../src/provider/differ.ts";
import recorded from "./fixtures/session-chat.json" with { type: "json" };

const state = recorded as unknown as SessionState;
const now = DateTime.makeUnsafe("2026-11-10T21:20:00.000Z");

const withTurns = (): DifferState => {
  const differ = makeDifferState("thread:test");
  Object.entries(state.turns).forEach(([providerTurnId, turn], index) => {
    differ.turns.set(providerTurnId, {
      providerTurnId,
      threadId: "thread-1",
      runId: turn.runId,
      rootNodeId: `node:${index}`,
      providerThreadId: "provider-thread-1",
      runOrdinal: index + 1,
      providerTurnOrdinal: index + 1,
      startedAt: now,
      providerTurn: {
        id: providerTurnId,
        providerThreadId: "provider-thread-1",
        nodeId: `node:${index}`,
        runAttemptId: turn.attemptId,
        nativeTurnRef: null,
        ordinal: index + 1,
        status: "running",
        startedAt: now,
        completedAt: null,
      },
      contextWindow: 400_000,
      providerSessionId: "provider-session-1",
    } as unknown as TurnContext);
  });
  return differ;
};

describe("differ core state machine", () => {
  it("projects a recorded Session into one terminal per turn, is idempotent, and derives deterministic IDs across restarts", () => {
    const differ = withTurns();
    const events = diff(differ, state, now);
    const terminals = events.filter((event) => event.type === "turn.terminal");
    expect(terminals.map((event) => (event as { status: string }).status)).toEqual([
      "completed",
      "cancelled",
      "completed",
    ]);
    expect(diff(differ, state, now)).toEqual([]);

    const ids = (ev: ReturnType<typeof diff>) =>
      ev.flatMap((event) => (event.type === "turn_item.updated" ? [event.turnItem.id] : [])).sort();
    expect(ids(events)).toEqual(ids(diff(withTurns(), state, now)));
    expect(diff(makeDifferState("thread:test"), state, now)).toEqual([]);
  });

  it("keeps >100 items in a turn strictly ordered below the next turn's ordinals without collisions", () => {
    const [first] = Object.keys(state.turns);
    const answer = state.entries.find((entry) => entry.turn === first && entry.role === "assistant")!;
    const others = state.entries.filter((entry) => entry.turn !== first);
    const many = Array.from({ length: 250 }, (_, index) => ({
      ...answer,
      id: `long-${index}`,
      byTaskId: `long-task-${index}`,
    }));
    const items = diff(withTurns(), { ...state, entries: [...many, ...others] }, now).flatMap((event) =>
      event.type === "turn_item.updated" ? [event.turnItem] : [],
    );
    const ordinalById = new Map(items.map((item) => [item.id, item.ordinal]));
    const ordinals = [...ordinalById.values()];
    expect(new Set(ordinals).size).toBe(ordinals.length);
    const firstOrdinals = items.filter((item) => item.providerTurnId === first).map((item) => item.ordinal);
    const laterOrdinals = items.filter((item) => item.providerTurnId !== first).map((item) => item.ordinal);
    expect(Math.max(...firstOrdinals)).toBeLessThan(Math.min(...laterOrdinals));
    const longIds = [...new Set(items.filter((item) => item.providerTurnId === first).map((item) => item.id))];
    const longOrdinals = longIds.map((id) => ordinalById.get(id)!);
    expect(longOrdinals).toEqual([...longOrdinals].sort((a, b) => a - b));
  });

  it("keeps raw error secrets out of failureOf, clamps resetAt >= 30s, and prioritizes credential > endpointFailure", () => {
    const nowMs = DateTime.toEpochMillis(now);
    const raw = failureOf(
      {
        submissionId: "1",
        runId: "r",
        attemptId: "a",
        status: "failed",
        reason: "model_error",
        detail: '429 {"error":"rate_limit_error","key":"sk-secret"}',
        startedAt: 0,
      },
      now,
    );
    expect(raw).toMatchObject({ class: "provider_error", code: "429" });
    expect(raw.message).not.toContain("sk-secret");

    const soon = failureOf(
      {
        submissionId: "1",
        runId: "r",
        attemptId: "a",
        status: "failed",
        reason: "model_error",
        detail: "rate limited",
        startedAt: 0,
        settledAt: nowMs,
        proxy: {
          requests: 1,
          endpointFailure: {
            endpointId: "e",
            class: "usage_limit",
            code: "rate_limited",
            message: "m",
            retryable: true,
            resetAt: nowMs + 1000,
            stop: true,
            at: nowMs,
          },
        },
      } as TurnState,
      now,
    );
    expect(soon.resetAt).toBe("2026-11-10T21:20:30.000Z");

    const credWins = failureOf(
      {
        submissionId: "1",
        runId: "r",
        attemptId: "a",
        status: "failed",
        reason: "model_error",
        detail: "429 sk-secret",
        startedAt: 0,
        settledAt: nowMs,
        proxy: {
          requests: 1,
          credential: { endpointId: "e", kind: "no_key", message: "no key", retryable: false },
          endpointFailure: {
            endpointId: "e",
            class: "usage_limit",
            code: "usage_limit",
            message: "m",
            retryable: true,
            stop: true,
            at: nowMs,
          },
        },
      } as TurnState,
      now,
    );
    expect(credWins.code).toBe("no_key");
    expect(credWins.message).not.toContain("sk-secret");
  });

  it("matches upstream makeProviderFailureTurnItem ID and ordinal so t3 never duplicates a failed turn's error item", () => {
    const turnId = Object.keys(state.turns)[0]!;
    const events = diff(
      withTurns(),
      {
        ...state,
        entries: [],
        turns: { [turnId]: { ...state.turns[turnId]!, status: "failed", reason: "model_error", detail: "429 limit" } },
      },
      now,
    );
    const errors = events.flatMap((event) =>
      event.type === "turn_item.updated" && event.turnItem.type === "error" ? [event.turnItem] : [],
    );
    const terminal = events.find((event) => event.type === "turn.terminal");
    if (terminal?.type !== "turn.terminal" || terminal.status !== "failed") throw new Error("no failed terminal");
    const ingested = makeProviderFailureTurnItem({
      driver: terminal.driver,
      threadId: errors[0]!.threadId,
      runId: errors[0]!.runId,
      nodeId: errors[0]!.nodeId,
      providerThreadId: terminal.providerThreadId,
      providerTurnId: terminal.providerTurnId,
      itemOrdinal: terminal.failureItemOrdinal,
      failure: terminal.failure,
      occurredAt: now,
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]!.id).toBe(ingested.id);
    expect(errors[0]!.ordinal).toBe(ingested.ordinal);
  });
});
