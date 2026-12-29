// @effect-diagnostics globalDate:off
// Sparse CLI overrides (ADR-0054, #384): floor-vs-override semver resolution (including prereleases and Claude's
// coupled version/packageVersion/sdkVersion), automatic pruning when a newer Workspace image supersedes an override,
// live Claude versioned catalog and driver snapshot/advisory refresh without DO restart, Settings API read/reset
// authorization, and read-only `get_status` with zero Settings MCP write tools.
import { CLIS } from "@t3flare/sandbox-image/clis";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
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
import { snapshotOf as codexSnapshotOf } from "../src/provider/cli/codexDriver.ts";
import { settingsOwnerCall } from "../src/settings/server.ts";
import { SETTINGS_TOOLS } from "../src/settings/tools.ts";
import {
  CLI_OVERRIDES_KEY,
  type CliFloors,
  cliOverridesChanged,
  cliOverridesStore,
  refreshOnCliOverridesChanged,
} from "../src/updates/cliOverrides.ts";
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
  it("resolves floors, enforces strict SemVer 2.0.0 + prerelease ordering, and prunes superseded overrides including Claude sdkVersion", () => {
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
    expect(storeV1.view().activeCount).toBe(0);

    // Reject malformed SemVer 2.0.0 strings (non-semver, leading zeros, trailing dash).
    expect(storeV1.set("codex", { version: "latest" }).ok).toBe(false);
    expect(storeV1.set("codex", { version: "01.2.3" }).ok).toBe(false);
    expect(storeV1.set("codex", { version: "1.2.3-" }).ok).toBe(false);
    expect(storeV1.set("codex", { version: "1.2.3-01" }).ok).toBe(false);
    expect(storeV1.set("claude", { version: "2.1.340", packageVersion: "bad", sdkVersion: "0.3.340" }).ok).toBe(false);

    // Prerelease ordering: a prerelease of the same version is < release (pruned); a prerelease of a newer version is > floor.
    expect(storeV1.set("pi", { version: "1.5.2-rc.1" })).toMatchObject({ ok: true, pruned: true, changed: false });
    expect(storeV1.set("pi", { version: "1.6.0-rc.1" })).toMatchObject({ ok: true, pruned: false, changed: true });
    expect(storeV1.effectiveVersion("pi")).toBe("1.6.0-rc.1");
    // Final release 1.6.0 > prerelease 1.6.0-rc.1.
    expect(storeV1.set("pi", { version: "1.6.0" })).toMatchObject({ ok: true, pruned: false, changed: true });
    expect(storeV1.effectiveVersion("pi")).toBe("1.6.0");

    // Set newer overrides for codex and coupled claude.
    expect(storeV1.set("codex", { version: "0.168.0" })).toMatchObject({ ok: true, pruned: false, changed: true });
    expect(
      storeV1.set("claude", { version: "2.1.340", packageVersion: "0.113.0", sdkVersion: "0.3.340" }),
    ).toMatchObject({ ok: true, pruned: false, changed: true });
    expect(changes).toBe(4);
    expect(storeV1.view().activeCount).toBe(3);

    // Deploying FLOORS_V2 supersedes codex (==) and claude (==) while keeping pi (>).
    const storeV2 = cliOverridesStore(kv, { floors: FLOORS_V2, now: () => 1_700_000_000_000 });
    expect(storeV2.load()).toEqual({ pi: { version: "1.6.0", updatedAt: 1_700_000_000_000 } });
    expect(kv.get<Record<string, unknown>>(CLI_OVERRIDES_KEY)).toEqual({
      pi: { version: "1.6.0", updatedAt: 1_700_000_000_000 },
    });

    // Claude coupled floor check: a lower packageVersion OR lower sdkVersion is pruned even if version is higher.
    kv.put(CLI_OVERRIDES_KEY, {
      claude: { version: "2.1.350", packageVersion: "0.112.0", sdkVersion: "0.3.350", updatedAt: 1 },
    });
    expect(storeV2.load()).toEqual({});
    expect(kv.has(CLI_OVERRIDES_KEY)).toBe(false);

    kv.put(CLI_OVERRIDES_KEY, {
      claude: { version: "2.1.350", packageVersion: "0.114.0", sdkVersion: "0.3.339", updatedAt: 1 },
    });
    expect(storeV2.load()).toEqual({});
    expect(kv.has(CLI_OVERRIDES_KEY)).toBe(false);

    // An SDK-only advance for Claude is preserved.
    expect(
      storeV2.set("claude", { version: "2.1.340", packageVersion: "0.113.0", sdkVersion: "0.3.341" }),
    ).toMatchObject({ ok: true, pruned: false, changed: true });
    expect(storeV2.effectiveClaude()).toEqual({
      version: "2.1.340",
      packageVersion: "0.113.0",
      sdkVersion: "0.3.341",
    });

    // Setting a version <= floor prunes an existing override.
    storeV2.set("pi", { version: "1.6.0" });
    expect(storeV2.set("pi", { version: "1.5.2" })).toMatchObject({ ok: true, pruned: true, changed: true });
    expect(storeV2.load().pi).toBeUndefined();
  });
});

describe("runtime CLI reads, Claude catalog gating, and live driver refresh", () => {
  it("gates Claude bundled catalog models by runtime override and refreshes live driver snapshots without DO restart", async () => {
    const kv = memoryKv();
    const olderFloor: CliFloors = {
      ...FLOORS_V1,
      claude: { version: "2.1.200", packageVersion: "0.100.0", sdkVersion: "0.3.200" },
    };
    const store = cliOverridesStore(kv, {
      floors: olderFloor,
      now: () => 1_700_000_000_000,
      onChanged: () => cliOverridesChanged(),
    });
    bindEnvironmentServices({ cliOverrides: store } as unknown as EnvironmentServices);

    // Pick a real version-gated model present at CLIS.claude.version (2.1.331) but absent at the 2.1.200 floor.
    const floorModels = resolveClaudeModelsForVersion(BUNDLED_CLAUDE_MODEL_CATALOG, "2.1.200");
    const newerModels = resolveClaudeModelsForVersion(BUNDLED_CLAUDE_MODEL_CATALOG, CLIS.claude.version);
    const floorSlugs = new Set(floorModels.map((model) => model.slug));
    const gatedModel = newerModels.find((model) => model.slug.startsWith("claude-") && !floorSlugs.has(model.slug));
    expect(gatedModel).toBeDefined();

    // At the 2.1.200 floor: gated model is excluded and isClaudeVersionedModel returns false.
    expect(claudeDirectModels().some((model) => model.slug === gatedModel!.slug)).toBe(false);
    expect(isClaudeVersionedModel(gatedModel!.slug)).toBe(false);

    // Storing a newer Claude override unlocks the gated model immediately without restarting EnvironmentDO.
    store.set("claude", {
      version: CLIS.claude.version,
      packageVersion: CLIS.claude.packageVersion,
      sdkVersion: CLIS.claude.sdkVersion,
    });
    expect(effectiveCliVersionNow("claude")).toBe(CLIS.claude.version);
    expect(effectiveCliPinVersionNow("claude")).toBe(CLIS.claude.packageVersion);
    expect(claudeDirectModels().some((model) => model.slug === gatedModel!.slug)).toBe(true);
    expect(isClaudeVersionedModel(gatedModel!.slug)).toBe(true);

    // Live driver snapshot subscription refreshes immediately on store.set and store.reset without DO restart.
    await Effect.runPromise(
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const versionsRef = yield* Ref.make<ReadonlyArray<string | null>>([]);
        const recordVersion = codexSnapshotOf(true, undefined).pipe(
          Effect.flatMap((snap) => Ref.update(versionsRef, (list) => [...list, snap.version])),
        );
        yield* recordVersion;
        yield* refreshOnCliOverridesChanged(recordVersion).pipe(Effect.provideService(Scope.Scope, scope));

        store.set("codex", { version: "0.169.0" });
        yield* Effect.yieldNow;
        yield* Effect.sleep("10 millis");

        store.reset("codex");
        yield* Effect.yieldNow;
        yield* Effect.sleep("10 millis");

        yield* Scope.close(scope, { _tag: "Success", value: undefined } as never);
        const observed = yield* Ref.get(versionsRef);
        expect(observed).toEqual(["0.167.2", "0.169.0", "0.167.2"]);
      }),
    );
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
    expect((await resetOne.json()) as Record<string, unknown>).toMatchObject({
      ok: true,
      changed: true,
      removed: ["codex"],
      activeCount: 1,
    });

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

    // `get_status`, `/api/cli-overrides`, `/api/status`, and the Status page expose live/failed `stagedCliUpdate`.
    overrides.set("opencode", { version: "2.7.0" });
    const failedUpdate = {
      updateId: "upd-fail-1",
      cli: "antigravity" as const,
      label: "Antigravity",
      from: "1.6.4",
      to: "1.7.0",
      state: "failed" as const,
      startedAt: 1_700_000_000_000,
      updatedAt: 1_700_000_010_000,
      phase: "running" as const,
      exitCode: 23,
      message: "CLI override install exited 23",
      output: "curl: (23) Failure writing output to destination\n",
    };
    const panelWithUpdate = {
      ...ownerPanel,
      stagedCliUpdate: () => failedUpdate,
    };
    const apiOverridesRes = await handleHarness(
      new Request(`https://${host}${CLI_OVERRIDES_API_PATH}`),
      panelWithUpdate,
    );
    expect(apiOverridesRes.status).toBe(200);
    expect((await apiOverridesRes.json()) as Record<string, unknown>).toMatchObject({
      activeCount: 1,
      stagedCliUpdate: { updateId: "upd-fail-1", state: "failed", exitCode: 23 },
    });
    const apiStatusRes = await handleHarness(
      new Request(`https://${host}/_t3flare/settings/api/status`),
      panelWithUpdate,
    );
    expect(apiStatusRes.status).toBe(200);
    expect(((await apiStatusRes.json()) as Record<string, unknown>)["CLI update"]).toContain(
      "Antigravity 1.6.4 -> 1.7.0 failed",
    );
    const htmlStatusRes = await handleHarness(new Request(`https://${host}/_t3flare/settings/status`), panelWithUpdate);
    expect(htmlStatusRes.status).toBe(200);
    const statusHtml = await htmlStatusRes.text();
    expect(statusHtml).toContain('data-cli-update-state="failed"');
    expect(statusHtml).toContain("Update failed");
    expect(statusHtml).toContain("curl: (23) Failure writing output to destination");

    const mcpDeps = {
      ...fixture.deps,
      status: () =>
        harnessStatus({
          store: fixture.store,
          ...(fixture.deps.ops.skills === undefined ? {} : { skills: fixture.deps.ops.skills }),
          cliOverrides: overrides,
          stagedCliUpdate: failedUpdate,
        }),
      cliOverrides: () => overrides.view(),
      stagedCliUpdate: () => failedUpdate,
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
      cliOverrides: { activeCount: number; clis: Array<{ cli: string; override: string | null }> };
      stagedCliUpdate: { updateId: string; state: string; exitCode: number };
    };
    expect(payload.cliOverrides.activeCount).toBe(1);
    expect(payload.cliOverrides.clis.find((c) => c.cli === "opencode")?.override).toBe("2.7.0");
    expect(payload.stagedCliUpdate).toMatchObject({ updateId: "upd-fail-1", state: "failed", exitCode: 23 });
  });
});
