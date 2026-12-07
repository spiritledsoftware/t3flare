// The additions `./oauth` makes to pi-mcp's `oauth`: RFC 7009 revocation, `client_secret_expires_at`, the issuer pin
// and the size bounds. The fakes answer `fetch(url, init)` only.
// @effect-diagnostics asyncFunction:off globalFetch:off
import { describe, expect, it } from "vitest";
import {
  boundedText,
  issuerPinProblem,
  type AuthorizationServerMetadata,
  type OAuthFetch,
  revocationEndpoint,
  revokeTokens,
} from "./oauth.ts";

const REFRESH = "refresh-token-9f2c";
const ACCESS = "access-token-77ab";

type MetadataExtras = Partial<
  Record<
    "revocation_endpoint" | "revocation_endpoint_auth_methods_supported" | "token_endpoint_auth_methods_supported",
    string | ReadonlyArray<string> | undefined
  >
>;

/** Metadata with `extra` over it; a key given as undefined is absent. */
const metadata = (extra: MetadataExtras = {}): AuthorizationServerMetadata => {
  const merged = {
    issuer: "https://auth.example.com",
    authorization_endpoint: "https://auth.example.com/authorize",
    token_endpoint: "https://auth.example.com/token",
    response_types_supported: ["code"],
    revocation_endpoint: "https://auth.example.com/revoke",
    ...extra,
  };

  // SAFETY: the base holds the required fields, and `extra` only sets the optional ones the revocation code reads.
  return JSON.parse(JSON.stringify(merged)) as AuthorizationServerMetadata;
};

/** What a fake revocation endpoint was asked, in order. */
type Asked = { readonly url: string; readonly headers: Headers; readonly body: URLSearchParams };

const fakeEndpoint = (answer: (asked: Asked) => Response | Promise<Response>) => {
  const asked: Array<Asked> = [];

  const fetch: OAuthFetch = async (input, init) => {
    const request: Asked = {
      url: String(input),
      headers: new Headers(init?.headers),
      body: init?.body instanceof URLSearchParams ? init.body : new URLSearchParams(),
    };

    asked.push(request);

    return answer(request);
  };

  return { fetch, asked };
};

describe("OAuth revocation, issuer pin, and body bounds", () => {
  it("refuses non-HTTPS revocation endpoints and unadvertised client auth methods without sending secrets", async () => {
    expect(revocationEndpoint(metadata({ revocation_endpoint: "http://auth.example.com/revoke" }))).toBe(undefined);
    expect(revocationEndpoint(metadata({ revocation_endpoint: "not a url" }))).toBe(undefined);

    const { fetch, asked } = fakeEndpoint(() => new Response(null, { status: 200 }));
    const results = await revokeTokens({
      metadata: metadata({ revocation_endpoint_auth_methods_supported: ["private_key_jwt"] }),
      client: { client_id: "c", client_secret: "shh" },
      refreshToken: REFRESH,
      fetch,
    });
    expect(results).toEqual([
      { token: "refresh_token", status: "failed", reason: "no client authentication the server accepts" },
    ]);
    expect(asked).toEqual([]);
  });

  it("never leaks tokens into revocation results even when echoed in errors or thrown exceptions", async () => {
    const { fetch } = fakeEndpoint(() => new Response(`{"error":"${ACCESS} ${REFRESH}"}`, { status: 400 }));
    const results = await revokeTokens({
      metadata: metadata(),
      client: { client_id: "c" },
      refreshToken: REFRESH,
      accessToken: ACCESS,
      fetch,
    });
    expect(JSON.stringify(results)).not.toContain(REFRESH);
    expect(JSON.stringify(results)).not.toContain(ACCESS);

    const network = await revokeTokens({
      metadata: metadata(),
      client: { client_id: "c" },
      refreshToken: REFRESH,
      fetch: () => Promise.reject(new TypeError(`connect failed for ${REFRESH}`)),
    });
    expect(network).toEqual([{ token: "refresh_token", status: "failed", reason: "network error" }]);
  });

  it("enforces strict issuer pinning (exact origin/case, single trailing slash, pin agreement)", () => {
    expect(issuerPinProblem({ issuer: "https://a.example/" }, "https://a.example")).toBeUndefined();
    expect(issuerPinProblem({ issuer: "https://a.example" }, "https://b.example")).toContain("https://b.example");
    expect(issuerPinProblem({ issuer: "https://A.example" }, "https://a.example")).toBeDefined();
    expect(issuerPinProblem({ issuer: "https://a.example//" }, "https://a.example")).toBeDefined();
    expect(
      issuerPinProblem({ issuer: "https://a.example", metadataIssuer: "https://b.example" }, "https://a.example"),
    ).toContain("disagree");
  });

  it("boundedText rejects declared and streamed bodies over the limit", async () => {
    expect(await boundedText(new Response("hello"), 5)).toBe("hello");
    expect(await boundedText(new Response("hello!"), 5)).toBeUndefined();
    expect(await boundedText(new Response("hi", { headers: { "content-length": "99" } }), 5)).toBeUndefined();
  });
});
