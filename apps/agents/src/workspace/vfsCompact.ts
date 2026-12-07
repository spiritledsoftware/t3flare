// @effect-diagnostics globalDate:off
// Garbage collection and compaction for `@cloudflare/computer`'s (`dofs`) SQLite VFS tables in `WorkspaceDO`.
//
// `dofs` stores content-addressed file chunks in `vfs_blobs` + `vfs_blob_bytes`, file manifests in `vfs_manifests`,
// and deletion tombstones in `vfs_changes`. When files are overwritten or deleted (`writeFile`, `unlink`, `rm`, or
// Container pulls such as periodic CLI session SQLite snapshots), `dofs` removes the inode's `vfs_chunks` rows and
// `vfs_nodes` row, but never deletes unreferenced blobs, unreferenced manifests, or historical `vfs_changes` rows.
//
// This module reclaims those orphaned rows safely:
// - Never runs while `_vfs_sync_operations` has an active push/pull operation (a pull stages blobs before linking them).
// - When `minBlobAgeMs > 0` (periodic compaction while the Container or streamed writes may be active), skips blobs
//   whose `last_seen` is newer than `now - minBlobAgeMs`, protecting in-flight streamed writes.
// - Explicitly deletes from `vfs_blob_bytes` before `vfs_blobs` inside `transactionSync`, never relying on
//   `PRAGMA foreign_keys = ON`.
// - Prunes `vfs_changes` only past the Container's push cursor (or current rev when the Container is stopped) and,
//   for paths inside `repoRoot`, only past any caller-supplied floor (`lastCaptureRev`, oldest `t3flare_git_reads` rev),
//   after `beforePruneChanges` has persisted the read cache's scope revision watermarks.
//
// Bound parameters per SQL statement stay at or below `BATCH_SIZE` (80) to remain under Cloudflare DO SQLite's
// 100-parameter limit.
import { REPO_ROOT } from "@t3flare/workspace-client";

import { currentRevision, pushedThrough } from "./changeLog.ts";
import { CONTAINER_BACKEND } from "./constants.ts";

/** Rows deleted per SQL `IN (…)` batch: under Cloudflare DO SQLite's 100 bound-parameter limit. */
export const COMPACT_BATCH_SIZE = 80;

/**
 * Default maximum batches per table per compaction pass: 200 × 80 = 16,000 blobs (~1 GiB of 64 KiB chunks),
 * keeping each pass bounded while draining typical bloat in one run.
 */
export const DEFAULT_MAX_BATCHES = 200;

/**
 * Minimum age of unreferenced blobs during online (Container-running) compaction, in ms: protects in-flight
 * streamed writes (`writeFile` / `copyIn`) that stage chunks with `last_seen = Date.now()` before linking them.
 */
export const ONLINE_BLOB_GRACE_MS = 5 * 60_000;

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
   * Use `0` only when no streamed writes are in flight (e.g., idle/stopped Container with `#activeFsWrites === 0`).
   */
  readonly minBlobAgeMs?: number;
  /** Oldest repo revision still needed for `changedBetween` (e.g., `LAST_CAPTURE_KEY.rev`), if any. */
  readonly keepRepoAfterRev?: number | undefined;
  /** Called immediately before pruning `vfs_changes` so scope revision watermarks are persisted first. */
  readonly beforePruneChanges?: () => void;
  /** Maximum keyset batches per table in this pass (default `DEFAULT_MAX_BATCHES`). */
  readonly maxBatches?: number;
  /** Repo path prefix whose tombstones honor `keepRepoAfterRev` (default `REPO_ROOT`). */
  readonly repoRoot?: string;
}

export interface VfsCompactResult {
  readonly skipped?: "sync-active" | "no-vfs";
  readonly blobsDeleted: number;
  readonly blobBytesFreed: number;
  readonly manifestsDeleted: number;
  readonly changesDeleted: number;
  readonly sizeBefore: number;
  readonly sizeAfter: number;
  /** True when all tables were swept to completion; false if `maxBatches` stopped a sweep early. */
  readonly complete: boolean;
}

const asBytes = (value: ArrayBuffer | Uint8Array): Uint8Array =>
  value instanceof Uint8Array ? value : new Uint8Array(value);

const tableExists = (sql: SqlStorage, name: string): boolean =>
  sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", name).toArray()
    .length > 0;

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
 * Reclaims unreferenced `vfs_blob_bytes` / `vfs_blobs`, unreferenced `vfs_manifests`, and obsolete `vfs_changes`
 * rows from `@cloudflare/computer`'s SQLite VFS.
 */
export const compactVfs = (deps: VfsCompactDeps, options: VfsCompactOptions): VfsCompactResult => {
  const { sql, transactionSync } = deps;
  const now = (deps.now ?? (() => Date.now()))();
  const sizeBefore = sql.databaseSize;

  if (!tableExists(sql, "vfs_blobs") || !tableExists(sql, "vfs_chunks")) {
    return {
      skipped: "no-vfs",
      blobsDeleted: 0,
      blobBytesFreed: 0,
      manifestsDeleted: 0,
      changesDeleted: 0,
      sizeBefore,
      sizeAfter: sizeBefore,
      complete: true,
    };
  }

  // Never delete staged blobs or tombstones while a dofs pull/push operation is active.
  if (
    tableExists(sql, "_vfs_sync_operations") &&
    sql.exec("SELECT 1 AS active FROM _vfs_sync_operations LIMIT 1").toArray().length > 0
  ) {
    return {
      skipped: "sync-active",
      blobsDeleted: 0,
      blobBytesFreed: 0,
      manifestsDeleted: 0,
      changesDeleted: 0,
      sizeBefore,
      sizeAfter: sizeBefore,
      complete: false,
    };
  }

  const maxBatches = Math.max(1, options.maxBatches ?? DEFAULT_MAX_BATCHES);
  const minBlobAgeMs = Math.max(0, options.minBlobAgeMs ?? 0);
  const cutoff = minBlobAgeMs > 0 ? now - minBlobAgeMs : null;

  let blobsDeleted = 0;
  let blobBytesFreed = 0;
  let blobsComplete = true;

  // 1. Keyset-paginated sweep of unreferenced `vfs_blobs` + `vfs_blob_bytes`.
  //    Each row of `vfs_blobs` is visited at most once in primary-key (`hash`) order.
  let blobCursor: Uint8Array | null = null;
  for (let batch = 0; batch < maxBatches; batch++) {
    const step = transactionSync(() => {
      const rows =
        blobCursor === null
          ? cutoff === null
            ? sql
                .exec<{ hash: ArrayBuffer; size: number }>(
                  `SELECT b.hash AS hash, b.size AS size
                     FROM vfs_blobs b
                    WHERE NOT EXISTS (SELECT 1 FROM vfs_chunks c WHERE c.hash = b.hash)
                    ORDER BY b.hash
                    LIMIT ?`,
                  COMPACT_BATCH_SIZE,
                )
                .toArray()
            : sql
                .exec<{ hash: ArrayBuffer; size: number }>(
                  `SELECT b.hash AS hash, b.size AS size
                     FROM vfs_blobs b
                    WHERE b.last_seen <= ?
                      AND NOT EXISTS (SELECT 1 FROM vfs_chunks c WHERE c.hash = b.hash)
                    ORDER BY b.hash
                    LIMIT ?`,
                  cutoff,
                  COMPACT_BATCH_SIZE,
                )
                .toArray()
          : cutoff === null
            ? sql
                .exec<{ hash: ArrayBuffer; size: number }>(
                  `SELECT b.hash AS hash, b.size AS size
                     FROM vfs_blobs b
                    WHERE b.hash > ?
                      AND NOT EXISTS (SELECT 1 FROM vfs_chunks c WHERE c.hash = b.hash)
                    ORDER BY b.hash
                    LIMIT ?`,
                  blobCursor,
                  COMPACT_BATCH_SIZE,
                )
                .toArray()
            : sql
                .exec<{ hash: ArrayBuffer; size: number }>(
                  `SELECT b.hash AS hash, b.size AS size
                     FROM vfs_blobs b
                    WHERE b.hash > ?
                      AND b.last_seen <= ?
                      AND NOT EXISTS (SELECT 1 FROM vfs_chunks c WHERE c.hash = b.hash)
                    ORDER BY b.hash
                    LIMIT ?`,
                  blobCursor,
                  cutoff,
                  COMPACT_BATCH_SIZE,
                )
                .toArray();
      if (rows.length === 0) return { count: 0, bytes: 0, next: null as Uint8Array | null };
      const hashes = rows.map((row) => asBytes(row.hash));
      const placeholders = hashes.map(() => "?").join(", ");
      sql.exec(`DELETE FROM vfs_blob_bytes WHERE hash IN (${placeholders})`, ...hashes);
      sql.exec(`DELETE FROM vfs_blobs WHERE hash IN (${placeholders})`, ...hashes);
      let bytes = 0;
      for (const row of rows) bytes += row.size;
      return { count: rows.length, bytes, next: hashes.at(-1) ?? null };
    });
    blobsDeleted += step.count;
    blobBytesFreed += step.bytes;
    if (step.count < COMPACT_BATCH_SIZE) break;
    blobCursor = step.next;
    if (batch === maxBatches - 1) blobsComplete = false;
  }

  // 2. Keyset-paginated sweep of unreferenced `vfs_manifests`.
  let manifestsDeleted = 0;
  let manifestsComplete = true;
  if (tableExists(sql, "vfs_manifests") && tableExists(sql, "vfs_nodes")) {
    let manifestCursor: Uint8Array | null = null;
    for (let batch = 0; batch < maxBatches; batch++) {
      const step = transactionSync(() => {
        const rows =
          manifestCursor === null
            ? cutoff === null
              ? sql
                  .exec<{ hash: ArrayBuffer }>(
                    `SELECT m.hash AS hash
                       FROM vfs_manifests m
                      WHERE NOT EXISTS (SELECT 1 FROM vfs_nodes n WHERE n.manifest_hash = m.hash)
                      ORDER BY m.hash
                      LIMIT ?`,
                    COMPACT_BATCH_SIZE,
                  )
                  .toArray()
              : sql
                  .exec<{ hash: ArrayBuffer }>(
                    `SELECT m.hash AS hash
                       FROM vfs_manifests m
                      WHERE m.last_seen <= ?
                        AND NOT EXISTS (SELECT 1 FROM vfs_nodes n WHERE n.manifest_hash = m.hash)
                      ORDER BY m.hash
                      LIMIT ?`,
                    cutoff,
                    COMPACT_BATCH_SIZE,
                  )
                  .toArray()
            : cutoff === null
              ? sql
                  .exec<{ hash: ArrayBuffer }>(
                    `SELECT m.hash AS hash
                       FROM vfs_manifests m
                      WHERE m.hash > ?
                        AND NOT EXISTS (SELECT 1 FROM vfs_nodes n WHERE n.manifest_hash = m.hash)
                      ORDER BY m.hash
                      LIMIT ?`,
                    manifestCursor,
                    COMPACT_BATCH_SIZE,
                  )
                  .toArray()
              : sql
                  .exec<{ hash: ArrayBuffer }>(
                    `SELECT m.hash AS hash
                       FROM vfs_manifests m
                      WHERE m.hash > ?
                        AND m.last_seen <= ?
                        AND NOT EXISTS (SELECT 1 FROM vfs_nodes n WHERE n.manifest_hash = m.hash)
                      ORDER BY m.hash
                      LIMIT ?`,
                    manifestCursor,
                    cutoff,
                    COMPACT_BATCH_SIZE,
                  )
                  .toArray();
        if (rows.length === 0) return { count: 0, next: null as Uint8Array | null };
        const hashes = rows.map((row) => asBytes(row.hash));
        const placeholders = hashes.map(() => "?").join(", ");
        sql.exec(`DELETE FROM vfs_manifests WHERE hash IN (${placeholders})`, ...hashes);
        return { count: rows.length, next: hashes.at(-1) ?? null };
      });
      manifestsDeleted += step.count;
      if (step.count < COMPACT_BATCH_SIZE) break;
      manifestCursor = step.next;
      if (batch === maxBatches - 1) manifestsComplete = false;
    }
  }

  // 3. Prune obsolete `vfs_changes` delete tombstones.
  let changesDeleted = 0;
  if (tableExists(sql, "vfs_changes")) {
    // Persist scope revision watermarks before deleting any tombstone so `readCache.revision()` never moves backwards.
    options.beforePruneChanges?.();
    const containerSafe = containerSafeChangeRev(sql, options.containerRunning);
    if (containerSafe > 0) {
      const repoRoot = options.repoRoot ?? REPO_ROOT;
      const repoPrefix = `${repoRoot}/`;
      const repoUpper = `${repoRoot}0`;
      const floors = [containerSafe];
      if (options.keepRepoAfterRev !== undefined && options.keepRepoAfterRev >= 0) {
        floors.push(options.keepRepoAfterRev);
      }
      const gitFloor = oldestGitReadRev(sql);
      if (gitFloor !== undefined && gitFloor >= 0) {
        floors.push(gitFloor);
      }
      const repoSafe = Math.max(0, Math.min(...floors));

      changesDeleted = transactionSync(() => {
        const deleted = () => sql.exec<{ n: number }>("SELECT changes() AS n").toArray()[0]?.n ?? 0;
        let removed = 0;
        // a) All tombstones (inside or outside repo) at or below `repoSafe`.
        if (repoSafe > 0) {
          sql.exec("DELETE FROM vfs_changes WHERE rev <= ?", repoSafe);
          removed += deleted();
        }
        // b) Tombstones outside `repoRoot` (e.g. `.t3flare/antigravity/*.tmp`, `.t3flare/opencode/*.tmp`,
        //    `/.computer/output/*`) at or below `containerSafe`.
        if (containerSafe > repoSafe) {
          sql.exec(
            `DELETE FROM vfs_changes
              WHERE rev > ? AND rev <= ?
                AND path <> ?
                AND NOT (path >= ? AND path < ?)`,
            repoSafe,
            containerSafe,
            repoRoot,
            repoPrefix,
            repoUpper,
          );
          removed += deleted();
        }
        // c) Duplicate older tombstones for the same path (e.g. `.git/index.lock` deleted repeatedly)
        //    up to `containerSafe`: every reader only ever inspects the latest tombstone per path.
        if (containerSafe > repoSafe) {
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
    }
  }

  return {
    blobsDeleted,
    blobBytesFreed,
    manifestsDeleted,
    changesDeleted,
    sizeBefore,
    sizeAfter: sql.databaseSize,
    complete: blobsComplete && manifestsComplete,
  };
};
