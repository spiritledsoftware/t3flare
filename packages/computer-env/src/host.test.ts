import type { Workspace } from "@cloudflare/computer";
import { describe, expect, it } from "vitest";
import { GREP_OUTPUT_BYTES } from "./container-files.ts";
import { WorkspaceEnvHost } from "./host.ts";
import type { EnvRequest } from "./wire.ts";

const request = (value: EnvRequest): EnvRequest => value;

describe("grep answers by bytes per line (SPI-1394)", () => {
  const MiB = 1024 * 1024;
  const answerBytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
  const grep = (path: string, context: number) =>
    request({
      op: "grep",
      args: ["x", path, { ignoreCase: false, regex: true, context, limit: 100, include: undefined, exclude: [] }],
      reachContainer: true,
    });
  type Answer = { items: Array<{ text: string; context?: Array<{ text: string }> }>; cut?: string };
  const valueOf = (answer: Awaited<ReturnType<WorkspaceEnvHost["handle"]>>): Answer => {
    if (!answer.ok) throw new Error("refused");
    return answer.value as unknown as Answer;
  };

  /** A Workspace whose grep finds `matches`, each with its context. */
  const workspaceFinding = (matches: ReadonlyArray<{ text: string; context?: string[] }>) =>
    new WorkspaceEnvHost({
      fs: {
        grep: async () =>
          matches.map((match, at) => ({
            path: "/workspace/repo/min.js",
            line: at + 1,
            text: match.text,
            context: match.context?.map((text, line) => ({ line, text, isMatch: text === match.text })),
          })),
      },
    } as unknown as Workspace);

  it("counts each match's context toward the 4 MiB bound, keeping short lines whole and cutting long ones", async () => {
    const long = "y".repeat(2 * MiB);
    const value = valueOf(
      await workspaceFinding([{ text: "x short", context: ["before", long, "x short", long, "after"] }]).handle(
        grep("/workspace/repo", 2),
      ),
    );
    expect(answerBytes(value.items)).toBeLessThanOrEqual(GREP_OUTPUT_BYTES);
    const context = value.items[0]?.context?.map((line) => line.text) ?? [];
    expect(value.items[0]?.text).toBe("x short");
    expect([context[0], context[2], context[4]]).toEqual(["before", "x short", "after"]);
    expect(context[1]).toMatch(/^y+ … \[line cut short/);
    expect(context[3]).toMatch(/^y+ … \[line cut short/);
    expect(value.cut).toBe("a match too long for the Workspace's fixed 4 MiB answer limit was cut short");
  });

  it.each([
    ["quotes", '"'],
    ["control characters", "\u0001"],
    ["emoji", "😀"],
  ])("fills the answer to its last few bytes with a line of %s, cut exactly", async (_, unit) => {
    const line = unit.repeat(Math.ceil((GREP_OUTPUT_BYTES + 100 * 1024) / (answerBytes(unit) - 2)));
    const value = valueOf(await workspaceFinding([{ text: line }]).handle(grep("/workspace/repo", 0)));
    const bytes = answerBytes(value.items);
    expect(bytes).toBeLessThanOrEqual(GREP_OUTPUT_BYTES);
    // An exact cut leaves less room than one more character takes, plus the item's own comma.
    expect(GREP_OUTPUT_BYTES - bytes).toBeLessThan(8);
    expect(value.items[0]?.text).toMatch(/ … \[line cut short at the Workspace's fixed 4 MiB answer limit\]$/);
  });
});

describe("WorkspaceEnvHost.sweepStale", () => {
  it("ignores missing directories without calling mkdir and propagates non-ENOENT errors", async () => {
    const mkdirs: string[] = [];
    const enoent = Object.assign(new Error("missing"), { code: "ENOENT" });
    // SAFETY: `sweepStale` uses only `fs.readdir`, `fs.lstat`, and `fs.rm`.
    const missingWs = {
      fs: {
        mkdir: async (path: string) => void mkdirs.push(path),
        readdir: async () => Promise.reject(enoent),
        lstat: async () => Promise.reject(enoent),
        rm: async () => undefined,
      },
    } as unknown as Workspace;
    await new WorkspaceEnvHost(missingWs).sweepStale(1_000_000);
    expect(mkdirs).toEqual([]);

    const eio = Object.assign(new Error("storage unavailable"), { code: "EIO" });
    // SAFETY: `sweepStale` calls `fs.readdir` first; `EIO` must propagate rather than be swallowed.
    const failingWs = {
      fs: {
        readdir: async () => Promise.reject(eio),
      },
    } as unknown as Workspace;
    await expect(new WorkspaceEnvHost(failingWs).sweepStale(1_000_000)).rejects.toThrow("storage unavailable");
  });
});
