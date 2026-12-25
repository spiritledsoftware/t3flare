// SPI-1172: error text is redacted before it reaches t3 or a log. One case per shape: vendor keys (Anthropic's, OpenAI's
// project and legacy keys, a masked echo, Google's), bearer tokens, JWT-shaped values, key headers and query parameters,
// and a value the caller knows (an endpoint's own key, whatever its shape).
import { REDACTED, redactSecrets } from "@t3flare/models/redact";
import { describe, expect, it } from "vitest";

// Made-up values of each shape: none is a real credential.
const ANTHROPIC_KEY = "sk-ant-api03-Zx9Qw8Er7Ty6Ui5Op4As3Df2Gh1Jk0LzXcVbNm-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AAAA";
const ANTHROPIC_OAUTH = "sk-ant-oat01-Qw8Er7Ty6Ui5Op4As3Df2Gh1Jk0LzXcVbNmAbCdEfGh";
const OPENAI_PROJECT_KEY = "sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789AbCdEfGhIjKl";
const OPENAI_LEGACY_KEY = "sk-AbCdEfGhIjKlMnOpQrSt" + "T3BlbkFJ" + "AbCdEfGhIjKlMnOpQrSt";
const GOOGLE_KEY = "AIzaSyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q";
const JWT =
  "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyXzEyMyIsImV4cCI6MTc5OTk5OTk5OX0.c2lnbmF0dXJlLW5vdC1yZWFsLWJ1dC1sb25nLWVub3VnaA";
const OPAQUE_TOKEN = "ac.1.AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";
const T3_HMAC_TOKEN =
  "eyJ2IjoxLCJzaWQiOiJzZXNzXzEyMyIsInN1YiI6Im9uZS10aW1lLXRva2VuIn0.AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE";

describe("redactSecrets", () => {
  it("redacts vendor keys, tokens, and credentials across distinct patterns", () => {
    const out = redactSecrets(
      [
        `x-api-key: ${ANTHROPIC_KEY}`,
        `oauth: ${ANTHROPIC_OAUTH}`,
        `proj: ${OPENAI_PROJECT_KEY}`,
        `legacy: ${OPENAI_LEGACY_KEY}`,
        "masked: sk-proj-********************************************AbCd",
        `google: ${GOOGLE_KEY}`,
        "https://generativelanguage.googleapis.com/v1beta/models?key=short-but-secret",
        `Authorization: Bearer ${OPAQUE_TOKEN}`,
        '{"authorization":"Bearer abcdefgh12345678"}',
        `jwt: ${JWT}`,
        "xai-AbCdEfGhIjKlMnOpQrStUvWx0123",
        "gsk_AbCdEfGhIjKlMnOpQrStUvWx0123",
        "Authorization: Basic dXNlcjpwYXNzd29yZA==",
      ].join(" "),
    );
    for (const leak of [
      "sk-ant-api03-Zx9",
      "Qw8Er7Ty6Ui5",
      "AbCdEfGhIjKlMnOp",
      "T3BlbkFJ",
      "sk-proj-****",
      GOOGLE_KEY,
      "short-but-secret",
      OPAQUE_TOKEN,
      "abcdefgh12345678",
      JWT.split(".")[1]!,
      "eyJhbGciOiJSUzI1NiIs",
      "AbCdEfGhIjKlMnOpQrStUvWx0123",
      "dXNlcjpwYXNzd29yZA==",
    ]) {
      expect(out).not.toContain(leak);
    }
    expect(out).toContain(REDACTED);
  });

  it("redacts key headers and parameters across plain-text, query, and JSON forms including digit-leading hex values", () => {
    const out = redactSecrets(
      'x-api-key: plainvalue123456 api-key=other-value-987 "api_key":"third-value-555" access_token=fourth-value-222 ' +
        "x-api-key: 9f86d081884c7d659a2feaa0c55ad015 api_key=0123456789abcdef access_token: 42aa77bb88",
    );
    for (const value of [
      "plainvalue123456",
      "other-value-987",
      "third-value-555",
      "fourth-value-222",
      "9f86d081884c7d659a2feaa0c55ad015",
      "0123456789abcdef",
      "42aa77bb88",
    ])
      expect(out).not.toContain(value);
    // Inside JSON, as a string's text: still JSON.
    const json = JSON.stringify({ message: "header x-api-key: 9f86d081884c7d659a2f was refused" });
    expect(JSON.parse(redactSecrets(json))).toEqual({ message: `header x-api-key: ${REDACTED} was refused` });
  });

  it("leaves Bearer prose, DPoP diagnostic text, and ordinary error prose alone", () => {
    for (const prose of [
      "Bearer authentication failed for this request",
      "DPoP verification failed",
      "DPoP proof replayed.",
      "DPoP authorization requires a proof-bound access token.",
      '{"dpop":"replay","dpopFailureReason":"replay","ticket":"SPI-1234"}',
      '429 {"type":"error","error":{"type":"rate_limit_error","message":"Number of request tokens has exceeded your per-minute rate limit"}}',
      "insufficient_quota: You exceeded your current quota, please check your plan and billing details.",
    ]) {
      expect(redactSecrets(prose)).toBe(prose);
    }
    expect(redactSecrets("Authorization: Bearer abcdefgh12345678")).toBe(`Authorization: Bearer ${REDACTED}`);
  });

  it("a value the caller knows, whatever its shape (an endpoint's own key)", () => {
    const own = "my-gateway-key.4f7d";
    expect(redactSecrets(`gateway says ${own} is over its budget`, [own])).not.toContain(own);
    // A short known value is not hunted for: it would cut ordinary words.
    expect(redactSecrets("the key abc failed", ["abc"])).toBe("the key abc failed");
  });

  it("keeps JSON valid: a key's null stays null, escapes inside a string stay escapes", () => {
    const body = JSON.stringify({
      error: { api_key: null, access_token: 12, message: `bad key ${OPENAI_PROJECT_KEY}` },
      url: "https://x.example/v1?key=abcdefgh123&b=1",
    });
    const out = redactSecrets(body);
    const parsed = JSON.parse(out) as {
      error: { api_key: unknown; access_token: unknown; message: string };
      url: string;
    };
    expect(parsed.error.api_key).toBeNull();
    expect(parsed.error.access_token).toBe(12);
    expect(parsed.error.message).not.toContain("AbCdEfGh");
    expect(parsed.url).toBe("https://x.example/v1?key=[redacted]&b=1");
    // A body inside a string (pi-ai's text in a JSON log record): its escapes survive.
    const nested = JSON.stringify({
      log: JSON.stringify({
        "x-api-key": "plain-secret-value",
        detail: `"${OPENAI_PROJECT_KEY}"`,
        link: "https://a.example/?key=zzzzzzzzzz",
      }),
    });
    const outer = JSON.parse(redactSecrets(nested)) as { log: string };
    const inner = JSON.parse(outer.log) as Record<string, string>;
    expect(inner["x-api-key"]).toBe(REDACTED);
    expect(inner.detail).toBe(`"${REDACTED}"`);
    expect(inner.link).toBe(`https://a.example/?key=${REDACTED}`);
  });

  it("redacts DPoP credentials, subject_token, wsTicket, and bare 2-part t3 HMAC tokens", () => {
    const out = redactSecrets(
      `Authorization: DPoP ${T3_HMAC_TOKEN}; form subject_token=paircode-1234&subject_token_type=urn:ietf:params:oauth:token-type:access_token; ` +
        `wss://t3.example/ws?wsTicket=${T3_HMAC_TOKEN}&dpop=${JWT}#frag`,
    );
    expect(out).not.toContain(T3_HMAC_TOKEN);
    expect(out).not.toContain("paircode-1234");
    expect(out).not.toContain(JWT);
    expect(out).toContain("subject_token_type=urn:ietf:params:oauth:token-type:access_token");
    expect(out).toContain("#frag");

    const json = JSON.stringify({
      subject_token: "paircode-5678",
      wsTicket: "ticket-value-999",
      ticket: T3_HMAC_TOKEN,
    });
    const parsed = JSON.parse(redactSecrets(json)) as Record<string, string>;
    expect(parsed).toEqual({
      subject_token: REDACTED,
      wsTicket: REDACTED,
      ticket: REDACTED,
    });
  });

  it("property: redacting any JSON gives JSON that parses and holds none of the secrets planted in it", () => {
    const secrets = [
      ANTHROPIC_KEY,
      OPENAI_PROJECT_KEY,
      GOOGLE_KEY,
      JWT,
      OPAQUE_TOKEN,
      T3_HMAC_TOKEN,
      "xai-AbCdEfGhIjKlMnOpQrStUvWx0123",
    ];
    let seed = 1172;
    const random = () => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648;
    const pick = <T>(items: ReadonlyArray<T>): T => items[Math.floor(random() * items.length)]!;
    const names = [
      "api_key",
      "x-api-key",
      "access_token",
      "subject_token",
      "wsTicket",
      "message",
      "type",
      "code",
      "param",
      "detail",
      "authorization",
    ];
    const text = (): string => {
      const parts = [
        "bad",
        "key",
        pick(secrets),
        `Bearer ${pick(secrets)}`,
        `DPoP ${pick(secrets)}`,
        `api_key=${pick(secrets)}`,
        `?key=${pick(secrets)}`,
        '"',
        "\\",
        "\n",
        "{",
        "}",
        ":",
        ",",
        "null",
      ];
      return Array.from({ length: 1 + Math.floor(random() * 6) }, () => pick(parts)).join(pick([" ", '"', ":", ","]));
    };
    const value = (depth: number): unknown => {
      const kind = Math.floor(random() * (depth > 3 ? 4 : 6));
      if (kind === 0) return null;
      if (kind === 1) return Math.floor(random() * 1000);
      if (kind === 2) return random() < 0.5;
      if (kind === 3) return random() < 0.3 ? JSON.stringify(value(depth + 1)) : text();
      if (kind === 4) return Array.from({ length: Math.floor(random() * 4) }, () => value(depth + 1));
      return Object.fromEntries(
        Array.from({ length: Math.floor(random() * 5) }, () => [pick(names), value(depth + 1)]),
      );
    };
    for (let round = 0; round < 100; round++) {
      const original = JSON.stringify(value(0));
      const out = redactSecrets(original);
      expect(() => JSON.parse(out), original).not.toThrow();
      for (const secret of secrets) expect(out, original).not.toContain(secret);
    }
  });
});
