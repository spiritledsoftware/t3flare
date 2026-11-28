// Unit tests for the Environment-side Auth runner client and Sweep exclusion (ADR-0051 §3, SPI-1461).
import { AUTH_RUNNER } from "@t3flare/harness-registry";
import { isWorkspaceId } from "@t3flare/workspace-client";
import { describe, expect, it } from "vitest";

import { type AuthRunnerRemote, startAuthRunnerSession } from "../src/agents/authRunner.ts";
import { keptHolders } from "../src/agents/deletion.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

describe("AUTH_RUNNER exclusion from Workspaces and Sweep", () => {
  it("cannot be registered as a Workspace id and is excluded from Sweep cost-guard stops", () => {
    expect(isWorkspaceId(AUTH_RUNNER)).toBe(false);
    const namespace = { idFromName: (name: string) => `id:${name}`, get: () => ({}) };
    const kept = keptHolders(namespace, [{ id: "demo", state: "ready" }]);
    expect(kept.has(`id:${AUTH_RUNNER}`)).toBe(true);
  });
});

describe("startAuthRunnerSession", () => {
  it("streams stdio, forwards callbacks, returns captured files, and calls stop in finally with zero Workspaces", async () => {
    const inputs: Array<{ key: string; seq: number; text: string | null }> = [];
    const callbacks: Array<string> = [];
    let stops = 0;
    let releaseExit!: () => void;
    const readyToExit = new Promise<void>((resolve) => (releaseExit = resolve));
    let readCount = 0;
    const remote: AuthRunnerRemote = {
      authRunnerStart: async () => ({ ok: true, epoch: 4 }),
      authRunnerInput: async (key, seq, data) => {
        inputs.push({ key, seq, text: data === null ? null : decoder.decode(data) });
        return { epoch: 4, unknown: [], accepted: "written" };
      },
      authRunnerRead: async () => {
        readCount++;
        if (readCount === 1) {
          return {
            epoch: 4,
            unknown: [],
            batch: 1,
            frames: [{ key: "proc-auth-test", seq: 0, stream: "stdout", data: encoder.encode("Sign in URL\n") }],
          };
        }
        await readyToExit;
        return {
          epoch: 4,
          unknown: [],
          batch: 2,
          frames: [{ key: "proc-auth-test", seq: 1, stream: "exit", code: 0 }],
        };
      },
      authRunnerSignal: async () => ({ epoch: 4, unknown: [] }),
      authRunnerForwardCallback: async (input) => {
        callbacks.push(input.url);
        return { ok: true, status: 200 };
      },
      authRunnerResult: async () => ({
        done: true,
        epoch: 4,
        exitCode: 0,
        files: { ".gemini/oauth_creds.json": btoa('{"ok":true}') },
      }),
      authRunnerStop: async () => {
        stops++;
      },
    };

    const run = await startAuthRunnerSession(
      { remote: () => remote, environmentEpoch: 9, newKey: () => "proc-auth-test", readWaitMs: 0 },
      { argv: ["/opt/t3flare/bin/agy", "acp", "--login"], env: {}, capture: { root: ".gemini" } },
    );

    await run.write(encoder.encode("hello\n"));
    await run.closeStdin();
    expect(await run.forwardCallback("http://127.0.0.1:45678/cb?code=abc")).toEqual({ ok: true, status: 200 });
    releaseExit();

    let stdout = "";
    for await (const chunk of run.stdout) stdout += decoder.decode(chunk, { stream: true });
    const outcome = await run.complete();

    expect(stdout).toBe("Sign in URL\n");
    expect(inputs).toEqual([
      { key: "proc-auth-test", seq: 0, text: "hello\n" },
      { key: "proc-auth-test", seq: 1, text: null },
    ]);
    expect(callbacks).toEqual(["http://127.0.0.1:45678/cb?code=abc"]);
    expect(outcome).toEqual({
      exitCode: 0,
      files: { ".gemini/oauth_creds.json": btoa('{"ok":true}') },
    });
    expect(stops).toBe(1);
  });

  it("waits cleanly across empty polls during slow capture and multi-batch stdout drains", async () => {
    let polls = 0;
    const remote: AuthRunnerRemote = {
      authRunnerStart: async () => ({ ok: true, epoch: 7 }),
      authRunnerInput: async () => ({ epoch: 7, unknown: [], accepted: "written" }),
      authRunnerRead: async () => {
        polls++;
        if (polls === 1) {
          return {
            epoch: 7,
            unknown: [],
            batch: 1,
            frames: [{ key: "proc-auth-multi", seq: 0, stream: "stdout", data: encoder.encode("chunk-1\n") }],
          };
        }
        if (polls === 2) {
          // Simulates capture/destroy in flight: no frames yet, key remains known (`unknown: []`)
          return { epoch: 7, unknown: [], batch: 0, frames: [] };
        }
        if (polls === 3) {
          return {
            epoch: 7,
            unknown: [],
            batch: 2,
            frames: [{ key: "proc-auth-multi", seq: 1, stream: "stdout", data: encoder.encode("chunk-2\n") }],
          };
        }
        return {
          epoch: 7,
          unknown: [],
          batch: 3,
          frames: [{ key: "proc-auth-multi", seq: 2, stream: "exit", code: 0 }],
        };
      },
      authRunnerSignal: async () => ({ epoch: 7, unknown: [] }),
      authRunnerForwardCallback: async () => ({ ok: true, status: 200 }),
      authRunnerResult: async () => ({
        done: true,
        epoch: 7,
        exitCode: 0,
        files: { ".claude/.credentials.json": btoa('{"tok":"ok"}') },
      }),
      authRunnerStop: async () => undefined,
    };

    const run = await startAuthRunnerSession(
      { remote: () => remote, environmentEpoch: 1, newKey: () => "proc-auth-multi", readWaitMs: 0 },
      { argv: ["/bin/true"], env: {}, capture: { root: ".claude" } },
    );

    let stdout = "";
    for await (const chunk of run.stdout) stdout += decoder.decode(chunk, { stream: true });
    const outcome = await run.complete();

    expect(stdout).toBe("chunk-1\nchunk-2\n");
    expect(outcome).toEqual({
      exitCode: 0,
      files: { ".claude/.credentials.json": btoa('{"tok":"ok"}') },
    });
  });
});
