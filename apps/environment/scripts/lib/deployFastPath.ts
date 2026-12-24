// Fail-closed eligibility check for skipping `pnpm run check` in `deploy-prod.yml` (ADR-0037 #389).
// Dependency-free: imported by both `scripts/updates-ci.ts` (plain Node) and Vitest tests.
import { COMMIT, type ProofStatus, provenStatus } from "../../src/updates/pins.ts";

export const T3_BUMP_WORKFLOW = ".github/workflows/bump.yml";
export const CLI_BUMP_WORKFLOW = ".github/workflows/cli-bump.yml";
export const DEPLOY_PROD_WORKFLOW = ".github/workflows/deploy-prod.yml";
export const CI_WORKFLOW = ".github/workflows/ci.yml";

/**
 * Exact paths that define or gate `ci.yml`'s `pnpm run check` execution: any PR modifying one of these must
 * run `pnpm run check` on `main` rather than trusting its own PR check run (ADR-0037).
 */
export const CI_CHECK_DEFINITION_PATHS: ReadonlyArray<string> = [
  CI_WORKFLOW,
  "scripts/check.ts",
  "vite.config.ts",
  "scripts/worktree-setup.ts",
  "scripts/workspace-guard.ts",
  "scripts/gen-workspace.ts",
  "scripts/verify-lock.ts",
];

/** Directory prefixes whose files define CI setup/checkout actions used by `ci.yml`'s `check` job (ADR-0037). */
export const CI_CHECK_DEFINITION_PREFIXES: ReadonlyArray<string> = [".github/actions/"];

/** Returns true when `file` modifies the CI check definition itself, disqualifying Proof 3. */
export const isCiCheckDefinitionPath = (file: string): boolean =>
  CI_CHECK_DEFINITION_PATHS.includes(file) || CI_CHECK_DEFINITION_PREFIXES.some((prefix) => file.startsWith(prefix));

export interface WorkflowRunSummary {
  readonly id?: unknown;
  readonly path?: unknown;
  readonly head_sha?: unknown;
  readonly head_branch?: unknown;
  readonly event?: unknown;
  readonly status?: unknown;
  readonly conclusion?: unknown;
  readonly repository?: { readonly full_name?: unknown } | null;
  readonly head_repository?: { readonly full_name?: unknown } | null;
}

export interface WorkflowJobSummary {
  readonly name?: unknown;
  readonly status?: unknown;
  readonly conclusion?: unknown;
}

export interface PullRequestSummary {
  readonly number?: unknown;
  readonly state?: unknown;
  readonly merged_at?: unknown;
  readonly merge_commit_sha?: unknown;
  readonly base?: {
    readonly ref?: unknown;
    readonly repo?: { readonly full_name?: unknown } | null;
  } | null;
  readonly head?: {
    readonly sha?: unknown;
    readonly repo?: { readonly full_name?: unknown } | null;
  } | null;
}

export interface GitCommitSummary {
  readonly sha?: unknown;
  readonly tree?: { readonly sha?: unknown } | null;
}

export interface DeployFastPathContext {
  readonly stage: string;
  readonly ref: string | undefined;
  readonly sha: string;
  readonly headIsMainTip: boolean;
  readonly repository: string;
  /** 40-hex git tree SHA of `HEAD` (`git rev-parse <sha>^{tree}`); required for Proof 3. */
  readonly headTreeSha?: string | undefined;
  /** Paths changed in `<sha>~1..<sha>`; `undefined` when unavailable (fails Proof 3 closed). */
  readonly changedFiles?: ReadonlyArray<string> | undefined;
}

export interface DeployFastPathDecision {
  readonly skipCheck: boolean;
  readonly reason: string;
  readonly proof?: "t3-bump" | "prior-deploy-prod" | "merged-pr-ci";
}

const isSameRepo = (run: WorkflowRunSummary, repository: string): boolean =>
  run.repository?.full_name === repository && run.head_repository?.full_name === repository;

const hasCompletedSuccessfulJob = (jobs: ReadonlyArray<WorkflowJobSummary> | undefined, name: string): boolean =>
  (jobs ?? []).some((job) => job.name === name && job.status === "completed" && job.conclusion === "success");

const verifyProvenT3Bump = (input: {
  readonly statuses: ReadonlyArray<ProofStatus>;
  readonly provenRun?: WorkflowRunSummary | undefined;
  readonly provenRunJobs?: ReadonlyArray<WorkflowJobSummary> | undefined;
  readonly repository: string;
}): { readonly ok: true; readonly runId: number } | { readonly ok: false; readonly reason: string } => {
  const status = provenStatus(input.statuses);
  if (status === undefined) return { ok: false, reason: "HEAD has no t3flare/proven status set by GitHub Actions" };
  if (status.repository !== input.repository)
    return { ok: false, reason: `t3flare/proven names a run of ${status.repository}, not ${input.repository}` };
  const run = input.provenRun;
  if (run === undefined) return { ok: false, reason: `t3flare/proven target run ${status.runId} was not read` };
  if (!isSameRepo(run, input.repository)) return { ok: false, reason: "t3flare/proven run is not this repository's" };
  // #324: cli-bump.ts runs only cliManifest.test.ts, not full pnpm run check, so cli-bump.yml must never skip check.
  if (run.path === CLI_BUMP_WORKFLOW)
    return {
      ok: false,
      reason: `t3flare/proven points to ${CLI_BUMP_WORKFLOW}, which does not run full pnpm run check`,
    };
  if (run.path !== T3_BUMP_WORKFLOW)
    return { ok: false, reason: `t3flare/proven points to ${String(run.path)}, not ${T3_BUMP_WORKFLOW}` };
  if (run.head_branch !== "main")
    return { ok: false, reason: `t3flare/proven run is on ${String(run.head_branch)}, not main` };
  if (run.event !== "schedule" && run.event !== "workflow_dispatch")
    return { ok: false, reason: `t3flare/proven run was started by ${String(run.event)}` };
  if (run.status === "completed") {
    return run.conclusion === "success"
      ? { ok: true, runId: status.runId }
      : { ok: false, reason: `t3flare/proven run ${status.runId} concluded with ${String(run.conclusion)}` };
  }
  // An on-demand Update run of bump.yml stays `in_progress` while its `land` job watches deploy-prod.yml;
  // accept it only when both its `bump` (which runs `pnpm run check`) and `publish` jobs completed successfully.
  if (run.status === "in_progress") {
    if (
      hasCompletedSuccessfulJob(input.provenRunJobs, "bump") &&
      hasCompletedSuccessfulJob(input.provenRunJobs, "publish")
    ) {
      return { ok: true, runId: status.runId };
    }
    return {
      ok: false,
      reason: `t3flare/proven run ${status.runId} is in progress without completed successful bump and publish jobs`,
    };
  }
  return { ok: false, reason: `t3flare/proven run ${status.runId} has status ${String(run.status)}` };
};

const verifyPriorDeployProd = (input: {
  readonly runs: ReadonlyArray<WorkflowRunSummary>;
  readonly sha: string;
  readonly repository: string;
}): { readonly ok: true; readonly runId: number } | { readonly ok: false; readonly reason: string } => {
  const match = input.runs.find(
    (run) =>
      typeof run.id === "number" &&
      isSameRepo(run, input.repository) &&
      run.path === DEPLOY_PROD_WORKFLOW &&
      run.head_sha === input.sha &&
      run.head_branch === "main" &&
      run.status === "completed" &&
      run.conclusion === "success" &&
      (run.event === "push" || run.event === "workflow_dispatch"),
  );
  return match !== undefined
    ? { ok: true, runId: match.id as number }
    : { ok: false, reason: `no completed successful ${DEPLOY_PROD_WORKFLOW} run on main for ${input.sha}` };
};

const mergedPrLocalRefusal = (input: {
  readonly headTreeSha?: string | undefined;
  readonly changedFiles?: ReadonlyArray<string> | undefined;
}): string | undefined => {
  if (!COMMIT.test(input.headTreeSha ?? "")) return "HEAD git tree SHA is unavailable";
  if (input.changedFiles === undefined) return "changed files for HEAD~1..HEAD are unavailable";
  const checkDefinitionFile = input.changedFiles.find(isCiCheckDefinitionPath);
  if (checkDefinitionFile !== undefined)
    return `HEAD modifies CI check definition (${checkDefinitionFile}); running full pnpm run check`;
  return undefined;
};

const findMergedPr = (
  pulls: ReadonlyArray<PullRequestSummary>,
  sha: string,
  repository: string,
): { readonly number: number; readonly headSha: string } | undefined => {
  for (const pr of pulls) {
    if (
      typeof pr.number === "number" &&
      pr.state === "closed" &&
      typeof pr.merged_at === "string" &&
      pr.merged_at !== "" &&
      pr.merge_commit_sha === sha &&
      pr.base?.ref === "main" &&
      pr.base?.repo?.full_name === repository &&
      pr.head?.repo?.full_name === repository &&
      typeof pr.head?.sha === "string" &&
      COMMIT.test(pr.head.sha)
    ) {
      return { number: pr.number, headSha: pr.head.sha };
    }
  }
  return undefined;
};

const isMatchingCiRun = (
  run: WorkflowRunSummary,
  headSha: string,
  repository: string,
): run is WorkflowRunSummary & { readonly id: number } =>
  typeof run.id === "number" &&
  isSameRepo(run, repository) &&
  run.path === CI_WORKFLOW &&
  run.head_sha === headSha &&
  run.event === "pull_request" &&
  run.status === "completed" &&
  run.conclusion === "success";

const verifyMergedPrCiCheck = (input: {
  readonly sha: string;
  readonly repository: string;
  readonly headTreeSha?: string | undefined;
  readonly changedFiles?: ReadonlyArray<string> | undefined;
  readonly commitPulls?: ReadonlyArray<PullRequestSummary> | undefined;
  readonly prHeadCommit?: GitCommitSummary | undefined;
  readonly prCiRuns?: ReadonlyArray<WorkflowRunSummary> | undefined;
  readonly prCiRunJobs?: Readonly<Record<number, ReadonlyArray<WorkflowJobSummary>>> | undefined;
}):
  | { readonly ok: true; readonly prNumber: number; readonly runId: number }
  | { readonly ok: false; readonly reason: string } => {
  const localRefusal = mergedPrLocalRefusal(input);
  if (localRefusal !== undefined) return { ok: false, reason: localRefusal };

  const pr = findMergedPr(input.commitPulls ?? [], input.sha, input.repository);
  if (pr === undefined) {
    return {
      ok: false,
      reason: `no same-repo merged PR to main with merge_commit_sha ${input.sha}`,
    };
  }

  const prHeadCommit = input.prHeadCommit;
  if (prHeadCommit === undefined) {
    return { ok: false, reason: `PR #${pr.number} head commit ${pr.headSha} was not read` };
  }
  if (prHeadCommit.sha !== undefined && prHeadCommit.sha !== pr.headSha) {
    return {
      ok: false,
      reason: `PR #${pr.number} commit object ${JSON.stringify(prHeadCommit.sha)} does not match ${pr.headSha}`,
    };
  }
  const prHeadTreeSha = prHeadCommit.tree?.sha;
  if (typeof prHeadTreeSha !== "string" || !COMMIT.test(prHeadTreeSha)) {
    return { ok: false, reason: `PR #${pr.number} head commit ${pr.headSha} has no valid git tree SHA` };
  }
  if (prHeadTreeSha !== input.headTreeSha) {
    return {
      ok: false,
      reason: `PR #${pr.number} head tree ${prHeadTreeSha} does not match HEAD tree ${input.headTreeSha}`,
    };
  }

  const matchingRuns = (input.prCiRuns ?? []).filter((run) => isMatchingCiRun(run, pr.headSha, input.repository));
  if (matchingRuns.length === 0) {
    return {
      ok: false,
      reason: `no completed successful ${CI_WORKFLOW} pull_request run for PR #${pr.number} head ${pr.headSha}`,
    };
  }

  const passingRun = matchingRuns.find((run) => hasCompletedSuccessfulJob(input.prCiRunJobs?.[run.id], "check"));
  if (passingRun === undefined) {
    return {
      ok: false,
      reason: `PR #${pr.number} ${CI_WORKFLOW} run(s) had no completed successful check job`,
    };
  }
  return { ok: true, prNumber: pr.number, runId: passingRun.id };
};

const preconditionRefusal = (input: DeployFastPathContext): string | undefined => {
  if (input.stage !== "prod") return `stage is ${JSON.stringify(input.stage)}; only prod may skip check`;
  if (input.ref !== "refs/heads/main")
    return `ref is ${JSON.stringify(input.ref ?? "")}; only refs/heads/main may skip check`;
  if (!COMMIT.test(input.sha)) return `sha is not a 40-hex commit: ${JSON.stringify(input.sha)}`;
  if (!input.headIsMainTip) return `${input.sha} is not origin/main`;
  if (input.repository === "") return "GITHUB_REPOSITORY is unset";
  return undefined;
};

/**
 * Pure fail-closed decision for whether `deploy-prod.yml` may skip `pnpm run check`.
 * Skips only on `prod` + `refs/heads/main` at `origin/main` when `HEAD` has either:
 *   1. a verified `t3flare/proven` status pointing to a passing `.github/workflows/bump.yml` run on `main`
 *      (explicitly refusing `.github/workflows/cli-bump.yml`),
 *   2. a prior completed, successful `.github/workflows/deploy-prod.yml` run on `main` for the exact same `HEAD`, or
 *   3. a same-repo PR merged to `main` whose head commit has the exact same git tree SHA as `HEAD`, does not modify
 *      the CI check definition, and has a completed, successful `.github/workflows/ci.yml` `pull_request` run with a
 *      completed, successful `check` job.
 */
export const decideDeployFastPath = (
  input: DeployFastPathContext & {
    readonly statuses: ReadonlyArray<ProofStatus>;
    readonly provenRun?: WorkflowRunSummary | undefined;
    readonly provenRunJobs?: ReadonlyArray<WorkflowJobSummary> | undefined;
    readonly deployProdRuns: ReadonlyArray<WorkflowRunSummary>;
    readonly commitPulls?: ReadonlyArray<PullRequestSummary> | undefined;
    readonly prHeadCommit?: GitCommitSummary | undefined;
    readonly prCiRuns?: ReadonlyArray<WorkflowRunSummary> | undefined;
    readonly prCiRunJobs?: Readonly<Record<number, ReadonlyArray<WorkflowJobSummary>>> | undefined;
  },
): DeployFastPathDecision => {
  const refusal = preconditionRefusal(input);
  if (refusal !== undefined) return { skipCheck: false, reason: refusal };

  const proof1 = verifyProvenT3Bump({
    statuses: input.statuses,
    provenRun: input.provenRun,
    provenRunJobs: input.provenRunJobs,
    repository: input.repository,
  });
  if (proof1.ok) {
    return {
      skipCheck: true,
      proof: "t3-bump",
      reason: `verified t3flare/proven from ${T3_BUMP_WORKFLOW} run ${proof1.runId} on main`,
    };
  }

  const proof2 = verifyPriorDeployProd({
    runs: input.deployProdRuns,
    sha: input.sha,
    repository: input.repository,
  });
  if (proof2.ok) {
    return {
      skipCheck: true,
      proof: "prior-deploy-prod",
      reason: `verified prior passing ${DEPLOY_PROD_WORKFLOW} run ${proof2.runId} on main for ${input.sha}`,
    };
  }

  const proof3 = verifyMergedPrCiCheck({
    sha: input.sha,
    repository: input.repository,
    headTreeSha: input.headTreeSha,
    changedFiles: input.changedFiles,
    commitPulls: input.commitPulls,
    prHeadCommit: input.prHeadCommit,
    prCiRuns: input.prCiRuns,
    prCiRunJobs: input.prCiRunJobs,
  });
  if (proof3.ok) {
    return {
      skipCheck: true,
      proof: "merged-pr-ci",
      reason: `verified PR #${proof3.prNumber} exact git tree match (${input.headTreeSha}) with passing ${CI_WORKFLOW} check job in run ${proof3.runId}`,
    };
  }

  return { skipCheck: false, reason: `${proof1.reason}; ${proof2.reason}; ${proof3.reason}` };
};

export interface DeployFastPathApi {
  readonly statuses: (sha: string) => Promise<ReadonlyArray<ProofStatus>>;
  readonly run: (runId: number) => Promise<WorkflowRunSummary>;
  readonly runJobs: (runId: number) => Promise<ReadonlyArray<WorkflowJobSummary>>;
  readonly deployProdRuns: (sha: string) => Promise<ReadonlyArray<WorkflowRunSummary>>;
  readonly commitPulls: (sha: string) => Promise<ReadonlyArray<PullRequestSummary>>;
  readonly gitCommit: (sha: string) => Promise<GitCommitSummary>;
  readonly ciRuns: (headSha: string) => Promise<ReadonlyArray<WorkflowRunSummary>>;
}

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Fetches proofs from GitHub Actions API and decides whether `deploy-prod.yml` may skip `pnpm run check`.
 * Short-circuits before any API call when preconditions fail; isolates Proof 1, Proof 2, and Proof 3 lookup errors
 * (such as an expired `t3flare/proven` run returning 404) so later proofs still run, and fails closed on any
 * unrecovered API error.
 */
export const resolveDeployFastPath = async (
  input: DeployFastPathContext,
  api: DeployFastPathApi,
): Promise<DeployFastPathDecision> => {
  const refusal = preconditionRefusal(input);
  if (refusal !== undefined) return { skipCheck: false, reason: refusal };

  let proof1Reason: string;
  try {
    const statuses = await api.statuses(input.sha);
    const status = provenStatus(statuses);
    let provenRun: WorkflowRunSummary | undefined;
    let provenRunJobs: ReadonlyArray<WorkflowJobSummary> | undefined;
    if (status !== undefined && status.repository === input.repository) {
      provenRun = await api.run(status.runId);
      if (provenRun.path === T3_BUMP_WORKFLOW && provenRun.status === "in_progress") {
        provenRunJobs = await api.runJobs(status.runId);
      }
    }
    const proof1 = verifyProvenT3Bump({
      statuses,
      provenRun,
      provenRunJobs,
      repository: input.repository,
    });
    if (proof1.ok) {
      return {
        skipCheck: true,
        proof: "t3-bump",
        reason: `verified t3flare/proven from ${T3_BUMP_WORKFLOW} run ${proof1.runId} on main`,
      };
    }
    proof1Reason = proof1.reason;
  } catch (error) {
    proof1Reason = `GitHub API error checking t3flare/proven: ${errorMessage(error)}`;
  }

  let proof2Reason: string;
  try {
    const deployProdRuns = await api.deployProdRuns(input.sha);
    const proof2 = verifyPriorDeployProd({
      runs: deployProdRuns,
      sha: input.sha,
      repository: input.repository,
    });
    if (proof2.ok) {
      return {
        skipCheck: true,
        proof: "prior-deploy-prod",
        reason: `verified prior passing ${DEPLOY_PROD_WORKFLOW} run ${proof2.runId} on main for ${input.sha}`,
      };
    }
    proof2Reason = proof2.reason;
  } catch (error) {
    proof2Reason = `GitHub API error checking ${DEPLOY_PROD_WORKFLOW}: ${errorMessage(error)}`;
  }

  const localRefusal = mergedPrLocalRefusal(input);
  if (localRefusal !== undefined) {
    return { skipCheck: false, reason: `${proof1Reason}; ${proof2Reason}; ${localRefusal}` };
  }

  try {
    const commitPulls = await api.commitPulls(input.sha);
    const pr = findMergedPr(commitPulls, input.sha, input.repository);
    let prHeadCommit: GitCommitSummary | undefined;
    let prCiRuns: ReadonlyArray<WorkflowRunSummary> | undefined;
    const prCiRunJobs: Record<number, ReadonlyArray<WorkflowJobSummary>> = {};

    if (pr !== undefined) {
      prHeadCommit = await api.gitCommit(pr.headSha);
      const treeMatches =
        (prHeadCommit.sha === undefined || prHeadCommit.sha === pr.headSha) &&
        typeof prHeadCommit.tree?.sha === "string" &&
        COMMIT.test(prHeadCommit.tree.sha) &&
        prHeadCommit.tree.sha === input.headTreeSha;
      if (treeMatches) {
        prCiRuns = await api.ciRuns(pr.headSha);
        for (const run of prCiRuns) {
          if (!isMatchingCiRun(run, pr.headSha, input.repository)) continue;
          const jobs = await api.runJobs(run.id);
          prCiRunJobs[run.id] = jobs;
          if (hasCompletedSuccessfulJob(jobs, "check")) break;
        }
      }
    }

    const proof3 = verifyMergedPrCiCheck({
      sha: input.sha,
      repository: input.repository,
      headTreeSha: input.headTreeSha,
      changedFiles: input.changedFiles,
      commitPulls,
      prHeadCommit,
      prCiRuns,
      prCiRunJobs,
    });
    if (proof3.ok) {
      return {
        skipCheck: true,
        proof: "merged-pr-ci",
        reason: `verified PR #${proof3.prNumber} exact git tree match (${input.headTreeSha}) with passing ${CI_WORKFLOW} check job in run ${proof3.runId}`,
      };
    }
    return { skipCheck: false, reason: `${proof1Reason}; ${proof2Reason}; ${proof3.reason}` };
  } catch (error) {
    return {
      skipCheck: false,
      reason: `${proof1Reason}; ${proof2Reason}; GitHub API error checking merged PR ${CI_WORKFLOW}: ${errorMessage(error)}`,
    };
  }
};
