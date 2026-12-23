// @effect-diagnostics nodeBuiltinImport:off
// Transient retry/backoff and idempotent recovery for `GitVcsDriver.createWorktree` and `createBranch`:
// proves against real `GitVcsDriver.layer`, `ProcessRouter.layer`, and real git repos that DO resets,
// Container reconnects, and 30 s git timeouts retry with bounded exponential backoff, permanent errors
// (including Container budget refusals and pre-existing branches) never retry, and partially created
// branches or Worktree Workspaces recover cleanly without deleting pre-existing user work.
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { GitCommandError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ServerConfig from "t3/src/config.ts";
import * as GitVcsDriver from "t3/src/vcs/GitVcsDriver.ts";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { bindEnvironmentServices, type EnvironmentServices } from "../src/agents/bindings.ts";
import * as ProcessRouter from "../src/agents/processRouter.ts";
import type { WorkspaceRecord, WorkspaceState } from "../src/agents/workspaces.ts";
import {
  WORKTREE_CREATE_MAX_ATTEMPTS,
  WORKTREE_CREATE_RETRY_BASE_DELAY_MS,
  withWorktreeCreateRetry,
  type WorktreeCreateRetryOptions,
} from "../src/t3/worktreeCreateRetry.ts";

const REPO_ROOT = "/workspace/repo";
const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "t3flare-wt-retry-")));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

const runRealGit = (cwd: string, args: ReadonlyArray<string>) => {
  try {
    return {
      exitCode: 0,
      stdout: execFileSync("git", args, { cwd, env: ENV, stdio: ["ignore", "pipe", "pipe"] }).toString("utf8"),
      stderr: "",
    };
  } catch (error) {
    const failed = error as { status: number; stdout: Buffer; stderr: Buffer };
    return {
      exitCode: failed.status ?? 1,
      stdout: failed.stdout?.toString("utf8") ?? "",
      stderr: failed.stderr?.toString("utf8") ?? "",
    };
  }
};

const makeProjectRepo = (name: string) => {
  const dir = join(root, name);
  runRealGit(root, ["init", "-q", "-b", "main", dir]);
  fs.writeFileSync(join(dir, "README.md"), `# ${name}\n`);
  runRealGit(dir, ["add", "-A"]);
  runRealGit(dir, ["commit", "-q", "-m", "initial"]);
  const head = runRealGit(dir, ["rev-parse", "HEAD"]).stdout.trim();
  return { dir, head };
};

interface ProjectHarnessOptions {
  readonly onGit?: (run: { readonly argv: ReadonlyArray<string>; readonly cwd: string }) => Promise<
    | {
        readonly ran: true;
        readonly exitCode: number;
        readonly stdout: string;
        readonly stderr: string;
        readonly ms: number;
      }
    | { readonly ran: false; readonly reason: "container_refused" | "container_stopped"; readonly detail: string }
    | undefined
  >;
  readonly onWorktreeClone?: (
    id: string,
  ) => Promise<{ readonly ok: boolean; readonly tips: ReadonlyArray<string>; readonly error?: string }>;
  readonly existingWorktrees?: ReadonlyArray<{ readonly id: string; readonly branch: string; readonly head: string }>;
}

const bindProjectHarness = (dir: string, head: string, options: ProjectHarnessOptions = {}) => {
  const inDir = (word: string) => word.replaceAll(REPO_ROOT, dir);
  const projectRecord = {
    id: "t3flare",
    kind: "project",
    state: "ready",
    host: "github.com",
    owner: "ian-pascoe",
    name: "t3flare",
    cloneUrl: "https://github.com/ian-pascoe/t3flare.git",
    createdAt: 1_763_700_000_000,
    workflows: false,
  } as unknown as WorkspaceRecord;

  const records = new Map<string, WorkspaceRecord>([["t3flare", projectRecord]]);
  const worktreeHeads = new Map<string, { readonly head: string; readonly branch: string }>();
  for (const wt of options.existingWorktrees ?? []) {
    records.set(wt.id, {
      id: wt.id,
      kind: "worktree",
      parent: "t3flare",
      state: "ready",
      branch: wt.branch,
      createdAt: 1_763_700_001_000,
    } as unknown as WorkspaceRecord);
    worktreeHeads.set(wt.id, { head: wt.head, branch: `refs/heads/${wt.branch}` });
  }

  const projectStub = {
    git: async (run: { argv: ReadonlyArray<string>; cwd: string }) => {
      const override = await options.onGit?.(run);
      if (override !== undefined) return override;
      const answer = runRealGit(inDir(run.cwd), run.argv.map(inDir));
      return {
        ran: true as const,
        ...answer,
        stdout: answer.stdout.replaceAll(dir, REPO_ROOT),
        stderr: answer.stderr.replaceAll(dir, REPO_ROOT),
        ms: 0,
      };
    },
    worktreeBundle: async () => ({ ok: true, commit: head, bundle: null, config: [] }),
    fs: async () => ({ ok: null }),
  };

  const worktreeStubFor = (id: string) => ({
    worktreeClone: async () =>
      options.onWorktreeClone !== undefined ? options.onWorktreeClone(id) : { ok: true, tips: [head] },
    worktreeFinish: async () => ({ ok: true, head }),
    seedProjectRoot: async () => ({ files: 0, bytes: 0, capped: false, names: [] }),
    worktreeHead: async () => worktreeHeads.get(id) ?? { head, branch: null },
    git: async (run: { argv: ReadonlyArray<string>; cwd: string }) => {
      const answer = runRealGit(inDir(run.cwd), run.argv.map(inDir));
      return {
        ran: true as const,
        ...answer,
        stdout: answer.stdout.replaceAll(dir, REPO_ROOT),
        stderr: answer.stderr.replaceAll(dir, REPO_ROOT),
        ms: 0,
      };
    },
  });

  bindEnvironmentServices({
    processes: { environmentEpoch: 1 },
    workspaces: {
      resolve: (id: string) => {
        const rec = records.get(id);
        return rec !== undefined && (rec.state === "provisioning" || rec.state === "ready") ? rec : undefined;
      },
      get: (id: string) => records.get(id),
      list: () => [...records.values()],
      worktreesOf: (parent: string) =>
        [...records.values()].filter((ws) => ws.kind === "worktree" && ws.parent === parent && ws.state === "ready"),
      createWorktree: ({ id, parent, branch }: { id: string; parent: WorkspaceRecord; branch: string | null }) => {
        const rec = {
          id,
          kind: "worktree",
          parent: parent.id,
          state: "provisioning",
          branch,
          createdAt: 1_763_700_002_000,
        } as unknown as WorkspaceRecord;
        records.set(id, rec);
        return rec;
      },
      setState: (id: string, state: WorkspaceState) => {
        const rec = records.get(id);
        if (rec !== undefined) records.set(id, { ...rec, state });
      },
      remove: (id: string) => {
        records.delete(id);
      },
    },
    github: () => ({ live: () => [], mint: () => Promise.reject(new Error("no GitHub in this test")) }),
    agents: {
      WORKSPACES: {
        idFromName: (name: string) => name,
        get: (name: string) => (name === "t3flare" ? projectStub : worktreeStubFor(name)),
      },
    },
  } as unknown as EnvironmentServices);

  return { records };
};

const runWithRealDriver = <A, E>(
  retryOptions: WorktreeCreateRetryOptions,
  use: (git: GitVcsDriver.GitVcsDriver["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const stock = yield* GitVcsDriver.GitVcsDriver;
      return yield* use(withWorktreeCreateRetry(stock, retryOptions));
    }).pipe(
      Effect.provide(
        GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(root, { prefix: "t3flare-wt-retry-config-" })),
          Layer.provideMerge(ProcessRouter.layer),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
      Effect.scoped,
    ),
  );

const fakeError = (
  overrides: Partial<{
    operation: string;
    detail: string;
    reason: GitCommandError["reason"];
    cause: unknown;
  }> = {},
) =>
  new GitCommandError({
    operation: overrides.operation ?? "GitVcsDriver.createWorktree.createBranch",
    command: "git branch --no-track -- t3/test main",
    cwd: "/w/t3flare",
    detail: overrides.detail ?? "git branch failed",
    ...(overrides.reason !== undefined ? { reason: overrides.reason } : {}),
    ...(overrides.cause !== undefined ? { cause: overrides.cause } : {}),
  });

beforeEach(() => {
  ProcessRouter.clearWorktreeEntries();
  ProcessRouter.clearRouterTrace();
});

describe("worktree creation transient retry and idempotent recovery", { timeout: 60_000 }, () => {
  it("retries DO code-update resets in GitVcsDriver.createWorktree.createBranch with exponential backoff and succeeds", async () => {
    const { dir, head } = makeProjectRepo("do-reset");
    let branchCalls = 0;
    const sleeps: Array<number> = [];

    bindProjectHarness(dir, head, {
      onGit: async (run) => {
        if (run.argv[0] === "branch" && run.argv.includes("--no-track")) {
          branchCalls++;
          if (branchCalls <= 2) {
            throw new Error("Durable Object reset because its code was updated");
          }
        }
        return undefined;
      },
    });

    const result = await runWithRealDriver({ sleep: (ms) => Effect.sync(() => void sleeps.push(ms)) }, (git) =>
      git.createWorktree({
        cwd: "/w/t3flare",
        refName: "main",
        newRefName: "t3/retry-reset",
        path: "/w/.wt/t3flare/retry-reset",
      }),
    );

    expect(branchCalls).toBe(3);
    expect(sleeps).toEqual([WORKTREE_CREATE_RETRY_BASE_DELAY_MS, WORKTREE_CREATE_RETRY_BASE_DELAY_MS * 2]);
    expect(result.worktree).toEqual({ path: "/w/.wt/t3flare/retry-reset", refName: "t3/retry-reset" });
  });

  it("recovers idempotently when attempt 1 creates the branch in git before resetting, then retries cleanly", async () => {
    const { dir, head } = makeProjectRepo("partial-branch");
    let branchCalls = 0;
    const sleeps: Array<number> = [];

    bindProjectHarness(dir, head, {
      onGit: async (run) => {
        if (run.argv[0] === "branch" && run.argv.includes("--no-track")) {
          branchCalls++;
          if (branchCalls === 1) {
            // Simulate git branch succeeding in the Container right before the DO resets on the response path.
            const created = runRealGit(dir, run.argv);
            expect(created.exitCode).toBe(0);
            throw new Error("Durable Object reset because its code was updated");
          }
        }
        return undefined;
      },
    });

    const result = await runWithRealDriver({ sleep: (ms) => Effect.sync(() => void sleeps.push(ms)) }, (git) =>
      git.createWorktree({
        cwd: "/w/t3flare",
        refName: "main",
        newRefName: "t3/partial-recover",
        path: "/w/.wt/t3flare/partial-recover",
      }),
    );

    expect(branchCalls).toBe(2);
    expect(sleeps).toEqual([WORKTREE_CREATE_RETRY_BASE_DELAY_MS]);
    expect(result.worktree).toEqual({ path: "/w/.wt/t3flare/partial-recover", refName: "t3/partial-recover" });
    expect(runRealGit(dir, ["rev-parse", "--verify", "refs/heads/t3/partial-recover"]).stdout.trim()).toBe(head);
  });

  it("never deletes a pre-existing branch with its own commits or one checked out in another worktree", async () => {
    // Case A: pre-existing branch pointing to a different commit than `main`, after a transient attempt 1 timeout.
    const { dir: divergedDir, head: divergedHead } = makeProjectRepo("preserve-diverged");
    runRealGit(divergedDir, ["checkout", "-q", "-b", "feature/keep-me"]);
    fs.writeFileSync(join(divergedDir, "work.txt"), "important\n");
    runRealGit(divergedDir, ["add", "-A"]);
    runRealGit(divergedDir, ["commit", "-q", "-m", "user work"]);
    const userCommit = runRealGit(divergedDir, ["rev-parse", "HEAD"]).stdout.trim();
    runRealGit(divergedDir, ["checkout", "-q", "main"]);

    let divergedBranchCalls = 0;
    bindProjectHarness(divergedDir, divergedHead, {
      onGit: async (run) => {
        if (run.argv[0] === "branch" && run.argv.includes("--no-track")) {
          divergedBranchCalls++;
          if (divergedBranchCalls === 1) {
            throw new Error("Durable Object reset because its code was updated");
          }
        }
        return undefined;
      },
    });

    const divergedError = await runWithRealDriver({ sleep: () => Effect.void }, (git) =>
      git
        .createWorktree({
          cwd: "/w/t3flare",
          refName: "main",
          newRefName: "feature/keep-me",
          path: "/w/.wt/t3flare/keep-me",
        })
        .pipe(Effect.flip),
    );
    expect(divergedError.reason).toBe("branch_already_exists");
    expect(divergedBranchCalls).toBe(2);
    expect(runRealGit(divergedDir, ["rev-parse", "--verify", "refs/heads/feature/keep-me"]).stdout.trim()).toBe(
      userCommit,
    );

    // Case B: branch at `main`'s commit, already checked out in a ready Worktree Workspace.
    const { dir: checkedOutDir, head: checkedOutHead } = makeProjectRepo("preserve-checked-out");
    runRealGit(checkedOutDir, ["branch", "--no-track", "--", "t3/in-use", "main"]);

    let checkedOutCalls = 0;
    bindProjectHarness(checkedOutDir, checkedOutHead, {
      existingWorktrees: [{ id: ".wt/t3flare/in-use", branch: "t3/in-use", head: checkedOutHead }],
      onGit: async (run) => {
        if (run.argv[0] === "branch" && run.argv.includes("--no-track")) {
          checkedOutCalls++;
          if (checkedOutCalls === 1) {
            throw new Error("Durable Object reset because its code was updated");
          }
        }
        return undefined;
      },
    });

    const checkedOutError = await runWithRealDriver({ sleep: () => Effect.void }, (git) =>
      git
        .createWorktree({
          cwd: "/w/t3flare",
          refName: "main",
          newRefName: "t3/in-use",
          path: "/w/.wt/t3flare/in-use-2",
        })
        .pipe(Effect.flip),
    );
    expect(checkedOutError.reason).toBe("branch_already_exists");
    expect(checkedOutCalls).toBe(2);
    expect(runRealGit(checkedOutDir, ["rev-parse", "--verify", "refs/heads/t3/in-use"]).stdout.trim()).toBe(
      checkedOutHead,
    );
  });

  it("retries 30 s git timeouts and Container/DO failures up to the bound, and never retries permanent errors", async () => {
    // 1. Exhausts bounded retries on persistent 30 s git timeouts with capped exponential backoff.
    let timeoutCalls = 0;
    const timeoutSleeps: Array<number> = [];
    const baseDriver = {
      resolveCommit: () => Effect.succeed({ commitSha: "a".repeat(40) }),
      execute: () =>
        Effect.succeed({ exitCode: 0, stdout: "", stderr: "", stdoutTruncated: false, stderrTruncated: false }),
      deleteLocalBranch: () => Effect.void,
      createBranch: () => Effect.void,
      createWorktree: () =>
        Effect.suspend(() => {
          timeoutCalls++;
          return Effect.fail(fakeError({ detail: "Git command timed out." }));
        }),
    } as unknown as GitVcsDriver.GitVcsDriver["Service"];

    const exhausted = await Effect.runPromise(
      withWorktreeCreateRetry(baseDriver, {
        sleep: (ms) => Effect.sync(() => void timeoutSleeps.push(ms)),
      })
        .createWorktree({ cwd: "/w/t3flare", refName: "main", newRefName: "t3/slow", path: null })
        .pipe(Effect.flip),
    );
    expect(exhausted.detail).toBe("Git command timed out.");
    expect(timeoutCalls).toBe(WORKTREE_CREATE_MAX_ATTEMPTS);
    expect(timeoutSleeps).toEqual([1_000, 2_000, 4_000]);

    // 2. Retries Patch-0008 worktree-add DO reset and Container reconnect errors, then succeeds.
    let transientCalls = 0;
    const transientDriver = {
      ...baseDriver,
      createWorktree: () =>
        Effect.suspend(() => {
          transientCalls++;
          if (transientCalls === 1) {
            return Effect.fail(
              fakeError({
                operation: "GitVcsDriver.createWorktree",
                detail:
                  "git worktree add failed: the worktree Workspace was not made: Error: Durable Object reset because its code was updated",
              }),
            );
          }
          if (transientCalls === 2) {
            return Effect.fail(
              fakeError({
                operation: "GitVcsDriver.createWorktree.createBranch",
                detail:
                  "git branch failed: ContainerBackend(t3flare): connect failed at stage=health port=8080 attempt=3/3 restarts=1 timeoutMs=120000 lastError=ECONNRESET",
              }),
            );
          }
          return Effect.succeed({ worktree: { path: "/w/.wt/t3flare/ok", refName: "t3/ok" } });
        }),
    } as unknown as GitVcsDriver.GitVcsDriver["Service"];

    const recovered = await Effect.runPromise(
      withWorktreeCreateRetry(transientDriver, { sleep: () => Effect.void }).createWorktree({
        cwd: "/w/t3flare",
        refName: "main",
        newRefName: "t3/ok",
        path: null,
      }),
    );
    expect(transientCalls).toBe(3);
    expect(recovered.worktree.path).toBe("/w/.wt/t3flare/ok");

    // 3. Permanent errors fail on attempt 1 with zero retries and zero branch deletions.
    const permanentCases: ReadonlyArray<GitCommandError> = [
      fakeError({ reason: "branch_already_exists", detail: "git branch failed" }),
      fakeError({ reason: "ref_not_found", detail: "git branch failed" }),
      fakeError({
        operation: "GitVcsDriver.createWorktree",
        detail:
          "git worktree add failed: the worktree Workspace was not made: the Container cannot start: Container budget (3) reached: raise it at /_t3flare/settings#environment",
      }),
      fakeError({
        operation: "GitVcsDriver.createWorktree.createBranch",
        detail:
          "git branch failed: ContainerBackend(t3flare) [stage=auth]: container served an unauthenticated request",
      }),
    ];

    for (const permanent of permanentCases) {
      let calls = 0;
      let deletes = 0;
      const permDriver = {
        ...baseDriver,
        deleteLocalBranch: () =>
          Effect.sync(() => {
            deletes++;
          }),
        createWorktree: () =>
          Effect.suspend(() => {
            calls++;
            return Effect.fail(permanent);
          }),
      } as unknown as GitVcsDriver.GitVcsDriver["Service"];

      const failure = await Effect.runPromise(
        withWorktreeCreateRetry(permDriver, { sleep: () => Effect.void })
          .createWorktree({ cwd: "/w/t3flare", refName: "main", newRefName: "t3/perm", path: null })
          .pipe(Effect.flip),
      );
      expect(failure).toBe(permanent);
      expect(calls).toBe(1);
      expect(deletes).toBe(0);
    }
  });

  it("recovers from a partially created branch observed as branch_already_exists after a transient failure", async () => {
    const branches = new Map<string, string>([["main", "a".repeat(40)]]);
    let calls = 0;
    const sleeps: Array<number> = [];

    const racingDriver = {
      resolveCommit: ({ revision }: { readonly revision: string }) => {
        const key = revision.startsWith("refs/heads/") ? revision.slice("refs/heads/".length) : revision;
        const sha = branches.get(key);
        return sha === undefined
          ? Effect.fail(fakeError({ reason: "ref_not_found", detail: "not found" }))
          : Effect.succeed({ commitSha: sha });
      },
      execute: () =>
        Effect.succeed({
          exitCode: 0,
          stdout: "worktree /w/t3flare\nHEAD " + "a".repeat(40) + "\nbranch refs/heads/main\n\n",
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
        }),
      deleteLocalBranch: ({ refName }: { readonly refName: string }) =>
        Effect.sync(() => {
          branches.delete(refName);
        }),
      createBranch: () => Effect.void,
      createWorktree: ({ newRefName }: { readonly newRefName?: string }) =>
        Effect.suspend(() => {
          calls++;
          if (calls === 1) {
            // Attempt 1 timed out while git branch was still in flight (branch not visible yet).
            return Effect.fail(fakeError({ detail: "Git command timed out." }));
          }
          if (calls === 2) {
            // In-flight git branch landed right after pre-attempt check, so attempt 2 hits branch_already_exists.
            branches.set(newRefName!, "a".repeat(40));
            return Effect.fail(fakeError({ reason: "branch_already_exists", detail: "git branch failed" }));
          }
          // Attempt 3 runs after cleanupPartialBranch removed the orphaned branch.
          expect(branches.has(newRefName!)).toBe(false);
          branches.set(newRefName!, "a".repeat(40));
          return Effect.succeed({ worktree: { path: "/w/.wt/t3flare/raced", refName: newRefName! } });
        }),
    } as unknown as GitVcsDriver.GitVcsDriver["Service"];

    const result = await Effect.runPromise(
      withWorktreeCreateRetry(racingDriver, {
        sleep: (ms) => Effect.sync(() => void sleeps.push(ms)),
      }).createWorktree({ cwd: "/w/t3flare", refName: "main", newRefName: "t3/raced", path: null }),
    );
    expect(calls).toBe(3);
    expect(sleeps).toEqual([1_000, 2_000]);
    expect(result.worktree.path).toBe("/w/.wt/t3flare/raced");
  });

  it("recreates a failed Worktree Workspace cleanly when worktreeAdd fails on a DO reset and is retried", async () => {
    const { dir, head } = makeProjectRepo("worktree-add-reset");
    let cloneCalls = 0;
    const { records } = bindProjectHarness(dir, head, {
      onWorktreeClone: async () => {
        cloneCalls++;
        if (cloneCalls === 1) throw new Error("Durable Object reset because its code was updated");
        return { ok: true, tips: [head] };
      },
    });

    // Attempt 1: worktreeAdd hits DO reset, leaves the Worktree Workspace in state "failed".
    const first = await runWithRealDriver({ maxAttempts: 1 }, (git) =>
      git
        .createWorktree({
          cwd: "/w/t3flare",
          refName: "main",
          newRefName: "t3/wt-add-reset",
          path: "/w/.wt/t3flare/wt-add-reset",
        })
        .pipe(Effect.flip),
    );
    expect(first.operation).toBe("GitVcsDriver.createWorktree");
    expect(records.get(".wt/t3flare/wt-add-reset")?.state).toBe("failed");

    // Attempt 2: worktreeAdd removes the "failed" Workspace row and provisions cleanly to "ready".
    const second = await runWithRealDriver({ maxAttempts: 1 }, (git) =>
      git.createWorktree({
        cwd: "/w/t3flare",
        refName: "main",
        newRefName: "t3/wt-add-reset",
        path: "/w/.wt/t3flare/wt-add-reset",
      }),
    );
    expect(cloneCalls).toBe(2);
    expect(second.worktree).toEqual({ path: "/w/.wt/t3flare/wt-add-reset", refName: "t3/wt-add-reset" });
    expect(records.get(".wt/t3flare/wt-add-reset")?.state).toBe("ready");
  });
});
