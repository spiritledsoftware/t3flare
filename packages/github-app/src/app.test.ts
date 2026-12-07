// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- WebCrypto and `fetch` are Promise APIs; node:crypto makes the test keys.
import { createPrivateKey, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { GitHubApp, githubAppKeyProblem, GitHubRefused, type MintedToken } from "./app.ts";

const MINUTE = 60_000;

/** An RSA key pair as GitHub hands an app's out: the private key as PKCS#1 PEM. */
const appKeys = () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });

  return { privateKey, publicKey };
};

const KEYS = appKeys();

const fromBase64 = (text: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));

const fromBase64Url = (text: string) => fromBase64(text.replaceAll("-", "+").replaceAll("_", "/"));

const pemBody = (pem: string) => fromBase64(pem.replaceAll(/-----[A-Z ]+-----|\s/g, ""));

/** The claims of `jwt`, once its RS256 signature checks out against the app's public key; throws otherwise. */
const verifiedClaims = async (
  jwt: string,
): Promise<{ readonly iss: string; readonly iat: number; readonly exp: number }> => {
  const [header = "", payload = "", signature = ""] = jwt.split(".");

  const key = await crypto.subtle.importKey(
    "spki",
    pemBody(KEYS.publicKey),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );

  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    fromBase64Url(signature),
    new TextEncoder().encode(`${header}.${payload}`),
  );

  if (!valid) throw new Error("the JWT's signature does not verify");

  expect(JSON.parse(new TextDecoder().decode(fromBase64Url(header)))).toEqual({
    alg: "RS256",
    typ: "JWT",
  });

  return JSON.parse(new TextDecoder().decode(fromBase64Url(payload)));
};

type Seen = {
  readonly method: string;
  readonly url: string;
  readonly auth: string;
  readonly body: string;
};

/**
 * GitHub's API for one app, owned by `ian-pascoe`: its installations, and a token per mint, each living an hour from
 * `now`.
 */
const fakeGitHub = (options: {
  readonly now: () => number;
  readonly installations?: ReadonlyArray<{ readonly id: number; readonly login: string }>;
}) => {
  const seen: Seen[] = [];
  let minted = 0;

  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const headers = new Headers(init.headers);
    const method = init.method ?? "GET";

    seen.push({
      method,
      url,
      auth: headers.get("authorization") ?? "",
      body: await new Response(init.body).text(),
    });

    if (method === "GET" && url === "https://api.github.com/app") {
      return Response.json({ owner: { login: "ian-pascoe" }, slug: "t3flare-app" });
    }

    if (method === "GET" && url === "https://api.github.com/app/installations?per_page=100") {
      const installations = options.installations ?? [{ id: 42, login: "ian-pascoe" }];

      return Response.json(installations.map(({ id, login }) => ({ id, account: { login } })));
    }

    const mint = /^https:\/\/api\.github\.com\/app\/installations\/(\d+)\/access_tokens$/.exec(url);

    if (method === "POST" && mint !== null) {
      minted += 1;

      return Response.json(
        {
          token: `ghs_token${minted}`,
          expires_at: new Date(options.now() + 60 * MINUTE).toISOString(),
        },
        { status: 201 },
      );
    }

    return Response.json({ message: "Not Found" }, { status: 404 });
  };

  return { fetch, seen };
};

describe("GitHubApp", () => {
  it("mints a token with a verified RS256 JWT (PKCS#1, PKCS#8, and \\n-escaped PEM)", async () => {
    const now = Date.UTC(2026, 0, 1, 12);
    const pkcs8 = createPrivateKey(KEYS.privateKey).export({ type: "pkcs8", format: "pem" }).toString();

    for (const privateKey of [KEYS.privateKey, pkcs8, KEYS.privateKey.replaceAll("\n", "\\n")]) {
      const github = fakeGitHub({ now: () => now });
      const app = new GitHubApp({ appId: "123456", privateKey, fetch: github.fetch, now: () => now });

      expect(await app.token()).toBe("ghs_token1");
      expect(await githubAppKeyProblem(privateKey)).toBeUndefined();
      for (const { auth } of github.seen) {
        const claims = await verifiedClaims(auth.replace(/^Bearer /, ""));
        expect(claims).toEqual({ iss: "123456", iat: now / 1000 - 60, exp: now / 1000 + 9 * 60 });
      }
    }
  });

  it("narrows its tokens to the permissions and repositories it was made with (ADR-0051)", async () => {
    const now = Date.UTC(2026, 0, 1, 12);
    const github = fakeGitHub({ now: () => now });
    const app = new GitHubApp({
      appId: "1",
      privateKey: KEYS.privateKey,
      fetch: github.fetch,
      now: () => now,
      permissions: { issues: "write" },
      repositories: ["t3flare"],
    });

    await app.token("ian-pascoe");
    expect(JSON.parse(github.seen.at(-1)?.body ?? "")).toEqual({
      repositories: ["t3flare"],
      permissions: { issues: "write" },
    });
  });

  it("mints once for concurrent callers (single-flight)", async () => {
    const now = Date.UTC(2026, 0, 1, 12);
    const github = fakeGitHub({ now: () => now });
    const app = new GitHubApp({ appId: "1", privateKey: KEYS.privateKey, fetch: github.fetch, now: () => now });

    expect(await Promise.all([app.token(), app.token(), app.token()])).toEqual([
      "ghs_token1",
      "ghs_token1",
      "ghs_token1",
    ]);
    expect(github.seen.filter(({ method }) => method === "POST")).toHaveLength(1);
  });

  it("keeps invalidated and persisted tokens in live() until expiry for redaction, ignoring stale invalidations", async () => {
    let now = Date.UTC(2026, 0, 1, 12);
    const github = fakeGitHub({ now: () => now });
    let stored: ReadonlyArray<MintedToken> | undefined;
    const options = {
      appId: "1",
      privateKey: KEYS.privateKey,
      fetch: github.fetch,
      now: () => now,
      kept: { load: () => stored, save: (minted: ReadonlyArray<MintedToken>) => (stored = minted) },
    };

    const app = new GitHubApp(options);
    const first = await app.token();
    app.invalidate(first);
    expect(await app.token()).toBe("ghs_token2");
    app.invalidate(first); // stale caller must not evict ghs_token2
    expect(await app.token()).toBe("ghs_token2");
    expect(app.live()).toEqual(["ghs_token1", "ghs_token2"]);

    const reloaded = new GitHubApp(options);
    expect(reloaded.live()).toEqual(["ghs_token1", "ghs_token2"]);
    now += 61 * MINUTE;
    expect(reloaded.live()).toEqual([]);
  });

  it("honours GitHub rate-limit Retry-After even through forget()", async () => {
    let now = Date.UTC(2026, 0, 1, 12);
    let limited = true;
    let asked = 0;
    const github = fakeGitHub({ now: () => now });
    const app = new GitHubApp({
      appId: "1",
      privateKey: KEYS.privateKey,
      fetch: (url, init) => {
        asked += 1;
        return limited
          ? Promise.resolve(
              Response.json({ message: "API rate limit exceeded" }, { status: 403, headers: { "retry-after": "600" } }),
            )
          : github.fetch(url, init);
      },
      now: () => now,
    });

    await expect(app.token("ian-pascoe")).rejects.toBeInstanceOf(GitHubRefused);
    const before = asked;
    limited = false;
    app.forget("ian-pascoe");
    await expect(app.token("ian-pascoe")).rejects.toBeInstanceOf(GitHubRefused);
    expect(asked).toBe(before);

    now += 600_000;
    app.forget("ian-pascoe");
    expect(await app.token("ian-pascoe")).toBe("ghs_token1");
  });
});
