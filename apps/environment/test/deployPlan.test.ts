// Deploy plan & deployment settings invariants for optional `T3FLARE_DOMAIN` on `prod`, `dev.env` scoping,
// custom-domain -> workers.dev downgrade guard (`--allow-host-change`), and actionable checkout/tag errors.
import { describe, expect, it } from "vitest";

import {
  deployPlan,
  devEnvNames,
  hostFromAccessFileContent,
  isWorkersDevHost,
  prodCheckoutProblem,
  prodServerVersionProblem,
  stageOptionalDeploySettings,
} from "../scripts/lib/deployPlan.ts";

const CORE_SETTINGS: Readonly<Record<string, string>> = {
  T3FLARE_GITHUB_APP_ID: "123456",
  T3FLARE_GITHUB_APP_PRIVATE_KEY: "-----BEGIN RSA PRIVATE KEY-----\ntest\n-----END RSA PRIVATE KEY-----",
  T3FLARE_ACCESS_TEAM_DOMAIN: "myteam.cloudflareaccess.com",
  T3FLARE_OWNER_EMAIL: "owner@example.com",
  T3FLARE_WORKERS_DEV_SUBDOMAIN: "myacct",
  T3FLARE_T3_TRACK: "stable",
};

describe("deployPlan: optional T3FLARE_DOMAIN on prod and dev.env scoping", () => {
  it("allows prod to deploy on workers.dev when T3FLARE_DOMAIN is unset", () => {
    const plan = deployPlan({
      stage: "prod",
      args: [],
      read: CORE_SETTINGS,
      env: {},
    });
    expect(plan.ok).toBe(true);
    if (plan.ok) {
      expect(plan.alchemyEnv.T3FLARE_DOMAIN).toBeUndefined();
      expect(plan.notes).toEqual([]);
    }
  });

  it("loads T3FLARE_DOMAIN from dev.env only on prod, honors shell overrides, and fails closed on non-prod process.env", () => {
    expect(stageOptionalDeploySettings("prod")).toContain("T3FLARE_DOMAIN");
    expect(stageOptionalDeploySettings("scratch")).not.toContain("T3FLARE_DOMAIN");
    expect(devEnvNames(CORE_SETTINGS, stageOptionalDeploySettings("prod"))).toContain("T3FLARE_DOMAIN");
    expect(devEnvNames(CORE_SETTINGS, stageOptionalDeploySettings("scratch"))).not.toContain("T3FLARE_DOMAIN");

    // prod reads T3FLARE_DOMAIN from dev.env (`read`).
    const fromDevEnv = deployPlan({
      stage: "prod",
      args: [],
      read: { ...CORE_SETTINGS, T3FLARE_DOMAIN: "t3.example.com" },
      env: {},
    });
    expect(fromDevEnv.ok).toBe(true);
    if (fromDevEnv.ok) expect(fromDevEnv.alchemyEnv.T3FLARE_DOMAIN).toBe("t3.example.com");

    // Shell T3FLARE_DOMAIN wins over dev.env (including explicit empty string to deploy on workers.dev).
    const shellOverride = deployPlan({
      stage: "prod",
      args: [],
      read: { ...CORE_SETTINGS, T3FLARE_DOMAIN: "old.example.com" },
      env: { T3FLARE_DOMAIN: "new.example.com" },
    });
    expect(shellOverride.ok).toBe(true);
    if (shellOverride.ok) expect(shellOverride.alchemyEnv.T3FLARE_DOMAIN).toBe("new.example.com");

    const shellCleared = deployPlan({
      stage: "prod",
      args: [],
      read: { ...CORE_SETTINGS, T3FLARE_DOMAIN: "t3.example.com" },
      env: { T3FLARE_DOMAIN: "" },
    });
    expect(shellCleared.ok).toBe(true);
    if (shellCleared.ok) expect(shellCleared.alchemyEnv.T3FLARE_DOMAIN).toBeUndefined();

    // Malformed T3FLARE_DOMAIN fails closed.
    const malformed = deployPlan({
      stage: "prod",
      args: [],
      read: { ...CORE_SETTINGS, T3FLARE_DOMAIN: "not a hostname" },
      env: {},
    });
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) expect(malformed.error).toContain("T3FLARE_DOMAIN");

    // Non-prod strips stray read.T3FLARE_DOMAIN, but still fails closed if exported in process.env.
    const nonProdReadOnly = deployPlan({
      stage: "scratch",
      args: [],
      read: { ...CORE_SETTINGS, T3FLARE_DOMAIN: "t3.example.com" },
      env: {},
    });
    expect(nonProdReadOnly.ok).toBe(true);
    if (nonProdReadOnly.ok) expect(nonProdReadOnly.alchemyEnv.T3FLARE_DOMAIN).toBeUndefined();

    const nonProdEnv = deployPlan({
      stage: "scratch",
      args: [],
      read: CORE_SETTINGS,
      env: { T3FLARE_DOMAIN: "t3.example.com" },
    });
    expect(nonProdEnv.ok).toBe(false);
    if (!nonProdEnv.ok) expect(nonProdEnv.error).toContain("only prod has a custom domain");
  });
});

describe("deployPlan: prod custom-domain -> workers.dev downgrade guard", () => {
  it("blocks downgrading an existing custom-domain prod to workers.dev unless --allow-host-change is passed", () => {
    const blocked = deployPlan({
      stage: "prod",
      args: [],
      read: CORE_SETTINGS,
      env: {},
      priorHost: "t3.example.com",
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.error).toContain("t3.example.com");
      expect(blocked.error).toContain("t3flare-environment-prod.myacct.workers.dev");
      expect(blocked.error).toContain("--allow-host-change");
    }

    const allowed = deployPlan({
      stage: "prod",
      args: ["--allow-host-change"],
      read: CORE_SETTINGS,
      env: {},
      priorHost: "t3.example.com",
    });
    expect(allowed.ok).toBe(true);
    if (allowed.ok) {
      expect(allowed.alchemyEnv.T3FLARE_DOMAIN).toBeUndefined();
      expect(allowed.notes).toEqual([
        "downgrading prod host from t3.example.com to t3flare-environment-prod.myacct.workers.dev (--allow-host-change)",
      ]);
    }
  });

  it("allows upgrading workers.dev -> custom domain, staying on workers.dev, and keeping a custom domain without --allow-host-change", () => {
    const upgrade = deployPlan({
      stage: "prod",
      args: [],
      read: { ...CORE_SETTINGS, T3FLARE_DOMAIN: "t3.example.com" },
      env: {},
      priorHost: "t3flare-environment-prod.myacct.workers.dev",
    });
    expect(upgrade.ok).toBe(true);

    const stayWorkersDev = deployPlan({
      stage: "prod",
      args: [],
      read: CORE_SETTINGS,
      env: {},
      priorHost: "t3flare-environment-prod.myacct.workers.dev",
    });
    expect(stayWorkersDev.ok).toBe(true);

    const stayCustomDomain = deployPlan({
      stage: "prod",
      args: [],
      read: { ...CORE_SETTINGS, T3FLARE_DOMAIN: "t3.example.com" },
      env: {},
      priorHost: "t3.example.com",
    });
    expect(stayCustomDomain.ok).toBe(true);
  });

  it("extracts prior host from access file content and distinguishes workers.dev from custom domains", () => {
    expect(hostFromAccessFileContent(JSON.stringify({ url: "https://T3.Example.com" }))).toBe("t3.example.com");
    expect(
      hostFromAccessFileContent(JSON.stringify({ url: "https://t3flare-environment-prod.myacct.workers.dev" })),
    ).toBe("t3flare-environment-prod.myacct.workers.dev");
    expect(hostFromAccessFileContent("not json")).toBeUndefined();
    expect(hostFromAccessFileContent(JSON.stringify({}))).toBeUndefined();

    expect(isWorkersDevHost("t3flare-environment-prod.myacct.workers.dev")).toBe(true);
    expect(isWorkersDevHost("t3.example.com")).toBe(false);
  });
});

describe("prod checkout and serverVersion actionable error messages", () => {
  it("reports exact 1-line fix commands for non-main branches, dirty trees, and untagged t3code pins", () => {
    expect(prodCheckoutProblem({ branch: "refs/heads/main", dirty: false })).toBeUndefined();
    expect(prodCheckoutProblem({ branch: "refs/heads/feat/x", dirty: false })).toContain("git switch main");
    expect(prodCheckoutProblem({ branch: "refs/heads/", dirty: false })).toContain("(detached HEAD)");
    expect(prodCheckoutProblem({ branch: "refs/heads/main", dirty: true })).toContain("git stash");
    expect(prodCheckoutProblem({ branch: "refs/heads/feat/x", dirty: true })).toContain("git switch main");

    expect(prodServerVersionProblem({ track: "stable", exact: true })).toBeUndefined();
    const untagged = prodServerVersionProblem({ track: "stable", exact: false });
    expect(untagged).toContain("stable");
    expect(untagged).toContain("git -C t3code fetch --tags");
  });
});
