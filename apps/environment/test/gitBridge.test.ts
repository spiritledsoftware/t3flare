// Git temporary material bridge (SPI-1186): deterministic per-workspace/draft isolation, safe reaping without touching
// non-bridge files, rollback on failed write, and skipping deleted Workspaces.
import { describe, expect, it } from "vitest";

import { makeGitBridge } from "../src/agents/gitBridge.ts";
import type { FsOp } from "../src/agents/rpc.ts";

const TMP = "/workspace/.t3flare/tmp";
const DRAFT = "/tmp/t3code-commit-index-abc";

const harness = (
  state: Map<string, "file" | "dir"> = new Map([
    [DRAFT, "dir"],
    [`${DRAFT}/index`, "file"],
    [`${DRAFT}/objects`, "dir"],
  ]),
) => {
  const ops: Array<{ readonly id: string } & FsOp> = [];
  const files = new Map<string, Set<string>>();
  const failing = new Set<string>();
  const deleted = new Set<string>();
  const parentOf = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";
  const bridge = makeGitBridge({
    fs: async (id, op) => {
      ops.push({ id, ...op });
      if (failing.has(`${op.op} ${op.path}`) || failing.has(op.op))
        return { error: "EIO", message: "the Workspace refused" };
      const own = files.get(id) ?? new Set<string>();
      files.set(id, own);
      if (op.op === "readdir") {
        const names = [...own]
          .filter((name) => name.startsWith(`${op.path}/`))
          .map((name) => name.slice(op.path.length + 1).split("/")[0]!);
        return { ok: [...new Set(names)].map((name) => ({ name, kind: "dir" })) };
      }
      if (op.op === "mkdir" || op.op === "write") own.add(op.path);
      if (op.op === "remove")
        for (const name of own) if (name === op.path || name.startsWith(`${op.path}/`)) own.delete(name);
      return { ok: null };
    },
    onT3Side: (path) =>
      path.startsWith("/") &&
      !path.startsWith("/w/") &&
      (state.has(path) || (parentOf(path) !== "/" && state.has(parentOf(path)))),
    stateEntry: (path) => {
      const kind = state.get(path);
      return kind === undefined ? undefined : { kind };
    },
    readStateFile: (path) => new TextEncoder().encode(`index of ${path}`),
    workspaceExists: (id) => !deleted.has(id),
    log: () => undefined,
  });
  return { bridge, ops, files, state, failing, deleted };
};

const draftEnv = {
  GIT_INDEX_FILE: `${DRAFT}/index`,
  GIT_OBJECT_DIRECTORY: `${DRAFT}/objects`,
  GIT_ALTERNATE_OBJECT_DIRECTORIES: '"/workspace/repo/.git/objects"',
};

describe("the git bridge", () => {
  it("isolates per-draft and per-workspace folders, caches once made, and leaves workspace/relative paths untouched", async () => {
    const { bridge, ops, state } = harness();
    state.set("/tmp/t3code-commit-index-def", "dir").set("/tmp/t3code-commit-index-def/objects", "dir");
    const one = await bridge.bridge("a", draftEnv);
    const other = await bridge.bridge("a", { GIT_OBJECT_DIRECTORY: "/tmp/t3code-commit-index-def/objects" });
    const elsewhere = await bridge.bridge("b", draftEnv);
    expect(one.GIT_OBJECT_DIRECTORY).toMatch(new RegExp(`^${TMP}/objects-[0-9a-f]{24}$`));
    expect(one.GIT_INDEX_FILE).toMatch(new RegExp(`^${TMP}/index-[0-9a-f]{24}/index$`));
    expect(new Set([one.GIT_OBJECT_DIRECTORY, other.GIT_OBJECT_DIRECTORY, elsewhere.GIT_OBJECT_DIRECTORY]).size).toBe(
      3,
    );

    ops.splice(0);
    expect(await bridge.bridge("a", draftEnv)).toEqual(one);
    expect(await bridge.bridge("a", { GIT_INDEX_FILE: "/w/a/.git/index", GIT_OBJECT_DIRECTORY: "objects" })).toEqual({
      GIT_INDEX_FILE: "/w/a/.git/index",
      GIT_OBJECT_DIRECTORY: "objects",
    });
    expect(ops).toEqual([]);
  });

  it("reaps ended drafts and sweeps leftover bridge folders without touching bundles or in-flight drafts", async () => {
    const { bridge, files, state } = harness();
    files.set(
      "a",
      new Set([
        `${TMP}/index-000000000000000000000000/index`,
        `${TMP}/objects-111111111111111111111111/info/t3flare-draft`,
        `${TMP}/seed.bundle`,
      ]),
    );
    state.set("/tmp/t3code-commit-index-def", "dir").set("/tmp/t3code-commit-index-def/objects", "dir");
    const ended = await bridge.bridge("a", draftEnv);
    const inFlight = await bridge.bridge("a", { GIT_OBJECT_DIRECTORY: "/tmp/t3code-commit-index-def/objects" });
    await bridge.settled();

    for (const path of state.keys()) if (path.startsWith(DRAFT)) state.delete(path);
    const removed = await bridge.reap();
    expect(removed.toSorted()).toEqual(
      [ended.GIT_INDEX_FILE!.replace(/\/index$/, ""), ended.GIT_OBJECT_DIRECTORY!].toSorted(),
    );
    const left = [...files.get("a")!];
    expect(left.some((p) => p.includes("000000000000000000000000") || p.includes("111111111111111111111111"))).toBe(
      false,
    );
    expect(left).toContain(`${TMP}/seed.bundle`);
    expect(left.some((p) => p.startsWith(inFlight.GIT_OBJECT_DIRECTORY!))).toBe(true);
  });

  it("rolls back partly made folders on write failure and forgets deleted Workspaces without calling DO", async () => {
    const { bridge, failing, files, deleted, ops, state } = harness();
    failing.add("write");
    await expect(bridge.bridge("a", { GIT_OBJECT_DIRECTORY: `${DRAFT}/objects` })).rejects.toThrow(/write .* EIO/);
    expect(bridge.live()).toEqual([]);
    expect([...(files.get("a") ?? [])].some((p) => p.startsWith(`${TMP}/objects-`))).toBe(false);

    failing.clear();
    await bridge.bridge("a", draftEnv);
    deleted.add("a");
    state.clear();
    ops.splice(0);
    expect(await bridge.reap()).toEqual([]);
    expect(bridge.live()).toEqual([]);
    expect(ops).toEqual([]);
  });
});
