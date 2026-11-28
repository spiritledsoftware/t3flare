// @effect-diagnostics globalDate:off globalTimers:off
// Unit tests for Antigravity CLI sign-in (`oauth-personal`, `oauth-business`) & sign-out via the Auth runner
// Container (ADR-0051, SPI-1464).
import { MAX_CALLBACK_URL_LENGTH } from "@t3flare/harness-registry";
import { IMAGE_NODE } from "@t3flare/sandbox-image/leakscan";
import type { AuthRunnerCallbackAnswer } from "@t3flare/workspace-client";
import { ProviderInstanceId, ProviderSetupError } from "@t3tools/contracts";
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
  ANTIGRAVITY_AUTH_BROWSER_MARKER,
  ANTIGRAVITY_AUTH_CAPTURE_FILES,
  ANTIGRAVITY_AUTH_SETTINGS_FILE,
  ANTIGRAVITY_AUTH_TOKEN_FILE,
  ANTIGRAVITY_BROWSER_HELPER,
  ANTIGRAVITY_EXECUTABLE,
  ANTIGRAVITY_LOGIN_CODE_FIELD,
  ANTIGRAVITY_SIGN_IN_DRIVER,
  MAX_ANTIGRAVITY_AUTH_URL_LENGTH,
  MAX_ANTIGRAVITY_CODE_LENGTH,
  MAX_RAW_CODE_LENGTH,
  MAX_STATE_LENGTH,
  antigravityAuthRunnerInput,
  extractAntigravityBusinessAuthorizationUrl,
  extractAntigravityPersonalAuthorizationUrl,
  makeAntigravityCliAuth,
  parseAntigravityBusinessCallbackUrl,
  parseAntigravityLoginCode,
  parseAntigravityOAuthUrl,
  validateAntigravityOAuthUrl,
} from "../src/provider/cli/antigravityAuth.ts";

const KEY = "b".repeat(64);
const INSTANCE_ID = ProviderInstanceId.make("antigravity");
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
  forwardResult: AuthRunnerCallbackAnswer;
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
  const runner: FakeRunner = {
    handle: {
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
        return runner.forwardResult;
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
    },
    writes,
    callbacks,
    stopped,
    forwardResult: { ok: true, status: 200 },
    emitStdout: (text) => stdout.offer(enc.encode(text)),
    emitStderr: (text) => stderr.offer(enc.encode(text)),
    finish,
  };
  return runner;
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

const PERSONAL_AUTH_URL =
  "https://accounts.google.com/o/oauth2/auth?client_id=abc&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&scope=openid&state=state-personal-1";

const BUSINESS_AUTH_URL =
  "https://accounts.google.com/o/oauth2/auth?client_id=abc&redirect_uri=http%3A%2F%2Flocalhost%3A43210%2Fauth%2Fcallback&response_type=code&scope=openid&state=state-biz-1";

describe("antigravityAuth pure helpers (SPI-1464)", () => {
  it("parses and validates oauth-personal and oauth-business Google authorization URLs (including agy 1.5.19 /o/oauth2/auth + localhost)", () => {
    const personal = parseAntigravityOAuthUrl(PERSONAL_AUTH_URL, "oauth-personal");
    expect(personal).toEqual({
      authorizationUrl: PERSONAL_AUTH_URL,
      redirectUri: "https://antigravity.google/oauth-callback",
      state: "state-personal-1",
    });
    expect(extractAntigravityPersonalAuthorizationUrl(`Visit this link:\n${PERSONAL_AUTH_URL}.\nPaste code: `)).toEqual(
      personal,
    );

    const business = parseAntigravityOAuthUrl(BUSINESS_AUTH_URL, "oauth-business");
    expect(business).toEqual({
      authorizationUrl: BUSINESS_AUTH_URL,
      redirectUri: "http://localhost:43210/auth/callback",
      state: "state-biz-1",
      redirectPort: 43210,
      redirectPathname: "/auth/callback",
    });
    expect(
      extractAntigravityBusinessAuthorizationUrl(
        `noise\n${ANTIGRAVITY_AUTH_BROWSER_MARKER}${JSON.stringify(BUSINESS_AUTH_URL)}\n`,
      ),
    ).toEqual(business);

    // Also accepts 127.0.0.1 and /o/oauth2/v2/auth for oauth-business.
    const businessIp =
      "https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=http%3A%2F%2F127.0.0.1%3A55123%2F&response_type=code&state=s2";
    expect(parseAntigravityOAuthUrl(businessIp, "oauth-business")?.redirectPort).toBe(55123);

    // Rejects wrong origins, privileged ports, fragments, and mismatched redirect_uri.
    expect(
      parseAntigravityOAuthUrl(
        "https://evil.example/o/oauth2/auth?response_type=code&state=s&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback",
        "oauth-personal",
      ),
    ).toBeUndefined();
    expect(parseAntigravityOAuthUrl(BUSINESS_AUTH_URL, "oauth-personal")).toBeUndefined();
    expect(parseAntigravityOAuthUrl(PERSONAL_AUTH_URL, "oauth-business")).toBeUndefined();
    expect(
      parseAntigravityOAuthUrl(
        "https://accounts.google.com/o/oauth2/auth?redirect_uri=http%3A%2F%2Flocalhost%3A80%2Fauth%2Fcallback&response_type=code&state=s",
        "oauth-business",
      ),
    ).toBeUndefined();
  });

  it("validates oauth-personal pasted codes and names MAX_ANTIGRAVITY_CODE_LENGTH when exceeded (ADR-0049)", () => {
    const pending = parseAntigravityOAuthUrl(PERSONAL_AUTH_URL, "oauth-personal")!;
    expect(parseAntigravityLoginCode(pending, "  4/0A-valid_code.123~  ")).toEqual({
      ok: true,
      code: "4/0A-valid_code.123~",
    });
    expect(
      parseAntigravityLoginCode(
        pending,
        `https://antigravity.google/oauth-callback?code=4/0A-abc&state=state-personal-1`,
      ),
    ).toEqual({
      ok: true,
      code: "https://antigravity.google/oauth-callback?code=4/0A-abc&state=state-personal-1",
    });
    // State mismatch rejected
    expect(
      parseAntigravityLoginCode(pending, "https://antigravity.google/oauth-callback?code=abc&state=wrong").ok,
    ).toBe(false);
    // Control chars rejected
    expect(parseAntigravityLoginCode(pending, "abc\ndef").ok).toBe(false);
    // Oversized names constant and value (ADR-0049)
    const oversized = parseAntigravityLoginCode(pending, "a".repeat(MAX_ANTIGRAVITY_CODE_LENGTH + 1));
    expect(oversized.ok).toBe(false);
    if (!oversized.ok) {
      expect(oversized.detail).toContain("MAX_ANTIGRAVITY_CODE_LENGTH");
      expect(oversized.detail).toContain(String(MAX_ANTIGRAVITY_CODE_LENGTH));
    }
    const oversizedRaw = parseAntigravityLoginCode(pending, "a".repeat(MAX_RAW_CODE_LENGTH + 1));
    expect(oversizedRaw.ok).toBe(false);
    if (!oversizedRaw.ok) {
      expect(oversizedRaw.detail).toContain("MAX_RAW_CODE_LENGTH");
      expect(oversizedRaw.detail).toContain(String(MAX_RAW_CODE_LENGTH));
    }
    const oversizedAuthUrl = validateAntigravityOAuthUrl(
      `${PERSONAL_AUTH_URL}&pad=${"a".repeat(MAX_ANTIGRAVITY_AUTH_URL_LENGTH)}`,
      "oauth-personal",
    );
    expect(oversizedAuthUrl.ok).toBe(false);
    if (!oversizedAuthUrl.ok) {
      expect(oversizedAuthUrl.detail).toContain("MAX_ANTIGRAVITY_AUTH_URL_LENGTH");
      expect(oversizedAuthUrl.detail).toContain(String(MAX_ANTIGRAVITY_AUTH_URL_LENGTH));
    }
    const oversizedState = validateAntigravityOAuthUrl(
      `https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=${"s".repeat(MAX_STATE_LENGTH + 1)}`,
      "oauth-personal",
    );
    expect(oversizedState.ok).toBe(false);
    if (!oversizedState.ok) {
      expect(oversizedState.detail).toContain("MAX_STATE_LENGTH");
      expect(oversizedState.detail).toContain(String(MAX_STATE_LENGTH));
    }
  });

  it("validates oauth-business callback URLs, rewrites localhost -> 127.0.0.1, and names MAX_CALLBACK_URL_LENGTH", () => {
    const pending = parseAntigravityOAuthUrl(BUSINESS_AUTH_URL, "oauth-business")!;
    expect(
      parseAntigravityBusinessCallbackUrl(
        pending,
        "http://localhost:43210/auth/callback?state=state-biz-1&code=4/0AbizCode&iss=https%3A%2F%2Faccounts.google.com",
      ),
    ).toEqual({
      ok: true,
      forwardUrl:
        "http://127.0.0.1:43210/auth/callback?state=state-biz-1&code=4/0AbizCode&iss=https%3A%2F%2Faccounts.google.com",
    });
    expect(
      parseAntigravityBusinessCallbackUrl(
        pending,
        "http://127.0.0.1:43210/auth/callback?state=state-biz-1&error=access_denied",
      ),
    ).toEqual({
      ok: true,
      forwardUrl: "http://127.0.0.1:43210/auth/callback?state=state-biz-1&error=access_denied",
    });
    // Reject wrong host, wrong port, wrong path, wrong state, fragment, userinfo, or bad issuer
    for (const bad of [
      "http://evil.example:43210/auth/callback?state=state-biz-1&code=abc",
      "http://localhost:43211/auth/callback?state=state-biz-1&code=abc",
      "http://localhost:43210/other?state=state-biz-1&code=abc",
      "http://localhost:43210/auth/callback?state=wrong&code=abc",
      "http://localhost:43210/auth/callback?state=state-biz-1&code=abc#frag",
      "http://user:pass@localhost:43210/auth/callback?state=state-biz-1&code=abc",
      "http://localhost:43210/auth/callback?state=state-biz-1&code=abc&iss=https://evil.example",
    ]) {
      expect(parseAntigravityBusinessCallbackUrl(pending, bad).ok, bad).toBe(false);
    }
    const oversized = parseAntigravityBusinessCallbackUrl(
      pending,
      `http://localhost:43210/auth/callback?state=state-biz-1&code=${"a".repeat(MAX_CALLBACK_URL_LENGTH)}`,
    );
    expect(oversized.ok).toBe(false);
    if (!oversized.ok) {
      expect(oversized.detail).toContain("MAX_CALLBACK_URL_LENGTH");
      expect(oversized.detail).toContain(String(MAX_CALLBACK_URL_LENGTH));
    }
  });

  it("builds exact Auth runner inputs for login-personal, login-business, logout, and refresh", () => {
    const personal = antigravityAuthRunnerInput({ action: "login-personal", key: "proc-ag-p" });
    expect(personal.argv.slice(0, 6)).toEqual([
      "/usr/bin/env",
      "-u",
      "DISPLAY",
      "-u",
      "WAYLAND_DISPLAY",
      ANTIGRAVITY_EXECUTABLE,
    ]);
    expect(personal.argv.at(-1)).toBe("--login");
    expect(personal.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("1");
    expect(personal.env.SSH_CONNECTION).toBeTruthy();
    expect(personal.env.DISPLAY).toBeUndefined();
    expect(personal.capture).toEqual({ files: ANTIGRAVITY_AUTH_CAPTURE_FILES });
    expect(personal.authFiles?.[ANTIGRAVITY_AUTH_SETTINGS_FILE]).toBeTruthy();

    const business = antigravityAuthRunnerInput({
      action: "login-business",
      key: "proc-ag-b",
      gcpProject: "my-gcp-proj",
      gcpLocation: "us-central1",
    });
    expect(business.argv[0]).toBe(IMAGE_NODE);
    expect(business.argv[1]).toBe("-e");
    expect(business.argv[3]).toBe(ANTIGRAVITY_EXECUTABLE);
    expect(business.env.DISPLAY).toBe(":99");
    expect(business.env.BROWSER).toBe(ANTIGRAVITY_BROWSER_HELPER);
    expect(business.env.T3FLARE_ANTIGRAVITY_BROWSER_FILE).toBe("/var/lib/t3flare/cli/proc-ag-b/browser-url.txt");
    expect(business.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("1");
    expect(business.capture).toEqual({ files: ANTIGRAVITY_AUTH_CAPTURE_FILES });
    const bizSettings = JSON.parse(atob(business.authFiles![ANTIGRAVITY_AUTH_SETTINGS_FILE]!));
    expect(bizSettings).toEqual({
      auth: { type: "oauth-business" },
      gcp: { project: "my-gcp-proj", location: "us-central1" },
    });

    const logout = antigravityAuthRunnerInput({
      action: "logout",
      key: "proc-ag-l",
      authMethod: "oauth-personal",
      authFiles: { [ANTIGRAVITY_AUTH_TOKEN_FILE]: btoa('{"token":{}}') },
    });
    expect(logout.argv.slice(0, 6)).toEqual([
      "/usr/bin/env",
      "-u",
      "DISPLAY",
      "-u",
      "WAYLAND_DISPLAY",
      ANTIGRAVITY_EXECUTABLE,
    ]);
    expect(logout.authFiles?.[ANTIGRAVITY_AUTH_TOKEN_FILE]).toBe(btoa('{"token":{}}'));
    expect(logout.authFiles?.[ANTIGRAVITY_AUTH_SETTINGS_FILE]).toBeTruthy();
  });
});

describe("makeAntigravityCliAuth (SPI-1464)", () => {
  it("runs oauth-personal sign-in via Auth runner, seals opaque token, and calls onSignedIn", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const kv = memoryKv();
    const store = cliSignInStore({ kv, sealed: sealedStore(kv, KEY) });
    const launches: Array<AuthRunnerRunInput> = [];
    const runners: Array<FakeRunner> = [];
    let signedInCount = 0;
    let stoppedSessions = 0;

    const scope = Scope.makeUnsafe();
    try {
      const auth = await Effect.runPromise(
        makeAntigravityCliAuth({
          instanceId: INSTANCE_ID,
          authMethod: "oauth-personal",
          onSignedIn: Effect.sync(() => {
            signedInCount++;
          }),
          onSignedOut: Effect.void,
          cliSignIns: () => store,
          newKey: () => `proc-ag-${launches.length + 1}`,
          startSession: async (input) => {
            launches.push(input);
            const runner = makeFakeRunner(input.key ?? "proc-ag");
            runners.push(runner);
            return runner.handle;
          },
        }).pipe(Effect.provide(SecureRandom.layerWebCrypto), Scope.provide(scope)),
      );

      const states: Array<{ phase: string; url: string | null; interactionType: string | null }> = [];
      const subFiber = Effect.runFork(
        Stream.runForEach(auth.controller.subscribe("client-1"), (state) =>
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
        auth.controller.start(
          "client-1",
          Effect.sync(() => {
            stoppedSessions++;
          }),
        ),
      );
      expect(started.phase).toBe("starting");
      await waitUntil(() => runners.length === 1);
      expect(stoppedSessions).toBe(1);

      const runner = runners[0]!;
      await runner.emitStdout(`Open this URL:\n${PERSONAL_AUTH_URL}\nEnter code: `);
      await waitUntil(() => states.some((s) => s.phase === "waiting"));
      expect(states.at(-1)).toEqual({
        phase: "waiting",
        url: PERSONAL_AUTH_URL,
        interactionType: "credentials",
      });

      // Personal mode rejects `complete`.
      const completeErr = await Effect.runPromise(
        Effect.flip(
          auth.controller.complete!("client-1", {
            flowId: started.flowId!,
            callbackUrl: "http://localhost:43210/auth/callback?code=x&state=y",
          }),
        ),
      );
      expect(completeErr.detail).toMatch(/code paste field/i);

      await Effect.runPromise(
        auth.controller.respond!("client-1", {
          instanceId: INSTANCE_ID,
          flowId: started.flowId!,
          interactionId: started.flowId!,
          response: { type: "credentials", values: { [ANTIGRAVITY_LOGIN_CODE_FIELD]: "4/0A-personal-code" } },
        }),
      );
      expect(runner.writes).toEqual(["4/0A-personal-code\n", "<EOF>"]);

      const tokenB64 = btoa('{"token":{"access_token":"opaque"}}');
      runner.finish({ exitCode: 0, files: { [ANTIGRAVITY_AUTH_TOKEN_FILE]: tokenB64 } });

      await waitUntil(() => states.some((s) => s.phase === "succeeded"));
      expect(signedInCount).toBe(1);
      expect(store.has(ANTIGRAVITY_SIGN_IN_DRIVER, INSTANCE_ID)).toBe(true);
      expect(store.status(ANTIGRAVITY_SIGN_IN_DRIVER, INSTANCE_ID).mode).toBe("oauth-personal");
      expect((await store.load(ANTIGRAVITY_SIGN_IN_DRIVER, INSTANCE_ID))?.files).toEqual({
        [ANTIGRAVITY_AUTH_TOKEN_FILE]: tokenB64,
      });

      await Effect.runPromise(Fiber.interrupt(subFiber));
    } finally {
      await Effect.runPromise(Scope.close(scope, Effect.exit(Effect.void) as never));
    }
  });

  it("runs oauth-business sign-in via xdg-open bridge, forwards rewritten 127.0.0.1 callback, and seals token", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const kv = memoryKv();
    const store = cliSignInStore({ kv, sealed: sealedStore(kv, KEY) });
    const runners: Array<FakeRunner> = [];
    let signedInCount = 0;

    const scope = Scope.makeUnsafe();
    try {
      const auth = await Effect.runPromise(
        makeAntigravityCliAuth({
          instanceId: INSTANCE_ID,
          authMethod: "oauth-business",
          gcpProject: "ent-proj",
          gcpLocation: "us-central1",
          onSignedIn: Effect.sync(() => {
            signedInCount++;
          }),
          onSignedOut: Effect.void,
          cliSignIns: () => store,
          newKey: () => `proc-ag-biz-${runners.length + 1}`,
          startSession: async (input) => {
            const runner = makeFakeRunner(input.key ?? "proc-ag-biz");
            runners.push(runner);
            return runner.handle;
          },
        }).pipe(Effect.provide(SecureRandom.layerWebCrypto), Scope.provide(scope)),
      );

      const states: Array<{ phase: string; url: string | null; interactionType: string | null }> = [];
      const subFiber = Effect.runFork(
        Stream.runForEach(auth.controller.subscribe("client-1"), (state) =>
          Effect.sync(() => {
            states.push({
              phase: state.phase,
              url: state.authorizationUrl,
              interactionType: state.interaction?.type ?? null,
            });
          }),
        ),
      );

      const started = await Effect.runPromise(auth.controller.start("client-1"));
      await waitUntil(() => runners.length === 1);
      const runner = runners[0]!;

      // Expect initialize JSON-RPC request on stdin
      await waitUntil(() => runner.writes.some((w) => w.includes('"method":"initialize"')));
      await runner.emitStdout('{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}\n');

      // Expect authenticate({ methodId: "oauth-business" }) on stdin
      await waitUntil(() => runner.writes.some((w) => w.includes('"method":"authenticate"')));
      // Bridge emits captured xdg-open URL on stderr
      await runner.emitStderr(`${ANTIGRAVITY_AUTH_BROWSER_MARKER}${JSON.stringify(BUSINESS_AUTH_URL)}\n`);

      await waitUntil(() => states.some((s) => s.phase === "waiting"));
      expect(states.at(-1)).toEqual({
        phase: "waiting",
        url: BUSINESS_AUTH_URL,
        interactionType: "browser",
      });

      // Owner pastes http://localhost:43210/auth/callback?... -> rewritten to 127.0.0.1 for AuthRunner.forwardCallback
      await Effect.runPromise(
        auth.controller.complete!("client-1", {
          flowId: started.flowId!,
          callbackUrl: "http://localhost:43210/auth/callback?state=state-biz-1&code=4/0AbizCode",
        }),
      );
      expect(runner.callbacks).toEqual(["http://127.0.0.1:43210/auth/callback?state=state-biz-1&code=4/0AbizCode"]);

      // agy finishes authenticate -> bridge closes stdin -> exits 0 with captured token file
      await runner.emitStdout('{"jsonrpc":"2.0","id":2,"result":{}}\n');
      await waitUntil(() => runner.writes.includes("<EOF>"));
      const tokenB64 = btoa('{"token":{"access_token":"biz-opaque"}}');
      runner.finish({ exitCode: 0, files: { [ANTIGRAVITY_AUTH_TOKEN_FILE]: tokenB64 } });

      await waitUntil(() => states.some((s) => s.phase === "succeeded"));
      expect(signedInCount).toBe(1);
      expect(store.status(ANTIGRAVITY_SIGN_IN_DRIVER, INSTANCE_ID).mode).toBe("oauth-business");
      expect((await store.load(ANTIGRAVITY_SIGN_IN_DRIVER, INSTANCE_ID))?.files).toEqual({
        [ANTIGRAVITY_AUTH_TOKEN_FILE]: tokenB64,
      });

      await Effect.runPromise(Fiber.interrupt(subFiber));
    } finally {
      await Effect.runPromise(Scope.close(scope, Effect.exit(Effect.void) as never));
    }
  });

  it("always deletes sealed credentials on logout even if the Auth runner fails (offline)", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const kv = memoryKv();
    const store = cliSignInStore({ kv, sealed: sealedStore(kv, KEY) });
    await store.save(
      ANTIGRAVITY_SIGN_IN_DRIVER,
      INSTANCE_ID,
      { files: { [ANTIGRAVITY_AUTH_TOKEN_FILE]: btoa('{"token":{}}') } },
      { mode: "oauth-personal" },
    );

    let signedOutCount = 0;
    const scope = Scope.makeUnsafe();
    try {
      const auth = await Effect.runPromise(
        makeAntigravityCliAuth({
          instanceId: INSTANCE_ID,
          authMethod: "oauth-personal",
          onSignedIn: Effect.void,
          onSignedOut: Effect.sync(() => {
            signedOutCount++;
          }),
          cliSignIns: () => store,
          startSession: async () => {
            throw new Error("network offline");
          },
        }).pipe(Effect.provide(SecureRandom.layerWebCrypto), Scope.provide(scope)),
      );

      await Effect.runPromise(auth.controller.logout(Effect.void));
      expect(store.has(ANTIGRAVITY_SIGN_IN_DRIVER, INSTANCE_ID)).toBe(false);
      expect(signedOutCount).toBe(1);
      expect(auth.controller.isLogoutPrompt?.("/logout", false)).toBe(true);
      expect(auth.controller.isLogoutPrompt?.("/logout", true)).toBe(false);
    } finally {
      await Effect.runPromise(Scope.close(scope, Effect.exit(Effect.void) as never));
    }
  });

  it("runs ACP initialize + logout in the Auth runner when online and cleans up on cancel", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const kv = memoryKv();
    const store = cliSignInStore({ kv, sealed: sealedStore(kv, KEY) });
    await store.save(
      ANTIGRAVITY_SIGN_IN_DRIVER,
      INSTANCE_ID,
      { files: { [ANTIGRAVITY_AUTH_TOKEN_FILE]: btoa('{"token":{}}') } },
      { mode: "oauth-personal" },
    );
    const runners: Array<FakeRunner> = [];
    const scope = Scope.makeUnsafe();
    try {
      const auth = await Effect.runPromise(
        makeAntigravityCliAuth({
          instanceId: INSTANCE_ID,
          authMethod: "oauth-personal",
          onSignedIn: Effect.void,
          onSignedOut: Effect.void,
          cliSignIns: () => store,
          startSession: async (input) => {
            const runner = makeFakeRunner(input.key ?? "proc-ag-l");
            runners.push(runner);
            return runner.handle;
          },
        }).pipe(Effect.provide(SecureRandom.layerWebCrypto), Scope.provide(scope)),
      );

      // Logout sends ACP initialize + logout
      const logoutPromise = Effect.runPromise(auth.controller.logout(Effect.void));
      await waitUntil(() => runners.length === 1);
      const logoutRunner = runners[0]!;
      await waitUntil(() => logoutRunner.writes.some((w) => w.includes('"method":"initialize"')));
      await logoutRunner.emitStdout('{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}\n');
      await waitUntil(() => logoutRunner.writes.some((w) => w.includes('"method":"logout"')));
      await logoutRunner.emitStdout('{"jsonrpc":"2.0","id":2,"result":{}}\n');
      await logoutPromise;
      expect(store.has(ANTIGRAVITY_SIGN_IN_DRIVER, INSTANCE_ID)).toBe(false);
      expect(logoutRunner.stopped.count).toBeGreaterThanOrEqual(1);

      // Cancel destroys the Auth runner Container
      const started = await Effect.runPromise(auth.controller.start("client-1"));
      await waitUntil(() => runners.length === 2);
      const loginRunner = runners[1]!;
      const cancelled = await Effect.runPromise(auth.controller.cancel("client-1", started.flowId!));
      expect(cancelled.phase).toBe("cancelled");
      expect(loginRunner.stopped.count).toBeGreaterThanOrEqual(1);
    } finally {
      await Effect.runPromise(Scope.close(scope, Effect.exit(Effect.void) as never));
    }
  });

  it("stops activeFlow and allows immediate restart when oauth-business forwardCallback rejects", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const kv = memoryKv();
    const store = cliSignInStore({ kv, sealed: sealedStore(kv, KEY) });
    const runners: Array<FakeRunner> = [];
    const scope = Scope.makeUnsafe();
    try {
      const auth = await Effect.runPromise(
        makeAntigravityCliAuth({
          instanceId: INSTANCE_ID,
          authMethod: "oauth-business",
          gcpProject: "ent-proj",
          gcpLocation: "us-central1",
          onSignedIn: Effect.void,
          onSignedOut: Effect.void,
          cliSignIns: () => store,
          newKey: () => `proc-ag-rej-${runners.length + 1}`,
          startSession: async (input) => {
            const runner = makeFakeRunner(input.key ?? "proc-ag-rej");
            runners.push(runner);
            return {
              ...runner.handle,
              forwardCallback: async () => {
                throw new Error("boom");
              },
            };
          },
        }).pipe(Effect.provide(SecureRandom.layerWebCrypto), Scope.provide(scope)),
      );

      const states: Array<string> = [];
      const subFiber = Effect.runFork(
        Stream.runForEach(auth.controller.subscribe("client-1"), (state) =>
          Effect.sync(() => {
            states.push(state.phase);
          }),
        ),
      );

      const started = await Effect.runPromise(auth.controller.start("client-1"));
      await waitUntil(() => runners.length === 1);
      const runner = runners[0]!;
      await waitUntil(() => runner.writes.some((w) => w.includes('"method":"initialize"')));
      await runner.emitStdout('{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}\n');
      await waitUntil(() => runner.writes.some((w) => w.includes('"method":"authenticate"')));
      await runner.emitStderr(`${ANTIGRAVITY_AUTH_BROWSER_MARKER}${JSON.stringify(BUSINESS_AUTH_URL)}\n`);
      await waitUntil(() => states.includes("waiting"));

      const err = await Effect.runPromise(
        Effect.flip(
          auth.controller.complete!("client-1", {
            flowId: started.flowId!,
            callbackUrl: "http://localhost:43210/auth/callback?state=state-biz-1&code=4/0AbizCode",
          }),
        ),
      );
      expect(err).toBeInstanceOf(ProviderSetupError);
      expect(err.detail).toContain("Could not deliver the sign-in response");
      await waitUntil(() => states.at(-1) === "failed");
      expect(runner.stopped.count).toBeGreaterThanOrEqual(1);

      // Flow is not stranded: starting a new flow immediately succeeds.
      const restarted = await Effect.runPromise(auth.controller.start("client-1"));
      expect(restarted.phase).toBe("starting");
      expect(restarted.flowId).not.toBe(started.flowId);
      await Effect.runPromise(auth.controller.cancel("client-1", restarted.flowId!));

      await Effect.runPromise(Fiber.interrupt(subFiber));
    } finally {
      await Effect.runPromise(Scope.close(scope, Effect.exit(Effect.void) as never));
    }
  });

  it("fails oauth-business promptly instead of hanging when handle.stdout throws mid-sign-in", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const kv = memoryKv();
    const store = cliSignInStore({ kv, sealed: sealedStore(kv, KEY) });
    const stopped = { count: 0 };
    const scope = Scope.makeUnsafe();
    try {
      const auth = await Effect.runPromise(
        makeAntigravityCliAuth({
          instanceId: INSTANCE_ID,
          authMethod: "oauth-business",
          gcpProject: "ent-proj",
          gcpLocation: "us-central1",
          timeoutMs: 30_000,
          onSignedIn: Effect.void,
          onSignedOut: Effect.void,
          cliSignIns: () => store,
          startSession: async (input) => {
            const stderr = new ByteQueue(64 * 1024, "drop-oldest");
            const failingStdout: AsyncIterable<Uint8Array> = {
              async *[Symbol.asyncIterator]() {
                yield enc.encode('{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}\n');
                throw new Error("transport reset");
              },
            };
            return {
              key: input.key ?? "proc-ag-err",
              stdout: failingStdout as unknown as ByteQueue,
              stderr,
              exit: new Promise<number>(() => undefined),
              async write() {},
              async closeStdin() {},
              async forwardCallback() {
                return { ok: true, status: 200 };
              },
              async signal() {},
              async complete() {
                return new Promise<AuthRunnerRunResult>(() => undefined);
              },
              async stop() {
                stopped.count++;
                stderr.end();
              },
            };
          },
        }).pipe(Effect.provide(SecureRandom.layerWebCrypto), Scope.provide(scope)),
      );

      const states: Array<{ phase: string; message: string | null }> = [];
      const subFiber = Effect.runFork(
        Stream.runForEach(auth.controller.subscribe("client-1"), (state) =>
          Effect.sync(() => {
            states.push({ phase: state.phase, message: state.message });
          }),
        ),
      );

      await Effect.runPromise(auth.controller.start("client-1"));
      await waitUntil(() => states.some((s) => s.phase === "failed"), 1_500);
      expect(states.at(-1)?.phase).toBe("failed");
      expect(states.at(-1)?.message).toContain("transport reset");
      expect(stopped.count).toBeGreaterThanOrEqual(1);

      await Effect.runPromise(Fiber.interrupt(subFiber));
    } finally {
      await Effect.runPromise(Scope.close(scope, Effect.exit(Effect.void) as never));
    }
  });

  it("deletes sealed local credentials and notifies onSignedOut even when stopSessions fails during logout", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const kv = memoryKv();
    const store = cliSignInStore({ kv, sealed: sealedStore(kv, KEY) });
    await store.save(
      ANTIGRAVITY_SIGN_IN_DRIVER,
      INSTANCE_ID,
      { files: { [ANTIGRAVITY_AUTH_TOKEN_FILE]: btoa('{"token":{}}') } },
      { mode: "oauth-personal" },
    );
    let signedOutCount = 0;
    const scope = Scope.makeUnsafe();
    try {
      const auth = await Effect.runPromise(
        makeAntigravityCliAuth({
          instanceId: INSTANCE_ID,
          authMethod: "oauth-personal",
          onSignedIn: Effect.void,
          onSignedOut: Effect.sync(() => {
            signedOutCount++;
          }),
          cliSignIns: () => store,
          startSession: async () => {
            throw new Error("should not be reached");
          },
        }).pipe(Effect.provide(SecureRandom.layerWebCrypto), Scope.provide(scope)),
      );

      const err = await Effect.runPromise(
        Effect.flip(
          auth.controller.logout(
            Effect.fail(
              new ProviderSetupError({
                instanceId: INSTANCE_ID,
                operation: "logout",
                detail: "session stop failed",
              }),
            ),
          ),
        ),
      );
      expect(err).toBeInstanceOf(ProviderSetupError);
      expect(store.has(ANTIGRAVITY_SIGN_IN_DRIVER, INSTANCE_ID)).toBe(false);
      expect(signedOutCount).toBe(1);
    } finally {
      await Effect.runPromise(Scope.close(scope, Effect.exit(Effect.void) as never));
    }
  });
});
