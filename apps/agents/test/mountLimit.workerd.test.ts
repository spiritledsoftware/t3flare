// The Container mount's per-file cap in a failed clone or checkout (issue #237): computerd's FUSE mount returns EFBIG
// past 256 MiB, so a clone or worktree checkout whose pack or file is larger stops at git's "File too large".
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { MOUNT_LIMIT } from "@t3flare/workspace-client";
import type { MountEfbigWorkspaceDO } from "./workerd.fixture.ts";

const bindings = env as unknown as { MOUNT_EFBIG_WORKSPACE: DurableObjectNamespace<MountEfbigWorkspaceDO> };

describe("the Container mount's per-file cap in a failed clone or checkout", () => {
  it("flags project clone for the router without duplicating stderr, and names the 256 MiB limit on worktree clone and checkout", async () => {
    const name = `mount-efbig-${crypto.randomUUID()}`;
    const ws = () => bindings.MOUNT_EFBIG_WORKSPACE.get(bindings.MOUNT_EFBIG_WORKSPACE.idFromName(name));

    const clone = await ws().clone({ id: name, url: "https://github.com/o/r.git" });
    expect(clone.ran && clone.exitCode).toBe(128);
    if (clone.ran) {
      expect(clone.mountLimit).toBe(MOUNT_LIMIT);
      expect(clone.stderr).toContain("File too large");
      // Raw Container stderr stays untouched here; the router appends the single trusted `fatal: t3flare:` line.
      expect(clone.stderr).not.toContain("256 MiB");
      expect(clone.stderr).not.toContain("fatal: t3flare:");
    }

    const worktree = await ws().worktreeClone({ id: name, url: "https://github.com/o/r.git" });
    expect(worktree.ok).toBe(false);
    if (!worktree.ok) {
      expect(worktree.error).toContain("File too large");
      expect(worktree.error).toContain("256 MiB");
      expect(worktree.error).not.toContain("fatal: t3flare:");
    }

    const bundle = await ws().worktreeBundle({ ref: "main", tips: [], name: "seed" });
    expect(bundle.ok).toBe(false);
    if (!bundle.ok) {
      expect(bundle.error).toContain("File too large");
      expect(bundle.error).toContain("256 MiB");
      expect(bundle.error).not.toContain("fatal: t3flare:");
    }

    const checkout = await ws().worktreeFinish({
      parent: "parent",
      bundle: null,
      ref: "main",
      commit: "0".repeat(40),
      config: [],
    });
    expect(checkout.ok).toBe(false);
    if (!checkout.ok) {
      expect(checkout.error).toContain("File too large");
      expect(checkout.error).toContain("256 MiB");
      expect(checkout.error).not.toContain("fatal: t3flare:");
    }
  });
});
