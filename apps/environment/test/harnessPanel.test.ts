// Settings panel security invariants: CSRF token & expiry, Origin/Sec-Fetch-Site/Content-Type guards,
// HTTP method safety, hash-only CSP matching SCRIPT/STYLE, per-sidebar-item SSR routing, per-page data fetching,
// vendor-terms persistence, and write-only secrets.
// @effect-diagnostics nodeBuiltinImport:off
import { createHash } from "node:crypto";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

import type { AccessCaller } from "../src/access.ts";
import { credentialBroker } from "../src/credentials/broker.ts";
import { sealedStore, valueSealer } from "../src/credentials/sealed.ts";
import { endpointStore } from "../src/endpoints/store.ts";
import { csrfToken } from "../src/harness/csrf.ts";
import { REDIRECT_SCRIPT } from "../src/harness/page.ts";
import { SCRIPT } from "../src/harness/pageScript.ts";
import { STYLE } from "../src/harness/pageStyle.ts";
import { WORKSPACES_SCRIPT } from "../src/harness/pageWorkspaces.ts";
import { CSRF_HEADER, handleHarness, type HarnessDeps } from "../src/harness/panel.ts";
import { SETTINGS_SLUGS, settingsPagePath } from "../src/harness/paths.ts";
import { harnessStore } from "../src/harness/store.ts";
import { readVariables } from "../src/harness/variableSeal.ts";
import { CREDENTIALS_KEY, settingsFixture } from "./settingsFixture.ts";
import { record, t3Tables, viewDeps } from "./fixtures/workspaces.ts";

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

  it("serves hash-only CSP matching SCRIPT and STYLE across all 10 routes and returns 404 for unknown slugs", async () => {
    const { deps } = setup();
    const expectedScriptHash = `script-src 'sha256-${createHash("sha256").update(SCRIPT).digest("base64")}'`;
    const expectedStyleHash = `style-src 'sha256-${createHash("sha256").update(STYLE).digest("base64")}'`;

    for (const slug of SETTINGS_SLUGS) {
      const response = await handleHarness(new Request(`https://${HOST}${settingsPagePath(slug)}`), deps);
      expect(response.status, slug).toBe(200);
      const csp = response.headers.get("content-security-policy") ?? "";
      expect(csp, slug).toContain(expectedScriptHash);
      expect(csp, slug).toContain(expectedStyleHash);
      expect(csp, slug).toContain("frame-ancestors 'none'");
      expect(csp, slug).not.toContain("script-src 'self'");
      expect(csp, slug).not.toContain("unsafe-inline");
      const html = await response.text();
      expect(html, slug).toContain(`<script>${SCRIPT}</script>`);
      expect(html, slug).toContain(`href="${settingsPagePath(slug)}" aria-current="page"`);
      expect(html.match(/aria-current="page"/g), slug).toHaveLength(1);
    }
    expect(SCRIPT).toContain(WORKSPACES_SCRIPT);

    const unknown = await handleHarness(new Request(`https://${HOST}/_t3flare/settings/does-not-exist`), deps);
    expect(unknown.status).toBe(404);
  });

  it("redirects /_t3flare/settings to /status when no open changes exist, /changes when open changes exist, and maps legacy #hash links", async () => {
    const run = settingsFixture();
    try {
      const noChanges = await handleHarness(new Request(`https://${HOST}/_t3flare/settings`), run.panel());
      expect(noChanges.status).toBe(200);
      const csp = noChanges.headers.get("content-security-policy") ?? "";
      expect(csp).toContain(`script-src 'sha256-${createHash("sha256").update(REDIRECT_SCRIPT).digest("base64")}'`);
      const noChangesHtml = await noChanges.text();
      expect(noChangesHtml).toContain('meta name="t3flare-default" content="/_t3flare/settings/status"');
      expect(noChangesHtml).toContain('content="0;url=/_t3flare/settings/status"');

      // Evaluate REDIRECT_SCRIPT against legacy #hash fragments and plain root.
      const resolveHash = (hash: string, defaultPath: string): string => {
        let redirected = "";
        runInNewContext(REDIRECT_SCRIPT, {
          location: { hash, replace: (to: string) => void (redirected = to) },
          document: { querySelector: () => ({ getAttribute: () => defaultPath }) },
        });
        return redirected;
      };
      expect(resolveHash("", "/_t3flare/settings/status")).toBe("/_t3flare/settings/status");
      expect(resolveHash("#skills", "/_t3flare/settings/status")).toBe("/_t3flare/settings/skills");
      expect(resolveHash("#environment", "/_t3flare/settings/status")).toBe("/_t3flare/settings/environment");
      expect(resolveHash("#environment-imageSetup", "/_t3flare/settings/status")).toBe(
        "/_t3flare/settings/environment#environment-imageSetup",
      );
      expect(resolveHash("#settings-server", "/_t3flare/settings/status")).toBe("/_t3flare/settings/settings-server");
      expect(resolveHash("#unknown", "/_t3flare/settings/status")).toBe("/_t3flare/settings/status");

      // Once an open change exists, the default target switches to /_t3flare/settings/changes.
      await run.call(run.durable(), "change_environment", { expectedRevision: 0, settings: { containerBudget: 4 } });
      const withChanges = await handleHarness(new Request(`https://${HOST}/_t3flare/settings`), run.panel());
      const withChangesHtml = await withChanges.text();
      expect(withChangesHtml).toContain('meta name="t3flare-default" content="/_t3flare/settings/changes"');
      expect(resolveHash("", "/_t3flare/settings/changes")).toBe("/_t3flare/settings/changes");
      expect(resolveHash("#skills", "/_t3flare/settings/changes")).toBe("/_t3flare/settings/skills");
    } finally {
      run.dispose();
    }
  });

  it("loads only the active route's heavy data plus lightweight sidebar counts", async () => {
    const { kv, store } = setup();
    const sealed = sealedStore(kv, CREDENTIALS_KEY, () => NOW);
    const epStore = endpointStore(kv, sealed);
    await epStore.save(
      {
        id: "openai",
        label: "OpenAI",
        api: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        auth: "api-key",
        headers: {},
        models: [{ id: "gpt-5" }],
      },
      { apiKey: "sk-test-123" },
    );
    const keyStatusSpy = vi.spyOn(epStore, "keyStatus");
    const budgetSpy = vi.fn(async () => ({ max: 4, leases: [] }));
    const terminalsSpy = vi.fn(async () => 0);
    const readTestBaseSpy = vi.fn(async () => ({
      test: true as const,
      key: null,
      state: "none" as const,
      good: null,
      at: NOW,
    }));
    const sql = t3Tables();
    const wsDeps = { ...viewDeps([record({ id: "live", createdAt: NOW })], { sql }), terminals: terminalsSpy };
    const deps: HarnessDeps = {
      caller: owner,
      host: HOST,
      store,
      now: () => NOW,
      budget: budgetSpy,
      readTestBase: readTestBaseSpy,
      endpoints: { store: epStore, discover: async () => ({ ok: true, models: [] }) },
      workspaces: {
        deps: {
          ...wsDeps,
          purge: async () => {
            throw new Error("unused");
          },
          restore: async () => undefined,
          stop: async () => undefined,
          audit: () => undefined,
          now: () => NOW,
        },
        usage: async () => ({ bytes: 0, containerRunning: false }),
        runSweep: async () => {
          throw new Error("unused");
        },
      },
    };

    // Status page must not invoke other pages' heavy reads.
    const statusRes = await handleHarness(new Request(`https://${HOST}/_t3flare/settings/status`), deps);
    expect(statusRes.status).toBe(200);
    expect(budgetSpy).not.toHaveBeenCalled();
    expect(terminalsSpy).not.toHaveBeenCalled();
    expect(keyStatusSpy).not.toHaveBeenCalled();

    // Environment page calls budget, still never touches workspaces or endpoint keyStatus.
    await handleHarness(new Request(`https://${HOST}/_t3flare/settings/environment`), deps);
    expect(budgetSpy).toHaveBeenCalledTimes(1);
    expect(terminalsSpy).not.toHaveBeenCalled();
    expect(keyStatusSpy).not.toHaveBeenCalled();

    // Workspaces page calls terminals, still never touches endpoint keyStatus.
    await handleHarness(new Request(`https://${HOST}/_t3flare/settings/workspaces`), deps);
    expect(terminalsSpy).toHaveBeenCalledTimes(1);
    expect(keyStatusSpy).not.toHaveBeenCalled();

    // Endpoints page inspects keys, without re-calling budget or terminals.
    await handleHarness(new Request(`https://${HOST}/_t3flare/settings/endpoints`), deps);
    expect(keyStatusSpy).toHaveBeenCalledTimes(1);
    expect(budgetSpy).toHaveBeenCalledTimes(1);
    expect(terminalsSpy).toHaveBeenCalledTimes(1);

    // A failing workspace registry degrades sidebar counts instead of 500ing other routes (ADR-0044 §1).
    const brokenDeps: HarnessDeps = {
      ...deps,
      workspaces: {
        ...deps.workspaces!,
        deps: {
          ...deps.workspaces!.deps,
          registry: {
            list: () => {
              throw new Error("registry unavailable");
            },
            get: () => undefined,
          },
        },
      },
    };
    expect((await handleHarness(new Request(`https://${HOST}/_t3flare/settings/status`), brokenDeps)).status).toBe(200);
    expect((await handleHarness(new Request(`https://${HOST}/_t3flare/settings/workspaces`), brokenDeps)).status).toBe(
      200,
    );
  });

  it("remembers vendor-terms acknowledgement once per vendor across sign-ins", async () => {
    const { kv, store } = setup({ kind: "service-token" });
    const sealed = sealedStore(kv, CREDENTIALS_KEY, () => NOW);
    const fakeVendor = {
      start: async () => ({
        authorizeUrl: "https://auth.example.test/authorize",
        pending: { state: "s", verifier: "v", nonce: "n", startedAt: NOW },
      }),
      complete: async () => ({ ok: false as const, problem: "unused" }),
      refresh: async () => ({ ok: false as const, refused: false, problem: "unused" }),
      revoke: async () => ({ confirmed: true }),
    };
    const signIns = credentialBroker({
      kv,
      sealed,
      vendors: { chatgpt: fakeVendor, copilot: fakeVendor },
      now: () => NOW,
    });
    const epStore = endpointStore(kv, sealed, signIns);
    const deps: HarnessDeps = {
      caller: { kind: "service-token" },
      host: HOST,
      store,
      now: () => NOW,
      endpoints: { store: epStore, signIns, discover: async () => ({ ok: true, models: [] }) },
    };
    const startSignIn = (body: Record<string, unknown>) =>
      handleHarness(
        new Request(`https://${HOST}/_t3flare/settings/api/endpoints/sign-in`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        deps,
      );

    // First ChatGPT start without acknowledgement is refused.
    expect((await startSignIn({ op: "start", id: "chatgpt", signIn: "chatgpt", label: "ChatGPT" })).status).toBe(400);

    // Acknowledging once persists per vendor.
    const first = await startSignIn({
      op: "start",
      id: "chatgpt",
      signIn: "chatgpt",
      label: "ChatGPT",
      acknowledgedTerms: true,
    });
    expect(first.status).toBe(200);
    expect(epStore.acknowledgedTerms()).toEqual(["chatgpt"]);

    // Re-starting ChatGPT later does not require re-sending acknowledgedTerms; Copilot still does.
    expect((await startSignIn({ op: "start", id: "chatgpt", signIn: "chatgpt", label: "ChatGPT" })).status).toBe(200);
    expect((await startSignIn({ op: "start", id: "copilot", signIn: "copilot", label: "Copilot" })).status).toBe(400);

    // Overview API exposes the persisted acknowledged vendors for the UI.
    const overview = (await (
      await handleHarness(new Request(`https://${HOST}/_t3flare/settings/api/endpoints`), deps)
    ).json()) as { readonly acknowledgedTerms: ReadonlyArray<string> };
    expect(overview.acknowledgedTerms).toEqual(["chatgpt"]);
  });

  it("saves the Settings server's agent elicitation mode and rejects unknown modes or retired Direct MCP routes", async () => {
    const { store, deps } = setup({ kind: "service-token" });
    const setMode = await handleHarness(
      new Request(`https://${HOST}/_t3flare/settings/api/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ op: "server", server: "settings", elicitationMode: "browser" }),
      }),
      deps,
    );
    expect(setMode.status).toBe(200);
    expect(store.load().mcp?.servers.settings?.elicitationMode).toBe("browser");

    const badMode = await handleHarness(
      new Request(`https://${HOST}/_t3flare/settings/api/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ op: "server", server: "settings", elicitationMode: "card" }),
      }),
      deps,
    );
    expect(badMode.status).toBe(400);

    const retired = await handleHarness(
      new Request(`https://${HOST}/_t3flare/settings/api/mcp/servers`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ server: "fixture", url: "https://fixture.example/mcp" }),
      }),
      deps,
    );
    expect(retired.status).toBe(404);
  });

  it("applies partial Environment sub-card payloads and preserves untouched unreadable secrets across all cards", async () => {
    const { store } = setup({ kind: "service-token" });
    const oldSealer = valueSealer(CREDENTIALS_KEY);
    const rotatedSealer = valueSealer("d".repeat(64));
    const postEnv = (settings: Record<string, unknown>, variableSealer = rotatedSealer) =>
      handleHarness(
        new Request(`https://${HOST}/_t3flare/settings/api/environment`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ settings }),
        }),
        { caller: { kind: "service-token" }, host: HOST, store, now: () => NOW, variableSealer },
      );

    // Seed one secret + one plain Variable under the old credentials key.
    expect(
      (
        await postEnv(
          {
            variables: [
              { name: "OLD_SECRET", value: "s3cr3t-value", secret: true },
              { name: "PLAIN_A", value: "one", secret: false },
            ],
          },
          oldSealer,
        )
      ).status,
    ).toBe(200);
    const originalSealed = (
      store.loadEnvironment().settings.variables as ReadonlyArray<{ name: string; sealed?: unknown }>
    ).find((entry) => entry.name === "OLD_SECRET")!.sealed;
    expect(originalSealed).toBeDefined();

    // Under the rotated key, OLD_SECRET is unreadable.
    expect(await readVariables(store.loadEnvironment(), rotatedSealer)).toEqual([
      expect.objectContaining({ name: "OLD_SECRET", secret: true, valueRedacted: true, unreadable: true }),
      { name: "PLAIN_A", value: "one", secret: false },
    ]);

    // Partial payloads from Compute, Setup, and Lifecycle never send `variables` and are never blocked.
    expect((await postEnv({ containerSize: "standard-4", containerBudget: 2, previewPorts: [3000] })).status).toBe(200);
    expect((await postEnv({ imageSetup: "echo build", rebuildEveryDays: 7, builderInBudget: true })).status).toBe(200);
    expect((await postEnv({ turnLimitMinutes: 45, parkAfterMinutes: 15, graceDays: 14 })).status).toBe(200);

    // Editing other Variables on the Variables & Secrets card (even with no credentials key at all) keeps the
    // untouched unreadable secret's sealed blob intact via `valueRedacted: true`.
    const varRes = await postEnv(
      {
        variables: [
          { name: "OLD_SECRET", value: "", secret: true, valueRedacted: true },
          { name: "PLAIN_B", value: "two", secret: false },
        ],
      },
      valueSealer(undefined),
    );
    expect(varRes.status).toBe(200);

    const finalStored = store.loadEnvironment();
    expect(finalStored.settings.containerSize).toBe("standard-4");
    expect(finalStored.settings.imageSetup).toBe("echo build");
    expect(finalStored.settings.turnLimitMinutes).toBe(45);
    expect(finalStored.settings.graceDays).toBe(14);
    expect(finalStored.settings.variables).toEqual([
      { name: "OLD_SECRET", value: "", secret: true, sealed: originalSealed },
      { name: "PLAIN_B", value: "two", secret: false },
    ]);
  });
});
