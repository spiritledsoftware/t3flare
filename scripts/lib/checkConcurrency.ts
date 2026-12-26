// Concurrency bound for `scripts/check.ts` (both `vp run --concurrency-limit` and `--changed`'s worker pool).
// Dependency-free: `scripts/check.ts` runs before anything but pnpm is set up.

/** Upper bound on concurrent check tasks so high-core machines do not spawn unbounded parallel toolchains. */
export const MAX_CONCURRENCY_LIMIT = 16;

/** Lower bound on concurrent check tasks so single-core environments still make steady progress. */
export const MIN_CONCURRENCY_LIMIT = 2;

const POSITIVE_INTEGER = /^\d+$/;

/**
 * Resolves the task concurrency limit from `CHECK_CONCURRENCY` (if set to a positive integer `>= 1`) or from the
 * machine's available parallelism clamped to `[MIN_CONCURRENCY_LIMIT, MAX_CONCURRENCY_LIMIT]`.
 */
export const resolveConcurrencyLimit = (availableParallelism: number, envValue?: string): number => {
  const trimmed = envValue?.trim();
  if (trimmed !== undefined && POSITIVE_INTEGER.test(trimmed)) {
    const parsed = Number(trimmed);
    if (Number.isSafeInteger(parsed) && parsed >= 1) return parsed;
  }

  const cpus =
    Number.isFinite(availableParallelism) && availableParallelism > 0
      ? Math.floor(availableParallelism)
      : MIN_CONCURRENCY_LIMIT;
  return Math.max(MIN_CONCURRENCY_LIMIT, Math.min(MAX_CONCURRENCY_LIMIT, cpus));
};
