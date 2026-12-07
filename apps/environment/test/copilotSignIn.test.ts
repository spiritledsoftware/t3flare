// GitHub Copilot sign-in security & classification boundaries: verification_uri / user_code validation,
// proxy-ep SSRF host pinning to githubcopilot.com, poll-interval floor & slow_down, revocation vs rate-limit
// classification without leaking secrets or untrusted body strings, and retry-after / x-ratelimit-reset parsing.
import { copilotBaseUrl } from "@t3flare/models/copilotOAuth";
import { describe, expect, it } from "vitest";

import {
  type PendingCopilotSignIn,
  pollCopilotSignIn,
  refreshCopilot,
  startCopilotSignIn,
} from "../src/credentials/copilot.ts";
import type { SignInCredential, SignInResult } from "../src/credentials/signIn.ts";
import { type FakeCopilot, fakeGitHubCopilot } from "./fixtures/fakeGitHubCopilot.ts";

const setup = (options: Parameters<typeof fakeGitHubCopilot>[0] = {}) => {
  let clock = Date.UTC(2026, 10, 16, 12, 0);
  const now = () => clock;
  const github = fakeGitHubCopilot(options, now);
  return { github, vendor: { fetch: github.fetch, now }, now, advance: (ms: number) => void (clock += ms) };
};

const clean = (github: FakeCopilot, answer: unknown) => {
  const text = JSON.stringify(answer);
  for (const secret of github.secrets()) expect(text).not.toContain(secret);
};

const waitingOf = (result: SignInResult): PendingCopilotSignIn => {
  if (result.ok || result.waiting === undefined) throw new Error(`not waiting: ${JSON.stringify(result)}`);
  return result.waiting as PendingCopilotSignIn;
};

const signedIn = async (context: ReturnType<typeof setup>) => {
  const { pending, device } = await startCopilotSignIn(context.vendor);
  context.github.approve(device.userCode);
  context.advance(5_000);
  return pollCopilotSignIn(context.vendor, pending);
};

describe("GitHub Copilot sign-in security & classification", () => {
  it("refuses device answers with non-GitHub/non-https verification_uri or unsafe user_code", async () => {
    for (const deviceAnswer of [
      { verification_uri: "https://github.example/login/device" },
      { verification_uri: "http://github.com/login/device" },
      { user_code: "<b>AB</b>" },
      { user_code: "abcd-1234" },
    ]) {
      const { vendor } = setup({ deviceAnswer });
      await expect(startCopilotSignIn(vendor), JSON.stringify(deviceAnswer)).rejects.toThrow(/not usable/);
    }
  });

  it("pins Copilot token proxy-ep strictly to https subdomains of githubcopilot.com", async () => {
    const context = setup({ proxyHost: "proxy.githubcopilot.com.evil.example" });
    expect(await signedIn(context)).toMatchObject({ ok: false, spent: true });

    for (const host of [
      "proxy.evilgithubcopilot.com",
      "evil.example/https://api.githubcopilot.com",
      "evil.example/x.githubcopilot.com",
      "api.githubcopilot.com:8443",
      "githubcopilot.com",
    ]) {
      expect(copilotBaseUrl(`tid=1;proxy-ep=${host};`), host).toBeUndefined();
    }
    expect(copilotBaseUrl("tid=1;proxy-ep=proxy.business.githubcopilot.com;")).toBe(
      "https://api.business.githubcopilot.com",
    );
  });

  it("floors poll intervals at 1s and applies slow_down interval or +5s", async () => {
    const fast = setup({ deviceAnswer: { interval: 0.2 }, slowDown: { interval: 0.5 } });
    const started = await startCopilotSignIn(fast.vendor);
    expect(started.pending.intervalMs).toBe(1_000);
    fast.advance(1_000);
    expect(waitingOf(await pollCopilotSignIn(fast.vendor, started.pending)).intervalMs).toBe(1_000);

    const slow = setup({ slowDown: { interval: 12 } });
    const { pending } = await startCopilotSignIn(slow.vendor);
    slow.advance(5_000);
    const slowed = waitingOf(await pollCopilotSignIn(slow.vendor, pending));
    expect(slowed.intervalMs).toBe(12_000);
    slow.github.options.slowDown = {};
    slow.advance(12_000);
    expect(waitingOf(await pollCopilotSignIn(slow.vendor, slowed)).intervalMs).toBe(17_000);
  });

  it("distinguishes permanent revocations from secondary rate limits / edge pages without leaking body text or secrets", async () => {
    const credential = async () => {
      const context = setup();
      const result = await signedIn(context);
      if (!result.ok) throw new Error("not signed in");
      return { context, credential: result.credential as SignInCredential };
    };
    const cases: ReadonlyArray<
      readonly [Partial<Parameters<typeof fakeGitHubCopilot>[0]>, { readonly refused: boolean; readonly code?: string }]
    > = [
      [
        { copilotStatus: 401, copilotBody: { message: "Bad credentials" } },
        { refused: true, code: "http_401" },
      ],
      [
        {
          copilotStatus: 403,
          copilotBody: { message: "Forbidden", error_details: { notification_id: "subscription_ended" } },
        },
        { refused: true, code: "subscription_ended" },
      ],
      [
        { copilotStatus: 400, copilotBody: { error: "invalid_request" } },
        { refused: true, code: "invalid_request" },
      ],
      [
        {
          copilotStatus: 403,
          copilotBody: { message: "You have exceeded a secondary rate limit. Please wait a few minutes." },
        },
        { refused: false },
      ],
      [{ copilotStatus: 403, copilotBody: { message: "API RATE LIMIT EXCEEDED" } }, { refused: false }],
      [
        { copilotStatus: 403, copilotBody: { message: "Too many seats in use for your organization" } },
        { refused: true, code: "http_403" },
      ],
      [
        { copilotStatus: 401, copilotBody: { message: "API rate limit exceeded" } },
        { refused: true, code: "http_401" },
      ],
      [{ copilotStatus: 401, copilotBody: { detail: "Unauthorized" } }, { refused: false }],
      [
        {
          copilotStatus: 403,
          copilotBody: { message: "Forbidden", error_details: { notification_id: "Leak This Secret" } },
        },
        { refused: true, code: "http_403" },
      ],
      [
        {
          copilotStatus: 403,
          copilotBody: { message: "API rate limit exceeded" },
          copilotHeaders: { "x-ratelimit-remaining": "0" },
        },
        { refused: false },
      ],
      [{ copilotStatus: 403 }, { refused: false }],
      [{ copilotStatus: 503, copilotBody: { message: "Service unavailable" } }, { refused: false }],
    ];
    for (const [options, expected] of cases) {
      const { context, credential: held } = await credential();
      Object.assign(context.github.options, options);
      const answer = await refreshCopilot(context.vendor, held);
      expect(answer, JSON.stringify(options)).toMatchObject({ ok: false, ...expected });
      expect(JSON.stringify(answer)).not.toMatch(/Leak/);
      clean(context.github, answer);
    }
  });

  it("computes retryAt from retry-after, x-ratelimit-reset, or fallback retryMs, and omits it on 503", async () => {
    const attempt = async (options: Parameters<typeof fakeGitHubCopilot>[0], retryMs?: number) => {
      const context = setup();
      const result = await signedIn(context);
      if (!result.ok) throw new Error("not signed in");
      Object.assign(context.github.options, options);
      const vendor = retryMs === undefined ? context.vendor : { ...context.vendor, retryMs };
      return { context, answer: await refreshCopilot(vendor, result.credential) };
    };
    const limited = { copilotStatus: 403, copilotBody: { message: "You have exceeded a secondary rate limit" } };

    const retryAfter = await attempt({ ...limited, copilotHeaders: { "retry-after": "120" } });
    expect(retryAfter.answer).toMatchObject({ ok: false, refused: false, retryAt: retryAfter.context.now() + 120_000 });

    const reset = await attempt({
      copilotStatus: 403,
      copilotBody: { message: "API rate limit exceeded" },
      copilotHeaders: {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(Math.floor(Date.UTC(2026, 10, 16, 12, 0) / 1000) + 300),
      },
    });
    expect(reset.answer).toMatchObject({ retryAt: Date.UTC(2026, 10, 16, 12, 0) + 300_000 });

    const tuned = await attempt({ ...limited, copilotHeaders: {} }, 300_000);
    expect(tuned.answer).toMatchObject({ retryAt: tuned.context.now() + 300_000 });

    const down = await attempt({ copilotStatus: 503, copilotBody: { message: "Service unavailable" } });
    expect(down.answer).not.toHaveProperty("retryAt");
  });
});
