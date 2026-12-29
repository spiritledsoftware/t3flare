// @effect-diagnostics globalDate:off globalTimers:off
// In-place binary CLI updates (ADR-0054 #385): fail-closed upstream digest resolution (OpenCode SHA256SUMS,
// Antigravity manifests/linux_amd64.json, Codex GitHub Releases API with read-only token + unauthenticated fallback),
// t3code compatibility manifest gate, stage availability independent of T3FLARE_UPDATE_REPO, staged atomic commit,
// failure rollback, same-CLI re-attach vs different-CLI refusal concurrency, and Settings reset Builder poke.
import {
  type BaseBuildRecord,
  binaryCliArtifactUrl,
  isBinaryUpdateCli,
  outsideRequestTimedOut,
  type StagedCliBuildStatus,
} from "@t3flare/harness-registry";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { afterEach, describe, expect, it } from "vitest";

import { bindEnvironmentServices, type EnvironmentServices } from "../src/agents/bindings.ts";
import { csrfToken } from "../src/harness/csrf.ts";
import { CLI_OVERRIDES_RESET_API_PATH, CSRF_HEADER, handleHarness } from "../src/harness/panel.ts";
import {
  parseCodexReleaseDigest,
  parseOpencodeSha256Sums,
  resolveBinaryCliRelease,
} from "../src/updates/binaryRelease.ts";
import { checkCliCompatibility } from "../src/updates/cliCompatibility.ts";
import {
  type CliFloors,
  cliOverridesChanged,
  cliOverridesStore,
  onCliOverridesChanged,
} from "../src/updates/cliOverrides.ts";
import { runCliUpdate } from "../src/updates/cliUpdate.ts";
import {
  FAILURE_OUTPUT_TAIL_CHARS,
  IN_FLIGHT_CLI_UPDATE_KEY,
  inPlaceCliUpdater,
  LAST_CLI_UPDATE_KEY,
  readCliUpdateView,
} from "../src/updates/inPlaceCliUpdate.ts";
import type { AuditEntry } from "../src/harness/store.ts";
import { settingsFixture } from "./settingsFixture.ts";

const FLOORS: CliFloors = {
  codex: { version: "0.167.2" },
  opencode: { version: "2.6.7" },
  antigravity: { version: "1.6.4" },
  pi: { version: "1.5.2" },
  claude: { version: "2.1.331", packageVersion: "0.112.0", sdkVersion: "0.3.331" },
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

describe("fail-closed binary CLI digest resolution", () => {
  it("resolves OpenCode SHA256SUMS for exact opencode-linux-x64.tar.gz and fails closed on missing or conflicting digests", async () => {
    const exactHash = "a".repeat(64);
    const otherHash = "b".repeat(64);
    const sums = [
      `${otherHash}  opencode-linux-x64-baseline.tar.gz`,
      `${otherHash}  opencode-linux-x64-musl.tar.gz`,
      `${exactHash}  opencode-linux-x64.tar.gz`,
    ].join("\n");
    expect(parseOpencodeSha256Sums(sums)).toBe(exactHash);
    expect(parseOpencodeSha256Sums(`${otherHash}  opencode-linux-x64-musl.tar.gz\n`)).toBeNull();
    expect(
      parseOpencodeSha256Sums(`${exactHash}  opencode-linux-x64.tar.gz\n${otherHash}  opencode-linux-x64.tar.gz\n`),
    ).toBeNull();

    const ok = await resolveBinaryCliRelease("opencode", {
      fetch: async (url) => {
        if (new URL(url).hostname === "registry.npmjs.org") return Response.json({ version: "2.8.0" });
        if (url === "https://github.com/anomalyco/opencode/releases/download/v2.8.0/SHA256SUMS")
          return new Response(sums, { status: 200 });
        return new Response("not found", { status: 404 });
      },
    });
    expect(ok).toEqual({
      ok: true,
      release: {
        kind: "binary",
        cli: "opencode",
        version: "2.8.0",
        url: binaryCliArtifactUrl("opencode", "2.8.0"),
        algorithm: "sha256",
        digest: exactHash,
      },
    });

    // Timeout reports outsideRequestTimedOut.
    const timedOut = await resolveBinaryCliRelease("opencode", {
      timeoutMs: () => 5_000,
      fetch: async () => {
        throw new DOMException("timed out", "TimeoutError");
      },
    });
    expect(timedOut.ok).toBe(false);
    if (!timedOut.ok) expect(timedOut.error).toContain(outsideRequestTimedOut(5_000));

    // Body-read timeout on response.text() reports outsideRequestTimedOut cleanly instead of throwing uncaught.
    const bodyTimedOut = await resolveBinaryCliRelease("opencode", {
      timeoutMs: () => 5_000,
      fetch: async (url) => {
        if (new URL(url).hostname === "registry.npmjs.org") return Response.json({ version: "2.8.0" });
        return {
          ok: true,
          status: 200,
          text: async () => {
            throw new DOMException("body timed out", "TimeoutError");
          },
        } as unknown as Response;
      },
    });
    expect(bodyTimedOut.ok).toBe(false);
    if (!bodyTimedOut.ok) expect(bodyTimedOut.error).toContain(outsideRequestTimedOut(5_000));
  });

  it("resolves Codex sha256 digest with read-only GitHub token, falls back cleanly on 401/403/404, and fails closed when missing", async () => {
    const digest = "c".repeat(64);
    expect(
      parseCodexReleaseDigest({
        assets: [{ name: "codex-x86_64-unknown-linux-musl.tar.gz", digest: `sha256:${digest}` }],
      }),
    ).toBe(digest);
    expect(parseCodexReleaseDigest({ assets: [{ name: "codex-x86_64-unknown-linux-musl.tar.gz" }] })).toBeNull();

    const authHeadersSeen: Array<string | null> = [];
    const fallbackOk = await resolveBinaryCliRelease("codex", {
      githubToken: async () => "ghs_repo_scoped_token",
      fetch: async (url, init) => {
        if (new URL(url).hostname === "registry.npmjs.org") return Response.json({ version: "0.180.0" });
        const auth = new Headers(init?.headers).get("authorization");
        authHeadersSeen.push(auth);
        if (auth !== null) return new Response("forbidden", { status: 403 });
        return Response.json({
          tag_name: "rust-v0.180.0",
          assets: [{ name: "codex-x86_64-unknown-linux-musl.tar.gz", digest: `sha256:${digest}` }],
        });
      },
    });
    expect(authHeadersSeen).toEqual(["Bearer ghs_repo_scoped_token", null]);
    expect(fallbackOk).toEqual({
      ok: true,
      release: {
        kind: "binary",
        cli: "codex",
        version: "0.180.0",
        url: binaryCliArtifactUrl("codex", "0.180.0"),
        algorithm: "sha256",
        digest,
      },
    });

    // Missing digest fails closed.
    const missingDigest = await resolveBinaryCliRelease("codex", {
      fetch: async (url) => {
        if (new URL(url).hostname === "registry.npmjs.org") return Response.json({ version: "0.180.0" });
        return Response.json({ assets: [{ name: "codex-x86_64-unknown-linux-musl.tar.gz", digest: null }] });
      },
    });
    expect(missingDigest.ok).toBe(false);
  });

  it("validates Antigravity linux_amd64 manifest strictly and fails closed on bad sha512 or URL", async () => {
    const sha512 = "d".repeat(128);
    const url = binaryCliArtifactUrl("antigravity", "1.7.0", "9999");
    const ok = await resolveBinaryCliRelease("antigravity", {
      fetch: async () => Response.json({ version: "1.7.0", url, sha512 }),
    });
    expect(ok).toEqual({
      ok: true,
      release: {
        kind: "binary",
        cli: "antigravity",
        version: "1.7.0",
        build: "9999",
        url,
        algorithm: "sha512",
        digest: sha512,
      },
    });

    const bad = await resolveBinaryCliRelease("antigravity", {
      fetch: async () => Response.json({ version: "1.7.0", url: "https://evil.example/agy.tar.gz", sha512 }),
    });
    expect(bad.ok).toBe(false);
  });
});

describe("compatibility gate, staged commit, concurrency, idle hold, transient RPC fail-closed, and reset poke", () => {
  it("gates on compatibility manifest before Builder, holds idle protection, keeps overrides untouched until proof, handles concurrency, and pokes Builder on reset", async () => {
    const kv = memoryKv();
    let changeNotifications = 0;
    const stopListening = onCliOverridesChanged(() => {
      changeNotifications++;
    });
    const store = cliOverridesStore(kv, {
      floors: FLOORS,
      now: () => 1_700_000_000_000,
      onChanged: () => cliOverridesChanged(),
    });

    let stageCalls = 0;
    let commitCalls = 0;
    let activeIdleHolds = 0;
    let maxIdleHolds = 0;
    let releaseBuilderGate!: () => void;
    let builderGate = new Promise<void>((resolve) => void (releaseBuilderGate = resolve));
    let builderOutcome: StagedCliBuildStatus["state"] = "ready";
    const auditEntries: Array<AuditEntry> = [];

    const updater = inPlaceCliUpdater({
      kv,
      cliOverrides: store,
      audit: (entry) => void auditEntries.push(entry),
      holdIdle: () => {
        activeIdleHolds++;
        maxIdleHolds = Math.max(maxIdleHolds, activeIdleHolds);
        return () => {
          activeIdleHolds--;
        };
      },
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
                  id: "snap-proved",
                  size: 1024,
                  key: "e".repeat(64),
                  imageDigest: "img@sha256:1",
                  builtAt: 1_700_000_000_000,
                  tookMs: 2_000,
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
                  output: "x".repeat(FAILURE_OUTPUT_TAIL_CHARS + 200) + "sha256 checksum mismatch",
                },
              };
        },
        builderCommitCliUpdate: async () => {
          commitCalls++;
          return { key: "e".repeat(64), state: "ready", good: null, at: 1_700_000_000_000 } satisfies BaseBuildRecord;
        },
      }),
      resolveRelease: async (cli) => {
        if (!isBinaryUpdateCli(cli)) return { ok: false, error: `unexpected non-binary cli ${cli}` };
        return {
          ok: true,
          release: {
            kind: "binary",
            cli,
            version: cli === "codex" ? "0.180.0" : "2.8.0",
            url: binaryCliArtifactUrl(cli, cli === "codex" ? "0.180.0" : "2.8.0"),
            algorithm: "sha256",
            digest: "a".repeat(64),
          },
        };
      },
      checkCompatibility: (cli, version) =>
        version === "0.180.0" || version === "2.8.0"
          ? {
              ok: true,
              cli,
              driver: ProviderDriverKind.make(cli),
              version,
              status: "supported",
              message: null,
              recommendedRange: null,
              recommendedVersion: null,
            }
          : checkCliCompatibility(cli, version),
      pollMs: 1,
      sleep: async () => undefined,
      now: () => 1_700_000_000_000,
      newId: () => `upd-${stageCalls + 1}`,
    });

    try {
      // 1. Compatibility gate failure stops BEFORE starting Builder (using real t3code model-manifest.json).
      const incompatStore = cliOverridesStore(memoryKv(), { floors: { ...FLOORS, codex: { version: "0.0.0" } } });
      const compatRes = await inPlaceCliUpdater({
        kv: memoryKv(),
        cliOverrides: incompatStore,
        builder: () => {
          throw new Error("Builder must not be called for incompatible release");
        },
        resolveRelease: async () => ({
          ok: true,
          release: {
            kind: "binary",
            cli: "codex",
            version: "0.1.0",
            url: binaryCliArtifactUrl("codex", "0.1.0"),
            algorithm: "sha256",
            digest: "a".repeat(64),
          },
        }),
        checkCompatibility: checkCliCompatibility,
      }).run("codex");
      expect(compatRes.exitCode).toBe(1);
      expect(compatRes.stderr).toContain("compatibility manifest");

      // 2. Staged atomic commit + concurrency: same-CLI re-attaches (1 idle hold), different-CLI refuses cleanly, live progress streams.
      const progressLines: Array<string> = [];
      const run1 = runCliUpdate(["codex"], { inPlace: updater, onProgress: (line) => void progressLines.push(line) });
      const run2Same = runCliUpdate(["codex"], { inPlace: updater });
      const run3Diff = await runCliUpdate(["opencode"], { inPlace: updater });
      expect(run3Diff.exitCode).toBe(1);
      expect(run3Diff.stderr).toContain("already in progress");
      expect(activeIdleHolds).toBe(1);
      expect(maxIdleHolds).toBe(1);

      // While Builder is running, committed overrides and notifications are completely untouched, while readCliUpdateView exposes the in-flight update.
      expect(store.load()).toEqual({});
      expect(changeNotifications).toBe(0);
      await Promise.resolve();
      await Promise.resolve();
      expect(readCliUpdateView(kv)).toMatchObject({ cli: "codex", state: "building", from: "0.167.2", to: "0.180.0" });

      releaseBuilderGate();
      const [ans1, ans2] = await Promise.all([run1, run2Same]);
      expect(ans1.exitCode).toBe(0);
      expect(ans2).toEqual(ans1);
      expect(progressLines.some((line) => line.includes("Resolving latest Codex"))).toBe(true);
      expect(progressLines.some((line) => line.includes("installing CLI override"))).toBe(true);
      expect(activeIdleHolds).toBe(0);
      expect(stageCalls).toBe(1);
      expect(commitCalls).toBe(1);
      expect(store.effectiveVersion("codex")).toBe("0.180.0");
      expect(store.builderOverrides()).toHaveLength(1);
      expect(changeNotifications).toBe(1);
      expect(kv.has(IN_FLIGHT_CLI_UPDATE_KEY)).toBe(false);
      expect(readCliUpdateView(kv)).toMatchObject({ cli: "codex", state: "committed", from: "0.167.2", to: "0.180.0" });
      expect(auditEntries.map((e) => e.action)).toEqual(["cli-update.started", "cli-update.committed"]);

      // 3. Builder failure leaves committed overrides & notifications untouched, persists LAST_CLI_UPDATE_KEY, audits failure, and names truncation limit.
      builderOutcome = "failed";
      builderGate = Promise.resolve();
      const failAns = await runCliUpdate(["opencode"], { inPlace: updater });
      expect(failAns.exitCode).toBe(1);
      expect(failAns.stderr).toContain("CLI override install exited 1");
      expect(failAns.stderr).toContain(`truncated to last ${FAILURE_OUTPUT_TAIL_CHARS} characters`);
      expect(failAns.stderr).toContain("sha256 checksum mismatch");
      expect(activeIdleHolds).toBe(0);
      expect(store.effectiveVersion("opencode")).toBe("2.6.7");
      expect(store.effectiveVersion("codex")).toBe("0.180.0");
      expect(changeNotifications).toBe(1);
      expect(kv.has(IN_FLIGHT_CLI_UPDATE_KEY)).toBe(false);
      expect(kv.has(LAST_CLI_UPDATE_KEY)).toBe(true);
      expect(readCliUpdateView(kv)).toMatchObject({
        cli: "opencode",
        state: "failed",
        phase: "running",
        exitCode: 1,
        message: "CLI override install exited 1",
      });
      expect(readCliUpdateView(kv)?.output).toContain("sha256 checksum mismatch");
      expect(auditEntries.map((e) => e.action)).toEqual([
        "cli-update.started",
        "cli-update.committed",
        "cli-update.started",
        "cli-update.failed",
      ]);

      // 4. Reset to image floor pokes the Builder via `baseInputsChanged`.
      const fixture = settingsFixture();
      const pokes: Array<string> = [];
      const ownerPanel = {
        ...fixture.panel({ kind: "owner", subject: "owner-sub" }),
        cliOverrides: store,
        baseInputsChanged: (reason: string) => void pokes.push(reason),
      };
      const token = await csrfToken(fixture.store.csrfKey(), "owner-sub", fixture.now());
      const resetRes = await handleHarness(
        new Request(`https://${ownerPanel.host}${CLI_OVERRIDES_RESET_API_PATH}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: `https://${ownerPanel.host}`,
            "sec-fetch-site": "same-origin",
            [CSRF_HEADER]: token,
          },
          body: JSON.stringify({ cli: "codex" }),
        }),
        ownerPanel,
      );
      expect(resetRes.status).toBe(200);
      expect(pokes).toEqual(["Codex CLI override reset to Workspace image floor"]);
      expect(store.effectiveVersion("codex")).toBe("0.167.2");
    } finally {
      stopListening();
    }
  });

  it("fails closed on transient Builder RPC errors during DO-reset reconciliation and skips builderCommitCliUpdate when floor supersedes target", async () => {
    const kv = memoryKv();
    const target = {
      kind: "binary" as const,
      cli: "codex" as const,
      version: "0.180.0",
      url: binaryCliArtifactUrl("codex", "0.180.0"),
      algorithm: "sha256" as const,
      digest: "a".repeat(64),
    };
    kv.put(IN_FLIGHT_CLI_UPDATE_KEY, {
      id: "upd-persisted",
      cli: "codex",
      from: "0.167.2",
      target,
      startedAt: 1_700_000_000_000,
    });

    // 1. Transient Builder RPC failure MUST NOT delete IN_FLIGHT_CLI_UPDATE_KEY or start a second build.
    let stageCalled = false;
    const rpcErrUpdater = inPlaceCliUpdater({
      kv,
      cliOverrides: cliOverridesStore(kv, { floors: FLOORS }),
      builder: () => ({
        builderStageCliUpdate: async () => {
          stageCalled = true;
          throw new Error("should not stage while persisted status is unknown");
        },
        builderStagedCliStatus: async () => {
          throw new Error("network timeout");
        },
        builderCommitCliUpdate: async () => {
          throw new Error("should not commit");
        },
      }),
    });
    const transientRes = await rpcErrUpdater.run("opencode");
    expect(transientRes.exitCode).toBe(1);
    expect(transientRes.stderr).toContain("Could not check the in-progress update");
    expect(stageCalled).toBe(false);
    expect(kv.has(IN_FLIGHT_CLI_UPDATE_KEY)).toBe(true);

    // 2. When a newer deploy raised the Workspace image floor >= target.version while staged build ran, `set` prunes it
    //    and `commitProved` MUST NOT promote the superseded staged snapshot via `builderCommitCliUpdate`.
    let commitCalled = false;
    const raisedFloorStore = cliOverridesStore(kv, { floors: { ...FLOORS, codex: { version: "0.180.0" } } });
    const prunedAudit: Array<AuditEntry> = [];
    const prunedUpdater = inPlaceCliUpdater({
      kv,
      cliOverrides: raisedFloorStore,
      audit: (entry) => void prunedAudit.push(entry),
      builder: () => ({
        builderStageCliUpdate: async () => {
          throw new Error("unused");
        },
        builderStagedCliStatus: async ({ updateId }) => ({
          updateId,
          state: "ready",
          snapshot: {
            id: "snap-stale-floor",
            size: 100,
            key: "f".repeat(64),
            imageDigest: "img@sha256:old",
            builtAt: 1_700_000_000_000,
            tookMs: 1_000,
          },
        }),
        builderCommitCliUpdate: async () => {
          commitCalled = true;
          return { key: "f".repeat(64), state: "ready", good: null, at: 1_700_000_000_000 };
        },
      }),
    });
    const prunedRes = await prunedUpdater.run("codex");
    expect(prunedRes.exitCode).toBe(0);
    expect(prunedRes.stdout).toContain("Workspace image floor");
    expect(commitCalled).toBe(false);
    expect(kv.has(IN_FLIGHT_CLI_UPDATE_KEY)).toBe(false);
    expect(readCliUpdateView(kv)).toMatchObject({ cli: "codex", state: "superseded" });
    expect(prunedAudit.map((e) => e.action)).toEqual(["cli-update.pruned"]);
  });

  it("cancels polling and releases idle hold when caller signal aborts while keeping IN_FLIGHT_CLI_UPDATE_KEY intact", async () => {
    const kv = memoryKv();
    let idleHolds = 0;
    const store = cliOverridesStore(kv, { floors: FLOORS, now: () => 1_700_000_000_000 });
    const updater = inPlaceCliUpdater({
      kv,
      cliOverrides: store,
      holdIdle: () => {
        idleHolds++;
        return () => {
          idleHolds--;
        };
      },
      builder: () => ({
        builderStageCliUpdate: async ({ updateId }) => ({ updateId, state: "building", phase: "running" }),
        builderStagedCliStatus: async ({ updateId }) => ({ updateId, state: "building", phase: "running" }),
        builderCommitCliUpdate: async () => {
          throw new Error("unused");
        },
      }),
      resolveRelease: async () => ({
        ok: true,
        release: {
          kind: "binary",
          cli: "codex",
          version: "0.180.0",
          url: binaryCliArtifactUrl("codex", "0.180.0"),
          algorithm: "sha256",
          digest: "a".repeat(64),
        },
      }),
      checkCompatibility: (cli, version) => ({
        ok: true,
        cli,
        driver: ProviderDriverKind.make(cli),
        version,
        status: "supported",
        message: null,
        recommendedRange: null,
        recommendedVersion: null,
      }),
      pollMs: 60_000,
      now: () => 1_700_000_000_000,
      newId: () => "upd-abort",
    });

    const controller = new AbortController();
    const seen: Array<string> = [];
    const runPromise = updater.run("codex", {
      signal: controller.signal,
      onProgress: (line) => {
        seen.push(line);
        if (line.includes("installing CLI override")) controller.abort();
      },
    });
    const ans = await runPromise;
    expect(ans.exitCode).toBe(130);
    expect(ans.stderr).toContain("canceled");
    // Allow background execute() microtask to finish and release idle hold.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(idleHolds).toBe(0);
    expect(kv.has(IN_FLIGHT_CLI_UPDATE_KEY)).toBe(true);
    expect(seen.some((line) => line.includes("installing CLI override"))).toBe(true);
  });

  it("does not attach a second caller to an aborting run while unwinding and handles synchronous abort inside replayed onProgress", async () => {
    const kv = memoryKv();
    const store = cliOverridesStore(kv, { floors: FLOORS, now: () => 1_700_000_000_000 });
    let releaseFirstResolve!: () => void;
    let resolveCount = 0;
    const updater = inPlaceCliUpdater({
      kv,
      cliOverrides: store,
      builder: () => ({
        builderStageCliUpdate: async ({ updateId }) => ({
          updateId,
          state: "ready",
          snapshot: {
            id: "snap-fresh",
            size: 100,
            key: "a".repeat(64),
            imageDigest: "img@sha256:v1",
            builtAt: 1_700_000_000_000,
            tookMs: 500,
          },
        }),
        builderStagedCliStatus: async ({ updateId }) => ({
          updateId,
          state: "ready",
          snapshot: {
            id: "snap-fresh",
            size: 100,
            key: "a".repeat(64),
            imageDigest: "img@sha256:v1",
            builtAt: 1_700_000_000_000,
            tookMs: 500,
          },
        }),
        builderCommitCliUpdate: async () => ({
          key: "a".repeat(64),
          state: "ready",
          good: null,
          at: 1_700_000_000_000,
        }),
      }),
      resolveRelease: async () => {
        resolveCount++;
        if (resolveCount === 1) {
          await new Promise<void>((resolve) => void (releaseFirstResolve = resolve));
        }
        return {
          ok: true,
          release: {
            kind: "binary",
            cli: "codex",
            version: "0.180.0",
            url: binaryCliArtifactUrl("codex", "0.180.0"),
            algorithm: "sha256",
            digest: "a".repeat(64),
          },
        };
      },
      checkCompatibility: (cli, version) => ({
        ok: true,
        cli,
        driver: ProviderDriverKind.make(cli),
        version,
        status: "supported",
        message: null,
        recommendedRange: null,
        recommendedVersion: null,
      }),
      now: () => 1_700_000_000_000,
      newId: () => `upd-${resolveCount}`,
    });

    // 1. Caller 1 starts and blocks inside resolveRelease, then Caller 2 attaches and aborts synchronously during replayed onProgress.
    const c1 = new AbortController();
    const run1 = updater.run("codex", { signal: c1.signal });
    const c2 = new AbortController();
    const run2 = updater.run("codex", {
      signal: c2.signal,
      onProgress: () => c2.abort(),
    });
    const ans2 = await run2;
    expect(ans2.exitCode).toBe(130);
    // Caller 1 is still active because Caller 2 aborted only itself.
    expect(updater.isActive()).toBe(true);

    // 2. Now Caller 1 (last caller) aborts while resolveRelease is STILL unwinding; Caller 3 immediately arrives.
    c1.abort();
    const ans1 = await run1;
    expect(ans1.exitCode).toBe(130);
    expect(updater.isActive()).toBe(false);

    const run3 = updater.run("codex");
    expect(updater.isActive()).toBe(true);
    // Release Caller 1's unwinding resolveRelease; Caller 3 runs cleanly after unwind and commits.
    releaseFirstResolve();
    const ans3 = await run3;
    expect(ans3.exitCode).toBe(0);
    expect(store.effectiveVersion("codex")).toBe("0.180.0");
    expect(updater.isActive()).toBe(false);
  });

  it("surfaces shadowed deadline failures and marks orphaned ready builds awaitingCommit instead of polling forever", () => {
    const kv = memoryKv();
    const target = {
      kind: "binary" as const,
      cli: "codex" as const,
      version: "0.180.0",
      url: binaryCliArtifactUrl("codex", "0.180.0"),
      algorithm: "sha256" as const,
      digest: "a".repeat(64),
    };
    kv.put(IN_FLIGHT_CLI_UPDATE_KEY, {
      id: "upd-1",
      cli: "codex",
      from: "0.167.2",
      target,
      startedAt: 1_700_000_000_000,
    });
    const buildingRecord: BaseBuildRecord = {
      key: "a".repeat(64),
      state: "ready",
      good: null,
      stagedCliUpdate: {
        updateId: "upd-1",
        cli: "codex",
        version: "0.180.0",
        state: "building",
        phase: "running",
        since: 1_700_000_000_000,
        at: 1_700_000_010_000,
      },
      at: 1_700_000_010_000,
    };

    // 1. Deadline timeout persisted in LAST_CLI_UPDATE_KEY for the same updateId is NOT shadowed by IN_FLIGHT_CLI_UPDATE_KEY.
    kv.put(LAST_CLI_UPDATE_KEY, {
      id: "upd-1",
      cli: "codex",
      from: "0.167.2",
      to: "0.180.0",
      status: "failed",
      startedAt: 1_700_000_000_000,
      endedAt: 1_700_001_900_000,
      phase: "running",
      message: "Exceeded the 31-minute CLI update wait limit while still building (running).",
    });
    expect(readCliUpdateView(kv, buildingRecord)).toMatchObject({
      updateId: "upd-1",
      state: "failed",
      message: expect.stringContaining("31-minute"),
    });

    // 2. If the Builder subsequently fails after caller abort, staged failure wins even while IN_FLIGHT_CLI_UPDATE_KEY exists.
    kv.delete(LAST_CLI_UPDATE_KEY);
    const failedRecord: BaseBuildRecord = {
      ...buildingRecord,
      stagedCliUpdate: {
        updateId: "upd-1",
        cli: "codex",
        version: "0.180.0",
        state: "failed",
        since: 1_700_000_000_000,
        failure: {
          at: 1_700_000_020_000,
          phase: "running",
          exitCode: 1,
          message: "CLI override install exited 1",
          output: "checksum mismatch\n",
        },
        at: 1_700_000_020_000,
      },
    };
    expect(readCliUpdateView(kv, failedRecord)).toMatchObject({
      updateId: "upd-1",
      state: "failed",
      exitCode: 1,
    });

    // 3. Orphaned `ready` (no active updater loop) sets `awaitingCommit: true`; active loop leaves it unset.
    const readyRecord: BaseBuildRecord = {
      ...buildingRecord,
      stagedCliUpdate: {
        updateId: "upd-1",
        cli: "codex",
        version: "0.180.0",
        state: "ready",
        since: 1_700_000_000_000,
        at: 1_700_000_030_000,
      },
    };
    expect(readCliUpdateView(kv, readyRecord, { active: false })).toMatchObject({
      updateId: "upd-1",
      state: "ready",
      awaitingCommit: true,
    });
    expect(readCliUpdateView(kv, readyRecord, { active: true })?.awaitingCommit).toBeUndefined();
  });
});
