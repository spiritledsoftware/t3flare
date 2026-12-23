// @effect-diagnostics globalConsole:off
// Bounded retry with exponential backoff for transient cloud failures during `GitVcsDriver.createWorktree` and
// `GitVcsDriver.createBranch`: Durable Object code-update resets, Container reconnects, and t3's 30 s default git
// timeout when a cold project Container is still booting. Layered over stock `GitVcsDriver` (ADR-0001) so `t3code`
// stays unmodified. Retries are idempotent: before retrying (and on `branch_already_exists` after an earlier transient
// failure), a branch left behind at the exact start commit and not checked out in any worktree is removed so the next
// attempt recreates it cleanly without touching any pre-existing user branch.
import type { GitCommandError } from "@t3tools/contracts";
import { startRefusal } from "@t3flare/workspace-client";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as GitVcsDriver from "t3/src/vcs/GitVcsDriver.ts";

import { parseWorktreeList } from "../agents/gitRoutes.ts";

/**
 * Maximum attempts for `GitVcsDriver.createWorktree` and `GitVcsDriver.createBranch` when a transient cloud failure
 * hits (Durable Object code-update reset, Container reconnect, or t3's 30 s default git timeout during a cold
 * Container start). Four attempts (one initial + three retries) span ~127 s under worst-case 30 s cold-start timeouts
 * — exceeding `DEFAULT_CONTAINER_CONNECT_SECONDS` (120 s) — while still failing promptly on a broken Workspace.
 */
export const WORKTREE_CREATE_MAX_ATTEMPTS = 4;

/**
 * Base delay before the first worktree-creation retry, in milliseconds. Doubles on each retry up to
 * `WORKTREE_CREATE_RETRY_MAX_DELAY_MS` (1 s, 2 s, 4 s -> 7 s total wait across three retries): long enough for a
 * resetting Durable Object isolate or reconnecting Container to settle without stalling interactive thread launch.
 */
export const WORKTREE_CREATE_RETRY_BASE_DELAY_MS = 1_000;

/**
 * Cap on per-retry backoff delay during worktree creation, in milliseconds. Guards against unbounded sleep if
 * `WORKTREE_CREATE_MAX_ATTEMPTS` is ever raised.
 */
export const WORKTREE_CREATE_RETRY_MAX_DELAY_MS = 8_000;

/** Maximum cause-chain depth walked when inspecting a `GitCommandError` for transient cloud signatures. */
const MAX_CAUSE_DEPTH = 10;

/** t3's message for a git command that ran out of time (`GitVcsDriverCore.ts` `executeRaw`, fingerprinted U114). */
const T3_TIMED_OUT = "Git command timed out.";

/** Permanent cloud/router errors that must never be retried even if their wording mentions a Container or Workspace. */
const PERMANENT_PATTERNS: ReadonlyArray<RegExp> = [
  /this Workspace was deleted/i,
  /is a Tombstone/i,
  /worktrees live under \/w\/\.wt/i,
  /is a branch of the worktree Workspace/i,
  /is not a Workspace/i,
  /is not supported in the Cloud Environment/i,
  /ContainerBackend\([^)]*\)\s*\[stage=auth\]/i,
];

/** Transient Cloudflare Durable Object, Container transport, and timeout signatures safe to retry. */
const TRANSIENT_PATTERNS: ReadonlyArray<RegExp> = [
  /Durable Object (?:reset|was reset|is overloaded|restarted)/i,
  /Durable Object(?:'s)? isolate exceeded/i,
  /Network connection lost/i,
  /The RPC receiver\b.*\bdisconnected/i,
  /cannot resolve\b.*\bDurable Object/i,
  /ContainerBackend\([^)]*\)(?:: connect failed at stage=(?!auth\b)| \[stage=(?:connect|health|ws)\])/i,
  /the Container did not answer within\b/i,
  /computerd connect timed out/i,
  /\/api upgrade did not arrive within/i,
  /\bcontainer\b.*(?:reconnect|disconnected|connection (?:closed|reset|lost))/i,
  /\b(?:WebSocket|socket)\b.*(?:closed unexpectedly|disconnected|reset|hang up)/i,
  /\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN)\b/,
  /\bCommand timed out\b/i,
];

/** Collects diagnostic strings from `error.detail` and its nested `cause` / Effect `PlatformError` `reason` chain. */
const collectErrorTexts = (error: GitCommandError): ReadonlyArray<string> => {
  const texts: Array<string> = [error.detail];
  const visited = new Set<unknown>();
  const queue: Array<{ readonly value: unknown; readonly depth: number }> = [{ value: error.cause, depth: 0 }];
  while (queue.length > 0) {
    const next = queue.shift()!;
    const current = next.value;
    if (current === undefined || current === null || next.depth >= MAX_CAUSE_DEPTH) continue;
    if (typeof current === "string") {
      texts.push(current);
      continue;
    }
    if (typeof current !== "object" || visited.has(current)) continue;
    visited.add(current);
    if (current instanceof Error) {
      texts.push(current.message);
      if (current.cause !== undefined) queue.push({ value: current.cause, depth: next.depth + 1 });
    }
    const record = current as Record<string, unknown>;
    if (typeof record.description === "string") texts.push(record.description);
    if (typeof record.message === "string" && !(current instanceof Error)) texts.push(record.message);
    if (record.reason !== undefined) queue.push({ value: record.reason, depth: next.depth + 1 });
    if (record.cause !== undefined && !(current instanceof Error)) {
      queue.push({ value: record.cause, depth: next.depth + 1 });
    }
  }
  return texts;
};

/**
 * Whether `error` is a transient cloud failure (Durable Object reset/overload, Container connect/reconnect failure, or
 * git command timeout) that may succeed on retry. Semantic git failures (`error.reason`), Container budget/closed-gate
 * refusals (`startRefusal`), and permanent Workspace refusals always return `false`.
 */
export const isTransientWorktreeCreateError = (error: GitCommandError): boolean => {
  if (error.reason !== undefined) return false;
  if (startRefusal(error) !== undefined) return false;
  const texts = collectErrorTexts(error);
  for (const text of texts) {
    if (startRefusal(text) !== undefined) return false;
    if (PERMANENT_PATTERNS.some((pattern) => pattern.test(text))) return false;
  }
  if (error.detail === T3_TIMED_OUT) return true;
  return texts.some((text) => TRANSIENT_PATTERNS.some((pattern) => pattern.test(text)));
};

/** Exponential backoff delay in ms for 1-based retry `retryIndex`, capped at `maxDelayMs`. */
export const worktreeCreateRetryDelayMs = (
  retryIndex: number,
  baseDelayMs: number = WORKTREE_CREATE_RETRY_BASE_DELAY_MS,
  maxDelayMs: number = WORKTREE_CREATE_RETRY_MAX_DELAY_MS,
): number => Math.min(baseDelayMs * 2 ** Math.max(0, retryIndex - 1), maxDelayMs);

/**
 * Removes a partially created local branch `branchName` left behind by an earlier transiently failed attempt, ONLY when
 * it resolves to the exact same commit as `startPoint` and is not checked out in any worktree (including Worktree
 * Workspaces listed by `git worktree list --porcelain`). Returns `true` iff the orphaned branch was deleted.
 */
const cleanupPartialBranch = Effect.fn("t3flare.worktreeCreateRetry.cleanupPartialBranch")(function* (
  stock: GitVcsDriver.GitVcsDriver["Service"],
  cwd: string,
  branchName: string,
  startPoint: string,
) {
  const existing = yield* stock.resolveCommit({ cwd, revision: `refs/heads/${branchName}` }).pipe(Effect.option);
  if (Option.isNone(existing)) return false;

  const resolvedStart = startPoint === "-" ? "@{-1}" : startPoint;
  const target = yield* stock.resolveCommit({ cwd, revision: resolvedStart }).pipe(Effect.option);
  if (Option.isNone(target) || existing.value.commitSha !== target.value.commitSha) return false;

  const worktreeList = yield* stock
    .execute({
      operation: "t3flare.worktreeCreateRetry.listWorktrees",
      cwd,
      args: ["worktree", "list", "--porcelain"],
    })
    .pipe(Effect.option);
  if (Option.isNone(worktreeList)) return false;

  const fullRef = `refs/heads/${branchName}`;
  if (parseWorktreeList(worktreeList.value.stdout, false).some((entry) => entry.branch === fullRef)) return false;

  return yield* stock.deleteLocalBranch({ cwd, refName: branchName, force: true }).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
});

export interface WorktreeCreateRetryOptions {
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly sleep?: (ms: number) => Effect.Effect<void>;
}

/**
 * Wraps `stock` so `createWorktree` and `createBranch` retry boundedly with exponential backoff on transient cloud
 * failures (Durable Object resets, Container reconnects, and git timeouts) and idempotently recover from branches left
 * behind by transiently interrupted attempts.
 */
export const withWorktreeCreateRetry = (
  stock: GitVcsDriver.GitVcsDriver["Service"],
  retryOptions: WorktreeCreateRetryOptions = {},
): GitVcsDriver.GitVcsDriver["Service"] => {
  const maxAttempts = retryOptions.maxAttempts ?? WORKTREE_CREATE_MAX_ATTEMPTS;
  const baseDelayMs = retryOptions.baseDelayMs ?? WORKTREE_CREATE_RETRY_BASE_DELAY_MS;
  const maxDelayMs = retryOptions.maxDelayMs ?? WORKTREE_CREATE_RETRY_MAX_DELAY_MS;
  const sleep = retryOptions.sleep ?? ((ms: number) => Effect.sleep(ms));

  const runWithRetry = <A>(params: {
    readonly cwd: string;
    readonly newBranch: string | undefined;
    readonly startPoint: string;
    readonly isClaimed?: () => boolean;
    readonly attemptRun: () => Effect.Effect<A, GitCommandError>;
  }) =>
    Effect.gen(function* () {
      let hadTransientFailure = false;

      for (let attempt = 1; ; attempt++) {
        if (attempt > 1 && params.newBranch !== undefined) {
          yield* cleanupPartialBranch(stock, params.cwd, params.newBranch, params.startPoint);
        }

        const outcome = yield* Effect.result(params.attemptRun());
        if (outcome._tag === "Success") return outcome.success;
        const error = outcome.failure;

        if (params.isClaimed?.() === true) return yield* Effect.fail(error);

        const transient = isTransientWorktreeCreateError(error);
        if (transient) hadTransientFailure = true;

        // If an earlier attempt failed transiently after creating `newBranch` (or while it was still in flight on the
        // Container), the next attempt can hit `branch_already_exists` even when the pre-attempt check missed it.
        // Recover only if `cleanupPartialBranch` confirms the branch matches `startPoint` and is not checked out.
        let recoveredPartialBranch = false;
        if (
          !transient &&
          hadTransientFailure &&
          error.reason === "branch_already_exists" &&
          params.newBranch !== undefined &&
          attempt < maxAttempts
        ) {
          recoveredPartialBranch = yield* cleanupPartialBranch(stock, params.cwd, params.newBranch, params.startPoint);
        }

        if (!transient && !recoveredPartialBranch) return yield* Effect.fail(error);

        if (attempt >= maxAttempts) {
          console.warn(
            JSON.stringify({
              t3flare: "worktree-create-retry-exhausted",
              limit: "WORKTREE_CREATE_MAX_ATTEMPTS",
              maxAttempts,
              attempts: attempt,
              operation: error.operation,
              cwd: params.cwd,
              detail: error.detail,
            }),
          );
          return yield* Effect.fail(error);
        }

        const delayMs = worktreeCreateRetryDelayMs(attempt, baseDelayMs, maxDelayMs);
        console.warn(
          JSON.stringify({
            t3flare: "worktree-create-retry",
            attempt,
            maxAttempts,
            delayMs,
            operation: error.operation,
            cwd: params.cwd,
            reason: recoveredPartialBranch ? "partial_branch_recovered" : "transient",
            detail: error.detail,
          }),
        );
        yield* sleep(delayMs);
      }
    });

  return {
    ...stock,
    createWorktree: (input, options) => {
      let claimed = false;
      const wrappedOptions: GitVcsDriver.CreateWorktreeOptions = {
        ...options,
        progress: {
          ...options?.progress,
          onWorktreeClaimed: (worktreePath) =>
            (options?.progress?.onWorktreeClaimed?.(worktreePath) ?? Effect.void).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  claimed = true;
                }),
              ),
            ),
        },
      };
      return runWithRetry({
        cwd: input.cwd,
        newBranch: input.newRefName,
        startPoint: input.refName,
        isClaimed: () => claimed,
        attemptRun: () => stock.createWorktree(input, wrappedOptions),
      });
    },
    createBranch: (input) =>
      runWithRetry({
        cwd: input.cwd,
        newBranch: input.branch,
        startPoint: input.startPoint,
        attemptRun: () => stock.createBranch(input),
      }),
  };
};

/** t3's git driver with resilient retry/backoff on `createWorktree` and `createBranch` (composition). */
export const layerWorktreeCreateRetry = Layer.effect(
  GitVcsDriver.GitVcsDriver,
  Effect.gen(function* () {
    return withWorktreeCreateRetry(yield* GitVcsDriver.GitVcsDriver);
  }),
).pipe(Layer.provide(GitVcsDriver.layer));
