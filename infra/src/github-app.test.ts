// @effect-diagnostics nodeBuiltinImport:off globalFetch:off -- the dev.env is read back by a real bash, and GitHub API calls are mocked.
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  GITHUB_APP_NAME_MAX_LENGTH,
  checkExistingGitHubApp,
  defaultGitHubAppName,
  isManifestCode,
  manifestConversionUrl,
  parseDevEnvValues,
  pickAvailableAppName,
  pollForInstallation,
  withDevEnvValues,
} from "./github-app.ts";

/** What `set -a; . file` gives bash for `name`, as a deploy from a workstation loads dev.env. */
const sourced = (text: string, name: string): string => {
  const file = join(mkdtempSync(join(tmpdir(), "dev-env-")), "dev.env");

  writeFileSync(file, text);

  return execFileSync("bash", ["-c", `set -a; . "$1"; set +a; printf '%s' "\${${name}}"`, "-", file], {
    encoding: "utf8",
  });
};

const KEY = "-----BEGIN RSA PRIVATE KEY-----\nMIIEow'IBAAKCAQEA\nzz$HOME`x`\n-----END RSA PRIVATE KEY-----\n";

const { privateKey: TEST_PEM } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

describe("the dev.env the setup writes the app's secrets into", () => {
  it("gets them at its end, each read back by bash as written, the key over its lines", () => {
    const written = withDevEnvValues("MODEL_PROXY_URL=https://api.example\n", {
      GITHUB_APP_ID: "123456",
      GITHUB_APP_PRIVATE_KEY: KEY,
    });

    expect(written.startsWith("MODEL_PROXY_URL=https://api.example\n")).toBe(true);
    expect(sourced(written, "GITHUB_APP_ID")).toBe("123456");
    expect(sourced(written, "GITHUB_APP_PRIVATE_KEY")).toBe(KEY);
    expect(sourced(written, "MODEL_PROXY_URL")).toBe("https://api.example");
    expect(parseDevEnvValues(written)).toEqual({
      MODEL_PROXY_URL: "https://api.example",
      GITHUB_APP_ID: "123456",
      GITHUB_APP_PRIVATE_KEY: KEY,
    });
  });

  it("replaces the values it had, a key over several lines included, and keeps every other line", () => {
    const before = withDevEnvValues("A=1\n# a note\n", {
      GITHUB_APP_ID: "1",
      GITHUB_APP_PRIVATE_KEY: KEY,
    });

    const after = withDevEnvValues(`${before}B=2`, {
      GITHUB_APP_ID: "2",
      GITHUB_APP_PRIVATE_KEY: "new key",
    });

    expect(after).toBe("A=1\n# a note\nGITHUB_APP_ID='2'\nGITHUB_APP_PRIVATE_KEY='new key'\nB=2\n");
  });
});

describe("the registration's code the setup exchanges for the app", () => {
  it("goes into the conversion URL as it is when GitHub could have handed it out", () => {
    expect(manifestConversionUrl("a180b1a3d263c81bc6441d7b990bae27d4c10679")).toBe(
      "https://api.github.com/app-manifests/a180b1a3d263c81bc6441d7b990bae27d4c10679/conversions",
    );
  });

  it("is refused when it could reach another path or host", () => {
    for (const code of ["", "../../user", "a/b", "a?b", "a#b", "a%2Fb", "@evil.example", "a b", "x".repeat(129)]) {
      expect(isManifestCode(code)).toBe(false);
      expect(() => manifestConversionUrl(code)).toThrow(/not one it hands out/);
    }
  });
});

describe("default app naming and collision fallback", () => {
  it("defaults to t3flare-<login> bounded to GitHub's 34-char limit", () => {
    expect(defaultGitHubAppName("IanPascoe")).toBe("t3flare-ianpascoe");
    const longName = defaultGitHubAppName("a-very-long-github-username-exceeding-limit", "ab12");
    expect(longName.length).toBeLessThanOrEqual(GITHUB_APP_NAME_MAX_LENGTH);
    expect(longName.endsWith("-ab12")).toBe(true);
  });

  it("falls back to a collision suffix when the default slug is already taken", async () => {
    const probed: string[] = [];
    const suffixes = ["1a2b", "3c4d"];
    const name = await pickAvailableAppName({
      login: "octocat",
      randomSuffix: () => suffixes.shift() ?? "ffff",
      fetch: async (url) => {
        probed.push(url);
        if (url.endsWith("/apps/t3flare-octocat")) return jsonResponse({ slug: "t3flare-octocat" }, 200);
        if (url.endsWith("/apps/t3flare-octocat-1a2b")) return jsonResponse({ slug: "t3flare-octocat-1a2b" }, 200);
        return jsonResponse({ message: "Not Found" }, 404);
      },
    });

    expect(name).toBe("t3flare-octocat-3c4d");
    expect(probed).toEqual([
      "https://api.github.com/apps/t3flare-octocat",
      "https://api.github.com/apps/t3flare-octocat-1a2b",
      "https://api.github.com/apps/t3flare-octocat-3c4d",
    ]);
  });
});

describe("idempotent check and installation polling", () => {
  const FIXED_NOW = Date.parse("2026-12-30T12:00:00Z");
  const TOKEN_EXPIRY = "2026-12-30T13:00:00Z";

  it("short-circuits when existing credentials have an active personal or org installation", async () => {
    expect(await checkExistingGitHubApp({})).toEqual({ status: "missing" });

    const ready = await checkExistingGitHubApp({
      appId: "42",
      privateKey: TEST_PEM,
      now: () => FIXED_NOW,
      fetch: async (url) => {
        if (url.endsWith("/app")) return jsonResponse({ owner: { login: "octocat" }, slug: "t3flare-octocat" });
        if (url.includes("/app/installations?")) {
          return jsonResponse([{ id: 700, account: { login: "acme-org" } }]);
        }
        if (url.endsWith("/app/installations/700/access_tokens")) {
          return jsonResponse({ token: "ghs_org_token", expires_at: TOKEN_EXPIRY });
        }
        return jsonResponse({ message: "unexpected" }, 404);
      },
    });

    expect(ready).toEqual({
      status: "ready",
      appId: "42",
      appAccount: "octocat",
      accounts: ["acme-org"],
      problems: [],
    });
  });

  it("auto-polls until any personal or org installation appears, and times out cleanly if none arrives", async () => {
    let clock = FIXED_NOW;
    let calls = 0;

    const result = await pollForInstallation({
      appId: "42",
      privateKey: TEST_PEM,
      intervalMs: 2_000,
      timeoutMs: 10_000,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      fetch: async (url) => {
        if (url.endsWith("/app")) return jsonResponse({ owner: { login: "octocat" }, slug: "t3flare-octocat" });
        if (url.includes("/app/installations?")) {
          calls++;
          return calls < 3 ? jsonResponse([]) : jsonResponse([{ id: 900, account: { login: "my-org" } }]);
        }
        if (url.endsWith("/app/installations/900/access_tokens")) {
          return jsonResponse({ token: "ghs_polled", expires_at: TOKEN_EXPIRY });
        }
        return jsonResponse({ message: "unexpected" }, 404);
      },
    });

    expect(calls).toBe(3);
    expect(result.accounts).toEqual(["my-org"]);
    expect(result.appAccount).toBe("octocat");

    let timeoutClock = FIXED_NOW;
    await expect(
      pollForInstallation({
        appId: "42",
        privateKey: TEST_PEM,
        intervalMs: 2_000,
        timeoutMs: 4_000,
        now: () => timeoutClock,
        sleep: async (ms) => {
          timeoutClock += ms;
        },
        fetch: async (url) => {
          if (url.endsWith("/app")) return jsonResponse({ owner: { login: "octocat" } });
          return jsonResponse([]);
        },
      }),
    ).rejects.toThrow(/Timed out after 4 s/);
  });
});
