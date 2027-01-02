// @effect-diagnostics globalDate:off globalConsole:off
// Deleting Workspaces (step 2b, plan section 5; review F3, F4, F5, F8): t3's `git worktree remove`, the purge, the
// tombstone, and the sweep with its cost guard. The registry stays the only index of Workspace DOs (they cannot be
// listed), so a purge deletes the registry row last; a row left in `deleting` is driven again by the sweep.
import type { SqlStorage } from "@cloudflare/workers-types/index.ts";
import { AUTH_RUNNER, BUILDERS } from "@t3flare/harness-registry";
import { toWorkspace } from "@t3flare/workspace-client";

import { checkpointMsNow, environmentServices } from "./bindings.ts";
import { byName, type Namespace } from "./rpc.ts";
import { workspaceRpc } from "./workspaceClient.ts";
import { SWEEP_EVERY_MS, type SweepSettings } from "./deletionSettings.ts";
import type { ReplayMarkerPruneReport } from "../platform/replayMarkers.ts";
import type { WorkspaceRecord } from "./workspaces.ts";

export { SWEEP_EVERY_MS, type SweepSettings, sweepSettingsOf } from "./deletionSettings.ts";
/** A `deleting` row is driven again this soon (review F5: t3 may re-create the same worktree path). */
export const DELETING_RETRY_MS = 5 * 60_000;
/**
 * Whether `error` is Workers' subrequest limit (10,000 a paid invocation): past it, every RPC and fetch of the invocation
 * fails. "Too many subrequests" is the message Cloudflare documents (its Workflows limits page); "Too many API requests by
 * single worker invocation" is not on Cloudflare's pages, but community reports give it for binding and Durable Object
 * calls, which the Sweep's destroys are (SPI-1379). A false match costs only an early stop and a run a minute later.
 */
export const isSubrequestLimit = (error: unknown): boolean =>
  /too many subrequests|too many api requests by single worker invocation/i.test(String(error));

/** The Sweep never runs again sooner than this after a run (ADR-0043 §5). */
export const SWEEP_MIN_GAP_MS = 60_000;

// ---------------------------------------------------------------------------------------------------------------------
// The purge date (ADR-0043 §2): computed when it is read, never stored

/** What waits out the Grace. A Tombstone is `dated` when its `purge_after` is set (a removal step that ran). */
export type PurgeSubject =
  | { readonly kind: "unreferenced"; readonly since: number }
  | { readonly kind: "tombstone"; readonly deletedAt: number; readonly dated: boolean }
  /** A deleted thread's Session, by t3's `deleted_at`. */
  | { readonly kind: "session"; readonly deletedAt: string };

/** The Grace a date is computed with: its length, and when purging was last turned on (ADR-0043 §4), if it is on. */
export interface GraceClock {
  readonly graceMs: number;
  readonly purgingSince: number | null;
}

/**
 * When the Sweep may purge `subject`: when it started waiting plus the Grace, no sooner than one Grace after purging was
 * turned on (ADR-0043 §4). Null for what is never purged: a Tombstone whose removal could not run, a date not readable.
 */
export const purgeDue = (subject: PurgeSubject, grace: GraceClock): number | null => {
  const since =
    subject.kind === "unreferenced"
      ? subject.since
      : subject.kind === "tombstone"
        ? subject.dated
          ? subject.deletedAt
          : null
        : Date.parse(subject.deletedAt);
  if (since === null || !Number.isFinite(since)) return null;
  return Math.max(since, grace.purgingSince ?? since) + grace.graceMs;
};

/**
 * What of a registry row waits out the Grace: a marked `ready` row, or a Tombstone. Nothing for any other row. It waits
 * from its mark (or removal), or from `released`, the last deletion or settlement in t3 of a project or thread that
 * referenced it, when that is later: a mark no Sweep cleared, while a thread held the Workspace and was then deleted or
 * settled, is stale (ADR-0043 §2).
 */
export const purgeSubjectOf = (row: WorkspaceRecord, released?: number): PurgeSubject | undefined => {
  const after = (at: number) => Math.max(at, released ?? at);
  if (row.state === "ready")
    return row.unreferencedSince === null ? undefined : { kind: "unreferenced", since: after(row.unreferencedSince) };
  // A Tombstone from before ADR-0043 has a `deleted_at` (set with its `purge_after`); its old due date is the fallback.
  if (row.state === "tombstoned")
    return {
      kind: "tombstone",
      deletedAt: after(row.deletedAt ?? row.purgeAfter ?? row.createdAt),
      dated: row.purgeAfter !== null,
    };
  return undefined;
};

// ---------------------------------------------------------------------------------------------------------------------
// References (plan section 5.2): read from t3's own tables, failing closed (review F3)

/** One thing that references a Workspace (ADR-0044 §1): the page names it with its t3 title. */
export type Holder =
  | { readonly kind: "project" | "thread"; readonly id: string; readonly archived: boolean }
  | { readonly kind: "run"; readonly id: string }
  | { readonly kind: "terminals"; readonly count: number };

/** A holder as the Sweep's reasons and the admin routes word it (no titles). */
export const holderText = (holder: Holder): string =>
  holder.kind === "terminals"
    ? `${holder.count} open terminals`
    : holder.kind === "run"
      ? `open run in thread ${holder.id}`
      : `${holder.kind} ${holder.id}${holder.archived ? " (archived)" : ""}`;

export interface References {
  /** Why each Workspace id is referenced. */
  readonly byWorkspace: ReadonlyMap<string, ReadonlyArray<string>>;
  /** The same, as the holders themselves: every one. */
  readonly holders: ReadonlyMap<string, ReadonlyArray<Holder>>;
  /** Deleted threads by the Workspace their worktree or project was in (their Sessions go with a purge). */
  readonly deletedThreads: ReadonlyMap<
    string,
    ReadonlyArray<{ readonly threadId: string; readonly deletedAt: string }>
  >;
  /** The latest t3 `deleted_at` or `settledAt` of a project or thread that released each Workspace (`purgeSubjectOf`). */
  readonly released: ReadonlyMap<string, number>;
  /** Every thread t3's projection holds, deleted ones included: a swept Session of any other is forgotten. */
  readonly threadIds: ReadonlySet<string>;
}

const OPEN_RUN_STATUSES = ["preparing", "queued", "starting", "running", "waiting"];

/** The Workspace id of a t3 path (a project may sit in a subdirectory of its repo: matched by id, review F3). */
const idOf = (path: string | null | undefined): string | null => (path ? (toWorkspace(path)?.id ?? null) : null);

/**
 * Whether a non-deleted thread is settled in t3. T3's `ProjectionStore` / `Orchestrator` check
 * `settledOverride === "settled" || settledAt !== null`; we additionally guard `settled_override !== "active"` so an
 * explicit active override always fails closed.
 */
const isSettledThread = (thread: {
  readonly settled_override: string | null;
  readonly settled_at: string | null;
}): boolean =>
  thread.settled_override === "settled" || (thread.settled_override !== "active" && thread.settled_at !== null);

/**
 * What references each Workspace in t3's projection: live projects (archived included), unsettled live threads' worktrees
 * and projects, and open runs. Settled threads do not hold a Workspace reference (an open run or open Terminal still
 * does, and a live project still holds its own Workspace); their Sessions are not deleted. Any read error throws: the
 * sweep then does nothing (unlike the idle check's empty answer).
 */
export const referencesFrom = (sql: SqlStorage): References => {
  const holders = new Map<string, Array<Holder>>();
  const add = (id: string | null, holder: Holder) => {
    if (id === null) return;
    holders.set(id, [...(holders.get(id) ?? []), holder]);
  };
  const projects = sql
    .exec<{ project_id: string; workspace_root: string; deleted_at: string | null; archived_at: string | null }>(
      "SELECT project_id, workspace_root, deleted_at, archived_at FROM projection_projects",
    )
    .toArray();
  const rootOf = new Map(projects.map((project) => [project.project_id, project.workspace_root]));
  const released = new Map<string, number>();
  const release = (ids: ReadonlyArray<string>, atIso: string) => {
    const at = Date.parse(atIso);
    if (Number.isFinite(at)) for (const id of ids) released.set(id, Math.max(at, released.get(id) ?? at));
  };
  for (const project of projects) {
    const id = idOf(project.workspace_root);
    if (project.deleted_at === null)
      add(id, { kind: "project", id: project.project_id, archived: project.archived_at !== null });
    else if (id !== null) release([id], project.deleted_at);
  }
  const threads = sql
    .exec<{
      thread_id: string;
      project_id: string;
      deleted_at: string | null;
      archived_at: string | null;
      worktree: string | null;
      settled_override: string | null;
      settled_at: string | null;
      updated_at: string | null;
    }>(
      "SELECT thread_id, project_id, deleted_at, archived_at, json_extract(payload_json, '$.worktreePath') AS worktree, json_extract(payload_json, '$.settledOverride') AS settled_override, json_extract(payload_json, '$.settledAt') AS settled_at, json_extract(payload_json, '$.updatedAt') AS updated_at FROM orchestration_v2_projection_threads",
    )
    .toArray();
  const deletedThreads = new Map<string, Array<{ threadId: string; deletedAt: string }>>();
  for (const thread of threads) {
    const ids = [
      ...new Set(
        [idOf(thread.worktree), idOf(rootOf.get(thread.project_id))].filter((id): id is string => id !== null),
      ),
    ];
    if (thread.deleted_at !== null) {
      for (const id of ids)
        deletedThreads.set(id, [
          ...(deletedThreads.get(id) ?? []),
          { threadId: thread.thread_id, deletedAt: thread.deleted_at },
        ]);
      release(ids, thread.deleted_at);
    } else if (isSettledThread(thread)) {
      // Auto-settlement in t3 can backdate `settledAt` to earlier activity, while setting `updatedAt` to now;
      // feeding both keeps a stale `unreferencedSince` mark from purging early after reopen and re-settlement.
      if (thread.settled_at !== null) release(ids, thread.settled_at);
      if (thread.updated_at !== null) release(ids, thread.updated_at);
    } else {
      for (const id of ids) add(id, { kind: "thread", id: thread.thread_id, archived: thread.archived_at !== null });
    }
  }
  const runs = sql
    .exec<{ thread_id: string }>(
      `SELECT DISTINCT thread_id FROM orchestration_v2_projection_runs WHERE status IN (${OPEN_RUN_STATUSES.map((s) => `'${s}'`).join(", ")})`,
    )
    .toArray();
  const threadById = new Map(threads.map((thread) => [thread.thread_id, thread]));
  for (const run of runs) {
    const thread = threadById.get(run.thread_id);
    if (thread !== undefined)
      for (const id of [idOf(thread.worktree), idOf(rootOf.get(thread.project_id))])
        add(id, { kind: "run", id: run.thread_id });
  }
  return {
    byWorkspace: textsOf(holders),
    holders,
    deletedThreads,
    released,
    threadIds: new Set(threads.map((thread) => thread.thread_id)),
  };
};

const textsOf = (holders: ReadonlyMap<string, ReadonlyArray<Holder>>): ReadonlyMap<string, ReadonlyArray<string>> =>
  new Map([...holders].map(([id, list]) => [id, list.map(holderText)]));

/** How many Terminals a `ready` Workspace has open; throws when it cannot answer. */
export type OpenTerminals = (id: string) => Promise<number>;

export const openTerminals: OpenTerminals = async (id) => (await workspaceRpc(id).terminalState()).keys.length;

/**
 * Everything that references the Workspaces `rows` (ADR-0044 §1), shared by the Sweep, the page and a Purge: t3's projection
 * (`referencesFrom`) and each `ready` row's open Terminals. Any read that fails throws: the caller then does nothing
 * (review F3).
 */
export const readReferences = async (
  sql: SqlStorage,
  rows: ReadonlyArray<WorkspaceRecord>,
  terminals: OpenTerminals = openTerminals,
): Promise<References> => {
  const read = referencesFrom(sql);
  const holders = new Map(read.holders);
  for (const row of rows.filter((ws) => ws.state === "ready")) {
    const count = await terminals(row.id);
    if (count > 0) holders.set(row.id, [...(holders.get(row.id) ?? []), { kind: "terminals", count }]);
  }
  return { ...read, byWorkspace: textsOf(holders), holders };
};

// ---------------------------------------------------------------------------------------------------------------------
// Purge (plan section 5.4): ordered, idempotent, registry last

export interface PurgeReport {
  readonly id: string;
  /** The deleted threads' Sessions this purge destroyed. */
  readonly sessionsDestroyed: ReadonlyArray<string>;
  /**
   * Every Session destroyed for this Workspace: this purge's, and those of its earlier purges that failed (SPI-1379), as
   * its audit entry counts them (ADR-0044 §4).
   */
  readonly sessions: number;
  readonly destroyed: boolean;
  readonly error?: string;
}

/** A `destroy()` whose object restarted before its answer arrived ("… destroyed") did its work. */
const destroyed = async (call: Promise<unknown>): Promise<void> => {
  try {
    await call;
  } catch (error) {
    if (!/destroyed/.test(String(error))) throw error;
  }
};

/** Sessions of deleted threads first (review F4), then the Workspace DO, then the registry row. */
export const purgeWorkspace = async (
  id: string,
  deletedThreads: ReadonlyArray<{ readonly threadId: string }>,
): Promise<PurgeReport> => {
  const services = environmentServices();
  const earlier = services.workspaces.get(id)?.sessionsPurged ?? 0;
  services.workspaces.setState(id, "deleting", { deletedAt: Date.now() });
  const sessionsDestroyed: Array<string> = [];
  try {
    for (const { threadId } of deletedThreads) {
      await destroyed(byName(services.agents.SESSIONS, `thread:${threadId}`, "SESSIONS").destroy());
      sessionsDestroyed.push(threadId);
    }
    await destroyed(workspaceRpc(id).destroy());
    services.workspaces.remove(id);
    const sessions = earlier + sessionsDestroyed.length;
    console.log(JSON.stringify({ t3flare: "workspace-purged", id, sessions }));
    return { id, sessionsDestroyed, sessions, destroyed: true };
  } catch (error) {
    // Left in `deleting`: the sweep drives it again within minutes. The row keeps the count of the Sessions it destroyed,
    // which the purge that finishes counts (SPI-1379).
    const sessions = earlier + sessionsDestroyed.length;
    services.workspaces.setState(id, "deleting", { lastError: `purge: ${String(error)}`, sessionsPurged: sessions });
    return { id, sessionsDestroyed, sessions, destroyed: false, error: String(error) };
  }
};

/**
 * A tombstone back to `ready` (admin `workspace-restore`; `git worktree add` at its path, review F5): its Container may
 * start again first, so a failed reopen leaves it a tombstone rather than a `ready` Workspace that cannot run.
 */
export const restoreWorkspace = async (id: string): Promise<WorkspaceRecord | undefined> => {
  const services = environmentServices();
  const record = services.workspaces.get(id);
  if (record?.state !== "tombstoned") return undefined;
  await workspaceRpc(id).reopenContainer();
  services.workspaces.setState(id, "ready", { deletedAt: null, purgeAfter: null, lastError: null });
  services.workspaces.setUnreferencedSince(id, null);
  return services.workspaces.get(id);
};

// ---------------------------------------------------------------------------------------------------------------------
// t3's `git worktree remove [--force] -- <path>` (plan section 5.3)

export interface RemoveAnswer {
  readonly exitCode: number;
  readonly stderr: string;
  readonly detail: string;
}

const notAWorktree = (path: string): RemoveAnswer => ({
  exitCode: 128,
  stderr: `fatal: '${path}' is not a working tree\n`,
  detail: "unknown",
});

/**
 * Removes a worktree Workspace: refuses a dirty one without `--force` (git's own words); otherwise leaves `ready` at
 * once, carries every ref its project cannot reach home (review F8), and purges it, or tombstones it when it had
 * uncommitted work (purged after the grace) or when a step could not run (never purged).
 */
export const removeWorktree = async (
  projectCwd: string,
  path: string,
  force: boolean,
  sql: SqlStorage,
  settings: SweepSettings,
): Promise<RemoveAnswer> => {
  const services = environmentServices();
  const project = toWorkspace(projectCwd);
  const target = toWorkspace(path);
  if (project === null || target === null) return notAWorktree(path);
  const record = services.workspaces.resolve(target.id);
  if (record === undefined || record.kind !== "worktree" || record.parent !== project.id) return notAWorktree(path);
  const id = record.id;
  const dir = id.split("/")[2] ?? id;
  const tombstone = async (
    why: string,
    purgeAfter: number | null,
    extra: Readonly<Record<string, unknown>> = {},
  ): Promise<RemoveAnswer> => {
    services.workspaces.setState(id, "tombstoned", { deletedAt: Date.now(), purgeAfter, lastError: why });
    // The work is kept; the Container and its budget slot are not. Closed, not just stopped: a start under way (the
    // thread's first turn, its terminal) would otherwise bring it back with a lease (the nightly's `leased: true`).
    // A close that fails still leaves the Workspace closed: its alarm stops the Container rather than renew it. The
    // removal itself stands (t3's worktree is gone either way); the failure is on the row and in the answer's detail.
    const stopError = await workspaceRpc(id)
      .closeContainer()
      .then(
        () => undefined,
        (error: unknown) => String(error),
      );
    if (stopError !== undefined)
      services.workspaces.setLastError(id, `${why}; the Container did not stop: ${stopError}`);
    const outcome = {
      outcome: "tombstoned",
      why,
      purgeAfter,
      ...extra,
      ...(stopError === undefined ? {} : { stopError }),
    };
    console.log(JSON.stringify({ t3flare: "workspace-tombstoned", id, ...outcome }));
    return { exitCode: 0, stderr: "", detail: JSON.stringify(outcome) };
  };
  let tips: { readonly ok: boolean; readonly tips: ReadonlyArray<string>; readonly error?: string };
  let out: Awaited<ReturnType<ReturnType<typeof workspaceRpc>["carryOut"]>>;
  try {
    tips = await workspaceRpc(project.id).refTips({ timeoutMs: checkpointMsNow() });
    out = await workspaceRpc(id).carryOut({ projectTips: tips.ok ? tips.tips : [], timeoutMs: checkpointMsNow() });
  } catch (error) {
    // The check needs both Containers running at once (a Container budget of 1 can refuse the second while the first holds
    // its lease): without them nothing is known, so nothing is purged.
    return await tombstone(`the removal could not check the worktree: ${String(error)}`, null);
  }
  if (!out.ok || !tips.ok)
    return await tombstone(`the removal could not check the worktree: ${out.error ?? tips.error ?? ""}`, null);
  if (out.dirty && !force) {
    return {
      exitCode: 128,
      stderr: `fatal: '${path}' contains modified or untracked files, use --force to delete it\n`,
      detail: "dirty, no --force",
    };
  }
  services.workspaces.setState(id, "deleting", { deletedAt: Date.now() });
  let carried: ReadonlyArray<string> = [];
  if (out.bundle !== null && out.carried.length > 0) {
    const home = await workspaceRpc(project.id)
      .carryIn({ worktree: id, bundle: out.bundle, dir, carried: out.carried, timeoutMs: checkpointMsNow() })
      .catch((error: unknown) => ({ ok: false, lines: [] as ReadonlyArray<string>, error: String(error) }));
    if (!home.ok) return await tombstone(`the worktree's refs could not be carried home: ${home.error ?? ""}`, null);
    carried = home.lines;
  }
  // `purge_after` only says the Tombstone has a date (ADR-0043 §2): the date itself is its deletion plus the Grace as it is then.
  if (out.dirty) return await tombstone("uncommitted work (--force)", Date.now() + settings.graceMs, { carried });
  const references = referencesFrom(sql);
  const purged = await purgeWorkspace(id, references.deletedThreads.get(id) ?? []);
  return {
    exitCode: 0,
    stderr: "",
    detail: JSON.stringify({
      outcome: purged.destroyed ? "purged" : "deleting",
      carried,
      sessions: purged.sessionsDestroyed.length,
      error: purged.error,
    }),
  };
};

// ---------------------------------------------------------------------------------------------------------------------
// The sweep (plan section 5.5; review F3)

export interface SweepAction {
  readonly id: string;
  readonly action: "purge" | "mark-unreferenced" | "clear-unreferenced" | "skip";
  readonly why: string;
  /** A skipped or newly marked row's purge date (ADR-0043 §2), when purging is on and it has one: the next run is due by it (ADR-0043 §5). */
  readonly due?: number;
}

export interface SweepReport {
  readonly at: string;
  /** Nothing was written (a preview). */
  readonly dry: boolean;
  /** Whether the Sweep purges: off at a Grace of 0, never, where it marked and purged nothing. */
  readonly purging: boolean;
  readonly graceMs: number;
  /** When purging was last turned on (ADR-0043 §4): nothing is purged before one Grace after it. */
  readonly purgingSince: string | null;
  readonly ok: boolean;
  readonly error?: string;
  readonly actions: ReadonlyArray<SweepAction>;
  readonly purged: ReadonlyArray<PurgeReport>;
  /** Sessions of threads deleted more than the grace ago (destroyed, or that would be on a dry run). */
  readonly sessions?: ReadonlyArray<string>;
  readonly costGuard: ReadonlyArray<{ readonly holder: string; readonly action: string }>;
  /** Expired auth replay markers pruned from DO KV during this Sweep (ADR-0010, U122). */
  readonly replayMarkers?: ReplayMarkerPruneReport;
  readonly nextDue: string;
}

/** The Grace as one Sweep plans with: purging on or off, its length, and when purging was turned on (null when off). */
export interface SweepGrace extends GraceClock {
  readonly purging: boolean;
  /** A `provisioning` or `failed` row older than this is purged (`provisioningLimitMs`). */
  readonly provisioningMs: number;
}

const iso = (at: number) => new Date(at).toISOString();

/**
 * What the sweep would do to each row, given its references; pure (tests). With purging off it still marks and clears
 * (ADR-0043 §4) and drives a `deleting` row on (a Purge already under way), and purges nothing else. A `deleting` row and a
 * stale `provisioning` or `failed` one are not held by `purgingSince` (ADR-0043 §4). `released` is `References.released`.
 */
export const planSweep = (
  rows: ReadonlyArray<WorkspaceRecord>,
  references: ReadonlyMap<string, ReadonlyArray<string>>,
  now: number,
  grace: SweepGrace,
  released: ReadonlyMap<string, number>,
): ReadonlyArray<SweepAction> =>
  rows.map((row): SweepAction => {
    const why = references.get(row.id);
    const subject = purgeSubjectOf(row, released.get(row.id));
    const off = "purging is off";
    /** A row waiting out the Grace: purged on its date when purging is on, else skipped with the date it waits for. */
    const waiting = (subject: PurgeSubject, purge: string, wait: string): SweepAction => {
      if (!grace.purging) return { id: row.id, action: "skip", why: `${wait}; ${off}` };
      const due = purgeDue(subject, grace);
      if (due === null) return { id: row.id, action: "skip", why: wait };
      return due <= now
        ? { id: row.id, action: "purge", why: purge }
        : { id: row.id, action: "skip", why: `${wait}, in its Grace until ${iso(due)}`, due };
    };
    if (row.state === "deleting") return { id: row.id, action: "purge", why: "left in deleting" };
    if (row.state === "tombstoned") {
      if (why !== undefined) return { id: row.id, action: "skip", why: `tombstone referenced: ${why[0]}` };
      if (row.purgeAfter === null)
        return { id: row.id, action: "skip", why: "tombstone kept (a removal step could not run)" };
      return waiting(subject!, "tombstone past its Grace", "tombstone");
    }
    if (row.state === "provisioning" || row.state === "failed") {
      if (now - row.createdAt < grace.provisioningMs || why !== undefined)
        return { id: row.id, action: "skip", why: row.state };
      const stale = `${row.state} for over ${Math.round(grace.provisioningMs / 60_000)} minutes`;
      return grace.purging
        ? { id: row.id, action: "purge", why: stale }
        : { id: row.id, action: "skip", why: `${stale}; ${off}` };
    }
    if (why !== undefined)
      return row.unreferencedSince === null
        ? { id: row.id, action: "skip", why: why[0]! }
        : { id: row.id, action: "clear-unreferenced", why: why[0]! };
    if (subject?.kind !== "unreferenced") {
      // Marked now: its date is known now, so a Sweep that only marks comes back on it (ADR-0043 §5), not a day later.
      const marked = grace.purging
        ? purgeSubjectOf({ ...row, unreferencedSince: now }, released.get(row.id))
        : undefined;
      const due = marked === undefined ? null : purgeDue(marked, grace);
      return {
        id: row.id,
        action: "mark-unreferenced",
        why: "nothing references it",
        ...(due === null ? {} : { due }),
      };
    }
    const since = `unreferenced since ${iso(subject.since)}`;
    return waiting(subject, since, since);
  });

/**
 * When the Sweep runs next (ADR-0043 §5): a day ahead, or sooner at the earliest purge date it skipped, or five minutes
 * ahead when a `deleting` row is left; never sooner than a minute ahead.
 */
export const nextSweepAt = (input: {
  readonly now: number;
  readonly dues: ReadonlyArray<number>;
  readonly deletingLeft: boolean;
}): number =>
  Math.max(
    input.now + SWEEP_MIN_GAP_MS,
    Math.min(input.now + (input.deletingLeft ? DELETING_RETRY_MS : SWEEP_EVERY_MS), ...input.dues),
  );

/** When purging was last turned on (ADR-0043 §4), kept by the Environment DO. */
export interface PurgingSince {
  get(): number | null;
  set(at: number | null): void;
}

/** Which deleted threads' Sessions the sweep already destroyed (kept by the Environment DO). */
export interface SweptSessions {
  has(threadId: string): boolean;
  add(threadId: string): void;
  /**
   * Forgets every swept thread not in `threadIds`, the threads t3 still holds: no Sweep or Purge can meet one again, so
   * the record is bounded by t3's own threads, never by a count.
   */
  keepOnly(threadIds: ReadonlySet<string>): void;
}

/** Told of each Workspace the Sweep purged (ADR-0044 §4: its `sweep.purge` audit entry). */
export type OnSweepPurge = (purged: PurgeReport, why: string) => void;

export const sweep = async (
  sql: SqlStorage,
  settings: SweepSettings & { readonly dry: boolean },
  now = Date.now(),
  sweptSessions?: SweptSessions,
  purgingSinceStore?: PurgingSince,
  onPurge?: OnSweepPurge,
): Promise<SweepReport> => {
  const services = environmentServices();
  const { dry, purging } = settings;
  // ADR-0043 §4: the first Sweep that finds purging on starts its Grace; one that finds it off clears it. A dry run writes
  // nothing, and plans as if it were the first.
  const stored = purgingSinceStore?.get() ?? null;
  const purgingSince = purging ? (stored ?? now) : null;
  if (!dry && stored !== purgingSince) purgingSinceStore?.set(purgingSince);
  const grace: SweepGrace = {
    purging,
    graceMs: settings.graceMs,
    purgingSince,
    provisioningMs: settings.provisioningMs,
  };
  const reported = {
    at: iso(now),
    dry,
    purging,
    graceMs: settings.graceMs,
    purgingSince: purgingSince === null ? null : iso(purgingSince),
  };
  const rows = services.workspaces.list();
  let references: References;
  try {
    // Open terminals reference their Workspace too; a Workspace DO that cannot answer fails the sweep (review F3).
    references = await readReferences(sql, rows);
  } catch (error) {
    const report: SweepReport = {
      ...reported,
      ok: false,
      error: `the sweep read failed, nothing done: ${String(error)}`,
      actions: [],
      purged: [],
      costGuard: [],
      nextDue: new Date(now + DELETING_RETRY_MS).toISOString(),
    };
    console.warn(JSON.stringify({ t3flare: "sweep-aborted", error: report.error }));
    return report;
  }
  const actions = planSweep(rows, references.byWorkspace, now, grace, references.released);
  const purged: Array<PurgeReport> = [];
  const sessions: Array<string> = [];
  const dues = actions.flatMap((action) => (action.due === undefined ? [] : [action.due]));
  // Set at Workers' 10,000 subrequests per invocation (each destroy is one DO RPC): every later destroy and the cost guard's
  // budget read would fail too. The Sweep stops there, what it destroyed recorded, and the rest go at the next run, soon
  // (SPI-1366, SPI-1379), not a day later.
  let cut = false;
  const endAtSubrequestLimit = () => {
    console.warn(
      JSON.stringify({ t3flare: "sweep-subrequest-limit", purged: purged.length, sessions: sessions.length }),
    );
    cut = true;
    // Due now: `nextSweepAt` clamps it to `SWEEP_MIN_GAP_MS` ahead, the minute.
    dues.push(now);
  };
  // Marks are written with purging off too (ADR-0043 §4); `dry` alone writes nothing. planSweep purges with purging off only
  // a row already `deleting`.
  if (!dry) {
    // A deleted worktree thread is under its project too: its Session goes once, with the first of them purged (as a
    // Purge now's set, workspaceActions.ts), so one `sweep.purge` entry counts it. One an earlier run destroyed (its date
    // comes a few seconds before its Workspace's) is left, and not counted again.
    const taken = new Set<string>();
    for (const action of actions) {
      if (action.action === "mark-unreferenced") services.workspaces.setUnreferencedSince(action.id, now);
      if (action.action === "clear-unreferenced") services.workspaces.setUnreferencedSince(action.id, null);
      // Past the subrequest limit, the marks are still written (they are this DO's own storage); no purge is tried.
      if (action.action !== "purge" || cut) continue;
      const threads = (references.deletedThreads.get(action.id) ?? []).filter(
        (thread) => !taken.has(thread.threadId) && sweptSessions?.has(thread.threadId) !== true,
      );
      const report = await purgeWorkspace(action.id, threads);
      // The Sessions a purge destroyed are recorded even when it failed: its `deleting` row's retry would otherwise destroy
      // them again, and a Workspace with more of them than one invocation's subrequests would never be purged (SPI-1379).
      // A failed purge's are listed in the run's Sessions; its row keeps their count for the `sweep.purge` entry of the
      // purge that finishes it.
      for (const threadId of report.sessionsDestroyed) {
        taken.add(threadId);
        sweptSessions?.add(threadId);
      }
      if (!report.destroyed) sessions.push(...report.sessionsDestroyed);
      purged.push(report);
      if (report.destroyed) onPurge?.(report, action.why);
      if (report.error !== undefined && isSubrequestLimit(report.error)) endAtSubrequestLimit();
    }
  }
  // ADR-0008: the Sessions of threads deleted more than the Grace ago go too, whether or not their Workspace does; with
  // purging off, none (ADR-0043 §4).
  const purgedIds = new Set(purged.flatMap((p) => p.sessionsDestroyed));
  const seenDeletedThreads = new Set<string>();
  for (const thread of purging && !cut ? [...references.deletedThreads.values()].flat() : []) {
    if (seenDeletedThreads.has(thread.threadId)) continue;
    seenDeletedThreads.add(thread.threadId);
    if (purgedIds.has(thread.threadId) || sweptSessions?.has(thread.threadId) === true) continue;
    const due = purgeDue({ kind: "session", deletedAt: thread.deletedAt }, grace);
    if (due === null) continue;
    if (due > now) {
      dues.push(due);
      continue;
    }
    if (!dry) {
      try {
        await destroyed(byName(services.agents.SESSIONS, `thread:${thread.threadId}`, "SESSIONS").destroy());
        sweptSessions?.add(thread.threadId);
      } catch (error) {
        if (isSubrequestLimit(error)) {
          endAtSubrequestLimit();
          break;
        }
        console.warn(
          JSON.stringify({
            t3flare: "sweep-session-failed",
            thread: thread.threadId,
            error: String(error),
          }),
        );
        continue;
      }
    }
    sessions.push(thread.threadId);
  }
  // Read whole above (the Sweep stops before here on a failed read): a thread t3 no longer holds is never met again.
  if (!dry) sweptSessions?.keepOnly(references.threadIds);
  // Compact remaining tombstoned Workspaces (kept tombstones and those still in grace) so pre-existing bloated
  // `.wt/...` DOs reclaim dead VFS blobs and stale temp files without waiting for a Container start/stop.
  if (!dry && !cut) {
    for (const row of services.workspaces.list()) {
      if (row.state !== "tombstoned") continue;
      const rpc = workspaceRpc(row.id);
      if (typeof rpc.compact !== "function") continue;
      try {
        await rpc.compact();
      } catch (error) {
        if (isSubrequestLimit(error)) {
          endAtSubrequestLimit();
          break;
        }
        console.warn(JSON.stringify({ t3flare: "sweep-compact-failed", id: row.id, error: String(error) }));
      }
    }
  }
  // The cost guard runs with purging off too (ADR-0043 §4): a Container no Workspace holds is stopped, no files go. Past
  // the subrequest limit it waits for the next pass.
  const costGuard = cut ? [] : await guardCost(dry);
  const deletingLeft = services.workspaces.list().some((ws) => ws.state === "deleting");
  const report: SweepReport = {
    ...reported,
    ok: true,
    actions,
    purged,
    sessions,
    costGuard,
    nextDue: iso(nextSweepAt({ now, dues, deletingLeft })),
  };
  console.log(
    JSON.stringify({
      t3flare: "sweep",
      dry,
      purging,
      actions: actions.filter((a) => a.action !== "skip").length,
      purged: purged.length,
      costGuard: costGuard.length,
    }),
  );
  return report;
};

/**
 * The lease holders the cost guard leaves alone: every `ready` or `provisioning` Workspace, the Builders (SPI-1332),
 * and the Auth runner (ADR-0051, SPI-1461), which manage their own Container lifetimes: the Sweep never stops one.
 */
export const keptHolders = (
  namespace: Namespace<unknown>,
  workspaces: ReadonlyArray<{ readonly id: string; readonly state: string }>,
): ReadonlySet<string> =>
  new Set([
    ...workspaces
      .filter((ws) => ws.state === "ready" || ws.state === "provisioning")
      .map((ws) => String(namespace.idFromName(ws.id))),
    ...Object.values(BUILDERS).map((name) => String(namespace.idFromName(name))),
    String(namespace.idFromName(AUTH_RUNNER)),
  ]);

/**
 * The cost guard: a Container whose budget lease no `ready` Workspace holds is stopped. Holders are Durable Object
 * ids in hex, so the registry's ids are compared as `idFromName(id).toString()` (review F4).
 */
export const guardCost = async (
  dry: boolean,
): Promise<ReadonlyArray<{ readonly holder: string; readonly action: string }>> => {
  const services = environmentServices();
  const namespace = services.agents.WORKSPACES;
  const budget = services.agents.CONTAINER_BUDGET;
  if (namespace === undefined || budget === undefined) return [];
  const known = keptHolders(namespace, services.workspaces.list());
  const state = await byName(budget, "budget", "CONTAINER_BUDGET").state();
  const out: Array<{ holder: string; action: string }> = [];
  for (const lease of state.leases) {
    if (known.has(lease.holder)) continue;
    if (dry || namespace.idFromString === undefined) {
      out.push({ holder: lease.holder, action: "would stop" });
      continue;
    }
    try {
      await namespace.get(namespace.idFromString(lease.holder)).stopContainer();
      await byName(budget, "budget", "CONTAINER_BUDGET").release(lease.holder);
      out.push({ holder: lease.holder, action: "stopped" });
    } catch (error) {
      out.push({ holder: lease.holder, action: `stop failed: ${String(error)}` });
    }
  }
  return out;
};
