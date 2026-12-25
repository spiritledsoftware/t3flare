// @effect-diagnostics globalDate:off globalTimers:off cryptoRandomUUID:off
// Verifies WorkspaceDO SQLite VFS compaction (`vfsCompact.ts`, `WorkspaceDO.compact`) and incremental `readCache.revision`
// against a real `@cloudflare/computer` Workspace in real workerd Durable Object SQLite:
// 1. Reclaiming unreferenced `vfs_blob_bytes` / `vfs_blobs` / `vfs_manifests` shrinks `databaseSize` and keeps live files intact.
// 2. Active `_vfs_sync_operations` and `minBlobAgeMs` protect in-flight staged chunks.
// 3. `vfs_changes` pruning respects push cursors, repo floors, and duplicate tombstones without moving revisions backwards.
// 4. Incremental `readCache.revision` matches the full-tree reference while cutting SQLite `rowsRead` by orders of magnitude.
import { env } from "cloudflare:workers";
import { HARNESS_ROOT, REPO_ROOT } from "@t3flare/workspace-client";
import { describe, expect, it } from "vitest";

import type { WorkspaceDO } from "../src/workspace/WorkspaceDO.ts";
import type { VfsProbe } from "./workerd.fixture.ts";

const bindings = env as unknown as {
  VFS_PROBE: DurableObjectNamespace<VfsProbe>;
  WORKSPACE: DurableObjectNamespace<WorkspaceDO>;
};

const probe = () => bindings.VFS_PROBE.get(bindings.VFS_PROBE.newUniqueId());

/** Deterministic unique bytes per version so dofs creates distinct content-addressed chunks each overwrite. */
const payload = (bytes: number, seed: number): Uint8Array => {
  const out = new Uint8Array(bytes);
  let state = (seed * 2654435761) >>> 0;
  for (let i = 0; i < bytes; i++) {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    out[i] = state >>> 24;
  }
  return out;
};

describe("compactVfs", () => {
  it("reclaims unreferenced blobs and manifests after repeated overwrites and shrinks databaseSize", async () => {
    const p = probe();
    const snapPath = `${HARNESS_ROOT}/antigravity/conversations/chat.db`;
    const chunkSize = 128 * 1024;
    let latest = payload(chunkSize, 0);

    // Simulate periodic `VACUUM INTO` snapshots overwriting a 128 KiB file 4 times (384 KiB of dead blobs).
    for (let version = 1; version <= 4; version++) {
      latest = payload(chunkSize, version);
      const tmp = `${HARNESS_ROOT}/antigravity/conversations/.chat.db.${version}.tmp`;
      await p.writeBytes(tmp, latest);
      await p.rename(tmp, snapPath);
    }

    const beforeCounts = await p.vfsCounts();
    const sizeBefore = await p.databaseSize();
    expect(beforeCounts.blobs).toBeGreaterThanOrEqual(4);
    expect(sizeBefore).toBeGreaterThan(3 * chunkSize);

    const result = await p.runCompact({ containerRunning: false, minBlobAgeMs: 0 });
    expect(result.skipped).toBeUndefined();
    expect(result.complete).toBe(true);
    expect(result.blobsDeleted).toBeGreaterThanOrEqual(3);
    expect(result.blobBytesFreed).toBeGreaterThanOrEqual(3 * chunkSize);
    expect(result.manifestsDeleted).toBeGreaterThanOrEqual(3);
    expect(result.changesDeleted).toBeGreaterThanOrEqual(4);

    const afterCounts = await p.vfsCounts();
    expect(afterCounts.blobs).toBe(1);
    expect(afterCounts.blobBytes).toBe(1);
    expect(afterCounts.manifests).toBe(1);
    expect(result.sizeAfter).toBeLessThan(sizeBefore / 2);

    // Live file remains byte-for-byte intact.
    const readBack = await p.readBytes(snapPath);
    expect(readBack.byteLength).toBe(latest.byteLength);
    expect(readBack.every((byte, idx) => byte === latest[idx])).toBe(true);
  });

  it("skips compaction only while a running Container has a capturing/pending sync, never wedging on failed/lost/stopped rows, and respects minBlobAgeMs", async () => {
    const p = probe();
    const file = `${HARNESS_ROOT}/opencode/opencode.db`;
    await p.writeBytes(file, payload(128 * 1024, 1));
    await p.writeBytes(file, payload(128 * 1024, 2));

    // Active pending sync while Container is running blocks compaction.
    await p.setSyncStatus("pending");
    const blocked = await p.runCompact({ containerRunning: true, minBlobAgeMs: 0 });
    expect(blocked.skipped).toBe("sync-active");
    expect(blocked.blobsDeleted).toBe(0);

    // Failed or lost sync rows must NOT wedge compaction.
    await p.setSyncStatus("failed");
    const failedNotWedged = await p.runCompact({
      containerRunning: true,
      minBlobAgeMs: 5 * 60_000,
      now: Date.now(),
    });
    expect(failedNotWedged.skipped).toBeUndefined();
    expect(failedNotWedged.blobsDeleted).toBe(0); // still protected by minBlobAgeMs
    expect(failedNotWedged.deferred).toBe(true);

    // Once past the grace window, unreferenced blobs are collected even with a stale 'failed' row.
    const onlineOld = await p.runCompact({
      containerRunning: true,
      minBlobAgeMs: 5 * 60_000,
      now: Date.now() + 10 * 60_000,
    });
    expect(onlineOld.blobsDeleted).toBeGreaterThan(0);
    expect(onlineOld.deferred).toBe(false);

    // A stale 'pending' row when the Container is STOPPED must NOT wedge compaction either.
    await p.writeBytes(file, payload(128 * 1024, 3));
    await p.setSyncStatus("pending");
    const stoppedUnwedged = await p.runCompact({ containerRunning: false, minBlobAgeMs: 0 });
    expect(stoppedUnwedged.skipped).toBeUndefined();
    expect(stoppedUnwedged.blobsDeleted).toBeGreaterThan(0);
    await p.setSyncStatus(null);

    const back = await p.readBytes(file);
    expect(back).toEqual(payload(128 * 1024, 3));
  });

  it("skips online compaction after a cold wake when VFS rev has not moved since the last compaction", async () => {
    const p = probe();
    // Advance VFS rev past VFS_COMPACT_MIN_REV_DELTA (100) with 1-byte writes instead of a 4.6 MiB blob
    // so `maybeCompactOnline()` would trigger on cold wake if the persisted KV baseline were ignored.
    const even = new Uint8Array([0]);
    const odd = new Uint8Array([1]);
    for (let i = 0; i < 100; i++) {
      await p.writeBytes(`${REPO_ROOT}/tick.bin`, i % 2 === 0 ? even : odd);
    }
    const check = await p.testColdWakeOnlineSkip();
    expect(check.touchedBlobs).toBe(false);
    // Only reads `vfs_meta` (1 row) without scanning `vfs_blobs` or `vfs_manifests`.
    expect(check.rowsRead).toBeLessThanOrEqual(2);
  });

  it("does not poison full-compaction baseline when a grace-filtered pass skips fresh blobs", async () => {
    const p = probe();
    const file = `${HARNESS_ROOT}/antigravity/conversations/grace.db`;
    await p.writeBytes(file, payload(128 * 1024, 1));
    await p.writeBytes(file, payload(128 * 1024, 2));
    const { afterGrace, afterFull } = await p.testGraceDoesNotPoisonFullBaseline(Date.now());
    expect(afterGrace.skipped).toBeUndefined();
    expect(afterGrace.blobsDeleted).toBeGreaterThanOrEqual(1);
    expect(afterFull.skipped).toBe("already-compacted");
  });

  it("sets drained immediately when no unreferenced blobs are deferred, but retries deferred and batch-limited passes", async () => {
    const enc = (i: number) => new Uint8Array([i & 0xff, (i >> 8) & 0xff, 0xaa, 0x55]);

    // 1. Aged unreferenced blobs (all last_seen <= cutoff): pass 1 drains completely; pass 2 skips scanning (2 -> 1).
    const aged = probe();
    for (let i = 0; i < 100; i++) {
      await aged.writeBytes(`${REPO_ROOT}/aged.bin`, enc(i));
    }
    const agedRes = await aged.testOnlineDeferredDrained({ mode: "aged", baseMs: Date.now() });
    expect(agedRes.pass1TouchedBlobs).toBe(true);
    expect(agedRes.pass1RowsRead).toBeGreaterThan(100);
    expect(agedRes.pass1BlobsAfter).toBe(1);
    expect(agedRes.pass2TouchedBlobs).toBe(false);
    expect(agedRes.pass2RowsRead).toBeLessThanOrEqual(2);

    // 2. Fresh unreferenced blobs (last_seen > cutoff): pass 1 defers (drained = false); pass 2 reclaims after +5m; pass 3 skips.
    const fresh = probe();
    for (let i = 0; i < 100; i++) {
      await fresh.writeBytes(`${REPO_ROOT}/fresh.bin`, enc(i));
    }
    const freshRes = await fresh.testOnlineDeferredDrained({ mode: "fresh", baseMs: Date.now() });
    expect(freshRes.pass1TouchedBlobs).toBe(true);
    expect(freshRes.pass1BlobsAfter).toBeGreaterThan(1);
    expect(freshRes.pass2TouchedBlobs).toBe(true);
    expect(freshRes.pass2BlobsAfter).toBe(1);
    expect(freshRes.pass3TouchedBlobs).toBe(false);
    expect(freshRes.pass3RowsRead).toBeLessThanOrEqual(2);

    // 3. Batch-limited pass (maxBatches = 1 over 99 unreferenced blobs): pass 1 deletes 80 (complete = false),
    //    pass 2 continues draining the remaining 19, and pass 3 skips scanning.
    const limited = probe();
    for (let i = 0; i < 100; i++) {
      await limited.writeBytes(`${REPO_ROOT}/limited.bin`, enc(i));
    }
    const limitedRes = await limited.testOnlineDeferredDrained({ mode: "batch-limit", baseMs: Date.now() });
    expect(limitedRes.pass1TouchedBlobs).toBe(true);
    expect(limitedRes.pass1BlobsAfter).toBe(20);
    expect(limitedRes.pass2TouchedBlobs).toBe(true);
    expect(limitedRes.pass2BlobsAfter).toBe(1);
    expect(limitedRes.pass3TouchedBlobs).toBe(false);
    expect(limitedRes.pass3RowsRead).toBeLessThanOrEqual(2);
  });

  it("aborts onContainerStopped if Container restarts across await and skips compactNow during active fs writes", async () => {
    const p = probe();
    const file = `${HARNESS_ROOT}/antigravity/conversations/race.db`;
    await p.writeBytes(file, payload(128 * 1024, 1));
    await p.writeBytes(file, payload(128 * 1024, 2));
    const { stoppedWhileRestartingBlobs, duringFsWrite } = await p.testLifecycleGuards();
    expect(stoppedWhileRestartingBlobs).toBe(0);
    expect(duringFsWrite.skipped).toBe("sync-active");
  });

  it("prunes non-repo and duplicate tombstones while keeping repo tombstones past floor and monotonic revisions", async () => {
    const p = probe();
    await p.writeBytes(`${REPO_ROOT}/a.txt`, new TextEncoder().encode("a"));
    await p.writeBytes(`${REPO_ROOT}/.git/HEAD`, new TextEncoder().encode("ref: refs/heads/main\n"));

    // Record a baseline git read rev before deletions.
    const baseRepo = await p.measureRevision("repo");
    await p.putGitReadAt("status", baseRepo.rev);

    // Create and delete non-repo temp files (should be pruned even above git read floor).
    for (let i = 0; i < 10; i++) {
      const tmp = `${HARNESS_ROOT}/tmp/snap-${i}.tmp`;
      await p.writeBytes(tmp, new TextEncoder().encode(`tmp-${i}`));
      await p.remove(tmp);
    }

    // Create and delete `.git/index.lock` 10 times (duplicate path tombstones -> deduplicated to 1).
    for (let i = 0; i < 10; i++) {
      await p.writeBytes(`${REPO_ROOT}/.git/index.lock`, new TextEncoder().encode(`lock-${i}`));
      await p.remove(`${REPO_ROOT}/.git/index.lock`);
    }

    // Create and delete a repo file after `baseRepo.rev` (must survive while above git read floor).
    await p.writeBytes(`${REPO_ROOT}/removed.txt`, new TextEncoder().encode("bye"));
    await p.remove(`${REPO_ROOT}/removed.txt`);

    const beforeRepo = await p.measureRevision("repo");
    const beforeGit = await p.measureRevision("git-dir");
    const beforeCounts = await p.vfsCounts();
    expect(beforeCounts.changes).toBeGreaterThanOrEqual(21);

    // Stopped Container: non-repo tombstones (10) and 9 duplicate `.git/index.lock` tombstones are pruned,
    // leaving only the 2 distinct repo tombstones above the git read floor.
    const res1 = await p.runCompact({ containerRunning: false, minBlobAgeMs: 0 });
    expect(res1.changesDeleted).toBeGreaterThanOrEqual(19);
    const after1 = await p.vfsCounts();
    expect(after1.changes).toBe(2);

    // Cold readCache after pruning still reports the exact same monotonic revisions.
    const coldRepo = await p.measureRevision("repo", { fresh: true });
    const coldGit = await p.measureRevision("git-dir", { fresh: true });
    expect(coldRepo.rev).toBe(beforeRepo.rev);
    expect(coldGit.rev).toBe(beforeGit.rev);

    // Running Container with pushRev = 0 must NOT prune unpushed tombstones.
    await p.setPushRev(0);
    await p.writeBytes(`${HARNESS_ROOT}/tmp/unpushed.tmp`, new TextEncoder().encode("x"));
    await p.remove(`${HARNESS_ROOT}/tmp/unpushed.tmp`);
    const runningUnpushed = await p.runCompact({ containerRunning: true, minBlobAgeMs: 0 });
    expect(runningUnpushed.changesDeleted).toBe(0);
  });
});

describe("readCache.revision incremental row reads", () => {
  it("matches full-tree reference across writes, deletes, renames, and cuts rowsRead dramatically", async () => {
    const p = probe();
    // Populate a repo with 45 files + 10 .git files so a full-tree scan costs >100 rowsRead.
    const enc = new TextEncoder();
    for (let i = 0; i < 45; i++) {
      await p.writeBytes(`${REPO_ROOT}/src/pkg${i % 5}/file-${i}.ts`, enc.encode(`export const x = ${i};\n`));
    }
    for (let i = 0; i < 10; i++) {
      await p.writeBytes(`${REPO_ROOT}/.git/objects/00/obj-${i}`, enc.encode(`obj-${i}`));
    }
    // Initial lookup (populates persisted watermark).
    const initRepo = await p.measureRevision("repo");
    expect(initRepo.rev).toBe(initRepo.referenceRev);
    expect(initRepo.referenceRowsRead).toBeGreaterThan(100);
    // Even the initial cold lookup hits the newest node on the very first descending-rev row!
    expect(initRepo.rowsRead).toBeLessThan(30);

    const initGit = await p.measureRevision("git-dir");
    expect(initGit.rev).toBe(initGit.referenceRev);
    expect(initGit.rowsRead).toBeLessThan(30);

    // Repeated poll with no writes: 1 row read.
    const steady = await p.measureRevision("repo");
    expect(steady.rev).toBe(initRepo.rev);
    expect(steady.rowsRead).toBe(1);

    // 5 writes OUTSIDE `/workspace/repo` (simulating periodic `.t3flare/antigravity` snapshots).
    for (let i = 0; i < 5; i++) {
      await p.writeBytes(`${HARNESS_ROOT}/antigravity/conversations/c.db`, enc.encode(`snap-${i}`));
    }
    const afterOutside = await p.measureRevision("repo");
    expect(afterOutside.rev).toBe(initRepo.rev);
    expect(afterOutside.rev).toBe(afterOutside.referenceRev);
    // Incremental scan only inspects the modified nodes outside repo (far fewer than >100 rows).
    expect(afterOutside.rowsRead).toBeLessThan(40);

    // Cold wake (fresh readCache instance) after persisted watermark: O(1) rows read!
    const coldAfterOutside = await p.measureRevision("repo", { fresh: true });
    expect(coldAfterOutside.rev).toBe(initRepo.rev);
    expect(coldAfterOutside.rowsRead).toBeLessThan(20);

    // Write inside repo, delete inside repo, rename into repo — all match reference exactly.
    await p.writeBytes(`${REPO_ROOT}/src/new.ts`, enc.encode("new"));
    const afterWrite = await p.measureRevision("repo");
    expect(afterWrite.rev).toBe(afterWrite.referenceRev);
    expect(afterWrite.rev).toBeGreaterThan(initRepo.rev);
    expect(afterWrite.rowsRead).toBeLessThan(30);

    await p.remove(`${REPO_ROOT}/src/new.ts`);
    const afterDelete = await p.measureRevision("repo");
    expect(afterDelete.rev).toBe(afterDelete.referenceRev);
    expect(afterDelete.rev).toBeGreaterThan(afterWrite.rev);
    expect(afterDelete.rowsRead).toBeLessThan(30);

    await p.writeBytes(`${HARNESS_ROOT}/tmp/moved.ts`, enc.encode("moved"));
    await p.rename(`${HARNESS_ROOT}/tmp/moved.ts`, `${REPO_ROOT}/src/moved.ts`);
    const afterRename = await p.measureRevision("repo");
    expect(afterRename.rev).toBe(afterRename.referenceRev);
    expect(afterRename.rev).toBeGreaterThan(afterDelete.rev);
    expect(afterRename.rowsRead).toBeLessThan(30);

    // `.git` revision stayed unchanged during non-.git repo edits, then advances on `.git` edit.
    const gitBefore = await p.measureRevision("git-dir");
    expect(gitBefore.rev).toBe(initGit.rev);
    expect(gitBefore.rev).toBe(gitBefore.referenceRev);

    await p.writeBytes(`${REPO_ROOT}/.git/index`, enc.encode("idx"));
    const gitAfter = await p.measureRevision("git-dir");
    expect(gitAfter.rev).toBe(gitAfter.referenceRev);
    expect(gitAfter.rev).toBeGreaterThan(initGit.rev);
    expect(gitAfter.rowsRead).toBeLessThan(30);

    // Tied-rev storm (directory rename stamps 52 nodes + 52 tombstones with the exact same `rev` outside `.git`):
    // lazy cursor iteration stays linear (~4 rows/node ≈ 200 rows; quadratic pagination on 52 tied rows would be >1,300)
    // and matches reference exactly.
    await p.rename(`${REPO_ROOT}/src`, `${REPO_ROOT}/src-renamed`);
    const gitAfterRename = await p.measureRevision("git-dir");
    expect(gitAfterRename.rev).toBe(gitAfter.rev);
    expect(gitAfterRename.rev).toBe(gitAfterRename.referenceRev);
    expect(gitAfterRename.rowsRead).toBeLessThan(400);
  });
});

describe("WorkspaceDO.compact", () => {
  it("reclaims dead VFS storage on a live WorkspaceDO and refuses a destroyed one", async () => {
    const name = `compact-${crypto.randomUUID()}`;
    const ws = () => bindings.WORKSPACE.get(bindings.WORKSPACE.idFromName(name));
    expect(await ws().makeEmpty({ id: name })).toEqual({ ok: null });

    // Create `${HARNESS_ROOT}/tmp/fresh.tmp` too: `sweepTempFiles()` must NOT bump `vfs_meta.rev` when
    // `${HARNESS_ROOT}/tmp` exists with only fresh files, otherwise the second `compact()` could never skip.
    expect(
      await ws().fs({ op: "write", path: `${HARNESS_ROOT}/tmp/fresh.tmp`, data: new TextEncoder().encode("ok") }),
    ).toEqual({
      ok: null,
    });
    const path = `${HARNESS_ROOT}/antigravity/conversations/live.db`;
    const chunkSize = 128 * 1024;
    let latest = payload(chunkSize, 0);
    for (let i = 1; i <= 4; i++) {
      latest = payload(chunkSize, i);
      expect(await ws().fs({ op: "write", path, data: latest })).toEqual({ ok: null });
    }

    // Explicit `compact()` reclaims unreferenced blobs (mutating `fs` writes never schedule idle compaction)
    // and leaves SQLite size well below the 4 × 128 KiB (512 KiB) pre-compaction footprint.
    const compact = await ws().compact();
    expect(compact.skipped).toBeUndefined();
    expect(compact.complete).toBe(true);
    expect(compact.blobsDeleted).toBeGreaterThanOrEqual(3);
    expect(compact.sizeAfter).toBeLessThan(compact.sizeBefore / 2);

    // Second compact with `${HARNESS_ROOT}/tmp` present and no new writes skips cleanly as already-compacted.
    const noop = await ws().compact();
    expect(noop.skipped).toBe("already-compacted");

    // Additional overwrites advance the revision past `#fullBaseline`, so a subsequent `compact()` reclaims them.
    for (let i = 5; i <= 7; i++) {
      latest = payload(chunkSize, i);
      expect(await ws().fs({ op: "write", path, data: latest })).toEqual({ ok: null });
    }
    const second = await ws().compact();
    expect(second.blobsDeleted).toBeGreaterThanOrEqual(3);
    expect(second.sizeAfter).toBeLessThan(second.sizeBefore / 2);

    const read = await ws().fs({ op: "read", path });
    expect("ok" in read && (read.ok as Uint8Array).byteLength).toBe(latest.byteLength);

    expect(await ws().destroy()).toEqual({ destroyed: true });
    await expect(
      (async () => {
        for (let attempt = 0; ; attempt++) {
          try {
            return await ws().compact();
          } catch (error) {
            if (attempt >= 5 || String(error).includes("this Workspace was deleted")) throw error;
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
        }
      })(),
    ).rejects.toThrow("this Workspace was deleted");
  });
});
