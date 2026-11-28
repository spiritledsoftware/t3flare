// Unit tests for shared CLI sign-in & Auth runner constants and validators (SPI-1461, ADR-0051).
import { describe, expect, it } from "vitest";

import {
  AUTH_RUNNER,
  AUTH_RUNNER_ALARM_MS,
  AUTH_TIMEOUT_MS,
  decodedBase64Bytes,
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

describe("authRunner constants", () => {
  it("uses a reserved colon-prefixed name and alarm past AUTH_TIMEOUT_MS", () => {
    expect(AUTH_RUNNER).toMatch(/^t3flare:/);
    expect(MAX_CLI_SIGN_IN_BYTES).toBe(1024 * 1024);
    expect(AUTH_TIMEOUT_MS).toBe(300_000);
    expect(AUTH_RUNNER_ALARM_MS).toBe(360_000);
    expect(AUTH_RUNNER_ALARM_MS).toBeGreaterThan(AUTH_TIMEOUT_MS);
  });
});

describe("normalizeCliSignInPath", () => {
  it("accepts clean relative paths including dotfiles and nested paths", () => {
    expect(normalizeCliSignInPath("oauth_creds.json")).toBe("oauth_creds.json");
    expect(normalizeCliSignInPath(".credentials.json")).toBe(".credentials.json");
    expect(normalizeCliSignInPath(".gemini/oauth_creds.json")).toBe(".gemini/oauth_creds.json");
    expect(normalizeCliSignInPath("./sub//nested/./file.json")).toBe("sub/nested/file.json");
  });

  it("rejects traversal, absolute paths, backslashes, null bytes, and directory paths", () => {
    for (const bad of [
      "",
      ".",
      "./",
      "/",
      "/etc/passwd",
      "/var/lib/t3flare/cli/x",
      "../secret",
      "a/../b",
      "a/..",
      "..",
      "a\\b",
      "..\\secret",
      "a\0b.json",
      "a\nb.json",
      "dir/",
      "__proto__",
      "sub/__proto__",
      "__proto__/oauth_creds.json",
    ]) {
      expect(() => normalizeCliSignInPath(bad), `expected ${JSON.stringify(bad)} to throw`).toThrow();
    }
  });
});

describe("normalizeCliSignInRoot", () => {
  it("normalizes relative capture roots and rejects traversal or absolute paths", () => {
    expect(normalizeCliSignInRoot("")).toBe("");
    expect(normalizeCliSignInRoot(".")).toBe("");
    expect(normalizeCliSignInRoot("./.gemini/")).toBe(".gemini");
    expect(normalizeCliSignInRoot(".claude")).toBe(".claude");
    expect(() => normalizeCliSignInRoot("/root/.gemini")).toThrow(/relative/);
    expect(() => normalizeCliSignInRoot("../escape")).toThrow(/\.\./);
  });
});

describe("validateCliSignInBundle", () => {
  it("validates base64 payloads up to exactly 1 MiB and rejects oversized or malformed bundles", () => {
    const exact = toBase64(new Uint8Array(MAX_CLI_SIGN_IN_BYTES));
    const ok = validateCliSignInBundle({ files: { ".gemini/oauth_creds.json": exact } });
    expect(ok.fileCount).toBe(1);
    expect(ok.totalBytes).toBe(MAX_CLI_SIGN_IN_BYTES);

    const over = toBase64(new Uint8Array(MAX_CLI_SIGN_IN_BYTES + 1));
    expect(() => validateCliSignInBundle({ files: { "oauth_creds.json": over } })).toThrow(/MAX_CLI_SIGN_IN_BYTES/);

    // Duplicate after normalization
    expect(() =>
      validateCliSignInBundle({
        files: { "a.json": btoa("1"), "./a.json": btoa("2") },
      }),
    ).toThrow(/duplicate/);

    // Invalid base64
    expect(() => validateCliSignInBundle({ files: { "a.json": "not!base64" } })).toThrow(/base64/);
    expect(decodedBase64Bytes("")).toBe(0);
    expect(decodedBase64Bytes(btoa("hi"))).toBe(2);
  });
});

describe("validateLoopbackCallbackUrl", () => {
  it("accepts strict http://127.0.0.1:<port>/... URLs with port >= 1024", () => {
    const valid = validateLoopbackCallbackUrl("http://127.0.0.1:45678/oauth2callback?code=abc&state=xyz");
    expect(valid.port).toBe(45678);
    expect(valid.path).toBe("/oauth2callback?code=abc&state=xyz");

    const minPort = validateLoopbackCallbackUrl("http://127.0.0.1:1024/");
    expect(minPort.port).toBe(1024);
    expect(minPort.path).toBe("/");
  });

  it("rejects non-loopback, localhost, ipv6, low ports, credentials, fragments, https, and obfuscated IPs", () => {
    const secretQuery = "?code=SUPER_SECRET_CODE_999&state=s";
    for (const bad of [
      "",
      `https://127.0.0.1:45678/cb${secretQuery}`,
      `http://localhost:45678/cb${secretQuery}`,
      `http://[::1]:45678/cb${secretQuery}`,
      `http://127.0.0.2:45678/cb${secretQuery}`,
      `http://127.1:45678/cb${secretQuery}`,
      `http://0x7f000001:45678/cb${secretQuery}`,
      `http://example.com:45678/cb${secretQuery}`,
      `http://127.0.0.1/cb${secretQuery}`,
      `http://127.0.0.1:80/cb${secretQuery}`,
      `http://127.0.0.1:1023/cb${secretQuery}`,
      `http://127.0.0.1:65536/cb${secretQuery}`,
      `http://user:pass@127.0.0.1:45678/cb${secretQuery}`,
      `http://@127.0.0.1:45678/cb${secretQuery}`,
      `http://127.0.0.1:45678/cb${secretQuery}#frag`,
      `http://127.0.0.1:45678/cb${secretQuery}#`,
      `http://127.0.0.1:45678/cb\r\nEvil: 1`,
      `http://127.0.0.1:45678/${"a".repeat(MAX_CALLBACK_URL_LENGTH)}`,
    ]) {
      let caught: unknown;
      try {
        validateLoopbackCallbackUrl(bad);
      } catch (error) {
        caught = error;
      }
      expect(caught, `expected ${bad.slice(0, 60)} to throw`).toBeInstanceOf(Error);
      // Error messages must never leak sensitive query parameters.
      expect((caught as Error).message).not.toContain("SUPER_SECRET_CODE_999");
    }
  });
});
