// Fail-closed deploy-prod.yml fast-path check-skip boundary (ADR-0037 #389).
import { describe, expect, it } from "vitest";

import {
  CI_WORKFLOW,
  CLI_BUMP_WORKFLOW,
  DEPLOY_PROD_WORKFLOW,
  GITHUB_API_MAX_PER_PAGE,
  T3_BUMP_WORKFLOW,
  decideDeployFastPath,
  resolveDeployFastPath,
  type CommitCompareSummary,
  type DeployFastPathApi,
  type GitCommitSummary,
  type PullRequestSummary,
  type WorkflowRunSummary,
} from "../scripts/lib/deployFastPath.ts";
import { PROVEN_CONTEXT, type ProofStatus } from "../src/updates/pins.ts";

const REPO = "owner/repo";
const SHA = "a".repeat(40);
const PARENT_SHA = "b".repeat(40);
const PR_HEAD_SHA = "c".repeat(40);
const TREE_SHA = "d".repeat(40);
const OTHER_TREE_SHA = "e".repeat(40);
const PR_HEAD_REF = "feature";
const RUN_ID = 123456789;
const CI_RUN_ID = 456789123;
const PR_NUMBER = 42;

const BASE_PACKAGE_JSON = JSON.stringify({
  name: "t3flare",
  packageManager: "pnpm@10.0.0",
  engines: { node: "22.0.0" },
  scripts: { check: "node scripts/check.ts" },
});
const BUMPED_PACKAGE_JSON = JSON.stringify({
  name: "t3flare",
  packageManager: "pnpm@10.1.0",
  engines: { node: "22.1.0" },
  scripts: { check: "node scripts/check.ts" },
});
const TAMPERED_PACKAGE_JSON = JSON.stringify({
  name: "t3flare",
  packageManager: "pnpm@10.0.0",
  engines: { node: "22.0.0" },
  scripts: { check: "true" },
});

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
  run_number: 10,
  created_at: "2026-12-24T12:00:00Z",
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
  base: { ref: "main", sha: PARENT_SHA, repo: { full_name: REPO } },
  head: { ref: PR_HEAD_REF, sha: PR_HEAD_SHA, repo: { full_name: REPO } },
  ...patch,
});

const gitCommit = (patch: Partial<GitCommitSummary> = {}): GitCommitSummary => ({
  sha: PR_HEAD_SHA,
  tree: { sha: TREE_SHA },
  ...patch,
});

const commitCompare = (patch: Partial<CommitCompareSummary> = {}): CommitCompareSummary => ({
  status: "ahead",
  behind_by: 0,
  ...patch,
});

const ciRun = (patch: Partial<WorkflowRunSummary> = {}): WorkflowRunSummary =>
  workflowRun({
    id: CI_RUN_ID,
    run_number: 20,
    created_at: "2026-12-24T11:55:00Z",
    path: CI_WORKFLOW,
    head_sha: PR_HEAD_SHA,
    head_branch: PR_HEAD_REF,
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
  compareCommits: async () => commitCompare(),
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

  it("refuses bump stage, non-main refs, non-tip commits, unproven commits, and spoofed proofs", () => {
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
    // Commit with no t3flare/proven, no prior passing deploy-prod.yml, and no Proof 3 evidence.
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

    const proof3Context = {
      stage: "prod",
      ref: "refs/heads/main",
      sha: SHA,
      headIsMainTip: true,
      repository: REPO,
      headTreeSha: TREE_SHA,
      headParentSha: PARENT_SHA,
      headHasSecondParent: false,
      changedFiles: ["apps/environment/src/index.ts"],
    };

    const apiError = await resolveDeployFastPath(
      proof3Context,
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

    // Errors in later Proof 3 API steps (`gitCommit`, `compareCommits`, `ciRuns`, `runJobs`) each fail closed.
    for (const [label, patch] of [
      [
        "gitCommit",
        {
          commitPulls: async () => [mergedPr()],
          gitCommit: async () => {
            throw new Error("gitCommit 503");
          },
        },
      ],
      [
        "compareCommits",
        {
          commitPulls: async () => [mergedPr()],
          gitCommit: async () => gitCommit(),
          compareCommits: async () => {
            throw new Error("compare 503");
          },
        },
      ],
      [
        "ciRuns",
        {
          commitPulls: async () => [mergedPr()],
          gitCommit: async () => gitCommit(),
          compareCommits: async () => commitCompare(),
          ciRuns: async () => {
            throw new Error("ciRuns 503");
          },
        },
      ],
      [
        "runJobs",
        {
          commitPulls: async () => [mergedPr()],
          gitCommit: async () => gitCommit(),
          compareCommits: async () => commitCompare(),
          ciRuns: async () => [ciRun()],
          runJobs: async () => {
            throw new Error("runJobs 503");
          },
        },
      ],
    ] as const) {
      const result = await resolveDeployFastPath(proof3Context, makeApi(patch));
      expect(result.skipCheck, `expected ${label} API error to fail closed`).toBe(false);
      expect(result.reason).toMatch(/503/);
    }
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

  it("Proof 3: skips check for an up-to-date same-repo merged PR (including a t3 bump moving only packageManager/engines.node)", () => {
    const decision = decideDeployFastPath({
      stage: "prod",
      ref: "refs/heads/main",
      sha: SHA,
      headIsMainTip: true,
      repository: REPO,
      headTreeSha: TREE_SHA,
      headParentSha: PARENT_SHA,
      headHasSecondParent: false,
      changedFiles: ["t3code", "package.json", "pnpm-lock.yaml"],
      basePackageJson: BASE_PACKAGE_JSON,
      headPackageJson: BUMPED_PACKAGE_JSON,
      statuses: [],
      deployProdRuns: [],
      commitPulls: [mergedPr()],
      prHeadCommit: gitCommit(),
      prCompare: commitCompare(),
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

  it("Proof 3: refuses check-definition & root package.json tampering, multi-parent/base mismatch, ancestry drift, ambiguous PRs, stale runs, and forks", () => {
    const validProof3 = {
      stage: "prod",
      ref: "refs/heads/main",
      sha: SHA,
      headIsMainTip: true,
      repository: REPO,
      headTreeSha: TREE_SHA,
      headParentSha: PARENT_SHA,
      headHasSecondParent: false,
      changedFiles: ["apps/environment/src/worker.ts"],
      statuses: [],
      deployProdRuns: [],
      commitPulls: [mergedPr()],
      prHeadCommit: gitCommit(),
      prCompare: commitCompare(),
      prCiRuns: [ciRun()],
      prCiRunJobs: { [CI_RUN_ID]: [{ name: "check", status: "completed", conclusion: "success" }] },
    };

    // Tree SHA mismatch and missing/mismatched commit object SHA fail closed.
    expect(
      decideDeployFastPath({ ...validProof3, prHeadCommit: gitCommit({ tree: { sha: OTHER_TREE_SHA } }) }).skipCheck,
    ).toBe(false);
    expect(decideDeployFastPath({ ...validProof3, prHeadCommit: gitCommit({ sha: undefined }) }).skipCheck).toBe(false);

    // Missing local git context, multi-parent merge commit, or pr.base.sha !== HEAD^1 fail closed.
    expect(decideDeployFastPath({ ...validProof3, headTreeSha: undefined }).skipCheck).toBe(false);
    expect(decideDeployFastPath({ ...validProof3, changedFiles: undefined }).skipCheck).toBe(false);
    expect(decideDeployFastPath({ ...validProof3, headHasSecondParent: true }).skipCheck).toBe(false);
    expect(
      decideDeployFastPath({
        ...validProof3,
        commitPulls: [mergedPr({ base: { ref: "main", sha: "9".repeat(40), repo: { full_name: REPO } } })],
      }).skipCheck,
    ).toBe(false);

    // Exact check-definition path, prefix path, and root package.json scripts tampering all fail closed.
    expect(
      decideDeployFastPath({
        ...validProof3,
        changedFiles: ["apps/environment/src/worker.ts", ".github/workflows/ci.yml"],
      }).skipCheck,
    ).toBe(false);
    expect(
      decideDeployFastPath({
        ...validProof3,
        changedFiles: ["apps/environment/src/worker.ts", ".github/actions/setup/action.yml"],
      }).skipCheck,
    ).toBe(false);
    expect(
      decideDeployFastPath({
        ...validProof3,
        changedFiles: ["package.json"],
        basePackageJson: BASE_PACKAGE_JSON,
        headPackageJson: TAMPERED_PACKAGE_JSON,
      }).skipCheck,
    ).toBe(false);
    expect(decideDeployFastPath({ ...validProof3, changedFiles: ["package.json"] }).skipCheck).toBe(false);

    // Non-ancestor / behind base (`behind_by > 0` or `diverged`) fails closed.
    expect(
      decideDeployFastPath({ ...validProof3, prCompare: commitCompare({ status: "diverged", behind_by: 1 }) })
        .skipCheck,
    ).toBe(false);

    // Ambiguous PRs sharing merge_commit_sha (even fork + same-repo) and pagination saturation fail closed.
    expect(
      decideDeployFastPath({
        ...validProof3,
        commitPulls: [
          mergedPr({ number: 42 }),
          mergedPr({ number: 43, head: { ref: "fork-branch", sha: PR_HEAD_SHA, repo: { full_name: "fork/repo" } } }),
        ],
      }).skipCheck,
    ).toBe(false);
    expect(
      decideDeployFastPath({
        ...validProof3,
        commitPulls: Array.from({ length: GITHUB_API_MAX_PER_PAGE }, (_, index) =>
          mergedPr({ number: index + 1, merge_commit_sha: index === 0 ? SHA : "f".repeat(40) }),
        ),
      }).skipCheck,
    ).toBe(false);

    // Stale passing run behind a newer failing completed ci.yml run, wrong head_branch, or missing/failed check job fail closed.
    expect(
      decideDeployFastPath({
        ...validProof3,
        prCiRuns: [
          ciRun({ id: CI_RUN_ID, run_number: 20, conclusion: "success" }),
          ciRun({ id: CI_RUN_ID + 1, run_number: 21, conclusion: "failure" }),
        ],
      }).skipCheck,
    ).toBe(false);
    expect(decideDeployFastPath({ ...validProof3, prCiRuns: [ciRun({ head_branch: "other-branch" })] }).skipCheck).toBe(
      false,
    );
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

    // Fork PRs, deleted forks, wrong base branch, and cross-repo / push ci.yml runs fail closed.
    expect(
      decideDeployFastPath({
        ...validProof3,
        commitPulls: [
          mergedPr({ head: { ref: PR_HEAD_REF, sha: PR_HEAD_SHA, repo: { full_name: "fork-owner/repo" } } }),
        ],
      }).skipCheck,
    ).toBe(false);
    expect(
      decideDeployFastPath({
        ...validProof3,
        commitPulls: [mergedPr({ head: { ref: PR_HEAD_REF, sha: PR_HEAD_SHA, repo: null } })],
      }).skipCheck,
    ).toBe(false);
    expect(
      decideDeployFastPath({
        ...validProof3,
        commitPulls: [mergedPr({ base: { ref: "release", sha: PARENT_SHA, repo: { full_name: REPO } } })],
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

  it("Proof 3: falls through on Proof 1/2 404s, and short-circuits API calls on check-definition changes and tree mismatch", async () => {
    const context = {
      stage: "prod",
      ref: "refs/heads/main",
      sha: SHA,
      headIsMainTip: true,
      repository: REPO,
      headTreeSha: TREE_SHA,
      headParentSha: PARENT_SHA,
      headHasSecondParent: false,
      changedFiles: ["apps/environment/src/worker.ts"],
    };

    const fellThrough = await resolveDeployFastPath(
      context,
      makeApi({
        statuses: async () => {
          throw new Error("GitHub answered GET /statuses with 404");
        },
        deployProdRuns: async () => {
          throw new Error("GitHub answered GET /actions/workflows/deploy-prod.yml/runs with 404");
        },
        commitPulls: async () => [mergedPr()],
        gitCommit: async () => gitCommit(),
        compareCommits: async () => commitCompare(),
        ciRuns: async () => [ciRun()],
        runJobs: async () => [{ name: "check", status: "completed", conclusion: "success" }],
      }),
    );
    expect(fellThrough.skipCheck).toBe(true);
    expect(fellThrough.proof).toBe("merged-pr-ci");

    let pullsCalled = false;
    const checkDefChanged = await resolveDeployFastPath(
      { ...context, changedFiles: [".github/workflows/ci.yml"] },
      makeApi({
        commitPulls: async () => {
          pullsCalled = true;
          return [mergedPr()];
        },
      }),
    );
    expect(checkDefChanged.skipCheck).toBe(false);
    expect(pullsCalled).toBe(false);

    let compareOrCiCalled = false;
    const treeMismatch = await resolveDeployFastPath(
      context,
      makeApi({
        commitPulls: async () => [mergedPr()],
        gitCommit: async () => gitCommit({ tree: { sha: OTHER_TREE_SHA } }),
        compareCommits: async () => {
          compareOrCiCalled = true;
          return commitCompare();
        },
        ciRuns: async () => {
          compareOrCiCalled = true;
          return [ciRun()];
        },
      }),
    );
    expect(treeMismatch.skipCheck).toBe(false);
    expect(compareOrCiCalled).toBe(false);
  });
});
