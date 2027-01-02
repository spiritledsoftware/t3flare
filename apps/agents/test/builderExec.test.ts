// platformContainer.exec's timeout covers the whole command: container().exec() and stdin writes included, not only
// process.output()/exitCode.
import { describe, expect, it } from "vitest";

import { platformContainer } from "../src/workspace/builder.ts";

const ctxWith = (container: unknown) => ({ container }) as unknown as Parameters<typeof platformContainer>[0];

describe("platformContainer.exec timeout", () => {
  it("rejects when container().exec() itself hangs, after timeoutMs", async () => {
    const exec = platformContainer(
      ctxWith({
        running: true,
        exec: () => new Promise(() => undefined),
      }),
    );
    await expect(exec.exec(["/bin/true"], { timeoutMs: 20 })).rejects.toThrow("ran past 20 ms");
  });

  it("rejects when a stdin write hangs, kills the process, and clears the timer", async () => {
    const kills: Array<number> = [];
    const child = {
      stdin: {
        getWriter: () => ({
          write: () => new Promise(() => undefined),
          close: async () => undefined,
        }),
      },
      output: async () => ({ stdout: new Uint8Array() }),
      exitCode: Promise.resolve(0),
      kill: (signal: number) => {
        kills.push(signal);
      },
    };
    const exec = platformContainer(
      ctxWith({
        running: true,
        exec: async () => child,
      }),
    );
    await expect(exec.exec(["/bin/cat"], { stdin: "hello", timeoutMs: 20 })).rejects.toThrow("ran past 20 ms");
    expect(kills).toEqual([9]);
  });

  it("returns stdout and exit code when the command completes in time", async () => {
    const exec = platformContainer(
      ctxWith({
        running: true,
        exec: async () => ({
          stdin: undefined,
          output: async () => ({ stdout: new TextEncoder().encode("ok\n") }),
          exitCode: Promise.resolve(0),
          kill: () => undefined,
        }),
      }),
    );
    expect(await exec.exec(["/bin/echo", "ok"], { timeoutMs: 1000 })).toEqual({ exitCode: 0, stdout: "ok\n" });
  });
});
