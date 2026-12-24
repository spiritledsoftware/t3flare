// Fail-closed eligibility check for skipping `pnpm run check` in `deploy-prod.yml` (ADR-0037 #389).
// Dependency-free: imported by both `scripts/updates-ci.ts` (plain Node) and Vitest tests.
import { COMMIT, type ProofStatus, provenStatus } from "../../src/updates/pins.ts";

export const T3_BUMP_WORKFLOW = ".github/workflows/bump.yml";
export const CLI_BUMP_WORKFLOW = ".github/workflows/cli-bump.yml";
export const DEPLOY_PROD_WORKFLOW = ".github/workflows/deploy-prod.yml";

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

export interface DeployFastPathContext {
  readonly stage: string;
  readonly ref: string | undefined;
  readonly sha: string;
  readonly headIsMainTip: boolean;
  readonly repository: string;
}

export interface DeployFastPathDecision {
  readonly skipCheck: boolean;
  readonly reason: string;
  readonly proof?: "t3-bump" | "prior-deploy-prod";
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
 *      (explicitly refusing `.github/workflows/cli-bump.yml`), or
 *   2. a prior completed, successful `.github/workflows/deploy-prod.yml` run on `main` for the exact same `HEAD`.
 */
export const decideDeployFastPath = (
  input: DeployFastPathContext & {
    readonly statuses: ReadonlyArray<ProofStatus>;
    readonly provenRun?: WorkflowRunSummary | undefined;
    readonly provenRunJobs?: ReadonlyArray<WorkflowJobSummary> | undefined;
    readonly deployProdRuns: ReadonlyArray<WorkflowRunSummary>;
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

  return { skipCheck: false, reason: `${proof1.reason}; ${proof2.reason}` };
};

export interface DeployFastPathApi {
  readonly statuses: (sha: string) => Promise<ReadonlyArray<ProofStatus>>;
  readonly run: (runId: number) => Promise<WorkflowRunSummary>;
  readonly runJobs: (runId: number) => Promise<ReadonlyArray<WorkflowJobSummary>>;
  readonly deployProdRuns: (sha: string) => Promise<ReadonlyArray<WorkflowRunSummary>>;
}

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Fetches proofs from GitHub Actions API and decides whether `deploy-prod.yml` may skip `pnpm run check`.
 * Short-circuits before any API call when preconditions fail; isolates Proof 1 lookup errors (such as a >90-day
 * expired `t3flare/proven` run returning 404) so Proof 2 still runs, and fails closed on any unrecovered API error.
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
    return { skipCheck: false, reason: `${proof1Reason}; ${proof2.reason}` };
  } catch (error) {
    return {
      skipCheck: false,
      reason: `${proof1Reason}; GitHub API error checking ${DEPLOY_PROD_WORKFLOW}: ${errorMessage(error)}`,
    };
  }
};
