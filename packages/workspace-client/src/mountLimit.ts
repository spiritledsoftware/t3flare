// computerd's FUSE mount (computer's Container backend) returns EFBIG for any write past 256 MiB, so a git clone
// whose pack, or a checked-out file, is larger stops at git's "File too large". The raw stderr names neither the limit
// nor why; a failed clone's answer names both (ADR-0048: every limit names itself and its value), and the answer carries
// the limit as a flag so the Environment's router adds its own trusted line: the Container's stderr is passed through
// with its `fatal: t3flare: ` lines indented, so a marker line inside it is never shown to t3.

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
} MiB, and this repository's git pack or one of its files is larger, so the clone cannot finish`;

/** The line a failed clone's stderr gets when git stopped at the mount's per-file cap. */
export const MOUNT_FILE_TOO_LARGE = `fatal: t3flare: ${MOUNT_FILE_LIMIT_MESSAGE}`;

/** git's EFBIG (`File too large`) in a clone's stderr: the mount refused a pack or a checked-out file this big. */
export const pastMountLimit = (stderr: string): boolean => /\bFile too large\b/.test(stderr);

/** True when this clone answer stopped at the mount's per-file cap: the answer carries MOUNT_LIMIT. */
export const mountLimitHit = (exitCode: number, stderr: string): boolean => exitCode !== 0 && pastMountLimit(stderr);

/** A failed clone's stderr, with the mount limit named when git stopped at `File too large`; otherwise unchanged. */
export const cloneFailureStderr = (exitCode: number, stderr: string): string => {
  if (!mountLimitHit(exitCode, stderr)) return stderr;
  return `${stderr}${stderr === "" || stderr.endsWith("\n") ? "" : "\n"}${MOUNT_FILE_TOO_LARGE}\n`;
};
