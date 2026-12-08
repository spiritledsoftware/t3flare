// @effect-diagnostics nodeBuiltinImport:off
// Checkpoint-diff fidelity: compares our patch/numstat generator byte-for-byte with real `git diff` across edits,
// adds/deletes, exact renames, mode changes, binary files, missing final newlines, quoted paths, symlinks, and indent heuristic.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { asOutput, fileNumstat, filePatch, latin1, treeChanges, type TreeEntry } from "../src/workspace/gitPatch.ts";

const root = mkdtempSync(join(tmpdir(), "t3flare-gitpatch-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};
const git = (cwd: string, ...args: Array<string>): Buffer =>
  execFileSync("git", args, { cwd, env: ENV, maxBuffer: 64 * 1024 * 1024 });

const repo = (name: string) => {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  const put = (path: string, content: string | Uint8Array) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  };
  const commit = () => {
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "--allow-empty", "-m", "c");
    return git(dir, "rev-parse", "HEAD").toString().trim();
  };
  return { dir, put, commit };
};

const realDiff = (dir: string, from: string, to: string, format: "patch" | "numstat") =>
  git(
    dir,
    "-c",
    "diff.relative=false",
    "-c",
    "diff.suppressBlankEmpty=false",
    "diff",
    ...(format === "numstat" ? ["--numstat", "-z"] : ["--patch"]),
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--submodule=short",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    `${from}^{commit}`,
    `${to}^{commit}`,
  ).toString("utf8");

const flatTree = (dir: string, commit: string): Map<string, TreeEntry> => {
  const out = new Map<string, TreeEntry>();
  for (const record of git(dir, "ls-tree", "-r", "-z", "--full-tree", commit).toString("utf8").split("\0")) {
    if (record === "") continue;
    const tab = record.indexOf("\t");
    const [mode, , oid] = record.slice(0, tab).split(" ");
    out.set(record.slice(tab + 1), { mode: mode!, oid: oid! });
  }
  return out;
};

const check = (dir: string, from: string, to: string) => {
  const blob = (oid: string) => new Uint8Array(git(dir, "cat-file", "blob", oid));
  const changes = treeChanges(flatTree(dir, from), flatTree(dir, to)).map((change) => ({
    oldPath: change.oldPath,
    newPath: change.newPath,
    old: change.old === null ? null : { ...change.old, bytes: blob(change.old.oid) },
    new: change.new === null ? null : { ...change.new, bytes: blob(change.new.oid) },
  }));
  expect(asOutput(changes.map((change) => filePatch(change)).join(""))).toBe(realDiff(dir, from, to, "patch"));
  expect(asOutput(changes.map(fileNumstat).join(""))).toBe(realDiff(dir, from, to, "numstat"));
};

const lines = (count: number, prefix = "line") =>
  Array.from({ length: count }, (_, at) => `${prefix} ${at + 1}\n`).join("");

describe("checkpoint diffs match real git byte-for-byte", { timeout: 60_000 }, () => {
  it("matches across edits, merged/split hunks, adds, deletes, empty files, and indent heuristic", () => {
    const r = repo("text");
    const fn = (name: string) => `function ${name}() {\n  return "${name}";\n}\n`;
    r.put("src/main.ts", `import x from "x";\n\nfunction alpha() {\n${lines(20, "  a")}}\n`);
    r.put("long.txt", lines(100));
    r.put("gone.txt", lines(3, "gone"));
    r.put("f.js", `${fn("a")}\n${fn("c")}`);
    const a = r.commit();
    r.put(
      "src/main.ts",
      `import x from "x";\n\nfunction alpha() {\n${lines(20, "  a").replace("  a 10\n", "  a 10 changed\n")}}\n`,
    );
    r.put(
      "long.txt",
      lines(100).replace("line 3\n", "line three\n").replace("line 9\n", "line nine\n").replace("line 50\n", ""),
    );
    unlinkSync(join(r.dir, "gone.txt"));
    r.put("empty.txt", "");
    r.put("f.js", `${fn("a")}\n${fn("b")}\n${fn("c")}`);
    const b = r.commit();
    check(r.dir, a, b);
  });

  it("matches across exact renames, mode changes, binary files, missing final newlines, quoted paths, and symlinks", () => {
    const r = repo("special");
    r.put("old/name.txt", lines(10, "same"));
    r.put("run.sh", "#!/bin/sh\necho hi\n");
    r.put("img.bin", new Uint8Array([1, 2, 0, 3, 4]));
    r.put("noeol.txt", "one\ntwo");
    r.put("dropeol.txt", "p\nq\n");
    r.put("ünïcode.txt", "u\n");
    r.put('quo"te.txt', "q\n");
    const a = r.commit();
    mkdirSync(join(r.dir, "moved"));
    git(r.dir, "mv", "old/name.txt", "moved/name.txt");
    chmodSync(join(r.dir, "run.sh"), 0o755);
    r.put("img.bin", new Uint8Array([1, 2, 0, 3, 5, 6]));
    r.put("noeol.txt", "one\nthree");
    r.put("dropeol.txt", "p\nq");
    r.put("ünïcode.txt", "v\n");
    r.put('quo"te.txt', "r\n");
    symlinkSync("ünïcode.txt", join(r.dir, "link"));
    const b = r.commit();
    check(r.dir, a, b);
  });

  it("preserves every byte in latin1() across 8192-byte chunk boundaries", () => {
    const bytes = Uint8Array.from({ length: 8192 * 2 + 5 }, (_, at) => (at * 7) % 256);
    expect(latin1(bytes)).toBe(Buffer.from(bytes).toString("latin1"));
  });
});
