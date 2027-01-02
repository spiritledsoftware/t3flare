// Concurrency invariant for `AdvisorObserver.answered`: a timed-out in-flight Review is cancelled and paused rather
// than overlapped by a concurrent `"final"` Review.
// @effect-diagnostics globalTimers:off
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation, ConversationId, EntryId, Harness, HookApi } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";

import { AdvisorObserver, type AdvisorSettings, reviewTimeoutText } from "../src/extensions/advisor.ts";
import { memoryKv } from "./harness.fixture.ts";

const baseSettings: AdvisorSettings = {
  model: "inherit",
  reviewEvery: "turn",
  thinkingLevel: "off",
  correctiveTurns: 1,
  reviewTimeoutMs: 120,
  maxToolRounds: 0,
  maxFindings: 4,
  maxNits: 3,
  concernCooldownTurns: 3,
  catchUpBacklog: 3,
  catchUpWaitMs: 0,
};

describe("AdvisorObserver.answered timeout serialization", () => {
  it("aborts a stalled in-flight Review on timeout and never starts a concurrent final Review", async () => {
    let activeReviews = 0;
    let maxConcurrent = 0;
    let totalSubmits = 0;
    let abortCalls = 0;
    let releaseWait: (() => void) | undefined;
    let resolveEntriesEntered!: () => void;
    const entriesEntered = new Promise<void>((resolve) => {
      resolveEntriesEntered = resolve;
    });
    let releaseEntries!: () => void;
    const entriesGate = new Promise<void>((resolve) => {
      releaseEntries = resolve;
    });
    let resolveSubmissionStarted!: () => void;
    const submissionStarted = new Promise<void>((resolve) => {
      resolveSubmissionStarted = resolve;
    });

    const advisorConversation = {
      id: 2 as unknown as ConversationId,
      submit: async () => {
        totalSubmits++;
        activeReviews++;
        maxConcurrent = Math.max(maxConcurrent, activeReviews);
        resolveSubmissionStarted();
        return {
          wait: () =>
            new Promise<{ readonly status: "done" }>((resolve) => {
              releaseWait = () => {
                activeReviews--;
                resolve({ status: "done" });
              };
            }),
        };
      },
      abort: async () => {
        abortCalls++;
      },
      entries: async () => ({
        items: [{ id: 10, model: [{ role: "assistant", content: [{ type: "text", text: '{"findings":[]}' }] }] }],
        next: undefined,
      }),
    } as unknown as Conversation;

    const observedConversation = {
      id: 1 as unknown as ConversationId,
      agent: async () => ({
        model: { provider: "faux", modelId: "faux-1" },
        extensions: [],
        callable: [],
        cwd: "/workspace/repo",
      }),
      entries: async () => {
        // Gate `entries()` deterministically so `answered()` starts its timeout before `submission.wait()` begins.
        resolveEntriesEntered();
        await entriesGate;
        return {
          items: [
            {
              id: 1,
              model: [{ role: "user", content: "do work" }],
            },
          ],
          next: undefined,
        };
      },
      submit: async () => ({ wait: async () => ({ status: "done" }) }),
    } as unknown as Conversation;

    const harness = {
      conversation: async (id: ConversationId) => (Number(id) === 1 ? observedConversation : advisorConversation),
      createConversation: async () => advisorConversation,
    } as unknown as Harness;

    const observer = new AdvisorObserver(async () => harness, memoryKv(), baseSettings);
    const api = {
      conversationId: 1 as unknown as ConversationId,
      entry: async () => ({ model: [{ toolName: "bash", isError: false }] }),
    } as unknown as HookApi;

    // Turn 1 starts an in-flight Review (`mode: "running"`); wait until it enters `entries()` before calling `answered()`.
    await observer.turnDone([1 as unknown as EntryId], api, BACKGROUND_CONTEXT);
    await entriesEntered;
    const answeredPromise = observer.answered(1 as unknown as ConversationId);
    // Deterministically advance Review #1 into `submission.wait()` while `answered()` is already awaiting it.
    releaseEntries();
    await submissionStarted;
    const continuation = await answeredPromise;

    expect(continuation).toBeUndefined();
    expect(observer.paused).toBe(reviewTimeoutText(baseSettings.reviewTimeoutMs));
    expect(abortCalls).toBeGreaterThanOrEqual(1);
    expect(totalSubmits).toBe(1);
    expect(maxConcurrent).toBe(1);

    // Even after the underlying provider wait eventually settles, no second Review is launched.
    releaseWait?.();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(totalSubmits).toBe(1);
    expect(maxConcurrent).toBe(1);
  });
});
