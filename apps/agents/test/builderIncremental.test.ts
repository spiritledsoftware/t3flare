// Incremental Base snapshot fast-path & automatic full-rebuild fallback (ADR-0054 #387):
// verifies non-CLI envKey stability, strict fail-closed incremental eligibility (including reset/removal, downgrades,
// envKey/imageDigest changes, explicit Rebuild, scheduled rebuilds, and pre-#387 snapshots), chained A -> B -> C
// incremental builds skipping Global mise & Image setup while proving ALL active CLI overrides, and automatic once-only
// full-rebuild fallback on failures at starting (monitor refusal), running (cli-install exit), snapshotting, and proving.
import {
  binaryCliArtifactUrl,
  type BuilderCliOverride,
  type BaseSnapshot,
  resolveEnvironment,
} from "@t3flare/harness-registry";
import { describe, expect, it } from "vitest";

import { BaseBuild, BUILDER_KEYS, type BuilderContainer, planIncrementalBase } from "../src/workspace/baseBuild.ts";
import { BUILDER_FORMAT, baseKeys, type BaseKeyInputs } from "../src/workspace/baseKey.ts";
import { BUILDER_FILES, INCREMENTAL_RUN_SCRIPT, RUN_SCRIPT } from "../src/workspace/builderScripts.ts";

const IMAGE_V1 = "registry/workspace@sha256:1111";
const IMAGE_V2 = "registry/workspace@sha256:2222";
const SECRET_KEY = new Uint8Array(32).fill(11);

const CODEX_V1: BuilderCliOverride = {
  kind: "binary",
  cli: "codex",
  version: "0.180.0",
  url: binaryCliArtifactUrl("codex", "0.180.0"),
  algorithm: "sha256",
  digest: "a".repeat(64),
};

const CODEX_V2: BuilderCliOverride = {
  kind: "binary",
  cli: "codex",
  version: "0.181.0",
  url: binaryCliArtifactUrl("codex", "0.181.0"),
  algorithm: "sha256",
  digest: "b".repeat(64),
};

const AGY_V1: BuilderCliOverride = {
  kind: "binary",
  cli: "antigravity",
  version: "1.7.0",
  build: "100",
  url: binaryCliArtifactUrl("antigravity", "1.7.0", "100"),
  algorithm: "sha512",
  digest: "c".repeat(128),
};

const AGY_V1_BUILD2: BuilderCliOverride = {
  kind: "binary",
  cli: "antigravity",
  version: "1.7.0",
  build: "101",
  url: binaryCliArtifactUrl("antigravity", "1.7.0", "101"),
  algorithm: "sha512",
  digest: "d".repeat(128),
};

const PI_V1: BuilderCliOverride = { kind: "npm", cli: "pi", version: "1.6.0" };
const PI_V2: BuilderCliOverride = { kind: "npm", cli: "pi", version: "1.7.0" };

const CLAUDE_V1: BuilderCliOverride = {
  kind: "npm",
  cli: "claude",
  version: "2.1.335",
  packageVersion: "0.114.0",
  sdkVersion: "0.3.335",
};

const CLAUDE_ADAPTER_BUMP: BuilderCliOverride = {
  kind: "npm",
  cli: "claude",
  version: "2.1.335",
  packageVersion: "0.115.0",
  sdkVersion: "0.3.335",
};

const CLAUDE_SDK_DOWNGRADE: BuilderCliOverride = {
  kind: "npm",
  cli: "claude",
  version: "2.1.336",
  packageVersion: "0.116.0",
  sdkVersion: "0.3.334",
};

interface StartRecord {
  readonly from: { readonly image: string } | { readonly snapshot: string };
  readonly entrypoint?: ReadonlyArray<string>;
}

const makeIncrementalHarness = (initialSettings: {
  imageSetup?: string;
  globalMiseConfig?: string;
  cliOverrides?: ReadonlyArray<BuilderCliOverride>;
  variables?: ReadonlyArray<{ name: string; value: string; secret: boolean }>;
}) => {
  const kv = new Map<string, unknown>();
  let nowMs = 1_000_000;
  let running = false;
  let nextSnap = 1;
  const starts: Array<StartRecord> = [];
  const runWrites: Array<Map<string, string>> = [];
  let currentWriteMap = new Map<string, string>();
  const proofCommands: Array<string> = [];
  const pendingWaitUntil: Array<Promise<unknown>> = [];

  let startMonitorRejection: Error | undefined;
  let onProbe: (() => void) | undefined;
  let snapshotGate: Promise<void> | undefined;
  let runExitCodes: Array<number | null> = [];
  let defaultExitCode: number | null = 0;
  let snapshotFailures: Array<Error | null> = [];
  let proofResults: Array<boolean> = [];
  let defaultProofPass = true;

  let settings = resolveEnvironment({
    revision: 1,
    settings: {
      imageSetup: initialSettings.imageSetup ?? "",
      globalMiseConfig: initialSettings.globalMiseConfig ?? "",
      ...(initialSettings.cliOverrides ? { cliOverrides: initialSettings.cliOverrides } : {}),
      ...(initialSettings.variables ? { variables: initialSettings.variables } : {}),
    },
  });

  const container: BuilderContainer = {
    running: () => running,
    start: ({ from, entrypoint }) => {
      running = true;
      starts.push({ from, ...(entrypoint === undefined ? {} : { entrypoint }) });
      if (entrypoint !== undefined) {
        currentWriteMap = new Map();
        runWrites.push(currentWriteMap);
      }
    },
    exec: async (argv, opts) => {
      if (argv[0] === "true") {
        onProbe?.();
        return { exitCode: running ? 0 : 1, stdout: "" };
      }
      const script = argv[2] ?? "";
      if (script.includes("cat >")) {
        currentWriteMap.set(argv[4]!, opts.stdin ?? "");
        return { exitCode: 0, stdout: "" };
      }
      if (script.includes("setsid")) return { exitCode: 0, stdout: "launched\n" };
      if (script.includes("/exit")) {
        const code = runExitCodes.length > 0 ? runExitCodes.shift()! : defaultExitCode;
        return { exitCode: 0, stdout: code === null ? "" : `${code}\n` };
      }
      if (script.includes("/stage")) return { exitCode: 0, stdout: "cli-install\n" };
      if (script.includes("tail -c")) return { exitCode: 0, stdout: "install failure tail\n" };
      if (script.includes("computerd")) {
        proofCommands.push(script);
        const pass = proofResults.length > 0 ? proofResults.shift()! : defaultProofPass;
        return { exitCode: pass ? 0 : 1, stdout: "" };
      }
      return { exitCode: 0, stdout: "" };
    },
    snapshot: async () => {
      if (snapshotGate !== undefined) {
        const gate = snapshotGate;
        snapshotGate = undefined;
        await gate;
      }
      const err = snapshotFailures.length > 0 ? snapshotFailures.shift()! : null;
      if (err !== null) throw err;
      return { id: `snap-${nextSnap++}`, size: 8_393_384 };
    },
    monitor: () => {
      const err = startMonitorRejection;
      if (err !== undefined) {
        startMonitorRejection = undefined;
        running = false;
        return Promise.reject(err);
      }
      return new Promise(() => {});
    },
    destroy: async () => {
      running = false;
    },
  };

  let randCounter = 1;
  const builder = new BaseBuild(
    {
      container,
      storage: {
        get: <T>(key: string) => kv.get(key) as T | undefined,
        put: <T>(key: string, value: T) => void kv.set(key, structuredClone(value)),
        delete: (key: string) => void kv.delete(key),
      },
      inputs: async () => ({ settings, image: IMAGE_V1 }),
      image: () => IMAGE_V1,
      setAlarm: async () => undefined,
      waitUntil: (p) => void pendingWaitUntil.push(p),
      report: () => undefined,
      lease: { acquire: async () => ({ ok: true }), release: async () => undefined },
      now: () => nowMs,
      random: (n) => new Uint8Array(n).fill(randCounter++),
    },
    { commandEnv: {} },
  );

  const drive = async (maxSteps = 20, stepMs = 5_000) => {
    for (let i = 0; i < maxSteps; i++) {
      await Promise.all(pendingWaitUntil.splice(0));
      nowMs += stepMs;
      await builder.alarm();
      await Promise.all(pendingWaitUntil.splice(0));
    }
  };

  return {
    kv,
    builder,
    starts,
    runWrites,
    proofCommands,
    advance: (ms: number) => void (nowMs += ms),
    setSettings: (next: typeof settings) => void (settings = next),
    setOnProbe: (fn: (() => void) | undefined) => void (onProbe = fn),
    setSnapshotGate: (gate: Promise<void> | undefined) => void (snapshotGate = gate),
    setStartMonitorRejection: (err: Error | undefined) => void (startMonitorRejection = err),
    setRunExitCodes: (codes: Array<number | null>, fallback: number | null = 0) => {
      runExitCodes = [...codes];
      defaultExitCode = fallback;
    },
    setSnapshotFailures: (errs: Array<Error | null>) => {
      snapshotFailures = [...errs];
    },
    setProofResults: (results: Array<boolean>, fallback = true) => {
      proofResults = [...results];
      defaultProofPass = fallback;
    },
    drive,
  };
};

describe("baseKeys envKey & planIncrementalBase fail-closed eligibility", () => {
  it("keeps envKey stable across CLI override changes and moves envKey on any non-CLI input change", async () => {
    const base: BaseKeyInputs = {
      imageDigest: IMAGE_V1,
      imageSetup: "apt-get install -y jq\n",
      globalMiseConfig: "[tools]\nnode = '24'\n",
      variables: [{ name: "SECRET", value: "s3cr3t", secret: true }],
    };
    const floor = await baseKeys(base, SECRET_KEY);
    const withCodex = await baseKeys({ ...base, cliOverrides: [CODEX_V1] }, SECRET_KEY);
    const withBoth = await baseKeys({ ...base, cliOverrides: [CODEX_V1, PI_V1] }, SECRET_KEY);

    expect(floor.key).toBe(floor.envKey);
    expect(withCodex.envKey).toBe(floor.envKey);
    expect(withBoth.envKey).toBe(floor.envKey);
    expect(withCodex.key).not.toBe(floor.key);
    expect(withBoth.key).not.toBe(withCodex.key);

    // Changing any non-CLI input MUST move envKey.
    expect((await baseKeys({ ...base, imageDigest: IMAGE_V2 }, SECRET_KEY)).envKey).not.toBe(floor.envKey);
    expect((await baseKeys({ ...base, imageSetup: "echo changed\n" }, SECRET_KEY)).envKey).not.toBe(floor.envKey);
    expect((await baseKeys({ ...base, globalMiseConfig: "" }, SECRET_KEY)).envKey).not.toBe(floor.envKey);
    expect(
      (await baseKeys({ ...base, variables: [{ name: "SECRET", value: "rotated", secret: true }] }, SECRET_KEY)).envKey,
    ).not.toBe(floor.envKey);
    expect((await baseKeys(base, SECRET_KEY, BUILDER_FORMAT + 1)).envKey).not.toBe(floor.envKey);
  });

  it("enforces every fail-closed incremental eligibility rule (removals, downgrades, envKey, imageDigest, forced, scheduled, pre-#387)", () => {
    const good: BaseSnapshot = {
      id: "snap-good",
      size: 8_393_384,
      key: "k".repeat(64),
      imageDigest: IMAGE_V1,
      envKey: "e".repeat(64),
      cliOverrides: [CODEX_V1, CLAUDE_V1],
      builtAt: 1_000,
      tookMs: 5_000,
    };

    // Eligible: adding Pi + advancing Codex returns ONLY the delta [codex V2, pi V1] (Claude inherited).
    expect(
      planIncrementalBase({
        lastGood: good,
        image: IMAGE_V1,
        envKey: "e".repeat(64),
        targetOverrides: [CODEX_V2, CLAUDE_V1, PI_V1],
      }),
    ).toEqual({
      mode: "incremental",
      fromSnapshotId: "snap-good",
      deltaOverrides: [CODEX_V2, PI_V1],
    });

    // Eligible: Claude adapter-only bump & Antigravity build-id advance.
    expect(
      planIncrementalBase({
        lastGood: good,
        image: IMAGE_V1,
        envKey: "e".repeat(64),
        targetOverrides: [CODEX_V1, CLAUDE_ADAPTER_BUMP],
      }),
    ).toEqual({
      mode: "incremental",
      fromSnapshotId: "snap-good",
      deltaOverrides: [CLAUDE_ADAPTER_BUMP],
    });
    expect(
      planIncrementalBase({
        lastGood: { ...good, cliOverrides: [AGY_V1] },
        image: IMAGE_V1,
        envKey: "e".repeat(64),
        targetOverrides: [AGY_V1_BUILD2],
      }),
    ).toEqual({
      mode: "incremental",
      fromSnapshotId: "snap-good",
      deltaOverrides: [AGY_V1_BUILD2],
    });

    // Refused (full): missing lastGood, different imageDigest, missing or changed envKey.
    expect(
      planIncrementalBase({ lastGood: null, image: IMAGE_V1, envKey: "e".repeat(64), targetOverrides: [CODEX_V2] })
        .mode,
    ).toBe("full");
    expect(
      planIncrementalBase({ lastGood: good, image: IMAGE_V2, envKey: "e".repeat(64), targetOverrides: [CODEX_V2] })
        .mode,
    ).toBe("full");
    expect(
      planIncrementalBase({ lastGood: good, image: IMAGE_V1, envKey: "f".repeat(64), targetOverrides: [CODEX_V2] })
        .mode,
    ).toBe("full");
    const { envKey: _pre387, ...pre387Good } = good;
    expect(
      planIncrementalBase({
        lastGood: pre387Good,
        image: IMAGE_V1,
        envKey: "e".repeat(64),
        targetOverrides: [CODEX_V2],
      }).mode,
    ).toBe("full");
    expect(
      planIncrementalBase({
        lastGood: { ...good, envKey: "" },
        image: IMAGE_V1,
        envKey: "",
        targetOverrides: [CODEX_V2],
      }).mode,
    ).toBe("full");

    // Refused (full): explicit Rebuild (forced), scheduled rebuild, Test base build, already fell back.
    expect(
      planIncrementalBase({
        lastGood: good,
        image: IMAGE_V1,
        envKey: "e".repeat(64),
        targetOverrides: [CODEX_V2, CLAUDE_V1],
        forced: true,
      }).mode,
    ).toBe("full");
    expect(
      planIncrementalBase({
        lastGood: good,
        image: IMAGE_V1,
        envKey: "e".repeat(64),
        targetOverrides: [CODEX_V2, CLAUDE_V1],
        scheduled: true,
      }).mode,
    ).toBe("full");
    expect(
      planIncrementalBase({
        lastGood: good,
        image: IMAGE_V1,
        envKey: "e".repeat(64),
        targetOverrides: [CODEX_V2, CLAUDE_V1],
        test: true,
      }).mode,
    ).toBe("full");
    expect(
      planIncrementalBase({
        lastGood: good,
        image: IMAGE_V1,
        envKey: "e".repeat(64),
        targetOverrides: [CODEX_V2, CLAUDE_V1],
        incrementalFallback: true,
      }).mode,
    ).toBe("full");

    // Refused (full): CLI override removed (reset to Workspace image floor) even if another CLI advanced!
    expect(
      planIncrementalBase({
        lastGood: good,
        image: IMAGE_V1,
        envKey: "e".repeat(64),
        targetOverrides: [CODEX_V2], // CLAUDE_V1 removed!
      }).mode,
    ).toBe("full");

    // Refused (full): any CLI override downgraded (binary, npm Pi, or coupled Claude SDK component) or same-version digest change.
    expect(
      planIncrementalBase({
        lastGood: { ...good, cliOverrides: [CODEX_V2] },
        image: IMAGE_V1,
        envKey: "e".repeat(64),
        targetOverrides: [CODEX_V1],
      }).mode,
    ).toBe("full");
    expect(
      planIncrementalBase({
        lastGood: { ...good, cliOverrides: [PI_V2] },
        image: IMAGE_V1,
        envKey: "e".repeat(64),
        targetOverrides: [PI_V1],
      }).mode,
    ).toBe("full");
    expect(
      planIncrementalBase({
        lastGood: good,
        image: IMAGE_V1,
        envKey: "e".repeat(64),
        targetOverrides: [CODEX_V1, CLAUDE_SDK_DOWNGRADE],
      }).mode,
    ).toBe("full");
    expect(
      planIncrementalBase({
        lastGood: good,
        image: IMAGE_V1,
        envKey: "e".repeat(64),
        targetOverrides: [{ ...CODEX_V1, digest: "9".repeat(64) }, CLAUDE_V1],
      }).mode,
    ).toBe("full");

    // Refused (full): empty delta (nothing added or advanced).
    expect(
      planIncrementalBase({
        lastGood: good,
        image: IMAGE_V1,
        envKey: "e".repeat(64),
        targetOverrides: [CODEX_V1, CLAUDE_V1],
      }).mode,
    ).toBe("full");
  });
});

describe("BaseBuild incremental A -> B -> C chaining, reset/Rebuild escape hatch, and automatic fallback", () => {
  it("chains A -> B -> C incrementally skipping Image setup & Global mise, proves ALL active CLIs, and falls back to full rebuild on reset or explicit Rebuild", async () => {
    const h = makeIncrementalHarness({
      imageSetup: "echo slow-image-setup\n",
      globalMiseConfig: "[tools]\nnode = '24'\n",
    });

    // A: Initial full build from Workspace image -> snap-1.
    await h.builder.poke("initial setup");
    await h.drive();
    expect(h.builder.record().good?.id).toBe("snap-1");
    expect(h.builder.record().good?.envKey).toMatch(/^[0-9a-f]{64}$/);
    expect(h.starts[0]).toEqual({ from: { image: IMAGE_V1 }, entrypoint: ["sleep", "infinity"] });
    expect(h.runWrites[0]!.get(BUILDER_FILES.run)).toBe(RUN_SCRIPT);
    expect(h.runWrites[0]!.get(BUILDER_FILES.setup)).toBe("echo slow-image-setup\n");

    // B: Staged Codex update layers incrementally onto snap-1, skipping Image setup & Global mise.
    await h.builder.stageCliUpdate({ updateId: "upd-codex", override: CODEX_V1, reason: "CLI update: Codex" });
    await h.drive();
    const codexStatus = await h.builder.stagedCliStatus("upd-codex");
    expect(codexStatus.state).toBe("ready");
    expect(codexStatus.snapshot?.id).toBe("snap-2");
    expect(h.starts[2]).toEqual({ from: { snapshot: "snap-1" }, entrypoint: ["sleep", "infinity"] });
    expect(h.runWrites[1]!.get(BUILDER_FILES.run)).toBe(INCREMENTAL_RUN_SCRIPT);
    expect(h.runWrites[1]!.has(BUILDER_FILES.setup)).toBe(false);
    expect(h.runWrites[1]!.has(BUILDER_FILES.mise)).toBe(false);
    expect(h.runWrites[1]!.get(BUILDER_FILES.cliInstall)).toContain("install_binary_cli 'codex' '0.180.0'");
    expect(h.proofCommands.at(-1)).toContain("/opt/t3flare/bin/codex");

    await h.builder.commitCliUpdate("upd-codex");
    h.setSettings(
      resolveEnvironment({
        revision: 1,
        settings: {
          imageSetup: "echo slow-image-setup\n",
          globalMiseConfig: "[tools]\nnode = '24'\n",
          cliOverrides: [CODEX_V1],
        },
      }),
    );

    // C: Staged Claude update chains onto snap-2, installs ONLY Claude, and proves BOTH Claude and inherited Codex!
    await h.builder.stageCliUpdate({ updateId: "upd-claude", override: CLAUDE_V1, reason: "CLI update: Claude" });
    await h.drive();
    const claudeStatus = await h.builder.stagedCliStatus("upd-claude");
    expect(claudeStatus.state).toBe("ready");
    expect(claudeStatus.snapshot?.id).toBe("snap-3");
    expect(h.starts[4]).toEqual({ from: { snapshot: "snap-2" }, entrypoint: ["sleep", "infinity"] });
    expect(h.runWrites[2]!.get(BUILDER_FILES.run)).toBe(INCREMENTAL_RUN_SCRIPT);
    expect(h.runWrites[2]!.get(BUILDER_FILES.cliInstall)).toContain("stage_npm_install 'claude'");
    expect(h.runWrites[2]!.get(BUILDER_FILES.cliInstall)).not.toContain("install_binary_cli 'codex'");
    // Proof script verifies BOTH newly installed Claude AND inherited Codex!
    expect(h.proofCommands.at(-1)).toContain("verify_npm_claude");
    expect(h.proofCommands.at(-1)).toContain("/opt/t3flare/bin/codex");

    await h.builder.commitCliUpdate("upd-claude");
    h.setSettings(
      resolveEnvironment({
        revision: 1,
        settings: {
          imageSetup: "echo slow-image-setup\n",
          globalMiseConfig: "[tools]\nnode = '24'\n",
          cliOverrides: [CODEX_V1, CLAUDE_V1],
        },
      }),
    );

    // Explicit Rebuild (`force: true` / `rebuild_base`) MUST run a Full rebuild from Workspace image reapplying ALL overrides.
    await h.builder.poke("the Owner's Rebuild", { force: true });
    await h.drive();
    expect(h.builder.record().good?.id).toBe("snap-4");
    expect(h.starts[6]).toEqual({ from: { image: IMAGE_V1 }, entrypoint: ["sleep", "infinity"] });
    expect(h.runWrites[3]!.get(BUILDER_FILES.run)).toBe(RUN_SCRIPT);
    expect(h.runWrites[3]!.get(BUILDER_FILES.cliInstall)).toContain("install_binary_cli 'codex' '0.180.0'");
    expect(h.runWrites[3]!.get(BUILDER_FILES.cliInstall)).toContain("stage_npm_install 'claude'");

    // Resetting Codex back to Workspace image floor (removing Codex while Claude remains) MUST run a Full rebuild from Workspace image.
    h.setSettings(
      resolveEnvironment({
        revision: 1,
        settings: {
          imageSetup: "echo slow-image-setup\n",
          globalMiseConfig: "[tools]\nnode = '24'\n",
          cliOverrides: [CLAUDE_V1],
        },
      }),
    );
    await h.builder.poke("Codex CLI override reset to Workspace image floor");
    await h.drive();
    expect(h.builder.record().good?.id).toBe("snap-5");
    expect(h.starts[8]).toEqual({ from: { image: IMAGE_V1 }, entrypoint: ["sleep", "infinity"] });
    expect(h.runWrites[4]!.get(BUILDER_FILES.run)).toBe(RUN_SCRIPT);
    expect(h.runWrites[4]!.get(BUILDER_FILES.cliInstall)).toContain("stage_npm_install 'claude'");
    expect(h.runWrites[4]!.get(BUILDER_FILES.cliInstall)).not.toContain("install_binary_cli 'codex'");
  });

  it("fails fast on incremental cli-install errors/timeouts and falls back ONCE to Full rebuild on start refusal, snapshot, or proof failures without orphaning snapshots", async () => {
    // 1. Refused snapshot on incremental start (`monitor()` rejects) -> destroys Container & succeeds via Full rebuild.
    const hStart = makeIncrementalHarness({ imageSetup: "echo setup\n" });
    await hStart.builder.poke("base");
    await hStart.drive();
    expect(hStart.builder.record().good?.id).toBe("snap-1");

    hStart.setStartMonitorRejection(new Error('Snapshot "snap-1" was not found.'));
    await hStart.builder.stageCliUpdate({ updateId: "upd-refused", override: CODEX_V1, reason: "codex" });
    await hStart.drive();
    const resStart = await hStart.builder.stagedCliStatus("upd-refused");
    expect(resStart.state).toBe("ready");
    // Start 0 = initial full, Start 1 = initial prove, Start 2 = incremental (refused), Start 3 = fallback full, Start 4 = fallback prove
    expect(hStart.starts[2]).toEqual({ from: { snapshot: "snap-1" }, entrypoint: ["sleep", "infinity"] });
    expect(hStart.starts[3]).toEqual({ from: { image: IMAGE_V1 }, entrypoint: ["sleep", "infinity"] });
    expect(hStart.runWrites.at(-1)!.get(BUILDER_FILES.run)).toBe(RUN_SCRIPT);
    expect(hStart.runWrites.at(-1)!.get(BUILDER_FILES.cliInstall)).toContain("install_binary_cli 'codex'");
    // Refused `snap-1` is marked gone so it is no longer advertised as `lastGood`.
    expect(hStart.builder.record().good).toBeNull();

    // 2. Non-zero cli-install exit on incremental -> FAILS FAST with ZERO full-rebuild fallback and surfaces real error!
    const hRun = makeIncrementalHarness({ imageSetup: "echo setup\n" });
    await hRun.builder.poke("base");
    await hRun.drive();
    const startsBeforeCliFail = hRun.starts.length;
    hRun.setRunExitCodes([23], 23);
    await hRun.builder.stageCliUpdate({ updateId: "upd-cli-exit", override: CODEX_V1, reason: "codex" });
    await hRun.drive();
    const cliFailStatus = await hRun.builder.stagedCliStatus("upd-cli-exit");
    expect(cliFailStatus.state).toBe("failed");
    expect(cliFailStatus.failure?.exitCode).toBe(23);
    expect(cliFailStatus.failure?.message).toContain("CLI override install exited 23");
    // Exactly 1 incremental start — NO full-rebuild fallback start!
    expect(hRun.starts.slice(startsBeforeCliFail)).toEqual([
      { from: { snapshot: "snap-1" }, entrypoint: ["sleep", "infinity"] },
    ]);
    // Builder record exposes the failure via stagedCliUpdate without corrupting committed `good` (`snap-1`).
    expect(hRun.builder.record().good?.id).toBe("snap-1");
    expect(hRun.builder.record().stagedCliUpdate).toMatchObject({
      updateId: "upd-cli-exit",
      state: "failed",
      failure: { exitCode: 23, phase: "running" },
    });

    // 2b. Timeout during incremental cli-install -> FAILS FAST attributing timeout to CLI override install (not Image setup), ZERO fallback!
    const startsBeforeTimeout = hRun.starts.length;
    hRun.setRunExitCodes([], null);
    await hRun.builder.stageCliUpdate({ updateId: "upd-cli-timeout", override: PI_V1, reason: "pi" });
    await hRun.drive(10, 5 * 60_000);
    const timeoutStatus = await hRun.builder.stagedCliStatus("upd-cli-timeout");
    expect(timeoutStatus.state).toBe("failed");
    expect(timeoutStatus.failure?.message).toContain("CLI override install ran past");
    expect(timeoutStatus.failure?.message).not.toContain("Image setup ran past");
    expect(hRun.starts.slice(startsBeforeTimeout)).toEqual([
      { from: { snapshot: "snap-1" }, entrypoint: ["sleep", "infinity"] },
    ]);

    // 3. Snapshot failure during incremental `#snapshotting` -> falls back ONCE to Full rebuild and succeeds (and never loops if full also fails).
    const hSnap = makeIncrementalHarness({ imageSetup: "echo setup\n" });
    await hSnap.builder.poke("base");
    await hSnap.drive();
    hSnap.setSnapshotFailures([new Error("snapshot storage error"), null]);
    await hSnap.builder.stageCliUpdate({ updateId: "upd-snap-recover", override: CODEX_V1, reason: "codex" });
    await hSnap.drive();
    expect((await hSnap.builder.stagedCliStatus("upd-snap-recover")).state).toBe("ready");
    expect(hSnap.starts[2]).toEqual({ from: { snapshot: "snap-1" }, entrypoint: ["sleep", "infinity"] });
    expect(hSnap.starts[3]).toEqual({ from: { image: IMAGE_V1 }, entrypoint: ["sleep", "infinity"] });

    // Both incremental AND full fallback snapshot fail -> fails cleanly after exactly 1 fallback (no loop).
    const startsBeforeDoubleSnap = hSnap.starts.length;
    hSnap.setSnapshotFailures([new Error("inc snap fail"), new Error("full snap fail")]);
    await hSnap.builder.stageCliUpdate({ updateId: "upd-snap-double-fail", override: PI_V1, reason: "pi" });
    await hSnap.drive();
    expect((await hSnap.builder.stagedCliStatus("upd-snap-double-fail")).state).toBe("failed");
    expect(hSnap.starts.slice(startsBeforeDoubleSnap)).toEqual([
      { from: { snapshot: "snap-1" }, entrypoint: ["sleep", "infinity"] },
      { from: { image: IMAGE_V1 }, entrypoint: ["sleep", "infinity"] },
    ]);

    // 3b. Snapshot timeout during incremental `#snapshotting` waits for the in-flight snapshot before starting Full fallback and clears stale snapshot state (no orphan).
    const hSnapTimeout = makeIncrementalHarness({ imageSetup: "echo setup\n" });
    await hSnapTimeout.builder.poke("base");
    await hSnapTimeout.drive();
    let releaseSlowSnap!: () => void;
    hSnapTimeout.setSnapshotGate(new Promise<void>((resolve) => void (releaseSlowSnap = resolve)));
    await hSnapTimeout.builder.stageCliUpdate({ updateId: "upd-snap-timeout", override: CODEX_V1, reason: "codex" });
    await hSnapTimeout.builder.alarm(); // running -> snapshotting (blocked on slowSnap)
    hSnapTimeout.advance(10 * 60_000);
    await hSnapTimeout.builder.alarm(); // snapshot timeout -> fallback to full (waiting for slowSnap in #starting)
    // While slowSnap is still in flight, fallback must NOT have started a new container yet.
    expect(hSnapTimeout.starts.filter((s) => "image" in s.from && s.entrypoint !== undefined)).toHaveLength(1);
    releaseSlowSnap();
    await hSnapTimeout.drive();
    expect((await hSnapTimeout.builder.stagedCliStatus("upd-snap-timeout")).state).toBe("ready");
    expect(hSnapTimeout.kv.get(BUILDER_KEYS.snapshot)).toBeUndefined();

    // 4. Proof failure during incremental `#proving` -> falls back ONCE to Full rebuild and succeeds.
    const hProve = makeIncrementalHarness({ imageSetup: "echo setup\n" });
    await hProve.builder.poke("base");
    await hProve.drive();
    // Proof fails until snapshotMinutes (5 min) timeout on incremental, then passes on full fallback!
    hProve.setProofResults([false, false, false, false, true], true);
    await hProve.builder.stageCliUpdate({ updateId: "upd-prove-recover", override: CODEX_V1, reason: "codex" });
    await hProve.drive(25, 120_000);
    expect((await hProve.builder.stagedCliStatus("upd-prove-recover")).state).toBe("ready");
    // Incremental booted from snap-1, produced snap-2 whose proof timed out, then fell back to full from IMAGE_V1.
    expect(
      hProve.starts.some((s) => "snapshot" in s.from && s.from.snapshot === "snap-1" && s.entrypoint !== undefined),
    ).toBe(true);
    expect(
      hProve.starts.filter((s) => "image" in s.from && s.from.image === IMAGE_V1 && s.entrypoint !== undefined),
    ).toHaveLength(2);
  });

  it("handles Rebuild interrupting an in-flight incremental snapshotting build, Rebuild key move mid-boot, and TOCTOU imageSetup change mid-boot", async () => {
    // 1. Explicit Rebuild (`force: true`) interrupting a regular incremental build during `snapshotting`
    //    must wait for the in-flight snapshot to settle and then complete a clean Full rebuild from IMAGE_V1.
    const hSnapInterrupt = makeIncrementalHarness({ imageSetup: "echo setup\n" });
    await hSnapInterrupt.builder.poke("initial");
    await hSnapInterrupt.drive();
    expect(hSnapInterrupt.builder.record().good?.id).toBe("snap-1");

    hSnapInterrupt.setSettings(
      resolveEnvironment({
        revision: 2,
        settings: { imageSetup: "echo setup\n", cliOverrides: [CODEX_V1] },
      }),
    );
    let releaseSnap!: () => void;
    hSnapInterrupt.setSnapshotGate(new Promise<void>((resolve) => void (releaseSnap = resolve)));
    await hSnapInterrupt.builder.poke("codex override added");
    await hSnapInterrupt.builder.alarm(); // running -> snapshotting (blocked on snapshotGate)
    expect(hSnapInterrupt.builder.record()).toMatchObject({ state: "building", phase: "snapshotting" });

    // Owner triggers explicit Rebuild while incremental build is in `snapshotting`.
    await hSnapInterrupt.builder.poke("the Owner's Rebuild", { force: true });
    expect(hSnapInterrupt.builder.record()).toMatchObject({ state: "building", phase: "starting" });

    // Release the canceled incremental snapshot; the Rebuild proceeds from IMAGE_V1 (not from snap-1 or snap-2).
    releaseSnap();
    await hSnapInterrupt.drive();
    expect(hSnapInterrupt.builder.record().state).toBe("ready");
    expect(hSnapInterrupt.starts.at(-2)).toEqual({ from: { image: IMAGE_V1 }, entrypoint: ["sleep", "infinity"] });
    expect(hSnapInterrupt.runWrites.at(-1)!.get(BUILDER_FILES.run)).toBe(RUN_SCRIPT);

    // 2. Explicit Rebuild (`force: true`) whose key moves mid-boot in `#starting` (a CLI override advances while
    //    Container boots) MUST preserve `forced: true` and restart as a Full rebuild (NOT incremental).
    const hRebuildMove = makeIncrementalHarness({ imageSetup: "echo setup\n", cliOverrides: [CODEX_V1] });
    await hRebuildMove.builder.poke("initial");
    await hRebuildMove.drive();
    expect(hRebuildMove.builder.record().good?.id).toBe("snap-1");

    let movedOnce = false;
    hRebuildMove.setOnProbe(() => {
      if (!movedOnce) {
        movedOnce = true;
        hRebuildMove.setSettings(
          resolveEnvironment({
            revision: 2,
            settings: { imageSetup: "echo setup\n", cliOverrides: [CODEX_V2] },
          }),
        );
      }
    });
    const startsBeforeMove = hRebuildMove.starts.length;
    await hRebuildMove.builder.poke("the Owner's Rebuild", { force: true });
    await hRebuildMove.drive();
    expect(hRebuildMove.builder.record().state).toBe("ready");
    const buildStartsAfterMove = hRebuildMove.starts.slice(startsBeforeMove).filter((s) => s.entrypoint !== undefined);
    // Both the initial Rebuild start and the restarted build after key move booted from IMAGE_V1 (never incremental).
    expect(buildStartsAfterMove).toEqual([
      { from: { image: IMAGE_V1 }, entrypoint: ["sleep", "infinity"] },
      { from: { image: IMAGE_V1 }, entrypoint: ["sleep", "infinity"] },
    ]);
    expect(hRebuildMove.runWrites.at(-1)!.get(BUILDER_FILES.run)).toBe(RUN_SCRIPT);
    expect(hRebuildMove.runWrites.at(-1)!.get(BUILDER_FILES.cliInstall)).toContain(
      "install_binary_cli 'codex' '0.181.0'",
    );

    // 3. TOCTOU replan fallback: `imageSetup` changes while an incremental staged CLI Container is booting ->
    //    `#replanIncremental` detects the `envKey` drift and falls back cleanly to a Full rebuild from IMAGE_V1.
    const hToctou = makeIncrementalHarness({ imageSetup: "echo setup-v1\n" });
    await hToctou.builder.poke("initial");
    await hToctou.drive();
    expect(hToctou.builder.record().good?.id).toBe("snap-1");

    let driftedOnce = false;
    hToctou.setOnProbe(() => {
      if (!driftedOnce) {
        driftedOnce = true;
        hToctou.setSettings(resolveEnvironment({ revision: 2, settings: { imageSetup: "echo setup-v2\n" } }));
      }
    });
    const startsBeforeToctou = hToctou.starts.length;
    await hToctou.builder.stageCliUpdate({ updateId: "upd-toctou", override: CODEX_V1, reason: "CLI update: Codex" });
    await hToctou.drive();
    expect((await hToctou.builder.stagedCliStatus("upd-toctou")).state).toBe("ready");
    const toctouBuildStarts = hToctou.starts.slice(startsBeforeToctou).filter((s) => s.entrypoint !== undefined);
    expect(toctouBuildStarts).toEqual([
      { from: { snapshot: "snap-1" }, entrypoint: ["sleep", "infinity"] },
      { from: { image: IMAGE_V1 }, entrypoint: ["sleep", "infinity"] },
    ]);
    expect(hToctou.runWrites.at(-1)!.get(BUILDER_FILES.run)).toBe(RUN_SCRIPT);
    expect(hToctou.runWrites.at(-1)!.get(BUILDER_FILES.setup)).toBe("echo setup-v2\n");
    expect(hToctou.runWrites.at(-1)!.get(BUILDER_FILES.cliInstall)).toContain("install_binary_cli 'codex' '0.180.0'");
  });
});
