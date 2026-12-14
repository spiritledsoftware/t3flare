// Verifies cold-boot fetchCursor alignment (`advanceFetchCursor`) against a real `@cloudflare/computer` Workspace in
// real workerd Durable Object SQLite:
// - Without aligning `fetchRev` after cold-boot push, the first pull starts at rev 0 and rolls back newer DO writes
//   with the stale cold-boot-pushed copy.
// - With `advanceFetchCursor`, the first pull starts past the cold-boot push rev, preserves newer DO writes, and pulls
//   only Container writes (e.g. `.git/refs/heads/main` and `.git/logs/HEAD`) minted after the cold-boot push.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import type { VfsProbe } from "./workerd.fixture.ts";

const bindings = env as unknown as {
  VFS_PROBE: DurableObjectNamespace<VfsProbe>;
};

const probe = () => bindings.VFS_PROBE.get(bindings.VFS_PROBE.newUniqueId());

describe("cold-boot fetchCursor alignment", () => {
  it("prevents stale rollback of newer DO writes and pulls only post-push Container commits", async () => {
    // Baseline without alignment: first pull starts at rev 0 and rolls back `do-side.txt` to the cold-boot version.
    const unaligned = await probe().testColdBootFetchCursorAlignment({ alignCursor: false });
    expect(unaligned.fetchRevBeforePull).toBe(0);
    expect(unaligned.fetchAfterRev).toBe(0);
    expect(unaligned.doOnlyFileAfterPull).toBe("cold-boot-v1\n");

    // With alignment: first pull starts at the post-push remote rev, preserves `newer-do-v2`, and pulls only the 2 new
    // Container commit entries (`.git/logs/HEAD` and `.git/refs/heads/main`).
    const aligned = await probe().testColdBootFetchCursorAlignment({ alignCursor: true });
    expect(aligned.fetchRevBeforePull).toBeGreaterThan(2);
    expect(aligned.fetchAfterRev).toBe(aligned.fetchRevBeforePull);
    expect(aligned.pulledEntries).toBe(2);
    expect(aligned.fetchRevAfterPull).toBe(aligned.fetchRevBeforePull + 2);
    expect(aligned.doOnlyFileAfterPull).toBe("newer-do-v2\n");
    expect(aligned.containerCommitRefAfterPull).toBe("723fdbe\n");
    expect(aligned.containerCommitLogAfterPull).toBe("723fdbe committed\n");
  });
});
