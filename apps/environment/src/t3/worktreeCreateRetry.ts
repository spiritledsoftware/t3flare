// @effect-diagnostics globalConsole:off
// Bounded retry with exponential backoff for transient cloud failures during `GitVcsDriver.createWorktree` and
// `GitVcsDriver.createBranch`: Durable Object code-update resets, Container/computer transport reconnects, and t3's
// 30 s default git timeout when a cold project Container is still booting. Layered over stock `GitVcsDriver`
// (ADR-0001) so `t3code` stays unmodified. Retries are idempotent and fail closed: before attempt 1 a live git probe
// confirms whether `newBranch` was absent; recovery deletes an orphaned branch only when we know this call created (or
// could have created) it, it still points at `startPoint`, and live `worktree list --porcelain` confirms no worktree
// has it checked out — never touching any pre-existing branch belonging to the Owner.
import type { GitCommandError } from "@t3tools/contracts/git";
import { startRefusal } from "@t3flare/workspace-client";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as GitVcsDriver from "t3/src/vcs/GitVcsDriver.ts";

import { GIT_START_CONTAINER_ENV, parseWorktreeList } from "../agents/gitRoutes.ts";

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

/** Router env marker ensuring pre-flight and recovery git probes query the live Container, never stale/stopped cache. */
const LIVE_GIT_ENV: Readonly<Record<string, string>> = { [GIT_START_CONTAINER_ENV]: "1" };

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

/** Transient Cloudflare Durable Object, `@cloudflare/computer`, capnweb RPC, Container, and timeout signatures. */
const TRANSIENT_PATTERNS: ReadonlyArray<RegExp> = [
  /Durable Object (?:reset|was reset|is overloaded|restarted)/i,
  /Durable Object(?:'s)? isolate exceeded/i,
  /Network connection lost/i,
  /The RPC receiver\b.*\bdisconnected/i,
  /cannot resolve\b.*\bDurable Object/i,
  /\bWorkspacePreDispatchTransportError\b/,
  /\bWorkspaceTransportError\b/,
  /shell\.exec transport failed/i,
  /RPC session was shut down/i,
  /RPC was canceled/i,
  /RPC stub after it has been disposed/i,
  /WebSocket is not open/i,
  /WebSocket closed/i,
  /container exited/i,
  /connection refused/i,
  /sync: peer withdrew pack transport mid-operation/i,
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
      if (current.name.length > 0 && current.name !== "Error") texts.push(current.name);
      texts.push(current.message);
      if (current.cause !== undefined) queue.push({ value: current.cause, depth: next.depth + 1 });
    }
    const record = current as Record<string, unknown>;
    if (
      typeof record.name === "string" &&
      !(current instanceof Error) &&
      record.name.length > 0 &&
      record.name !== "Error"
    ) {
      texts.push(record.name);
    }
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
 * Whether `error` is a transient cloud failure (Durable Object reset/overload, `@cloudflare/computer` / capnweb
 * disconnect, Container connect/reconnect failure, or git command timeout) that may succeed on retry. Semantic git
 * failures (`error.reason`), Container budget/closed-gate refusals (`startRefusal`), and permanent Workspace refusals
 * always return `false`.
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
 * Whether `operation` is at or after branch creation in `createWorktree` / `createBranch` (excluding earlier
 * read-only pre-probes such as `checkRoot`, `checkTracked`, `capabilities`, `readConfigValue`, and
 * `resolveBranchName.*`).
 */
const operationReachedBranchCreation = (operation: string): boolean =>
  operation === "GitVcsDriver.createWorktree" ||
  operation === "GitVcsDriver.createBranch" ||
  operation.startsWith("GitVcsDriver.createWorktree.createBranch") ||
  operation.startsWith("GitVcsDriver.createBranch.") ||
  operation === "GitVcsDriver.createWorktree.sparseCheckout" ||
  operation === "GitVcsDriver.createWorktree.checkout";

/**
 * Probes live git before attempt 1 to confirm whether `refs/heads/${branchName}` is absent. Fails closed (`false`) on
 * any error, Container refusal, or unexpected exit code so recovery never deletes a pre-existing branch.
 */
const probeBranchAbsent = Effect.fn("t3flare.worktreeCreateRetry.probeBranchAbsent")(function* (
  stock: GitVcsDriver.GitVcsDriver["Service"],
  cwd: string,
  branchName: string,
) {
  const result = yield* stock
    .execute({
      operation: "t3flare.worktreeCreateRetry.probeBranchAbsent",
      cwd,
      args: ["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`],
      env: LIVE_GIT_ENV,
      allowNonZeroExit: true,
    })
    .pipe(Effect.option);
  if (Option.isNone(result)) return false;
  // `git show-ref --verify --quiet <ref>` exits 0 when the ref exists and 1 when it does not; 128 means failure.
  return result.value.exitCode === 1;
});

/** Resolves `revision^{commit}` against live git (never stale/stopped cache); returns `null` on missing or error. */
const resolveLiveCommit = Effect.fn("t3flare.worktreeCreateRetry.resolveLiveCommit")(function* (
  stock: GitVcsDriver.GitVcsDriver["Service"],
  cwd: string,
  revision: string,
) {
  const result = yield* stock
    .execute({
      operation: "t3flare.worktreeCreateRetry.resolveCommit",
      cwd,
      args: ["rev-parse", "--verify", "--quiet", `${revision}^{commit}`],
      env: LIVE_GIT_ENV,
      allowNonZeroExit: true,
    })
    .pipe(Effect.option);
  if (Option.isNone(result) || result.value.exitCode !== 0) return null;
  const sha = result.value.stdout.trim();
  return sha.length > 0 ? sha : null;
});

/**
 * Removes a partially created local branch `branchName` left behind by an earlier transiently failed attempt, ONLY
 * when live git confirms it resolves to the exact same commit as `startPoint` and live `git worktree list --porcelain`
 * returns at least one worktree entry with none holding `refs/heads/${branchName}`. Returns `true` iff deleted.
 */
const cleanupPartialBranch = Effect.fn("t3flare.worktreeCreateRetry.cleanupPartialBranch")(function* (
  stock: GitVcsDriver.GitVcsDriver["Service"],
  cwd: string,
  branchName: string,
  startPoint: string,
) {
  const existingSha = yield* resolveLiveCommit(stock, cwd, `refs/heads/${branchName}`);
  if (existingSha === null) return false;

  const resolvedStart = startPoint === "-" ? "@{-1}" : startPoint;
  const targetSha = yield* resolveLiveCommit(stock, cwd, resolvedStart);
  if (targetSha === null || existingSha !== targetSha) return false;

  const worktreeList = yield* stock
    .execute({
      operation: "t3flare.worktreeCreateRetry.listWorktrees",
      cwd,
      args: ["worktree", "list", "--porcelain"],
      env: LIVE_GIT_ENV,
      allowNonZeroExit: true,
    })
    .pipe(Effect.option);
  if (Option.isNone(worktreeList) || worktreeList.value.exitCode !== 0) return false;

  const entries = parseWorktreeList(worktreeList.value.stdout, false);
  // Fail closed when `worktree list --porcelain` yields no entries: a valid repo always lists at least its main entry.
  if (entries.length === 0) return false;

  const fullRef = `refs/heads/${branchName}`;
  if (entries.some((entry) => entry.branch === fullRef)) return false;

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
 * failures (Durable Object resets, Container/computer reconnects, and git timeouts) and idempotently recover from
 * branches left behind by transiently interrupted attempts.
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
    readonly didCreateBranch?: () => boolean;
    readonly attemptRun: () => Effect.Effect<A, GitCommandError>;
  }) =>
    Effect.gen(function* () {
      const branchAbsentBeforeStart =
        params.newBranch !== undefined ? yield* probeBranchAbsent(stock, params.cwd, params.newBranch) : false;
      let hadTransientFailure = false;
      let mayHaveCreatedBranch = false;

      for (let attempt = 1; ; attempt++) {
        if (attempt > 1 && params.newBranch !== undefined && (mayHaveCreatedBranch || params.didCreateBranch?.())) {
          yield* cleanupPartialBranch(stock, params.cwd, params.newBranch, params.startPoint);
        }

        const outcome = yield* Effect.result(params.attemptRun());
        if (outcome._tag === "Success") return outcome.success;
        const error = outcome.failure;

        if (params.isClaimed?.() === true) return yield* Effect.fail(error);

        const transient = isTransientWorktreeCreateError(error);
        if (transient) {
          hadTransientFailure = true;
          if (
            params.didCreateBranch?.() === true ||
            (branchAbsentBeforeStart && operationReachedBranchCreation(error.operation))
          ) {
            mayHaveCreatedBranch = true;
          }
        }

        // If an earlier attempt failed transiently at/after branch creation (or after `onBranchCreated` fired), the
        // next attempt can observe `branch_already_exists` if the in-flight branch write landed after the pre-attempt
        // check. Only attempt cleanup when we know the branch did not pre-exist (or we created it) and it still
        // matches `startPoint` without being checked out in any worktree.
        let recoveredPartialBranch = false;
        if (
          !transient &&
          hadTransientFailure &&
          (mayHaveCreatedBranch || params.didCreateBranch?.() === true) &&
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
    createWorktree: (input, options) =>
      Effect.suspend(() => {
        let claimed = false;
        let branchCreatedByUs = false;
        const wrappedOptions: GitVcsDriver.CreateWorktreeOptions = {
          ...options,
          progress: {
            ...options?.progress,
            onBranchCreated: () =>
              (options?.progress?.onBranchCreated?.() ?? Effect.void).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    branchCreatedByUs = true;
                  }),
                ),
              ),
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
          didCreateBranch: () => branchCreatedByUs,
          attemptRun: () => stock.createWorktree(input, wrappedOptions),
        });
      }),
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
