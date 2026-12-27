// The Container mount's per-file cap in a failed clone (issue #237): computerd's FUSE mount returns EFBIG past 256 MiB,
// so a clone whose pack or file is larger stops at git's "File too large"; the answer names the limit and its value.
import { describe, expect, it } from "vitest";

import {
  cloneFailureStderr,
  MOUNT_FILE_TOO_LARGE,
  MOUNT_MAX_FILE_BYTES,
  pastMountLimit,
} from "../src/workspace/mountLimit.ts";

describe("the Container mount's per-file cap in a failed clone", () => {
  it("names the limit and its value after git's File too large, and leaves other failures and successes alone", () => {
    const efbig =
      "Cloning into 'repo'...\nfatal: write error: File too large\nfatal: fetch-pack: invalid index-pack output\n";
    expect(MOUNT_MAX_FILE_BYTES).toBe(256 * 1024 * 1024);
    expect(pastMountLimit(efbig)).toBe(true);
    expect(MOUNT_FILE_TOO_LARGE.startsWith("fatal: t3flare: ")).toBe(true);
    expect(MOUNT_FILE_TOO_LARGE).toContain("256 MiB");
    expect(cloneFailureStderr(128, efbig)).toBe(`${efbig}${MOUNT_FILE_TOO_LARGE}\n`);

    const refused = "fatal: repository 'https://github.com/o/r.git/' not found\n";
    expect(pastMountLimit(refused)).toBe(false);
    expect(cloneFailureStderr(128, refused)).toBe(refused);
    expect(cloneFailureStderr(0, "Cloning into 'repo'...\n")).toBe("Cloning into 'repo'...\n");
    const noNewline = "fatal: write error: File too large";
    expect(cloneFailureStderr(128, noNewline)).toBe(`${noNewline}\n${MOUNT_FILE_TOO_LARGE}\n`);
  });
});
