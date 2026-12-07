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
    const chunkSize = 512 * 1024;
    let latest = payload(chunkSize, 0);

    // Simulate periodic `VACUUM INTO` snapshots overwriting a 512 KiB file 8 times (~4 MiB of dead blobs).
    for (let version = 1; version <= 8; version++) {
      latest = payload(chunkSize, version);
      const tmp = `${HARNESS_ROOT}/antigravity/conversations/.chat.db.${version}.tmp`;
      await p.writeBytes(tmp, latest);
      await p.rename(tmp, snapPath);
    }

    const beforeCounts = await p.vfsCounts();
    const sizeBefore = await p.databaseSize();
    expect(beforeCounts.blobs).toBeGreaterThanOrEqual(8);
    expect(sizeBefore).toBeGreaterThan(3 * 1024 * 1024);

    const result = await p.runCompact({ containerRunning: false, minBlobAgeMs: 0 });
    expect(result.skipped).toBeUndefined();
    expect(result.complete).toBe(true);
    expect(result.blobsDeleted).toBeGreaterThanOrEqual(7);
    expect(result.blobBytesFreed).toBeGreaterThanOrEqual(7 * chunkSize);
    expect(result.changesDeleted).toBeGreaterThanOrEqual(8);

    const afterCounts = await p.vfsCounts();
    expect(afterCounts.blobs).toBe(1);
    expect(afterCounts.blobBytes).toBe(1);
    expect(result.sizeAfter).toBeLessThan(sizeBefore / 2);

    // Live file remains byte-for-byte intact.
    const readBack = await p.readBytes(snapPath);
    expect(readBack.byteLength).toBe(latest.byteLength);
    expect(readBack.every((byte, idx) => byte === latest[idx])).toBe(true);
  });

  it("skips compaction while a sync operation is active and respects minBlobAgeMs", async () => {
    const p = probe();
    const file = `${HARNESS_ROOT}/opencode/opencode.db`;
    await p.writeBytes(file, payload(128 * 1024, 1));
    await p.writeBytes(file, payload(128 * 1024, 2));

    // Active sync operation must block compaction completely.
    await p.setSyncActive(true);
    const blocked = await p.runCompact({ containerRunning: true, minBlobAgeMs: 0 });
    expect(blocked.skipped).toBe("sync-active");
    expect(blocked.blobsDeleted).toBe(0);
    await p.setSyncActive(false);

    // Online grace window protects recently-written unreferenced blobs.
    const onlineRecent = await p.runCompact({
      containerRunning: true,
      minBlobAgeMs: 5 * 60_000,
      now: Date.now(),
    });
    expect(onlineRecent.blobsDeleted).toBe(0);

    // Once past the grace window, unreferenced blobs are collected.
    const onlineOld = await p.runCompact({
      containerRunning: true,
      minBlobAgeMs: 5 * 60_000,
      now: Date.now() + 10 * 60_000,
    });
    expect(onlineOld.blobsDeleted).toBeGreaterThan(0);

    const back = await p.readBytes(file);
    expect(back).toEqual(payload(128 * 1024, 2));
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
    // Populate a repo with 250 files + 50 .git files so a full-tree scan costs >600 rowsRead.
    const enc = new TextEncoder();
    for (let i = 0; i < 250; i++) {
      await p.writeBytes(`${REPO_ROOT}/src/pkg${i % 10}/file-${i}.ts`, enc.encode(`export const x = ${i};\n`));
    }
    for (let i = 0; i < 50; i++) {
      await p.writeBytes(`${REPO_ROOT}/.git/objects/00/obj-${i}`, enc.encode(`obj-${i}`));
    }
    // Initial lookup (populates persisted watermark).
    const initRepo = await p.measureRevision("repo");
    expect(initRepo.rev).toBe(initRepo.referenceRev);
    expect(initRepo.referenceRowsRead).toBeGreaterThan(500);
    // Even the initial cold lookup hits the newest node on the very first descending-rev row!
    expect(initRepo.rowsRead).toBeLessThan(30);

    const initGit = await p.measureRevision("git-dir");
    expect(initGit.rev).toBe(initGit.referenceRev);
    expect(initGit.rowsRead).toBeLessThan(30);

    // Repeated poll with no writes: 1 row read.
    const steady = await p.measureRevision("repo");
    expect(steady.rev).toBe(initRepo.rev);
    expect(steady.rowsRead).toBe(1);

    // 20 writes OUTSIDE `/workspace/repo` (simulating periodic `.t3flare/antigravity` snapshots).
    for (let i = 0; i < 20; i++) {
      await p.writeBytes(`${HARNESS_ROOT}/antigravity/conversations/c.db`, enc.encode(`snap-${i}`));
    }
    const afterOutside = await p.measureRevision("repo");
    expect(afterOutside.rev).toBe(initRepo.rev);
    expect(afterOutside.rev).toBe(afterOutside.referenceRev);
    // Incremental scan only inspects the 1 modified node outside repo (far fewer than >600 rows).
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
  });
});

describe("WorkspaceDO.compact", () => {
  it("reclaims dead VFS storage on a live WorkspaceDO and refuses a destroyed one", async () => {
    const name = `compact-${crypto.randomUUID()}`;
    const ws = () => bindings.WORKSPACE.get(bindings.WORKSPACE.idFromName(name));
    expect(await ws().makeEmpty({ id: name })).toEqual({ ok: null });

    const path = `${HARNESS_ROOT}/antigravity/conversations/live.db`;
    let latest = payload(256 * 1024, 0);
    for (let i = 1; i <= 6; i++) {
      latest = payload(256 * 1024, i);
      expect(await ws().fs({ op: "write", path, data: latest })).toEqual({ ok: null });
    }

    // Explicit `compact()` reclaims any remaining unreferenced blobs (if idle compaction hasn't already drained them)
    // and leaves SQLite size well below the 6 × 256 KiB (~1.5 MiB) pre-compaction footprint.
    const compact = await ws().compact();
    expect(compact.skipped).toBeUndefined();
    expect(compact.complete).toBe(true);
    expect(compact.sizeAfter).toBeLessThan(700 * 1024);

    // Writing more overwrites after the first wake's idle compact has already run, then calling `compact()` directly,
    // deterministically exercises explicit compaction.
    for (let i = 7; i <= 11; i++) {
      latest = payload(256 * 1024, i);
      expect(await ws().fs({ op: "write", path, data: latest })).toEqual({ ok: null });
    }
    const second = await ws().compact();
    expect(second.blobsDeleted).toBeGreaterThanOrEqual(5);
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
