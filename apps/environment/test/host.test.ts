// Host security guards: redacting Console, bootstrap-token encoding bypass detection, and T3 Connect relay route refusal.
import { describe, expect, it } from "vitest";

import * as Pairing from "../src/host/pairing.ts";
import { redact, redactingConsole, redactions } from "../src/host/redactingConsole.ts";
import { isRefusedRelayRoute } from "../src/host/relayRoutes.ts";

describe("redacting Console", () => {
  it("drops t3's pairing-URL line and redacts credentials, API keys, and JWTs", () => {
    const lines: Array<Array<unknown>> = [];
    const target = {
      log: (...args: Array<unknown>) => lines.push(args),
      warn: (...args: Array<unknown>) => lines.push(args),
      error: (...args: Array<unknown>) => lines.push(args),
    } as unknown as Console;
    const console = redactingConsole(target);
    const before = redactions.droppedPairingLines;
    const key = "sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl";

    console.log("  pairingUrl: http://localhost:443/pair#token=ABCDEFGH1234");
    console.log("Authentication required. Open T3 Code using the pairing URL.");
    console.error({ url: "https://x/pair?token=SECRET123&next=1", auth: "Bearer abcdefghijklmnop" });
    console.warn({ t3flare: "turn-failed", error: `401 invalid x-api-key ${key}; id ${jwt}` });

    expect(redactions.droppedPairingLines).toBe(before + 1);
    expect(lines[0]).toEqual(["Authentication required. Open T3 Code using the pairing URL."]);
    const printed = JSON.stringify(lines);
    for (const secret of ["ABCDEFGH1234", "SECRET123", "abcdefghijklmnop", key, jwt]) {
      expect(printed).not.toContain(secret);
    }
    expect(redact("see #token=abc and &credential=def")).toBe("see #token=[redacted] and &credential=[redacted]");
  });
});

describe("Pairing bootstrap-token bypass detection", () => {
  it("finds the bootstrap token across JSON unicode escapes, percent-encoding, and MCP pairing decisions", () => {
    const token = "boot-token-1";
    const presents = (body: string) => Pairing.presentsBootstrapToken(body, token);

    expect(presents(JSON.stringify({ credential: token }))).toBe(true);
    expect(presents('{"credential":"\\u0062oot-token-1"}')).toBe(true);
    expect(presents(JSON.stringify({ credential: `  ${token}\n` }))).toBe(true);
    expect(presents("subject_token=%62oot-token-1")).toBe(true);
    expect(presents(JSON.stringify({ subject_token: token }))).toBe(true);
    expect(
      presents(
        JSON.stringify({
          authorization: { client_id: "c", state: "s" },
          decision: { _tag: "pairing-code", access: "full-access", code: ` ${token} ` },
        }),
      ),
    ).toBe(true);

    expect(presents(JSON.stringify({ credential: "a-pairing-token" }))).toBe(false);
    expect(presents("subject_token=a-pairing-token")).toBe(false);
    // DPoP renewal at `/oauth/token` passes a 2-part access token as `subject_token`; must never be mistaken for the
    // bootstrap token even if it appears as a substring, while an exact bootstrap `subject_token` is still refused.
    expect(
      presents(
        `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Atoken-exchange&subject_token=eyJ2IjoxLCJzaWQiOiJ4In0.${token}-sig&subject_token_type=urn%3Aietf%3Aparams%3Aoauth%3Atoken-type%3Aaccess_token`,
      ),
    ).toBe(false);
    expect(
      presents(
        `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Atoken-exchange&subject_token=${token}&subject_token_type=urn%3At3%3Aparams%3Aoauth%3Atoken-type%3Aenvironment-bootstrap`,
      ),
    ).toBe(true);
    expect(Pairing.BOOTSTRAP_EXCHANGE_PATHS.has("/oauth/mcp/decision")).toBe(true);
    expect(Pairing.BOOTSTRAP_EXCHANGE_PATHS.has("/api/auth/browser-session")).toBe(true);
    expect(Pairing.BOOTSTRAP_EXCHANGE_PATHS.has("/oauth/token")).toBe(true);
  });
});

describe("T3 Connect relay routes refused in the DO", () => {
  it("refuses the four relay routes across casing, percent-encoding, dot-segments, and malformed escapes", () => {
    for (const path of [
      "/api/connect/link-proof",
      "/api/connect/relay-config",
      "/api/t3-connect/health",
      "/api/t3-connect/mint-credential",
      "/api/t3-connect/mint-credential//",
      "/API/T3-Connect/Mint-Credential",
      "/api/t3-connect/mint%2Dcredential",
      "/api%2Ft3-connect%2Fhealth",
      "//api//connect//link-proof",
      "/api/connect/./link-proof",
      "/api/connect/x/../relay-config",
      "/api/connect/link-proof;x",
      "/api/connect/%6C%69%6E%6B-proof",
      "/api/t3-connect/%E0%A4%A",
      "/api/connect/%ZZ",
    ]) {
      expect(isRefusedRelayRoute(path), path).toBe(true);
    }

    for (const path of ["/api/connect/link-state", "/api/connect/unlink", "/ws", "/api/connect/link-proofs"]) {
      expect(isRefusedRelayRoute(path), path).toBe(false);
    }
  });
});
