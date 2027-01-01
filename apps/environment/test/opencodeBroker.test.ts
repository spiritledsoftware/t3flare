// OpenCode Console RFC 8628 OAuth client & single-flight broker invariants (ADR-0051):
// - Relative `verification_uri_complete` resolved against `${server}/`, non-HTTPS / cross-origin URLs rejected;
// - RFC 8628 polling (`authorization_pending`, `slow_down` capped at 60s, `expired_token`, `access_denied`, org selection);
// - Single-flight concurrency under rotating single-use refresh tokens, seal-before-return, 15s forced-refresh dedupe;
// - `invalid_grant` clears sealed credential + catalog cache + marks signed out; transient outage preserves credential;
// - `signOut` revokes best-effort and always clears sealed credential, pending attempt, status, and catalog cache;
// - Real `refresh_token` never leaves the broker (`directAccess`, `directLaunchCredential`, status).
import { OPENCODE_CONSOLE_URL } from "@t3flare/models/relay";
import { describe, expect, it } from "vitest";

import { resolveOpenCodeVerificationUrl, selectOpenCodeOrg } from "../src/credentials/opencodeAuth.ts";
import {
  createOpenCodeBroker,
  openCodeCatalogCacheKey,
  openCodeCredentialName,
  openCodeRefreshMarginMs,
} from "../src/credentials/opencodeBroker.ts";
import { sealedStore } from "../src/credentials/sealed.ts";

const makeKv = () => {
  const map = new Map<string, unknown>();
  return {
    map,
    get: <T>(key: string) => map.get(key) as T | undefined,
    put: <T>(key: string, value: T) => void map.set(key, value),
    delete: (key: string) => map.delete(key),
    list: () => new Map(map),
  };
};

const TEST_KEY = "a".repeat(64);
const INSTANCE_ID = "opencode";

describe("OpenCode OAuth URL & org selection", () => {
  it("resolves relative verification_uri_complete against Console server and rejects non-HTTPS or cross-origin URLs", () => {
    expect(
      resolveOpenCodeVerificationUrl(
        "/console/device?user_code=ABCD-1234&client_id=opencode-cli",
        "https://opencode.ai/console",
      ),
    ).toBe("https://opencode.ai/console/device?user_code=ABCD-1234&client_id=opencode-cli");
    expect(
      resolveOpenCodeVerificationUrl("http://opencode.ai/console/device", "https://opencode.ai/console", false),
    ).toBeUndefined();
    expect(
      resolveOpenCodeVerificationUrl("https://evil.example/console/device", "https://opencode.ai/console", false),
    ).toBeUndefined();
    expect(resolveOpenCodeVerificationUrl("javascript:alert(1)", "https://opencode.ai/console", false)).toBeUndefined();
  });

  it("selects token org_id when present, otherwise sorts orgs by name then id", () => {
    const orgs = [
      { id: "org_z", name: "Zeta" },
      { id: "org_b", name: "Alpha" },
      { id: "org_a", name: "Alpha" },
    ];
    expect(selectOpenCodeOrg(orgs, "org_z")).toEqual({ orgId: "org_z", orgName: "Zeta" });
    expect(selectOpenCodeOrg(orgs, null)).toEqual({ orgId: "org_a", orgName: "Alpha" });
  });
});

describe("OpenCode single-flight OAuth broker", () => {
  it("completes RFC 8628 device flow with slow_down backoff, seals tokens, and never leaks refresh_token", async () => {
    const kv = makeKv();
    let clock = 1_700_000_000_000;
    let pollCount = 0;

    const fakeFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/auth/device/code")) {
        return new Response(
          JSON.stringify({
            device_code: "dev_secret_1",
            user_code: "WXYZ-9876",
            verification_uri_complete: "/console/device?user_code=WXYZ-9876&client_id=opencode-cli",
            expires_in: 600,
            interval: 5,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/auth/device/token")) {
        pollCount++;
        if (pollCount === 1) {
          return new Response(JSON.stringify({ error: "authorization_pending" }), { status: 400 });
        }
        if (pollCount === 2) {
          return new Response(JSON.stringify({ error: "slow_down" }), { status: 400 });
        }
        return new Response(
          JSON.stringify({
            access_token: "syn-access-1",
            refresh_token: "syn-refresh-1-never-leaves-do",
            expires_in: 3600,
            org_id: "org_2",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/api/user")) {
        return new Response(JSON.stringify({ id: "usr_1", email: "owner@example.com" }), { status: 200 });
      }
      if (url.endsWith("/api/orgs")) {
        return new Response(
          JSON.stringify([
            { id: "org_1", name: "First Org" },
            { id: "org_2", name: "Chosen Org" },
          ]),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const broker = createOpenCodeBroker({
      kv,
      sealed: sealedStore(kv, TEST_KEY, () => clock),
      vendor: { fetch: fakeFetch, now: () => clock },
      now: () => clock,
    });

    const started = await broker.start(INSTANCE_ID);
    expect(started.authorizeUrl).toBe("https://opencode.ai/console/device?user_code=WXYZ-9876&client_id=opencode-cli");
    expect(started.userCode).toBe("WXYZ-9876");

    // Advance past initial 5s interval -> authorization_pending
    clock += 5_000;
    const p1 = await broker.poll(INSTANCE_ID);
    expect(p1).toMatchObject({ ok: false, waiting: true, intervalMs: 5_000 });

    // Advance 5s -> slow_down (+5s => 10s)
    clock += 5_000;
    const p2 = await broker.poll(INSTANCE_ID);
    expect(p2).toMatchObject({ ok: false, waiting: true, intervalMs: 10_000 });

    // Advance 10s -> token grant
    clock += 10_000;
    const p3 = await broker.poll(INSTANCE_ID);
    expect(p3.ok).toBe(true);
    expect(broker.status(INSTANCE_ID)).toMatchObject({
      signedIn: true,
      email: "owner@example.com",
      orgId: "org_2",
      orgName: "Chosen Org",
    });

    // Status, directAccess, and directLaunchCredential NEVER contain the real refresh token.
    const direct = await broker.directAccess(INSTANCE_ID);
    expect(direct).toEqual({
      ok: true,
      access: "syn-access-1",
      expiresAt: clock + 3_600_000,
      orgId: "org_2",
    });
    const launch = await broker.directLaunchCredential(INSTANCE_ID);
    expect(launch.ok).toBe(true);
    if (!launch.ok) throw new Error(launch.message);
    const decodedAuth = JSON.parse(
      Buffer.from(launch.authFiles["opencode-auth.json"]!, "base64").toString("utf8"),
    ) as Array<{
      value: { refresh: string; access: string; metadata: { server: string } };
    }>;
    expect(decodedAuth[0]!.value.refresh).toBe("");
    expect(decodedAuth[0]!.value.access).toBe("syn-access-1");
    expect(decodedAuth[0]!.value.metadata.server).toBe(OPENCODE_CONSOLE_URL);
    expect(JSON.stringify({ status: broker.status(INSTANCE_ID), direct, launch, decodedAuth })).not.toContain(
      "syn-refresh-1-never-leaves-do",
    );
  });

  it("serializes concurrent refreshes on single-use rotating tokens, seals before returning, and dedupes forced refreshes", async () => {
    const kv = makeKv();
    let clock = 1_700_000_000_000;
    let activeRefresh = "syn-refresh-v1";
    let refreshCalls = 0;
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });

    const sealed = sealedStore(kv, TEST_KEY, () => clock);
    await sealed.put(
      openCodeCredentialName(INSTANCE_ID),
      JSON.stringify({
        type: "oauth",
        access: "syn-access-v1",
        refresh: activeRefresh,
        expiresAt: clock + 60_000, // within 6m margin for 1h TTL -> needs refresh
        ttlMs: 3_600_000,
        accountId: "u1",
        email: "owner@example.com",
        orgId: "org_1",
        orgName: "Org",
      }),
    );

    const fakeFetch: typeof fetch = async (_input, init) => {
      refreshCalls++;
      const rawBody = typeof init?.body === "string" ? init.body : "{}";
      const parsed = JSON.parse(rawBody) as { refresh_token: string };
      if (parsed.refresh_token !== activeRefresh) {
        return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
      }
      if (refreshCalls === 1) await refreshGate;
      activeRefresh = `syn-refresh-v${refreshCalls + 1}`;
      return new Response(
        JSON.stringify({
          access_token: `syn-access-v${refreshCalls + 1}`,
          refresh_token: activeRefresh,
          expires_in: 3600,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const broker = createOpenCodeBroker({
      kv,
      sealed,
      vendor: { fetch: fakeFetch, now: () => clock },
      now: () => clock,
    });

    // Fire 5 concurrent access() calls while near expiry — only ONE upstream refresh must run.
    const pending = Promise.all(Array.from({ length: 5 }, () => broker.directAccess(INSTANCE_ID)));
    releaseRefresh();
    const results = await pending;
    expect(refreshCalls).toBe(1);
    for (const r of results) {
      expect(r).toEqual({
        ok: true,
        access: "syn-access-v2",
        expiresAt: clock + 3_600_000,
        orgId: "org_1",
      });
    }
    // Verify rotated refresh token was already sealed before returning.
    const sealedRaw = await sealed.open(openCodeCredentialName(INSTANCE_ID));
    expect(JSON.parse(sealedRaw!).refresh).toBe("syn-refresh-v2");

    // Forced refresh within 15s dedupe window does not call upstream again.
    clock += 5_000;
    const deduped = await broker.directAccess(INSTANCE_ID, { force: true });
    expect(deduped.ok).toBe(true);
    expect(refreshCalls).toBe(1);

    // Past 15s dedupe window, force: true performs a single refresh.
    clock += 11_000;
    const forced = await broker.directAccess(INSTANCE_ID, { force: true });
    expect(forced).toMatchObject({ ok: true, access: "syn-access-v3" });
    expect(refreshCalls).toBe(2);
  });

  it("handles transient failure without losing credential, clears everything on invalid_grant, and always clears on signOut", async () => {
    const kv = makeKv();
    let clock = 1_700_000_000_000;
    let mode: "transient" | "invalid_grant" | "revoke_fail" = "transient";
    let revokeCalls = 0;

    const sealed = sealedStore(kv, TEST_KEY, () => clock);
    const seed = async (expiresAt: number) => {
      await sealed.put(
        openCodeCredentialName(INSTANCE_ID),
        JSON.stringify({
          type: "oauth",
          access: "syn-access-still-valid",
          refresh: "syn-refresh-1",
          expiresAt,
          ttlMs: 3_600_000,
          accountId: "u1",
          email: "owner@example.com",
          orgId: "org_1",
          orgName: "Org",
        }),
      );
      kv.put(openCodeCatalogCacheKey(INSTANCE_ID), { v: 1, source: "auth-runner", models: [], updatedAt: clock });
    };

    const fakeFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/auth/oauth/revoke")) {
        revokeCalls++;
        if (mode === "revoke_fail") throw new Error("network down");
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (mode === "transient") return new Response("unavailable", { status: 503 });
      return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
    };

    const broker = createOpenCodeBroker({
      kv,
      sealed,
      vendor: { fetch: fakeFetch, now: () => clock },
      now: () => clock,
    });

    // Adaptive margin stays strictly above opencode v2.6.7's 5m threshold for any TTL > 5m, with 30s floor for tiny TTLs.
    expect(openCodeRefreshMarginMs(3_600_000)).toBe(360_000);
    expect(openCodeRefreshMarginMs(600_000)).toBe(360_000); // 10m TTL -> 6m margin (> 5m, prevents refresh spin-loop)
    expect(openCodeRefreshMarginMs(330_000)).toBe(300_000); // 5.5m TTL -> 5m margin (ttl - 30s)
    expect(openCodeRefreshMarginMs(60_000)).toBe(30_000);

    // secrets(instanceId) exposes named refresh_token for Environment DO leak-check hashing only.
    await seed(clock + 3_600_000);
    expect(await broker.secrets(INSTANCE_ID)).toEqual([
      { name: `opencode-oauth:${INSTANCE_ID}:refresh`, value: "syn-refresh-1" },
    ]);

    // Transient 503 while access token still valid: keeps sealed credential & returns valid access.
    await seed(clock + 120_000);
    const transientValid = await broker.directAccess(INSTANCE_ID);
    expect(transientValid).toMatchObject({ ok: true, access: "syn-access-still-valid" });
    expect(await sealed.open(openCodeCredentialName(INSTANCE_ID))).toBeDefined();

    // invalid_grant: wipes sealed credential, wipes catalog cache, marks status signed out.
    mode = "invalid_grant";
    const revoked = await broker.directAccess(INSTANCE_ID);
    expect(revoked).toMatchObject({ ok: false, reason: "signed_out" });
    expect(await sealed.open(openCodeCredentialName(INSTANCE_ID))).toBeUndefined();
    expect(kv.get(openCodeCatalogCacheKey(INSTANCE_ID))).toBeUndefined();
    expect(broker.status(INSTANCE_ID).signedIn).toBe(false);

    // signOut: revokes best-effort and clears everything even when revoke throws.
    await seed(clock + 3_600_000);
    mode = "revoke_fail";
    const signedOut = await broker.signOut(INSTANCE_ID);
    expect(signedOut).toEqual({ signedOut: true, revoked: false });
    expect(revokeCalls).toBe(1);
    expect(await sealed.open(openCodeCredentialName(INSTANCE_ID))).toBeUndefined();
    expect(kv.get(openCodeCatalogCacheKey(INSTANCE_ID))).toBeUndefined();
    expect(broker.status(INSTANCE_ID).signedIn).toBe(false);
    expect(await broker.secrets(INSTANCE_ID)).toEqual([]);
  });

  it("dedupes concurrent force:true refreshes on short-TTL (<18m) tokens so opencode never spin-loops", async () => {
    const kv = makeKv();
    let clock = 1_700_000_000_000;
    let activeRefresh = "syn-short-refresh-1";
    let refreshCalls = 0;

    const sealed = sealedStore(kv, TEST_KEY, () => clock);
    await sealed.put(
      openCodeCredentialName(INSTANCE_ID),
      JSON.stringify({
        type: "oauth",
        access: "syn-short-access-1",
        refresh: activeRefresh,
        expiresAt: clock + 240_000, // 4m left on a 10m TTL (opencode v2.6.7 triggers refresh at <5m)
        ttlMs: 600_000,
        accountId: "u1",
        email: "owner@example.com",
        orgId: "org_1",
        orgName: "Org",
      }),
    );

    const fakeFetch: typeof fetch = async (_input, init) => {
      refreshCalls++;
      const parsed = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as { refresh_token: string };
      if (parsed.refresh_token !== activeRefresh) {
        return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
      }
      activeRefresh = `syn-short-refresh-${refreshCalls + 1}`;
      return new Response(
        JSON.stringify({
          access_token: `syn-short-access-${refreshCalls + 1}`,
          refresh_token: activeRefresh,
          expires_in: 600,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const broker = createOpenCodeBroker({
      kv,
      sealed,
      vendor: { fetch: fakeFetch, now: () => clock },
      now: () => clock,
    });

    // Two concurrent Containers call force:true at once -> single upstream rotation, both receive the fresh 10m token.
    const [a, b] = await Promise.all([
      broker.directAccess(INSTANCE_ID, { force: true }),
      broker.directAccess(INSTANCE_ID, { force: true }),
    ]);
    expect(refreshCalls).toBe(1);
    expect(a).toEqual({ ok: true, access: "syn-short-access-2", expiresAt: clock + 600_000, orgId: "org_1" });
    expect(b).toEqual(a);
  });
});
