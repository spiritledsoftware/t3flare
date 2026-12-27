// The Container mount's per-file cap in a failed clone (issue #237): computerd's FUSE mount returns EFBIG past 256 MiB,
// so a clone whose pack or file is larger stops at git's "File too large"; both WorkspaceDO clone paths must name the limit.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import type { MountEfbigWorkspaceDO } from "./workerd.fixture.ts";

const bindings = env as unknown as { MOUNT_EFBIG_WORKSPACE: DurableObjectNamespace<MountEfbigWorkspaceDO> };

describe("the Container mount's per-file cap in a failed clone", () => {
  it("both clone paths name the 256 MiB limit when the Container returns git's File too large", async () => {
    const name = `mount-efbig-${crypto.randomUUID()}`;
    const ws = () => bindings.MOUNT_EFBIG_WORKSPACE.get(bindings.MOUNT_EFBIG_WORKSPACE.idFromName(name));

    const clone = await ws().clone({ id: name, url: "https://github.com/o/r.git" });
    expect(clone.ran && clone.exitCode).toBe(128);
    if (clone.ran) {
      expect(clone.stderr).toContain("File too large");
      expect(clone.stderr).toContain("256 MiB");
    }

    const worktree = await ws().worktreeClone({ id: name, url: "https://github.com/o/r.git" });
    expect(worktree.ok).toBe(false);
    if (!worktree.ok) {
      expect(worktree.error).toContain("File too large");
      expect(worktree.error).toContain("256 MiB");
    }
  });
});
