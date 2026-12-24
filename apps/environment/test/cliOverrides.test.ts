// @effect-diagnostics globalDate:off
// Sparse CLI overrides (ADR-0054, #384): floor-vs-override semver resolution, automatic pruning when a newer Workspace
// image supersedes an override, runtime Claude catalog + driver + cliUpdate reads, Settings API read/reset
// authorization, and read-only `get_status` with zero Settings MCP write tools.
import { CLIS } from "@t3flare/sandbox-image/clis";
import { BUNDLED_CLAUDE_MODEL_CATALOG, resolveClaudeModelsForVersion } from "t3/src/provider/ClaudeModelCatalog.ts";
import { afterEach, describe, expect, it } from "vitest";

import {
  bindEnvironmentServices,
  effectiveCliPinVersionNow,
  effectiveCliVersionNow,
  type EnvironmentServices,
} from "../src/agents/bindings.ts";
import { csrfToken } from "../src/harness/csrf.ts";
import {
  CLI_OVERRIDES_API_PATH,
  CLI_OVERRIDES_RESET_API_PATH,
  CSRF_HEADER,
  handleHarness,
  harnessStatus,
} from "../src/harness/panel.ts";
import { claudeDirectModels, isClaudeVersionedModel } from "../src/provider/cli/claudeEndpoints.ts";
import { settingsOwnerCall } from "../src/settings/server.ts";
import { SETTINGS_TOOLS } from "../src/settings/tools.ts";
import {
  CLI_OVERRIDES_KEY,
  type CliFloors,
  cliOverridesStore,
  describeCliOverrides,
} from "../src/updates/cliOverrides.ts";
import { runCliUpdate } from "../src/updates/cliUpdate.ts";
import type { Updates } from "../src/updates/records.ts";
import { settingsFixture, structured } from "./settingsFixture.ts";

const memoryKv = () => {
  const map = new Map<string, unknown>();
  return {
    get: <T>(key: string): T | undefined => map.get(key) as T | undefined,
    put: (key: string, value: unknown) => {
      map.set(key, structuredClone(value));
    },
    delete: (key: string) => map.delete(key),
    has: (key: string) => map.has(key),
  };
};

const FLOORS_V1: CliFloors = {
  codex: { version: "0.167.2" },
  opencode: { version: "2.6.7" },
  antigravity: { version: "1.6.4" },
  pi: { version: "1.5.2" },
  claude: { version: "2.1.331", packageVersion: "0.112.0", sdkVersion: "0.3.331" },
};

const FLOORS_V2: CliFloors = {
  codex: { version: "0.168.0" },
  opencode: { version: "2.6.7" },
  antigravity: { version: "1.7.0" },
  pi: { version: "1.5.2" },
  claude: { version: "2.1.340", packageVersion: "0.113.0", sdkVersion: "0.3.340" },
};

afterEach(() => {
  bindEnvironmentServices(undefined as unknown as EnvironmentServices);
});

describe("cliOverridesStore", () => {
  it("resolves Workspace image floors when empty, applies newer overrides, and prunes overrides <= a newer floor", () => {
    const kv = memoryKv();
    let changes = 0;
    const storeV1 = cliOverridesStore(kv, {
      floors: FLOORS_V1,
      now: () => 1_700_000_000_000,
      onChanged: () => {
        changes++;
      },
    });

    // Empty store matches floors identically.
    expect(storeV1.load()).toEqual({});
    expect(storeV1.effectiveVersion("codex")).toBe("0.167.2");
    expect(storeV1.effectivePinVersion("claude")).toBe("0.112.0");
    expect(storeV1.effectiveClaude()).toEqual(FLOORS_V1.claude);
    expect(describeCliOverrides(storeV1.view())).toBe("none (all at Workspace image floor)");

    // Reject invalid versions.
    expect(storeV1.set("codex", { version: "latest" }).ok).toBe(false);
    expect(storeV1.set("claude", { version: "2.1.340", packageVersion: "bad", sdkVersion: "0.3.340" }).ok).toBe(false);

    // Set newer overrides for codex, pi, and coupled claude.
    const setCodex = storeV1.set("codex", { version: "0.168.0" });
    expect(setCodex).toMatchObject({ ok: true, pruned: false, changed: true });
    const setPi = storeV1.set("pi", { version: "1.6.0" });
    expect(setPi).toMatchObject({ ok: true, pruned: false, changed: true });
    const setClaude = storeV1.set("claude", {
      version: "2.1.340",
      packageVersion: "0.113.0",
      sdkVersion: "0.3.340",
    });
    expect(setClaude).toMatchObject({ ok: true, pruned: false, changed: true });
    expect(changes).toBe(3);

    expect(storeV1.effectiveVersion("codex")).toBe("0.168.0");
    expect(storeV1.effectiveVersion("pi")).toBe("1.6.0");
    expect(storeV1.effectiveVersion("claude")).toBe("2.1.340");
    expect(storeV1.effectivePinVersion("claude")).toBe("0.113.0");
    expect(storeV1.view().activeCount).toBe(3);

    // Deploying a newer Workspace image floor (FLOORS_V2) supersedes codex (==) and claude (==) while keeping pi (>).
    const storeV2 = cliOverridesStore(kv, { floors: FLOORS_V2, now: () => 1_700_000_000_000 });
    expect(storeV2.load()).toEqual({ pi: { version: "1.6.0", updatedAt: 1_700_000_000_000 } });
    expect(storeV2.effectiveVersion("codex")).toBe("0.168.0");
    expect(storeV2.effectiveVersion("claude")).toBe("2.1.340");
    expect(storeV2.effectiveVersion("pi")).toBe("1.6.0");
    // KV itself was pruned.
    expect(kv.get<Record<string, unknown>>(CLI_OVERRIDES_KEY)).toEqual({
      pi: { version: "1.6.0", updatedAt: 1_700_000_000_000 },
    });

    // A Claude override whose packageVersion is below floor is pruned even if version is higher (never downgrades either).
    kv.put(CLI_OVERRIDES_KEY, {
      claude: { version: "2.1.350", packageVersion: "0.112.0", sdkVersion: "0.3.350", updatedAt: 1 },
    });
    expect(storeV2.load()).toEqual({});
    expect(kv.has(CLI_OVERRIDES_KEY)).toBe(false);

    // Setting a version <= floor prunes an existing override.
    storeV2.set("pi", { version: "1.6.0" });
    expect(storeV2.set("pi", { version: "1.5.2" })).toMatchObject({ ok: true, pruned: true, changed: true });
    expect(kv.has(CLI_OVERRIDES_KEY)).toBe(false);
  });
});

describe("runtime CLI version reads and Claude catalog", () => {
  it("resolves Claude bundled catalog models and runCliUpdate inputs from live EnvironmentDO overrides without restart", async () => {
    const kv = memoryKv();
    const store = cliOverridesStore(kv, { now: () => 1_700_000_000_000 });
    bindEnvironmentServices({ cliOverrides: store } as unknown as EnvironmentServices);

    // Default matches baked-in CLIS floor.
    expect(effectiveCliVersionNow("codex")).toBe(CLIS.codex.version);
    expect(effectiveCliPinVersionNow("claude")).toBe(CLIS.claude.packageVersion);
    const baselineCatalog = resolveClaudeModelsForVersion(BUNDLED_CLAUDE_MODEL_CATALOG, CLIS.claude.version);
    expect(claudeDirectModels().map((m) => m.slug)).toEqual(baselineCatalog.map((m) => m.slug));

    // Find a versioned model slug in the bundled catalog and verify lookup uses the runtime effective version.
    const nextClaudeVersion = "99.0.0";
    store.set("claude", { version: nextClaudeVersion, packageVersion: "99.0.0", sdkVersion: "99.0.0" });
    expect(effectiveCliVersionNow("claude")).toBe(nextClaudeVersion);
    expect(effectiveCliPinVersionNow("claude")).toBe("99.0.0");

    const overriddenCatalog = resolveClaudeModelsForVersion(BUNDLED_CLAUDE_MODEL_CATALOG, nextClaudeVersion);
    expect(claudeDirectModels().map((m) => m.slug)).toEqual(overriddenCatalog.map((m) => m.slug));
    const versionedModel = overriddenCatalog.find((m) => m.slug.startsWith("claude-"));
    if (versionedModel !== undefined) {
      expect(isClaudeVersionedModel(versionedModel.slug)).toBe(true);
    }

    // `runCliUpdate` passes effective runtime `from` and `running` pin version.
    store.set("codex", { version: "99.1.0" });
    let capturedPress: { readonly from: string; readonly running: string } | undefined;
    const fakeUpdates: Updates = {
      configured: true,
      record: () => undefined,
      fail: () => undefined,
      press: async (spec) => {
        capturedPress = { from: spec.from, running: spec.inputs("upd-1").running ?? "" };
        return {
          attached: false,
          record: {
            id: "upd-1",
            key: spec.key,
            target: spec.target,
            from: spec.from,
            label: spec.label,
            workflow: spec.workflow,
            runName: spec.runName("upd-1"),
            dispatchedAt: 1,
            run: null,
            startedAt: null,
            outcome: { status: "succeeded", reason: "ok", at: 2 },
          },
        };
      },
      settle: async () => ({
        id: "upd-1",
        key: "cli:codex",
        target: "latest",
        from: "99.1.0",
        label: "Codex",
        workflow: "cli-bump.yml",
        runName: "CLI update upd-1",
        dispatchedAt: 1,
        run: null,
        startedAt: null,
        outcome: { status: "succeeded", reason: "ok", at: 2 },
      }),
    };
    const answer = await runCliUpdate(["codex"], { updates: fakeUpdates, now: () => 1, sleep: async () => undefined });
    expect(answer.exitCode).toBe(0);
    expect(capturedPress).toEqual({ from: "99.1.0", running: "99.1.0" });
  });
});

describe("Settings API read/reset authorization and read-only get_status", () => {
  it("enforces Owner write guards on reset, audits resets, exposes read-only get_status, and adds zero MCP write tools", async () => {
    const fixture = settingsFixture();
    const overrides = cliOverridesStore(fixture.kv, { floors: FLOORS_V1, now: fixture.now });
    overrides.set("codex", { version: "0.168.0" });
    overrides.set("claude", { version: "2.1.340", packageVersion: "0.113.0", sdkVersion: "0.3.340" });

    const ownerPanel = {
      ...fixture.panel({ kind: "owner", subject: "owner-sub" }),
      cliOverrides: overrides,
    };
    const host = ownerPanel.host;
    const token = await csrfToken(fixture.store.csrfKey(), "owner-sub", fixture.now());

    // GET /api/cli-overrides returns floor vs active override.
    const getRes = await handleHarness(new Request(`https://${host}${CLI_OVERRIDES_API_PATH}`), ownerPanel);
    expect(getRes.status).toBe(200);
    const view = (await getRes.json()) as {
      activeCount: number;
      clis: ReadonlyArray<{ cli: string; override: string | null }>;
    };
    expect(view.activeCount).toBe(2);
    expect(view.clis.find((c) => c.cli === "codex")?.override).toBe("0.168.0");

    // POST /reset without CSRF token is refused (403).
    const noCsrf = await handleHarness(
      new Request(`https://${host}${CLI_OVERRIDES_RESET_API_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: `https://${host}`, "sec-fetch-site": "same-origin" },
        body: JSON.stringify({ cli: "codex" }),
      }),
      ownerPanel,
    );
    expect(noCsrf.status).toBe(403);

    // POST /reset with wrong origin is refused (403).
    const badOrigin = await handleHarness(
      new Request(`https://${host}${CLI_OVERRIDES_RESET_API_PATH}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://evil.example",
          "sec-fetch-site": "same-origin",
          [CSRF_HEADER]: token,
        },
        body: JSON.stringify({ cli: "codex" }),
      }),
      ownerPanel,
    );
    expect(badOrigin.status).toBe(403);

    // Invalid CLI name is refused (400).
    const badCli = await handleHarness(
      new Request(`https://${host}${CLI_OVERRIDES_RESET_API_PATH}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: `https://${host}`,
          "sec-fetch-site": "same-origin",
          [CSRF_HEADER]: token,
        },
        body: JSON.stringify({ cli: "unknown" }),
      }),
      ownerPanel,
    );
    expect(badCli.status).toBe(400);

    // Valid per-CLI reset clears codex and writes an audit entry.
    const resetOne = await handleHarness(
      new Request(`https://${host}${CLI_OVERRIDES_RESET_API_PATH}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: `https://${host}`,
          "sec-fetch-site": "same-origin",
          [CSRF_HEADER]: token,
        },
        body: JSON.stringify({ cli: "codex" }),
      }),
      ownerPanel,
    );
    expect(resetOne.status).toBe(200);
    const resetOneBody = (await resetOne.json()) as {
      ok: boolean;
      changed: boolean;
      removed: string[];
      activeCount: number;
    };
    expect(resetOneBody).toMatchObject({ ok: true, changed: true, removed: ["codex"], activeCount: 1 });

    // Valid reset-all clears remaining overrides.
    const resetAll = await handleHarness(
      new Request(`https://${host}${CLI_OVERRIDES_RESET_API_PATH}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: `https://${host}`,
          "sec-fetch-site": "same-origin",
          [CSRF_HEADER]: token,
        },
        body: JSON.stringify({}),
      }),
      ownerPanel,
    );
    expect(resetAll.status).toBe(200);
    expect((await resetAll.json()) as Record<string, unknown>).toMatchObject({
      ok: true,
      changed: true,
      removed: ["claude"],
      activeCount: 0,
    });

    const audit = fixture.store.auditLog(5);
    expect(audit[0]).toMatchObject({ entity: "cli-overrides", action: "cli-overrides.reset-all", target: "all" });
    expect(audit[1]).toMatchObject({ entity: "cli-overrides", action: "cli-overrides.reset", target: "codex" });

    // Zero Settings MCP write tools exist for CLI overrides.
    expect(SETTINGS_TOOLS.some((tool) => /cli[_-]?override/i.test(tool.name))).toBe(false);

    // `get_status` exposes read-only `cliOverrides` alongside `status` and `baseSnapshot`.
    overrides.set("opencode", { version: "2.7.0" });
    const mcpDeps = {
      ...fixture.deps,
      status: () =>
        harnessStatus({
          store: fixture.store,
          ...(fixture.deps.ops.skills === undefined ? {} : { skills: fixture.deps.ops.skills }),
          cliOverrides: overrides,
        }),
      cliOverrides: () => overrides.view(),
    };
    const mcpAnswer = await settingsOwnerCall(mcpDeps, {
      caller: {
        door: "owner",
        kind: "owner",
        key: "owner-sub",
        client: { name: "test", source: "init" },
      },
      tool: "get_status",
      args: {},
      mode: "browser",
    });
    expect(mcpAnswer.kind).toBe("result");
    const payload = (mcpAnswer.kind === "result" ? structured(mcpAnswer.answer) : {}) as {
      status: Record<string, unknown>;
      cliOverrides: { activeCount: number; clis: Array<{ cli: string; override: string | null }> };
    };
    expect(payload.status["CLI overrides"]).toBe("1 active (opencode 2.7.0)");
    expect(payload.cliOverrides.activeCount).toBe(1);
    expect(payload.cliOverrides.clis.find((c) => c.cli === "opencode")?.override).toBe("2.7.0");
  });
});
