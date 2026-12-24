// @effect-diagnostics nodeBuiltinImport:off globalFetch:off
// Git and GitHub reads and writes for the trusted update jobs (ADR-0037): `scripts/updates-ci.ts` and
// `scripts/land-check.ts`.
// Plain Node: no dependency.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  COMMIT,
  type Gate,
  PROVEN_CONTEXT,
  type ProofStatus,
  proofRunRefusal,
  provenDescription,
  provenStatus,
  T3_TAG,
} from "../../apps/environment/src/updates/pins.ts";
import {
  type CommitCompareSummary,
  GITHUB_API_MAX_PER_PAGE,
  type GitCommitSummary,
  type PullRequestSummary,
  type WorkflowJobSummary,
  type WorkflowRunSummary,
} from "../../apps/environment/scripts/lib/deployFastPath.ts";

/** `--name value` from `args` (every update script's one parser). */
export const optionOf =
  (args: ReadonlyArray<string>) =>
  (name: string): string | undefined =>
    args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : undefined;

/** This run's page. */
export const thisRunUrl = (): string =>
  `${process.env.GITHUB_SERVER_URL ?? "https://github.com"}/${process.env.GITHUB_REPOSITORY ?? ""}/actions/runs/${process.env.GITHUB_RUN_ID ?? ""}`;

export const git = (args: ReadonlyArray<string>, cwd?: string) => {
  const result = spawnSync("git", args, {
    ...(cwd === undefined ? {} : { cwd }),
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  return {
    ok: result.status === 0,
    out: (result.stdout ?? "").trim(),
    err: (result.stderr ?? "").trim(),
    raw: result.stdout ?? "",
  };
};

/** `git ls-remote` lines as `[sha, ref]`. */
const lsRemote = (args: ReadonlyArray<string>): Array<[string, string]> =>
  git(["ls-remote", ...args])
    .out.split("\n")
    .filter((line) => line !== "")
    .map((line) => line.split("\t") as [string, string]);

/** Every t3 release tag on `url` (either t3 track) with its commit, peeled when annotated. */
export const t3TagsOf = (url: string): Map<string, string> => {
  const tags = new Map<string, string>();
  for (const [sha, ref] of lsRemote(["--tags", url, "v*"])) {
    const match = /^refs\/tags\/(.+?)(\^\{\})?$/.exec(ref);
    if (match === null || !T3_TAG.test(match[1]!) || !COMMIT.test(sha)) continue;
    if (match[2] !== undefined || !tags.has(match[1]!)) tags.set(match[1]!, sha);
  }
  return tags;
};

/** The commit `tag` names on `url`, peeled when annotated. */
export const tagCommitOf = (url: string, tag: string): string | undefined => {
  const lines = lsRemote([url, `refs/tags/${tag}`, `refs/tags/${tag}^{}`]);
  return (lines.find(([, name]) => name.endsWith("^{}")) ?? lines[0])?.[0];
};

/** The tip of `branch` on origin, if it exists. */
export const branchTipOf = (branch: string): string | undefined =>
  lsRemote(["--heads", "origin", `refs/heads/${branch}`])[0]?.[0];

/** The `bump/*` branches on origin. */
export const bumpBranches = (): ReadonlyArray<string> =>
  lsRemote(["--heads", "origin", "refs/heads/bump/*"]).map(([, ref]) => ref.replace(/^refs\/heads\//, ""));

/** A request to this repository's GitHub API (`pathname` under `/repos/<repo>`, or a whole `https://api.github.com` URL). */
const apiResponse = async (method: string, pathname: string, body?: unknown): Promise<Response> => {
  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  const repository = process.env.GITHUB_REPOSITORY;
  if (!token || !repository) throw new Error("GITHUB_TOKEN and GITHUB_REPOSITORY are required");
  const url = pathname.startsWith("https://api.github.com/")
    ? pathname
    : `https://api.github.com/repos/${repository}${pathname}`;
  // fetch drops the authorization header when a redirect leaves the host (an artifact's download goes to blob storage).
  const response = await fetch(url, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "t3flare-ci",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok)
    throw new Error(
      `GitHub answered ${method} ${pathname} with ${response.status}: ${(await response.text()).slice(0, 300)}`,
    );
  return response;
};

const api = async (method: string, pathname: string, body?: unknown): Promise<unknown> =>
  (await apiResponse(method, pathname, body)).json();

/**
 * The gate `sha` is proven through (review A1, B1): its newest `t3flare/proven` status, set by GitHub Actions, naming a
 * run of one of this repository's proving workflows on `main` (`proofRunRefusal`). Undefined with the reason otherwise.
 */
export const provenGateOf = async (
  sha: string,
): Promise<{ readonly gate: Gate } | { readonly gate: undefined; readonly reason: string }> => {
  const status = provenStatus(
    (await api("GET", `/commits/${sha}/statuses?per_page=100`)) as Parameters<typeof provenStatus>[0],
  );
  if (status === undefined)
    return { gate: undefined, reason: `${sha} has no t3flare/proven status set by GitHub Actions` };
  const repository = process.env.GITHUB_REPOSITORY ?? "";
  if (status.repository !== repository)
    return { gate: undefined, reason: `its proof names a run of ${status.repository}` };
  const refusal = proofRunRefusal(
    (await api("GET", `/actions/runs/${status.runId}`)) as Parameters<typeof proofRunRefusal>[0],
    repository,
  );
  return refusal === undefined
    ? { gate: status.gate }
    : { gate: undefined, reason: `its proof does not count: ${refusal}` };
};

/**
 * The reports of the newest `"t3 bump"` workflow_dispatch jobs on main (excluding `"Update <id>"` runs), newest first,
 * at most `count` (a plan that skipped ran no bump job and is passed over; a run whose report cannot be read counts as
 * undefined). Untrusted input: `bumpAttemptOf` reads it. The artifact is unpacked with the runner's `unzip`, one named
 * file to stdout.
 */
export const recentBumpReports = async (count: number): Promise<Array<string | undefined>> => {
  const allRuns =
    (
      (await api(
        "GET",
        "/actions/workflows/bump.yml/runs?event=workflow_dispatch&branch=main&status=completed&per_page=100",
      )) as {
        workflow_runs?: Array<{ id: number; display_title?: string }>;
      }
    ).workflow_runs ?? [];
  const runs = allRuns.filter((run) => run.display_title === "t3 bump");
  const reports: Array<string | undefined> = [];
  for (const run of runs) {
    if (reports.length >= count) break;
    const artifacts =
      (
        (await api("GET", `/actions/runs/${run.id}/artifacts?name=bump`)) as {
          artifacts?: Array<{ archive_download_url: string; expired: boolean }>;
        }
      ).artifacts ?? [];
    const artifact = artifacts.find((a) => !a.expired);
    if (artifact === undefined) continue;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bump-artifact-"));
    try {
      const zip = path.join(dir, "bump.zip");
      fs.writeFileSync(zip, Buffer.from(await (await apiResponse("GET", artifact.archive_download_url)).arrayBuffer()));
      const unzipped = spawnSync("unzip", ["-p", zip, "bump-report.json"], {
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
      });
      reports.push(unzipped.status === 0 ? unzipped.stdout : undefined);
    } catch {
      reports.push(undefined);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  return reports;
};

/** Commit statuses for `sha`, newest first (read-only). */
export const commitStatusesOf = async (sha: string): Promise<ReadonlyArray<ProofStatus>> =>
  (await api("GET", `/commits/${sha}/statuses?per_page=${GITHUB_API_MAX_PER_PAGE}`)) as ReadonlyArray<ProofStatus>;

/** Metadata for a single GitHub Actions workflow run (read-only). */
export const workflowRunOf = async (runId: number): Promise<WorkflowRunSummary> =>
  (await api("GET", `/actions/runs/${runId}`)) as WorkflowRunSummary;

/** Jobs belonging to a GitHub Actions workflow run (read-only). */
export const workflowRunJobsOf = async (runId: number): Promise<ReadonlyArray<WorkflowJobSummary>> =>
  (
    (await api("GET", `/actions/runs/${runId}/jobs?per_page=${GITHUB_API_MAX_PER_PAGE}`)) as {
      jobs?: Array<WorkflowJobSummary>;
    }
  ).jobs ?? [];

/** Completed runs of `deploy-prod.yml` on `main` for `sha` (read-only). */
export const deployProdRunsOf = async (sha: string): Promise<ReadonlyArray<WorkflowRunSummary>> =>
  (
    (await api(
      "GET",
      `/actions/workflows/deploy-prod.yml/runs?head_sha=${sha}&branch=main&status=completed&per_page=${GITHUB_API_MAX_PER_PAGE}`,
    )) as { workflow_runs?: Array<WorkflowRunSummary> }
  ).workflow_runs ?? [];

/** Pull requests associated with commit `sha` (read-only). */
export const commitPullsOf = async (sha: string): Promise<ReadonlyArray<PullRequestSummary>> => {
  if (!COMMIT.test(sha)) throw new Error(`not a commit: ${sha}`);
  return (await api(
    "GET",
    `/commits/${sha}/pulls?per_page=${GITHUB_API_MAX_PER_PAGE}`,
  )) as ReadonlyArray<PullRequestSummary>;
};

/** Git commit object for `sha`, including its cryptographic `tree.sha` (read-only). */
export const gitCommitOf = async (sha: string): Promise<GitCommitSummary> => {
  if (!COMMIT.test(sha)) throw new Error(`not a commit: ${sha}`);
  return (await api("GET", `/git/commits/${sha}`)) as GitCommitSummary;
};

/** Compares `baseSha...headSha` (read-only). */
export const compareCommitsOf = async (baseSha: string, headSha: string): Promise<CommitCompareSummary> => {
  if (!COMMIT.test(baseSha)) throw new Error(`not a commit: ${baseSha}`);
  if (!COMMIT.test(headSha)) throw new Error(`not a commit: ${headSha}`);
  return (await api("GET", `/compare/${baseSha}...${headSha}`)) as CommitCompareSummary;
};

/** Completed `pull_request` runs of `ci.yml` for `headSha` (read-only). */
export const ciRunsOf = async (headSha: string): Promise<ReadonlyArray<WorkflowRunSummary>> => {
  if (!COMMIT.test(headSha)) throw new Error(`not a commit: ${headSha}`);
  return (
    (
      (await api(
        "GET",
        `/actions/workflows/ci.yml/runs?head_sha=${headSha}&event=pull_request&status=completed&per_page=${GITHUB_API_MAX_PER_PAGE}`,
      )) as { workflow_runs?: Array<WorkflowRunSummary> }
    ).workflow_runs ?? []
  );
};

/** Records that `sha` passed `gate` (the trusted publish job only). */
export const setProven = async (sha: string, gate: Gate): Promise<void> => {
  if (!COMMIT.test(sha)) throw new Error(`not a commit: ${sha}`);
  await api("POST", `/statuses/${sha}`, {
    state: "success",
    context: PROVEN_CONTEXT,
    description: provenDescription(gate),
    target_url: thisRunUrl(),
  });
};
