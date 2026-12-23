// @effect-diagnostics nodeBuiltinImport:off
// Git process-router security & real-git wire compatibility: path/env isolation, C-quoted/octal alternates list
// verified against real git, worktree destination path-escape refusal, and real-git porcelain round-trip.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { env as processEnv } from "node:process";
import { describe, expect, it } from "vitest";

import {
  alternatesInto,
  GIT_START_CONTAINER_ENV,
  gitEnvOf,
  intoWorkspace,
  parseWorktreeList,
  WORKTREE_CARRY_BRANCHES_ENV,
  WORKTREE_EXTRA_REFS_ENV,
  WORKTREE_PURGE_ON_REMOVE_ENV,
  worktreeCarryBranchesOf,
  worktreeDestinationOf,
  worktreeExtraRefsOf,
  worktreeListPorcelain,
  worktreePurgeOnRemoveOf,
} from "../src/agents/gitRoutes.ts";

describe("gitRoutes path/env isolation & worktree escape refusal", () => {
  it("translates only same-Workspace paths and filters out Environment env vars", () => {
    expect(intoWorkspace("a", "/w/a/src/x.ts")).toBe("/workspace/repo/src/x.ts");
    expect(intoWorkspace("a", "/w/b/x")).toBe("/w/b/x");
    expect(
      gitEnvOf("a", {
        HOME: "/t3/home",
        PATH: "/bin",
        GIT_OPTIONAL_LOCKS: "0",
        GIT_DIR: "/w/a/.git",
        GIT_TRACE2_EVENT: "/tmp/x",
        [GIT_START_CONTAINER_ENV]: "1",
        [WORKTREE_EXTRA_REFS_ENV]: '["refs/t3code/handoff/h1/snapshot"]',
        [WORKTREE_CARRY_BRANCHES_ENV]: '[{"branch":"t3code/moved/a","commit":"' + "a".repeat(40) + '"}]',
        [WORKTREE_PURGE_ON_REMOVE_ENV]: "1",
      }),
    ).toEqual({ GIT_OPTIONAL_LOCKS: "0", GIT_DIR: "/workspace/repo/.git" });

    // Router env validators reject shell metacharacters, traversal, and non-commit hashes.
    expect(
      worktreeExtraRefsOf({
        [WORKTREE_EXTRA_REFS_ENV]: JSON.stringify([
          "refs/t3code/handoff/h1/snapshot",
          "refs/heads/$(evil)",
          "refs/heads/a..b",
          "not-a-ref",
        ]),
      }),
    ).toEqual(["refs/t3code/handoff/h1/snapshot"]);
    const validSha = "a".repeat(40);
    expect(
      worktreeCarryBranchesOf({
        [WORKTREE_CARRY_BRANCHES_ENV]: JSON.stringify([
          { branch: "t3code/moved/1-sub", commit: validSha },
          { branch: "$(evil)", commit: validSha },
          { branch: "t3code/moved/bad", commit: "not-a-sha" },
        ]),
      }),
    ).toEqual([{ branch: "t3code/moved/1-sub", commit: validSha }]);
    expect(worktreePurgeOnRemoveOf({ [WORKTREE_PURGE_ON_REMOVE_ENV]: "1" })).toBe(true);
    expect(worktreePurgeOnRemoveOf({})).toBe(false);
  });

  it("refuses worktree destinations outside /w/.wt/<project> or nested inside worktrees", () => {
    expect(worktreeDestinationOf("/w/fixture", "/w/.wt/fixture/feat-0123")).toEqual({ id: ".wt/fixture/feat-0123" });
    expect(worktreeDestinationOf("/w/mono/packages/app", "/w/.wt/app/feat-0123")).toEqual({ id: ".wt/app/feat-0123" });
    for (const destination of [
      "/home/me/worktrees/fixture/x",
      "/w/.wt/other/x",
      "/w/.wt/fixture/x/nested",
      "/w/fixture-2",
    ]) {
      expect(worktreeDestinationOf("/w/fixture", destination), destination).toHaveProperty("refused");
    }
    expect(worktreeDestinationOf("/w/.wt/fixture/a", "/w/.wt/fixture/b")).toHaveProperty("refused");
  });
});

describe("gitRoutes real-git wire compatibility", () => {
  const nothingOnT3Side = () => false;

  it('translates C-quoted/octal alternates, drops t3-side entries, and works with real git on paths with `:` and `"`', () => {
    expect(alternatesInto("a", String.raw`"/w/a/.git/objects":"/srv/we:ird \"q\" b\\s"`, nothingOnT3Side).value).toBe(
      String.raw`"/workspace/repo/.git/objects":"/srv/we:ird \"q\" b\\s"`,
    );
    expect(alternatesInto("a", String.raw`"/srv/caf\303\251"`, nothingOnT3Side).value).toBe('"/srv/café"');
    expect(alternatesInto("a", '"/w/b/.git/objects"', nothingOnT3Side).value).toBe('"/w/b/.git/objects"');
    expect(
      alternatesInto("a", '"/w/a/.git/objects":"/tmp/t3code-x/objects"', (e) => e.startsWith("/tmp/t3code-")),
    ).toEqual({ value: '"/workspace/repo/.git/objects"', dropped: ["/tmp/t3code-x/objects"] });

    const root = fs.mkdtempSync(path.join(os.tmpdir(), "t3flare-alt-"));
    const repo = path.join(root, 'we:ird "repo"');
    fs.mkdirSync(repo);
    const git = (args: ReadonlyArray<string>, env: Record<string, string> = {}) =>
      spawnSync("git", args, {
        cwd: repo,
        encoding: "utf8",
        env: { ...processEnv, GIT_CONFIG_NOSYSTEM: "1", HOME: root, ...env },
      });
    try {
      git(["init", "-q"]);
      fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
      git(["add", "a.txt"]);
      git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "a"]);
      const head = git(["rev-parse", "HEAD"]).stdout.trim();
      const draft = path.join(root, "draft-objects");
      fs.mkdirSync(draft);
      const t3Value = `"${path.join(repo, ".git/objects").replace(/[\\"]/g, "\\$&")}"`;
      const { value } = alternatesInto("a", t3Value, nothingOnT3Side);
      const draftEnv = { GIT_OBJECT_DIRECTORY: draft, GIT_ALTERNATE_OBJECT_DIRECTORIES: value! };
      expect(git(["cat-file", "-t", head], draftEnv)).toMatchObject({ status: 0, stdout: "commit\n" });
      fs.writeFileSync(path.join(repo, "b.txt"), "b\n");
      const blob = git(["hash-object", "-w", "b.txt"], draftEnv).stdout.trim();
      expect(fs.existsSync(path.join(draft, blob.slice(0, 2), blob.slice(2)))).toBe(true);
      expect(git(["cat-file", "-e", blob]).status).not.toBe(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("emulates `git worktree list --porcelain` byte-identically to real git with and without -z", () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "t3flare-wt-")));
    const git = (cwd: string, ...args: Array<string>) => {
      const result = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
        cwd,
        encoding: "utf8",
      });
      if (result.status !== 0) throw new Error(result.stderr);
      return result.stdout;
    };
    try {
      const repo = path.join(dir, "repo");
      fs.mkdirSync(repo);
      git(repo, "init", "-q", "-b", "main");
      fs.writeFileSync(path.join(repo, "a"), "a");
      git(repo, "add", "a");
      git(repo, "commit", "-qm", "a");
      git(repo, "worktree", "add", "-q", "-b", "feature", path.join(dir, "wt"));
      git(repo, "worktree", "add", "-q", "--detach", path.join(dir, "detached"));
      const head = git(repo, "rev-parse", "HEAD").trim();
      const entries = [
        { path: repo, head, branch: "refs/heads/main" },
        { path: path.join(dir, "detached"), head, branch: null },
        { path: path.join(dir, "wt"), head, branch: "refs/heads/feature" },
      ];
      for (const z of [true, false]) {
        const real = git(repo, "worktree", "list", "--porcelain", ...(z ? ["-z"] : []));
        expect(worktreeListPorcelain(entries, z)).toBe(real);
        expect(parseWorktreeList(real, z)).toEqual(entries);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
