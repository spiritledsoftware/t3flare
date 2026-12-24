// @effect-diagnostics globalDate:off globalTimers:off
// In-place npm CLI updates (ADR-0054 #386): fail-closed npm resolution for Pi (`@earendil-works/pi-coding-agent`) and
// Claude Code (`@agentclientprotocol/claude-agent-acp` -> exact `@anthropic-ai/claude-agent-sdk` -> `claudeCodeVersion`),
// bounded timeouts & body cancellation, advisory alignment with exact-pin rules, t3code compatibility manifest gate for
// both Pi and Claude, stage availability independent of T3FLARE_UPDATE_REPO, staged atomic commit updating live Claude
// direct models and provider snapshot without DO restart, adapter-only bumps, and failure rollback.
import { type BaseBuildRecord, outsideRequestTimedOut, type StagedCliBuildStatus } from "@t3flare/harness-registry";
import { CLIS } from "@t3flare/sandbox-image/clis";
import { ProviderDriverKind } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { BUNDLED_CLAUDE_MODEL_CATALOG, resolveClaudeModelsForVersion } from "t3/src/provider/ClaudeModelCatalog.ts";
import { afterEach, describe, expect, it } from "vitest";

import { bindEnvironmentServices, effectiveCliVersionNow, type EnvironmentServices } from "../src/agents/bindings.ts";
import { type AcpCliDriverSpec, snapshotOf as acpSnapshotOf } from "../src/provider/cli/acpDriver.ts";
import { claudeDirectModels, isClaudeVersionedModel } from "../src/provider/cli/claudeEndpoints.ts";
import { checkCliCompatibility } from "../src/updates/cliCompatibility.ts";
import {
  type CliFloors,
  cliOverridesChanged,
  cliOverridesStore,
  onCliOverridesChanged,
} from "../src/updates/cliOverrides.ts";
import { cliMaintenance, lookupLatestCliVersion, runCliUpdate } from "../src/updates/cliUpdate.ts";
import { IN_FLIGHT_CLI_UPDATE_KEY, inPlaceCliUpdater } from "../src/updates/inPlaceCliUpdate.ts";
import {
  parseClaudeAcpReleaseDocument,
  parseClaudeSdkReleaseDocument,
  parsePiReleaseDocument,
  resolveNpmCliRelease,
} from "../src/updates/npmRelease.ts";

const FLOORS: CliFloors = {
  codex: { version: "0.167.2" },
  opencode: { version: "2.6.7" },
  antigravity: { version: "1.6.4" },
  pi: { version: "1.5.2" },
  claude: { version: "2.1.200", packageVersion: "0.100.0", sdkVersion: "0.3.200" },
};

const CLAUDE_PRESENTATION: AcpCliDriverSpec["presentation"] = {
  displayName: "Claude",
  showInteractionModeToggle: true,
  supportedRuntimeModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
  supportsConversationRollback: false,
};

const memoryKv = () => {
  const map = new Map<string, unknown>();
  return {
    get: <T>(key: string): T | undefined => map.get(key) as T | undefined,
    put: (key: string, value: unknown) => void map.set(key, structuredClone(value)),
    delete: (key: string) => map.delete(key),
    has: (key: string) => map.has(key),
  };
};

afterEach(() => {
  bindEnvironmentServices(undefined as unknown as EnvironmentServices);
});

describe("fail-closed npm CLI release resolution (Pi and Claude Code)", () => {
  it("resolves exact Pi SemVer 2.0.0, cancels non-OK bodies, and reports bounded request/body timeouts", async () => {
    expect(parsePiReleaseDocument({ version: "1.6.0" })).toEqual({ kind: "npm", cli: "pi", version: "1.6.0" });
    expect(parsePiReleaseDocument({ version: "01.6.0" })).toBeNull();
    expect(parsePiReleaseDocument({ version: "^1.6.0" })).toBeNull();
    expect(parsePiReleaseDocument({})).toBeNull();

    const ok = await resolveNpmCliRelease("pi", {
      fetch: async (url) => {
        expect(url).toBe("https://registry.npmjs.org/@earendil-works%2Fpi-coding-agent/latest");
        return Response.json({ version: "1.6.0" });
      },
    });
    expect(ok).toEqual({ ok: true, release: { kind: "npm", cli: "pi", version: "1.6.0" } });

    let cancelled = false;
    const httpErr = await resolveNpmCliRelease("pi", {
      fetch: async () =>
        ({
          ok: false,
          status: 503,
          body: {
            cancel: async () => {
              cancelled = true;
            },
          },
        }) as unknown as Response,
    });
    expect(httpErr.ok).toBe(false);
    expect(cancelled).toBe(true);

    const bodyTimedOut = await resolveNpmCliRelease("pi", {
      timeoutMs: () => 5_000,
      fetch: async () =>
        ({
          ok: true,
          status: 200,
          json: async () => {
            throw new DOMException("body timed out", "TimeoutError");
          },
        }) as unknown as Response,
    });
    expect(bodyTimedOut.ok).toBe(false);
    if (!bodyTimedOut.ok) expect(bodyTimedOut.error).toContain(outsideRequestTimedOut(5_000));
  });

  it("resolves coupled Claude Code ACP/SDK/claudeCodeVersion, aligns advisory with exact SDK pin, and fails closed on ranges or mismatches", async () => {
    expect(
      parseClaudeAcpReleaseDocument({
        version: "0.112.0",
        dependencies: { "@anthropic-ai/claude-agent-sdk": "0.3.331" },
      }),
    ).toEqual({ packageVersion: "0.112.0", sdkVersion: "0.3.331" });
    expect(
      parseClaudeAcpReleaseDocument({
        version: "0.112.0",
        dependencies: { "@anthropic-ai/claude-agent-sdk": "^0.3.331" },
      }),
    ).toBeNull();
    expect(
      parseClaudeSdkReleaseDocument({ version: "0.3.999", claudeCodeVersion: "2.1.331" }, "0.112.0", "0.3.331"),
    ).toBeNull();
    expect(parseClaudeSdkReleaseDocument({ version: "0.3.331" }, "0.112.0", "0.3.331")).toBeNull();

    // lookupLatestCliVersion("claude") also rejects non-exact SDK ranges so it never advertises an un-installable update.
    expect(
      await lookupLatestCliVersion("claude", async () =>
        Response.json({ version: "0.115.0", dependencies: { "@anthropic-ai/claude-agent-sdk": "^0.3.340" } }),
      ),
    ).toBeNull();

    const ok = await resolveNpmCliRelease("claude", {
      fetch: async (url) => {
        if (url === "https://registry.npmjs.org/@agentclientprotocol%2Fclaude-agent-acp/latest") {
          return Response.json({
            version: CLIS.claude.packageVersion,
            dependencies: { "@anthropic-ai/claude-agent-sdk": CLIS.claude.sdkVersion },
          });
        }
        if (url === `https://registry.npmjs.org/@anthropic-ai%2Fclaude-agent-sdk/${CLIS.claude.sdkVersion}`) {
          return Response.json({
            version: CLIS.claude.sdkVersion,
            claudeCodeVersion: CLIS.claude.version,
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    expect(ok).toEqual({
      ok: true,
      release: {
        kind: "npm",
        cli: "claude",
        version: CLIS.claude.version,
        packageVersion: CLIS.claude.packageVersion,
        sdkVersion: CLIS.claude.sdkVersion,
      },
    });

    const timedOut = await resolveNpmCliRelease("claude", {
      timeoutMs: () => 4_000,
      fetch: async () => {
        throw new DOMException("timed out", "TimeoutError");
      },
    });
    expect(timedOut.ok).toBe(false);
    if (!timedOut.ok) expect(timedOut.error).toContain(outsideRequestTimedOut(4_000));
  });
});

describe("in-place npm CLI updates: compatibility gate, live Claude snapshot/catalog, Pi happy path, and rollback", () => {
  it("gates Pi & Claude compatibility, updates Claude direct models and provider snapshot live, commits Pi, and rolls back on failure", async () => {
    const kv = memoryKv();
    let notifications = 0;
    const stopListening = onCliOverridesChanged(() => {
      notifications++;
    });
    const store = cliOverridesStore(kv, {
      floors: FLOORS,
      now: () => 1_700_000_000_000,
      onChanged: () => cliOverridesChanged(),
    });

    let stageCalls = 0;
    let commitCalls = 0;
    let releaseBuilderGate!: () => void;
    let builderGate = new Promise<void>((resolve) => void (releaseBuilderGate = resolve));
    let builderOutcome: StagedCliBuildStatus["state"] = "ready";
    let nextClaudePackageVersion: string = CLIS.claude.packageVersion;
    let nextPiVersion = "1.6.0";

    const updater = inPlaceCliUpdater({
      kv,
      cliOverrides: store,
      builder: () => ({
        builderStageCliUpdate: async ({ updateId }) => {
          stageCalls++;
          return { updateId, state: "building", phase: "running" };
        },
        builderStagedCliStatus: async ({ updateId }) => {
          await builderGate;
          return builderOutcome === "ready"
            ? {
                updateId,
                state: "ready",
                snapshot: {
                  id: `snap-${stageCalls}`,
                  size: 4096,
                  key: "a".repeat(64),
                  imageDigest: "img@sha256:1",
                  builtAt: 1_700_000_000_000,
                  tookMs: 3_000,
                },
              }
            : {
                updateId,
                state: "failed",
                failure: {
                  at: 1_700_000_000_000,
                  phase: "running",
                  exitCode: 1,
                  message: "CLI override install exited 1",
                  output: "npm ERR! E404 not found",
                },
              };
        },
        builderCommitCliUpdate: async () => {
          commitCalls++;
          return { key: "a".repeat(64), state: "ready", good: null, at: 1_700_000_000_000 } satisfies BaseBuildRecord;
        },
      }),
      resolveRelease: async (cli) =>
        cli === "claude"
          ? {
              ok: true,
              release: {
                kind: "npm",
                cli: "claude",
                version: CLIS.claude.version,
                packageVersion: nextClaudePackageVersion,
                sdkVersion: CLIS.claude.sdkVersion,
              },
            }
          : { ok: true, release: { kind: "npm", cli: "pi", version: nextPiVersion } },
      checkCompatibility: checkCliCompatibility,
      pollMs: 1,
      sleep: async () => undefined,
      now: () => 1_700_000_000_000,
      newId: () => `upd-${stageCalls + 1}`,
    });

    bindEnvironmentServices({
      cliOverrides: store,
      inPlaceCliUpdates: updater,
      updates: undefined,
      cliSignIns: {
        available: true,
        status: () => ({ signedIn: true, updatedAt: 1_700_000_000_000 }),
        has: () => true,
      },
    } as unknown as EnvironmentServices);

    const readClaudeSnapshot = () =>
      Effect.runPromise(
        acpSnapshotOf(
          {
            cli: "claude",
            driver: ProviderDriverKind.make("claudeAgent"),
            presentation: CLAUDE_PRESENTATION,
            version: () => effectiveCliVersionNow("claude"),
          },
          true,
        ),
      );

    try {
      // 1. Both Pi and Claude expose real update capabilities on any Stage with a Builder even with NO Update target.
      expect(cliMaintenance(ProviderDriverKind.make("pi"), "pi").update).not.toBeNull();
      expect(cliMaintenance(ProviderDriverKind.make("claudeAgent"), "claude").update).not.toBeNull();

      // 2. Compatibility gate refuses incompatible Claude AND incompatible Pi (< 0.84.3) BEFORE starting Builder.
      const incompatClaude = await inPlaceCliUpdater({
        kv: memoryKv(),
        cliOverrides: cliOverridesStore(memoryKv(), {
          floors: { ...FLOORS, claude: { version: "0.0.0", packageVersion: "0.0.1", sdkVersion: "0.0.1" } },
        }),
        builder: () => {
          throw new Error("Builder must not be called for incompatible Claude version");
        },
        resolveRelease: async () => ({
          ok: true,
          release: { kind: "npm", cli: "claude", version: "0.1.0", packageVersion: "0.1.0", sdkVersion: "0.1.0" },
        }),
        checkCompatibility: checkCliCompatibility,
      }).run("claude");
      expect(incompatClaude.exitCode).toBe(1);
      expect(incompatClaude.stderr).toContain("compatibility manifest");

      const incompatPi = await inPlaceCliUpdater({
        kv: memoryKv(),
        cliOverrides: cliOverridesStore(memoryKv(), { floors: { ...FLOORS, pi: { version: "0.0.0" } } }),
        builder: () => {
          throw new Error("Builder must not be called for incompatible Pi version");
        },
        resolveRelease: async () => ({
          ok: true,
          release: { kind: "npm", cli: "pi", version: "0.50.0" },
        }),
        checkCompatibility: checkCliCompatibility,
      }).run("pi");
      expect(incompatPi.exitCode).toBe(1);
      expect(incompatPi.stderr).toContain("compatibility manifest");

      // Pick a real version-gated model unlocked at CLIS.claude.version vs the 2.1.200 floor.
      const floorSlugs = new Set(
        resolveClaudeModelsForVersion(BUNDLED_CLAUDE_MODEL_CATALOG, "2.1.200").map((model) => model.slug),
      );
      const gatedModel = resolveClaudeModelsForVersion(BUNDLED_CLAUDE_MODEL_CATALOG, CLIS.claude.version).find(
        (model) => model.slug.startsWith("claude-") && !floorSlugs.has(model.slug),
      );
      expect(gatedModel).toBeDefined();

      const snapBefore = await readClaudeSnapshot();
      expect(snapBefore.version).toBe("2.1.200");
      expect(snapBefore.models.some((model) => model.slug === gatedModel!.slug)).toBe(false);

      // 3. Staged Claude update keeps overrides & provider snapshot untouched while building, then updates live on proof.
      const runPromise = runCliUpdate(["claude"]);
      expect(store.load()).toEqual({});
      expect(claudeDirectModels().some((model) => model.slug === gatedModel!.slug)).toBe(false);
      expect(notifications).toBe(0);

      releaseBuilderGate();
      const claudeAns = await runPromise;
      expect(claudeAns.exitCode).toBe(0);
      expect(stageCalls).toBe(1);
      expect(commitCalls).toBe(1);
      expect(store.effectiveClaude()).toEqual({
        version: CLIS.claude.version,
        packageVersion: CLIS.claude.packageVersion,
        sdkVersion: CLIS.claude.sdkVersion,
      });
      const snapAfter = await readClaudeSnapshot();
      expect(snapAfter.version).toBe(CLIS.claude.version);
      expect(snapAfter.models.some((model) => model.slug === gatedModel!.slug)).toBe(true);
      expect(isClaudeVersionedModel(gatedModel!.slug)).toBe(true);
      expect(notifications).toBe(1);
      expect(kv.has(IN_FLIGHT_CLI_UPDATE_KEY)).toBe(false);

      // 4. Adapter-only bump (`packageVersion` advances while `version` and `sdkVersion` stay equal) formats stdout cleanly.
      builderGate = Promise.resolve();
      nextClaudePackageVersion = "0.999.0";
      const adapterBumpAns = await runCliUpdate(["claude"]);
      expect(adapterBumpAns.exitCode).toBe(0);
      expect(adapterBumpAns.stdout).toContain("adapter 0.999.0");
      expect(adapterBumpAns.stdout).not.toContain(`from ${CLIS.claude.version} to ${CLIS.claude.version}`);
      expect(stageCalls).toBe(2);
      expect(store.effectiveClaude().packageVersion).toBe("0.999.0");
      expect(notifications).toBe(2);

      // 5. Pi happy-path staged commit updates effectiveVersion and serializes into builderOverrides() alongside Claude.
      const piOk = await runCliUpdate(["pi"]);
      expect(piOk.exitCode).toBe(0);
      expect(store.effectiveVersion("pi")).toBe("1.6.0");
      expect(store.builderOverrides()).toEqual([
        {
          kind: "npm",
          cli: "claude",
          version: CLIS.claude.version,
          packageVersion: "0.999.0",
          sdkVersion: CLIS.claude.sdkVersion,
        },
        { kind: "npm", cli: "pi", version: "1.6.0" },
      ]);
      expect(notifications).toBe(3);

      // 6. Failed Pi install in Builder leaves committed overrides & notifications untouched.
      nextPiVersion = "1.7.0";
      builderOutcome = "failed";
      const piFail = await runCliUpdate(["pi"]);
      expect(piFail.exitCode).toBe(1);
      expect(piFail.stderr).toContain("npm ERR! E404 not found");
      expect(store.effectiveVersion("pi")).toBe("1.6.0");
      expect(store.effectiveClaude().packageVersion).toBe("0.999.0");
      expect(notifications).toBe(3);
      expect(kv.has(IN_FLIGHT_CLI_UPDATE_KEY)).toBe(false);
    } finally {
      stopListening();
    }
  });

  it("retires automatic cli-bump.yml dispatch: refuses cleanly for all five CLIs when no Builder is configured even if an Update target exists", async () => {
    let dispatched = false;
    bindEnvironmentServices({
      inPlaceCliUpdates: undefined,
      updates: {
        configured: true,
        press: async () => {
          dispatched = true;
          throw new Error("cli-bump.yml must never be dispatched automatically");
        },
        record: () => undefined,
        settle: async () => undefined,
        fail: () => undefined,
      },
    } as unknown as EnvironmentServices);

    const clis = [
      ["codex", ProviderDriverKind.make("codex")],
      ["opencode", ProviderDriverKind.make("opencode")],
      ["antigravity", ProviderDriverKind.make("antigravity")],
      ["pi", ProviderDriverKind.make("pi")],
      ["claude", ProviderDriverKind.make("claudeAgent")],
    ] as const;

    for (const [cli, driver] of clis) {
      expect(cliMaintenance(driver, cli).update).toBeNull();
      const res = await runCliUpdate([cli]);
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain("no Container Builder");
    }
    expect(dispatched).toBe(false);
  });
});
