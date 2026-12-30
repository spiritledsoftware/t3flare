// computerd's FUSE mount (computer's Container backend) returns EFBIG for any write past 256 MiB, so a git clone,
// bundle, or checkout whose pack or file is larger stops at git's "File too large". The raw stderr names neither the
// limit nor why (ADR-0049 §4–§5: every limit names itself and its value, and a Cloudflare-forced limit stays, names
// itself, and gets a follow-up to engineer it away). A project clone's answer keeps raw stderr and carries MOUNT_LIMIT
// as a flag so the Environment's router appends its own single trusted `fatal: t3flare: ` line after passing Container
// stderr through (indented); worktree step errors carry the plain explanation, which the router wraps in its own
// `fatal: t3flare: ` refusal line.

/**
 * computerd's per-file cap on the Container's synced mount (`packages/computerd/src/fuse/driver.ts`, `MAX_FILE_BYTES`:
 * 256 MiB in `@cloudflare/computer` 0.9.0 through 0.11.2).
 */
const MOUNT_MAX_FILE_BYTES = 256 * 1024 * 1024;

/** Wire flag on `GitAnswer.mountLimit` when a project clone stopped at the Container mount's per-file cap. */
export const MOUNT_LIMIT = "mount-file-size";

/** The limit's reason, without the `fatal: t3flare: ` marker: the router puts it on its own trusted stderr line. */
export const MOUNT_FILE_LIMIT_MESSAGE = `the Container mount refuses a file larger than ${
  MOUNT_MAX_FILE_BYTES / (1024 * 1024)
} MiB, and this repository's git pack or one of its files is larger, so the clone or checkout cannot finish`;

/**
 * git's local EFBIG (`File too large`) suffix on a non-`remote:` line: matches `fatal: write error: File too large`
 * and `error: unable to create file ... (File too large)`, while ignoring remote hook banners and mid-line paths.
 */
const pastMountLimit = (stderr: string): boolean =>
  /(?:^|\n)(?!remote:)[^\n]*(?::\s*File too large|\(File too large\))\r?(?=\n|$)/.test(stderr);

/** True when a command failed at the Container mount's per-file cap. */
export const mountLimitHit = (exitCode: number, stderr: string): boolean => exitCode !== 0 && pastMountLimit(stderr);

/**
 * A failed worktree step's error text, with the plain mount limit explanation appended when git stopped at EFBIG
 * (`File too large`); otherwise unchanged. Project clones use `GitAnswer.mountLimit` instead so the router emits one
 * trusted line without duplicating stderr.
 */
export const withMountLimitMessage = (stderr: string): string => {
  if (!pastMountLimit(stderr)) return stderr;
  return `${stderr}${stderr === "" || stderr.endsWith("\n") ? "" : "\n"}${MOUNT_FILE_LIMIT_MESSAGE}\n`;
};
