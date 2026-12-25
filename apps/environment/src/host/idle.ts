// @effect-diagnostics globalDate:off extendsNativeError:off
// Idle hibernation and reset (ADR-0002, ADR-0003). t3 keeps timers running, so left alone the Environment DO
// would never hibernate or be evicted. When there is no non-hibernatable preview socket, no request in flight,
// no open run or provider session and no claimable outbox effect for IDLE_AFTER_MS (idle `/ws` RPC sockets do
// not hold it awake), the host reads the next due time from t3's tables, sets one alarm for it, and either
// detaches RPC sockets to hibernate in place or calls `ctx.abort()` when no sockets are connected. The alarm,
// a real WebSocket wake, or the next request boots t3 again.
// An open Remote task (SPI-1061 D7) is work while its machine answers; while it does not, the Environment may reset,
// and the one alarm also carries the task's retry (5, 15, then every `REMOTE_RETRY_MINUTES`; its state in DO storage).
// The reads of t3's private tables fail safe (fragility U2): a read that fails means "don't know", never
// "no work", so the Environment stays up rather than reset under a turn or skip a wake.
import type { SqlStorage } from "@cloudflare/workers-types/index.ts";
import {
  DEFAULT_IDLE_AFTER_SECONDS,
  DEFAULT_PR_WATCH_WAKE_MINUTES,
  REMOTE_RETRY_MINUTES,
} from "@t3flare/harness-registry";

/** The idle delay when no setting reaches (`idleAfterSeconds`' default, SPI-1366). */
export const IDLE_AFTER_MS = DEFAULT_IDLE_AFTER_SECONDS * 1000;
/** How often the host checks whether it has gone idle. */
export const IDLE_CHECK_EVERY_MS = 10_000;

/** What keeps the Environment awake, counted by the host. Module state: the DO is the only one in its isolate. */
export const activity = {
  /** Non-hibernatable active sockets (e.g. preview browser streams) that unconditionally hold the DO awake. */
  sockets: 0,
  /** Live `/ws` RPC sockets attached to t3's runtime; idle ones park for hibernation instead of pinning the DO awake. */
  rpcSockets: 0,
  inFlight: 0,
  /**
   * Admin calls (`/_t3flare/*`) in flight (SPI-1145): they hold the Environment up, but are not activity, so ending
   * one does not restart the idle delay (an admin poll, such as the health route, must not keep it awake for good).
   */
  adminInFlight: 0,
  /** When the last real client activity occurred, last active socket closed, or last request ended (ms since epoch). */
  idleSince: Date.now(),
  /** Monotonic counter incremented on every real client activity (request, RPC socket open/activity, preview socket). */
  events: 0,
};

/**
 * How long a capped hold (a publish to T3 Connect still pending, step 3+) keeps the Environment up after its last
 * request or socket: t3's budget is five retries with 10 s timeouts (about 91 s), past the 60 s idle delay. After it,
 * t3 retries every minute for good (U28), and this cap is all that ends those retries' holds.
 */
export const PUBLISH_HOLD_CAP_MS = 120_000;

/**
 * Holds on the idle reset, by name, each until a time (ms since epoch): the T3 Connect sign-in's poll while its code
 * is valid, and each publish still pending (capped). Module state, cleared when the object is constructed.
 */
export const holds = new Map<string, { readonly until: number; readonly capped: boolean }>();

/** The T3 Connect sign-in's hold (connect/service.ts): while it lasts, t3 must not restart in place. */
export const CONNECT_SIGN_IN_HOLD = "connect-sign-in";

export const hold = (name: string, until: number, options: { readonly capped?: boolean } = {}) => {
  holds.set(name, { until, capped: options.capped === true });
};

export const release = (name: string) => {
  holds.delete(name);
};

/** The holds that keep the Environment up now; expired ones are dropped. */
export const activeHolds = (now: number): Array<string> => {
  const active: Array<string> = [];
  for (const [name, { until, capped }] of holds) {
    if (until <= now) holds.delete(name);
    else if (!capped || now - activity.idleSince < PUBLISH_HOLD_CAP_MS) active.push(name);
  }
  return active;
};

export const socketOpened = () => {
  activity.sockets++;
  activity.events++;
};

export const socketClosed = () => {
  activity.sockets = Math.max(0, activity.sockets - 1);
  if (activity.sockets === 0 && activity.inFlight === 0) activity.idleSince = Date.now();
};

export const rpcSocketOpened = () => {
  activity.rpcSockets++;
  activity.idleSince = Date.now();
  activity.events++;
};

export const rpcSocketClosed = () => {
  activity.rpcSockets = Math.max(0, activity.rpcSockets - 1);
  if (activity.sockets === 0 && activity.inFlight === 0) activity.idleSince = Date.now();
};

/** Drops an RPC socket count when detaching for hibernation without moving `idleSince`. */
export const rpcSocketDetached = () => {
  activity.rpcSockets = Math.max(0, activity.rpcSockets - 1);
};

/** Marks real client activity on an open RPC socket (non-ping, non-idle-heartbeat traffic). */
export const activityTouched = () => {
  activity.idleSince = Date.now();
  activity.events++;
};

export const requestStarted = () => {
  activity.inFlight++;
  activity.events++;
};

export const requestEnded = () => {
  activity.inFlight = Math.max(0, activity.inFlight - 1);
  if (activity.sockets === 0 && activity.inFlight === 0) activity.idleSince = Date.now();
};

/**
 * The admin route that runs the idle check itself (`checkIdle`, `host/admin.ts`). It is the one admin call not
 * counted as a request in flight: counted, a forced check would always see itself and never find the Environment idle.
 */
export const isIdleCheckRoute = (request: Request): boolean =>
  request.method === "POST" && new URL(request.url).pathname === "/_t3flare/idle-check";

/**
 * An admin call (`/_t3flare/*`) holds the Environment up while in flight (SPI-1145), so the idle reset does not cut a
 * long one short, such as a `workspace-call` running a command in the Container. It is not activity: it never moves
 * `idleSince`, so polling an admin route does not postpone the reset. The idle check itself is not counted
 * (`isIdleCheckRoute`).
 */
export const countedAdminRequest = async <A>(request: Request, handle: () => Promise<A>): Promise<A> => {
  if (isIdleCheckRoute(request)) return handle();
  activity.adminInFlight++;
  try {
    return await handle();
  } finally {
    activity.adminInFlight = Math.max(0, activity.adminInFlight - 1);
  }
};

/**
 * The run and provider-session statuses that mean nothing is live (t3's `OrchestrationV2RunStatus` and
 * `OrchestrationV2ProviderSession.status`). Every other status counts as open, so a status a nightly adds keeps
 * the Environment up rather than read as idle.
 */
const SETTLED_RUN_STATUSES = ["completed", "interrupted", "failed", "cancelled", "rolled_back"];
const SETTLED_SESSION_STATUSES = ["ready", "stopped", "error"];

const list = (values: ReadonlyArray<string>) => values.map((v) => `'${v}'`).join(", ");

const OPEN_RUN_WHERE = `status NOT IN (${list(SETTLED_RUN_STATUSES)})`;
const OPEN_SESSION_WHERE = `status NOT IN (${list(SETTLED_SESSION_STATUSES)})`;
const REMOTE_SUBAGENT_WHERE = "origin = 'app_owned' AND child_thread_id IS NULL";

/** A read of t3's tables failed (a table or column renamed or gone on a bump): whether work is open is unknown. */
export class UnreadableTables extends Error {
  constructor(table: string, cause: unknown) {
    super(`${table}: ${String(cause)}`, { cause });
    this.name = "UnreadableTables";
  }
}

/** Runs a query over one of t3's tables; any error is `UnreadableTables`, never "no rows". */
const rows = <T extends Record<string, string | number | ArrayBuffer | null>>(
  sql: SqlStorage,
  table: string,
  query: string,
  ...params: Array<unknown>
): Array<T> => {
  try {
    return sql.exec<T>(query, ...params).toArray();
  } catch (cause) {
    throw new UnreadableTables(table, cause);
  }
};

const indexedSql = new WeakMap<SqlStorage, Set<string>>();

/**
 * Ensures one of t3flare's partial indexes on t3's projection tables exists, once per `SqlStorage` instance.
 * Probes the referenced columns first so missing or renamed tables/columns fail with `UnreadableTables`
 * (fragility U2) before any DDL runs, and never caches a failed attempt so a later check retries after a fix.
 */
const ensurePartialIndex = (
  sql: SqlStorage,
  table: string,
  probeColumns: string,
  indexName: string,
  indexColumns: string,
  where: string,
): void => {
  let ready = indexedSql.get(sql);
  if (ready?.has(indexName)) return;
  rows(sql, table, `SELECT ${probeColumns} FROM ${table} LIMIT 0`);
  try {
    sql.exec(`CREATE INDEX IF NOT EXISTS ${indexName} ON ${table}(${indexColumns}) WHERE ${where}`);
  } catch (cause) {
    throw new UnreadableTables(table, cause);
  }
  if (ready === undefined) {
    ready = new Set();
    indexedSql.set(sql, ready);
  }
  ready.add(indexName);
};

export interface OpenWork {
  /** Presence flag (`0 | 1`): at least one run outside `SETTLED_RUN_STATUSES`. */
  readonly openRuns: number;
  /** Presence flag (`0 | 1`): at least one provider session outside `SETTLED_SESSION_STATUSES`. */
  readonly openProviderSessions: number;
  /** Presence flag (`0 | 1`): at least one pending/running outbox effect due at or before `now`. */
  readonly claimableEffects: number;
  /** Open Remote tasks whose machine answered t3's last call (SPI-1061 D7): work, as an open run is. */
  readonly remoteTasksAnswering: number;
  /** Open Remote tasks whose machine did not answer (asleep, its Route gone) or is no longer linked: not work. */
  readonly remoteTasksUnanswered: number;
}

/**
 * t3's open Remote tasks (`ProjectionStoreV2.getOpenRemoteDelegatedTasks`, which `RemoteDelegation.start` follows), each
 * with whether its machine answered t3's last call: `PeerMcpClient` records every call's outcome in
 * `peer_environment_links.last_error`, NULL after an answer (U48). Throws `UnreadableTables`.
 */
const openRemoteTasks = (sql: SqlStorage): { readonly answering: number; readonly unanswered: number } => {
  // Both tables must be readable: an unreadable link table would read every task as unanswered and reset under it.
  rows(sql, "peer_environment_links", "SELECT environment_id, last_error FROM peer_environment_links LIMIT 0");
  ensurePartialIndex(
    sql,
    "orchestration_v2_projection_subagents",
    "origin, child_thread_id, payload_json",
    "t3flare_idle_open_remote_subagents_idx",
    "origin",
    REMOTE_SUBAGENT_WHERE,
  );
  const counted = rows<{ answering: number | null; unanswered: number | null }>(
    sql,
    "orchestration_v2_projection_subagents",
    `SELECT
       SUM(CASE WHEN l.environment_id IS NOT NULL AND l.last_error IS NULL THEN 1 ELSE 0 END) AS answering,
       SUM(CASE WHEN l.environment_id IS NULL OR l.last_error IS NOT NULL THEN 1 ELSE 0 END) AS unanswered
     FROM orchestration_v2_projection_subagents s
     LEFT JOIN peer_environment_links l ON l.environment_id = json_extract(s.payload_json, '$.remoteChild.environmentId')
     WHERE s.origin = 'app_owned'
       AND s.child_thread_id IS NULL
       AND json_type(s.payload_json, '$.remoteChild') = 'object'
       AND (
         json_type(s.payload_json, '$.result') = 'null'
         OR (
           json_extract(s.payload_json, '$.status') IN ('cancelled', 'interrupted')
           AND json_type(s.payload_json, '$.remoteChild.stoppedThere') IS NOT 'true'
         )
         OR json_type(s.payload_json, '$.remoteChild.stoppedThere') = 'false'
       )`,
  )[0];
  return { answering: counted?.answering ?? 0, unanswered: counted?.unanswered ?? 0 };
};

const exists = (sql: SqlStorage, table: string, where: string, ...params: Array<unknown>): number =>
  rows<{ n: number }>(sql, table, `SELECT EXISTS(SELECT 1 FROM ${table} WHERE ${where} LIMIT 1) AS n`, ...params)[0]
    ?.n ?? 0;

/** The work that keeps t3 resident, read from its projection, outbox and link tables. Throws `UnreadableTables`. */
export const openWork = (sql: SqlStorage, now: Date): OpenWork => {
  ensurePartialIndex(
    sql,
    "orchestration_v2_projection_runs",
    "status",
    "t3flare_idle_open_runs_idx",
    "status",
    OPEN_RUN_WHERE,
  );
  const openRuns = exists(sql, "orchestration_v2_projection_runs", OPEN_RUN_WHERE);
  ensurePartialIndex(
    sql,
    "orchestration_v2_projection_provider_sessions",
    "status",
    "t3flare_idle_open_provider_sessions_idx",
    "status",
    OPEN_SESSION_WHERE,
  );
  const openProviderSessions = exists(sql, "orchestration_v2_projection_provider_sessions", OPEN_SESSION_WHERE);
  const claimableEffects = exists(
    sql,
    "orchestration_v2_effect_outbox",
    `status IN ('pending', 'running') AND available_at <= ?`,
    now.toISOString(),
  );
  const remote = openRemoteTasks(sql);
  return {
    openRuns,
    openProviderSessions,
    claimableEffects,
    remoteTasksAnswering: remote.answering,
    remoteTasksUnanswered: remote.unanswered,
  };
};

export const hasOpenWork = (work: OpenWork) =>
  work.openRuns + work.openProviderSessions + work.claimableEffects + work.remoteTasksAnswering > 0;

/** The open Remote tasks, answering or not. */
export const openRemoteTaskCount = (sql: SqlStorage): number => {
  const remote = openRemoteTasks(sql);
  return remote.answering + remote.unanswered;
};

/**
 * The retry of open Remote tasks whose machine does not answer (SPI-1061 D7), in DO storage, since a reset clears
 * memory: which retry this is, and when it is due (ms since epoch).
 */
export interface RemoteRetry {
  readonly attempt: number;
  readonly at: number;
}

export const REMOTE_RETRY_KEY = "t3flare:remote-task-retry";
/**
 * The retry's back-off: 5, 15, then every `REMOTE_RETRY_MINUTES` (30; SPI-1366, SPI-1387), each at most that. No give-up:
 * the task ends as t3 ends it.
 */
export const REMOTE_RETRY_DELAYS_MS = [5 * 60_000, 15 * 60_000] as const;
/** The longest retry wait (`REMOTE_RETRY_MINUTES`). */
export const REMOTE_RETRY_MAX_MS = REMOTE_RETRY_MINUTES * 60_000;
/** While a Remote task is open and the Environment is up, an alarm stands at most this far ahead (a deploy, an eviction). */
export const REMOTE_STANDING_ALARM_MS = 5 * 60_000;

/** The retry after `previous` (none: the first), from `now`, waiting at most `maxMs`. */
export const nextRemoteRetry = (
  previous: RemoteRetry | undefined,
  now: number,
  maxMs: number = REMOTE_RETRY_MAX_MS,
): RemoteRetry => {
  const attempt = previous === undefined ? 0 : previous.attempt + 1;
  return { attempt, at: now + Math.min(REMOTE_RETRY_DELAYS_MS[attempt] ?? maxMs, maxMs) };
};

/**
 * What a reset leaves behind: the retry state (none unless a Remote task waits on a machine that does not answer), and
 * the one alarm, the earliest of t3's own due time, the sweep and the retry, never sooner than a second from now.
 */
export const planReset = (
  work: OpenWork,
  due: { readonly t3Due: number | null; readonly sweep: number; readonly retry: RemoteRetry | undefined },
  now: number,
  remoteRetryMaxMs: number = REMOTE_RETRY_MAX_MS,
): { readonly retry: RemoteRetry | undefined; readonly alarm: number } => {
  const retry = work.remoteTasksUnanswered > 0 ? nextRemoteRetry(due.retry, now, remoteRetryMaxMs) : undefined;
  const at = Math.min(due.t3Due ?? Number.POSITIVE_INFINITY, due.sweep, retry?.at ?? Number.POSITIVE_INFINITY);
  return { retry, alarm: Math.max(at, now + 1000) };
};

/**
 * When an alarm with t3 down should boot it for Remote tasks: at the retry; at once when a task is open with no retry
 * pending (the Environment was held up for it, then a deploy or an eviction reset it); never with none open.
 */
export const remoteWakeAt = (retry: RemoteRetry | undefined, openRemote: number): number | null =>
  openRemote === 0 ? null : (retry?.at ?? 0);

/** The alarm to set while t3 is up with a Remote task open, if the one standing (`current`) is later or none. */
export const standingAlarm = (current: number | null, openRemote: number, now: number): number | undefined => {
  if (openRemote === 0) return undefined;
  const at = now + REMOTE_STANDING_ALARM_MS;
  return current === null || current > at ? at : undefined;
};

/**
 * Parity G12: t3's PR watch (`PullRequestWatchReactor`) reads its watched pull requests every 2 minutes, but only while
 * t3 runs. While any watch is on, a reset wakes t3 `prWatchWakeMinutes` after it went down (an Environment setting,
 * SPI-1366; this when none reaches), for one sweep; it goes down again a minute later unless the sweep woke an agent.
 * Cost (C): one boot and one host read per watched pull request per wake, while a watch lasts (t3 ends it when the pull
 * request closes or merges).
 */
export const PR_WATCH_WAKE_MS = DEFAULT_PR_WATCH_WAKE_MINUTES * 60_000;
/** The PR watch's wake set at the last reset (ms since epoch), in DO storage: the alarm reads it with t3 down. */
export const PR_WATCH_WAKE_KEY = "t3flare:pr-watch-wake";
/**
 * Shorter idle hold after a PR-watch-only alarm wake: guards `PullRequestWatchReactor.start()`'s asynchronous sweep
 * without holding the full t3 runtime awake for the default 60 s `idleAfterSeconds`. Cleared immediately on any real
 * HTTP/WS/RPC activity so interactive wakes revert to the full configured delay.
 */
export const PR_WATCH_ALARM_IDLE_AFTER_MS = 15_000;

/**
 * True when an alarm wake is due solely because of `sources.pullRequestWatch` (no open Remote task wake and no other
 * due source within `dueCutoffMs`). Fails safe to `false` on any unknown or unparseable source timestamp.
 */
export const isPrWatchOnlyDue = (due: NextDue, remote: number | null, dueCutoffMs: number): boolean => {
  if (remote !== null) return false;
  const prWatchAt = due.sources.pullRequestWatch;
  if (prWatchAt === null || prWatchAt === undefined) return false;
  const prWatchMs = Date.parse(prWatchAt);
  if (Number.isNaN(prWatchMs) || prWatchMs > dueCutoffMs) return false;
  for (const [source, value] of Object.entries(due.sources)) {
    if (source === "pullRequestWatch" || value === null) continue;
    const ms = Date.parse(value);
    if (Number.isNaN(ms) || ms <= dueCutoffMs) return false;
  }
  return true;
};

/**
 * Watched pull requests: a `watch` on a thread's pull-request link (t3's `ThreadPullRequestLink.watch`), on a thread
 * that is neither deleted nor archived, as the reactor's `getThreadsWithPullRequests` reads them. The predicate matches
 * `orchestration_v2_projection_threads_pull_requests_idx` (Migration 124) so SQLite avoids scanning every thread.
 * Throws `UnreadableTables`.
 */
export const watchedPullRequests = (sql: SqlStorage): number =>
  rows<{ n: number }>(
    sql,
    "orchestration_v2_projection_threads",
    `SELECT COUNT(*) AS n
     FROM orchestration_v2_projection_threads t, json_each(t.payload_json, '$.pullRequests') pr
     WHERE t.deleted_at IS NULL
       AND t.archived_at IS NULL
       AND (CASE WHEN json_valid(t.payload_json) THEN json_type(t.payload_json, '$.pullRequests[0]') END) IS NOT NULL
       AND json_type(pr.value, '$.watch') = 'object'`,
  )[0]?.n ?? 0;

/** Whether any non-deleted, non-archived thread has a watched pull request (stops at the first match). */
const hasWatchedPullRequests = (sql: SqlStorage): boolean =>
  rows<{ hit: number }>(
    sql,
    "orchestration_v2_projection_threads",
    `SELECT 1 AS hit
     FROM orchestration_v2_projection_threads t, json_each(t.payload_json, '$.pullRequests') pr
     WHERE t.deleted_at IS NULL
       AND t.archived_at IS NULL
       AND (CASE WHEN json_valid(t.payload_json) THEN json_type(t.payload_json, '$.pullRequests[0]') END) IS NOT NULL
       AND json_type(pr.value, '$.watch') = 'object'
     LIMIT 1`,
  ).length > 0;

export interface NextDue {
  readonly at: Date | null;
  readonly sources: Record<string, string | null>;
}

const parseTime = (value: string | number | null | undefined): Date | null => {
  if (value === null || value === undefined) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

/**
 * The next time t3 has work due: the earliest pending outbox effect (`nextClaimableAt`), the earliest enabled
 * scheduled task, and the earliest usage-limit recovery (the query of t3's
 * `ProjectionStoreV2.getLimitRecoveryWakeAt`: a usage-limited thread set to resume when its limit resets, or
 * when its snooze ends), and, while a pull request is watched, `prWatchWakeAt` (parity G12: at a reset, now plus
 * `PR_WATCH_WAKE_MS`; at an alarm, what the reset stored, else now). Throws `UnreadableTables`.
 */
export const nextDue = (sql: SqlStorage, now: Date = new Date(), prWatchWakeAt: number = now.getTime()): NextDue => {
  const outbox = rows<{ at: string | null }>(
    sql,
    "orchestration_v2_effect_outbox",
    `SELECT MIN(available_at) AS at FROM orchestration_v2_effect_outbox WHERE status = 'pending'`,
  )[0]?.at;
  const scheduled = rows<{ at: string | null }>(
    sql,
    "scheduled_tasks",
    `SELECT MIN(next_run_at) AS at FROM scheduled_tasks WHERE enabled = 1 AND next_run_at IS NOT NULL`,
  )[0]?.at;
  const nowIso = now.toISOString();
  const limits = rows<{ reset_ms: number | null; snooze_ms: number | null }>(
    sql,
    "orchestration_v2_projection_threads",
    `SELECT
       MIN(CASE WHEN julianday(reset_at) > julianday(?)
         THEN (julianday(reset_at) - 2440587.5) * 86400000 END) AS reset_ms,
       MIN(CASE WHEN julianday(snoozed_until) > julianday(?)
         THEN (julianday(snoozed_until) - 2440587.5) * 86400000 END) AS snooze_ms
     FROM (
       SELECT
         CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.limitRecovery.resetAt') END AS reset_at,
         CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.snoozedUntil') END AS snoozed_until
       FROM orchestration_v2_projection_threads
       WHERE deleted_at IS NULL
         AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.limitRecovery.autoResume') END = 1
     )`,
    nowIso,
    nowIso,
  )[0];
  const limitWakes = [limits?.reset_ms, limits?.snooze_ms].filter((v): v is number => v !== null && v !== undefined);
  const usageLimit = limitWakes.length === 0 ? null : new Date(Math.round(Math.min(...limitWakes)));
  const prWatch = hasWatchedPullRequests(sql) ? new Date(prWatchWakeAt) : null;
  const candidates = [parseTime(outbox), parseTime(scheduled), usageLimit, prWatch].filter(
    (d): d is Date => d !== null,
  );
  const at = candidates.length === 0 ? null : new Date(Math.min(...candidates.map((d) => d.getTime())));
  return {
    at,
    sources: {
      outbox: outbox ?? null,
      scheduledTasks: scheduled ?? null,
      usageLimitResets: usageLimit?.toISOString() ?? null,
      pullRequestWatch: prWatch?.toISOString() ?? null,
    },
  };
};

export type IdleVerdict =
  | { readonly reset: false; readonly why: string; readonly unreadable?: string; readonly work?: OpenWork }
  | { readonly reset: true; readonly work: OpenWork; readonly due: NextDue };

/**
 * Whether the Environment should reset now. When t3's tables cannot be read it does not reset, and reads them again at
 * the next check (SPI-1366), so a fix or a restart is noticed at once (the verdict's `unreadable` says what failed; the
 * caller logs it).
 */
export const idleVerdict = (
  sql: SqlStorage,
  now: Date,
  idleAfterMs = IDLE_AFTER_MS,
  prWatchWakeMs = PR_WATCH_WAKE_MS,
): IdleVerdict => {
  if (activity.sockets > 0) return { reset: false, why: `${activity.sockets} client sockets` };
  if (activity.inFlight > 0) return { reset: false, why: `${activity.inFlight} requests in flight` };
  if (activity.adminInFlight > 0) return { reset: false, why: `${activity.adminInFlight} admin calls in flight` };
  if (now.getTime() - activity.idleSince < idleAfterMs) return { reset: false, why: "not idle long enough" };
  const held = activeHolds(now.getTime());
  if (held.length > 0) return { reset: false, why: `held: ${held.join(", ")}` };
  try {
    const work = openWork(sql, now);
    if (hasOpenWork(work)) return { reset: false, why: `open work ${JSON.stringify(work)}`, work };
    return { reset: true, work, due: nextDue(sql, now, now.getTime() + prWatchWakeMs) };
  } catch (error) {
    if (!(error instanceof UnreadableTables)) throw error;
    return { reset: false, why: "t3's tables are unreadable", unreadable: error.message };
  }
};
