// @effect-diagnostics nodeBuiltinImport:off
// SPI-1100: turn checkpoint capture on a real git repo — pulls Container writes into DO checkpoints, switches to
// Container capture above file/worktree size guards, and writes no ref when pull fails.
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { captureTurn, type CaptureDeps, type LastCapture } from "../src/workspace/checkpointCapture.ts";
import { MAX_FILE_BYTES, MAX_WORKTREE_BYTES } from "../src/workspace/gitRepo.ts";

const root = mkdtempSync(join(tmpdir(), "t3flare-capture-"));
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
const git = (cwd: string, ...args: Array<string>) =>
  execFileSync("git", args, {
    cwd,
    env: ENV,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
  }).toString("utf8");

const workspace = (name: string) => {
  const dir = join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "f0.txt"), "0\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  const pending = new Map<string, string>();
  const journal: Array<{ rev: number; path: string }> = [];
  let rev = 0;
  let last: LastCapture | undefined;
  const containerCaptures: Array<string> = [];
  const deps: CaptureDeps = {
    pull: async () => {
      for (const [path, text] of pending) {
        writeFileSync(join(dir, path), text);
        journal.push({ rev: ++rev, path });
      }
      pending.clear();
    },
    repo: async () => ({ fs, dir, cache: {} }),
    revision: () => rev,
    journalSince: (after, through) =>
      journal.filter((entry) => entry.rev > after && entry.rev <= through).map((entry) => entry.path),
    last: () => last,
    remember: (next) => void (last = next),
    inContainer: async (ref) => {
      containerCaptures.push(ref);
      for (const [path, text] of pending) writeFileSync(join(dir, path), text);
      git(dir, "add", "-A");
      const tree = git(dir, "write-tree").trim();
      const commit = git(dir, "commit-tree", tree, "-p", "HEAD", "-m", `t3 checkpoint ref=${ref}`).trim();
      git(dir, "update-ref", ref, commit);
      git(dir, "reset", "-q");
      return { ok: true };
    },
    nowSeconds: () => 1_700_000_000,
  };
  const show = (ref: string, path: string) => {
    try {
      return git(dir, "show", `${ref}:${path}`);
    } catch {
      return null;
    }
  };
  return {
    dir,
    deps,
    containerWrites: (path: string, text: string) => pending.set(path, text),
    show,
    containerCaptures,
  };
};

describe("captureTurn (SPI-1100)", () => {
  it("pulls Container writes before DO capture and fails with no ref if pull fails", async () => {
    const ws = workspace("within");
    expect(await captureTurn(ws.deps, "refs/t3/checkpoints/t/turn/0")).toMatchObject({ ok: true, by: "do" });
    ws.containerWrites("notes.txt", "one\n");
    expect(await captureTurn(ws.deps, "refs/t3/checkpoints/t/turn/1")).toMatchObject({ ok: true, by: "do" });
    expect(ws.show("refs/t3/checkpoints/t/turn/0", "notes.txt")).toBeNull();
    expect(ws.show("refs/t3/checkpoints/t/turn/1", "notes.txt")).toBe("one\n");
    expect(readFileSync(join(ws.dir, "notes.txt"), "utf8")).toBe("one\n");

    const failing = workspace("pull-fails");
    failing.containerWrites("notes.txt", "one\n");
    await expect(
      captureTurn(
        { ...failing.deps, pull: () => Promise.reject(new Error("sync failed")) },
        "refs/t3/checkpoints/t/turn/1",
      ),
    ).rejects.toThrow("sync failed");
    expect(git(failing.dir, "for-each-ref", "refs/t3").trim()).toBe("");
  });

  it("switches to Container capture above file/worktree size guards and aliases when unchanged", async () => {
    const ws = workspace("big-file");
    let sizes = { largest: MAX_FILE_BYTES, worktreeBytes: MAX_WORKTREE_BYTES };
    const deps: CaptureDeps = {
      ...ws.deps,
      repo: async () => ({ fs, dir: ws.dir, cache: {}, fileSizes: () => sizes }),
    };
    expect(await captureTurn(deps, "refs/t3/checkpoints/t/turn/0")).toMatchObject({ ok: true, by: "do" });
    sizes = { largest: MAX_FILE_BYTES + 1, worktreeBytes: MAX_FILE_BYTES + 1 };
    ws.containerWrites("data.bin", "big\n");
    expect(await captureTurn(deps, "refs/t3/checkpoints/t/turn/1")).toMatchObject({ ok: true, by: "container" });
    expect(await captureTurn(deps, "refs/t3/checkpoints/t/turn/2")).toMatchObject({ ok: true, by: "alias" });
    sizes = { largest: 1024, worktreeBytes: MAX_WORKTREE_BYTES + 1 };
    ws.containerWrites("more.bin", "many\n");
    expect(await captureTurn(deps, "refs/t3/checkpoints/t/turn/3")).toMatchObject({ ok: true, by: "container" });
    expect(ws.containerCaptures).toEqual(["refs/t3/checkpoints/t/turn/1", "refs/t3/checkpoints/t/turn/3"]);
    expect(ws.show("refs/t3/checkpoints/t/turn/3", "more.bin")).toBe("many\n");
  });
});
