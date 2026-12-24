// Fail-closed deploy-prod.yml fast-path check-skip boundary (ADR-0037 #389).
import { describe, expect, it } from "vitest";

import {
  CI_WORKFLOW,
  CLI_BUMP_WORKFLOW,
  DEPLOY_PROD_WORKFLOW,
  T3_BUMP_WORKFLOW,
  decideDeployFastPath,
  resolveDeployFastPath,
  type DeployFastPathApi,
  type GitCommitSummary,
  type PullRequestSummary,
  type WorkflowRunSummary,
} from "../scripts/lib/deployFastPath.ts";
import { PROVEN_CONTEXT, type ProofStatus } from "../src/updates/pins.ts";

const REPO = "owner/repo";
const SHA = "a".repeat(40);
const PR_HEAD_SHA = "c".repeat(40);
const TREE_SHA = "d".repeat(40);
const OTHER_TREE_SHA = "e".repeat(40);
const RUN_ID = 123456789;
const CI_RUN_ID = 456789123;
const PR_NUMBER = 42;

const provenStatusFor = (patch: Partial<ProofStatus> = {}): ProofStatus => ({
  context: PROVEN_CONTEXT,
  state: "success",
  description: "gate=full",
  target_url: `https://github.com/${REPO}/actions/runs/${RUN_ID}`,
  creator: { login: "github-actions[bot]" },
  ...patch,
});

const workflowRun = (patch: Partial<WorkflowRunSummary> = {}): WorkflowRunSummary => ({
  id: RUN_ID,
  path: T3_BUMP_WORKFLOW,
  head_sha: SHA,
  head_branch: "main",
  event: "schedule",
  status: "completed",
  conclusion: "success",
  repository: { full_name: REPO },
  head_repository: { full_name: REPO },
  ...patch,
});

const mergedPr = (patch: Partial<PullRequestSummary> = {}): PullRequestSummary => ({
  number: PR_NUMBER,
  state: "closed",
  merged_at: "2026-12-24T12:00:00Z",
  merge_commit_sha: SHA,
  base: { ref: "main", repo: { full_name: REPO } },
  head: { sha: PR_HEAD_SHA, repo: { full_name: REPO } },
  ...patch,
});

const gitCommit = (patch: Partial<GitCommitSummary> = {}): GitCommitSummary => ({
  sha: PR_HEAD_SHA,
  tree: { sha: TREE_SHA },
  ...patch,
});

const ciRun = (patch: Partial<WorkflowRunSummary> = {}): WorkflowRunSummary =>
  workflowRun({
    id: CI_RUN_ID,
    path: CI_WORKFLOW,
    head_sha: PR_HEAD_SHA,
    head_branch: "feature",
    event: "pull_request",
    status: "completed",
    conclusion: "success",
    ...patch,
  });

const makeApi = (patch: Partial<DeployFastPathApi> = {}): DeployFastPathApi => ({
  statuses: async () => [],
  run: async () => workflowRun(),
  runJobs: async () => [],
  deployProdRuns: async () => [],
  commitPulls: async () => [],
  gitCommit: async () => gitCommit(),
  ciRuns: async () => [],
  ...patch,
});

describe("deploy-prod.yml fail-closed check-skip boundary (#389)", () => {
  it("skips check on prod/main when HEAD carries a verified t3flare/proven from completed bump.yml", () => {
    const decision = decideDeployFastPath({
      stage: "prod",
      ref: "refs/heads/main",
      sha: SHA,
      headIsMainTip: true,
      repository: REPO,
      statuses: [provenStatusFor({ description: "gate=full" })],
      provenRun: workflowRun({ path: T3_BUMP_WORKFLOW, event: "schedule" }),
      deployProdRuns: [],
    });
    expect(decision.skipCheck).toBe(true);
    expect(decision.proof).toBe("t3-bump");

    // In-app Update dispatch (`gate=update`, `workflow_dispatch`) while land.yml is watching deploy-prod.yml:
    // bump.yml is still in_progress, so both bump and publish jobs must be completed + success.
    const inProgressDecision = decideDeployFastPath({
      stage: "prod",
      ref: "refs/heads/main",
      sha: SHA,
      headIsMainTip: true,
      repository: REPO,
      statuses: [provenStatusFor({ description: "gate=update" })],
      provenRun: workflowRun({
        path: T3_BUMP_WORKFLOW,
        event: "workflow_dispatch",
        status: "in_progress",
        conclusion: null,
      }),
      provenRunJobs: [
        { name: "plan", status: "completed", conclusion: "success" },
        { name: "bump", status: "completed", conclusion: "success" },
        { name: "publish", status: "completed", conclusion: "success" },
        { name: "land / land", status: "in_progress", conclusion: null },
      ],
      deployProdRuns: [],
    });
    expect(inProgressDecision.skipCheck).toBe(true);
    expect(inProgressDecision.proof).toBe("t3-bump");

    // In-progress bump.yml without completed successful bump+publish jobs MUST fail closed.
    const incompleteInProgress = decideDeployFastPath({
      stage: "prod",
      ref: "refs/heads/main",
      sha: SHA,
      headIsMainTip: true,
      repository: REPO,
      statuses: [provenStatusFor({ description: "gate=update" })],
      provenRun: workflowRun({
        path: T3_BUMP_WORKFLOW,
        event: "workflow_dispatch",
        status: "in_progress",
        conclusion: null,
      }),
      provenRunJobs: [{ name: "bump", status: "in_progress", conclusion: null }],
      deployProdRuns: [],
    });
    expect(incompleteInProgress.skipCheck).toBe(false);
  });

  it("explicitly refuses cli-bump.yml t3flare/proven proofs (cli-bump skips full pnpm run check)", () => {
    const decision = decideDeployFastPath({
      stage: "prod",
      ref: "refs/heads/main",
      sha: SHA,
      headIsMainTip: true,
      repository: REPO,
      statuses: [provenStatusFor({ description: "gate=update" })],
      provenRun: workflowRun({
        path: CLI_BUMP_WORKFLOW,
        event: "workflow_dispatch",
        status: "completed",
        conclusion: "success",
      }),
      deployProdRuns: [],
    });
    expect(decision.skipCheck).toBe(false);
    expect(decision.reason).toMatch(/cli-bump\.yml/);
  });

  it("skips check when HEAD already has a completed, successful deploy-prod.yml run on main", () => {
    const decision = decideDeployFastPath({
      stage: "prod",
      ref: "refs/heads/main",
      sha: SHA,
      headIsMainTip: true,
      repository: REPO,
      statuses: [],
      deployProdRuns: [
        workflowRun({
          id: 987654,
          path: DEPLOY_PROD_WORKFLOW,
          event: "push",
          head_sha: SHA,
          head_branch: "main",
          status: "completed",
          conclusion: "success",
        }),
      ],
    });
    expect(decision.skipCheck).toBe(true);
    expect(decision.proof).toBe("prior-deploy-prod");

    // Different SHA, failed conclusion, non-main branch, or wrong repository MUST fail closed.
    const badRuns: ReadonlyArray<WorkflowRunSummary> = [
      workflowRun({ path: DEPLOY_PROD_WORKFLOW, head_sha: "b".repeat(40) }),
      workflowRun({ path: DEPLOY_PROD_WORKFLOW, conclusion: "failure" }),
      workflowRun({ path: DEPLOY_PROD_WORKFLOW, status: "in_progress", conclusion: null }),
      workflowRun({ path: DEPLOY_PROD_WORKFLOW, head_branch: "other" }),
      workflowRun({ path: DEPLOY_PROD_WORKFLOW, repository: { full_name: "attacker/repo" } }),
    ];
    expect(
      decideDeployFastPath({
        stage: "prod",
        ref: "refs/heads/main",
        sha: SHA,
        headIsMainTip: true,
        repository: REPO,
        statuses: [],
        deployProdRuns: badRuns,
      }).skipCheck,
    ).toBe(false);
  });

  it("refuses bump stage, non-main refs, non-tip commits, squash-merged PRs, and spoofed proofs", () => {
    const validInputs = {
      stage: "prod",
      ref: "refs/heads/main",
      sha: SHA,
      headIsMainTip: true,
      repository: REPO,
      statuses: [provenStatusFor()],
      provenRun: workflowRun(),
      deployProdRuns: [],
    };

    // Never skip on `bump` or any non-prod stage.
    expect(decideDeployFastPath({ ...validInputs, stage: "bump" }).skipCheck).toBe(false);
    // Never skip off refs/heads/main or when HEAD is not origin/main.
    expect(decideDeployFastPath({ ...validInputs, ref: "refs/heads/feature" }).skipCheck).toBe(false);
    expect(decideDeployFastPath({ ...validInputs, headIsMainTip: false }).skipCheck).toBe(false);
    // Squash-merged PR with neither t3flare/proven nor prior passing deploy-prod.yml.
    expect(
      decideDeployFastPath({ ...validInputs, statuses: [], provenRun: undefined, deployProdRuns: [] }).skipCheck,
    ).toBe(false);
    // Spoofed creator, failed bump.yml conclusion, or non-main bump.yml run.
    expect(
      decideDeployFastPath({ ...validInputs, statuses: [provenStatusFor({ creator: { login: "someone" } })] })
        .skipCheck,
    ).toBe(false);
    expect(decideDeployFastPath({ ...validInputs, provenRun: workflowRun({ conclusion: "failure" }) }).skipCheck).toBe(
      false,
    );
    expect(decideDeployFastPath({ ...validInputs, provenRun: workflowRun({ head_branch: "evil" }) }).skipCheck).toBe(
      false,
    );
    expect(decideDeployFastPath({ ...validInputs, provenRun: workflowRun({ event: "push" }) }).skipCheck).toBe(false);
  });

  it("fails closed on any GitHub API error and short-circuits API calls on non-prod stages", async () => {
    let called = false;
    const bumpStage = await resolveDeployFastPath(
      { stage: "bump", ref: "refs/heads/main", sha: SHA, headIsMainTip: true, repository: REPO },
      makeApi({
        statuses: async () => {
          called = true;
          return [];
        },
      }),
    );
    expect(bumpStage.skipCheck).toBe(false);
    expect(called).toBe(false);

    const apiError = await resolveDeployFastPath(
      {
        stage: "prod",
        ref: "refs/heads/main",
        sha: SHA,
        headIsMainTip: true,
        repository: REPO,
        headTreeSha: TREE_SHA,
        changedFiles: ["apps/environment/src/index.ts"],
      },
      makeApi({
        statuses: async () => {
          throw new Error("GitHub answered GET /statuses with 500");
        },
        commitPulls: async () => {
          throw new Error("GitHub answered GET /commits/pulls with 502");
        },
      }),
    );
    expect(apiError.skipCheck).toBe(false);
    expect(apiError.reason).toMatch(/500/);
    expect(apiError.reason).toMatch(/502/);
  });

  it("falls through to prior deploy-prod.yml when an expired t3flare/proven run returns 404, and skips runJobs for cli-bump.yml", async () => {
    const expiredProof1 = await resolveDeployFastPath(
      { stage: "prod", ref: "refs/heads/main", sha: SHA, headIsMainTip: true, repository: REPO },
      makeApi({
        statuses: async () => [provenStatusFor()],
        run: async () => {
          throw new Error("GitHub answered GET /actions/runs/123456789 with 404");
        },
        deployProdRuns: async () => [workflowRun({ id: 555, path: DEPLOY_PROD_WORKFLOW, event: "workflow_dispatch" })],
      }),
    );
    expect(expiredProof1.skipCheck).toBe(true);
    expect(expiredProof1.proof).toBe("prior-deploy-prod");

    let runJobsCalled = false;
    const cliBump = await resolveDeployFastPath(
      { stage: "prod", ref: "refs/heads/main", sha: SHA, headIsMainTip: true, repository: REPO },
      makeApi({
        statuses: async () => [provenStatusFor({ description: "gate=update" })],
        run: async () => workflowRun({ path: CLI_BUMP_WORKFLOW, status: "in_progress", conclusion: null }),
        runJobs: async () => {
          runJobsCalled = true;
          return [];
        },
      }),
    );
    expect(cliBump.skipCheck).toBe(false);
    expect(cliBump.reason).toMatch(/cli-bump\.yml/);
    expect(runJobsCalled).toBe(false);
  });

  it("Proof 3: skips check for an up-to-date same-repo merged PR whose exact git tree SHA passed ci.yml check", () => {
    const decision = decideDeployFastPath({
      stage: "prod",
      ref: "refs/heads/main",
      sha: SHA,
      headIsMainTip: true,
      repository: REPO,
      headTreeSha: TREE_SHA,
      changedFiles: ["t3code", "package.json", "pnpm-lock.yaml"],
      statuses: [],
      deployProdRuns: [],
      commitPulls: [mergedPr()],
      prHeadCommit: gitCommit(),
      prCiRuns: [ciRun()],
      prCiRunJobs: {
        [CI_RUN_ID]: [
          { name: "check", status: "completed", conclusion: "success" },
          { name: "secrets", status: "completed", conclusion: "success" },
        ],
      },
    });
    expect(decision.skipCheck).toBe(true);
    expect(decision.proof).toBe("merged-pr-ci");
  });

  it("Proof 3: refuses tree SHA mismatch, check-definition changes, missing/failed check job, and fork/cross-repo PRs", () => {
    const validProof3 = {
      stage: "prod",
      ref: "refs/heads/main",
      sha: SHA,
      headIsMainTip: true,
      repository: REPO,
      headTreeSha: TREE_SHA,
      changedFiles: ["apps/environment/src/worker.ts"],
      statuses: [],
      deployProdRuns: [],
      commitPulls: [mergedPr()],
      prHeadCommit: gitCommit(),
      prCiRuns: [ciRun()],
      prCiRunJobs: { [CI_RUN_ID]: [{ name: "check", status: "completed", conclusion: "success" }] },
    };

    // Intervening commit on main changed the tree SHA between PR head and merge.
    const treeMismatch = decideDeployFastPath({
      ...validProof3,
      prHeadCommit: gitCommit({ tree: { sha: OTHER_TREE_SHA } }),
    });
    expect(treeMismatch.skipCheck).toBe(false);
    expect(treeMismatch.reason).toMatch(/tree/);

    // Missing local git context fails closed.
    expect(decideDeployFastPath({ ...validProof3, headTreeSha: undefined }).skipCheck).toBe(false);
    expect(decideDeployFastPath({ ...validProof3, changedFiles: undefined }).skipCheck).toBe(false);

    // Any PR modifying CI or check-definition files MUST re-run pnpm run check on main.
    for (const checkDefPath of [
      ".github/workflows/ci.yml",
      ".github/actions/setup/action.yml",
      ".github/actions/checkout-t3code/action.yml",
      "scripts/check.ts",
      "vite.config.ts",
      "scripts/worktree-setup.ts",
      "scripts/workspace-guard.ts",
      "scripts/gen-workspace.ts",
      "scripts/verify-lock.ts",
    ]) {
      const refused = decideDeployFastPath({
        ...validProof3,
        changedFiles: ["apps/environment/src/worker.ts", checkDefPath],
      });
      expect(refused.skipCheck, `expected ${checkDefPath} to refuse Proof 3`).toBe(false);
    }

    // Missing or failed `check` job refuses Proof 3.
    expect(
      decideDeployFastPath({
        ...validProof3,
        prCiRunJobs: { [CI_RUN_ID]: [{ name: "secrets", status: "completed", conclusion: "success" }] },
      }).skipCheck,
    ).toBe(false);
    expect(
      decideDeployFastPath({
        ...validProof3,
        prCiRunJobs: { [CI_RUN_ID]: [{ name: "check", status: "completed", conclusion: "failure" }] },
      }).skipCheck,
    ).toBe(false);

    // Fork / cross-repo PRs, deleted forks, wrong base, and wrong ci.yml repo/event all fail closed.
    expect(
      decideDeployFastPath({
        ...validProof3,
        commitPulls: [mergedPr({ head: { sha: PR_HEAD_SHA, repo: { full_name: "fork-owner/repo" } } })],
      }).skipCheck,
    ).toBe(false);
    expect(
      decideDeployFastPath({
        ...validProof3,
        commitPulls: [mergedPr({ head: { sha: PR_HEAD_SHA, repo: null } })],
      }).skipCheck,
    ).toBe(false);
    expect(
      decideDeployFastPath({
        ...validProof3,
        commitPulls: [mergedPr({ base: { ref: "release", repo: { full_name: REPO } } })],
      }).skipCheck,
    ).toBe(false);
    expect(
      decideDeployFastPath({
        ...validProof3,
        prCiRuns: [ciRun({ head_repository: { full_name: "fork-owner/repo" } })],
      }).skipCheck,
    ).toBe(false);
    expect(decideDeployFastPath({ ...validProof3, prCiRuns: [ciRun({ event: "push" })] }).skipCheck).toBe(false);
  });

  it("Proof 3: falls through when Proofs 1 and 2 error (404), and skips Proof 3 API calls on check-definition changes", async () => {
    const fellThrough = await resolveDeployFastPath(
      {
        stage: "prod",
        ref: "refs/heads/main",
        sha: SHA,
        headIsMainTip: true,
        repository: REPO,
        headTreeSha: TREE_SHA,
        changedFiles: ["apps/environment/src/worker.ts"],
      },
      makeApi({
        statuses: async () => {
          throw new Error("GitHub answered GET /statuses with 404");
        },
        deployProdRuns: async () => {
          throw new Error("GitHub answered GET /actions/workflows/deploy-prod.yml/runs with 404");
        },
        commitPulls: async () => [mergedPr()],
        gitCommit: async () => gitCommit(),
        ciRuns: async () => [ciRun()],
        runJobs: async () => [{ name: "check", status: "completed", conclusion: "success" }],
      }),
    );
    expect(fellThrough.skipCheck).toBe(true);
    expect(fellThrough.proof).toBe("merged-pr-ci");

    let pullsCalled = false;
    const checkDefChanged = await resolveDeployFastPath(
      {
        stage: "prod",
        ref: "refs/heads/main",
        sha: SHA,
        headIsMainTip: true,
        repository: REPO,
        headTreeSha: TREE_SHA,
        changedFiles: [".github/workflows/ci.yml"],
      },
      makeApi({
        commitPulls: async () => {
          pullsCalled = true;
          return [mergedPr()];
        },
      }),
    );
    expect(checkDefChanged.skipCheck).toBe(false);
    expect(pullsCalled).toBe(false);
  });
});
