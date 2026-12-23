// @effect-diagnostics nodeBuiltinImport:off
// Transient retry/backoff and idempotent recovery for `GitVcsDriver.createWorktree` and `createBranch`:
// proves against real `GitVcsDriver.layer` (including Patch-0008-patched `GitVcsDriverCore`), `ProcessRouter.layer`,
// and real git repos that DO resets, `@cloudflare/computer` / capnweb transport failures, and 30 s git timeouts retry
// with bounded exponential backoff, permanent errors (including Container budget refusals and pre-existing branches)
// never retry, pre-flight and recovery probes query live git (`GIT_START_CONTAINER_ENV: "1"`), and pre-existing
// Owner branches (even at the exact same SHA as `startPoint`) are never deleted.
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { GitCommandError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ServerConfig from "t3/src/config.ts";
import * as CheckoutCloner from "t3/src/vcs/CheckoutCloner.ts";
import * as GitVcsDriver from "t3/src/vcs/GitVcsDriver.ts";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { bindEnvironmentServices, type EnvironmentServices } from "../src/agents/bindings.ts";
import { GIT_START_CONTAINER_ENV } from "../src/agents/gitRoutes.ts";
import * as ProcessRouter from "../src/agents/processRouter.ts";
import type { WorkspaceRecord, WorkspaceState } from "../src/agents/workspaces.ts";
import {
  WORKTREE_CREATE_MAX_ATTEMPTS,
  WORKTREE_CREATE_RETRY_BASE_DELAY_MS,
  withWorktreeCreateRetry,
  type WorktreeCreateRetryOptions,
} from "../src/t3/worktreeCreateRetry.ts";

const REPO_ROOT = "/workspace/repo";
const PROJECT_ID = "example-repo";
const PROJECT_CWD = `/w/${PROJECT_ID}`;
const here = path.dirname(fileURLToPath(import.meta.url));
const T3 = path.resolve(here, "../../../t3code");
const VCS = path.join(T3, "apps/server/src/vcs");
const PATCH_0008 = path.resolve(here, "../../../patches/0008-git-errors-keep-t3flares-reason.patch");
const CORE_SOURCE = "apps/server/src/vcs/GitVcsDriverCore.ts";

type MakeCore = () => Effect.Effect<GitVcsDriver.GitVcsDriver["Service"], never, never>;
let patchedCore: MakeCore;
let patchWork: string;
const root = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "t3flare-wt-retry-")));

afterAll(() => {
  if (patchWork !== undefined) fs.rmSync(patchWork, { recursive: true, force: true });
  fs.rmSync(root, { recursive: true, force: true });
});

beforeAll(async () => {
  fs.mkdirSync(path.resolve(here, "../dist"), { recursive: true });
  patchWork = fs.mkdtempSync(path.resolve(here, "../dist/wt-retry-patch-0008-"));
  fs.mkdirSync(path.join(patchWork, path.dirname(CORE_SOURCE)), { recursive: true });
  fs.copyFileSync(path.join(T3, CORE_SOURCE), path.join(patchWork, CORE_SOURCE));
  execFileSync("git", ["init", "-q", patchWork]);
  const applied = spawnSync("git", ["apply", "--whitespace=nowarn", PATCH_0008], { cwd: patchWork, encoding: "utf8" });
  expect(applied.stderr).toBe("");
  expect(applied.status).toBe(0);
  const file = path.join(patchWork, CORE_SOURCE);
  const text = fs
    .readFileSync(file, "utf8")
    .replace(
      /from "(\.\.?\/[^"]+)"/g,
      (_, specifier: string) => `from ${JSON.stringify(path.resolve(VCS, specifier))}`,
    );
  fs.writeFileSync(file, text);
  patchedCore = ((await import(/* @vite-ignore */ file)) as { makeGitVcsDriverCore: MakeCore }).makeGitVcsDriverCore;
});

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
  const dir = path.join(root, name);
  runRealGit(root, ["init", "-q", "-b", "main", dir]);
  fs.writeFileSync(path.join(dir, "README.md"), `# ${name}\n`);
  runRealGit(dir, ["add", "-A"]);
  runRealGit(dir, ["commit", "-q", "-m", "initial"]);
  const head = runRealGit(dir, ["rev-parse", "HEAD"]).stdout.trim();
  return { dir, head };
};

interface GitCall {
  readonly argv: ReadonlyArray<string>;
  readonly cwd: string;
  readonly startContainer: boolean;
}

interface ProjectHarnessOptions {
  readonly onGit?: (run: GitCall) => Promise<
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
    id: PROJECT_ID,
    kind: "project",
    state: "ready",
    host: "github.com",
    owner: "example-owner",
    name: PROJECT_ID,
    cloneUrl: `https://github.com/example-owner/${PROJECT_ID}.git`,
    createdAt: 1_763_700_000_000,
    workflows: false,
  } as unknown as WorkspaceRecord;

  const records = new Map<string, WorkspaceRecord>([[PROJECT_ID, projectRecord]]);
  const worktreeHeads = new Map<string, { readonly head: string; readonly branch: string }>();
  const gitCalls: Array<GitCall> = [];
  for (const wt of options.existingWorktrees ?? []) {
    records.set(wt.id, {
      id: wt.id,
      kind: "worktree",
      parent: PROJECT_ID,
      state: "ready",
      branch: wt.branch,
      createdAt: 1_763_700_001_000,
    } as unknown as WorkspaceRecord);
    worktreeHeads.set(wt.id, { head: wt.head, branch: `refs/heads/${wt.branch}` });
  }

  const projectStub = {
    git: async (run: GitCall) => {
      gitCalls.push(run);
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
        get: (name: string) => (name === PROJECT_ID ? projectStub : worktreeStubFor(name)),
      },
    },
  } as unknown as EnvironmentServices);

  return { records, gitCalls };
};

const runWithRealDriver = <A, E>(
  retryOptions: WorktreeCreateRetryOptions,
  use: (git: GitVcsDriver.GitVcsDriver["Service"]) => Effect.Effect<A, E>,
  mode: "stock" | "patched" = "stock",
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const stock = yield* GitVcsDriver.GitVcsDriver;
      return yield* use(withWorktreeCreateRetry(stock, retryOptions));
    }).pipe(
      Effect.provide(
        (mode === "stock"
          ? GitVcsDriver.layer
          : Layer.effect(
              GitVcsDriver.GitVcsDriver,
              Effect.map(patchedCore(), (core) => GitVcsDriver.GitVcsDriver.of(core)),
            ).pipe(Layer.provide(CheckoutCloner.layer))
        ).pipe(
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
    cwd: PROJECT_CWD,
    detail: overrides.detail ?? "git branch failed",
    ...(overrides.reason !== undefined ? { reason: overrides.reason } : {}),
    ...(overrides.cause !== undefined ? { cause: overrides.cause } : {}),
  });

const makeFakeStock = (overrides: Partial<GitVcsDriver.GitVcsDriver["Service"]> = {}) =>
  ({
    execute: (input: { readonly args: ReadonlyArray<string> }) => {
      if (input.args[0] === "show-ref") {
        return Effect.succeed({ exitCode: 1, stdout: "", stderr: "", stdoutTruncated: false, stderrTruncated: false });
      }
      if (input.args[0] === "rev-parse") {
        return Effect.succeed({
          exitCode: 0,
          stdout: `${"a".repeat(40)}\n`,
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
        });
      }
      if (input.args[0] === "worktree" && input.args[1] === "list") {
        return Effect.succeed({
          exitCode: 0,
          stdout: `worktree ${PROJECT_CWD}\nHEAD ${"a".repeat(40)}\nbranch refs/heads/main\n\n`,
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
        });
      }
      return Effect.succeed({ exitCode: 0, stdout: "", stderr: "", stdoutTruncated: false, stderrTruncated: false });
    },
    deleteLocalBranch: () => Effect.void,
    createBranch: () => Effect.void,
    createWorktree: () => Effect.succeed({ worktree: { path: `/w/.wt/${PROJECT_ID}/ok`, refName: "t3/ok" } }),
    ...overrides,
  }) as unknown as GitVcsDriver.GitVcsDriver["Service"];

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
        cwd: PROJECT_CWD,
        refName: "main",
        newRefName: "t3/retry-reset",
        path: `/w/.wt/${PROJECT_ID}/retry-reset`,
      }),
    );

    expect(branchCalls).toBe(3);
    expect(sleeps).toEqual([WORKTREE_CREATE_RETRY_BASE_DELAY_MS, WORKTREE_CREATE_RETRY_BASE_DELAY_MS * 2]);
    expect(result.worktree).toEqual({ path: `/w/.wt/${PROJECT_ID}/retry-reset`, refName: "t3/retry-reset" });
  });

  it("recovers idempotently via live-Container probes when attempt 1 creates the branch before resetting", async () => {
    const { dir, head } = makeProjectRepo("partial-branch");
    let branchCalls = 0;
    const sleeps: Array<number> = [];

    const { gitCalls } = bindProjectHarness(dir, head, {
      onGit: async (run) => {
        // Simulate a stopped Container for passive reads: only calls with `startContainer: true` (via
        // `GIT_START_CONTAINER_ENV: "1"` or writing git verbs) reach live git.
        if (!run.startContainer && (run.argv[0] === "show-ref" || run.argv[0] === "worktree")) {
          return { ran: false, reason: "container_stopped", detail: "no earlier answer" };
        }
        if (run.argv[0] === "branch" && run.argv.includes("--no-track")) {
          branchCalls++;
          if (branchCalls === 1) {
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
        cwd: PROJECT_CWD,
        refName: "main",
        newRefName: "t3/partial-recover",
        path: `/w/.wt/${PROJECT_ID}/partial-recover`,
      }),
    );

    expect(branchCalls).toBe(2);
    expect(sleeps).toEqual([WORKTREE_CREATE_RETRY_BASE_DELAY_MS]);
    expect(result.worktree).toEqual({ path: `/w/.wt/${PROJECT_ID}/partial-recover`, refName: "t3/partial-recover" });
    expect(runRealGit(dir, ["rev-parse", "--verify", "refs/heads/t3/partial-recover"]).stdout.trim()).toBe(head);

    // Every pre-flight (`show-ref`) and recovery (`rev-parse --verify --quiet`, `worktree list --porcelain`) probe
    // ran with `startContainer: true` (set by `GIT_START_CONTAINER_ENV: "1"`).
    const showRef = gitCalls.filter((call) => call.argv[0] === "show-ref");
    const recoveryRevParse = gitCalls.filter(
      (call) => call.argv[0] === "rev-parse" && call.argv.includes("--verify") && call.argv.includes("--quiet"),
    );
    const worktreeList = gitCalls.filter((call) => call.argv[0] === "worktree" && call.argv[1] === "list");
    expect(showRef.length).toBeGreaterThan(0);
    expect(recoveryRevParse.length).toBeGreaterThanOrEqual(2);
    expect(worktreeList.length).toBeGreaterThan(0);
    expect([...showRef, ...recoveryRevParse, ...worktreeList].every((call) => call.startContainer)).toBe(true);
  });

  it("never deletes a pre-existing Owner branch — even at the same SHA as startPoint, when pre-probe fails, or when checked out", async () => {
    // Case A: pre-existing un-checked-out branch at the EXACT SAME SHA as `main`.
    const { dir: sameShaDir, head: sameShaHead } = makeProjectRepo("preserve-same-sha");
    runRealGit(sameShaDir, ["branch", "--no-track", "--", "feature/same-sha", "main"]);

    let sameShaBranchCalls = 0;
    bindProjectHarness(sameShaDir, sameShaHead, {
      onGit: async (run) => {
        if (run.argv[0] === "branch" && run.argv.includes("--no-track")) {
          sameShaBranchCalls++;
          if (sameShaBranchCalls === 1) throw new Error("Durable Object reset because its code was updated");
        }
        return undefined;
      },
    });

    const sameShaError = await runWithRealDriver({ sleep: () => Effect.void }, (git) =>
      git
        .createWorktree({
          cwd: PROJECT_CWD,
          refName: "main",
          newRefName: "feature/same-sha",
          path: `/w/.wt/${PROJECT_ID}/same-sha`,
        })
        .pipe(Effect.flip),
    );
    expect(sameShaError.reason).toBe("branch_already_exists");
    expect(sameShaBranchCalls).toBe(2);
    expect(runRealGit(sameShaDir, ["rev-parse", "--verify", "refs/heads/feature/same-sha"]).stdout.trim()).toBe(
      sameShaHead,
    );

    // Case B: pre-probe fails closed (DO reset during pre-probe) on a pre-existing branch at the same SHA.
    const { dir: failClosedDir, head: failClosedHead } = makeProjectRepo("preserve-fail-closed");
    runRealGit(failClosedDir, ["branch", "--no-track", "--", "feature/fail-closed", "main"]);
    let failClosedBranchCalls = 0;
    bindProjectHarness(failClosedDir, failClosedHead, {
      onGit: async (run) => {
        if (run.argv[0] === "show-ref") throw new Error("Durable Object reset because its code was updated");
        if (run.argv[0] === "branch" && run.argv.includes("--no-track")) {
          failClosedBranchCalls++;
          if (failClosedBranchCalls === 1) throw new Error("Durable Object reset because its code was updated");
        }
        return undefined;
      },
    });
    const failClosedError = await runWithRealDriver({ sleep: () => Effect.void }, (git) =>
      git
        .createWorktree({
          cwd: PROJECT_CWD,
          refName: "main",
          newRefName: "feature/fail-closed",
          path: `/w/.wt/${PROJECT_ID}/fail-closed`,
        })
        .pipe(Effect.flip),
    );
    expect(failClosedError.reason).toBe("branch_already_exists");
    expect(runRealGit(failClosedDir, ["rev-parse", "--verify", "refs/heads/feature/fail-closed"]).stdout.trim()).toBe(
      failClosedHead,
    );

    // Case C: branch at `main`'s commit already checked out in a ready Worktree Workspace, plus pre-probe gating on
    // early read-only `checkRoot` failure (must not delete a branch created externally before `createBranch` ran).
    const { dir: checkedOutDir, head: checkedOutHead } = makeProjectRepo("preserve-checked-out");
    runRealGit(checkedOutDir, ["branch", "--no-track", "--", "t3/in-use", "main"]);

    let checkedOutCalls = 0;
    bindProjectHarness(checkedOutDir, checkedOutHead, {
      existingWorktrees: [{ id: `.wt/${PROJECT_ID}/in-use`, branch: "t3/in-use", head: checkedOutHead }],
      onGit: async (run) => {
        if (run.argv[0] === "branch" && run.argv.includes("--no-track")) {
          checkedOutCalls++;
          if (checkedOutCalls === 1) throw new Error("Durable Object reset because its code was updated");
        }
        return undefined;
      },
    });
    const checkedOutError = await runWithRealDriver({ sleep: () => Effect.void }, (git) =>
      git
        .createWorktree({
          cwd: PROJECT_CWD,
          refName: "main",
          newRefName: "t3/in-use",
          path: `/w/.wt/${PROJECT_ID}/in-use-2`,
        })
        .pipe(Effect.flip),
    );
    expect(checkedOutError.reason).toBe("branch_already_exists");
    expect(checkedOutCalls).toBe(2);
    expect(runRealGit(checkedOutDir, ["rev-parse", "--verify", "refs/heads/t3/in-use"]).stdout.trim()).toBe(
      checkedOutHead,
    );

    // Case D: transient failure in an early read-only pre-probe (`checkRoot`) never deletes a branch that appeared
    // before `createBranch` was ever reached.
    let earlyDeleteCalls = 0;
    let earlyAttempts = 0;
    const earlyDriver = makeFakeStock({
      deleteLocalBranch: () =>
        Effect.sync(() => {
          earlyDeleteCalls++;
        }),
      createWorktree: () =>
        Effect.suspend(() => {
          earlyAttempts++;
          if (earlyAttempts === 1) {
            return Effect.fail(
              fakeError({ operation: "GitVcsDriver.createWorktree.checkRoot", detail: "Git command timed out." }),
            );
          }
          return Effect.fail(fakeError({ reason: "branch_already_exists", detail: "git branch failed" }));
        }),
    });
    const earlyFailure = await Effect.runPromise(
      withWorktreeCreateRetry(earlyDriver, { sleep: () => Effect.void })
        .createWorktree({ cwd: PROJECT_CWD, refName: "main", newRefName: "t3/external", path: null })
        .pipe(Effect.flip),
    );
    expect(earlyFailure.reason).toBe("branch_already_exists");
    expect(earlyAttempts).toBe(2);
    expect(earlyDeleteCalls).toBe(0);
  });

  it("retries GitVcsDriver.createBranch on transient failures and never retries permanent errors", async () => {
    const { dir, head } = makeProjectRepo("create-branch-retry");
    let branchCalls = 0;
    const sleeps: Array<number> = [];

    bindProjectHarness(dir, head, {
      onGit: async (run) => {
        if (run.argv[0] === "branch" && run.argv.includes("--no-track")) {
          branchCalls++;
          if (branchCalls === 1) {
            // Partial branch created right before DO reset.
            expect(runRealGit(dir, run.argv).exitCode).toBe(0);
            throw new Error("Durable Object reset because its code was updated");
          }
        }
        return undefined;
      },
    });

    await runWithRealDriver({ sleep: (ms) => Effect.sync(() => void sleeps.push(ms)) }, (git) =>
      git.createBranch({ cwd: PROJECT_CWD, branch: "t3/branch-only", startPoint: "main" }),
    );
    expect(branchCalls).toBe(2);
    expect(sleeps).toEqual([WORKTREE_CREATE_RETRY_BASE_DELAY_MS]);
    expect(runRealGit(dir, ["rev-parse", "--verify", "refs/heads/t3/branch-only"]).stdout.trim()).toBe(head);

    // Permanent failure on `createBranch` (existing branch) fails immediately with zero retries.
    const permSleeps: Array<number> = [];
    const permError = await runWithRealDriver({ sleep: (ms) => Effect.sync(() => void permSleeps.push(ms)) }, (git) =>
      git.createBranch({ cwd: PROJECT_CWD, branch: "t3/branch-only", startPoint: "main" }).pipe(Effect.flip),
    );
    expect(permError.reason).toBe("branch_already_exists");
    expect(permSleeps).toEqual([]);
  });

  it("retries 30 s timeouts and @cloudflare/computer + capnweb disconnects up to the bound, and skips permanent errors", async () => {
    // 1. Bounded retry exhaustion on persistent 30 s git timeouts with capped exponential backoff.
    let timeoutCalls = 0;
    const timeoutSleeps: Array<number> = [];
    const timeoutDriver = makeFakeStock({
      createWorktree: () =>
        Effect.suspend(() => {
          timeoutCalls++;
          return Effect.fail(fakeError({ detail: "Git command timed out." }));
        }),
    });
    const exhausted = await Effect.runPromise(
      withWorktreeCreateRetry(timeoutDriver, {
        sleep: (ms) => Effect.sync(() => void timeoutSleeps.push(ms)),
      })
        .createWorktree({ cwd: PROJECT_CWD, refName: "main", newRefName: "t3/slow", path: null })
        .pipe(Effect.flip),
    );
    expect(exhausted.detail).toBe("Git command timed out.");
    expect(timeoutCalls).toBe(WORKTREE_CREATE_MAX_ATTEMPTS);
    expect(timeoutSleeps).toEqual([1_000, 2_000, 4_000]);

    // 2. Real `@cloudflare/computer` and capnweb disconnect/reconnect errors (including raw Error.name on cause).
    class WorkspaceTransportError extends Error {
      override name = "WorkspaceTransportError";
    }
    class WorkspacePreDispatchTransportError extends Error {
      override name = "WorkspacePreDispatchTransportError";
    }
    const transientCases: ReadonlyArray<GitCommandError> = [
      fakeError({
        detail: "Failed to read Git process exit code.",
        cause: new WorkspaceTransportError("transport dropped"),
      }),
      fakeError({
        detail: "Failed to read Git process exit code.",
        cause: new WorkspacePreDispatchTransportError("not ready"),
      }),
      fakeError({ detail: "git branch failed: shell.exec transport failed" }),
      fakeError({ detail: "git branch failed: RPC session was shut down" }),
      fakeError({ detail: "git branch failed: RPC was canceled" }),
      fakeError({ detail: "git branch failed: cannot call method on RPC stub after it has been disposed" }),
      fakeError({ detail: "git branch failed: WebSocket is not open" }),
      fakeError({ detail: "git branch failed: WebSocket closed (code 1006)" }),
      fakeError({ detail: "git branch failed: container exited unexpectedly" }),
      fakeError({ detail: "git branch failed: connection refused" }),
      fakeError({ detail: "git branch failed: sync: peer withdrew pack transport mid-operation" }),
    ];
    for (const transient of transientCases) {
      let calls = 0;
      const driver = makeFakeStock({
        createWorktree: () =>
          Effect.suspend(() => {
            calls++;
            return calls === 1
              ? Effect.fail(transient)
              : Effect.succeed({ worktree: { path: `/w/.wt/${PROJECT_ID}/ok`, refName: "t3/ok" } });
          }),
      });
      await Effect.runPromise(
        withWorktreeCreateRetry(driver, { sleep: () => Effect.void }).createWorktree({
          cwd: PROJECT_CWD,
          refName: "main",
          newRefName: "t3/ok",
          path: null,
        }),
      );
      expect(calls).toBe(2);
    }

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
          "git branch failed: ContainerBackend(example-repo) [stage=auth]: container served an unauthenticated request",
      }),
    ];
    for (const permanent of permanentCases) {
      let calls = 0;
      let deletes = 0;
      const permDriver = makeFakeStock({
        deleteLocalBranch: () =>
          Effect.sync(() => {
            deletes++;
          }),
        createWorktree: () =>
          Effect.suspend(() => {
            calls++;
            return Effect.fail(permanent);
          }),
      });
      const failure = await Effect.runPromise(
        withWorktreeCreateRetry(permDriver, { sleep: () => Effect.void })
          .createWorktree({ cwd: PROJECT_CWD, refName: "main", newRefName: "t3/perm", path: null })
          .pipe(Effect.flip),
      );
      expect(failure).toBe(permanent);
      expect(calls).toBe(1);
      expect(deletes).toBe(0);
    }
  });

  it("never retries after onWorktreeClaimed fires, and keeps Effect execution pure across reruns", async () => {
    let calls = 0;
    const claimedDriver = makeFakeStock({
      createWorktree: (_input, options) =>
        Effect.gen(function* () {
          calls++;
          if (calls === 1) {
            yield* options?.progress?.onWorktreeClaimed?.(`/w/.wt/${PROJECT_ID}/claimed`) ?? Effect.void;
            return yield* Effect.fail(fakeError({ detail: "Git command timed out." }));
          }
          if (calls === 2) {
            // Second independent run of the SAME Effect value: must NOT inherit `claimed = true` from run 1.
            return yield* Effect.fail(fakeError({ detail: "Git command timed out." }));
          }
          return { worktree: { path: `/w/.wt/${PROJECT_ID}/claimed`, refName: "t3/claimed" } };
        }),
    });

    const retried = withWorktreeCreateRetry(claimedDriver, { sleep: () => Effect.void });
    const effect = retried.createWorktree({ cwd: PROJECT_CWD, refName: "main", newRefName: "t3/claimed", path: null });

    // Run 1: claimed before failing -> must NOT retry (still 1 call).
    const first = await Effect.runPromise(effect.pipe(Effect.flip));
    expect(first.detail).toBe("Git command timed out.");
    expect(calls).toBe(1);

    // Run 2 of the exact same Effect value: fresh `claimed = false`, so attempt 1 retries and succeeds on attempt 2.
    const second = await Effect.runPromise(effect);
    expect(second.worktree.path).toBe(`/w/.wt/${PROJECT_ID}/claimed`);
    expect(calls).toBe(3);
  });

  it("recovers from a raced partial branch observed as branch_already_exists using live-Container probes", async () => {
    const branches = new Map<string, string>([["main", "a".repeat(40)]]);
    const executeEnvs: Array<Readonly<Record<string, string | undefined>> | undefined> = [];
    let calls = 0;
    const sleeps: Array<number> = [];

    const racingDriver = makeFakeStock({
      execute: (input) => {
        executeEnvs.push(input.env);
        if (input.args[0] === "show-ref") {
          const ref = input.args.at(-1)!.replace(/^refs\/heads\//, "");
          return Effect.succeed({
            exitCode: ChildProcessSpawner.ExitCode(branches.has(ref) ? 0 : 1),
            stdout: "",
            stderr: "",
            stdoutTruncated: false,
            stderrTruncated: false,
          });
        }
        if (input.args[0] === "rev-parse") {
          const raw = input.args.at(-1)!.replace(/\^\{commit\}$/, "");
          const key = raw.startsWith("refs/heads/") ? raw.slice("refs/heads/".length) : raw;
          const sha = branches.get(key);
          return Effect.succeed({
            exitCode: ChildProcessSpawner.ExitCode(sha === undefined ? 1 : 0),
            stdout: sha === undefined ? "" : `${sha}\n`,
            stderr: "",
            stdoutTruncated: false,
            stderrTruncated: false,
          });
        }
        if (input.args[0] === "worktree" && input.args[1] === "list") {
          return Effect.succeed({
            exitCode: ChildProcessSpawner.ExitCode(0),
            stdout: `worktree ${PROJECT_CWD}\nHEAD ${"a".repeat(40)}\nbranch refs/heads/main\n\n`,
            stderr: "",
            stdoutTruncated: false,
            stderrTruncated: false,
          });
        }
        return Effect.succeed({
          exitCode: ChildProcessSpawner.ExitCode(0),
          stdout: "",
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
        });
      },
      deleteLocalBranch: ({ refName }) =>
        Effect.sync(() => {
          branches.delete(refName);
        }),
      createWorktree: ({ newRefName }) =>
        Effect.suspend(() => {
          calls++;
          if (calls === 1) return Effect.fail(fakeError({ detail: "Git command timed out." }));
          if (calls === 2) {
            branches.set(newRefName!, "a".repeat(40));
            return Effect.fail(fakeError({ reason: "branch_already_exists", detail: "git branch failed" }));
          }
          expect(branches.has(newRefName!)).toBe(false);
          branches.set(newRefName!, "a".repeat(40));
          return Effect.succeed({ worktree: { path: `/w/.wt/${PROJECT_ID}/raced`, refName: newRefName! } });
        }),
    });

    const result = await Effect.runPromise(
      withWorktreeCreateRetry(racingDriver, {
        sleep: (ms) => Effect.sync(() => void sleeps.push(ms)),
      }).createWorktree({ cwd: PROJECT_CWD, refName: "main", newRefName: "t3/raced", path: null }),
    );
    expect(calls).toBe(3);
    expect(sleeps).toEqual([1_000, 2_000]);
    expect(result.worktree.path).toBe(`/w/.wt/${PROJECT_ID}/raced`);
    expect(executeEnvs.length).toBeGreaterThanOrEqual(4);
    expect(executeEnvs.every((env) => env?.[GIT_START_CONTAINER_ENV] === "1")).toBe(true);
  });

  it("retries end-to-end in a single call when worktreeAdd hits a DO reset (Patch 0008 + ProcessRouter + retry layer)", async () => {
    const { dir, head } = makeProjectRepo("worktree-add-single-call");
    let cloneCalls = 0;
    const sleeps: Array<number> = [];

    const { records } = bindProjectHarness(dir, head, {
      onWorktreeClone: async () => {
        cloneCalls++;
        if (cloneCalls === 1) throw new Error("Durable Object reset because its code was updated");
        return { ok: true, tips: [head] };
      },
    });

    const result = await runWithRealDriver(
      { sleep: (ms) => Effect.sync(() => void sleeps.push(ms)) },
      (git) =>
        git.createWorktree({
          cwd: PROJECT_CWD,
          refName: "main",
          newRefName: "t3/wt-add-reset",
          path: `/w/.wt/${PROJECT_ID}/wt-add-reset`,
        }),
      "patched",
    );

    expect(cloneCalls).toBe(2);
    expect(sleeps).toEqual([WORKTREE_CREATE_RETRY_BASE_DELAY_MS]);
    expect(result.worktree).toEqual({ path: `/w/.wt/${PROJECT_ID}/wt-add-reset`, refName: "t3/wt-add-reset" });
    expect(records.get(`.wt/${PROJECT_ID}/wt-add-reset`)?.state).toBe("ready");
  });
});
