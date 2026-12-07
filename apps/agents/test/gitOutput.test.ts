// SPI-1375: git output head-capping in the Container (stdout/stderr/stdin, 16 MiB whole cap, TERM/KILL cleanup, and
// cache cut-bound checks).
// @effect-diagnostics globalTimers:off nodeBuiltinImport:off
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { GIT_HEAD_SLACK_BYTES, GIT_WHOLE_OUTPUT_BYTES, gitOutputCut } from "@t3flare/workspace-client";
import { describe, expect, it } from "vitest";

import { cutStreams, gitExecOf, gitHeadScript, gitOutcome, keptFor, keptWhole } from "../src/workspace/gitOutput.ts";
import { computerExec } from "./computerExec.fixture.ts";

const standIn = (body: string) => {
  const dir = mkdtempSync(join(tmpdir(), "t3flare-git-output-"));
  writeFileSync(join(dir, "git"), `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(join(dir, "git"), 0o755);
  return { PATH: `${dir}:${process.env.PATH ?? ""}` };
};

const seq = (lines: number) => Array.from({ length: lines }, (_, at) => `${at + 1}\n`).join("");

const run = (maxOutputBytes: number | undefined, env: Record<string, string>, stdin?: string) => {
  const result = computerExec({
    ...gitExecOf({ argv: ["log"], ...(maxOutputBytes === undefined ? {} : { maxOutputBytes }) }),
    env,
    ...(stdin === undefined ? {} : { stdin }),
  });
  return { result, outcome: gitOutcome(result, maxOutputBytes) };
};

describe("a git run's output (SPI-1375)", () => {
  it("preserves whole output past 64 KiB, head-cuts past cap with slack & exit code, and pipes stdin/stderr", () => {
    const whole = run(1_000_000, standIn("seq 1 30000"));
    expect(whole.outcome).toEqual({ ok: true, answer: { exitCode: 0, stdout: seq(30_000), stderr: "", cut: null } });

    const capped = run(10_000, standIn("seq 1 200000\nexit 3"));
    const cut = 10_000 + 1 + GIT_HEAD_SLACK_BYTES;
    expect(capped.outcome).toEqual({
      ok: true,
      answer: { exitCode: 3, stdout: seq(200_000).slice(0, cut), stderr: "", cut },
    });

    const withStderr = run(10, standIn("cat\nhead -c 200000 /dev/zero | tr '\\0' e >&2"), "from t3\n");
    expect(withStderr.outcome).toEqual({
      ok: true,
      answer: { exitCode: 0, stdout: "from t3\n", stderr: "e".repeat(gitOutputCut(10)), cut: gitOutputCut(10) },
    });
  });

  it("enforces the 16 MiB whole-output ceiling when uncapped or capped higher", () => {
    const past = run(undefined, standIn(`head -c ${GIT_WHOLE_OUTPUT_BYTES + 1} /dev/zero | tr '\\0' x`));
    expect(past.outcome).toMatchObject({ ok: false, detail: expect.stringContaining("16 MiB") });
    const higher = run(64 * 1024 * 1024, standIn(`head -c ${GIT_WHOLE_OUTPUT_BYTES + 10} /dev/zero | tr '\\0' x`));
    expect(higher.outcome).toMatchObject({ ok: false, detail: expect.stringContaining("67108864 bytes") });
  }, 60_000);

  it("propagates SIGTERM and kills TERM-ignoring git when the wrapper is SIGKILLed", async () => {
    const until = async (ready: () => boolean) => {
      for (let at = 0; at < 100 && !ready(); at++) await new Promise((resolve) => setTimeout(resolve, 50));
      return ready();
    };
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const start = (body: string) => {
      const dir = mkdtempSync(join(tmpdir(), "t3flare-git-pid-"));
      const child = spawn("bash", ["-c", gitHeadScript(["fetch"], 100)], {
        env: { ...process.env, ...standIn(`echo $$ > ${dir}/pid\n${body}`), TMPDIR: dir },
      });
      return {
        child,
        exited: new Promise<number | null>((resolve) => child.on("exit", resolve)),
        pidFile: join(dir, "pid"),
      };
    };

    const term = start(`trap 'exit 7' TERM\nwhile :; do sleep 0.05; done`);
    expect(await until(() => existsSync(term.pidFile))).toBe(true);
    term.child.kill("SIGTERM");
    expect(await term.exited).toBe(7);

    const stubborn = start(`trap '' TERM\nwhile :; do sleep 0.05; done`);
    expect(await until(() => existsSync(stubborn.pidFile))).toBe(true);
    const pid = Number(readFileSync(stubborn.pidFile, "utf8"));
    stubborn.child.kill("SIGTERM");
    stubborn.child.kill("SIGKILL");
    await stubborn.exited;
    expect(await until(() => !alive(pid))).toBe(true);
  });

  it("respects cut bounds when serving or stale-patching kept answers", () => {
    const cut = gitOutputCut(1_000);
    const kept = { exitCode: 0, stdout: "a".repeat(cut), stderr: "", cut };
    expect(keptFor(kept, 1_000)).toEqual(kept);
    expect(keptFor(kept, 2_000)).toBeUndefined();
    expect(keptWhole(kept, 1_000)).toBeUndefined();
    expect(
      cutStreams({ exitCode: 0, stdout: "a".repeat(gitOutputCut(10)), stderr: "e", cut: gitOutputCut(10) }),
    ).toEqual({
      stdout: true,
      stderr: false,
    });
  });
});
