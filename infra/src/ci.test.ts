// @effect-diagnostics globalFetch:off
import { describe, expect, it } from "vitest";
import {
  buildCiPlan,
  formatTokenMintFallbackMessage,
  isTokenMintPermissionError,
  resolveZoneIdForHostname,
  zoneNameCandidates,
} from "./ci.ts";

const BASE_ENV = {
  GITHUB_REPOSITORY: "octocat/t3flare",
  T3FLARE_ACCESS_TEAM_DOMAIN: "octocat.cloudflareaccess.com",
  T3FLARE_WORKERS_DEV_SUBDOMAIN: "octocat",
  T3FLARE_T3_TRACK: "stable",
  T3FLARE_OWNER_EMAIL: "octocat@example.com",
};

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

describe("dynamic Cloudflare zone resolution", () => {
  it("walks parent domains longest-first and matches only the active account", async () => {
    expect(zoneNameCandidates("T3.Sub.Example.COM.")).toEqual(["t3.sub.example.com", "sub.example.com", "example.com"]);

    const queried: string[] = [];
    const zone = await resolveZoneIdForHostname({
      accountId: "acc-1",
      hostname: "t3.sub.example.com",
      token: "cf-token",
      fetch: async (url) => {
        const parsed = new URL(typeof url === "string" ? url : url instanceof URL ? url.href : url.url);
        const name = parsed.searchParams.get("name") ?? "";
        queried.push(name);

        if (name === "sub.example.com") {
          return jsonResponse({
            success: true,
            result: [{ id: "wrong-account-zone", name: "sub.example.com", account: { id: "other-acc" } }],
          });
        }
        if (name === "example.com") {
          return jsonResponse({
            success: true,
            result: [{ id: "0123456789abcdef0123456789abcdef", name: "example.com", account: { id: "acc-1" } }],
          });
        }
        return jsonResponse({ success: true, result: [] });
      },
    });

    expect(queried).toEqual(["t3.sub.example.com", "sub.example.com", "example.com"]);
    expect(zone).toEqual({ id: "0123456789abcdef0123456789abcdef", name: "example.com" });
  });

  it("fails with a clear error when no zone matches or the Zones API rejects the request", async () => {
    await expect(
      resolveZoneIdForHostname({
        accountId: "acc-1",
        hostname: "t3.missing.example",
        token: "cf-token",
        fetch: async () => jsonResponse({ success: true, result: [] }),
      }),
    ).rejects.toThrow(/Cloudflare zone not found for "t3\.missing\.example"/);

    await expect(
      resolveZoneIdForHostname({
        accountId: "acc-1",
        hostname: "t3.example.com",
        token: "bad-token",
        fetch: async () => jsonResponse({ success: false, errors: [{ message: "Invalid access token" }] }, 401),
      }),
    ).rejects.toThrow(/401: Invalid access token/);
  });
});

describe("CI plan for workers.dev vs custom domain prod", () => {
  it("plans workers.dev prod with no T3FLARE_DOMAIN_ZONE_ID, no T3FLARE_FIXTURE_REPO, no bump env, and no zone policy", () => {
    const result = buildCiPlan({ env: BASE_ENV, accountId: "acc-1" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.plan.environments).toEqual(["prod"]);
    expect(result.plan.prodDomain).toBeUndefined();
    expect(result.plan.updateRepo).toBeUndefined();
    expect(result.plan.suppliedCiToken).toBeUndefined();
    expect(result.plan.prodTokenPolicies).toHaveLength(1);
    expect(result.plan.prodTokenPolicies[0]?.resources).toEqual({ "com.cloudflare.api.account.acc-1": "*" });
  });

  it("adds the zone-scoped policy when T3FLARE_DOMAIN is set and requires a resolved zoneId", () => {
    const missingZone = buildCiPlan({
      env: { ...BASE_ENV, T3FLARE_DOMAIN: "t3.example.com" },
      accountId: "acc-1",
    });
    expect(missingZone.ok).toBe(false);

    const result = buildCiPlan({
      env: { ...BASE_ENV, T3FLARE_DOMAIN: "t3.example.com" },
      accountId: "acc-1",
      zoneId: "0123456789abcdef0123456789abcdef",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.plan.prodDomain).toBe("t3.example.com");
    expect(result.plan.prodTokenPolicies).toHaveLength(2);
    expect(result.plan.prodTokenPolicies[1]?.resources).toEqual({
      "com.cloudflare.api.account.acc-1": {
        "com.cloudflare.api.account.zone.0123456789abcdef0123456789abcdef": "*",
      },
    });
  });

  it("supports --auto-bump opt-in and user-supplied CI token fallback without breaking explicit T3FLARE_UPDATE_REPO", () => {
    const autoBump = buildCiPlan({
      env: {
        ...BASE_ENV,
        T3FLARE_CI_AUTO_BUMP: "1",
        T3FLARE_CI_CLOUDFLARE_API_TOKEN: "  cf-user-token  ",
      },
      accountId: "acc-1",
    });
    expect(autoBump.ok).toBe(true);
    if (!autoBump.ok) return;
    expect(autoBump.plan.autoBump).toBe(true);
    expect(autoBump.plan.updateRepo).toBe("octocat/t3flare");
    expect(autoBump.plan.suppliedCiToken).toBe("cf-user-token");

    const explicitRepo = buildCiPlan({
      env: {
        ...BASE_ENV,
        T3FLARE_CI_AUTO_BUMP: "1",
        T3FLARE_UPDATE_REPO: "spiritledsoftware/t3flare",
      },
      accountId: "acc-1",
    });
    expect(explicitRepo.ok).toBe(true);
    if (!explicitRepo.ok) return;
    expect(explicitRepo.plan.updateRepo).toBe("spiritledsoftware/t3flare");
  });

  it("detects token-minting permission failures and formats a 1-step fallback message", () => {
    expect(isTokenMintPermissionError(new Error("AccountApiToken create failed: 403 Forbidden (10000)"))).toBe(true);
    expect(isTokenMintPermissionError(new Error("GitHub repository not found"))).toBe(false);

    const message = formatTokenMintFallbackMessage({ prodDomain: "t3.example.com" });
    expect(message).toContain("T3FLARE_CI_CLOUDFLARE_API_TOKEN=<your-token>");
    expect(message).toContain("Zone permissions (t3.example.com)");
  });
});
