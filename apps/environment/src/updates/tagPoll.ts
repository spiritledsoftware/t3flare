// @effect-diagnostics globalFetch:off
// Hourly t3code tag poller (ADR-0037 §8, #388): replaces GitHub Actions' hourly `bump.yml` cron with a Worker Cron
// Trigger that speaks Git Protocol v2 `ls-refs` directly to `pingdotgg/t3code.git` (~119 KB vs 3.85 MB for `/info/refs`,
// zero GitHub API rate limit). When the running build is already at or above the newest tag on its track, the Worker
// short-circuits with zero EnvironmentDO wakeups; only when a newer tag exists does it wake the DO to dedup by
// `(tag, buildCommit)` and dispatch `bump.yml` with `poll: "true"`.
import { isTimeout, OUTSIDE_REQUEST_MS, outsideRequestTimedOut } from "@t3flare/harness-registry";

import type { ActionsClient } from "./actions.ts";
import { updateRepoOf } from "./actions.ts";
import { COMMIT, compareVersions, newestOnTrack, T3_TAG, T3_VERSION, t3TrackOf } from "./pins.ts";
import type { UpdateStore } from "./records.ts";

/** Upstream t3code Git smart-HTTP upload-pack endpoint (Git Protocol v2 `ls-refs`). */
export const T3CODE_UPLOAD_PACK_URL = "https://github.com/pingdotgg/t3code.git/git-upload-pack";

/** DO KV key storing the last poll dispatch's `(tag, buildCommit)` attempt count. */
export const POLL_BUMP_KEY = "t3flare:poll-bump";

/**
 * Maximum poll dispatches for the same `(tag, buildCommit)` before waiting for a newer tag or a new deploy.
 * Matches `DETERMINISTIC_FAILURES_TO_STOP` in `apps/environment/scripts/lib/land.ts`.
 */
export const POLL_BUMP_MAX_ATTEMPTS = 2;

const POLL_BUMP_WORKFLOW = "bump.yml";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8");

/** Encodes one Git pkt-line (4-hex-digit byte length including the 4 length bytes). */
export const pktLine = (payload: string): string => {
  const bytes = encoder.encode(payload);
  const length = bytes.byteLength + 4;
  if (length > 0xffff) throw new Error(`pkt-line payload too large: ${bytes.byteLength} bytes`);
  return `${length.toString(16).padStart(4, "0")}${payload}`;
};

/** Git Protocol v2 `ls-refs` request body for peeled `refs/tags/v*` refs. */
export const LS_REFS_REQUEST_BODY = `${pktLine("command=ls-refs\n")}0001${pktLine("peel\n")}${pktLine("ref-prefix refs/tags/v\n")}0000`;

const HEX4 = /^[0-9a-f]{4}$/i;

/**
 * Parses a Git Protocol v2 `ls-refs` pkt-line response into a map of t3 release tags (`T3_TAG`) to their commit SHA
 * (peeled when annotated). Throws on malformed or truncated pkt-line framing or a server `ERR` packet.
 */
export const parseLsRefsTags = (bytes: Uint8Array): Map<string, string> => {
  const tags = new Map<string, string>();
  let offset = 0;
  let terminated = false;

  while (offset < bytes.byteLength) {
    if (offset + 4 > bytes.byteLength) throw new Error("truncated pkt-line header");
    const header = String.fromCharCode(bytes[offset]!, bytes[offset + 1]!, bytes[offset + 2]!, bytes[offset + 3]!);
    if (!HEX4.test(header)) throw new Error(`invalid pkt-line length: ${JSON.stringify(header)}`);
    const length = Number.parseInt(header, 16);
    if (length === 0 || length === 2) {
      offset += 4;
      terminated = true;
      break;
    }
    if (length === 1) {
      offset += 4;
      continue;
    }
    if (length < 4) throw new Error(`invalid pkt-line length: ${header}`);
    if (offset + length > bytes.byteLength) throw new Error("truncated pkt-line payload");

    let line = decoder.decode(bytes.subarray(offset + 4, offset + length));
    offset += length;
    if (line.endsWith("\n")) line = line.slice(0, -1);
    if (line.startsWith("ERR ")) throw new Error(`git ls-refs server error: ${line.slice(4)}`);

    const parts = line.split(" ");
    const oid = parts[0];
    const ref = parts[1];
    if (oid === undefined || ref === undefined || !COMMIT.test(oid)) continue;

    if (!ref.startsWith("refs/tags/")) continue;
    const tag = ref.slice("refs/tags/".length);
    if (!T3_TAG.test(tag)) continue;

    let commit = oid;
    for (let i = 2; i < parts.length; i++) {
      const attr = parts[i]!;
      if (attr.startsWith("peeled:")) {
        const peeledOid = attr.slice("peeled:".length);
        if (COMMIT.test(peeledOid)) commit = peeledOid;
      }
    }
    tags.set(tag, commit);
  }

  if (!terminated) throw new Error("unterminated pkt-line stream (missing flush-pkt)");
  return tags;
};

/** Fetches t3code release tags (`refs/tags/v*`) using Git Protocol v2 `ls-refs`. */
export const fetchT3Tags = async (
  options: {
    readonly fetch?: (input: string, init: RequestInit) => Promise<Response>;
    readonly timeoutMs?: number;
  } = {},
): Promise<Map<string, string>> => {
  const fetcher = options.fetch ?? ((input: string, init: RequestInit) => fetch(input, init));
  const limitMs = options.timeoutMs ?? OUTSIDE_REQUEST_MS;
  const response = await fetcher(T3CODE_UPLOAD_PACK_URL, {
    method: "POST",
    headers: {
      "content-type": "application/x-git-upload-pack-request",
      "git-protocol": "version=2",
      "user-agent": "git/2.45.0",
    },
    body: LS_REFS_REQUEST_BODY,
    signal: AbortSignal.timeout(limitMs),
  }).catch((error: unknown) => {
    if (isTimeout(error)) throw new Error(`git ls-refs ${outsideRequestTimedOut(limitMs)}`);
    throw error;
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`git ls-refs failed with HTTP ${response.status}`);
  }
  return parseLsRefsTags(new Uint8Array(await response.arrayBuffer()));
};

export interface PollBumpStore extends UpdateStore {
  delete(key: string): unknown;
}

export interface PollBumpRecord {
  readonly tag: string;
  readonly buildCommit: string;
  readonly attempts: number;
  readonly lastDispatchedAt: number;
}

export type PollBumpResult =
  | { readonly dispatched: true; readonly tag: string; readonly buildCommit: string; readonly attempts: number }
  | {
      readonly dispatched: false;
      readonly reason: "invalid-input" | "no-update-target" | "attempt-limit";
      readonly tag: string;
      readonly buildCommit: string;
      readonly attempts: number;
    };

/**
 * EnvironmentDO-side dedup and dispatch for a newly discovered t3 tag. Reserves the incremented `(tag, buildCommit)`
 * attempt record in DO KV before dispatching (rolling back on dispatch error) and stops after `POLL_BUMP_MAX_ATTEMPTS`
 * (2) so a permanently failing tag does not re-dispatch every hour.
 */
export const dispatchPollBump = async (input: {
  readonly tag: string;
  readonly buildCommit: string;
  readonly store: PollBumpStore;
  readonly actions: ActionsClient | undefined;
  readonly now: () => number;
}): Promise<PollBumpResult> => {
  const { tag, buildCommit, store, actions, now } = input;
  if (!T3_TAG.test(tag) || buildCommit === "") {
    return { dispatched: false, reason: "invalid-input", tag, buildCommit, attempts: 0 };
  }
  const previous = store.get(POLL_BUMP_KEY) as PollBumpRecord | undefined;
  const attempts =
    previous !== undefined && previous.tag === tag && previous.buildCommit === buildCommit ? previous.attempts : 0;
  if (attempts >= POLL_BUMP_MAX_ATTEMPTS) {
    return { dispatched: false, reason: "attempt-limit", tag, buildCommit, attempts };
  }
  if (actions === undefined) {
    return { dispatched: false, reason: "no-update-target", tag, buildCommit, attempts };
  }
  const nextAttempts = attempts + 1;
  store.put(POLL_BUMP_KEY, {
    tag,
    buildCommit,
    attempts: nextAttempts,
    lastDispatchedAt: now(),
  } satisfies PollBumpRecord);
  try {
    await actions.dispatch(POLL_BUMP_WORKFLOW, { poll: "true", land: "false", gate: "full" });
  } catch (error) {
    if (previous === undefined) store.delete(POLL_BUMP_KEY);
    else store.put(POLL_BUMP_KEY, previous);
    throw error;
  }
  return { dispatched: true, tag, buildCommit, attempts: nextAttempts };
};

/** Serializes `dispatchPollBump` calls so concurrent DO invocations cannot interleave across `await`. */
export const pollBumpDispatcher = (deps: {
  readonly store: PollBumpStore;
  readonly actions: () => ActionsClient | undefined;
  readonly now: () => number;
}): ((tag: string, buildCommit: string) => Promise<PollBumpResult>) => {
  let queue: Promise<unknown> = Promise.resolve();
  return (tag, buildCommit) => {
    const run = queue.then(() =>
      dispatchPollBump({
        tag,
        buildCommit,
        store: deps.store,
        actions: deps.actions(),
        now: deps.now,
      }),
    );
    queue = run.catch(() => undefined);
    return run;
  };
};

export interface BuildIdentityForPoll {
  readonly serverVersion?: string | undefined;
  readonly t3Track?: string | undefined;
  readonly commit?: string | undefined;
}

export type ScheduledTagPollResult =
  | {
      readonly outcome: "skipped";
      readonly reason: "no-update-target" | "missing-build-info" | "no-track-tag" | "up-to-date";
      readonly newest?: string;
    }
  | { readonly outcome: "do-invoked"; readonly result: PollBumpResult };

/**
 * Worker `scheduled()` entry logic: checks `T3FLARE_UPDATE_REPO`, reads stamped build metadata, fetches upstream tags
 * via Git Protocol v2 `ls-refs`, and wakes `EnvironmentDO` ONLY when `newestOnTrack > serverVersion`.
 */
export const runScheduledTagPoll = async (
  env: {
    readonly T3FLARE_UPDATE_REPO?: string | undefined;
    readonly ENVIRONMENT: {
      getByName(name: string): {
        pollBump(tag: string, buildCommit: string): Promise<PollBumpResult>;
      };
    };
  },
  options: {
    readonly build: BuildIdentityForPoll | undefined;
    readonly environmentName?: string;
    readonly fetch?: (input: string, init: RequestInit) => Promise<Response>;
    readonly timeoutMs?: number;
  },
): Promise<ScheduledTagPollResult> => {
  if (updateRepoOf(env.T3FLARE_UPDATE_REPO) === undefined) {
    return { outcome: "skipped", reason: "no-update-target" };
  }
  const track = t3TrackOf(options.build?.t3Track);
  const serverVersion = options.build?.serverVersion;
  const commit = options.build?.commit;
  if (track === undefined || serverVersion === undefined || !T3_VERSION.test(serverVersion) || !commit) {
    return { outcome: "skipped", reason: "missing-build-info" };
  }
  const tags = await fetchT3Tags({
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
  const newest = newestOnTrack([...tags.keys()], track);
  if (newest === undefined) {
    return { outcome: "skipped", reason: "no-track-tag" };
  }
  if (compareVersions(newest.slice(1), serverVersion) <= 0) {
    return { outcome: "skipped", reason: "up-to-date", newest };
  }
  const result = await env.ENVIRONMENT.getByName(options.environmentName ?? "environment").pollBump(newest, commit);
  return { outcome: "do-invoked", result };
};
