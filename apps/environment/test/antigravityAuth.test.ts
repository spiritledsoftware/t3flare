// Antigravity CLI sign-in URL and callback SSRF/origin/port/state/issuer validation.
import { describe, expect, it } from "vitest";

import {
  ANTIGRAVITY_AUTH_BROWSER_MARKER,
  extractAntigravityBusinessAuthorizationUrl,
  extractAntigravityPersonalAuthorizationUrl,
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
});
