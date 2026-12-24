// Git Protocol v2 `ls-refs` tag poller, Worker `scheduled()` zero-DO-wakeup boundary, and EnvironmentDO `(tag, buildCommit)`
// dedup + serialized `bump.yml` `poll: "true"` dispatch (ADR-0037 §8, #388).
import { describe, expect, it, vi } from "vitest";

import type { ActionsClient } from "../src/updates/actions.ts";
import { newestOnTrack } from "../src/updates/pins.ts";
import {
  dispatchPollBump,
  fetchT3Tags,
  LS_REFS_REQUEST_BODY,
  parseLsRefsTags,
  pktLine,
  POLL_BUMP_KEY,
  pollBumpDispatcher,
  type PollBumpStore,
  runScheduledTagPoll,
  T3CODE_UPLOAD_PACK_URL,
} from "../src/updates/tagPoll.ts";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);
const SHA_D = "d".repeat(40);
const SHA_TAG_OBJ = "1".repeat(40);

const encode = (text: string) => new TextEncoder().encode(text);
const lsRefsResponse = (lines: ReadonlyArray<string>) =>
  encode(`${lines.map((line) => pktLine(`${line}\n`)).join("")}0000`);

const memoryStore = (): PollBumpStore => {
  const map = new Map<string, unknown>();
  return {
    get: (key) => map.get(key),
    put: (key, value) => {
      map.set(key, value);
    },
    delete: (key) => map.delete(key),
  };
};

describe("Git Protocol v2 ls-refs tag parser and client", () => {
  it("parses lightweight and peeled annotated tags for both tracks, ignores non-t3 refs, and rejects framing/server errors", () => {
    const bytes = lsRefsResponse([
      `${SHA_A} refs/tags/v0.1.14`,
      `${SHA_TAG_OBJ} refs/tags/v0.1.15 peeled:${SHA_B}`,
      `${SHA_C} refs/tags/v0.1.16-nightly.20261224.100`,
      `${SHA_TAG_OBJ} refs/tags/v0.1.16-nightly.20261224.101 peeled:${SHA_D}`,
      `${SHA_A} refs/tags/v0.1.16-preview.1`,
      `${SHA_A} refs/tags/v1-not-semver`,
      // Multi-byte UTF-8 ref name verifies byte-length (not UTF-16 code unit) pkt-line framing.
      `${SHA_A} refs/tags/v0.1.0-café`,
    ]);

    const tags = parseLsRefsTags(bytes);
    expect(tags.get("v0.1.14")).toBe(SHA_A);
    expect(tags.get("v0.1.15")).toBe(SHA_B);
    expect(tags.get("v0.1.16-nightly.20261224.100")).toBe(SHA_C);
    expect(tags.get("v0.1.16-nightly.20261224.101")).toBe(SHA_D);
    expect(tags.size).toBe(4);
    expect(newestOnTrack([...tags.keys()], "stable")).toBe("v0.1.15");
    expect(newestOnTrack([...tags.keys()], "nightly")).toBe("v0.1.16-nightly.20261224.101");

    expect(() => parseLsRefsTags(encode(`${pktLine("ERR repository not found\n")}0000`))).toThrow(
      /repository not found/,
    );
    expect(() => parseLsRefsTags(encode("001"))).toThrow(/truncated pkt-line header/);
    expect(() => parseLsRefsTags(encode("zzzz"))).toThrow(/invalid pkt-line length/);
    expect(() => parseLsRefsTags(encode("0003"))).toThrow(/invalid pkt-line length/);
    expect(() => parseLsRefsTags(encode("0020short"))).toThrow(/truncated pkt-line payload/);
    expect(() => parseLsRefsTags(encode(pktLine(`${SHA_A} refs/tags/v0.1.15\n`)))).toThrow(/unterminated pkt-line/);
  });

  it("sends Git Protocol v2 ls-refs request, surfaces HTTP errors, and names Outside request time limit on timeout", async () => {
    let seenUrl: string | undefined;
    let seenInit: RequestInit | undefined;
    const tags = await fetchT3Tags({
      fetch: async (url, init) => {
        seenUrl = url;
        seenInit = init;
        return new Response(lsRefsResponse([`${SHA_TAG_OBJ} refs/tags/v0.1.16 peeled:${SHA_B}`]), { status: 200 });
      },
    });

    expect(seenUrl).toBe(T3CODE_UPLOAD_PACK_URL);
    expect(seenInit?.method).toBe("POST");
    expect(seenInit?.body).toBe(LS_REFS_REQUEST_BODY);
    expect(tags.get("v0.1.16")).toBe(SHA_B);

    await expect(
      fetchT3Tags({
        fetch: async () => new Response("upstream error", { status: 503 }),
      }),
    ).rejects.toThrow(/HTTP 503/);

    await expect(
      fetchT3Tags({
        fetch: async () => {
          throw new DOMException("The operation timed out.", "TimeoutError");
        },
      }),
    ).rejects.toThrow(/30 s.*outside request time limit/i);
  });
});

describe("Worker scheduled() zero-DO-wakeup short-circuit", () => {
  const makeEnv = (updateTarget?: string) => {
    const pollBump = vi.fn(async (tag: string, buildCommit: string) => ({
      dispatched: true as const,
      tag,
      buildCommit,
      attempts: 1,
    }));
    const getByName = vi.fn(() => ({ pollBump }));
    return {
      env: { T3FLARE_UPDATE_REPO: updateTarget, ENVIRONMENT: { getByName } },
      getByName,
      pollBump,
    };
  };

  it("never wakes EnvironmentDO when update target is unset, build info is missing, no tag matches, or running build is current", async () => {
    const fetcher = vi.fn(
      async () =>
        new Response(
          lsRefsResponse([`${SHA_A} refs/tags/v0.1.15`, `${SHA_B} refs/tags/v0.1.15-nightly.20261224.100`]),
          {
            status: 200,
          },
        ),
    );

    // 1. T3FLARE_UPDATE_REPO unset -> zero fetch, zero DO wakeups.
    const noTarget = makeEnv(undefined);
    expect(
      await runScheduledTagPoll(noTarget.env, {
        build: { serverVersion: "0.1.14", t3Track: "stable", commit: "abc123def456" },
        fetch: fetcher,
      }),
    ).toEqual({ outcome: "skipped", reason: "no-update-target" });
    expect(fetcher).not.toHaveBeenCalled();
    expect(noTarget.getByName).not.toHaveBeenCalled();

    // 2. Missing build info -> zero fetch, zero DO wakeups.
    const noBuild = makeEnv("owner/repo");
    expect(await runScheduledTagPoll(noBuild.env, { build: undefined, fetch: fetcher })).toEqual({
      outcome: "skipped",
      reason: "missing-build-info",
    });
    expect(fetcher).not.toHaveBeenCalled();
    expect(noBuild.getByName).not.toHaveBeenCalled();

    // 3. Already at newest tag -> fetches tags, zero DO wakeups.
    const current = makeEnv("owner/repo");
    expect(
      await runScheduledTagPoll(current.env, {
        build: { serverVersion: "0.1.15", t3Track: "stable", commit: "abc123def456" },
        fetch: fetcher,
      }),
    ).toEqual({ outcome: "skipped", reason: "up-to-date", newest: "v0.1.15" });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(current.getByName).not.toHaveBeenCalled();

    // 4. Running build ahead of newest tag on track (e.g. switched to stable from newer nightly) -> zero DO wakeups.
    const ahead = makeEnv("owner/repo");
    expect(
      await runScheduledTagPoll(ahead.env, {
        build: { serverVersion: "0.1.16-nightly.20261225.1", t3Track: "stable", commit: "abc123def456" },
        fetch: fetcher,
      }),
    ).toEqual({ outcome: "skipped", reason: "up-to-date", newest: "v0.1.15" });
    expect(ahead.getByName).not.toHaveBeenCalled();

    // 5. No matching tag on track -> zero DO wakeups.
    const emptyFetcher = vi.fn(async () => new Response(lsRefsResponse([]), { status: 200 }));
    const noTag = makeEnv("owner/repo");
    expect(
      await runScheduledTagPoll(noTag.env, {
        build: { serverVersion: "0.1.15", t3Track: "nightly", commit: "abc123def456" },
        fetch: emptyFetcher,
      }),
    ).toEqual({ outcome: "skipped", reason: "no-track-tag" });
    expect(noTag.getByName).not.toHaveBeenCalled();
  });

  it("wakes EnvironmentDO once with newest tag and build commit when newestOnTrack > serverVersion", async () => {
    const fetcher = vi.fn(
      async () =>
        new Response(
          lsRefsResponse([`${SHA_A} refs/tags/v0.1.15`, `${SHA_B} refs/tags/v0.1.16-nightly.20261224.200`]),
          {
            status: 200,
          },
        ),
    );
    const { env, getByName, pollBump } = makeEnv("owner/repo");

    const result = await runScheduledTagPoll(env, {
      build: { serverVersion: "0.1.16-nightly.20261224.100", t3Track: "nightly", commit: "deadbeef1234" },
      fetch: fetcher,
    });

    expect(getByName).toHaveBeenCalledTimes(1);
    expect(getByName).toHaveBeenCalledWith("environment");
    expect(pollBump).toHaveBeenCalledWith("v0.1.16-nightly.20261224.200", "deadbeef1234");
    expect(result).toEqual({
      outcome: "do-invoked",
      result: { dispatched: true, tag: "v0.1.16-nightly.20261224.200", buildCommit: "deadbeef1234", attempts: 1 },
    });
  });
});

describe("EnvironmentDO pollBump (tag, buildCommit) dedup, rollback, and serialization", () => {
  it("reserves KV before dispatch, rolls back on error, caps at 2 attempts, and resets on new tag or commit", async () => {
    const store = memoryStore();
    const dispatches: Array<{ workflow: string; inputs: Readonly<Record<string, string>>; kvDuringDispatch: unknown }> =
      [];
    let shouldFail = false;
    const actions: ActionsClient = {
      dispatch: async (workflow, inputs) => {
        if (shouldFail) throw new Error("GitHub 502");
        dispatches.push({ workflow, inputs, kvDuringDispatch: store.get(POLL_BUMP_KEY) });
      },
      findRun: async () => undefined,
      getRun: async () => {
        throw new Error("unused");
      },
      failedStep: async () => undefined,
    };

    // Failure on attempt 1 rolls back to undefined (no stale KV record).
    shouldFail = true;
    await expect(
      dispatchPollBump({ tag: "v0.1.16", buildCommit: "commit1", store, actions, now: () => 500 }),
    ).rejects.toThrow(/GitHub 502/);
    expect(store.get(POLL_BUMP_KEY)).toBeUndefined();
    shouldFail = false;

    // Attempt 1 persists KV before dispatch resolves.
    expect(await dispatchPollBump({ tag: "v0.1.16", buildCommit: "commit1", store, actions, now: () => 1000 })).toEqual(
      { dispatched: true, tag: "v0.1.16", buildCommit: "commit1", attempts: 1 },
    );
    expect(dispatches[0]).toEqual({
      workflow: "bump.yml",
      inputs: { poll: "true", land: "false", gate: "full" },
      kvDuringDispatch: { tag: "v0.1.16", buildCommit: "commit1", attempts: 1, lastDispatchedAt: 1000 },
    });

    // Transient dispatch failure on attempt 2 restores attempt 1 record.
    shouldFail = true;
    await expect(
      dispatchPollBump({ tag: "v0.1.16", buildCommit: "commit1", store, actions, now: () => 2000 }),
    ).rejects.toThrow(/GitHub 502/);
    expect(store.get(POLL_BUMP_KEY)).toEqual({
      tag: "v0.1.16",
      buildCommit: "commit1",
      attempts: 1,
      lastDispatchedAt: 1000,
    });
    shouldFail = false;

    // Attempt 2 succeeds; attempt 3 is suppressed.
    expect(await dispatchPollBump({ tag: "v0.1.16", buildCommit: "commit1", store, actions, now: () => 3000 })).toEqual(
      { dispatched: true, tag: "v0.1.16", buildCommit: "commit1", attempts: 2 },
    );
    expect(await dispatchPollBump({ tag: "v0.1.16", buildCommit: "commit1", store, actions, now: () => 4000 })).toEqual(
      { dispatched: false, reason: "attempt-limit", tag: "v0.1.16", buildCommit: "commit1", attempts: 2 },
    );
    expect(dispatches).toHaveLength(2);

    // New buildCommit or newer tag resets attempts.
    expect(await dispatchPollBump({ tag: "v0.1.16", buildCommit: "commit2", store, actions, now: () => 5000 })).toEqual(
      { dispatched: true, tag: "v0.1.16", buildCommit: "commit2", attempts: 1 },
    );
    expect(await dispatchPollBump({ tag: "v0.1.17", buildCommit: "commit2", store, actions, now: () => 6000 })).toEqual(
      { dispatched: true, tag: "v0.1.17", buildCommit: "commit2", attempts: 1 },
    );
    expect(dispatches).toHaveLength(4);
  });

  it("serializes concurrent pollBump invocations so they never exceed POLL_BUMP_MAX_ATTEMPTS", async () => {
    const store = memoryStore();
    let inFlight = 0;
    let maxInFlight = 0;
    let dispatchCount = 0;
    const actions: ActionsClient = {
      dispatch: async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        dispatchCount++;
        await new Promise((resolve) => setTimeout(resolve, 10));
        inFlight--;
      },
      findRun: async () => undefined,
      getRun: async () => {
        throw new Error("unused");
      },
      failedStep: async () => undefined,
    };

    const pollBump = pollBumpDispatcher({ store, actions: () => actions, now: () => 1000 });
    const results = await Promise.all([
      pollBump("v0.1.16", "commit1"),
      pollBump("v0.1.16", "commit1"),
      pollBump("v0.1.16", "commit1"),
    ]);

    expect(maxInFlight).toBe(1);
    expect(dispatchCount).toBe(2);
    expect(results).toEqual([
      { dispatched: true, tag: "v0.1.16", buildCommit: "commit1", attempts: 1 },
      { dispatched: true, tag: "v0.1.16", buildCommit: "commit1", attempts: 2 },
      { dispatched: false, reason: "attempt-limit", tag: "v0.1.16", buildCommit: "commit1", attempts: 2 },
    ]);
  });
});
