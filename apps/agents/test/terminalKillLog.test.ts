// `terminal-kill` log hygiene (T3F-19): log parsed kill summary counts instead of raw script stdout.
import { describe, expect, it } from "vitest";

import {
  killTerminalMarkers,
  type RunningContainer,
  type TerminalKillLogEvent,
  terminalKillLog,
} from "../src/workspace/containerKill.ts";

const mockContainer = (stdout: string, running = true): RunningContainer => ({
  running,
  exec: async () =>
    ({
      output: async () => ({
        exitCode: 0,
        stdout: new TextEncoder().encode(stdout),
        stderr: new Uint8Array(),
      }),
    }) as unknown as ReturnType<RunningContainer["exec"]> extends Promise<infer T> ? T : never,
});

describe("terminal-kill logging", () => {
  it("logs parsed killed/survivors counts and omits raw stdout", async () => {
    const secretNoise = "SECRET_ENV_VALUE=ghp_super_secret_token_123456";
    const logs: Array<TerminalKillLogEvent> = [];
    const answer = await killTerminalMarkers(
      mockContainer(`${secretNoise}\n{"signalled":3,"survivors":1,"signal":"KILL"}\n`),
      ["mark-1", "mark-2"],
      500,
      (event) => void logs.push(event),
    );

    expect(answer).toEqual({ signalled: 3, survivors: 1, signal: "KILL" });
    expect(logs).toEqual([
      {
        t3flare: "terminal-kill",
        markers: 2,
        killed: 2,
        survivors: 1,
        signal: "KILL",
      },
    ]);
    const serialized = JSON.stringify(logs);
    expect(serialized).not.toContain(secretNoise);
    expect(serialized).not.toContain('"answer"');
  });

  it("logs parsed: false without leaking raw stdout when the kill script output is unparseable", async () => {
    const rawError = "bash: line 1: /proc/42/environ: SECRET_TOKEN=abc123";
    const logs: Array<TerminalKillLogEvent> = [];
    const answer = await killTerminalMarkers(
      mockContainer(rawError),
      ["mark-1"],
      500,
      (event) => void logs.push(event),
    );

    expect(answer).toBeUndefined();
    expect(logs).toEqual([{ t3flare: "terminal-kill", markers: 1, parsed: false }]);
    expect(JSON.stringify(logs)).not.toContain("SECRET_TOKEN");
  });

  it("emits no log when the container is not running", async () => {
    const logs: Array<TerminalKillLogEvent> = [];
    const answer = await killTerminalMarkers(
      mockContainer("", false),
      ["mark-1"],
      500,
      (event) => void logs.push(event),
    );

    expect(answer).toBeUndefined();
    expect(logs).toEqual([]);
  });

  it("omits signal when the kill answer sent no signal", () => {
    expect(terminalKillLog(1, { signalled: 0, survivors: 0, signal: null })).toEqual({
      t3flare: "terminal-kill",
      markers: 1,
      killed: 0,
      survivors: 0,
    });
  });
});
