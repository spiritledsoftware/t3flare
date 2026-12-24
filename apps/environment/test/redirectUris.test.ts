// @effect-diagnostics globalDate:off
// Owner-client redirect URIs (ADR-0053): URI validation against Cloudflare Access's contract, DO KV seeded storage &
// optimistic concurrency, deploy-prod.yml tracking & lazy settlement, and deploy-time sync helpers.
import { describe, expect, it } from "vitest";

import { csrfToken } from "../src/harness/csrf.ts";
import {
  CSRF_HEADER,
  handleHarness,
  REDIRECT_URIS_API_PATH,
  REDIRECT_URIS_APPLIED_API_PATH,
} from "../src/harness/panel.ts";
import { SETTINGS_OAUTH_REDIRECT_URIS } from "../src/settings/endpointLayout.ts";
import { settingsFixture } from "./settingsFixture.ts";
import {
  REDIRECT_URIS_DEPLOY_EXPIRY_MS,
  REDIRECT_URIS_DEPLOY_WORKFLOW,
  REDIRECT_URIS_UNLISTED_MS,
  redirectUrisDeployer,
  redirectUrisRunName,
  redirectUrisStore,
  validateRedirectUris,
} from "../src/settings/redirectUris.ts";
import type { ActionsClient, WorkflowRun } from "../src/updates/actions.ts";
import { fetchLiveRedirectUris, markAppliedRedirectUris } from "../scripts/lib/redirectUrisSync.ts";

const memoryKv = () => {
  const map = new Map<string, unknown>();
  return {
    get: <T>(key: string): T | undefined => map.get(key) as T | undefined,
    put: (key: string, value: unknown) => {
      map.set(key, structuredClone(value));
    },
    delete: (key: string) => map.delete(key),
    list: () => map[Symbol.iterator](),
  };
};

describe("validateRedirectUris", () => {
  it("accepts exact https, trailing /* on https, and exact custom schemes, deduplicating in order", () => {
    const result = validateRedirectUris([
      "https://executor.sh/api/oauth/callback",
      "https://app.example.com/oauth/*",
      "cursor://anysphere.cursor-mcp/oauth/callback",
      "com.example.app:/oauth/callback",
      "https://executor.sh/api/oauth/callback",
    ]);
    expect(result).toEqual({
      ok: true,
      uris: [
        "https://executor.sh/api/oauth/callback",
        "https://app.example.com/oauth/*",
        "cursor://anysphere.cursor-mcp/oauth/callback",
        "com.example.app:/oauth/callback",
      ],
    });
    expect(validateRedirectUris([])).toEqual({ ok: true, uris: [] });
  });

  it("rejects http:// URIs with tailored loopback vs TLS errors", () => {
    const loopback = validateRedirectUris(["http://localhost:3000/callback"]);
    expect(loopback.ok).toBe(false);
    if (!loopback.ok) expect(loopback.error).toMatch(/loopback/i);

    const ipv4 = validateRedirectUris(["http://127.0.0.1:8080/cb"]);
    expect(ipv4.ok).toBe(false);
    if (!ipv4.ok) expect(ipv4.error).toMatch(/loopback/i);

    const ipv6 = validateRedirectUris(["http://[::1]:8080/cb"]);
    expect(ipv6.ok).toBe(false);
    if (!ipv6.ok) expect(ipv6.error).toMatch(/loopback/i);

    const remote = validateRedirectUris(["http://example.com/callback"]);
    expect(remote.ok).toBe(false);
    if (!remote.ok) expect(remote.error).toMatch(/https:\/\//i);
  });

  it("rejects invalid wildcards, fragments, userinfo, whitespace/control chars, and dangerous schemes", () => {
    const bad = [
      "https://*.example.com/callback",
      "https://example.com/*/callback",
      "https://example.com/cb*",
      "https://example.com/oauth/*?foo=1",
      "cursor://anysphere.cursor-mcp/*",
      "https://example.com/callback#frag",
      "https://user:pass@example.com/callback",
      "https://example.com/callback with space",
      "https://example.com/callback\n",
      "javascript:alert(1)",
      "data:text/html,hi",
      "vbscript:foo",
      "file:///etc/passwd",
      "not-a-uri",
      "",
    ];
    for (const uri of bad) {
      const result = validateRedirectUris([uri]);
      expect(result.ok, `expected ${JSON.stringify(uri)} to be rejected`).toBe(false);
    }
  });
});

describe("redirectUrisStore", () => {
  it("seeds defaults when absent, preserves explicit empty array, enforces expectedRevision, and tracks applied monotonically", () => {
    const store = redirectUrisStore(memoryKv());

    expect(store.load()).toEqual({
      uris: [...SETTINGS_OAUTH_REDIRECT_URIS],
      revision: 0,
      appliedUris: [...SETTINGS_OAUTH_REDIRECT_URIS],
      appliedRevision: 0,
    });

    const stale = store.save([], 1);
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.kind).toBe("conflict");

    const cleared = store.save([], 0);
    expect(cleared.ok).toBe(true);
    if (cleared.ok) {
      expect(cleared.state).toEqual({
        uris: [],
        revision: 1,
        appliedUris: [...SETTINGS_OAUTH_REDIRECT_URIS],
        appliedRevision: 0,
      });
    }
    // Explicit empty list stays empty and is never re-seeded.
    expect(store.load().uris).toEqual([]);

    const added = store.save(["https://example.com/cb"], 1);
    expect(added.ok).toBe(true);
    expect(store.load().revision).toBe(2);

    // Mark revision 1 applied: does not touch revision 2 or uris, advances appliedRevision to 1.
    const applied1 = store.markApplied(1, []);
    expect(applied1.appliedRevision).toBe(1);
    expect(applied1.appliedUris).toEqual([]);
    expect(applied1.revision).toBe(2);
    expect(applied1.uris).toEqual(["https://example.com/cb"]);

    // Older revision 0 is ignored (monotonic).
    const older = store.markApplied(0, [...SETTINGS_OAUTH_REDIRECT_URIS]);
    expect(older.appliedRevision).toBe(1);
    expect(older.appliedUris).toEqual([]);
  });
});

describe("redirectUrisDeployer", () => {
  const fakeActions = (overrides: Partial<ActionsClient> = {}): ActionsClient => ({
    dispatch: async () => undefined,
    findRun: async () => undefined,
    getRun: async () => ({
      id: 1,
      url: "https://github.com/o/r/actions/runs/1",
      status: "queued",
      conclusion: null,
      started: false,
    }),
    failedStep: async () => undefined,
    ...overrides,
  });

  it("writes record before dispatch, settles failed on dispatch error, and settles on run completion", async () => {
    const kv = memoryKv();
    let now = 1_000_000;
    const dispatched: Array<{ workflow: string; inputs: Record<string, string> }> = [];
    let currentRun: WorkflowRun = {
      id: 42,
      url: "https://github.com/o/r/actions/runs/42",
      status: "queued",
      conclusion: null,
      started: false,
    };

    const deployer = redirectUrisDeployer({
      kv,
      actions: fakeActions({
        dispatch: async (workflow, inputs) => {
          // Record must already be persisted before dispatch runs.
          expect(kv.get("t3flare:settings:redirect-uris-deploy")).toBeDefined();
          dispatched.push({ workflow, inputs: { ...inputs } });
        },
        findRun: async () => currentRun,
        getRun: async () => currentRun,
        failedStep: async () => "deploy / Run pnpm run check",
      }),
      now: () => now,
      newId: () => "dep-1",
    });

    const started = await deployer.dispatch(2, ["https://example.com/cb"]);
    expect(dispatched).toEqual([
      { workflow: REDIRECT_URIS_DEPLOY_WORKFLOW, inputs: { stage: "prod", deploy_id: "dep-1" } },
    ]);
    expect(started.runName).toBe(redirectUrisRunName("dep-1"));
    expect(started.outcome).toBeNull();

    // Unbounded queue wait: 3 hours queued stays in flight.
    now += 3 * 60 * 60_000;
    const queued = await deployer.settle();
    expect(queued?.outcome).toBeNull();
    expect(queued?.startedAt).toBeNull();

    // Starts running, then fails.
    currentRun = { ...currentRun, status: "in_progress", started: true };
    const running = await deployer.settle();
    expect(running?.startedAt).toBe(now);
    expect(running?.outcome).toBeNull();

    currentRun = { ...currentRun, status: "completed", conclusion: "failure" };
    const failed = await deployer.settle();
    expect(failed?.outcome?.status).toBe("failed");
    expect(failed?.outcome?.reason).toContain("deploy / Run pnpm run check");
    expect(failed?.run?.url).toBe(currentRun.url);
  });

  it("expires unlisted runs after 15m and running runs after 60m", async () => {
    const kv = memoryKv();
    let now = 1_000_000;
    const deployer = redirectUrisDeployer({
      kv,
      actions: fakeActions({ findRun: async () => undefined }),
      now: () => now,
      newId: () => "dep-unlisted",
    });
    await deployer.dispatch(1, []);
    now += REDIRECT_URIS_UNLISTED_MS + 1;
    const unlisted = await deployer.settle();
    expect(unlisted?.outcome?.status).toBe("failed");
    expect(unlisted?.outcome?.reason).toMatch(/15 minutes/);

    const kv2 = memoryKv();
    let now2 = 2_000_000;
    const runningRun: WorkflowRun = {
      id: 99,
      url: "https://github.com/o/r/actions/runs/99",
      status: "in_progress",
      conclusion: null,
      started: true,
    };
    const deployer2 = redirectUrisDeployer({
      kv: kv2,
      actions: fakeActions({ findRun: async () => runningRun, getRun: async () => runningRun }),
      now: () => now2,
      newId: () => "dep-timeout",
    });
    await deployer2.dispatch(1, []);
    await deployer2.settle(); // records startedAt
    now2 += REDIRECT_URIS_DEPLOY_EXPIRY_MS + 1;
    const timedOut = await deployer2.settle();
    expect(timedOut?.outcome?.status).toBe("failed");
    expect(timedOut?.outcome?.reason).toMatch(/60 minutes/);
  });
});

describe("redirectUrisSync", () => {
  it("distinguishes steady-state 200, upgrade 404, and recovery 5xx/invalid payloads", async () => {
    const ok = await fetchLiveRedirectUris({
      host: "t3.example.dev",
      clientId: "cid",
      clientSecret: "csec",
      adminToken: "tok",
      fetch: async () =>
        new Response(JSON.stringify({ uris: ["https://executor.sh/api/oauth/callback"], revision: 3 }), {
          status: 200,
        }),
      sleep: async () => undefined,
    });
    expect(ok).toEqual({ kind: "ok", uris: ["https://executor.sh/api/oauth/callback"], revision: 3 });

    const upgrade = await fetchLiveRedirectUris({
      host: "t3.example.dev",
      clientId: "cid",
      clientSecret: "csec",
      adminToken: "tok",
      fetch: async () => new Response("Not Found", { status: 404 }),
      sleep: async () => undefined,
    });
    expect(upgrade).toEqual({ kind: "upgrade" });

    let attempts = 0;
    const failed = await fetchLiveRedirectUris({
      host: "t3.example.dev",
      clientId: "cid",
      clientSecret: "csec",
      adminToken: "tok",
      fetch: async () => {
        attempts++;
        return new Response("boom", { status: 503 });
      },
      sleep: async () => undefined,
    });
    expect(attempts).toBe(2);
    expect(failed.kind).toBe("unavailable");

    const badUri = await fetchLiveRedirectUris({
      host: "t3.example.dev",
      clientId: "cid",
      clientSecret: "csec",
      adminToken: "tok",
      fetch: async () =>
        new Response(JSON.stringify({ uris: ["http://evil.example/cb"], revision: 1 }), { status: 200 }),
      sleep: async () => undefined,
    });
    expect(badUri.kind).toBe("unavailable");
  });

  it("retries transient errors when marking redirect URIs applied", async () => {
    let calls = 0;
    const res = await markAppliedRedirectUris(
      async (_method, _path, body) => {
        calls++;
        if (calls === 1) return { status: 502, text: "warming" };
        expect(body).toEqual({ revision: 4, uris: [] });
        return { status: 200, text: JSON.stringify({ appliedRevision: 4, appliedUris: [] }) };
      },
      { revision: 4, uris: [] },
      { waitMs: 5_000, sleep: async () => undefined },
    );
    expect(res).toEqual({ ok: true });
    expect(calls).toBe(2);
  });
});

describe("panel redirect-uris routes", () => {
  it("enforces write guard, revision CAS, in-flight deploy lock, service-token-only /applied, and audits saves", async () => {
    const fixture = settingsFixture();
    const host = "t3.example.dev";
    const store = redirectUrisStore(fixture.kv);
    let dispatched = 0;
    let runCompleted = false;
    const deployer = redirectUrisDeployer({
      kv: fixture.kv,
      actions: {
        dispatch: async () => {
          dispatched++;
        },
        findRun: async () => ({
          id: 7,
          url: "https://github.com/o/r/actions/runs/7",
          status: runCompleted ? "completed" : "in_progress",
          conclusion: runCompleted ? "success" : null,
          started: true,
        }),
        getRun: async () => ({
          id: 7,
          url: "https://github.com/o/r/actions/runs/7",
          status: runCompleted ? "completed" : "in_progress",
          conclusion: runCompleted ? "success" : null,
          started: true,
        }),
        failedStep: async () => undefined,
      },
      now: fixture.now,
      newId: () => "dep-panel",
    });
    const depsFor = (
      caller: { readonly kind: "owner"; readonly subject: string } | { readonly kind: "service-token" },
    ) => ({
      ...fixture.panel(caller),
      host,
      now: fixture.now,
      ownerEndpoint: `https://${host}/_t3flare/mcp`,
      redirectUris: { store, deployer },
    });

    const token = await csrfToken(fixture.store.csrfKey(), "owner-1", fixture.now());
    const ownerHeaders = {
      "content-type": "application/json",
      origin: `https://${host}`,
      "sec-fetch-site": "same-origin",
      [CSRF_HEADER]: token,
    };

    // Missing CSRF fails closed with 403.
    const noCsrf = await handleHarness(
      new Request(`https://${host}${REDIRECT_URIS_API_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: `https://${host}`, "sec-fetch-site": "same-origin" },
        body: JSON.stringify({ uris: [], expectedRevision: 0 }),
      }),
      depsFor({ kind: "owner", subject: "owner-1" }),
    );
    expect(noCsrf.status).toBe(403);

    // Owner cannot call /applied (strictly service-token only).
    const ownerApplied = await handleHarness(
      new Request(`https://${host}${REDIRECT_URIS_APPLIED_API_PATH}`, {
        method: "POST",
        headers: ownerHeaders,
        body: JSON.stringify({ revision: 0, uris: [] }),
      }),
      depsFor({ kind: "owner", subject: "owner-1" }),
    );
    expect(ownerApplied.status).toBe(403);

    // Valid owner save dispatches prod deploy and writes an audit entry under owner-clients.
    const saveRes = await handleHarness(
      new Request(`https://${host}${REDIRECT_URIS_API_PATH}`, {
        method: "POST",
        headers: ownerHeaders,
        body: JSON.stringify({ uris: ["https://app.example.com/cb"], expectedRevision: 0 }),
      }),
      depsFor({ kind: "owner", subject: "owner-1" }),
    );
    expect(saveRes.status).toBe(200);
    expect(dispatched).toBe(1);
    const saveBody = (await saveRes.json()) as { revision: number; pendingDeploy: boolean; dispatched: boolean };
    expect(saveBody.revision).toBe(1);
    expect(saveBody.pendingDeploy).toBe(true);
    expect(saveBody.dispatched).toBe(true);
    const audit = fixture.store.auditLog(5);
    expect(audit[0]).toMatchObject({ entity: "owner-clients", action: "redirect-uris-save", target: "redirect-uris" });

    // Second save while deploy is in flight is refused with 409.
    const locked = await handleHarness(
      new Request(`https://${host}${REDIRECT_URIS_API_PATH}`, {
        method: "POST",
        headers: ownerHeaders,
        body: JSON.stringify({ uris: [], expectedRevision: 1 }),
      }),
      depsFor({ kind: "owner", subject: "owner-1" }),
    );
    expect(locked.status).toBe(409);

    // Service token marks revision 1 applied; pendingDeploy clears.
    runCompleted = true;
    const appliedRes = await handleHarness(
      new Request(`https://${host}${REDIRECT_URIS_APPLIED_API_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ revision: 1, uris: ["https://app.example.com/cb"] }),
      }),
      depsFor({ kind: "service-token" }),
    );
    expect(appliedRes.status).toBe(200);

    const getRes = await handleHarness(
      new Request(`https://${host}${REDIRECT_URIS_API_PATH}`),
      depsFor({ kind: "owner", subject: "owner-1" }),
    );
    expect(getRes.status).toBe(200);
    const view = (await getRes.json()) as {
      pendingDeploy: boolean;
      appliedRevision: number;
      deploy: { outcome: { status: string } };
    };
    expect(view.pendingDeploy).toBe(false);
    expect(view.appliedRevision).toBe(1);
    expect(view.deploy.outcome.status).toBe("succeeded");
  });
});
