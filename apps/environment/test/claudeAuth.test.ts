// @effect-diagnostics globalDate:off globalTimers:off
// Unit tests for Claude Code direct CLI sign-in & sign-out via the Auth runner Container (ADR-0051, SPI-1466).
import { ProviderInstanceId } from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AuthRunnerHandle, AuthRunnerRunInput, AuthRunnerRunResult } from "../src/agents/authRunner.ts";
import { ByteQueue } from "../src/agents/processChannel.ts";
import { cliSignInStore } from "../src/credentials/cliSignIn.ts";
import { sealedStore } from "../src/credentials/sealed.ts";
import {
  CLAUDE_AUTH_CAPTURE_FILES,
  CLAUDE_LOGIN_CODE_FIELD,
  CLAUDE_SIGN_IN_DRIVER,
  MAX_CLAUDE_CODE_LENGTH,
  claudeAuthRunnerInput,
  extractClaudeAccountHint,
  extractClaudeAuthorizationUrl,
  makeClaudeCliAuth,
  normalizeClaudeLoginCode,
  parseClaudeLoginCode,
} from "../src/provider/cli/claudeAuth.ts";

const KEY = "a".repeat(64);
const INSTANCE_ID = ProviderInstanceId.make("claudeAgent");
const enc = new TextEncoder();

const memoryKv = () => {
  const map = new Map<string, unknown>();
  return {
    get: <T>(key: string) => map.get(key) as T | undefined,
    put: (key: string, value: unknown) => {
      map.set(key, value);
    },
    delete: (key: string) => map.delete(key),
  };
};

interface FakeRunner {
  readonly handle: AuthRunnerHandle;
  readonly writes: Array<string>;
  readonly callbacks: Array<string>;
  readonly stopped: { count: number };
  emitStdout(text: string): Promise<void>;
  emitStderr(text: string): Promise<void>;
  finish(result: AuthRunnerRunResult): void;
}

const makeFakeRunner = (key: string): FakeRunner => {
  const stdout = new ByteQueue(1024 * 1024, "wait");
  const stderr = new ByteQueue(1024 * 1024, "drop-oldest");
  const writes: Array<string> = [];
  const callbacks: Array<string> = [];
  const stopped = { count: 0 };
  let resolveResult!: (value: AuthRunnerRunResult) => void;
  let resolveExit!: (code: number) => void;
  const resultPromise = new Promise<AuthRunnerRunResult>((resolve) => {
    resolveResult = resolve;
  });
  const exit = new Promise<number>((resolve) => {
    resolveExit = resolve;
  });
  let done = false;
  const finish = (result: AuthRunnerRunResult) => {
    if (done) return;
    done = true;
    stdout.end();
    stderr.end();
    resolveExit(result.exitCode);
    resolveResult(result);
  };
  const handle: AuthRunnerHandle = {
    key,
    stdout,
    stderr,
    exit,
    async write(chunk) {
      writes.push(new TextDecoder().decode(chunk));
    },
    async closeStdin() {
      writes.push("<EOF>");
    },
    async forwardCallback(url) {
      callbacks.push(url);
      return { ok: true, status: 200 };
    },
    async signal() {
      finish({ exitCode: 143, files: {} });
    },
    async complete() {
      const result = await resultPromise;
      stopped.count++;
      return result;
    },
    async stop() {
      stopped.count++;
      finish({ exitCode: 129, files: {} });
    },
  };
  return {
    handle,
    writes,
    callbacks,
    stopped,
    emitStdout: (text) => stdout.offer(enc.encode(text)),
    emitStderr: (text) => stderr.offer(enc.encode(text)),
    finish,
  };
};

const waitUntil = async (predicate: () => boolean, timeoutMs = 2_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("claudeAuth pure helpers", () => {
  it("extracts validated Anthropic authorize URLs from claude auth login stdout", () => {
    expect(
      extractClaudeAuthorizationUrl(
        "Opening browser to sign in…\nIf the browser didn't open, visit:\nhttps://claude.ai/oauth/authorize?z-abc123_XYZ\nPaste code here if prompted > ",
      ),
    ).toBe("https://claude.ai/oauth/authorize?z-abc123_XYZ");
    expect(
      extractClaudeAuthorizationUrl("Visit https://claude.com/cai/oauth/authorize?code=true&client_id=abc&state=xyz."),
    ).toBe("https://claude.com/cai/oauth/authorize?code=true&client_id=abc&state=xyz");
    expect(extractClaudeAuthorizationUrl("http://claude.ai/oauth/authorize?z-insecure")).toBeUndefined();
    expect(extractClaudeAuthorizationUrl("https://evil.example/oauth/authorize?z-bad")).toBeUndefined();
  });

  it("normalizes pasted Claude login codes and platform callback URLs", () => {
    expect(normalizeClaudeLoginCode("  abc123#state456  ")).toBe("abc123#state456");
    expect(normalizeClaudeLoginCode("“abc123#state456”")).toBe("abc123#state456");
    expect(normalizeClaudeLoginCode("https://platform.claude.com/oauth/code/callback?code=mycode&state=mystate")).toBe(
      "mycode#mystate",
    );
    expect(normalizeClaudeLoginCode("https://evil.example/oauth/code/callback?code=a&state=b")).toBeUndefined();
    expect(normalizeClaudeLoginCode("line1\nline2")).toBeUndefined();
    expect(normalizeClaudeLoginCode("   ")).toBeUndefined();
  });

  it("names MAX_CLAUDE_CODE_LENGTH and its value when a pasted login code exceeds the limit (ADR-0049)", () => {
    const oversized = parseClaudeLoginCode("a".repeat(MAX_CLAUDE_CODE_LENGTH + 1));
    expect(oversized.ok).toBe(false);
    if (!oversized.ok) {
      expect(oversized.detail).toContain("MAX_CLAUDE_CODE_LENGTH");
      expect(oversized.detail).toContain(String(MAX_CLAUDE_CODE_LENGTH));
    }
  });

  it("extracts an optional non-secret email hint from stdout", () => {
    expect(extractClaudeAccountHint("Logged in as owner@example.com\n")).toBe("owner@example.com");
    expect(extractClaudeAccountHint("Login successful!\n")).toBeNull();
  });

  it("builds login and logout Auth runner inputs with CLAUDE_CONFIG_DIR inside the ephemeral home", () => {
    const login = claudeAuthRunnerInput("login", "proc-auth-1");
    expect(login.argv).toEqual([
      "/opt/t3flare/claude/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude",
      "auth",
      "login",
      "--claudeai",
    ]);
    expect(login.env.CLAUDE_CONFIG_DIR).toBe("/var/lib/t3flare/cli/proc-auth-1/claude");
    expect(login.env.HOME).toBe("/var/lib/t3flare/cli/proc-auth-1");
    expect(login.env.BROWSER).toBe("/usr/bin/true");
    expect(login.capture).toEqual({ files: CLAUDE_AUTH_CAPTURE_FILES });

    const logout = claudeAuthRunnerInput("logout", "proc-auth-2", { "claude/.credentials.json": "e30=" });
    expect(logout.argv.slice(-2)).toEqual(["auth", "logout"]);
    expect(logout.authFiles).toEqual({ "claude/.credentials.json": "e30=" });
  });
});

describe("makeClaudeCliAuth", () => {
  it("runs claude auth login in the Auth runner, seals opaque auth files, and refreshes the provider snapshot", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const kv = memoryKv();
    const store = cliSignInStore({ kv, sealed: sealedStore(kv, KEY) });
    const launches: Array<AuthRunnerRunInput> = [];
    const runners: Array<FakeRunner> = [];
    let changedCount = 0;
    let stoppedSessions = 0;

    const scope = Scope.makeUnsafe();
    try {
      const controller = await Effect.runPromise(
        makeClaudeCliAuth({
          instanceId: INSTANCE_ID,
          onChanged: Effect.sync(() => {
            changedCount++;
          }),
          cliSignIns: () => store,
          newKey: () => `proc-test-${launches.length + 1}`,
          startSession: async (input) => {
            launches.push(input);
            const runner = makeFakeRunner(input.key ?? "proc-test");
            runners.push(runner);
            return runner.handle;
          },
        }).pipe(Effect.provide(SecureRandom.layerWebCrypto), Scope.provide(scope)),
      );

      const states: Array<{ phase: string; url: string | null; interactionType: string | null }> = [];
      const subFiber = Effect.runFork(
        Stream.runForEach(controller.subscribe("client-1"), (state) =>
          Effect.sync(() => {
            states.push({
              phase: state.phase,
              url: state.authorizationUrl,
              interactionType: state.interaction?.type ?? null,
            });
          }),
        ),
      );

      const started = await Effect.runPromise(
        controller.start(
          "client-1",
          Effect.sync(() => {
            stoppedSessions++;
          }),
        ),
      );
      expect(started.phase).toBe("starting");
      expect(started.flowId).toBeTruthy();

      await waitUntil(() => runners.length === 1);
      expect(stoppedSessions).toBe(1);
      expect(launches[0]?.argv.slice(-3)).toEqual(["auth", "login", "--claudeai"]);

      const runner = runners[0]!;
      await runner.emitStdout(
        "Opening browser to sign in…\nIf the browser didn't open, visit:\nhttps://claude.ai/oauth/authorize?z-test-challenge\nPaste code here if prompted > ",
      );
      await waitUntil(() => states.some((s) => s.phase === "waiting"));
      expect(states.at(-1)).toEqual({
        phase: "waiting",
        url: "https://claude.ai/oauth/authorize?z-test-challenge",
        interactionType: "credentials",
      });

      const responded = await Effect.runPromise(
        controller.respond!("client-1", {
          instanceId: INSTANCE_ID,
          flowId: started.flowId!,
          interactionId: started.flowId!,
          response: { type: "credentials", values: { [CLAUDE_LOGIN_CODE_FIELD]: "my-code#my-state" } },
        }),
      );
      expect(responded.phase).toBe("verifying");
      expect(runner.writes).toEqual(["my-code#my-state\n", "<EOF>"]);

      await runner.emitStdout("Logged in as owner@example.com\n");
      const credsB64 = Buffer.from('{"claudeAiOauth":{"accessToken":"sk-ant-oat01-opaque"}}').toString("base64");
      const metaB64 = Buffer.from('{"oauthAccount":{"emailAddress":"owner@example.com"}}').toString("base64");
      runner.finish({
        exitCode: 0,
        files: {
          "claude/.credentials.json": credsB64,
          "claude/.claude.json": metaB64,
        },
      });

      await waitUntil(() => states.some((s) => s.phase === "succeeded"));
      expect(changedCount).toBe(1);
      expect(runner.stopped.count).toBeGreaterThanOrEqual(1);
      expect(store.status(CLAUDE_SIGN_IN_DRIVER, INSTANCE_ID)).toMatchObject({
        signedIn: true,
        fileCount: 2,
        accountHint: "owner@example.com",
        mode: "claudeai",
      });
      expect(await store.load(CLAUDE_SIGN_IN_DRIVER, INSTANCE_ID)).toEqual({
        files: {
          "claude/.credentials.json": credsB64,
          "claude/.claude.json": metaB64,
        },
      });

      // Logout runs `claude auth logout` in the Auth runner with the materialized auth files, then deletes the sealed bundle.
      const logoutPromise = Effect.runPromise(
        controller.logout(
          Effect.sync(() => {
            stoppedSessions++;
          }),
        ),
      );
      await waitUntil(() => runners.length === 2);
      expect(launches[1]?.argv.slice(-2)).toEqual(["auth", "logout"]);
      expect(launches[1]?.authFiles).toEqual({
        "claude/.credentials.json": credsB64,
        "claude/.claude.json": metaB64,
      });
      runners[1]!.finish({ exitCode: 0, files: {} });

      const loggedOut = await logoutPromise;
      expect(loggedOut.phase).toBe("idle");
      expect(stoppedSessions).toBe(2);
      expect(changedCount).toBe(2);
      expect(store.has(CLAUDE_SIGN_IN_DRIVER, INSTANCE_ID)).toBe(false);

      await Effect.runPromise(Fiber.interrupt(subFiber));
    } finally {
      await Effect.runPromise(Scope.close(scope, Effect.runSyncExit(Effect.void)));
    }
  });

  it("fails cleanly without sealing credentials when claude auth login exits non-zero, and still deletes locally if logout runner fails", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const kv = memoryKv();
    const store = cliSignInStore({ kv, sealed: sealedStore(kv, KEY) });
    const runners: Array<FakeRunner> = [];
    let failLogoutStart = false;

    const scope = Scope.makeUnsafe();
    try {
      const controller = await Effect.runPromise(
        makeClaudeCliAuth({
          instanceId: INSTANCE_ID,
          onChanged: Effect.void,
          cliSignIns: () => store,
          newKey: () => `proc-fail-${runners.length + 1}`,
          startSession: async (input) => {
            if (failLogoutStart) throw new Error("runner unavailable");
            const runner = makeFakeRunner(input.key ?? "proc-fail");
            runners.push(runner);
            return runner.handle;
          },
        }).pipe(Effect.provide(SecureRandom.layerWebCrypto), Scope.provide(scope)),
      );

      const states: Array<{ phase: string; message: string | null }> = [];
      const subFiber = Effect.runFork(
        Stream.runForEach(controller.subscribe("client-1"), (state) =>
          Effect.sync(() => {
            states.push({ phase: state.phase, message: state.message });
          }),
        ),
      );

      await Effect.runPromise(controller.start("client-1", Effect.void));
      await waitUntil(() => runners.length === 1);
      await runners[0]!.emitStderr("Couldn't log in: That code wasn't accepted.\n");
      runners[0]!.finish({ exitCode: 1, files: {} });

      await waitUntil(() => states.some((s) => s.phase === "failed"));
      expect(states.at(-1)?.message).toContain("did not accept that sign-in code");
      expect(store.has(CLAUDE_SIGN_IN_DRIVER, INSTANCE_ID)).toBe(false);

      // Even if a stored bundle exists and the Auth runner fails during logout, the local sealed entry is still removed.
      await store.save(CLAUDE_SIGN_IN_DRIVER, INSTANCE_ID, {
        files: { "claude/.credentials.json": Buffer.from("{}").toString("base64") },
      });
      failLogoutStart = true;
      await Effect.runPromise(controller.logout(Effect.void));
      expect(store.has(CLAUDE_SIGN_IN_DRIVER, INSTANCE_ID)).toBe(false);

      expect(controller.isLogoutPrompt?.("/logout", false)).toBe(true);
      expect(controller.isLogoutPrompt?.("/logout", true)).toBe(false);
      expect(controller.isLogoutPrompt?.("hello", false)).toBe(false);

      await Effect.runPromise(Fiber.interrupt(subFiber));
    } finally {
      await Effect.runPromise(Scope.close(scope, Effect.runSyncExit(Effect.void)));
    }
  });

  it("stops the Auth runner immediately if cancelled while startSession is still pending, and rejects complete()", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const kv = memoryKv();
    const store = cliSignInStore({ kv, sealed: sealedStore(kv, KEY) });
    let resolveStart: ((handle: AuthRunnerHandle) => void) | undefined;
    const delayedRunner = makeFakeRunner("proc-abort");

    const scope = Scope.makeUnsafe();
    try {
      const controller = await Effect.runPromise(
        makeClaudeCliAuth({
          instanceId: INSTANCE_ID,
          onChanged: Effect.void,
          cliSignIns: () => store,
          newKey: () => "proc-abort",
          startSession: () =>
            new Promise<AuthRunnerHandle>((resolve) => {
              resolveStart = resolve;
            }),
        }).pipe(Effect.provide(SecureRandom.layerWebCrypto), Scope.provide(scope)),
      );

      const started = await Effect.runPromise(controller.start("client-1", Effect.void));
      await waitUntil(() => resolveStart !== undefined);

      // Cancel while startSession is still pending, then resolve startSession: handle.stop() must run immediately.
      const cancelPromise = Effect.runPromise(controller.cancel("client-1", started.flowId!));
      resolveStart!(delayedRunner.handle);
      await cancelPromise;
      await waitUntil(() => delayedRunner.stopped.count >= 1);
      expect(delayedRunner.stopped.count).toBeGreaterThanOrEqual(1);

      const completeExit = await Effect.runPromiseExit(
        controller.complete!("client-1", {
          flowId: started.flowId!,
          callbackUrl: "http://127.0.0.1:12345/callback?code=a&state=b",
        }),
      );
      expect(completeExit._tag).toBe("Failure");
    } finally {
      await Effect.runPromise(Scope.close(scope, Effect.runSyncExit(Effect.void)));
    }
  });

  it("stops the Auth runner if logout times out mid-startSession and names AUTH_TIMEOUT_MS on sign-in expiration", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const kv = memoryKv();
    const store = cliSignInStore({ kv, sealed: sealedStore(kv, KEY) });
    await store.save(CLAUDE_SIGN_IN_DRIVER, INSTANCE_ID, {
      files: { "claude/.credentials.json": Buffer.from("{}").toString("base64") },
    });

    let resolveLogoutStart: ((handle: AuthRunnerHandle) => void) | undefined;
    const delayedLogoutRunner = makeFakeRunner("proc-logout-timeout");
    const loginRunner = makeFakeRunner("proc-login-timeout");

    const scope = Scope.makeUnsafe();
    try {
      const controller = await Effect.runPromise(
        makeClaudeCliAuth({
          instanceId: INSTANCE_ID,
          onChanged: Effect.void,
          cliSignIns: () => store,
          timeoutMs: 40,
          logoutTimeoutMs: 30,
          newKey: () => "proc-timeout",
          startSession: (input) =>
            input.argv.includes("logout")
              ? new Promise<AuthRunnerHandle>((resolve) => {
                  resolveLogoutStart = resolve;
                })
              : Promise.resolve(loginRunner.handle),
        }).pipe(Effect.provide(SecureRandom.layerWebCrypto), Scope.provide(scope)),
      );

      // Logout times out while startSession is still pending; once startSession resolves, acquireRelease stops it.
      const logoutDone = Effect.runPromise(controller.logout(Effect.void));
      await waitUntil(() => resolveLogoutStart !== undefined);
      await new Promise((resolve) => setTimeout(resolve, 60));
      resolveLogoutStart!(delayedLogoutRunner.handle);
      await logoutDone;
      await waitUntil(() => delayedLogoutRunner.stopped.count >= 1);
      expect(delayedLogoutRunner.stopped.count).toBeGreaterThanOrEqual(1);
      expect(store.has(CLAUDE_SIGN_IN_DRIVER, INSTANCE_ID)).toBe(false);

      // Sign-in expiration names AUTH_TIMEOUT_MS and its duration.
      const states: Array<{ phase: string; message: string | null }> = [];
      const subFiber = Effect.runFork(
        Stream.runForEach(controller.subscribe("client-1"), (state) =>
          Effect.sync(() => {
            states.push({ phase: state.phase, message: state.message });
          }),
        ),
      );
      await Effect.runPromise(controller.start("client-1", Effect.void));
      await waitUntil(() => states.some((s) => s.phase === "failed"));
      expect(states.at(-1)?.message).toContain("AUTH_TIMEOUT_MS");
      expect(states.at(-1)?.message).toContain("40 ms");
      await Effect.runPromise(Fiber.interrupt(subFiber));
    } finally {
      await Effect.runPromise(Scope.close(scope, Effect.runSyncExit(Effect.void)));
    }
  });
});
