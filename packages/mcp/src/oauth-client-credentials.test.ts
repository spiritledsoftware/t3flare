// The Client Credentials grant and `private_key_jwt`: the
// assertion's claims and header, golden; the signature, checked against the public key; the key problems; how a secret or
// an assertion is sent; and that no secret, key or assertion comes back out of an outcome.
// @effect-diagnostics asyncFunction:off globalFetch:off preferEffectArray:off schemaSync:off
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import {
  importSigningKey,
  isKeyProblem,
  requestClientCredentials,
  signClientAssertion,
  type AuthorizationServerMetadata,
  type ClientCredentialsAuth,
  type OAuthFetch,
} from "./oauth.ts";

const CLIENT_ID = "t3flare-prod";
const SECRET = "s3cr3t-value-3f9a";
const TOKEN_ENDPOINT = "https://auth.example.com/oauth2/token";
const NOW = 1_700_000_000_000;
const JTI = "00112233445566778899aabbccddeeff";

const metadata = (extra: Partial<Record<string, ReadonlyArray<string>>> = {}): AuthorizationServerMetadata => ({
  issuer: "https://auth.example.com",
  authorization_endpoint: "https://auth.example.com/authorize",
  token_endpoint: TOKEN_ENDPOINT,
  response_types_supported: ["code"],
  ...extra,
});

const pemOf = (der: ArrayBuffer, label = "PRIVATE KEY"): string => {
  const text = btoa(String.fromCharCode(...new Uint8Array(der)));
  const lines = text.match(/.{1,64}/g) ?? [];

  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
};

/** A key pair; `generateKey` is typed as a key or a pair, and these parameters give a pair. */
const pairOf = async (
  algorithm: Parameters<typeof crypto.subtle.generateKey>[0],
): Promise<{ readonly pem: string; readonly publicKey: CryptoKey }> => {
  const generated = await crypto.subtle.generateKey(algorithm, true, ["sign", "verify"]);

  // SAFETY: an RSA or EC `generateKey` returns a key pair.
  const pair = generated as CryptoKeyPair;
  const der = await crypto.subtle.exportKey("pkcs8", pair.privateKey);

  if (!(der instanceof ArrayBuffer)) throw new Error("pkcs8 exports bytes");

  return { pem: pemOf(der), publicKey: pair.publicKey };
};

const rsaKey = (modulusLength = 2048) =>
  pairOf({
    name: "RSASSA-PKCS1-v1_5",
    modulusLength,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  });

const ecKey = (namedCurve = "P-256") => pairOf({ name: "ECDSA", namedCurve });

const decoder = new TextDecoder();

const fromBase64Url = (text: string): Uint8Array =>
  Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (character) => character.charCodeAt(0));

/** The three parts of a compact JWS: header and payload as written, and the signature's bytes. */
const partsOf = (jws: string) => {
  const [header = "", payload = "", signature = ""] = jws.split(".");

  return {
    header: decoder.decode(fromBase64Url(header)),
    payload: decoder.decode(fromBase64Url(payload)),
    signature: fromBase64Url(signature),
    signingInput: `${header}.${payload}`,
  };
};

const decodeClaims = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ jti: Schema.String })));

describe("a signed assertion", () => {
  it("is RS256 for an RSA key: the header carries kid, the claims are golden and the signature verifies", async () => {
    const { pem, publicKey } = await rsaKey();
    const signing = await importSigningKey(pem);

    if (isKeyProblem(signing)) throw new Error(signing.problem);

    const jws = await signClientAssertion({
      signing,
      clientId: CLIENT_ID,
      audience: TOKEN_ENDPOINT,
      keyId: "key-2026",
      now: NOW,
      jti: JTI,
    });

    const parts = partsOf(jws);

    expect(parts.header).toBe(`{"alg":"RS256","typ":"JWT","kid":"key-2026"}`);
    expect(parts.payload).toBe(
      `{"iss":"t3flare-prod","sub":"t3flare-prod","aud":"https://auth.example.com/oauth2/token","iat":1700000000,"exp":1700000060,"jti":"00112233445566778899aabbccddeeff"}`,
    );
    expect(
      await crypto.subtle.verify(
        "RSASSA-PKCS1-v1_5",
        publicKey,
        parts.signature,
        new TextEncoder().encode(parts.signingInput),
      ),
    ).toBe(true);
  });

  it("is ES256 for a P-256 key, with no kid when there is no keyId, and a 64-byte r || s signature", async () => {
    const { pem, publicKey } = await ecKey();
    const signing = await importSigningKey(pem);

    if (isKeyProblem(signing)) throw new Error(signing.problem);

    const jws = await signClientAssertion({
      signing,
      clientId: CLIENT_ID,
      audience: TOKEN_ENDPOINT,
      now: NOW,
      jti: JTI,
    });

    const parts = partsOf(jws);

    expect(parts.header).toBe(`{"alg":"ES256","typ":"JWT"}`);
    expect(parts.signature.byteLength).toBe(64);
    expect(
      await crypto.subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        publicKey,
        parts.signature,
        new TextEncoder().encode(parts.signingInput),
      ),
    ).toBe(true);
  });
});

describe("private key validation", () => {
  const problemOf = async (pem: string) => {
    const found = await importSigningKey(pem);
    return isKeyProblem(found) ? found.problem : "usable";
  };

  it("refuses non-PKCS#8, weak RSA (<2048), non-P-256 EC, and encrypted keys without quoting key material", async () => {
    const { pem } = await rsaKey();
    const body = pem.split("\n").slice(1, -2).join("\n");
    const pkcs1 = `-----BEGIN RSA PRIVATE KEY-----\n${body}\n-----END RSA PRIVATE KEY-----`;
    const encrypted = `-----BEGIN ENCRYPTED PRIVATE KEY-----\n${body}\n-----END ENCRYPTED PRIVATE KEY-----`;

    const p1 = await problemOf(pkcs1);
    const pEnc = await problemOf(encrypted);
    expect(p1).toMatch(/PKCS#8/);
    expect(pEnc).toMatch(/encrypted/);
    expect(p1).not.toContain(body.slice(0, 30));
    expect(pEnc).not.toContain(body.slice(0, 30));
    expect(await problemOf((await rsaKey(1024)).pem)).toMatch(/1024 bits.*at least 2048/);
    expect(await problemOf((await ecKey("P-384")).pem)).toMatch(/neither an RSA key.*nor a P-256/);
  });
});

type Seen = { url: string; headers: Headers; form: URLSearchParams };

/** A fetch that records what it was sent and answers `answer` (a function of the call's index). */
const recording = (answer: (seen: Seen, index: number) => Response | Error) => {
  const calls: Array<Seen> = [];

  const fetch: OAuthFetch = async (input, init) => {
    const seen: Seen = {
      url: String(input),
      headers: new Headers(init?.headers),
      form: init?.body instanceof URLSearchParams ? init.body : new URLSearchParams(),
    };

    calls.push(seen);

    const result = answer(seen, calls.length - 1);

    if (result instanceof Error) throw result;

    return result;
  };

  return { fetch, calls };
};

const issued = (extra: { scope?: string; token_type?: string } = {}) =>
  new Response(JSON.stringify({ access_token: "at-1", token_type: "Bearer", expires_in: 3600, ...extra }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

const SECRET_AUTH: ClientCredentialsAuth = {
  kind: "secret",
  clientId: CLIENT_ID,
  clientSecret: SECRET,
};

const send = (
  fetch: OAuthFetch,
  auth: ClientCredentialsAuth,
  meta: AuthorizationServerMetadata = metadata(),
  extra: { scope?: string; resource?: string } = {},
) =>
  requestClientCredentials({
    metadata: meta,
    auth,
    fetch,
    now: NOW,
    jti: JTI,
    ...extra,
  });

describe("Client Credentials security invariants", () => {
  it("refuses to send secrets or assertions when auth method or signing alg is not advertised, and generates fresh jti per request", async () => {
    const { pem } = await ecKey();
    const { fetch, calls } = recording(() => issued());
    const keyAuth = { kind: "key", clientId: CLIENT_ID, privateKey: pem } as const;

    expect(
      await send(fetch, SECRET_AUTH, metadata({ token_endpoint_auth_methods_supported: ["private_key_jwt"] })),
    ).toMatchObject({
      kind: "problem",
    });
    expect(
      await send(fetch, keyAuth, metadata({ token_endpoint_auth_methods_supported: ["client_secret_basic"] })),
    ).toMatchObject({
      kind: "problem",
    });
    expect(
      await send(
        fetch,
        keyAuth,
        metadata({
          token_endpoint_auth_methods_supported: ["private_key_jwt"],
          token_endpoint_auth_signing_alg_values_supported: ["RS256"],
        }),
      ),
    ).toMatchObject({ kind: "problem", message: expect.stringContaining("ES256") });
    expect(calls).toHaveLength(0);

    await requestClientCredentials({ metadata: metadata(), auth: keyAuth, fetch, now: NOW });
    await requestClientCredentials({ metadata: metadata(), auth: keyAuth, fetch, now: NOW });
    const jtis = calls.map(({ form }) => decodeClaims(partsOf(form.get("client_assertion") ?? "").payload).jti);
    expect(new Set(jtis).size).toBe(2);
  });

  it("scrubs echoed assertions, Basic credentials, and form-encoded secrets, sanitizes error codes, and rejects non-Bearer/oversize responses", async () => {
    const { pem } = await ecKey();
    let echoed = "";
    const { fetch: assertFetch } = recording((seen) => {
      echoed = seen.form.get("client_assertion") ?? "";
      return new Response(JSON.stringify({ error: "invalid_client", error_description: `got ${echoed}` }), {
        status: 400,
      });
    });
    const assertOut = await send(assertFetch, { kind: "key", clientId: CLIENT_ID, privateKey: pem });
    expect(JSON.stringify(assertOut)).not.toContain(echoed);
    expect(assertOut).toMatchObject({ kind: "refused", message: "got [REDACTED]" });

    const basic = recording(
      (seen) =>
        new Response(
          JSON.stringify({
            error: "<script>alert(1)</script>",
            error_description: `hdr ${seen.headers.get("authorization")?.slice(6)}`,
          }),
          {
            status: 400,
          },
        ),
    );
    const viaBasic = await send(basic.fetch, SECRET_AUTH);
    expect(JSON.stringify(viaBasic)).not.toContain(btoa(`${CLIENT_ID}:${SECRET}`));
    expect(viaBasic).toMatchObject({ code: "error", message: "hdr [REDACTED]" });

    const odd = "p@ss word/+=&é";
    const encoded = new URLSearchParams({ x: odd }).toString().slice(2);
    const formEcho = recording(
      () =>
        new Response(JSON.stringify({ error: "invalid_request", error_description: `form ${encoded} and ${odd}` }), {
          status: 400,
        }),
    );
    const viaPost = await requestClientCredentials({
      metadata: metadata({ token_endpoint_auth_methods_supported: ["client_secret_post"] }),
      auth: { kind: "secret", clientId: CLIENT_ID, clientSecret: odd },
      fetch: formEcho.fetch,
      now: NOW,
    });
    expect(viaPost).toMatchObject({ message: "form [REDACTED] and [REDACTED]" });

    expect(await send(recording(() => issued({ token_type: "DPoP" })).fetch, SECRET_AUTH)).toMatchObject({
      kind: "failed",
    });
    expect(
      await send(recording(() => new Response("x".repeat(1024 * 1024 + 1), { status: 200 })).fetch, SECRET_AUTH),
    ).toMatchObject({ kind: "failed", message: "The token response is longer than 1024 KiB" });
  });
});
