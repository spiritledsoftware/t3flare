// @effect-diagnostics globalDate:off
// ChatGPT plan usage OAuth security invariants: PKCE S256, state/nonce/issuer/JWKS/RS256 ID-token verification,
// ungranted-scope revocation, refresh rotation, and zero secret echo on failure.
import { describe, expect, it } from "vitest";

import {
  CHATGPT_REDIRECT_URI,
  completeChatGptSignIn,
  refreshChatGpt,
  startChatGptSignIn,
} from "../src/credentials/chatgpt.ts";
import { FAKE_URLS, fakeOpenAI } from "./fixtures/fakeOpenAIAuth.ts";

const HOST = "urn:uuid:0b6f6a8e-5d43-4a59-9d8e-6f1f2b3c4d5e";

describe("ChatGPT plan usage sign-in security", () => {
  it("starts with PKCE S256 and completes from a pasted redirect after verifying and dropping the ID token", async () => {
    const vendor = await fakeOpenAI();
    const { authorizeUrl, pending } = await startChatGptSignIn({ hostId: HOST, now: () => 1_000 });
    const url = new URL(authorizeUrl);
    expect(`${url.origin}${url.pathname}`).toBe(FAKE_URLS.authorize);
    const params = Object.fromEntries(url.searchParams);
    expect(params).toMatchObject({
      response_type: "code",
      redirect_uri: CHATGPT_REDIRECT_URI,
      code_challenge_method: "S256",
      state: pending.state,
      nonce: pending.nonce,
    });
    expect(params.code_challenge).not.toBe(pending.verifier);

    const callback = vendor.approve(authorizeUrl, { sub: "user-42", email: "owner@example.com" });
    const result = await completeChatGptSignIn({ fetch: vendor.fetch, now: Date.now }, pending, callback);
    if (!result.ok) throw new Error(result.problem);
    expect(result.credential).toMatchObject({ type: "oauth", subject: "user-42", email: "owner@example.com" });
    expect(result.credential).not.toHaveProperty("idToken");
  });

  it("rejects tampered state, wrong host, wrong issuer, and plan refusals without echoing codes or tokens", async () => {
    const vendor = await fakeOpenAI();
    const { authorizeUrl, pending } = await startChatGptSignIn({ hostId: HOST });
    const callback = vendor.approve(authorizeUrl);
    const code = new URL(callback).searchParams.get("code")!;

    for (const bad of [
      callback.replace(/state=[^&]+/, "state=other"),
      callback.replace("127.0.0.1:1455", "evil.example"),
      `${callback}&iss=https%3A%2F%2Fevil.example`,
    ]) {
      const res = await completeChatGptSignIn({ fetch: vendor.fetch, now: Date.now }, pending, bad);
      expect(res.ok, bad).toBe(false);
      if (!res.ok) {
        for (const secret of [code, pending.verifier, ...vendor.issued]) expect(res.problem).not.toContain(secret);
      }
    }
    expect(vendor.counts.exchanges).toBe(0);
  });

  it("refuses nonce mismatch, bad/unsigned/wrong-iss/wrong-aud/expired/HS256 ID tokens, JWKS failure, and ungranted scope (revoking grant)", async () => {
    const vNonce = await fakeOpenAI();
    const first = await startChatGptSignIn({ hostId: HOST });
    const second = await startChatGptSignIn({ hostId: HOST });
    const forged = { ...second.pending, state: first.pending.state, verifier: first.pending.verifier };
    expect(
      await completeChatGptSignIn({ fetch: vNonce.fetch, now: Date.now }, forged, vNonce.approve(first.authorizeUrl)),
    ).toMatchObject({ ok: false });

    for (const wrong of ["bad-signature", "wrong-iss", "wrong-aud", "expired", "alg-hs256"] as const) {
      const vendor = await fakeOpenAI({ idToken: wrong });
      const { authorizeUrl, pending } = await startChatGptSignIn({ hostId: HOST });
      expect(
        await completeChatGptSignIn({ fetch: vendor.fetch, now: Date.now }, pending, vendor.approve(authorizeUrl)),
        wrong,
      ).toMatchObject({ ok: false, spent: true });
      expect(vendor.revoked.has(vendor.currentRefresh()!), wrong).toBe(true);
    }

    const vScope = await fakeOpenAI({ grantedScope: "openid profile email offline_access" });
    const sScope = await startChatGptSignIn({ hostId: HOST });
    expect(
      await completeChatGptSignIn(
        { fetch: vScope.fetch, now: Date.now },
        sScope.pending,
        vScope.approve(sScope.authorizeUrl),
      ),
    ).toMatchObject({ ok: false });
    expect(vScope.revoked.has(vScope.currentRefresh()!)).toBe(true);

    const vJwks = await fakeOpenAI({ jwksDown: true });
    const sJwks = await startChatGptSignIn({ hostId: HOST });
    expect(
      await completeChatGptSignIn(
        { fetch: vJwks.fetch, now: Date.now },
        sJwks.pending,
        vJwks.approve(sJwks.authorizeUrl),
      ),
    ).toMatchObject({ ok: false });
  });

  it("rotates refresh tokens and flags revoked/replaced tokens as refused", async () => {
    const vendor = await fakeOpenAI();
    const { authorizeUrl, pending } = await startChatGptSignIn({ hostId: HOST });
    const signedIn = await completeChatGptSignIn(
      { fetch: vendor.fetch, now: Date.now },
      pending,
      vendor.approve(authorizeUrl),
    );
    if (!signedIn.ok) throw new Error(signedIn.problem);
    const once = await refreshChatGpt({ fetch: vendor.fetch, now: Date.now }, signedIn.credential);
    if (!once.ok) throw new Error("expected refresh");
    expect(once.credential.refresh).not.toBe(signedIn.credential.refresh);
    expect(await refreshChatGpt({ fetch: vendor.fetch, now: Date.now }, signedIn.credential)).toMatchObject({
      ok: false,
      refused: true,
      code: "invalid_grant",
    });
  });
});
