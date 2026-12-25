// @effect-diagnostics globalDate:off
// Garbage collection, compaction, and scheduling for `@cloudflare/computer`'s (`dofs`) SQLite VFS tables in
// `WorkspaceDO`.
//
// `dofs` stores content-addressed file chunks in `vfs_blobs` + `vfs_blob_bytes`, file manifests in `vfs_manifests`,
// and deletion tombstones in `vfs_changes`. When files are overwritten or deleted (`writeFile`, `unlink`, `rm`, or
// Container pulls such as periodic CLI session SQLite snapshots), `dofs` removes the inode's `vfs_chunks` rows and
// `vfs_nodes` row, but never deletes unreferenced blobs, unreferenced manifests, or historical `vfs_changes` rows.
//
// This module reclaims those orphaned rows safely:
// - Never runs online while a command (`#running > 0`), sync (`#activeSyncs > 0`), active VFS mutation
//   (`#activeFsWrites > 0`), recent `WorkspaceStub` lease (`__getWorkspaceStub()`), or active `_vfs_sync_operations`
//   (`status IN ('capturing', 'pending')`) may be in flight (preventing races with `runPullBlock`, `pullOnceImpl`,
//   `MountIndex.ensureIndexed()`, and streamed writes).
// - Ignores stale `_vfs_sync_operations` rows (`status IN ('failed', 'lost')`, or any row when the Container is
//   stopped) so crashed syncs never wedge compaction permanently.
// - When `minBlobAgeMs > 0`, skips blobs whose `last_seen` is newer than `now - minBlobAgeMs`, protecting in-flight
//   streamed writes.
// - Explicitly deletes from `vfs_blob_bytes` before `vfs_blobs` inside `transactionSync`, never relying on
//   `PRAGMA foreign_keys = ON`.
// - Prunes `vfs_changes` only past the Container's push cursor (or current rev when the Container is stopped) and,
//   for paths inside `REPO_ROOT`, only past any caller-supplied floor (`lastCaptureRev`, oldest `t3flare_git_reads`
//   rev), after `beforePruneChanges` has persisted the read cache's scope revision watermarks.
//
// Bound parameters per SQL statement stay at or below `COMPACT_BATCH_SIZE` (80) to remain under Cloudflare DO
// SQLite's 100-parameter limit.
import { REPO_ROOT } from "@t3flare/workspace-client";

import { currentRevision, pushedThrough } from "./changeLog.ts";
import { CONTAINER_BACKEND } from "./constants.ts";

/** Rows deleted per SQL `IN (…)` batch: under Cloudflare DO SQLite's 100 bound-parameter limit. */
export const COMPACT_BATCH_SIZE = 80;

/**
 * Sanity bound (ADR-0048) guarding Worker CPU and DO request latency per compaction pass: 200 × 80 = 16,000 blobs
 * (~1–8 GiB depending on chunk size), keeping each pass bounded while draining typical bloat in one run.
 */
export const MAX_COMPACT_BATCHES = 200;

/**
 * Minimum age of unreferenced blobs during online compaction or after a recent `WorkspaceStub` lease, in ms:
 * protects in-flight streamed writes (`writeFile` / `copyIn` / WorkerShell) that stage chunks before linking them.
 */
export const ONLINE_BLOB_GRACE_MS = 5 * 60_000;

/** Minimum interval between online (Container-running) VFS compactions in `alarm()`: guards alarm CPU and row reads. */
export const VFS_COMPACT_INTERVAL_MS = 5 * 60_000;

/** Minimum SQLite growth since last compaction before online compaction triggers in `alarm()`: guards quiet Containers. */
export const VFS_COMPACT_MIN_GROWTH_BYTES = 4 * 1024 * 1024;

/** Minimum VFS revision advance before online compaction triggers in `alarm()` even if SQLite pages were reused. */
export const VFS_COMPACT_MIN_REV_DELTA = 100;

/** Minimum SQLite size before an idle wake triggers background compaction: skips tiny or empty Workspaces. */
export const VFS_COMPACT_IDLE_MIN_BYTES = 1024 * 1024;

/** KV key storing the last full-compaction baseline `{ rev, size }` so cold wakes skip already-compacted Workspaces. */
export const VFS_COMPACTED_STATE_KEY = "t3flare:vfs-compacted";

export interface VfsCompactDeps {
  readonly sql: SqlStorage;
  readonly transactionSync: <T>(closure: () => T) => T;
  readonly now?: () => number;
}

export interface VfsCompactOptions {
  /** Whether the Workspace's Container is currently running. When stopped, no live Container relies on old tombstones. */
  readonly containerRunning: boolean;
  /**
   * Minimum age (ms) an unreferenced blob must have (`last_seen <= now - minBlobAgeMs`) before deletion.
   * Use `0` only when no streamed writes or Container syncs can be in flight.
   */
  readonly minBlobAgeMs?: number;
  /** Oldest repo revision still needed for `changedBetween` (e.g., `LAST_CAPTURE_KEY.rev`), if any. */
  readonly keepRepoAfterRev?: number | undefined;
  /** Called immediately before pruning `vfs_changes` so scope revision watermarks are persisted first. */
  readonly beforePruneChanges?: () => void;
  /** Optional override for `MAX_COMPACT_BATCHES` (for tests). */
  readonly maxBatches?: number;
}

export interface VfsCompactResult {
  readonly skipped?: "sync-active" | "no-vfs" | "already-compacted";
  readonly blobsDeleted: number;
  readonly blobBytesFreed: number;
  readonly manifestsDeleted: number;
  readonly changesDeleted: number;
  readonly sizeBefore: number;
  readonly sizeAfter: number;
  /** True when all tables were swept to completion; false if `MAX_COMPACT_BATCHES` stopped a sweep early. */
  readonly complete: boolean;
  /** True when at least one unreferenced blob or manifest was skipped solely because `last_seen > cutoff`. */
  readonly deferred: boolean;
}

const asBytes = (value: ArrayBuffer | Uint8Array): Uint8Array =>
  value instanceof Uint8Array ? value : new Uint8Array(value);

const tableExists = (sql: SqlStorage, name: string): boolean =>
  sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", name).toArray()
    .length > 0;

export const skippedCompactResult = (
  reason: NonNullable<VfsCompactResult["skipped"]>,
  size: number,
): VfsCompactResult => ({
  skipped: reason,
  blobsDeleted: 0,
  blobBytesFreed: 0,
  manifestsDeleted: 0,
  changesDeleted: 0,
  sizeBefore: size,
  sizeAfter: size,
  complete: reason !== "sync-active",
  deferred: false,
});

/**
 * The lowest revision already pushed to every active (non-`'default'`) sync backend when the Container is running;
 * or `currentRevision` when the Container is stopped (a freshly started Container reconciles from rev 0 using live
 * `vfs_nodes` and never needs historical delete tombstones).
 */
const containerSafeChangeRev = (sql: SqlStorage, containerRunning: boolean): number => {
  const current = currentRevision(sql);
  if (!containerRunning) return current;
  const backends = new Set<string>([CONTAINER_BACKEND]);
  for (const row of sql
    .exec<{ backend: string }>(
      "SELECT DISTINCT backend FROM _vfs_push_cursor WHERE k = 'push' AND backend <> 'default'",
    )
    .toArray()) {
    backends.add(row.backend);
  }
  for (const row of sql
    .exec<{ backend: string }>(
      "SELECT DISTINCT backend FROM _vfs_watermark WHERE k = 'pushRev' AND backend <> 'default'",
    )
    .toArray()) {
    backends.add(row.backend);
  }
  let safe = current;
  for (const backend of backends) {
    safe = Math.min(safe, pushedThrough(sql, backend));
  }
  return Math.max(0, safe);
};

/** Oldest revision stored in `t3flare_git_reads`, or undefined when the table is absent or empty. */
const oldestGitReadRev = (sql: SqlStorage): number | undefined => {
  if (!tableExists(sql, "t3flare_git_reads")) return undefined;
  const row = sql.exec<{ rev: number | null }>("SELECT MIN(rev) AS rev FROM t3flare_git_reads").toArray()[0];
  return row?.rev ?? undefined;
};

/**
 * Keyset-paginated sweep of unreferenced rows ordered by `hash` primary key, deleting in batches of
 * `COMPACT_BATCH_SIZE` inside `transactionSync`. Visits each row of `table` at most once.
 */
const sweepByHash = (
  deps: Pick<VfsCompactDeps, "sql" | "transactionSync">,
  spec: {
    readonly table: "vfs_blobs" | "vfs_manifests";
    readonly refCheck: string;
    readonly deleteTables: ReadonlyArray<"vfs_blob_bytes" | "vfs_blobs" | "vfs_manifests">;
    readonly cutoff: number | null;
    readonly maxBatches: number;
  },
): { readonly deleted: number; readonly bytes: number; readonly complete: boolean; readonly deferred: boolean } => {
  const { sql, transactionSync } = deps;
  let deleted = 0;
  let bytes = 0;
  let complete = true;
  let deferred = false;
  let cursor: Uint8Array | null = null;

  for (let batch = 0; batch < spec.maxBatches; batch++) {
    const step = transactionSync(() => {
      const clauses: Array<string> = [];
      const bindings: Array<unknown> = [];
      if (cursor !== null) {
        clauses.push("t.hash > ?");
        bindings.push(cursor);
      }
      clauses.push(`NOT EXISTS (${spec.refCheck})`);
      bindings.push(COMPACT_BATCH_SIZE);

      const rows = sql
        .exec<{ hash: ArrayBuffer; size: number; last_seen: number }>(
          `SELECT t.hash AS hash, t.size AS size, t.last_seen AS last_seen
             FROM ${spec.table} t
            WHERE ${clauses.join(" AND ")}
            ORDER BY t.hash
            LIMIT ?`,
          ...bindings,
        )
        .toArray();
      if (rows.length === 0) {
        return { scanned: 0, deleted: 0, bytes: 0, deferred: false, next: null as Uint8Array | null };
      }

      const matureHashes: Array<Uint8Array> = [];
      let batchBytes = 0;
      let batchDeferred = false;
      for (const row of rows) {
        if (spec.cutoff === null || row.last_seen <= spec.cutoff) {
          matureHashes.push(asBytes(row.hash));
          batchBytes += row.size;
        } else {
          batchDeferred = true;
        }
      }
      if (matureHashes.length > 0) {
        const placeholders = matureHashes.map(() => "?").join(", ");
        for (const target of spec.deleteTables) {
          sql.exec(`DELETE FROM ${target} WHERE hash IN (${placeholders})`, ...matureHashes);
        }
      }
      return {
        scanned: rows.length,
        deleted: matureHashes.length,
        bytes: batchBytes,
        deferred: batchDeferred,
        next: asBytes(rows.at(-1)!.hash),
      };
    });

    deleted += step.deleted;
    bytes += step.bytes;
    if (step.deferred) deferred = true;
    if (step.scanned < COMPACT_BATCH_SIZE) break;
    cursor = step.next;
    if (batch === spec.maxBatches - 1) complete = false;
  }

  return { deleted, bytes, complete, deferred };
};

/**
 * Prunes obsolete `vfs_changes` delete tombstones up to `containerSafe`, keeping repo tombstones past `repoSafe`
 * (and persisting read-cache scope revision watermarks first whenever any tombstone may be deleted).
 */
const pruneChanges = (
  deps: Pick<VfsCompactDeps, "sql" | "transactionSync">,
  options: Pick<VfsCompactOptions, "containerRunning" | "keepRepoAfterRev" | "beforePruneChanges">,
): number => {
  const { sql, transactionSync } = deps;
  if (!tableExists(sql, "vfs_changes")) return 0;
  const containerSafe = containerSafeChangeRev(sql, options.containerRunning);
  if (containerSafe <= 0) return 0;

  // Persist scope revision watermarks before deleting any tombstone so `readCache.revision()` never moves backwards.
  options.beforePruneChanges?.();

  const repoPrefix = `${REPO_ROOT}/`;
  const repoUpper = `${REPO_ROOT}0`;
  const floors = [containerSafe];
  if (options.keepRepoAfterRev !== undefined && options.keepRepoAfterRev >= 0) {
    floors.push(options.keepRepoAfterRev);
  }
  const gitFloor = oldestGitReadRev(sql);
  if (gitFloor !== undefined && gitFloor >= 0) {
    floors.push(gitFloor);
  }
  const repoSafe = Math.max(0, Math.min(...floors));

  return transactionSync(() => {
    const deleted = () => sql.exec<{ n: number }>("SELECT changes() AS n").toArray()[0]?.n ?? 0;
    let removed = 0;
    // a) All tombstones (inside or outside repo) at or below `repoSafe`.
    if (repoSafe > 0) {
      sql.exec("DELETE FROM vfs_changes WHERE rev <= ?", repoSafe);
      removed += deleted();
    }
    if (containerSafe > repoSafe) {
      // b) Tombstones outside `REPO_ROOT` (e.g. `.t3flare/antigravity/*.tmp`, `.t3flare/opencode/*.tmp`,
      //    `/.computer/output/*`) at or below `containerSafe`.
      sql.exec(
        `DELETE FROM vfs_changes
          WHERE rev > ? AND rev <= ?
            AND path <> ?
            AND NOT (path >= ? AND path < ?)`,
        repoSafe,
        containerSafe,
        REPO_ROOT,
        repoPrefix,
        repoUpper,
      );
      removed += deleted();
      // c) Duplicate older tombstones for the same path (e.g. `.git/index.lock` deleted repeatedly)
      //    up to `containerSafe`: every reader only ever inspects the latest tombstone per path.
      sql.exec(
        `DELETE FROM vfs_changes
          WHERE rev <= ?
            AND EXISTS (
              SELECT 1 FROM vfs_changes newer
               WHERE newer.path = vfs_changes.path
                 AND newer.id > vfs_changes.id
            )`,
        containerSafe,
      );
      removed += deleted();
    }
    return removed;
  });
};

/**
 * Reclaims unreferenced `vfs_blob_bytes` / `vfs_blobs`, unreferenced `vfs_manifests`, and obsolete `vfs_changes`
 * rows from `@cloudflare/computer`'s SQLite VFS.
 */
export const compactVfs = (deps: VfsCompactDeps, options: VfsCompactOptions): VfsCompactResult => {
  const { sql } = deps;
  const now = (deps.now ?? (() => Date.now()))();
  const sizeBefore = sql.databaseSize;

  if (!tableExists(sql, "vfs_blobs") || !tableExists(sql, "vfs_chunks")) {
    return skippedCompactResult("no-vfs", sizeBefore);
  }

  // Only an in-flight pull/push while the Container is running can rely on staged blobs; `'failed'` / `'lost'`
  // rows (and any row left behind after a stopped Container) must never wedge compaction.
  if (
    options.containerRunning &&
    tableExists(sql, "_vfs_sync_operations") &&
    sql.exec("SELECT 1 AS active FROM _vfs_sync_operations WHERE status IN ('capturing', 'pending') LIMIT 1").toArray()
      .length > 0
  ) {
    return skippedCompactResult("sync-active", sizeBefore);
  }

  const minBlobAgeMs = Math.max(0, options.minBlobAgeMs ?? 0);
  const cutoff = minBlobAgeMs > 0 ? now - minBlobAgeMs : null;
  const maxBatches = Math.max(1, options.maxBatches ?? MAX_COMPACT_BATCHES);

  // 1. Keyset-paginated sweep of unreferenced `vfs_blobs` + `vfs_blob_bytes`.
  const blobs = sweepByHash(deps, {
    table: "vfs_blobs",
    refCheck: "SELECT 1 FROM vfs_chunks c WHERE c.hash = t.hash",
    deleteTables: ["vfs_blob_bytes", "vfs_blobs"],
    cutoff,
    maxBatches,
  });

  // 2. Keyset-paginated sweep of unreferenced `vfs_manifests`.
  const manifests =
    tableExists(sql, "vfs_manifests") && tableExists(sql, "vfs_nodes")
      ? sweepByHash(deps, {
          table: "vfs_manifests",
          refCheck: "SELECT 1 FROM vfs_nodes n WHERE n.manifest_hash = t.hash",
          deleteTables: ["vfs_manifests"],
          cutoff,
          maxBatches,
        })
      : { deleted: 0, bytes: 0, complete: true, deferred: false };

  // 3. Prune obsolete `vfs_changes` delete tombstones.
  const changesDeleted = pruneChanges(deps, options);

  return {
    blobsDeleted: blobs.deleted,
    blobBytesFreed: blobs.bytes,
    manifestsDeleted: manifests.deleted,
    changesDeleted,
    sizeBefore,
    sizeAfter: sql.databaseSize,
    complete: blobs.complete && manifests.complete,
    deferred: blobs.deferred || manifests.deferred,
  };
};

interface CompactedBaseline {
  readonly rev: number;
  readonly size: number;
}

interface OnlineBaseline extends CompactedBaseline {
  /**
   * True once a complete online pass ran at `rev` with no unreferenced blobs or manifests deferred by
   * `ONLINE_BLOB_GRACE_MS` (or ran with zero grace, or after the grace window elapsed at unchanged `rev`),
   * so no further online scan is needed while `rev` stays unchanged.
   */
  readonly drained: boolean;
}

const parseBaseline = (raw: unknown): CompactedBaseline | undefined => {
  if (
    typeof raw === "object" &&
    raw !== null &&
    "rev" in raw &&
    typeof raw.rev === "number" &&
    "size" in raw &&
    typeof raw.size === "number"
  ) {
    return { rev: raw.rev, size: raw.size };
  }
  return undefined;
};

export interface VfsCompactorDeps {
  readonly sql: SqlStorage;
  readonly kv: SyncKvStorage;
  readonly transactionSync: <T>(closure: () => T) => T;
  readonly waitUntil: (promise: Promise<unknown>) => void;
  readonly workspaceId: () => string | null;
  readonly eligible: () => boolean;
  readonly containerRunning: () => boolean;
  readonly commandsRunning: () => number;
  readonly lastCaptureRev: () => number | undefined;
  readonly persistScopeRevisions: () => void;
  readonly sweepTempFiles: () => Promise<void>;
  readonly now?: () => number;
  readonly log?: (event: Record<string, unknown>) => void;
  /** Optional override for `MAX_COMPACT_BATCHES` (for tests). */
  readonly maxBatches?: number;
}

/**
 * Coordinates safe VFS compaction across `WorkspaceDO`'s lifecycle (Container stop, throttled online alarms,
 * one-shot idle wake catch-up, and explicit `compact()` RPCs) while guarding against concurrent syncs and writes.
 */
export class VfsCompactor {
  readonly #deps: VfsCompactorDeps;
  readonly #now: () => number;
  #activeFsWrites = 0;
  #activeSyncs = 0;
  #lastStubAt = 0;
  #compactedAt = 0;
  /** Completed zero-grace compaction watermark (persisted in KV); never stamped by grace-filtered or partial runs. */
  #fullBaseline: CompactedBaseline | undefined;
  /** In-memory throttle watermark for online (`alarm()`) passes; split from `#fullBaseline` so partial/grace passes retry cleanly. */
  #onlineBaseline: OnlineBaseline | undefined;
  #idleScheduled = false;
  #idleRetryAfter = 0;

  constructor(deps: VfsCompactorDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? (() => Date.now());
  }

  /** Tracks an async/streamed VFS write so compaction never sweeps staged chunks. */
  async trackFsWrite<T>(fn: () => Promise<T>): Promise<T> {
    this.#activeFsWrites++;
    try {
      return await fn();
    } finally {
      this.#activeFsWrites--;
    }
  }

  /** Tracks an active `pull`/`push` sync so compaction never races with `hasObjects` -> `applyChanges`. */
  async trackSync<T>(fn: () => Promise<T>): Promise<T> {
    this.#activeSyncs++;
    try {
      return await fn();
    } finally {
      this.#activeSyncs--;
    }
  }

  /** Records that a `WorkspaceStub` was handed out (e.g., to `SessionDO`), preventing zero-grace/online races. */
  noteStubIssued(): void {
    this.#lastStubAt = this.#now();
  }

  /** Resets in-memory scheduling state when a purged Workspace is revived in the same isolate. */
  reset(): void {
    this.#compactedAt = 0;
    this.#fullBaseline = undefined;
    this.#onlineBaseline = undefined;
    this.#idleScheduled = false;
    this.#idleRetryAfter = 0;
  }

  #readFullBaseline(): CompactedBaseline | undefined {
    this.#fullBaseline ??= parseBaseline(this.#deps.kv.get(VFS_COMPACTED_STATE_KEY));
    return this.#fullBaseline;
  }

  #tryCurrentRevision(): number | undefined {
    try {
      return currentRevision(this.#deps.sql);
    } catch {
      return undefined;
    }
  }

  #hasActiveWork(): boolean {
    return this.#deps.commandsRunning() > 0 || this.#activeSyncs > 0 || this.#activeFsWrites > 0;
  }

  #stubLeaseActive(now: number): boolean {
    return this.#lastStubAt > 0 && now - this.#lastStubAt < ONLINE_BLOB_GRACE_MS;
  }

  #isBusy(now: number): boolean {
    return this.#hasActiveWork() || this.#stubLeaseActive(now);
  }

  #canIdleRun(): boolean {
    return this.#deps.eligible() && !this.#deps.containerRunning() && !this.#hasActiveWork();
  }

  #canZeroGrace(now: number): boolean {
    return !this.#deps.containerRunning() && !this.#isBusy(now);
  }

  #run(minBlobAgeMs: number): VfsCompactResult {
    const size = this.#deps.sql.databaseSize;
    if (!this.#deps.eligible()) return skippedCompactResult("no-vfs", size);
    const result = compactVfs(
      {
        sql: this.#deps.sql,
        transactionSync: this.#deps.transactionSync,
        now: this.#now,
      },
      {
        containerRunning: this.#deps.containerRunning(),
        minBlobAgeMs,
        keepRepoAfterRev: this.#deps.lastCaptureRev(),
        beforePruneChanges: this.#deps.persistScopeRevisions,
        ...(this.#deps.maxBatches === undefined ? {} : { maxBatches: this.#deps.maxBatches }),
      },
    );
    if (result.skipped === undefined) {
      const now = this.#now();
      const rev = currentRevision(this.#deps.sql);
      const prevOnline = this.#onlineBaseline;
      const prevCompactedAt = this.#compactedAt;
      this.#compactedAt = now;
      if (result.complete) {
        const drained =
          minBlobAgeMs === 0 ||
          !result.deferred ||
          (prevOnline !== undefined && prevOnline.rev === rev && now - prevCompactedAt >= ONLINE_BLOB_GRACE_MS);
        this.#onlineBaseline = { rev, size: result.sizeAfter, drained };
        if (minBlobAgeMs === 0) {
          this.#fullBaseline = { rev, size: result.sizeAfter };
          this.#deps.kv.put(VFS_COMPACTED_STATE_KEY, this.#fullBaseline);
        }
      }
      if (result.blobsDeleted > 0 || result.manifestsDeleted > 0 || result.changesDeleted > 0) {
        this.#deps.log?.({
          t3flare: "vfs-compact",
          workspace: this.#deps.workspaceId(),
          blobsDeleted: result.blobsDeleted,
          blobBytesFreed: result.blobBytesFreed,
          manifestsDeleted: result.manifestsDeleted,
          changesDeleted: result.changesDeleted,
          sizeBefore: result.sizeBefore,
          sizeAfter: result.sizeAfter,
          complete: result.complete,
        });
      }
    }
    return result;
  }

  /** Runs after `stopContainer()` destroys the Container: sweeps expired temp files, then compacts dead blobs. */
  async onContainerStopped(): Promise<void> {
    if (!this.#canIdleRun()) return;
    await this.#deps.sweepTempFiles().catch(() => undefined);
    // Re-check after `await`: a concurrent command may have restarted the Container or started a sync/write.
    if (!this.#canIdleRun()) return;
    const now = this.#now();
    this.#run(this.#canZeroGrace(now) ? 0 : ONLINE_BLOB_GRACE_MS);
  }

  /**
   * Throttled online compaction from `alarm()` while the Container runs. Skips whenever any command, sync, active
   * write, or recent `WorkspaceStub` lease could be in flight, and skips unchanged VFS revisions on cold wake.
   */
  maybeCompactOnline(): void {
    if (!this.#deps.eligible()) return;
    const now = this.#now();
    if (now - this.#compactedAt < VFS_COMPACT_INTERVAL_MS) return;
    if (this.#isBusy(now)) return;
    const rev = this.#tryCurrentRevision();
    if (rev === undefined) return;
    const full = this.#readFullBaseline();
    if (full !== undefined && rev === full.rev) return;
    const online = this.#onlineBaseline;
    if (online !== undefined && !online.drained) {
      // Follow-up pass once `VFS_COMPACT_INTERVAL_MS` (= `ONLINE_BLOB_GRACE_MS`) elapsed after a grace-filtered pass:
      // drains blobs that were too young on the prior run even if a small write bumped `rev` in the meantime.
    } else if (online !== undefined && online.rev === rev) {
      return;
    } else {
      const anchor = online ?? full;
      const size = this.#deps.sql.databaseSize;
      const grew =
        anchor !== undefined && anchor.size > 0
          ? size - anchor.size >= VFS_COMPACT_MIN_GROWTH_BYTES
          : size >= VFS_COMPACT_MIN_GROWTH_BYTES;
      const advanced = rev - (anchor?.rev ?? 0) >= VFS_COMPACT_MIN_REV_DELTA;
      if (!grew && !advanced) return;
    }
    this.#run(ONLINE_BLOB_GRACE_MS);
  }

  /**
   * Non-blocking idle catch-up scheduled once per wake for stopped Workspaces with uncompacted revisions, so
   * existing bloated objects reclaim dead blobs without waiting for a Container start/stop.
   */
  maybeCompactIdle(): void {
    const now = this.#now();
    if (this.#idleScheduled || now < this.#idleRetryAfter || !this.#canIdleRun()) {
      return;
    }
    if (this.#deps.sql.databaseSize < VFS_COMPACT_IDLE_MIN_BYTES) return;
    const rev = this.#tryCurrentRevision();
    if (rev === undefined) return;
    const full = this.#readFullBaseline();
    if (full !== undefined && full.rev === rev) {
      this.#idleScheduled = true;
      return;
    }
    this.#idleScheduled = true;
    this.#deps.waitUntil(
      (async () => {
        try {
          if (!this.#canIdleRun()) {
            this.#idleScheduled = false;
            return;
          }
          await this.#deps.sweepTempFiles().catch(() => undefined);
          if (!this.#canIdleRun()) {
            this.#idleScheduled = false;
            return;
          }
          const runNow = this.#now();
          const minAge = this.#canZeroGrace(runNow) ? 0 : ONLINE_BLOB_GRACE_MS;
          const result = this.#run(minAge);
          if (result.skipped === "sync-active" || !result.complete) {
            this.#idleScheduled = false;
            this.#idleRetryAfter = 0;
          } else if (minAge > 0) {
            this.#idleScheduled = false;
            this.#idleRetryAfter = this.#stubLeaseActive(runNow)
              ? this.#lastStubAt + ONLINE_BLOB_GRACE_MS
              : runNow + ONLINE_BLOB_GRACE_MS;
          }
        } catch {
          this.#idleScheduled = false;
        }
      })(),
    );
  }

  /** Explicit compaction (called by Sweep on tombstones and tests); skips already-compacted idle Workspaces unless `force`. */
  async compactNow(options?: { readonly force?: boolean }): Promise<VfsCompactResult> {
    if (!this.#deps.eligible()) return skippedCompactResult("no-vfs", this.#deps.sql.databaseSize);
    if (this.#hasActiveWork() || (this.#deps.containerRunning() && this.#stubLeaseActive(this.#now()))) {
      return skippedCompactResult("sync-active", this.#deps.sql.databaseSize);
    }
    if (!this.#deps.containerRunning()) {
      await this.#deps.sweepTempFiles().catch(() => undefined);
    }
    const now = this.#now();
    if (this.#hasActiveWork() || (this.#deps.containerRunning() && this.#stubLeaseActive(now))) {
      return skippedCompactResult("sync-active", this.#deps.sql.databaseSize);
    }
    const rev = this.#tryCurrentRevision();
    if (rev === undefined) return skippedCompactResult("no-vfs", this.#deps.sql.databaseSize);
    const full = this.#readFullBaseline();
    if (options?.force !== true && !this.#deps.containerRunning() && full !== undefined && full.rev === rev) {
      return skippedCompactResult("already-compacted", this.#deps.sql.databaseSize);
    }
    return this.#run(this.#canZeroGrace(now) ? 0 : ONLINE_BLOB_GRACE_MS);
  }
}
