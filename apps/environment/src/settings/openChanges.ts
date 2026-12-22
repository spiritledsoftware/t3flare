// @effect-diagnostics globalDate:off globalTimers:off
// Open changes (ADR-0035, plan D8, D16), M4 (SPI-1199): an asked Settings change waiting for its answer, kept in the
// changes table (changes.ts). This file holds what every door shares, pure over its deps:
//
// - the caps (D16), counted from the table, checked before a change is opened;
// - one answer (D8): `answerOpenChange` moves `open` to `applying` in the same synchronous block that checks expiry,
//   the answerer and the revision, so a second answer finds it closed; then it applies through the deps' `apply` (the
//   Settings server's, over `ops.ts`) with the expected revision, and closes the record. A moved revision closes it as
//   `moved` and applies nothing;
// - closing without an answer (`closeOpenChange`: withdrawn, expired), or, when an answer is applying, waiting for its
//   outcome (`closeOrSettle`);
// - the in-memory waiters a held call waits on. With no waiter (after an Environment restart the call is gone), the
//   record still stands until it expires, and the Change page can still apply it.
import { changeThemUnder, limitHit, type SettingsServerLimits } from "@t3flare/harness-registry";

import {
  type AnsweredBy,
  APPLIED_WINDOW_MS,
  capKeyOf,
  type ChangeCaller,
  type ChangeRecord,
  type ChangeState,
  type ClosedBy,
  closedLine,
  durationText,
  isOpen,
  OPENED_WINDOW_MS,
  scrubUrls,
  type SettingsChanges,
  strikeWindowMs,
} from "./changes.ts";
import type { MovedKeyConflict, OutOfBandConflict } from "./scope.ts";
import { MAX_BLOB_READS } from "../skills/checks.ts";

/** A closed change's outcome, as a held call and an answerer read it. Never an authorization URL. */
export interface ChangeOutcome {
  readonly state: ChangeState;
  readonly revision?: number;
  readonly error?: string;
  readonly by?: ClosedBy;
  readonly rebased?: true;
  readonly rebasedFrom?: number;
  readonly appliedOver?: true;
}

/** A cap's refusal: why, in words for the agent, and the open change it names when one is open. */
export interface CapRefusal {
  readonly reason: "open-thread" | "open-owner" | "declined-repeat" | "strikes" | "applied-cap" | "opened-cap";
  readonly text: string;
  readonly changeId?: string;
}

/**
 * Why `caller` may not open an asked change of `hash` now (plan D16), or undefined. `openList` is the panel's Open
 * changes list, named by the per-hour cap's refusal. `limits` are the Settings server's (SPI-1322), as stored
 * now: the counts already recorded are judged by them. A limit that is off (0, SPI-1386) is never hit, and the table is
 * not read for it. `revisionOf` reads an entity's current revision: a decline only refuses the same change while the
 * settings it was asked against still stand, so once the entity's revision has moved the stale decline is ignored
 * (#364) — without it, or without the record's expected revision, the repeat holds (fails closed). The Workspaces' and
 * the Base snapshot's revision is a constant, so a declined Purge or Rebuild keeps its repeat.
 */
export const capRefusal = (
  changes: SettingsChanges,
  caller: ChangeCaller,
  hash: string,
  now: number,
  openList?: string,
  limits: SettingsServerLimits = changes.limits(),
  revisionOf?: (entity: ChangeRecord["entity"]) => number,
  excludingIds?: ReadonlySet<string>,
): CapRefusal | undefined => {
  const capKey = capKeyOf(caller.door, caller.key);
  const perCaller = caller.door === "own" ? limits.openPerThread : limits.openPerOwner;
  const mine =
    perCaller === 0
      ? []
      : changes.openBy(capKey).filter((record) => excludingIds === undefined || !excludingIds.has(record.id));
  if (perCaller !== 0 && mine.length >= perCaller) {
    const [first] = mine;
    return {
      reason: caller.door === "own" ? "open-thread" : "open-owner",
      text:
        caller.door === "own"
          ? `${limitHit(
              perCaller === 1
                ? `Not changed: this thread already has a change waiting for the owner (${first!.id}); ask for one at a time`
                : `Not changed: ${perCaller} changes of this thread already wait for the owner (${mine.map((record) => record.id).join(", ")}); ask for at most ${perCaller} at a time`,
              { settingsServer: "openPerThread" },
            )} Wait for an answer, or read get_status.`
          : `${limitHit(
              `Not changed: ${perCaller} changes of yours already wait for an answer (${mine.map((record) => record.id).join(", ")}), the most you may have at once`,
              { settingsServer: "openPerOwner" },
            )} Answer or cancel one first.`,
      changeId: first!.id,
    };
  }
  const opened = limits.askedPerHour;
  if (opened !== 0 && changes.openedSince(capKey, now - OPENED_WINDOW_MS) >= opened) {
    return {
      reason: "opened-cap",
      text:
        caller.door === "own"
          ? `${limitHit(`Not changed: this thread asked for ${opened} changes in the last hour, answered or not, its limit of ${opened} an hour`, { settingsServer: "askedPerHour" })} Ask the owner in the thread; he changes settings on the Settings page${openList === undefined ? "" : ` (${openList})`}.`
          : `${limitHit(`Not changed: you asked for ${opened} changes in the last hour, answered or not, your limit of ${opened} an hour`, { settingsServer: "askedPerHour" })} Make the change on the Settings page${openList === undefined ? "" : ` (${openList})`}, or try again later.`,
    };
  }
  const repeatMs = limits.declinedRepeatMinutes * 60_000;
  // The lock is off when either its strikes or its length is (SPI-1386): no run of strikes locks a caller out.
  const strikes = limits.strikes;
  const lockMs = strikes === 0 ? 0 : limits.strikeLockMinutes * 60_000;
  // Everything the table keeps: a run's window is known only once its changes are (SPI-1316), and the kept time covers
  // the declined repeat too (SPI-1322 review). Not read at all when the repeat and the lock are both off (SPI-1393).
  const recent = repeatMs === 0 && lockMs === 0 ? [] : changes.closedBy(capKey, now - changes.keptMs());
  if (
    recent.some(
      (record) =>
        record.hash === hash &&
        record.state === "declined" &&
        record.closed!.at > now - repeatMs &&
        // #364: the owner declined this change against the settings as they were; once they have moved, that refusal
        // is of a state that no longer exists, so a retry is allowed to ask again.
        (revisionOf === undefined ||
          record.expectedRevision === undefined ||
          revisionOf(record.entity) === record.expectedRevision),
    )
  ) {
    return {
      reason: "declined-repeat",
      text: `${limitHit(`Not changed: the owner declined this same change less than ${durationText(repeatMs)} ago, and the Declined repeat refuses it again for ${durationText(repeatMs)} after a decline`, { settingsServer: "declinedRepeatMinutes" })} Do not ask again; ask him in the thread what he wants instead.`,
    };
  }
  // A strike is a decline; for own agents an expiry too (unanswered), never for an Owner client (a dropped stream or an
  // expiry is not one). A withdrawn or moved change neither strikes nor breaks the run; an applied one breaks it.
  const strike = (record: ChangeRecord) =>
    record.state === "declined" || (caller.door === "own" && record.state === "expired");
  // The lock runs from the last strike of the run (plan D16: refused for an hour after the third).
  const run = recent.filter((record) => record.state === "applied" || strike(record)).slice(0, strikes);
  const last = run[0]?.closed?.at ?? 0;
  const first = run.at(-1)?.closed?.at ?? 0;
  // The Strike window, or a week when it is off (SPI-1389: no Answer wait stretches it).
  const window = strikeWindowMs(limits);
  if (lockMs !== 0 && run.length === strikes && run.every(strike) && last - first <= window && now < last + lockMs) {
    return {
      reason: "strikes",
      // ADR-0049 §4: the three limits that made the lock, each with the value it applied, and where to change them.
      text: `Not changed: your last ${strikes === 1 ? "asked change was" : `${strikes} asked changes were`} ${caller.door === "own" ? "declined or unanswered" : "declined"}, so t3flare refuses your asked changes until ${new Date(last + lockMs).toISOString()} (${durationText(lockMs)} after the last): ${strikes === 1 ? "1 strike" : `${strikes} strikes`} within ${durationText(window)} (${limits.strikeWindowMinutes === 0 ? "the Strike window is off: a week" : "the Strike window"}) ${strikes === 1 ? "locks" : "lock"} a caller out for the Strike lock of ${durationText(lockMs)}${changeThemUnder([{ settingsServer: "strikes" }, { settingsServer: "strikeWindowMinutes" }, { settingsServer: "strikeLockMinutes" }])}. Ask the owner in the thread what he wants.`,
    };
  }
  if (limits.appliedPerHour !== 0 && changes.appliedSince(capKey, now - APPLIED_WINDOW_MS) >= limits.appliedPerHour) {
    return {
      reason: "applied-cap",
      text: `${limitHit(`Not changed: ${caller.door === "own" ? "this thread" : "you"} made ${limits.appliedPerHour} settings changes in the last hour, ${caller.door === "own" ? "its" : "your"} limit of ${limits.appliedPerHour} an hour`, { settingsServer: "appliedPerHour" })} Try again later, or ask the owner.`,
    };
  }
  return undefined;
};

// ── Waiters ──────────────────────────────────────────────────────────────────────────────────────────────────────

const waiters = new Map<string, Set<(outcome: ChangeOutcome) => void>>();

/** A promise of `id`'s outcome when it closes in this isolate; `cancel` stops waiting. */
export const waitForChange = (id: string): { readonly closed: Promise<ChangeOutcome>; readonly cancel: () => void } => {
  let resolve!: (outcome: ChangeOutcome) => void;
  const closed = new Promise<ChangeOutcome>((settle) => (resolve = settle));
  const set = waiters.get(id) ?? new Set();
  set.add(resolve);
  waiters.set(id, set);
  return {
    closed,
    cancel: () => {
      set.delete(resolve);
      if (set.size === 0) waiters.delete(id);
    },
  };
};

/** How many callers in this isolate wait on `id`'s outcome now: what a test waits for before it answers. */
export const waitingOn = (id: string): number => waiters.get(id)?.size ?? 0;

const settle = (id: string, outcome: ChangeOutcome) => {
  const set = waiters.get(id);
  waiters.delete(id);
  for (const resolve of set ?? []) resolve(outcome);
};

export const outcomeOf = (record: ChangeRecord): ChangeOutcome => ({
  state: record.state,
  ...(record.closed?.revision === undefined ? {} : { revision: record.closed.revision }),
  ...(record.closed?.error === undefined ? {} : { error: record.closed.error }),
  ...(record.closed?.by === undefined ? {} : { by: record.closed.by }),
  ...(record.closed?.rebased === true ? { rebased: true as const } : {}),
  ...(record.closed?.rebasedFrom === undefined ? {} : { rebasedFrom: record.closed.rebasedFrom }),
  ...(record.closed?.appliedOver === true ? { appliedOver: true as const } : {}),
});

// ── Answers ──────────────────────────────────────────────────────────────────────────────────────────────────────

/** Who answers: the identity a door admitted (owner, service-token, or an own agent thread). */
export type Answerer =
  | { readonly kind: "card" }
  | { readonly kind: "owner"; readonly subject: string }
  | { readonly kind: "service-token" }
  | { readonly kind: "agent"; readonly thread: string };

export interface AnswerInput {
  readonly by: AnsweredBy;
  readonly answerer: Answerer;
  readonly action: "approve" | "decline" | "withdraw";
  /** A header value typed on the Change page (plan D10): straight to the secret store, never kept or logged. */
  readonly secret?: string;
  /** When true, explicitly apply over out-of-band edits to touched keys (#366). */
  readonly applyOver?: boolean;
}

/** What applying an Open change answered. `authorizationUrl` is a sign-in's, for the page's own response only. */
export type ApplyResult =
  | { readonly ok: true; readonly revision: number; readonly authorizationUrl?: string }
  | { readonly ok: false; readonly error: string; readonly moved?: number };

export interface AnswerDeps {
  readonly changes: SettingsChanges;
  readonly now: () => number;
  /** The entity's current revision. */
  readonly revisionOf: (entity: ChangeRecord["entity"]) => number;
  /**
   * Synchronously inspects `record.touchedKeys` against live state (#366). Returns `undefined` for legacy rows without
   * scope metadata, an empty array when all touched keys are unchanged (safe to silently rebase), or the redacted
   * moved-key conflicts.
   */
  readonly inspectConflicts?: (record: ChangeRecord) => ReadonlyArray<MovedKeyConflict> | undefined;
  /** Applies the change through the ops with its (possibly rebased) expected revision. */
  readonly apply: (
    record: ChangeRecord,
    input: {
      readonly by: AnsweredBy;
      readonly secret?: string;
      readonly rebased?: true;
      readonly appliedOver?: true;
    },
  ) => Promise<ApplyResult>;
  readonly log?: (event: Record<string, unknown>) => void;
  /** Told each close after its waiters are settled, with the closed state (SPI-1404). A throw is logged, never raised. */
  readonly changeClosed?: (id: string, state: ChangeState) => void;
}

export type AnswerResult =
  | { readonly ok: true; readonly outcome: ChangeOutcome; readonly authorizationUrl?: string }
  /** Refused: nothing changed. `closed` is the change's outcome when already closed; `conflict` when touched keys moved out-of-band (#366). */
  | {
      readonly ok: false;
      readonly status: 400 | 403 | 404 | 409;
      readonly error: string;
      readonly closed?: ChangeOutcome;
      readonly conflict?: OutOfBandConflict;
    };

/** Why `answer` may not answer `record` (plan D8's table), or undefined. */
const answererProblem = (record: ChangeRecord, answer: AnswerInput): string | undefined => {
  const same = (): boolean =>
    record.caller.principal === "service-token"
      ? answer.answerer.kind === "service-token"
      : record.caller.door === "own"
        ? answer.answerer.kind === "agent" && answer.answerer.thread === record.caller.key
        : answer.answerer.kind === "owner" && answer.answerer.subject === record.caller.key;
  switch (answer.by) {
    case "card":
      if (record.mode !== "card" || answer.answerer.kind !== "card") return "this change is not answered on a card";
      break;
    case "page":
      if (record.caller.door === "own" ? answer.answerer.kind !== "owner" : !same())
        return "only the owner who asked answers this change";
      break;
    case "client":
      if (record.mode !== "native" || !same()) return "this change is not answered by this client";
      break;
    case "agent":
      if (record.mode !== "model" || !same()) return "this change is not answered by this client's agent";
      break;
  }
  // On the Change page, a change displaying a secret input still requires a non-empty value when approved there.
  if (
    answer.by === "page" &&
    answer.action === "approve" &&
    record.needsPage === "secret" &&
    (answer.secret === undefined || answer.secret === "")
  )
    return "this change needs the header value, typed on the Change page";
  return undefined;
};

/**
 * Moves `record` from one of `from` to closed `state`, then logs and settles it. A failed apply's error is scrubbed of
 * URL queries first (plan D14): an op's error may quote a Direct server's URL, and the record, its log line, the panel's
 * list and every door's result all read it from here.
 */
const closeAs = (
  deps: AnswerDeps,
  record: ChangeRecord,
  from: ReadonlyArray<ChangeState>,
  state: ChangeState,
  closed: NonNullable<ChangeRecord["closed"]>,
): ChangeOutcome | undefined => {
  const next: ChangeRecord = {
    ...record,
    state,
    closed: closed.error === undefined ? closed : { ...closed, error: scrubUrls(closed.error) },
  };
  if (!deps.changes.replace(record.id, from, next)) return undefined;
  const outcome = outcomeOf(next);
  deps.log?.(closedLine(next));
  settle(record.id, outcome);
  try {
    deps.changeClosed?.(record.id, state);
  } catch (error) {
    deps.log?.({ t3flare: "change-closed-hook-failed", change: record.id, error: String(error) });
  }
  return outcome;
};

/**
 * Answers Open change `id` (plan D8): one answer applies or declines it, and every later one finds it closed. Expiry,
 * the answerer and the revision are checked, and the state moved to `applying`, in one synchronous block before the
 * apply awaits anything.
 */
export const answerOpenChange = async (deps: AnswerDeps, id: string, answer: AnswerInput): Promise<AnswerResult> => {
  const record = deps.changes.get(id);
  if (record === undefined || record.tier !== "asked")
    return {
      ok: false,
      status: 404,
      error: `no such change (it may have closed over ${durationText(deps.changes.keptMs())} ago)`,
    };
  if (!isOpen(record))
    return { ok: false, status: 409, error: `this change is already ${record.state}`, closed: outcomeOf(record) };
  if (record.state === "applying") return { ok: false, status: 409, error: "this change is being applied" };
  const problem = answererProblem(record, answer);
  if (problem !== undefined)
    return { ok: false, status: problem.startsWith("this change needs") ? 400 : 403, error: problem };
  const now = deps.now();
  if (answer.action === "decline" || answer.action === "withdraw") {
    const state = answer.action === "decline" ? "declined" : "withdrawn";
    const outcome = closeAs(deps, record, ["open"], state, { at: now, by: answer.by });
    return outcome === undefined
      ? { ok: false, status: 409, error: "this change was answered first elsewhere" }
      : { ok: true, outcome };
  }
  const conflictError = (conflicts: ReadonlyArray<MovedKeyConflict>, currentRevision: number): AnswerResult => ({
    ok: false,
    status: 409,
    error: `${conflicts.length === 1 ? "1 touched setting" : `${conflicts.length} touched settings`} changed since this change was asked: ${conflicts.map((entry) => entry.key).join(", ")}`,
    conflict: {
      kind: "out-of-band",
      changeId: record.id,
      entity: record.entity,
      expectedRevision: record.expectedRevision ?? 0,
      currentRevision,
      conflicts,
    },
  });
  const current = deps.revisionOf(record.entity);
  let effectiveExpected = record.expectedRevision;
  let rebased = false;
  let appliedOver = false;
  if (current !== record.expectedRevision) {
    const conflicts = deps.inspectConflicts?.(record);
    if (conflicts === undefined) {
      // Legacy record without touched-key scope metadata: keep previous moved-revision refusal.
      const outcome = closeAs(deps, record, ["open"], "moved", {
        at: now,
        by: answer.by,
        revision: current,
        error: `the settings moved to revision ${current} since it was asked`,
      });
      return outcome === undefined
        ? { ok: false, status: 409, error: "this change was answered first elsewhere" }
        : { ok: true, outcome };
    }
    if (conflicts.length > 0 && answer.applyOver !== true) {
      // Out-of-band conflict (#366): keep the change `open` and return the exact moved-key diff.
      return conflictError(conflicts, current);
    }
    effectiveExpected = current;
    rebased = true;
    if (conflicts.length > 0) appliedOver = true;
  }
  const applying: ChangeRecord = {
    ...record,
    state: "applying",
    applyingAt: now,
    ...(effectiveExpected === undefined ? {} : { expectedRevision: effectiveExpected }),
  };
  if (!deps.changes.replace(id, ["open"], applying))
    return { ok: false, status: 409, error: "this change was answered first elsewhere" };
  let applied: ApplyResult;
  try {
    applied = await deps.apply(applying, {
      by: answer.by,
      ...(answer.secret === undefined ? {} : { secret: answer.secret }),
      ...(rebased ? { rebased: true as const } : {}),
      ...(appliedOver ? { appliedOver: true as const } : {}),
    });
  } catch (error) {
    applied = { ok: false, error: String(error) };
  }
  const at = deps.now();
  if (
    !applied.ok &&
    applied.moved !== undefined &&
    deps.inspectConflicts !== undefined &&
    record.touchedKeys !== undefined
  ) {
    // Another change landed while this async apply ran: revert to `open` instead of permanently bricking it.
    const reverted = deps.changes.replace(id, ["applying"], record);
    if (reverted) {
      const conflicts = deps.inspectConflicts(record) ?? [];
      if (conflicts.length > 0) return conflictError(conflicts, applied.moved);
      return {
        ok: false,
        status: 409,
        error: `another change completed concurrently (revision ${applied.moved}); approve again to rebase`,
      };
    }
  }
  const outcome = applied.ok
    ? closeAs(deps, applying, ["applying"], "applied", {
        at,
        by: answer.by,
        revision: applied.revision,
        ...(rebased ? { rebased: true as const, rebasedFrom: record.expectedRevision } : {}),
        ...(appliedOver ? { appliedOver: true as const } : {}),
      })
    : applied.moved !== undefined
      ? closeAs(deps, applying, ["applying"], "moved", {
          at,
          by: answer.by,
          revision: applied.moved,
          error: applied.error,
        })
      : closeAs(deps, applying, ["applying"], "failed", { at, by: answer.by, error: applied.error });
  const closed = outcome ?? outcomeOf(deps.changes.get(id) ?? applying);
  return {
    ok: true,
    outcome: closed,
    ...(applied.ok && applied.authorizationUrl !== undefined ? { authorizationUrl: applied.authorizationUrl } : {}),
  };
};

/**
 * Closes Open change `id` without an answer: `withdrawn` (the caller stopped, the card was cancelled, a stream was cut)
 * or `expired`. Answers its outcome, which is the earlier one when it had already closed.
 */
export const closeOpenChange = (
  deps: Pick<AnswerDeps, "changes" | "now" | "log" | "changeClosed">,
  id: string,
  state: "withdrawn" | "expired",
  by?: ClosedBy,
  cut?: true,
): ChangeOutcome | undefined => {
  const record = deps.changes.get(id);
  if (record === undefined) return undefined;
  if (record.state !== "open") return outcomeOf(record);
  const at = state === "expired" ? Math.min(deps.now(), record.expiresAt ?? deps.now()) : deps.now();
  return (
    closeAs({ ...deps, revisionOf: () => 0, apply: async () => ({ ok: false, error: "" }) }, record, ["open"], state, {
      at,
      ...(by === undefined ? {} : { by }),
      ...(cut === undefined ? {} : { cut }),
    }) ?? outcomeOf(deps.changes.get(id) ?? record)
  );
};

/**
 * How long a close waits for an answer that is applying (the Environment's own apply; a reset strands it), for an Owner
 * client's call, which a client's own timeout (60 s or unknown, plan D12) bounds anyway.
 */
export const APPLYING_WAIT_MS = 30_000;

/** The most GitHub requests one skills install or update makes: its blobs, the commit, the tree and two limit checks. */
const SKILLS_APPLY_READS = MAX_BLOB_READS + 4;

/** The most a JS timer waits: past 2^31 - 1 ms one fires at once. */
const TIMER_MAX_MS = 2_147_483_647;

/**
 * The same wait for an own agent's call, which no client timeout cuts short: at least the longest apply, a skills
 * install or update whose every read takes the whole outside request time limit (`OUTSIDE_REQUEST_MS`, SPI-1365,
 * SPI-1387), and a margin (SPI-1201 review), so a Stop or a timeout landing meanwhile reports what the apply did. At most
 * a JS timer's longest wait. That is about 4 hours at its 30 s when every read stalls, never in practice: a shorter wait
 * would report an apply that later succeeded as failed.
 */
export const ownApplyingWaitMs = (outsideRequestMs: number): number =>
  Math.min(TIMER_MAX_MS, SKILLS_APPLY_READS * outsideRequestMs + 15_000);

/**
 * Closes Open change `id` as `closeOpenChange` does, but when an answer is applying it (state `applying`), waits for that
 * outcome instead (SPI-1200 review): a decline, Stop or timeout landing meanwhile reports what the answer did, never a
 * failure it did not have. The wait is bounded (`waitMs`): an apply a reset stranded is the table's to close. `cut`
 * marks a withdrawal by a cut stream, for the close's one log line.
 */
export const closeOrSettle = async (
  deps: Pick<AnswerDeps, "changes" | "now" | "log" | "changeClosed">,
  id: string,
  state: "withdrawn" | "expired",
  by?: ClosedBy,
  options: { readonly waitMs?: number; readonly cut?: true } = {},
): Promise<ChangeOutcome | undefined> => {
  const waiter = waitForChange(id);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const record = deps.changes.get(id);
    if (record?.state !== "applying") return closeOpenChange(deps, id, state, by, options.cut);
    const gaveUp = new Promise<undefined>(
      (resolve) => (timer = setTimeout(() => resolve(undefined), options.waitMs ?? APPLYING_WAIT_MS)),
    );
    return (await Promise.race([waiter.closed, gaveUp])) ?? outcomeOf(deps.changes.get(id) ?? record);
  } finally {
    clearTimeout(timer);
    waiter.cancel();
  }
};

/** An Open change as a caller's `get_status` lists it and the panel's Open changes list shows it: never a secret. */
export const openChangeSummary = (
  record: ChangeRecord,
  url: string | undefined,
  conflicts?: ReadonlyArray<MovedKeyConflict>,
) => ({
  changeId: record.id,
  entity: record.entity,
  ...(record.expectedRevision === undefined ? {} : { expectedRevision: record.expectedRevision }),
  tool: record.tool,
  subject: record.shown?.subject ?? record.entity,
  reasons: record.shown?.reasons ?? [],
  ...(record.touchedKeys === undefined ? {} : { touchedKeys: record.touchedKeys }),
  ...(conflicts !== undefined && conflicts.length > 0 ? { conflicts } : {}),
  state: record.state,
  mode: record.mode ?? null,
  ...(record.needsPage === undefined ? {} : { needsPage: record.needsPage }),
  door: record.caller.door,
  principal: record.caller.principal,
  ...(record.caller.thread === undefined ? {} : { thread: record.caller.thread }),
  ...(record.caller.agent === undefined ? {} : { agent: record.caller.agent }),
  ...(record.caller.client === undefined ? {} : { client: record.caller.client }),
  createdAt: new Date(record.createdAt).toISOString(),
  expiresAt: new Date(record.expiresAt ?? record.createdAt).toISOString(),
  ...(url === undefined ? {} : { url }),
});

/** What the Change page and the panel's list run over (plan D10): the table, and answers by the page. */
export interface ChangesApi {
  readonly list: () => ReadonlyArray<ChangeRecord>;
  readonly get: (id: string) => ChangeRecord | undefined;
  /** The page's answer, by the identity the panel admitted. */
  readonly answer: (id: string, input: Omit<AnswerInput, "by">) => Promise<AnswerResult>;
  /** Current out-of-band conflicts for an open change against live state (#366). */
  readonly conflictsOf?: (record: ChangeRecord) => ReadonlyArray<MovedKeyConflict> | undefined;
  /** How long a closed change is kept (`SettingsChanges.keptMs`, SPI-1316): the gone page names it. */
  readonly keptMs: () => number;
}
