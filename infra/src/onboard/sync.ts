// @effect-diagnostics nodeBuiltinImport:off -- local CLI upstream sync helper, not a Worker.
import { parseArgs } from "node:util";
import { isCiConfiguredForRepo } from "./ci.ts";
import { runDeploy } from "./deploy.ts";
import {
  CANONICAL_GIT_URL,
  CANONICAL_REPO,
  type OnboardIO,
  parseGitHubRepoFromRemote,
  promptConfirm,
  REPO_ROOT,
  spawnCapture,
  spawnStreaming,
} from "./shared.ts";

export interface SyncResult {
  readonly ok: true;
  readonly upstreamUrl: string;
  readonly strategy: "up-to-date" | "fast-forward" | "merge";
  readonly beforeSha: string;
  readonly afterSha: string;
  readonly pushed: boolean;
  readonly ciConfigured: boolean;
  readonly deployedLocally: boolean;
}

export interface RunSyncOptions {
  readonly merge?: boolean | undefined;
  readonly noPush?: boolean | undefined;
  readonly deploy?: boolean | undefined;
  readonly repoRoot?: string | undefined;
}

export const runSync = async (io: OnboardIO, options: RunSyncOptions = {}): Promise<SyncResult> => {
  const repoRoot = options.repoRoot ?? REPO_ROOT;

  // Ensure clean checkout on main before syncing.
  const branchRes = await spawnCapture("git", ["branch", "--show-current"], { cwd: repoRoot });
  const branch = branchRes.status === 0 ? branchRes.stdout.trim() : "";
  if (branch !== "main") {
    throw new Error(
      `Sync requires being on branch "main" (currently on "${branch || "(detached HEAD)"}). Run \`git switch main\` first.`,
    );
  }
  const dirtyRes = await spawnCapture("git", ["status", "--porcelain"], { cwd: repoRoot });
  if (dirtyRes.status === 0 && dirtyRes.stdout.trim() !== "") {
    throw new Error("Working tree has uncommitted changes. Commit or stash them before running `pnpm onboard sync`.");
  }

  const beforeShaRes = await spawnCapture("git", ["rev-parse", "HEAD"], { cwd: repoRoot });
  const beforeSha = beforeShaRes.stdout.trim();

  // Fetch Canonical main directly by URL without ever mutating `origin`.
  io.warn(`Fetching ${CANONICAL_REPO} main...`);
  const fetched = await spawnCapture("git", ["fetch", CANONICAL_GIT_URL, "main"], { cwd: repoRoot });
  if (fetched.status !== 0) {
    throw new Error(`git fetch ${CANONICAL_GIT_URL} main failed: ${(fetched.stderr || fetched.stdout).trim()}`);
  }

  const countsRes = await spawnCapture("git", ["rev-list", "--left-right", "--count", "HEAD...FETCH_HEAD"], {
    cwd: repoRoot,
  });
  const [aheadRaw = "0", behindRaw = "0"] = countsRes.stdout.trim().split(/\s+/);
  const ahead = Number(aheadRaw);
  const behind = Number(behindRaw);

  let strategy: SyncResult["strategy"] = "up-to-date";
  if (behind > 0) {
    const ff = await spawnCapture("git", ["merge", "--ff-only", "FETCH_HEAD"], { cwd: repoRoot });
    if (ff.status === 0) {
      strategy = "fast-forward";
      io.warn(`[ok] Fast-forwarded main by ${behind} commit(s) from ${CANONICAL_REPO}.`);
    } else {
      const shouldMerge =
        options.merge === true ||
        (io.isInteractive &&
          (await promptConfirm(
            `Local main has ${ahead} local commit(s) and ${behind} upstream commit(s). Merge ${CANONICAL_REPO}/main into local main?`,
            false,
          )));
      if (!shouldMerge) {
        throw new Error(
          `Cannot fast-forward main (${ahead} ahead, ${behind} behind ${CANONICAL_REPO}/main). Re-run with \`pnpm onboard sync --merge\` to merge.`,
        );
      }
      const merged = await spawnCapture("git", ["merge", "--no-edit", "FETCH_HEAD"], { cwd: repoRoot });
      if (merged.status !== 0) {
        throw new Error(
          `Merge conflicted while syncing ${CANONICAL_REPO}/main. Resolve conflicts, commit, then push to origin/main.`,
        );
      }
      strategy = "merge";
      io.warn(`[ok] Merged ${CANONICAL_REPO}/main into local main.`);
    }
  } else {
    io.warn(`[ok] Local main is already up to date with ${CANONICAL_REPO}/main.`);
  }

  const afterShaRes = await spawnCapture("git", ["rev-parse", "HEAD"], { cwd: repoRoot });
  const afterSha = afterShaRes.stdout.trim();

  // Keep t3code submodule & tags synced after pulling upstream commits.
  if (strategy !== "up-to-date") {
    await spawnCapture("git", ["submodule", "update", "--init", "t3code"], { cwd: repoRoot });
    await spawnCapture("git", ["-C", "t3code", "fetch", "--tags"], { cwd: repoRoot });
  }

  // Push to origin/main unless --no-push.
  let pushed = false;
  if (!options.noPush) {
    io.warn("Pushing main to origin...");
    const pushRes = await spawnCapture("git", ["push", "origin", "main"], { cwd: repoRoot });
    if (pushRes.status !== 0) {
      throw new Error(`git push origin main failed: ${(pushRes.stderr || pushRes.stdout).trim()}`);
    }
    pushed = true;
    io.warn("[ok] Pushed main to origin.");
  }

  const originUrlRes = await spawnCapture("git", ["remote", "get-url", "origin"], { cwd: repoRoot });
  const originRepo = originUrlRes.status === 0 ? parseGitHubRepoFromRemote(originUrlRes.stdout) : undefined;
  const ciConfigured = originRepo ? await isCiConfiguredForRepo(originRepo, repoRoot) : false;

  let deployedLocally = false;
  if (ciConfigured && pushed) {
    if (!io.json) {
      io.info("[ok] CI is configured on your fork: deploy-prod.yml will deploy prod from this push automatically.");
      if (strategy !== "up-to-date") {
        io.info("     If you run local commands from this checkout, run `pnpm install --frozen-lockfile` first.");
      }
    }
  } else if (strategy !== "up-to-date") {
    const shouldDeploy =
      options.deploy === true ||
      (io.isInteractive &&
        (await promptConfirm(
          "CI is not configured on origin. Install dependencies and deploy prod locally now (`pnpm install --frozen-lockfile && pnpm onboard deploy`)?",
          true,
        )));
    if (shouldDeploy) {
      io.warn("Installing dependencies (`pnpm install --frozen-lockfile`) before local deploy...");
      const installed = await spawnStreaming("pnpm", ["install", "--frozen-lockfile"], {
        cwd: repoRoot,
        json: io.json,
      });
      if (installed.status !== 0) {
        throw new Error(`pnpm install --frozen-lockfile failed (exit ${installed.status}).`);
      }
      await runDeploy(io, { noPair: true, repoRoot });
      deployedLocally = true;
    } else if (!io.json) {
      io.info(
        "Next: run `pnpm install --frozen-lockfile && pnpm onboard deploy` locally to deploy the synced commits to prod.",
      );
    }
  }

  return {
    ok: true,
    upstreamUrl: CANONICAL_GIT_URL,
    strategy,
    beforeSha,
    afterSha,
    pushed,
    ciConfigured,
    deployedLocally,
  };
};

export const runSyncCommand = async (args: ReadonlyArray<string>, io: OnboardIO): Promise<number> => {
  const { values } = parseArgs({
    args: [...args],
    options: {
      merge: { type: "boolean", default: false },
      "no-push": { type: "boolean", default: false },
      deploy: { type: "boolean", default: false },
    },
  });

  const result = await runSync(io, {
    merge: values.merge,
    noPush: values["no-push"],
    deploy: values.deploy,
  });

  if (io.json) io.writeJson(result);
  return 0;
};
