// computerd's FUSE mount (computer's Container backend) returns EFBIG for any write past 256 MiB, so a git clone or
// checkout whose pack, or a checked-out file, is larger stops at git's "File too large". The raw stderr names neither
// the limit nor why (ADR-0048: every limit names itself and its value). A project clone's answer keeps raw stderr and
// carries MOUNT_LIMIT as a flag so the Environment's router appends its own single trusted `fatal: t3flare: ` line
// after passing Container stderr through (indented); worktree clone/checkout errors carry the plain explanation, which
// the router wraps in its own `fatal: t3flare: ` refusal line.

/**
 * computerd's per-file cap on the Container's synced mount (`packages/computerd/src/fuse/driver.ts`, `MAX_FILE_BYTES`:
 * 256 MiB in `@cloudflare/computer` 0.9.0 through 0.11.2).
 */
export const MOUNT_MAX_FILE_BYTES = 256 * 1024 * 1024;

/** The value a failed clone's answer carries when git stopped at the mount's per-file cap (GitAnswer.mountLimit). */
export const MOUNT_LIMIT = "mount-file-size";

/** The limit's reason, without the `fatal: t3flare: ` marker: the router puts it on its own trusted stderr line. */
export const MOUNT_FILE_LIMIT_MESSAGE = `the Container mount refuses a file larger than ${
  MOUNT_MAX_FILE_BYTES / (1024 * 1024)
} MiB, and this repository's git pack or one of its files is larger, so the clone or checkout cannot finish`;

/** git's EFBIG (`File too large`) in a clone or checkout's stderr: the mount refused a pack or file this big. */
export const pastMountLimit = (stderr: string): boolean => /\bFile too large\b/.test(stderr);

/** True when this clone or checkout answer stopped at the mount's per-file cap: the answer carries MOUNT_LIMIT. */
export const mountLimitHit = (exitCode: number, stderr: string): boolean => exitCode !== 0 && pastMountLimit(stderr);

/**
 * A failed worktree clone or checkout's error text, with the plain mount limit explanation appended when git stopped at
 * `File too large`; otherwise unchanged. Project clones use `GitAnswer.mountLimit` instead so the router emits one line.
 */
export const cloneFailureStderr = (exitCode: number, stderr: string): string => {
  if (!mountLimitHit(exitCode, stderr)) return stderr;
  return `${stderr}${stderr === "" || stderr.endsWith("\n") ? "" : "\n"}${MOUNT_FILE_LIMIT_MESSAGE}\n`;
};
