// @effect-diagnostics nodeBuiltinImport:off
// The worktree setup's repair (SPI-1335), on scratch repositories: `node --test`, so the root scripts need no test dependency.
import * as assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

import { configureAdrMergeDriver } from "./adrMergeDriver.ts";
import { gitfileTarget, worktreeSetup } from "./worktreeSetup.ts";

// The scratch repositories see none of the machine's git config or hooks, nor a GIT_DIR or GIT_INDEX_FILE this test
// was started under; identity comes from the environment.
for (const key of Object.keys(process.env)) if (key.startsWith("GIT_")) delete process.env[key];
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
});

const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "worktree-setup-")));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

const git = (cwd: string, ...args: ReadonlyArray<string>) => {
  const result = spawnSync("git", ["-c", "protocol.file.allow=always", "-c", "init.defaultBranch=main", ...args], {
    cwd,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, `git ${args.join(" ")} in ${cwd}: ${result.stderr}`);
  return result.stdout.trim();
};

let fixtures = 0;
/**
 * A superproject whose submodule `t3code` has two commits, with `submodule.recurse=true`, pinned at the second commit on
 * `main` and at the first on `old`; its main checkout has the submodule initialised. Returns the superproject's root
 * and both submodule commits.
 */
const superproject = () => {
  const dir = path.join(scratch, String(++fixtures));
  const upstream = path.join(dir, "upstream");
  fs.mkdirSync(upstream, { recursive: true });
  git(upstream, "init", "--quiet");
  fs.writeFileSync(path.join(upstream, "a.txt"), "one\n");
  git(upstream, "add", ".");
  git(upstream, "commit", "--quiet", "-m", "one");
  const first = git(upstream, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(upstream, "a.txt"), "two\n");
  git(upstream, "commit", "--quiet", "-am", "two");
  const second = git(upstream, "rev-parse", "HEAD");

  const main = path.join(dir, "main");
  fs.mkdirSync(main);
  git(main, "init", "--quiet");
  git(main, "submodule", "--quiet", "add", upstream, "t3code");
  git(path.join(main, "t3code"), "checkout", "--quiet", first);
  git(main, "commit", "--quiet", "-am", "pin one");
  git(main, "branch", "old");
  git(path.join(main, "t3code"), "checkout", "--quiet", second);
  git(main, "commit", "--quiet", "-am", "pin two");
  git(main, "config", "submodule.recurse", "true");
  // A commit only the upstream has: the main checkout's module dir never fetched it.
  fs.writeFileSync(path.join(upstream, "a.txt"), "three\n");
  git(upstream, "commit", "--quiet", "-am", "three");
  const unfetched = git(upstream, "rev-parse", "HEAD");
  return { dir, main, first, second, unfetched };
};

/** A linked git worktree of `main` whose `t3code/.git` is a dangling relative pointer beside populated files, as T3's checkout cache leaves it. */
const brokenWorktree = (fixture: ReturnType<typeof superproject>) => {
  const worktree = path.join(fixture.dir, "deep", "linked");
  git(fixture.main, "-c", "submodule.recurse=false", "worktree", "add", "--quiet", "-b", "linked", worktree);
  const sub = path.join(worktree, "t3code");
  fs.rmSync(sub, { recursive: true, force: true });
  fs.mkdirSync(sub);
  fs.writeFileSync(path.join(sub, "a.txt"), "two\n");
  fs.writeFileSync(path.join(sub, ".git"), "gitdir: ../../.git/worktrees/elsewhere/modules/t3code\n");
  return worktree;
};

const gitDirOf = (checkout: string) => git(checkout, "rev-parse", "--absolute-git-dir");

await describe("worktreeSetup", async () => {
  await it("gives a linked git worktree with a dangling t3code/.git its own module dir, without the network", () => {
    const fixture = superproject();
    const worktree = brokenWorktree(fixture);
    // The bug: git fails in the checkout.
    assert.notEqual(spawnSync("git", ["status"], { cwd: worktree }).status, 0);
    // No network: the upstream is gone, so only the main checkout's objects can serve the repair.
    fs.rmSync(path.join(fixture.dir, "upstream"), { recursive: true });

    const result = worktreeSetup(worktree);
    assert.equal(result.kind, "repaired");

    const own = path.join(gitDirOf(worktree), "modules", "t3code");
    assert.equal(gitfileTarget(path.join(worktree, "t3code", ".git")), own);
    assert.equal(
      fs.readFileSync(path.join(worktree, "t3code", ".git"), "utf8"),
      `gitdir: ${path.relative(path.join(worktree, "t3code"), own)}\n`,
    );
    assert.equal(
      fs.readFileSync(path.join(own, "objects", "info", "alternates"), "utf8").trim(),
      path.join(fixture.main, ".git", "modules", "t3code", "objects"),
    );
    assert.equal(git(path.join(worktree, "t3code"), "rev-parse", "HEAD"), fixture.second);
    assert.equal(git(path.join(worktree, "t3code"), "remote", "get-url", "origin"), path.join(fixture.dir, "upstream"));
    assert.equal(git(worktree, "status", "--porcelain"), "");
    assert.equal(git(worktree, "submodule", "update", "--init"), "");
    assert.equal(git(worktree, "rev-parse", "HEAD:t3code"), fixture.second);
    // A leading space: initialised and at the pinned commit (not "-" uninitialised, "+" off the pin, or "U" conflicted).
    assert.match(
      spawnSync("git", ["submodule", "status"], { cwd: worktree, encoding: "utf8" }).stdout,
      new RegExp(`^ ${fixture.second} t3code `),
    );

    // A switch to a commit pinning another submodule commit recurses into it.
    git(worktree, "switch", "--quiet", "--detach", "old");
    assert.equal(git(path.join(worktree, "t3code"), "rev-parse", "HEAD"), fixture.first);
    assert.equal(fs.readFileSync(path.join(worktree, "t3code", "a.txt"), "utf8"), "one\n");
    assert.equal(git(worktree, "status", "--porcelain"), "");

    // The main checkout's submodule is untouched.
    assert.equal(git(path.join(fixture.main, "t3code"), "rev-parse", "HEAD"), fixture.second);
    assert.deepEqual(worktreeSetup(worktree), { kind: "healthy" });
  });

  await it("keeps the files on disk: an edit stays an edit", () => {
    const fixture = superproject();
    const worktree = brokenWorktree(fixture);
    fs.writeFileSync(path.join(worktree, "t3code", "a.txt"), "edited\n");
    assert.equal(worktreeSetup(worktree).kind, "repaired");
    assert.equal(fs.readFileSync(path.join(worktree, "t3code", "a.txt"), "utf8"), "edited\n");
    assert.equal(git(path.join(worktree, "t3code"), "status", "--porcelain"), "M a.txt");
  });

  await it("fails when the borrowed objects lack the pinned commit, and keeps failing: never healthy", () => {
    const fixture = superproject();
    const worktree = brokenWorktree(fixture);
    git(worktree, "-c", "submodule.recurse=false", "update-index", "--cacheinfo", `160000,${fixture.unfetched},t3code`);
    git(worktree, "-c", "submodule.recurse=false", "commit", "--quiet", "-m", "pin three");
    const own = path.join(gitDirOf(worktree), "modules", "t3code");
    for (const run of [1, 2]) {
      const result = worktreeSetup(worktree);
      assert.equal(result.kind, "failed", `run ${run}`);
      assert.equal(
        fs.readFileSync(path.join(worktree, "t3code", ".git"), "utf8"),
        "gitdir: ../../.git/worktrees/elsewhere/modules/t3code\n",
      );
      assert.equal(fs.existsSync(own), false);
    }
  });

  await it("ignores an inherited GIT_DIR, GIT_WORK_TREE and GIT_INDEX_FILE: the superproject's index stays intact", () => {
    const fixture = superproject();
    const worktree = brokenWorktree(fixture);
    const gitDir = gitDirOf(worktree);
    const index = path.join(gitDir, "index");
    const before = fs.readFileSync(index);
    Object.assign(process.env, { GIT_DIR: gitDir, GIT_WORK_TREE: worktree, GIT_INDEX_FILE: index });
    let result;
    try {
      result = worktreeSetup(worktree);
    } finally {
      for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete process.env[key];
    }
    assert.equal(result.kind, "repaired");
    assert.deepEqual(fs.readFileSync(index), before);
    assert.equal(git(worktree, "status", "--porcelain"), "");
    assert.equal(git(path.join(worktree, "t3code"), "rev-parse", "HEAD"), fixture.second);
  });

  await it("populates an uninitialised linked worktree locally via objects/info/alternates with packed objects and no network", () => {
    const fixture = superproject();
    // Pack main's submodule objects so the zero-subprocess pack .idx fast path is exercised on subsequent healthy checks.
    git(path.join(fixture.main, "t3code"), "gc", "--quiet", "--aggressive");

    const worktree = path.join(fixture.dir, "deep", "fresh");
    git(fixture.main, "-c", "submodule.recurse=false", "worktree", "add", "--quiet", "-b", "fresh", worktree);
    assert.equal(fs.existsSync(path.join(worktree, "t3code", ".git")), false);

    // No network: delete upstream before populating.
    fs.rmSync(path.join(fixture.dir, "upstream"), { recursive: true });

    const populated = worktreeSetup(worktree);
    assert.equal(populated.kind, "populated");

    const own = path.join(gitDirOf(worktree), "modules", "t3code");
    assert.equal(gitfileTarget(path.join(worktree, "t3code", ".git")), own);
    assert.equal(fs.readFileSync(path.join(worktree, "t3code", "a.txt"), "utf8"), "two\n");
    assert.equal(git(path.join(worktree, "t3code"), "rev-parse", "HEAD"), fixture.second);
    assert.equal(git(worktree, "status", "--porcelain"), "");
    assert.deepEqual(worktreeSetup(worktree), { kind: "healthy" });

    // ADR merge driver configures once and then short-circuits as unchanged via the fast config check.
    assert.equal(configureAdrMergeDriver(worktree).kind, "configured");
    assert.deepEqual(configureAdrMergeDriver(worktree), { kind: "unchanged" });
  });

  await it("refuses to clobber a non-empty t3code directory that has no .git file", () => {
    const fixture = superproject();
    const worktree = path.join(fixture.dir, "deep", "nonempty");
    git(fixture.main, "-c", "submodule.recurse=false", "worktree", "add", "--quiet", "-b", "nonempty", worktree);
    fs.mkdirSync(path.join(worktree, "t3code"), { recursive: true });
    fs.writeFileSync(path.join(worktree, "t3code", "keep.txt"), "precious\n");

    const result = worktreeSetup(worktree);
    assert.equal(result.kind, "failed");
    assert.equal(fs.readFileSync(path.join(worktree, "t3code", "keep.txt"), "utf8"), "precious\n");
  });

  await it("auto-initialises an uninitialised submodule via git submodule update --init when main has no objects", () => {
    const fixture = superproject();
    // Fresh clone without --recurse-submodules: t3code is uninitialised and has no main module objects to borrow.
    const uninit = path.join(fixture.dir, "uninit-clone");
    git(fixture.dir, "clone", "--quiet", fixture.main, uninit);
    assert.equal(fs.existsSync(path.join(uninit, "t3code", ".git")), false);

    const fileProtocolConfig = path.join(fixture.dir, "file-protocol.gitconfig");
    fs.writeFileSync(fileProtocolConfig, '[protocol "file"]\n\tallow = always\n');
    const prevGlobalConfig = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = fileProtocolConfig;
    try {
      const cli = spawnSync(process.execPath, [path.resolve(import.meta.dirname, "..", "worktree-setup.ts"), uninit], {
        encoding: "utf8",
      });
      assert.equal(cli.status, 0, `stderr: ${cli.stderr}`);
      assert.match(cli.stdout, /t3code setup: initialised t3code via git submodule update --init t3code/);
    } finally {
      process.env.GIT_CONFIG_GLOBAL = prevGlobalConfig;
    }

    assert.equal(fs.readFileSync(path.join(uninit, "t3code", "a.txt"), "utf8"), "two\n");
    assert.equal(git(path.join(uninit, "t3code"), "rev-parse", "HEAD"), fixture.second);
    assert.deepEqual(worktreeSetup(uninit), { kind: "healthy" });
  });

  await it("exits non-zero with an actionable stderr message when t3code cannot be initialised", () => {
    const fixture = superproject();
    const uninit = path.join(fixture.dir, "uninit-fail");
    git(fixture.dir, "clone", "--quiet", fixture.main, uninit);
    // Remove upstream so `git submodule update --init t3code` fails.
    fs.rmSync(path.join(fixture.dir, "upstream"), { recursive: true });

    const cli = spawnSync(process.execPath, [path.resolve(import.meta.dirname, "..", "worktree-setup.ts"), uninit], {
      encoding: "utf8",
    });
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /t3code setup: could not initialise t3code/);
    assert.match(cli.stderr, /git submodule update --init t3code/);
  });
});
