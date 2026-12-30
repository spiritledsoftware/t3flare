// @effect-diagnostics nodeBuiltinImport:off -- unit test for local dev.env merging and secret isolation.
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseDevEnvValues, withDevEnvValues } from "../github-app.ts";
import { resolveOnboardConfig, writeOnboardConfig } from "./config.ts";
import { withoutDevEnvKeys } from "./shared.ts";

const FAKE_PEM = "-----BEGIN RSA PRIVATE KEY-----\nLINE1\nLINE2\n-----END RSA PRIVATE KEY-----\n";

describe("dev.env config merging and secret isolation", () => {
  it("merges Deployment config at 0600 without clobbering unrelated keys or leaking secrets in the result", async () => {
    const dir = mkdtempSync(join(tmpdir(), "onboard-config-"));
    const devEnvPath = join(dir, "dev.env");

    const initial = withDevEnvValues("# owner notes\nUNRELATED_KEY=keep-me\n", {
      T3FLARE_GITHUB_APP_ID: "987654",
      T3FLARE_GITHUB_APP_PRIVATE_KEY: FAKE_PEM,
      T3FLARE_DOMAIN: "old.example.com",
    });
    writeFileSync(devEnvPath, initial, { mode: 0o600 });

    const resolved = resolveOnboardConfig({
      existing: parseDevEnvValues(initial),
      discovered: {
        workersDevSubdomain: "octocat",
        accessTeamDomain: "octocat.cloudflareaccess.com",
        ownerEmail: "octocat@example.com",
      },
      overrides: {
        clearDomain: true,
      },
    });

    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.config).toEqual({
      T3FLARE_WORKERS_DEV_SUBDOMAIN: "octocat",
      T3FLARE_ACCESS_TEAM_DOMAIN: "octocat.cloudflareaccess.com",
      T3FLARE_OWNER_EMAIL: "octocat@example.com",
      T3FLARE_T3_TRACK: "stable",
    });

    const written = await writeOnboardConfig({
      devEnvPath,
      config: resolved.config,
      clearDomain: true,
    });

    // JSON output must never include unrelated secret values from dev.env.
    const serialized = JSON.stringify(written);
    expect(serialized).not.toContain("BEGIN RSA PRIVATE KEY");
    expect(serialized).not.toContain("987654");

    // File keeps 0600 permissions, comments, and unrelated secrets intact while removing cleared T3FLARE_DOMAIN.
    expect(statSync(devEnvPath).mode & 0o777).toBe(0o600);
    const onDisk = readFileSync(devEnvPath, "utf8");
    expect(onDisk).toContain("# owner notes");
    const parsed = parseDevEnvValues(onDisk);
    expect(parsed.UNRELATED_KEY).toBe("keep-me");
    expect(parsed.T3FLARE_GITHUB_APP_ID).toBe("987654");
    expect(parsed.T3FLARE_GITHUB_APP_PRIVATE_KEY).toBe(FAKE_PEM);
    expect(parsed.T3FLARE_DOMAIN).toBeUndefined();
    expect(parsed.T3FLARE_WORKERS_DEV_SUBDOMAIN).toBe("octocat");
    expect(parsed.T3FLARE_T3_TRACK).toBe("stable");
  });

  it("removes multi-line single-quoted keys cleanly via withoutDevEnvKeys", () => {
    const text = withDevEnvValues("KEEP=1\n", {
      DROP_MULTI: FAKE_PEM,
      KEEP_AFTER: "yes",
    });
    const cleaned = withoutDevEnvKeys(text, ["DROP_MULTI"]);
    const parsed = parseDevEnvValues(cleaned);
    expect(parsed).toEqual({ KEEP: "1", KEEP_AFTER: "yes" });
  });
});
