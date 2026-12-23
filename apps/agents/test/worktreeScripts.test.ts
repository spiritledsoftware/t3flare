// Worktree provisioning and carry-home git scripts on real git repos: local-only bundle prerequisites, stale
// remote-tracking ref regression (review F7), and carry-home fast-forward/diverged/stash/checked-out safety (review F8).
// @effect-diagnostics nodeBuiltinImport:off
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  carryInScript,
  carryOutScript,
  parseBundleAnswer,
  parseCarryOut,
  parseTips,
  worktreeBundleScript,
  worktreeCloneScript,
  worktreeFinishScript,
} from "../src/workspace/worktreeScripts.ts";

let dir: string;
const env = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
  GIT_CONFIG_NOSYSTEM: "1",
};

const sh = (cwd: string, script: string) => {
  const result = spawnSync("bash", ["-c", script], { cwd, encoding: "utf8", env });
  return { code: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
};
const git = (cwd: string, args: string) => {
  const result = sh(cwd, `git ${args}`);
  if (result.code !== 0) throw new Error(`git ${args}: ${result.stderr}`);
  return result.stdout.trim();
};
const commit = (repo: string, file: string, text: string) => {
  fs.writeFileSync(path.join(repo, file), text);
  git(repo, `add ${file}`);
  git(repo, `commit -qm ${file}`);
  return git(repo, "rev-parse HEAD");
};

const provision = (project: string, url: string | null, ref: string) => {
  const worktree = path.join(dir, "worktree-repo");
  const cloned = sh(dir, worktreeCloneScript({ repo: worktree, url, helper: "", name: "t3flare", email: "t3flare@x" }));
  expect(cloned.code, cloned.stderr).toBe(0);
  const tips = parseTips(cloned.stdout);
  const bundlePath = path.join(dir, "project-tmp", "wt.bundle");
  const bundled = sh(project, worktreeBundleScript({ ref, tips, bundle: bundlePath }));
  expect(bundled.code, bundled.stderr).toBe(0);
  const answer = parseBundleAnswer(bundled.stdout);
  const seed = path.join(dir, "worktree-seed.bundle");
  if (answer.bundled) fs.copyFileSync(bundlePath, seed);
  const finished = sh(
    worktree,
    worktreeFinishScript({ bundle: answer.bundled ? seed : null, ref, commit: answer.commit!, config: answer.config }),
  );
  return { worktree, answer, finished };
};

const remoteAndProject = () => {
  const seed = path.join(dir, "seed");
  fs.mkdirSync(seed);
  git(seed, "init -q -b main");
  commit(seed, "a", "a");
  const remote = path.join(dir, "remote.git");
  git(dir, `clone -q --bare ${seed} ${remote}`);
  const project = path.join(dir, "project");
  git(dir, `clone -q ${remote} ${project}`);
  return { remote, project };
};

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "t3flare-wt-provision-")));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("worktree provisioning & carry-home scripts", { timeout: 30_000 }, () => {
  it("bundles only local-only commits missing from the clone and cleans up temporary refs", () => {
    const { remote, project } = remoteAndProject();
    git(project, "checkout -q -b local");
    commit(project, "b", "b");
    const head = commit(project, "c", "c");
    const { worktree, answer, finished } = provision(project, remote, "local");
    expect(answer.bundled).toBe(true);
    const header = fs.readFileSync(path.join(dir, "project-tmp", "wt.bundle"), "latin1").split("\n\n")[0]!;
    expect(header.split("\n").filter((line) => line.startsWith("-"))).toEqual([
      `-${git(project, "rev-parse origin/main")} a`,
    ]);
    expect(finished.code, finished.stderr).toBe(0);
    expect(git(worktree, "rev-parse HEAD")).toBe(head);
    expect(git(worktree, "for-each-ref refs/t3flare")).toBe("");
  });

  it("does not trust stale remote-tracking refs after remote history rewrite (review F7)", () => {
    const { remote, project } = remoteAndProject();
    git(project, "checkout -q -b local");
    const head = commit(project, "b", "b");
    const other = path.join(dir, "other");
    git(dir, `clone -q ${remote} ${other}`);
    git(other, "commit -q --amend -m rewritten");
    git(other, "push -q --force origin main");
    const { worktree, answer, finished } = provision(project, `file://${remote}`, "local");
    expect(answer.bundled).toBe(true);
    expect(finished.code, finished.stderr).toBe(0);
    expect(git(worktree, "rev-parse HEAD")).toBe(head);
  });

  it("carries work home safely: fast-forwards, creates new branches, sidelines diverged/stash/checked-out refs, and flags dirty state", () => {
    const { remote, project } = remoteAndProject();
    git(project, "branch --track feature origin/main");
    git(project, "branch other origin/main");
    git(project, "branch checked origin/main");
    const { worktree } = provision(project, remote, "feature");

    const feature = commit(worktree, "f", "f");
    git(worktree, "checkout -q -b only-here");
    const onlyHere = commit(worktree, "o", "o");
    git(worktree, "checkout -q -b other origin/main");
    const other = commit(worktree, "w", "w");
    git(worktree, "checkout -q -b checked origin/main");
    const checked = commit(worktree, "c", "c");
    git(project, "checkout -q other");
    commit(project, "p", "p");
    git(project, "checkout -q checked");
    fs.writeFileSync(path.join(worktree, "c"), "stashed");
    git(worktree, "stash -q");
    fs.writeFileSync(path.join(worktree, "untracked.txt"), "x");

    const tips = git(project, "for-each-ref --format='%(objectname)'").split("\n");
    const bundle = path.join(dir, "carry.bundle");
    const out = sh(worktree, carryOutScript({ projectTips: tips, bundle }));
    expect(out.code, out.stderr).toBe(0);
    const answer = parseCarryOut(out.stdout);
    expect(answer.dirty).toBe(true);
    const home = sh(project, carryInScript({ bundle, dir: "feat-0123", carried: answer.carried }));
    expect(home.code, home.stderr).toBe(0);
    expect(home.stdout.trim().split("\n").toSorted()).toEqual([
      "CREATED refs/heads/only-here",
      "FASTFORWARD refs/heads/feature",
      "KEPT refs/heads/checked refs/t3flare/worktrees/feat-0123/heads/checked",
      "KEPT refs/heads/other refs/t3flare/worktrees/feat-0123/heads/other",
      "KEPT refs/stash refs/t3flare/worktrees/feat-0123/stash",
    ]);
    expect(git(project, "rev-parse feature")).toBe(feature);
    expect(git(project, "rev-parse only-here")).toBe(onlyHere);
    expect(git(project, "rev-parse refs/t3flare/worktrees/feat-0123/heads/other")).toBe(other);
    expect(git(project, "rev-parse refs/t3flare/worktrees/feat-0123/heads/checked")).toBe(checked);
    expect(git(project, "rev-parse checked")).not.toBe(checked);
    expect(git(project, "for-each-ref refs/t3flare/carry")).toBe("");
  });

  it("bundles detached commit SHAs, extraRefs, and carryBranches without leaving temporary refs or checking out when noCheckout is set", () => {
    const { remote, project } = remoteAndProject();
    const unpushed = commit(project, "b", "b");
    const extra = commit(project, "snap", "snapshot");
    git(project, `update-ref refs/t3code/handoff/h1/snapshot ${extra}`);
    git(project, `reset --hard ${unpushed}`);
    git(project, "checkout -q -b t3code/moved/1-sub");
    const subCommit = commit(project, "sub", "subagent");
    git(project, `checkout -q main`);

    const worktree = path.join(dir, "worktree-detached");
    const cloned = sh(
      dir,
      worktreeCloneScript({ repo: worktree, url: remote, helper: "", name: "t3flare", email: "t3flare@x" }),
    );
    expect(cloned.code, cloned.stderr).toBe(0);
    const tips = parseTips(cloned.stdout);

    const bundlePath = path.join(dir, "project-tmp", "wt-detached.bundle");
    const bundled = sh(
      project,
      worktreeBundleScript({
        ref: unpushed,
        tips,
        bundle: bundlePath,
        extraRefs: ["refs/t3code/handoff/h1/snapshot", "refs/heads/t3code/moved/1-sub", "refs/heads/$(evil)"],
      }),
    );
    expect(bundled.code, bundled.stderr).toBe(0);
    const answer = parseBundleAnswer(bundled.stdout);
    expect(answer.commit).toBe(unpushed);
    expect(answer.bundled).toBe(true);
    expect(git(project, "for-each-ref refs/t3flare")).toBe("");

    const seed = path.join(dir, "worktree-detached-seed.bundle");
    fs.copyFileSync(bundlePath, seed);
    const finished = sh(
      worktree,
      worktreeFinishScript({
        bundle: seed,
        ref: unpushed,
        commit: answer.commit!,
        config: answer.config,
        detach: true,
        noCheckout: true,
        carryBranches: [
          { branch: "t3code/moved/1-sub", commit: subCommit },
          { branch: "$(evil)", commit: subCommit },
        ],
      }),
    );
    expect(finished.code, finished.stderr).toBe(0);
    expect(git(worktree, "rev-parse HEAD")).toBe(unpushed);
    expect(sh(worktree, "git symbolic-ref --quiet HEAD").code).not.toBe(0);
    expect(git(worktree, `cat-file -t ${extra}`)).toBe("commit");
    expect(git(worktree, "rev-parse refs/heads/t3code/moved/1-sub")).toBe(subCommit);
    expect(fs.existsSync(path.join(worktree, "a"))).toBe(false);
    expect(git(worktree, "for-each-ref refs/t3flare")).toBe("");
  });
});
