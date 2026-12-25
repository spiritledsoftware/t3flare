// @effect-diagnostics cryptoRandomUUID:off
// R2-02: verifies readCache.touch() 5-minute write throttling, byte-capped in-memory hot-hit memo (<=128 KiB/entry,
// <=2 MiB total, <=64 entries), DELETE ... RETURNING key eviction sync, lazy upper-bound rowCount across upserts,
// and in-memory cache resets on readCache.reset() and WorkspaceDO.#revive().
import { env } from "cloudflare:workers";
import { REPO_ROOT } from "@t3flare/workspace-client";
import { describe, expect, it } from "vitest";

import { HOT_MAX_ENTRY_CHARS } from "../src/workspace/readCache.ts";
import type { StorageSpyWorkspaceDO, VfsProbe } from "./workerd.fixture.ts";

const bindings = env as unknown as {
  VFS_PROBE: DurableObjectNamespace<VfsProbe>;
  WORKSPACE_SPY: DurableObjectNamespace<StorageSpyWorkspaceDO>;
};

const probe = () => bindings.VFS_PROBE.get(bindings.VFS_PROBE.newUniqueId());
const spy = (name: string) => bindings.WORKSPACE_SPY.get(bindings.WORKSPACE_SPY.idFromName(name));

describe("readCache touch throttle, hot-hit memo, eviction sync, and #revive() reset (R2-02)", () => {
  it("cuts SQLite reads and UPDATE writes by 98-100% across 50 repeated cache hits within 1 min", async () => {
    const result = await probe().testReadCacheHitBenchmark();

    // BEFORE baseline: 50 SELECTs (50 rowsRead) + 50 UPDATEs (50 rowsRead PK lookup + 100 rowsWritten: PK + used_at index).
    expect(result.before).toEqual({
      selects: 50,
      updates: 50,
      rowsRead: 100,
      rowsWritten: 100,
    });

    // AFTER (warm): 0 SQLite reads (-100%) and 0 SQLite writes (-100%).
    expect(result.afterWarm).toEqual({
      selects: 0,
      updates: 0,
      rowsRead: 0,
      rowsWritten: 0,
      allMatched: true,
    });

    // AFTER (cold instance, fresh used_at < 5m): 1 SELECT (-99% rowsRead) and 0 UPDATEs (-100% rowsWritten).
    expect(result.afterColdFresh).toEqual({
      selects: 1,
      updates: 0,
      rowsRead: 1,
      rowsWritten: 0,
      allMatched: true,
    });

    // AFTER (cold instance, stale used_at >= 5m): 1 SELECT + 1 UPDATE (2 rowsRead [-98%], 2 rowsWritten [-98%]).
    expect(result.afterColdStale).toEqual({
      selects: 1,
      updates: 1,
      rowsRead: 2,
      rowsWritten: 2,
      allMatched: true,
    });

    // Advancing clock +5m triggers 1 throttled UPDATE (1 rowRead PK lookup, 2 rowsWritten) while serving read from hotCache (0 SELECTs).
    expect(result.afterThrottleWindow).toEqual({
      selects: 0,
      updates: 1,
      rowsRead: 1,
      rowsWritten: 2,
    });
  });

  it("enforces <=128 KiB per-entry cap, <=2 MiB total LRU byte cap, <=64 count cap, and evicts stale hot entries on oversize put", async () => {
    const result = await probe().testReadCacheByteCaps();

    // >128 KiB entry skips hotCache (reads from SQLite), yet still throttles touch() writes via lastUsedAt.
    expect(result.oversizeSkippedHotReadCount).toBeGreaterThan(0);
    expect(result.oversizeTouchThrottledWrites).toBe(0);
    expect(result.oversizeTouchAfterWindowWrites).toBe(2);

    // Overwriting a small hot-cached entry (rev 1) with an oversized answer (rev 2) never serves stale rev 1.
    expect(result.overwriteSmallWithOversizeRev).toBe(2);
    expect(result.overwriteSmallWithOversizeLen).toBe(HOT_MAX_ENTRY_CHARS + 1);

    // 16 * 128 KiB === 2 MiB fit in hotCache with 0 SQLite reads; 17th evicts LRU (cap-1) while keeping promoted cap-0 & cap-16 hot.
    expect(result.sixteenFitReads).toBe(0);
    expect(result.promotedZeroReads).toBe(0);
    expect(result.newestSixteenReads).toBe(0);
    expect(result.evictedOneReads).toBeGreaterThan(0);

    // 65 small entries exceed HOT_MAX_ENTRIES (64), evicting oldest (cnt-0) while keeping newest hot.
    expect(result.countCapNewestReads).toBe(0);
    expect(result.countCapOldestReads).toBeGreaterThan(0);
  });

  it("syncs SQLite evictions via DELETE ... RETURNING key and uses lazy upper-bound rowCount across upserts", async () => {
    const result = await probe().testReadCacheEvictionAndUpsert();

    expect(result.evictedKeysSeenAsUndefined).toBe(true);
    expect(result.survivingReadsFromHotCache).toBe(0);
    expect(result.warmUpsertSelects).toBe(0);
    expect(result.warmUpsertDeletes).toBe(0);
    expect(result.rowsAfterWarmUpserts).toBe(5);
    expect(result.coldUpsertDeletes).toBe(0);
    expect(result.rowsAfterColdUpserts).toBe(5);
    expect(result.rowsAfterSixthKey).toBe(5);
    expect(result.evictedAfterSixthUndefined).toBe(true);
  });

  it("keeps primeKeeps eviction coherence exact when SQLite evicts older reads", async () => {
    const result = await probe().primeKeeps(10, 8, ["main", "feat/a", "feat/b"]);
    expect(result.primed.length).toBeGreaterThan(0);
    expect(result.primed.every(([, kept]) => kept)).toBe(true);
    expect(result.othersLeft).toBe(10 - result.primed.length);
  });

  it("resets all in-memory state on readCache.reset() and WorkspaceDO.#revive()", async () => {
    const resetResult = await probe().testReadCacheReset();
    expect(resetResult).toEqual({
      hitBeforeReset: true,
      undefinedAfterReset: true,
      recoveredAfterDropTable: true,
    });

    // End-to-end WorkspaceDO.#revive() test via makeEmpty(): warm #reads hotCache, wipe SQLite rows,
    // verify hotCache served before #revive(), then trigger #revive() and verify stale stdout is NOT served.
    const name = `revive-reads-${crypto.randomUUID()}`;
    const ws = spy(name);
    const argv = ["status", "--porcelain=v2"];
    expect(await ws.makeEmpty({ id: name })).toEqual({ ok: null });
    await ws.seedGitRead(argv, "cached-before-revive\n");

    const first = await ws.git({ argv, cwd: REPO_ROOT, startContainer: false });
    expect(first).toMatchObject({ ran: true, exitCode: 0, stdout: "cached-before-revive\n", cached: true });

    // Remove the row from SQLite while keeping the DO isolate alive: hotCache still holds it prior to #revive().
    await ws.clearGitReadsTable();
    const fromHotCache = await ws.git({ argv, cwd: REPO_ROOT, startContainer: false });
    expect(fromHotCache).toMatchObject({ ran: true, exitCode: 0, stdout: "cached-before-revive\n", cached: true });

    // Provisioning calls #revive() -> #reads.reset() + #staleMemo.clear().
    expect(await ws.makeEmpty({ id: name })).toEqual({ ok: null });
    const afterRevive = await ws.git({ argv, cwd: REPO_ROOT, startContainer: false });
    expect(afterRevive).toMatchObject({ ran: false, reason: "container_stopped" });
  });
});
