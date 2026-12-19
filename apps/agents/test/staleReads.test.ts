// @effect-diagnostics nodeBuiltinImport:off
// Stale git reads (ADR-0009): verifies that patching cached git answers from the write journal and computing
// single-file review reads match real `git` byte-for-byte across edits, renames, mode/symlink changes, submodules,
// sibling status shapes, and guard refusals.
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { repoFacts } from "../src/workspace/gitRepo.ts";
import { kindOf, patchAnswer, staleRead } from "../src/workspace/staleReads.ts";

const root = fs.mkdtempSync(join(tmpdir(), "t3flare-stale-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};
const git = (cwd: string, args: ReadonlyArray<string>) => execFileSync("git", args, { cwd, env: ENV }).toString("utf8");

const REVIEW = [
  "-c",
  "diff.suppressBlankEmpty=false",
  "diff",
  "--find-renames",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--submodule=short",
  "--src-prefix=a/",
  "--dst-prefix=b/",
];
const STATS = [...REVIEW, "--raw", "--numstat", "-z"];
const PATCH = [...REVIEW, "--patch"];
const OTHERS = ["ls-files", "--others", "--exclude-standard", "-z", "--"];
const one = (path: string) => `:(top,literal)${path}`;

const HARDENED = ["-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false"];
const SHAPES: ReadonlyArray<ReadonlyArray<string>> = [
  ["status", "--porcelain=2", "--branch", "-z", "--no-ahead-behind"],
  [...HARDENED, "status", "--porcelain=2", "--branch", "-z", "--no-ahead-behind"],
  ["status", "--porcelain=2", "--branch", "-z", "--untracked-files=normal"],
  ["diff-index", "-M", "--numstat", "-z", "HEAD", "--"],
  OTHERS,
  [...PATCH, "HEAD", "--"],
  [...STATS, "HEAD", "--"],
];

const setup = (name: string) => {
  const dir = join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", "main"]);
  const put = (path: string, content: string) => {
    fs.mkdirSync(dirname(join(dir, path)), { recursive: true });
    fs.writeFileSync(join(dir, path), content);
  };
  return { dir, put };
};

const compare = async (
  dir: string,
  change: () => ReadonlyArray<string>,
  options: {
    readonly extra?: ReadonlyArray<ReadonlyArray<string>>;
    readonly only?: ReadonlyArray<ReadonlyArray<string>>;
  } = {},
) => {
  const base = git(dir, ["rev-list", "--max-parents=0", "HEAD"]).trim();
  const shapes = options.only ?? [
    ...SHAPES,
    ["diff-index", "-M", "--numstat", "-z", base, "--"],
    [...PATCH, base, "--"],
    [...STATS, base, "--"],
    ...(options.extra ?? []),
  ];
  const before = shapes.map((argv) => git(dir, argv));
  const journal = change();
  for (const [at, argv] of shapes.entries()) {
    const shape = kindOf(argv, undefined);
    expect(shape, argv.join(" ")).toBeDefined();
    const facts = await repoFacts({ fs, dir, cache: {} }, shape!.base);
    expect(await patchAnswer(shape!, before[at]!, journal, facts), argv.join(" ")).toBe(git(dir, argv));
  }
};

const GIT_TEST_TIMEOUT_MS = 60_000;

describe("stale reads match real git byte-for-byte", { timeout: GIT_TEST_TIMEOUT_MS }, () => {
  it("handles edits, deletes, untracked/ignored files, and per-file diff reads", async () => {
    const r = setup("basic");
    r.put("README.md", "# readme\n");
    r.put("src/a.txt", "a\nb\nc\n");
    r.put("src/b.txt", "b\n");
    r.put(".gitignore", "ignored/\n*.log\n");
    git(r.dir, ["add", "-A"]);
    git(r.dir, ["commit", "-q", "-m", "one"]);
    r.put("src/b.txt", "b2\n");
    git(r.dir, ["commit", "-q", "-am", "two"]);
    r.put("src/a.txt", "a\nB\nc\n");
    await compare(
      r.dir,
      () => {
        r.put("src/a.txt", "a\nB\nc\nd\n");
        fs.unlinkSync(join(r.dir, "src/b.txt"));
        r.put("new/dir/file.txt", "new\n");
        r.put("ignored/x.txt", "x\n");
        r.put("debug.log", "log\n");
        return ["src/a.txt", "src/b.txt", "new", "new/dir", "new/dir/file.txt", "ignored/x.txt", "debug.log"];
      },
      {
        extra: [
          ...["src/a.txt", "src/b.txt"].flatMap((path) => [
            [...STATS, "HEAD", "--", one(path)],
            [...PATCH, "HEAD", "--", one(path)],
          ]),
          [...OTHERS, one("new/dir/file.txt")],
        ],
      },
    );
  });

  it("handles exact renames, mode changes, symlink type changes, and out-of-order journal paths", async () => {
    const r = setup("pairs");
    r.put("empty.txt", "");
    r.put("m.sh", "m\n");
    r.put("a/x.txt", "same\n");
    r.put("b/y.txt", "same\n");
    r.put("l", "x\n");
    git(r.dir, ["add", "-A"]);
    git(r.dir, ["commit", "-q", "-m", "one"]);
    await compare(
      r.dir,
      () => {
        git(r.dir, ["mv", "empty.txt", "empty2.txt"]);
        git(r.dir, ["mv", "m.sh", "m2.sh"]);
        fs.chmodSync(join(r.dir, "m2.sh"), 0o755);
        git(r.dir, ["rm", "-q", "a/x.txt", "b/y.txt"]);
        r.put("c/z.txt", "same\n");
        git(r.dir, ["add", "c/z.txt"]);
        fs.unlinkSync(join(r.dir, "l"));
        fs.symlinkSync("m2.sh", join(r.dir, "l"));
        git(r.dir, ["add", "-A"]);
        return ["l", "m2.sh", "c/z.txt", "b/y.txt", "c", "a/x.txt", "m.sh", "empty2.txt", "empty.txt"];
      },
      {
        only: [
          [...STATS, "HEAD", "--"],
          [...PATCH, "HEAD", "--"],
          ["diff-index", "-M", "--numstat", "-z", "HEAD", "--"],
          [...PATCH, "HEAD", "--", one("l")],
        ],
      },
    );
  });

  it("ignores checked-out submodule files in the journal (prod regression 2026-11-11)", async () => {
    const sub = setup("submodule-source");
    for (let at = 0; at < 10; at++) sub.put(`d${at % 2}/f${at}.txt`, `${at}\n`);
    git(sub.dir, ["add", "-A"]);
    git(sub.dir, ["commit", "-q", "-m", "sub"]);
    const r = setup("submodule");
    r.put("README.md", "# readme\n");
    git(r.dir, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", sub.dir, "vendor/sub"]);
    git(r.dir, ["add", "-A"]);
    git(r.dir, ["commit", "-q", "-m", "one"]);
    const clone = join(root, "submodule-clone");
    git(root, ["clone", "-q", r.dir, clone]);
    await compare(clone, () => {
      git(clone, ["-c", "protocol.file.allow=always", "submodule", "update", "--init", "-q"]);
      fs.writeFileSync(join(clone, "README.md"), "# readme 2\n");
      const files = git(join(clone, "vendor/sub"), ["ls-files"]).trim().split("\n");
      return ["README.md", "vendor/sub/.git", "vendor/sub/d0", "vendor/sub/d1", ...files.map((f) => `vendor/sub/${f}`)];
    });
  });

  it("cross-patches sibling status shapes (--no-ahead-behind <-> plain) without conflating --untracked-files=normal", async () => {
    const origin = setup("sib-origin");
    origin.put("a.txt", "a\n");
    git(origin.dir, ["add", "-A"]);
    git(origin.dir, ["commit", "-q", "-m", "one"]);
    const dir = join(root, "sib-clone");
    git(root, ["clone", "-q", origin.dir, dir]);
    fs.writeFileSync(join(dir, "a.txt"), "a2\n");
    git(dir, ["commit", "-q", "-am", "two"]);
    git(dir, ["config", "status.showUntrackedFiles", "no"]);
    const STATUS = ["status", "--porcelain=2", "--branch", "-z"];
    const withFlag = [...STATUS, "--untracked-files=normal"];
    const withFlagNab = [...withFlag, "--no-ahead-behind"];
    const sourcesOver = (answers: ReadonlyMap<string, string>, written: ReadonlyArray<string> = []) => ({
      last: (argv: ReadonlyArray<string>) => {
        const stdout = answers.get(argv.join(" "));
        return Promise.resolve(
          stdout === undefined ? undefined : { rev: 0, answer: { exitCode: 0, stdout, stderr: "" } },
        );
      },
      journalSince: () => written,
      withinGuard: () => Promise.resolve(true),
      facts: (base: string) => repoFacts({ fs, dir, cache: {} }, base),
    });
    const answers = new Map([[withFlagNab.join(" "), git(dir, withFlagNab)]]);
    fs.writeFileSync(join(dir, "after.txt"), "a\n");
    expect(await staleRead({ argv: withFlag, env: undefined }, sourcesOver(answers, ["after.txt"]))).toEqual({
      found: true,
      stale: "patched",
      answer: { exitCode: 0, stdout: git(dir, withFlagNab), stderr: "" },
    });
    expect(await staleRead({ argv: STATUS, env: undefined }, sourcesOver(answers, ["after.txt"]))).toEqual({
      found: false,
    });
  });

  it("computes single-file review reads cold against HEAD/merge-base and refuses inexact renames, dirs, over-guard, and custom index", async () => {
    const r = setup("cold-one");
    r.put("edited.txt", "one\ntwo\n");
    r.put("gone.txt", "g\n");
    r.put("ren.txt", "r1\nr2\nr3\nr4\n");
    r.put("src/kept.ts", "export const k = 1;\n");
    git(r.dir, ["add", "-A"]);
    git(r.dir, ["commit", "-q", "-m", "one"]);
    const base = git(r.dir, ["rev-parse", "HEAD"]).trim();
    git(r.dir, ["checkout", "-q", "-b", "feature"]);
    r.put("edited.txt", "one\ntwo\nthree\n");
    git(r.dir, ["commit", "-q", "-am", "two"]);
    r.put("edited.txt", "zero\none\ntwo\nthree\n");
    fs.unlinkSync(join(r.dir, "gone.txt"));
    r.put("fresh.txt", "f\n");
    git(r.dir, ["mv", "ren.txt", "moved.txt"]);
    const noAnswers = (written: ReadonlyArray<string>, within = true) => ({
      last: () => Promise.resolve(undefined),
      journalSince: () => written,
      withinGuard: () => Promise.resolve(within),
      facts: (b: string) => repoFacts({ fs, dir: r.dir, cache: {} }, b),
    });
    for (const argv of [
      [...PATCH, "HEAD", "--", one("edited.txt")],
      [...STATS, base, "--", one("edited.txt")],
      [...PATCH, "HEAD", "--", one("gone.txt")],
      [...OTHERS, one("fresh.txt")],
      [...STATS, "HEAD", "--", one("moved.txt"), one("ren.txt")],
    ]) {
      expect(
        await staleRead(
          { argv, env: undefined },
          noAnswers(["edited.txt", "gone.txt", "fresh.txt", "ren.txt", "moved.txt"]),
        ),
        argv.join(" "),
      ).toEqual({ found: true, stale: "patched", answer: { exitCode: 0, stdout: git(r.dir, argv), stderr: "" } });
    }
    // Mutate moved.txt so it becomes an inexact rename -> refused.
    fs.writeFileSync(join(r.dir, "moved.txt"), "r1\nr2\nr3\nr4\nr5\n");
    git(r.dir, ["add", "moved.txt"]);
    for (const [argv, within, env] of [
      [[...PATCH, "HEAD", "--", one("moved.txt"), one("ren.txt")], true, undefined],
      [[...PATCH, "HEAD", "--", one("src")], true, undefined],
      [[...PATCH, "HEAD", "--", one("edited.txt")], false, undefined],
      [[...PATCH, "HEAD", "--"], true, undefined],
      [["diff-index", "-M", "--numstat", "-z", base, "--"], true, { GIT_INDEX_FILE: "/tmp/idx" }],
      [[...PATCH, "HEAD", "--", one("edited.txt")], true, { GIT_INDEX_FILE: "/tmp/x" }],
    ] as const) {
      expect(await staleRead({ argv, env }, noAnswers([], within)), argv.join(" ")).toEqual({ found: false });
    }
  });
});
