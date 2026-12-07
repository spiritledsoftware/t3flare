// Settings panel security invariants: CSRF token & expiry, Origin/Sec-Fetch-Site/Content-Type guards,
// HTTP method safety, hash-only CSP matching SCRIPT/STYLE, write-only secrets, and SSRF URL refusal.
// @effect-diagnostics nodeBuiltinImport:off
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import type { AccessCaller } from "../src/access.ts";
import { csrfToken } from "../src/harness/csrf.ts";
import { SCRIPT } from "../src/harness/pageScript.ts";
import { STYLE } from "../src/harness/pageStyle.ts";
import { WORKSPACES_SCRIPT } from "../src/harness/pageWorkspaces.ts";
import { CSRF_HEADER, handleHarness } from "../src/harness/panel.ts";
import { harnessSecrets } from "../src/harness/secrets.ts";
import { harnessStore } from "../src/harness/store.ts";

const HOST = "t3-admin.example.dev";
const NOW = Date.UTC(2026, 10, 12, 10, 30);
const owner: AccessCaller = { kind: "owner", subject: "owner-sub" };

const memory = () => {
  const map = new Map<string, unknown>();
  return {
    get: <T>(key: string) => map.get(key) as T | undefined,
    put: <T>(key: string, value: T) => void map.set(key, structuredClone(value)),
    delete: (key: string) => map.delete(key),
    keys: () => [...map.keys()],
  };
};

const setup = (caller: AccessCaller = owner) => {
  const kv = memory();
  const store = harnessStore(kv);
  return { kv, store, deps: { caller, host: HOST, store, now: () => NOW } };
};

const change = async (deps: ReturnType<typeof setup>["deps"], body: unknown, headers: Record<string, string>) =>
  handleHarness(
    new Request(`https://${HOST}/_t3flare/settings/api/extensions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    deps,
  );

const ownerHeaders = async (store: ReturnType<typeof setup>["store"], at = NOW) => ({
  origin: `https://${HOST}`,
  "sec-fetch-site": "same-origin",
  [CSRF_HEADER]: await csrfToken(store.csrfKey(), "owner-sub", at),
});

describe("Settings panel security", () => {
  it("enforces CSRF token validity, expiry, subject binding, Origin, Sec-Fetch-Site, and JSON Content-Type", async () => {
    const { store, deps } = setup();
    const good = await ownerHeaders(store);
    const body = { extension: "advisor", enabled: false };

    expect((await change(deps, body, await ownerHeaders(store, NOW - 60 * 60 * 1000))).status).toBe(200);
    expect((await change(deps, body, await ownerHeaders(store, NOW - 2 * 60 * 60 * 1000))).status).toBe(403);
    expect((await change(deps, body, { ...good, [CSRF_HEADER]: "" })).status).toBe(403);
    expect(
      (await change(deps, body, { ...good, [CSRF_HEADER]: await csrfToken(store.csrfKey(), "someone-else", NOW) }))
        .status,
    ).toBe(403);
    const { origin: _origin, ...withoutOrigin } = good;
    expect((await change(deps, body, withoutOrigin)).status).toBe(403);
    expect((await change(deps, body, { ...good, origin: "https://t3.example.dev" })).status).toBe(403);
    expect((await change(deps, body, { ...good, "sec-fetch-site": "same-site" })).status).toBe(403);

    // Service tokens skip CSRF, but still reject form-encoded bodies and cross-origin requests.
    const svc = setup({ kind: "service-token" });
    expect(
      (
        await change(svc.deps, "extension=advisor&enabled=false", {
          "content-type": "application/x-www-form-urlencoded",
        })
      ).status,
    ).toBe(403);
    expect((await change(svc.deps, body, { origin: "https://evil.example" })).status).toBe(403);
    expect((await change(svc.deps, body, {})).status).toBe(200);
    expect(svc.store.load().revision).toBe(1);

    // GET never mutates; unsupported methods return 405.
    expect((await handleHarness(new Request(`https://${HOST}/_t3flare/settings/api/extensions`), deps)).status).toBe(
      404,
    );
    expect(
      (
        await handleHarness(
          new Request(`https://${HOST}/_t3flare/settings/api/extensions`, { method: "PUT", body: "{}" }),
          deps,
        )
      ).status,
    ).toBe(405);
  });

  it("serves hash-only CSP matching SCRIPT and STYLE with no 'self' or unsafe-inline and frame-ancestors 'none'", async () => {
    const { deps } = setup();
    const response = await handleHarness(new Request(`https://${HOST}/_t3flare/settings`), deps);
    expect(response.status).toBe(200);
    const csp = response.headers.get("content-security-policy") ?? "";
    expect(csp).toContain(`script-src 'sha256-${createHash("sha256").update(SCRIPT).digest("base64")}'`);
    expect(csp).toContain(`style-src 'sha256-${createHash("sha256").update(STYLE).digest("base64")}'`);
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain("script-src 'self'");
    expect(csp).not.toContain("unsafe-inline");
    expect(SCRIPT).toContain(WORKSPACES_SCRIPT);
    expect(await response.text()).toContain(`<script>${SCRIPT}</script>`);
  });

  it("keeps direct server header secrets write-only across every endpoint and deletes them on remove", async () => {
    const { kv, store } = setup({ kind: "service-token" });
    const secrets = harnessSecrets(kv);
    const deps = { caller: { kind: "service-token" } as AccessCaller, host: HOST, store, secrets, now: () => NOW };
    const VALUE = "s3cr3t-header-VALUE-1234";
    const add = await handleHarness(
      new Request(`https://${HOST}/_t3flare/settings/api/mcp/servers`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          server: "fixture",
          url: "https://fixture.example.dev/mcp",
          auth: { kind: "header", header: "Authorization" },
          value: VALUE,
        }),
      }),
      deps,
    );
    expect(add.status).toBe(200);
    const texts = [
      await add.text(),
      await (await handleHarness(new Request(`https://${HOST}/_t3flare/settings/api/audit`), deps)).text(),
      await (await handleHarness(new Request(`https://${HOST}/_t3flare/settings/api/settings`), deps)).text(),
      await (await handleHarness(new Request(`https://${HOST}/_t3flare/settings`), { ...deps, caller: owner })).text(),
    ];
    for (const text of texts) {
      expect(text).not.toContain(VALUE);
      expect(text).not.toContain(btoa(VALUE));
    }
    expect(secrets.read("fixture", "header")).toBe(VALUE);

    await handleHarness(
      new Request(`https://${HOST}/_t3flare/settings/api/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ op: "remove", server: "fixture" }),
      }),
      deps,
    );
    expect(secrets.read("fixture", "header")).toBeUndefined();
  });

  it("refuses reserved names, IP literals, embedded credentials, and plain http for direct servers", async () => {
    const { kv, deps } = setup({ kind: "service-token" });
    const withSecrets = { ...deps, secrets: harnessSecrets(kv) };
    for (const [server, url] of [
      ["t3", "https://a.example/mcp"],
      ["x", "http://a.example/mcp"],
      ["y", "https://10.0.0.1/mcp"],
      ["z", "https://user:pw@a.example/mcp"],
    ]) {
      const response = await handleHarness(
        new Request(`https://${HOST}/_t3flare/settings/api/mcp/servers`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ server, url }),
        }),
        withSecrets,
      );
      expect(response.status, url).toBe(400);
    }
  });
});
