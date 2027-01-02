// Antigravity CLI sign-in URL and callback SSRF/origin/port/state/issuer validation.
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderAuthState } from "@t3tools/contracts/providerSetup";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vitest";

import type { AuthRunnerHandle } from "../src/agents/authRunner.ts";
import { ByteQueue } from "../src/agents/processChannel.ts";
import type { CliSignInStore } from "../src/credentials/cliSignIn.ts";
import {
  ANTIGRAVITY_AUTH_BROWSER_MARKER,
  ANTIGRAVITY_LOGIN_CODE_FIELD,
  extractAntigravityBusinessAuthorizationUrl,
  extractAntigravityPersonalAuthorizationUrl,
  makeAntigravityCliAuth,
  parseAntigravityBusinessCallbackUrl,
  parseAntigravityLoginCode,
  parseAntigravityOAuthUrl,
} from "../src/provider/cli/antigravityAuth.ts";

const PERSONAL_AUTH_URL =
  "https://accounts.google.com/o/oauth2/auth?client_id=abc&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&scope=openid&state=state-personal-1";

const BUSINESS_AUTH_URL =
  "https://accounts.google.com/o/oauth2/auth?client_id=abc&redirect_uri=http%3A%2F%2Flocalhost%3A43210%2Fauth%2Fcallback&response_type=code&scope=openid&state=state-biz-1";

describe("antigravityAuth URL and callback validation", () => {
  it("parses valid oauth-personal and oauth-business authorization URLs and rejects wrong origins, modes, or privileged ports", () => {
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

    const businessIp =
      "https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=http%3A%2F%2F127.0.0.1%3A55123%2F&response_type=code&state=s2";
    expect(parseAntigravityOAuthUrl(businessIp, "oauth-business")?.redirectPort).toBe(55123);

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

  it("rejects oauth-personal codes with mismatched state or control characters", () => {
    const pending = parseAntigravityOAuthUrl(PERSONAL_AUTH_URL, "oauth-personal")!;
    expect(parseAntigravityLoginCode(pending, "  4/0A-valid_code.123~  ")).toEqual({
      ok: true,
      code: "4/0A-valid_code.123~",
    });
    expect(
      parseAntigravityLoginCode(
        pending,
        "https://antigravity.google/oauth-callback?code=4/0A-abc&state=state-personal-1",
      ).ok,
    ).toBe(true);
    expect(
      parseAntigravityLoginCode(pending, "https://antigravity.google/oauth-callback?code=abc&state=wrong").ok,
    ).toBe(false);
    expect(parseAntigravityLoginCode(pending, "abc\ndef").ok).toBe(false);
  });

  it("validates oauth-business callback URLs, rewrites localhost -> 127.0.0.1, and rejects spoofed hosts/ports/state/issuers", () => {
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
  });

  it("fails the flow and rolls back submitted when sending the code to stdin fails", async () => {
    const encoder = new TextEncoder();
    const stdout = new ByteQueue(1024 * 1024, "wait");
    const stderr = new ByteQueue(1024 * 1024, "drop-oldest");
    await stdout.offer(encoder.encode(`Open ${PERSONAL_AUTH_URL} and paste the code.\n`));
    let stopped = 0;
    let complete!: (result: { exitCode: number; files: Record<string, string> }) => void;
    const completed = new Promise<{ exitCode: number; files: Record<string, string> }>((resolve) => {
      complete = resolve;
    });
    const handle: AuthRunnerHandle = {
      key: "antigravity-test",
      stdout,
      stderr,
      exit: new Promise(() => undefined),
      write: async () => {
        throw new Error("stdin closed");
      },
      closeStdin: async () => {
        throw new Error("stdin closed");
      },
      forwardCallback: async () => ({ ok: false, error: "not supported" }),
      signal: async () => undefined,
      complete: () => completed,
      stop: async () => {
        stopped++;
        stdout.end();
        stderr.end();
        complete({ exitCode: 129, files: {} });
      },
    };
    const store = {
      available: true,
      save: async () => ({}) as never,
      load: async () => undefined,
      delete: () => false,
      has: () => false,
      status: () => ({}) as never,
      inspect: async () => ({}) as never,
      list: () => [],
    } as unknown as CliSignInStore;
    const instanceId = ProviderInstanceId.make("antigravity-test");
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const auth = yield* makeAntigravityCliAuth({
            instanceId,
            authMethod: "oauth-personal",
            onSignedIn: Effect.void,
            onSignedOut: Effect.void,
            cliSignIns: () => store,
            startSession: async () => handle,
            newKey: () => "key-1",
          });
          const owner = "owner-1";
          let latest: ProviderAuthState | undefined;
          yield* auth.controller.subscribe(owner).pipe(
            Stream.tap((state) =>
              Effect.sync(() => {
                latest = state;
              }),
            ),
            Stream.runDrain,
            Effect.forkScoped,
          );
          const started = yield* auth.controller.start(owner);
          for (let attempt = 0; attempt < 100 && latest?.phase !== "waiting"; attempt++)
            yield* Effect.sleep("5 millis");
          expect(latest?.phase).toBe("waiting");
          const flowId = started.flowId!;
          const failure = yield* Effect.exit(
            auth.controller.respond!(owner, {
              instanceId,
              flowId,
              interactionId: flowId,
              response: {
                type: "credentials",
                values: { [ANTIGRAVITY_LOGIN_CODE_FIELD]: "4/0A-valid_code.123~" },
              },
            }),
          );
          expect(Exit.isFailure(failure)).toBe(true);
          for (let attempt = 0; attempt < 100 && latest?.phase !== "failed"; attempt++) yield* Effect.sleep("5 millis");
          expect(latest?.phase).toBe("failed");
          expect(stopped).toBeGreaterThanOrEqual(1);
        }),
      ).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
    );
    expect(stderr.bytes).toBe(0);
  });
});
