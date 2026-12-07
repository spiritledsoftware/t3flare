// Unit tests for shared CLI sign-in & Auth runner constants and validators (SPI-1461, ADR-0051).
import { describe, expect, it } from "vitest";

import {
  MAX_CALLBACK_URL_LENGTH,
  MAX_CLI_SIGN_IN_BYTES,
  normalizeCliSignInPath,
  normalizeCliSignInRoot,
  validateCliSignInBundle,
  validateLoopbackCallbackUrl,
} from "./authRunner.ts";

const toBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
};

describe("CLI sign-in path & bundle security", () => {
  it("rejects traversal, absolute paths, backslashes, NUL/CRLF, and prototype keys", () => {
    for (const bad of [
      "",
      ".",
      "/",
      "/etc/passwd",
      "../secret",
      "a/../b",
      "a\\b",
      "a\0b.json",
      "a\nb.json",
      "dir/",
      "__proto__",
      "__proto__/oauth_creds.json",
    ]) {
      expect(() => normalizeCliSignInPath(bad), bad).toThrow();
    }
    expect(() => normalizeCliSignInRoot("/root/.gemini")).toThrow(/relative/);
    expect(() => normalizeCliSignInRoot("../escape")).toThrow(/\.\./);
  });

  it("enforces MAX_CLI_SIGN_IN_BYTES, rejects duplicate normalized paths and bad base64", () => {
    const over = toBase64(new Uint8Array(MAX_CLI_SIGN_IN_BYTES + 1));
    expect(() => validateCliSignInBundle({ files: { "oauth_creds.json": over } })).toThrow(/MAX_CLI_SIGN_IN_BYTES/);
    expect(() => validateCliSignInBundle({ files: { "a.json": btoa("1"), "./a.json": btoa("2") } })).toThrow(
      /duplicate/,
    );
    expect(() => validateCliSignInBundle({ files: { "a.json": "not!base64" } })).toThrow(/base64/);
  });
});

describe("validateLoopbackCallbackUrl", () => {
  it("rejects non-loopback, obfuscated IPs, low ports, credentials, fragments, CRLF, and never leaks query secrets", () => {
    expect(validateLoopbackCallbackUrl("http://127.0.0.1:45678/cb?code=abc")).toMatchObject({
      port: 45678,
      path: "/cb?code=abc",
    });
    const secretQuery = "?code=SUPER_SECRET_CODE_999&state=s";
    for (const bad of [
      `https://127.0.0.1:45678/cb${secretQuery}`,
      `http://localhost:45678/cb${secretQuery}`,
      `http://[::1]:45678/cb${secretQuery}`,
      `http://127.0.0.2:45678/cb${secretQuery}`,
      `http://127.1:45678/cb${secretQuery}`,
      `http://0x7f000001:45678/cb${secretQuery}`,
      `http://example.com:45678/cb${secretQuery}`,
      `http://127.0.0.1:1023/cb${secretQuery}`,
      `http://user:pass@127.0.0.1:45678/cb${secretQuery}`,
      `http://127.0.0.1:45678/cb${secretQuery}#frag`,
      `http://127.0.0.1:45678/cb\r\nEvil: 1`,
      `http://127.0.0.1:45678/${"a".repeat(MAX_CALLBACK_URL_LENGTH)}`,
    ]) {
      let caught: unknown;
      try {
        validateLoopbackCallbackUrl(bad);
      } catch (error) {
        caught = error;
      }
      expect(caught, bad.slice(0, 60)).toBeInstanceOf(Error);
      expect((caught as Error).message).not.toContain("SUPER_SECRET_CODE_999");
    }
  });
});
