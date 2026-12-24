// Fail-closed eligibility check for skipping `pnpm run check` in `deploy-prod.yml` (ADR-0037 #389 + Proof 3).
// Dependency-free: imported by both `scripts/updates-ci.ts` (plain Node) and Vitest tests.
import { COMMIT, type ProofStatus, provenStatus } from "../../src/updates/pins.ts";
import { t3ManifestRefusal } from "./land.ts";

export const T3_BUMP_WORKFLOW = ".github/workflows/bump.yml";
export const CLI_BUMP_WORKFLOW = ".github/workflows/cli-bump.yml";
export const DEPLOY_PROD_WORKFLOW = ".github/workflows/deploy-prod.yml";
export const CI_WORKFLOW = ".github/workflows/ci.yml";

const ROOT_PACKAGE_JSON = "package.json";

/**
 * GitHub REST API maximum page size (`per_page=100`). When a list response reaches this count, pagination may be
 * truncated, so Proof 3 fails closed rather than trusting a potentially partial list (ADR-0037, ADR-0049).
 */
export const GITHUB_API_MAX_PER_PAGE = 100;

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
  "scripts/lock.ts",
  "scripts/lockGraph.ts",
  "apps/environment/build.ts",
];

/** Directory prefixes whose files define CI actions or check helpers executed by `ci.yml`'s `check` job (ADR-0037). */
export const CI_CHECK_DEFINITION_PREFIXES: ReadonlyArray<string> = [".github/actions/", "scripts/lib/"];

/** Returns true when `file` modifies the CI check definition itself, disqualifying Proof 3. */
export const isCiCheckDefinitionPath = (file: string): boolean =>
  CI_CHECK_DEFINITION_PATHS.includes(file) || CI_CHECK_DEFINITION_PREFIXES.some((prefix) => file.startsWith(prefix));

export interface WorkflowRunSummary {
  readonly id?: unknown;
  readonly run_number?: unknown;
  readonly created_at?: unknown;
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
    readonly sha?: unknown;
    readonly repo?: { readonly full_name?: unknown } | null;
  } | null;
  readonly head?: {
    readonly ref?: unknown;
    readonly sha?: unknown;
    readonly repo?: { readonly full_name?: unknown } | null;
  } | null;
}

export interface GitCommitSummary {
  readonly sha?: unknown;
  readonly tree?: { readonly sha?: unknown } | null;
}

export interface CommitCompareSummary {
  readonly status?: unknown;
  readonly behind_by?: unknown;
}

export interface MergedPrCiEvidence {
  readonly commitPulls?: ReadonlyArray<PullRequestSummary> | undefined;
  readonly prHeadCommit?: GitCommitSummary | undefined;
  readonly prCompare?: CommitCompareSummary | undefined;
  readonly prCiRuns?: ReadonlyArray<WorkflowRunSummary> | undefined;
  readonly prCiRunJobs?: Readonly<Record<number, ReadonlyArray<WorkflowJobSummary>>> | undefined;
}

export interface DeployFastPathContext {
  readonly stage: string;
  readonly ref: string | undefined;
  readonly sha: string;
  readonly headIsMainTip: boolean;
  readonly repository: string;
  /** 40-hex git tree SHA of `HEAD` (`git rev-parse --verify <sha>^{tree}`); required for Proof 3. */
  readonly headTreeSha?: string | undefined;
  /** 40-hex first parent SHA of `HEAD` (`git rev-parse --verify <sha>^1`); required for Proof 3. */
  readonly headParentSha?: string | undefined;
  /** True when `HEAD` has a second parent (`<sha>^2` exists, i.e. a merge commit); fails Proof 3 closed. */
  readonly headHasSecondParent?: boolean | undefined;
  /** Paths changed in `<sha>^1..<sha>` with `--no-renames`; `undefined` when unavailable (fails Proof 3 closed). */
  readonly changedFiles?: ReadonlyArray<string> | undefined;
  /** Root `package.json` at `<sha>^1`, required when `package.json` is in `changedFiles`. */
  readonly basePackageJson?: string | undefined;
  /** Root `package.json` at `<sha>`, required when `package.json` is in `changedFiles`. */
  readonly headPackageJson?: string | undefined;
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

interface VerifiedMergedPr {
  readonly number: number;
  readonly baseSha: string;
  readonly headRef: string;
  readonly headSha: string;
}

const acceptT3Bump = (runId: number): DeployFastPathDecision => ({
  skipCheck: true,
  proof: "t3-bump",
  reason: `verified t3flare/proven from ${T3_BUMP_WORKFLOW} run ${runId} on main`,
});

const acceptPriorDeployProd = (runId: number, sha: string): DeployFastPathDecision => ({
  skipCheck: true,
  proof: "prior-deploy-prod",
  reason: `verified prior passing ${DEPLOY_PROD_WORKFLOW} run ${runId} on main for ${sha}`,
});

const acceptMergedPrCi = (prNumber: number, runId: number, headTreeSha: string): DeployFastPathDecision => ({
  skipCheck: true,
  proof: "merged-pr-ci",
  reason: `verified PR #${prNumber} exact git tree match (${headTreeSha}) with passing ${CI_WORKFLOW} check job in run ${runId}`,
});

const mergedPrLocalRefusal = (input: {
  readonly headTreeSha?: string | undefined;
  readonly headParentSha?: string | undefined;
  readonly headHasSecondParent?: boolean | undefined;
  readonly changedFiles?: ReadonlyArray<string> | undefined;
  readonly basePackageJson?: string | undefined;
  readonly headPackageJson?: string | undefined;
}): string | undefined => {
  if (!COMMIT.test(input.headTreeSha ?? "")) return "HEAD git tree SHA is unavailable";
  if (!COMMIT.test(input.headParentSha ?? "")) return "HEAD first parent SHA is unavailable";
  if (input.headHasSecondParent !== false) {
    return input.headHasSecondParent === true
      ? "HEAD has multiple parents; only single-parent commits may use Proof 3"
      : "HEAD parent count is unavailable";
  }
  if (input.changedFiles === undefined) return "changed files for HEAD^1..HEAD are unavailable";
  const checkDefinitionFile = input.changedFiles.find(isCiCheckDefinitionPath);
  if (checkDefinitionFile !== undefined)
    return `HEAD modifies CI check definition (${checkDefinitionFile}); running full pnpm run check`;
  if (input.changedFiles.includes(ROOT_PACKAGE_JSON)) {
    if (input.basePackageJson === undefined || input.headPackageJson === undefined) {
      return `HEAD modifies ${ROOT_PACKAGE_JSON} and its before/after contents are unavailable`;
    }
    let manifestRefusal: string | undefined;
    try {
      manifestRefusal = t3ManifestRefusal(input.basePackageJson, input.headPackageJson);
    } catch {
      manifestRefusal = `${ROOT_PACKAGE_JSON} could not be parsed as JSON`;
    }
    if (manifestRefusal !== undefined) return `HEAD modifies root ${manifestRefusal}`;
  }
  return undefined;
};

const findUniqueMergedPr = (
  pulls: ReadonlyArray<PullRequestSummary>,
  sha: string,
  headParentSha: string,
  repository: string,
): { readonly ok: true; readonly pr: VerifiedMergedPr } | { readonly ok: false; readonly reason: string } => {
  if (pulls.length >= GITHUB_API_MAX_PER_PAGE) {
    return {
      ok: false,
      reason: `GET /commits/${sha}/pulls returned ${pulls.length} PRs (pagination limit ${GITHUB_API_MAX_PER_PAGE}); failing closed`,
    };
  }
  const withMergeSha = pulls.filter((pr) => pr.merge_commit_sha === sha);
  if (withMergeSha.length === 0) {
    return { ok: false, reason: `no same-repo merged PR to main with merge_commit_sha ${sha}` };
  }
  if (withMergeSha.length > 1) {
    return { ok: false, reason: `ambiguous: ${withMergeSha.length} PRs share merge_commit_sha ${sha}` };
  }
  const pr = withMergeSha[0]!;
  if (typeof pr.number !== "number") return { ok: false, reason: `merged PR for ${sha} has no numeric number` };
  if (pr.state !== "closed" || typeof pr.merged_at !== "string" || pr.merged_at === "") {
    return { ok: false, reason: `PR #${pr.number} is not closed and merged` };
  }
  if (pr.base?.ref !== "main" || pr.base?.repo?.full_name !== repository) {
    return { ok: false, reason: `PR #${pr.number} does not target ${repository}:main` };
  }
  if (typeof pr.base?.sha !== "string" || !COMMIT.test(pr.base.sha)) {
    return { ok: false, reason: `PR #${pr.number} has no valid base commit SHA` };
  }
  if (pr.base.sha !== headParentSha) {
    return { ok: false, reason: `PR #${pr.number} base ${pr.base.sha} does not match HEAD^1 ${headParentSha}` };
  }
  if (pr.head?.repo?.full_name !== repository) {
    return { ok: false, reason: `PR #${pr.number} is from a fork or unavailable head repository` };
  }
  if (typeof pr.head?.ref !== "string" || pr.head.ref === "") {
    return { ok: false, reason: `PR #${pr.number} has no valid head branch name` };
  }
  if (typeof pr.head?.sha !== "string" || !COMMIT.test(pr.head.sha)) {
    return { ok: false, reason: `PR #${pr.number} has no valid head commit SHA` };
  }
  return {
    ok: true,
    pr: { number: pr.number, baseSha: pr.base.sha, headRef: pr.head.ref, headSha: pr.head.sha },
  };
};

const prHeadTreeRefusal = (
  pr: VerifiedMergedPr,
  prHeadCommit: GitCommitSummary | undefined,
  headTreeSha: string,
): string | undefined => {
  if (prHeadCommit === undefined) return `PR #${pr.number} head commit ${pr.headSha} was not read`;
  if (prHeadCommit.sha !== pr.headSha) {
    return `PR #${pr.number} commit object ${JSON.stringify(prHeadCommit.sha)} does not match ${pr.headSha}`;
  }
  const prHeadTreeSha = prHeadCommit.tree?.sha;
  if (typeof prHeadTreeSha !== "string" || !COMMIT.test(prHeadTreeSha)) {
    return `PR #${pr.number} head commit ${pr.headSha} has no valid git tree SHA`;
  }
  if (prHeadTreeSha !== headTreeSha) {
    return `PR #${pr.number} head tree ${prHeadTreeSha} does not match HEAD tree ${headTreeSha}`;
  }
  return undefined;
};

const prCompareRefusal = (pr: VerifiedMergedPr, compare: CommitCompareSummary | undefined): string | undefined => {
  if (compare === undefined) return `PR #${pr.number} base..head comparison was not read`;
  if (compare.behind_by !== 0 || (compare.status !== "ahead" && compare.status !== "identical")) {
    return `PR #${pr.number} head ${pr.headSha} is not up to date with base ${pr.baseSha} (status=${JSON.stringify(compare.status)}, behind_by=${JSON.stringify(compare.behind_by)})`;
  }
  return undefined;
};

const isCandidateCiRun = (
  run: WorkflowRunSummary,
  pr: VerifiedMergedPr,
  repository: string,
): run is WorkflowRunSummary & { readonly id: number } =>
  typeof run.id === "number" &&
  isSameRepo(run, repository) &&
  run.path === CI_WORKFLOW &&
  run.head_sha === pr.headSha &&
  run.head_branch === pr.headRef &&
  run.event === "pull_request" &&
  run.status === "completed";

const compareRunRecency = (
  a: WorkflowRunSummary & { readonly id: number },
  b: WorkflowRunSummary & { readonly id: number },
): number => {
  if (typeof a.run_number === "number" && typeof b.run_number === "number" && a.run_number !== b.run_number) {
    return a.run_number - b.run_number;
  }
  if (typeof a.created_at === "string" && typeof b.created_at === "string" && a.created_at !== b.created_at) {
    return a.created_at < b.created_at ? -1 : 1;
  }
  return a.id - b.id;
};

const latestCandidateCiRun = (
  runs: ReadonlyArray<WorkflowRunSummary>,
  pr: VerifiedMergedPr,
  repository: string,
):
  | { readonly ok: true; readonly run: WorkflowRunSummary & { readonly id: number } }
  | { readonly ok: false; readonly reason: string } => {
  if (runs.length >= GITHUB_API_MAX_PER_PAGE) {
    return {
      ok: false,
      reason: `GET ${CI_WORKFLOW} runs returned ${runs.length} runs (pagination limit ${GITHUB_API_MAX_PER_PAGE}); failing closed`,
    };
  }
  const candidates = runs.filter((run) => isCandidateCiRun(run, pr, repository));
  if (candidates.length === 0) {
    return {
      ok: false,
      reason: `no completed ${CI_WORKFLOW} pull_request run for PR #${pr.number} (${pr.headRef} @ ${pr.headSha})`,
    };
  }
  const latest = candidates.reduce((best, current) => (compareRunRecency(current, best) > 0 ? current : best));
  return { ok: true, run: latest };
};

const verifyMergedPrCiCheck = (
  input: {
    readonly sha: string;
    readonly repository: string;
    readonly headTreeSha?: string | undefined;
    readonly headParentSha?: string | undefined;
    readonly headHasSecondParent?: boolean | undefined;
    readonly changedFiles?: ReadonlyArray<string> | undefined;
    readonly basePackageJson?: string | undefined;
    readonly headPackageJson?: string | undefined;
  } & MergedPrCiEvidence,
):
  | { readonly ok: true; readonly prNumber: number; readonly runId: number }
  | { readonly ok: false; readonly reason: string } => {
  const localRefusal = mergedPrLocalRefusal(input);
  if (localRefusal !== undefined) return { ok: false, reason: localRefusal };

  const prResult = findUniqueMergedPr(input.commitPulls ?? [], input.sha, input.headParentSha!, input.repository);
  if (!prResult.ok) return prResult;
  const { pr } = prResult;

  const treeRefusal = prHeadTreeRefusal(pr, input.prHeadCommit, input.headTreeSha!);
  if (treeRefusal !== undefined) return { ok: false, reason: treeRefusal };

  const compareRefusal = prCompareRefusal(pr, input.prCompare);
  if (compareRefusal !== undefined) return { ok: false, reason: compareRefusal };

  const latestResult = latestCandidateCiRun(input.prCiRuns ?? [], pr, input.repository);
  if (!latestResult.ok) return latestResult;
  const latestRun = latestResult.run;

  if (latestRun.conclusion !== "success") {
    return {
      ok: false,
      reason: `latest ${CI_WORKFLOW} run ${latestRun.id} for PR #${pr.number} concluded with ${JSON.stringify(latestRun.conclusion)}`,
    };
  }
  if (!hasCompletedSuccessfulJob(input.prCiRunJobs?.[latestRun.id], "check")) {
    return {
      ok: false,
      reason: `latest ${CI_WORKFLOW} run ${latestRun.id} for PR #${pr.number} had no completed successful check job`,
    };
  }
  return { ok: true, prNumber: pr.number, runId: latestRun.id };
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
 *   3. a unique, single-parent same-repo PR merged to `main` (`pr.base.sha === HEAD^1`, `behind_by === 0`), whose head
 *      commit has the exact same git tree SHA as `HEAD`, does not modify the CI check definition (or root `package.json`
 *      beyond `packageManager`/`engines.node`), and whose latest completed `.github/workflows/ci.yml` `pull_request` run
 *      on `pr.head.ref` concluded `success` with a completed, successful `check` job.
 */
export const decideDeployFastPath = (
  input: DeployFastPathContext & {
    readonly statuses: ReadonlyArray<ProofStatus>;
    readonly provenRun?: WorkflowRunSummary | undefined;
    readonly provenRunJobs?: ReadonlyArray<WorkflowJobSummary> | undefined;
    readonly deployProdRuns: ReadonlyArray<WorkflowRunSummary>;
  } & MergedPrCiEvidence,
): DeployFastPathDecision => {
  const refusal = preconditionRefusal(input);
  if (refusal !== undefined) return { skipCheck: false, reason: refusal };

  const proof1 = verifyProvenT3Bump({
    statuses: input.statuses,
    provenRun: input.provenRun,
    provenRunJobs: input.provenRunJobs,
    repository: input.repository,
  });
  if (proof1.ok) return acceptT3Bump(proof1.runId);

  const proof2 = verifyPriorDeployProd({
    runs: input.deployProdRuns,
    sha: input.sha,
    repository: input.repository,
  });
  if (proof2.ok) return acceptPriorDeployProd(proof2.runId, input.sha);

  const proof3 = verifyMergedPrCiCheck(input);
  if (proof3.ok) return acceptMergedPrCi(proof3.prNumber, proof3.runId, input.headTreeSha!);

  return { skipCheck: false, reason: `${proof1.reason}; ${proof2.reason}; ${proof3.reason}` };
};

export interface DeployFastPathApi {
  readonly statuses: (sha: string) => Promise<ReadonlyArray<ProofStatus>>;
  readonly run: (runId: number) => Promise<WorkflowRunSummary>;
  readonly runJobs: (runId: number) => Promise<ReadonlyArray<WorkflowJobSummary>>;
  readonly deployProdRuns: (sha: string) => Promise<ReadonlyArray<WorkflowRunSummary>>;
  readonly commitPulls: (sha: string) => Promise<ReadonlyArray<PullRequestSummary>>;
  readonly gitCommit: (sha: string) => Promise<GitCommitSummary>;
  readonly compareCommits: (baseSha: string, headSha: string) => Promise<CommitCompareSummary>;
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
    if (proof1.ok) return acceptT3Bump(proof1.runId);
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
    if (proof2.ok) return acceptPriorDeployProd(proof2.runId, input.sha);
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
    const prResult = findUniqueMergedPr(commitPulls, input.sha, input.headParentSha!, input.repository);
    let prHeadCommit: GitCommitSummary | undefined;
    let prCompare: CommitCompareSummary | undefined;
    let prCiRuns: ReadonlyArray<WorkflowRunSummary> | undefined;
    const prCiRunJobs: Record<number, ReadonlyArray<WorkflowJobSummary>> = {};

    if (prResult.ok) {
      const { pr } = prResult;
      prHeadCommit = await api.gitCommit(pr.headSha);
      if (prHeadTreeRefusal(pr, prHeadCommit, input.headTreeSha!) === undefined) {
        prCompare = await api.compareCommits(pr.baseSha, pr.headSha);
        if (prCompareRefusal(pr, prCompare) === undefined) {
          prCiRuns = await api.ciRuns(pr.headSha);
          const latestResult = latestCandidateCiRun(prCiRuns, pr, input.repository);
          if (latestResult.ok && latestResult.run.conclusion === "success") {
            prCiRunJobs[latestResult.run.id] = await api.runJobs(latestResult.run.id);
          }
        }
      }
    }

    const proof3 = verifyMergedPrCiCheck({
      ...input,
      commitPulls,
      prHeadCommit,
      prCompare,
      prCiRuns,
      prCiRunJobs,
    });
    if (proof3.ok) return acceptMergedPrCi(proof3.prNumber, proof3.runId, input.headTreeSha!);
    return { skipCheck: false, reason: `${proof1Reason}; ${proof2Reason}; ${proof3.reason}` };
  } catch (error) {
    return {
      skipCheck: false,
      reason: `${proof1Reason}; ${proof2Reason}; GitHub API error checking merged PR ${CI_WORKFLOW}: ${errorMessage(error)}`,
    };
  }
};
