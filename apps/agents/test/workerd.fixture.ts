// The workerd test Worker: the agents Worker's Durable Objects that need no Container or Worker Loader, and a probe of
// computer's VFS tables.
import { Workspace, type BackendHandle, type WorkspaceBackend } from "@cloudflare/computer";
import { DurableObject } from "cloudflare:workers";

import { ContainerBudget } from "../src/budget.ts";
import { SKILLS_MOUNT_ROOT, type SkillSet } from "@t3flare/skills";
import { REPO_ROOT } from "@t3flare/workspace-client";

import { scrollbackStore } from "../src/workspace/agentScrollback.ts";
import { advanceFetchCursor, fetchedThrough, repoFileSizes } from "../src/workspace/changeLog.ts";
import { CONTAINER_BACKEND } from "../src/workspace/constants.ts";
import { fileOps } from "../src/workspace/files.ts";
import { keepPrimed, primeArgvs, primeReadsFor } from "../src/workspace/gitDirReads.ts";
import { keptFor } from "../src/workspace/gitOutput.ts";
import { readCache, readKey, type RevisionScope } from "../src/workspace/readCache.ts";
import { mountWithFallback, skillSetMount, skillSetStore } from "../src/workspace/skillSet.ts";
import {
  compactVfs,
  VfsCompactor,
  type VfsCompactOptions,
  type VfsCompactResult,
} from "../src/workspace/vfsCompact.ts";

import { WorkspaceDO, type WorkspaceEnv } from "../src/workspace/WorkspaceDO.ts";

export { ContainerBudget, WorkspaceDO };

/** A ContainerBudget on a clock that only `advance` moves, so lease timing never depends on how loaded the machine is. */
export class FakeClockContainerBudget extends ContainerBudget {
  #clock = 1_000_000;
  protected override readonly now = () => this.#clock;

  advance(ms: number): void {
    this.#clock += ms;
  }
}

/** The fake-clock budget as a deploy runs it: no `T3FLARE_MAX_CONTAINERS`, so the budget carried with a request judges it. */
export class SettingContainerBudget extends FakeClockContainerBudget {
  protected override readonly maxOverride = () => undefined;
}

export default { fetch: () => new Response("t3flare agents test worker") };

type CopiedBack = { readonly equal: boolean; readonly size: number };

/** Whether the file at `path` reads back as `source`, byte for byte, and its size; or the read's error. */
const readBack = async (
  ops: ReturnType<typeof fileOps>,
  path: string,
  source: Uint8Array,
): Promise<CopiedBack | { error: string }> => {
  const read = await ops.read(path);
  if (!("ok" in read)) return { error: read.message };
  const back = read.ok;
  return {
    equal: back.byteLength === source.byteLength && back.every((byte, i) => byte === source[i]),
    size: back.byteLength,
  };
};

/** A computer Workspace with no backends, over this object's SQLite: the VFS tables as the Workspace DO has them. */
export class VfsProbe extends DurableObject {
  readonly #workspace = new Workspace({ storage: this.ctx.storage, backends: [] });

  async write(path: string, bytes: number): Promise<void> {
    await this.#workspace.ready();
    await this.#workspace.fs.mkdir(path.slice(0, path.lastIndexOf("/")), { recursive: true });
    await this.#workspace.fs.writeFile(path, new Uint8Array(bytes).fill(7));
  }

  async remove(path: string): Promise<void> {
    await this.#workspace.ready();
    await this.#workspace.fs.rm(path);
  }

  async symlink(target: string, path: string): Promise<void> {
    await this.#workspace.ready();
    await this.#workspace.fs.mkdir(path.slice(0, path.lastIndexOf("/")), { recursive: true });
    await this.#workspace.fs.symlink(target, path);
  }

  async sizes(dir: string): Promise<{ largest: number; worktreeBytes: number }> {
    await this.#workspace.ready();
    return repoFileSizes(this.ctx.storage.sql, dir);
  }

  /**
   * Writes `source` to `to` through `fileOps.write`'s append path in `chunkBytes` chunks: the first written, every later
   * one appended. Whether the file read back equals `source` byte for byte, or the first error.
   */
  async copy(to: string, source: Uint8Array, chunkBytes: number): Promise<CopiedBack | { error: string }> {
    await this.#workspace.ready();
    const ops = fileOps(this.#workspace);
    for (let offset = 0; offset < source.byteLength; offset += chunkBytes) {
      const wrote = await ops.write(to, source.subarray(offset, offset + chunkBytes), { append: offset > 0 });
      if (!("ok" in wrote)) return { error: wrote.message };
    }
    return readBack(ops, to, source);
  }

  /**
   * Copies `source` to `to` through `fileOps.copyIn`, as the Workspace DO's `#copyFrom` does, its chunks read from
   * `source`; a chunk read at offset `failAt` answers an error. The error, or whether the file read back equals `source`
   * byte for byte.
   */
  async copyIn(
    to: string,
    source: Uint8Array,
    chunkBytes: number,
    failAt?: number,
  ): Promise<CopiedBack | { error: string }> {
    await this.#workspace.ready();
    const ops = fileOps(this.#workspace);
    const error = await ops.copyIn(to, chunkBytes, async (offset, length) => {
      if (offset === failAt) return { error: `no chunk at ${offset}` };
      const bytes = source.slice(offset, offset + length);
      return { bytes, done: bytes.byteLength < length };
    });
    if (error !== undefined) return { error };
    return readBack(ops, to, source);
  }

  async exists(path: string): Promise<boolean> {
    await this.#workspace.ready();
    return "ok" in (await fileOps(this.#workspace).stat(path));
  }

  /**
   * Keeps a git read whose stdout is `char` repeated `count` times in the read cache over this object's SQLite, as the
   * Workspace DO's `git()` does after a passive read: whether the put threw, and whether the same read then hits.
   */
  /**
   * SPI-1360: `others` of t3's own reads kept, then a prime of `refs` into a read cache that keeps `kept` answers. Which
   * primed reads and how many of t3's survive.
   */
  async primeKeeps(
    kept: number,
    others: number,
    refs: ReadonlyArray<string>,
  ): Promise<{ readonly primed: ReadonlyArray<readonly [string, boolean]>; readonly othersLeft: number }> {
    const cache = readCache(this.ctx.storage.sql, () => kept);
    const answer = { exitCode: 0, stdout: "", stderr: "" };
    for (let at = 0; at < others; at++) cache.put(`t3-read-${at}`, 1, answer);
    // t3's reads were made before the prime: an older `used_at`.
    await scheduler.wait(5);
    const argvs = primeArgvs(refs, primeReadsFor(kept));
    await keepPrimed(
      (key, rev, value) => cache.put(key, rev, value),
      argvs.map((argv) => ({ argv, exitCode: 0, stdout: argv.join(" ") })),
      1,
    );
    const primed: Array<readonly [string, boolean]> = [];
    // Kept, and whole (SPI-1375): each serves t3's read at its default cap of 1 MB (`keptFor`).
    for (const argv of argvs) {
      const last = cache.last(await readKey({ argv, cwd: REPO_ROOT }));
      primed.push([argv.join(" "), last !== undefined && keptFor(last.answer, 1_000_000) !== undefined]);
    }
    let othersLeft = 0;
    for (let at = 0; at < others; at++) if (cache.last(`t3-read-${at}`) !== undefined) othersLeft++;
    return { primed, othersLeft };
  }

  async cacheRead(count: number, char = "x"): Promise<{ readonly threw: string | null; readonly cached: boolean }> {
    const cache = readCache(this.ctx.storage.sql, () => 500);
    const answer = { exitCode: 0, stdout: char.repeat(count), stderr: "" };
    let threw: string | null = null;
    try {
      cache.put("k", 1, answer);
    } catch (error) {
      threw = String(error);
    }
    return { threw, cached: cache.get("k", 1)?.stdout === answer.stdout };
  }

  /**
   * An agent Terminal's scrollback (SPI-1397): a batch of short lines just under `FLUSH_BYTES`, then one line of
   * `lineChars` of `char` (a row of its own), read back from this object's SQLite; what threw, and whether the long line
   * came back as stored.
   */
  async scrollbackRow(
    lineChars: number,
    char = "x",
  ): Promise<{ readonly threw: string | null; readonly length: number | null }> {
    const scrollback = scrollbackStore(this.ctx.storage.sql).open("probe");
    let threw: string | null = null;
    try {
      for (let line = 0; line < 799; line++) scrollback.append(line, "y".repeat(80));
      scrollback.append(799, char.repeat(lineChars));
      scrollback.append(800, "after");
    } catch (error) {
      threw = String(error);
    }
    const read = threw === null ? scrollback.read(799, 801) : [];
    return { threw, length: read[1] === "after" ? (read[0]?.length ?? null) : null };
  }

  async writeText(path: string, data: string, append: boolean): Promise<string> {
    await this.#workspace.ready();
    const ops = fileOps(this.#workspace);
    const wrote = await ops.write(path, data, { append });
    if (!("ok" in wrote)) return wrote.message;
    const read = await ops.read(path);
    return "ok" in read ? new TextDecoder().decode(read.ok) : read.message;
  }

  async writeBytes(path: string, bytes: Uint8Array): Promise<void> {
    await this.#workspace.ready();
    await this.#workspace.fs.mkdir(path.slice(0, path.lastIndexOf("/")), { recursive: true });
    await this.#workspace.fs.writeFile(path, bytes);
  }

  async readBytes(path: string): Promise<Uint8Array> {
    await this.#workspace.ready();
    const read = await fileOps(this.#workspace).read(path);
    if (!("ok" in read)) throw new Error(read.message);
    return read.ok;
  }

  async rename(from: string, to: string): Promise<void> {
    await this.#workspace.ready();
    await this.#workspace.fs.mkdir(to.slice(0, to.lastIndexOf("/")), { recursive: true });
    await this.#workspace.fs.rename(from, to);
  }

  databaseSize(): number {
    return this.ctx.storage.sql.databaseSize;
  }

  vfsCounts(): {
    readonly blobs: number;
    readonly blobBytes: number;
    readonly manifests: number;
    readonly changes: number;
  } {
    const count = (table: string) =>
      this.ctx.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).one().n;
    return {
      blobs: count("vfs_blobs"),
      blobBytes: count("vfs_blob_bytes"),
      manifests: count("vfs_manifests"),
      changes: count("vfs_changes"),
    };
  }

  /** Executes `compactVfs` directly on this probe's `Workspace` SQLite. */
  async runCompact(
    options: Omit<VfsCompactOptions, "beforePruneChanges"> & { readonly now?: number },
  ): Promise<VfsCompactResult> {
    await this.#workspace.ready();
    const cache = readCache(this.ctx.storage.sql, () => 500);
    return compactVfs(
      {
        sql: this.ctx.storage.sql,
        transactionSync: (closure) => this.ctx.storage.transactionSync(closure),
        ...(options.now === undefined ? {} : { now: () => options.now! }),
      },
      {
        ...options,
        beforePruneChanges: () => {
          cache.revision("repo", { persist: true });
          cache.revision("git-dir", { persist: true });
        },
      },
    );
  }

  /** Inserts or clears a synthetic `_vfs_sync_operations` row with the given status (or clears when null). */
  setSyncStatus(status: "capturing" | "pending" | "failed" | "lost" | null): void {
    if (status !== null) {
      this.ctx.storage.sql.exec(
        `INSERT OR REPLACE INTO _vfs_sync_operations
         (backend, direction, generation, status, internal_max_entries, internal_max_bytes, created_at, updated_at)
         VALUES ('container-shell', 'pull', 'gen-1', ?, 100, 1048576, 1, 1)`,
        status,
      );
    } else {
      this.ctx.storage.sql.exec("DELETE FROM _vfs_sync_operations");
    }
  }

  #makeCompactor(options: {
    readonly sql?: SqlStorage;
    readonly containerRunning?: () => boolean;
    readonly now?: () => number;
    readonly sweepTempFiles?: () => Promise<void>;
    readonly maxBatches?: number;
  }): VfsCompactor {
    return new VfsCompactor({
      sql: options.sql ?? this.ctx.storage.sql,
      kv: this.ctx.storage.kv,
      transactionSync: (closure) => this.ctx.storage.transactionSync(closure),
      waitUntil: (promise) => this.ctx.waitUntil(promise),
      workspaceId: () => "probe",
      eligible: () => true,
      containerRunning: options.containerRunning ?? (() => false),
      commandsRunning: () => 0,
      lastCaptureRev: () => undefined,
      persistScopeRevisions: () => undefined,
      sweepTempFiles: options.sweepTempFiles ?? (() => Promise.resolve()),
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.maxBatches === undefined ? {} : { maxBatches: options.maxBatches }),
    });
  }

  /** Exercises `VfsCompactor.maybeCompactOnline()` after a simulated cold wake to verify unchanged rev skips scanning. */
  async testColdWakeOnlineSkip(): Promise<{ readonly rowsRead: number; readonly touchedBlobs: boolean }> {
    await this.#workspace.ready();
    // 1. Complete a zero-grace compaction so KV baseline `{ rev, size }` is persisted.
    await this.#makeCompactor({ containerRunning: () => false }).compactNow({ force: true });

    // 2. Simulate cold wake: brand-new VfsCompactor instance while Container is running, no writes since.
    const metered = this.#meterSql();
    this.#makeCompactor({ sql: metered.proxy, containerRunning: () => true }).maybeCompactOnline();
    return {
      rowsRead: metered.read(),
      touchedBlobs: metered.queries().some((q) => q.includes("vfs_blobs") || q.includes("vfs_manifests")),
    };
  }

  /**
   * Verifies deferred-aware `drained` scheduling for `maybeCompactOnline()`:
   * - `"aged"`: all unreferenced blobs/manifests are past `ONLINE_BLOB_GRACE_MS` at `t0` -> pass 1 drains and
   *   pass 2 at `t0 + 5m` skips scanning `vfs_blobs`/`vfs_manifests` (`rowsRead <= 2`).
   * - `"fresh"`: unreferenced blobs are younger than `ONLINE_BLOB_GRACE_MS` at `t0` -> pass 1 defers (`drained = false`),
   *   pass 2 at `t0 + 5m` reclaims them and drains, and pass 3 at `t0 + 10m` skips scanning.
   * - `"batch-limit"`: aged unreferenced blobs exceed `maxBatches * COMPACT_BATCH_SIZE` -> pass 1 stops incomplete
   *   (`complete = false`), pass 2 at `t0 + 5m` continues draining the remainder, and pass 3 at `t0 + 10m` skips.
   */
  async testOnlineDeferredDrained(input: {
    readonly mode: "aged" | "fresh" | "batch-limit";
    readonly baseMs: number;
  }): Promise<{
    readonly pass1RowsRead: number;
    readonly pass1TouchedBlobs: boolean;
    readonly pass1BlobsAfter: number;
    readonly pass2RowsRead: number;
    readonly pass2TouchedBlobs: boolean;
    readonly pass2BlobsAfter: number;
    readonly pass3RowsRead: number;
    readonly pass3TouchedBlobs: boolean;
  }> {
    await this.#workspace.ready();
    const graceMs = 5 * 60_000;
    let clock = input.mode === "fresh" ? input.baseMs : input.baseMs + graceMs + 1_000;
    const metered = this.#meterSql();
    const compactor = this.#makeCompactor({
      sql: metered.proxy,
      containerRunning: () => true,
      now: () => clock,
      ...(input.mode === "batch-limit" ? { maxBatches: 1 } : {}),
    });

    const runPass = () => {
      metered.reset();
      compactor.maybeCompactOnline();
      return {
        rowsRead: metered.read(),
        touchedBlobs: metered.queries().some((q) => q.includes("vfs_blobs") || q.includes("vfs_manifests")),
        blobsAfter: this.vfsCounts().blobs,
      };
    };

    const p1 = runPass();
    clock += graceMs;
    const p2 = runPass();
    clock += graceMs;
    const p3 = runPass();

    return {
      pass1RowsRead: p1.rowsRead,
      pass1TouchedBlobs: p1.touchedBlobs,
      pass1BlobsAfter: p1.blobsAfter,
      pass2RowsRead: p2.rowsRead,
      pass2TouchedBlobs: p2.touchedBlobs,
      pass2BlobsAfter: p2.blobsAfter,
      pass3RowsRead: p3.rowsRead,
      pass3TouchedBlobs: p3.touchedBlobs,
    };
  }

  /** Verifies that a grace-filtered run (e.g., recent `WorkspaceStub` lease) does not poison `#fullBaseline`. */
  async testGraceDoesNotPoisonFullBaseline(startMs: number): Promise<{
    readonly afterGrace: VfsCompactResult;
    readonly afterFull: VfsCompactResult;
  }> {
    await this.#workspace.ready();
    let clock = startMs;
    const compactor = this.#makeCompactor({ now: () => clock });
    // Simulate a stub lease right before container stop: onContainerStopped runs with ONLINE_BLOB_GRACE_MS.
    compactor.noteStubIssued();
    await compactor.onContainerStopped();
    // Advance clock past grace; compactNow() without `force` must still reclaim the dead blobs, NOT skip.
    clock += 6 * 60_000;
    const afterGrace = await compactor.compactNow();
    const afterFull = await compactor.compactNow();
    return { afterGrace, afterFull };
  }

  /**
   * Verifies `onContainerStopped()` aborts if the Container restarts during `sweepTempFiles()` and `compactNow()`
   * skips with `"sync-active"` while an async fs write is in flight even when the Container is stopped.
   */
  async testLifecycleGuards(): Promise<{
    readonly stoppedWhileRestartingBlobs: number;
    readonly duringFsWrite: VfsCompactResult;
  }> {
    await this.#workspace.ready();
    let running = false;
    const compactor = this.#makeCompactor({
      containerRunning: () => running,
      sweepTempFiles: async () => {
        running = true;
      },
    });
    const before = this.vfsCounts().blobs;
    await compactor.onContainerStopped();
    const stoppedWhileRestartingBlobs = before - this.vfsCounts().blobs;

    running = false;
    const duringFsWrite = await compactor.trackFsWrite(() => compactor.compactNow());
    return { stoppedWhileRestartingBlobs, duringFsWrite };
  }

  /** Sets `container-shell` push cursor/watermark for testing `vfs_changes` pruning while Container runs. */
  setPushRev(rev: number): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO _vfs_push_cursor (k, backend, rev, path) VALUES ('push', 'container-shell', ?, NULL)
       ON CONFLICT(k, backend) DO UPDATE SET rev = excluded.rev, path = NULL`,
      rev,
    );
    this.ctx.storage.sql.exec(
      `INSERT INTO _vfs_watermark (k, backend, v) VALUES ('pushRev', 'container-shell', ?)
       ON CONFLICT(k, backend) DO UPDATE SET v = excluded.v`,
      rev,
    );
  }

  /** Inserts a synthetic `t3flare_git_reads` row at `rev` to test `vfs_changes` floor retention. */
  putGitReadAt(key: string, rev: number): void {
    const cache = readCache(this.ctx.storage.sql, () => 500);
    cache.put(key, rev, { exitCode: 0, stdout: "ok", stderr: "" });
  }

  #meterSql() {
    let rowsRead = 0;
    const seen: Array<string> = [];
    const raw = this.ctx.storage.sql;
    // SAFETY: `readCache` and `VfsCompactor` only call `exec` (`toArray`/`one`/`[Symbol.iterator]`) and `databaseSize`.
    const proxy = {
      exec: (query: string, ...bindings: Array<unknown>) => {
        seen.push(query);
        const cursor = raw.exec(query, ...bindings);
        let accounted = 0;
        const syncCount = () => {
          const current = cursor.rowsRead;
          if (current > accounted) {
            rowsRead += current - accounted;
            accounted = current;
          }
        };
        return {
          toArray: () => {
            const out = cursor.toArray();
            syncCount();
            return out;
          },
          one: () => {
            const out = cursor.one();
            syncCount();
            return out;
          },
          [Symbol.iterator]: () => {
            const iter = cursor[Symbol.iterator]();
            return {
              next: () => {
                const step = iter.next();
                syncCount();
                return step;
              },
              return: (value?: unknown) => {
                const res = iter.return?.(value) ?? { done: true as const, value: undefined };
                syncCount();
                return res;
              },
            };
          },
        };
      },
      get databaseSize() {
        return raw.databaseSize;
      },
    } as unknown as SqlStorage;
    return {
      proxy,
      read: () => rowsRead,
      queries: () => seen,
      reset: () => {
        rowsRead = 0;
        seen.length = 0;
      },
    };
  }

  #reuseMeter:
    | {
        readonly proxy: SqlStorage;
        readonly read: () => number;
        readonly queries: () => ReadonlyArray<string>;
        readonly reset: () => void;
      }
    | undefined;
  #reuseCache: ReturnType<typeof readCache> | undefined;

  /** Measures `readCache.revision(scope)` with a fresh or reused instance, returning both the rev and SQLite `rowsRead`. */
  measureRevision(
    scope: RevisionScope,
    options?: { readonly fresh?: boolean },
  ): {
    readonly rev: number;
    readonly rowsRead: number;
    readonly referenceRev: number;
    readonly referenceRowsRead: number;
  } {
    let rev: number;
    let rowsRead: number;
    if (options?.fresh === true) {
      const metered = this.#meterSql();
      rev = readCache(metered.proxy, () => 500).revision(scope);
      rowsRead = metered.read();
    } else {
      if (this.#reuseCache === undefined || this.#reuseMeter === undefined) {
        this.#reuseMeter = this.#meterSql();
        this.#reuseCache = readCache(this.#reuseMeter.proxy, () => 500);
      }
      this.#reuseMeter.reset();
      rev = this.#reuseCache.revision(scope);
      rowsRead = this.#reuseMeter.read();
    }

    // Brute-force reference query (old implementation) for exact equivalence and rowsRead comparison.
    const ref = this.#meterSql();
    const repoSegments = REPO_ROOT.split("/").filter(Boolean);
    const segments = scope === "git-dir" ? [...repoSegments, ".git"] : repoSegments;
    const prefix = `/${segments.join("/")}`;
    let inode: number | undefined = 1;
    for (const name of segments) {
      inode = ref.proxy
        .exec<{ child_inode: number }>(
          "SELECT child_inode FROM vfs_dirents WHERE parent_inode = ? AND name = ?",
          inode,
          name,
        )
        .toArray()[0]?.child_inode;
      if (inode === undefined) break;
    }
    const nodes =
      inode === undefined
        ? 0
        : (ref.proxy
            .exec<{ rev: number | null }>(
              `WITH RECURSIVE sub(inode) AS (
                 SELECT ?
                 UNION ALL
                 SELECT d.child_inode FROM sub JOIN vfs_dirents d ON d.parent_inode = sub.inode
               )
               SELECT MAX(n.rev) AS rev FROM sub JOIN vfs_nodes n ON n.inode = sub.inode`,
              inode,
            )
            .toArray()[0]?.rev ?? 0);
    const deletions =
      ref.proxy
        .exec<{ rev: number | null }>(
          "SELECT MAX(rev) AS rev FROM vfs_changes WHERE path = ? OR (path >= ? AND path < ?)",
          prefix,
          `${prefix}/`,
          `${prefix}0`,
        )
        .toArray()[0]?.rev ?? 0;
    return {
      rev,
      rowsRead,
      referenceRev: Math.max(nodes, deletions),
      referenceRowsRead: ref.read(),
    };
  }

  /**
   * Exercises a cold-boot `workspace.push` + `workspace.pull` against a real `@cloudflare/computer` Workspace over
   * DO SQLite, simulating a fresh in-memory `computerd` whose `push()` mints remote revs `1..N`.
   * Proves that `advanceFetchCursor` keeps a newer DO write from being rolled back by its own cold-boot push while
   * still pulling Container writes minted after `N`.
   */
  async testColdBootFetchCursorAlignment(input: { readonly alignCursor: boolean }): Promise<{
    readonly fetchAfterRev: number;
    readonly fetchRevBeforePull: number;
    readonly fetchRevAfterPull: number;
    readonly pulledEntries: number;
    readonly doOnlyFileAfterPull: string;
    readonly containerCommitRefAfterPull: string;
    readonly containerCommitLogAfterPull: string;
  }> {
    const encoder = new TextEncoder();
    const sha256 = async (bytes: Uint8Array): Promise<Uint8Array> =>
      new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const toHex = (bytes: Uint8Array): string => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

    type RemoteEntry = {
      rev: number;
      kind: "file" | "dir" | "symlink" | "delete";
      path: string;
      mode?: number;
      mtime?: number;
      chunks?: Array<{ hash: Uint8Array; size: number }>;
      target?: string;
    };

    const remoteObjects = new Map<string, Uint8Array>();
    const remoteEntries: Array<RemoteEntry> = [];
    let remoteRev = 2; // fresh computerd with FUSE_MOUNT=fuse starts at rev 2 (/ and /workspace)
    let remoteAppliedPushCursor: { rev: number; path: string | null } = { rev: 0, path: null };
    let observedFetchAfterRev = -1;

    const addRemoteFile = async (path: string, text: string): Promise<void> => {
      const bytes = encoder.encode(text);
      const hash = await sha256(bytes);
      remoteObjects.set(toHex(hash), bytes);
      remoteRev += 1;
      remoteEntries.push({
        rev: remoteRev,
        kind: "file",
        path,
        mode: 0o644,
        mtime: Date.now(),
        chunks: [{ hash, size: bytes.byteLength }],
      });
    };

    const fakeBackend: WorkspaceBackend = {
      id: CONTAINER_BACKEND,
      type: "cloudflare-container",
      connect: async (): Promise<BackendHandle> => ({
        runtimeId: "rt-cold-sync",
        close: async () => undefined,
        rpc: {
          sync: {
            watermarks: async () => ({
              currentRev: remoteRev,
              pushRev: 0,
              fetchCursor: remoteAppliedPushCursor,
            }),
            hasObjects: async (hashes: Array<Uint8Array>) => hashes.filter((h) => remoteObjects.has(toHex(h))),
            pushObjects: async (stream: ReadableStream<{ hash: Uint8Array; bytes: Uint8Array }>) => {
              const reader = stream.getReader();
              for (;;) {
                const { value, done } = await reader.read();
                if (done) break;
                remoteObjects.set(toHex(value.hash), value.bytes);
              }
              reader.releaseLock();
            },
            fetchObjects: async (hashes: Array<Uint8Array>) =>
              new ReadableStream<{ hash: Uint8Array; bytes: Uint8Array }>({
                start(controller) {
                  for (const h of hashes) {
                    const bytes = remoteObjects.get(toHex(h));
                    if (bytes !== undefined) controller.enqueue({ hash: h, bytes });
                  }
                  controller.close();
                },
              }),
            push: async (pushInput: {
              senderRev: number;
              senderCursor?: { rev: number; path: string | null };
              changes: ReadableStream<RemoteEntry>;
            }) => {
              const reader = pushInput.changes.getReader();
              let applied = 0;
              for (;;) {
                const { value, done } = await reader.read();
                if (done) break;
                remoteRev += 1;
                remoteEntries.push({ ...value, rev: remoteRev });
                applied += 1;
              }
              reader.releaseLock();
              const cursor = pushInput.senderCursor ?? { rev: pushInput.senderRev, path: null };
              if (cursor.rev > remoteAppliedPushCursor.rev) remoteAppliedPushCursor = cursor;
              return { rev: remoteRev, applied, appliedPushCursor: remoteAppliedPushCursor };
            },
            fetchChanges: async (fetchInput: {
              after?: { rev: number; path: string | null };
              through?: { rev: number; path: string | null };
            }) => {
              const afterRev = fetchInput.after?.rev ?? 0;
              observedFetchAfterRev = afterRev;
              const throughRev = fetchInput.through?.rev ?? remoteRev;
              const matching = remoteEntries.filter((entry) => entry.rev > afterRev && entry.rev <= throughRev);
              return {
                currentCursor: { rev: throughRev, path: null },
                appliedPushCursor: remoteAppliedPushCursor,
                stream: new ReadableStream<RemoteEntry>({
                  start(controller) {
                    for (const entry of matching) controller.enqueue(entry);
                    controller.close();
                  },
                }),
              };
            },
            readEntry: async () => null,
          } as unknown as BackendHandle["rpc"]["sync"],
          shell: {} as BackendHandle["rpc"]["shell"],
        },
      }),
    };

    const ws = new Workspace({ storage: this.ctx.storage, backends: [fakeBackend] });
    await ws.ready();
    await ws.fs.mkdir(`${REPO_ROOT}/.git/refs/heads`, { recursive: true });
    await ws.fs.mkdir(`${REPO_ROOT}/.git/logs`, { recursive: true });
    await ws.fs.writeFile(`${REPO_ROOT}/.git/refs/heads/main`, "5b1b7db\n");
    await ws.fs.writeFile(`${REPO_ROOT}/.git/logs/HEAD`, "5b1b7db initial\n");
    await ws.fs.writeFile(`${REPO_ROOT}/do-side.txt`, "cold-boot-v1\n");

    // 1. Cold-boot push to fresh computerd (mints remote revs up to `pushedRemoteRev`).
    for await (const _progress of ws.push(CONTAINER_BACKEND)) {
      // Drain all push blocks to completion.
    }
    const pushedRemoteRev = remoteRev;

    // 2. Align fetchCursor after cold-boot push when enabled.
    if (input.alignCursor) {
      advanceFetchCursor(
        this.ctx.storage.sql,
        (closure) => this.ctx.storage.transactionSync(closure),
        CONTAINER_BACKEND,
        pushedRemoteRev,
      );
    }
    const fetchRevBeforePull = fetchedThrough(this.ctx.storage.sql, CONTAINER_BACKEND);

    // 3. A newer DO-side write lands BEFORE the first pull, while a Container commit lands AFTER `pushedRemoteRev`.
    await ws.fs.writeFile(`${REPO_ROOT}/do-side.txt`, "newer-do-v2\n");
    await addRemoteFile(`${REPO_ROOT}/.git/logs/HEAD`, "723fdbe committed\n");
    await addRemoteFile(`${REPO_ROOT}/.git/refs/heads/main`, "723fdbe\n");

    // 4. First pull after cold boot.
    let pulledEntries = 0;
    for await (const progress of ws.pull(CONTAINER_BACKEND)) {
      pulledEntries += progress.entries;
    }

    return {
      fetchAfterRev: observedFetchAfterRev,
      fetchRevBeforePull,
      fetchRevAfterPull: fetchedThrough(this.ctx.storage.sql, CONTAINER_BACKEND),
      pulledEntries,
      doOnlyFileAfterPull: await ws.fs.readFile(`${REPO_ROOT}/do-side.txt`, "utf8"),
      containerCommitRefAfterPull: await ws.fs.readFile(`${REPO_ROOT}/.git/refs/heads/main`, "utf8"),
      containerCommitLogAfterPull: await ws.fs.readFile(`${REPO_ROOT}/.git/logs/HEAD`, "utf8"),
    };
  }
}

/**
 * The Workspace DO's Environment skill set (SPI-1148) over a real computer Workspace: the store, the read-only mount and
 * the take with its fallback. A set holding `boom/SKILL.md` fails its copy, as a write computer cannot make would.
 */
export class SkillSetProbe extends DurableObject {
  /** Every copy of a set with files fails: the held set's too, so the mount falls back to the empty set. */
  #failAll = false;

  failAll(on: boolean): void {
    this.#failAll = on;
  }

  readonly #store = skillSetStore({
    kv: this.ctx.storage.kv,
    transactionSync: (closure) => this.ctx.storage.transactionSync(closure),
  });
  readonly #mount = skillSetMount(this.#store);
  readonly #workspace = new Workspace({
    storage: this.ctx.storage,
    backends: [],
    mounts: {
      [SKILLS_MOUNT_ROOT]: {
        ...this.#mount,
        materialize: (api) => {
          const files = this.#store.files();
          const fails = files["boom/SKILL.md"] !== undefined || (this.#failAll && Object.keys(files).length > 0);
          return fails ? Promise.reject(new Error("boom")) : this.#mount.materialize(api);
        },
      },
    },
  });

  async take(set: SkillSet): Promise<{ readonly error?: string; readonly hash: string }> {
    await this.#workspace.ready();
    const answer = await this.ctx.blockConcurrencyWhile(() =>
      mountWithFallback(
        this.#store,
        () => this.#workspace.remount(),
        set,
        () => undefined,
      ),
    );
    return { ...answer, hash: this.#store.hash() };
  }

  async listing() {
    return this.#store.listing();
  }

  async read(path: string): Promise<string | null> {
    await this.#workspace.ready();
    return this.#workspace.fs.readFile(path, "utf8").catch(() => null);
  }

  async write(path: string): Promise<string> {
    await this.#workspace.ready();
    return this.#workspace.fs.writeFile(path, "x").then(
      () => "written",
      (error: unknown) => String(error),
    );
  }

  async find(): Promise<ReadonlyArray<string>> {
    await this.#workspace.ready();
    return (await this.#workspace.fs.find(SKILLS_MOUNT_ROOT).catch(() => [])).map((entry) => entry.path).sort();
  }
}

/**
 * A Session's Model endpoints (SPI-1162) over a real Durable Object's storage: it takes one endpoint, makes one request
 * through its provider (a fetch stub answers as Anthropic's Messages API), and reports what the stub was sent and every
 * value the object stored, so a test can check the key was used and never kept.
 */
export class EndpointsProbe extends DurableObject {
  /** `signIn` (SPI-1164): a ChatGPT sign-in endpoint, its access token as the broker gives it, on OpenAI's Responses API. */
  async run(input: {
    readonly key: string;
    readonly signIn?: boolean;
  }): Promise<{ readonly sentKey: string | null; readonly reply: string; readonly stored: string }> {
    const { createModels } = await import("@earendil-works/pi-ai");
    const { SessionEndpoints } = await import("../src/session/endpoints.ts");
    let sentKey: string | null = null;
    const sse = [
      {
        type: "message_start",
        message: {
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: "claude-haiku-5-5",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ready" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ]
      .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
      .join("");
    const item = {
      id: "msg_1",
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: "ready", annotations: [] }],
    };
    const usage = {
      input_tokens: 1,
      output_tokens: 1,
      total_tokens: 2,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 0 },
    };
    const responses = [
      {
        type: "response.created",
        response: { id: "resp_1", object: "response", status: "in_progress", model: "gpt-6.1-sol", output: [], usage },
      },
      { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
      { type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: "msg_1", delta: "ready" },
      { type: "response.output_item.done", output_index: 0, item },
      {
        type: "response.completed",
        response: {
          id: "resp_1",
          object: "response",
          status: "completed",
          model: "gpt-6.1-sol",
          output: [item],
          usage,
        },
      },
    ]
      .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
      .join("");
    const fetcher = (async (url: unknown, init?: RequestInit) => {
      const request = url instanceof Request ? url : new Request(String(url), init);
      sentKey =
        input.signIn === true
          ? (request.headers.get("authorization")?.replace(/^Bearer /, "") ?? null)
          : request.headers.get("x-api-key");
      return new Response(input.signIn === true ? responses : sse, {
        headers: { "content-type": "text/event-stream" },
      });
    }) as typeof fetch;
    const models = createModels();
    const endpoints = new SessionEndpoints({
      usage: { session: () => "s", record: () => undefined },
      limits: () => undefined,
      kv: this.ctx.storage.kv,
      models,
      source: () => ({
        modelEndpoints: async () => ({
          revision: 1,
          endpoints: [
            input.signIn === true
              ? {
                  id: "probe",
                  label: "Probe",
                  api: "openai-responses",
                  baseUrl: "https://api.openai.com/v1",
                  auth: "chatgpt",
                  headers: {},
                  models: [
                    {
                      id: "claude-haiku-5-5",
                      name: "GPT-6.1 Sol",
                      reasoning: false,
                      input: ["text"],
                      contextWindow: 200_000,
                      maxTokens: 1_000,
                      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                      known: false,
                    },
                  ],
                }
              : {
                  id: "probe",
                  label: "Probe",
                  api: "anthropic-messages",
                  baseUrl: "https://endpoint.example",
                  auth: "api-key",
                  headers: {},
                  models: [
                    {
                      id: "claude-haiku-5-5",
                      name: "Claude Haiku 5.5",
                      reasoning: false,
                      input: ["text"],
                      contextWindow: 200_000,
                      maxTokens: 1_000,
                      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                      known: true,
                    },
                  ],
                },
          ],
        }),
        endpointCredential: async () => ({
          apiKey: input.key,
          ...(input.signIn === true ? { expiresAt: 4_000_000_000_000 } : {}),
        }),
      }),
      fetch: fetcher,
    });
    await endpoints.take(5_000);
    const model = models.getModel("probe", "claude-haiku-5-5");
    if (model === undefined) throw new Error("no model");
    const message = await models.completeSimple(model, { messages: [{ role: "user", content: "hi", timestamp: 0 }] });
    const reply =
      message.content.map((block) => (block.type === "text" ? block.text : "")).join("") ||
      String(message.errorMessage);
    const kv = JSON.stringify([...this.ctx.storage.kv.list()]);
    const tables = this.ctx.storage.sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'",
      )
      .toArray()
      .map((row) => JSON.stringify(this.ctx.storage.sql.exec(`SELECT * FROM "${row.name}"`).toArray()));
    return { sentKey, reply, stored: `${kv}\n${tables.join("\n")}` };
  }
}

export interface WorkspaceStorageCounts {
  readonly getSingle: number;
  readonly getBatch: number;
  readonly lastUseGets: number;
  readonly lastUsePuts: number;
  readonly launchKvGets: number;
  readonly getAlarm: number;
  readonly setAlarm: number;
  readonly deleteAlarm: number;
}

/**
 * `WorkspaceDO` subclass with a controllable clock and storage-operation counters, used to prove T3F-20's storage
 * churn reductions against real workerd SQLite and alarm storage.
 */
export class StorageSpyWorkspaceDO extends WorkspaceDO {
  // Keep fake clock far ahead of wall-clock time so workerd's real alarm timer never fires mid-test.
  #clock = 4_000_000_000_000;
  #running = false;
  protected override readonly now = () => this.#clock;
  readonly #rawPut: DurableObjectStorage["put"];
  readonly #rawGetAlarm: DurableObjectStorage["getAlarm"];
  #counts = {
    getSingle: 0,
    getBatch: 0,
    lastUseGets: 0,
    lastUsePuts: 0,
    launchKvGets: 0,
    getAlarm: 0,
    setAlarm: 0,
    deleteAlarm: 0,
  };

  constructor(ctx: DurableObjectState, env: WorkspaceEnv) {
    const stubEnv: WorkspaceEnv = {
      ...env,
      ENVIRONMENT: (env.ENVIRONMENT ?? {
        idFromName: (name: string) => name,
        get: () => ({ environmentEpoch: async () => "test-epoch" }),
      }) as WorkspaceEnv["ENVIRONMENT"],
    };
    super(ctx, stubEnv);
    const storage = this.ctx.storage;
    const rawGet = storage.get.bind(storage);
    const rawPut = storage.put.bind(storage);
    const rawGetAlarm = storage.getAlarm.bind(storage);
    const rawSetAlarm = storage.setAlarm.bind(storage);
    const rawDeleteAlarm = storage.deleteAlarm.bind(storage);
    const rawKvGet = storage.kv.get.bind(storage.kv);
    this.#rawPut = rawPut;
    this.#rawGetAlarm = rawGetAlarm;

    Object.defineProperty(storage, "get", {
      configurable: true,
      value: (keyOrKeys: string | Array<string>, options?: DurableObjectGetOptions) => {
        if (Array.isArray(keyOrKeys)) {
          this.#counts.getBatch++;
          if (keyOrKeys.includes("t3flare:container-last-use")) this.#counts.lastUseGets++;
          return rawGet(keyOrKeys, options);
        }
        this.#counts.getSingle++;
        if (keyOrKeys === "t3flare:container-last-use") this.#counts.lastUseGets++;
        return rawGet(keyOrKeys, options);
      },
    });
    Object.defineProperty(storage, "put", {
      configurable: true,
      value: (
        keyOrEntries: string | Record<string, unknown>,
        valueOrOptions?: unknown,
        options?: DurableObjectPutOptions,
      ) => {
        if (typeof keyOrEntries === "string") {
          if (keyOrEntries === "t3flare:container-last-use") this.#counts.lastUsePuts++;
          return rawPut(keyOrEntries, valueOrOptions, options);
        }
        if ("t3flare:container-last-use" in keyOrEntries) this.#counts.lastUsePuts++;
        return rawPut(keyOrEntries, valueOrOptions as DurableObjectPutOptions | undefined);
      },
    });
    Object.defineProperty(storage, "getAlarm", {
      configurable: true,
      value: (options?: DurableObjectGetAlarmOptions) => {
        this.#counts.getAlarm++;
        return rawGetAlarm(options);
      },
    });
    Object.defineProperty(storage, "setAlarm", {
      configurable: true,
      value: (scheduledTime: number | Date, options?: DurableObjectSetAlarmOptions) => {
        this.#counts.setAlarm++;
        return rawSetAlarm(scheduledTime, options);
      },
    });
    Object.defineProperty(storage, "deleteAlarm", {
      configurable: true,
      value: (options?: DurableObjectSetAlarmOptions) => {
        this.#counts.deleteAlarm++;
        return rawDeleteAlarm(options);
      },
    });
    Object.defineProperty(storage.kv, "get", {
      configurable: true,
      value: (key: string) => {
        if (key === "t3flare:container-launch") this.#counts.launchKvGets++;
        return rawKvGet(key);
      },
    });
  }

  override containerRunning(): boolean {
    return this.#running;
  }

  setClock(ms: number): void {
    this.#clock = ms;
  }

  advance(ms: number): void {
    this.#clock += ms;
  }

  setRunning(running: boolean): void {
    this.#running = running;
  }

  resetCounts(): void {
    this.#counts = {
      getSingle: 0,
      getBatch: 0,
      lastUseGets: 0,
      lastUsePuts: 0,
      launchKvGets: 0,
      getAlarm: 0,
      setAlarm: 0,
      deleteAlarm: 0,
    };
  }

  counts(): WorkspaceStorageCounts {
    return { ...this.#counts };
  }

  async simulateUse(): Promise<number> {
    const now = await this.containerActivity.noteUse();
    await this.containerActivity.scheduleAlarm(now);
    return now;
  }

  async scheduleAlarmOnly(): Promise<void> {
    await this.containerActivity.scheduleAlarm();
  }

  async seedStorage(entries: Record<string, unknown>): Promise<void> {
    await this.#rawPut(entries);
  }

  async readAlarm(): Promise<number | null> {
    return await this.#rawGetAlarm();
  }

  async triggerAlarm(): Promise<void> {
    await this.alarm();
  }

  evict(): void {
    setTimeout(() => this.ctx.abort("test-evict"), 0);
  }
}
