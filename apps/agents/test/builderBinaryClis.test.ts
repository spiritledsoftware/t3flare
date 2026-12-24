// @effect-diagnostics nodeBuiltinImport:off
// Builder binary CLI overrides (ADR-0054 #385): real bash execution of cliInstallScript + runScript + proofScript
// (SHA-256/SHA-512 verification, fail-closed digest/version/symlink refusal, atomic swap before Image setup),
// BaseBuild staged atomic commit + failure rollback + concurrency + crash-recovery adoption, and baseStart
// nothingToBuild / cliOverridesKey pickBase invariants.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  binaryCliArtifactUrl,
  type BuilderCliOverride,
  cliOverridesSignature,
  EMPTY_ENVIRONMENT,
  resolveEnvironment,
} from "@t3flare/harness-registry";
import { afterEach, describe, expect, it } from "vitest";

import { BaseBuild, type BuilderContainer } from "../src/workspace/baseBuild.ts";
import { pickBase } from "../src/workspace/baseStart.ts";
import { BUILDER_FILES, cliInstallScript, proofScript, runScript } from "../src/workspace/builderScripts.ts";

const tempDirs: Array<string> = [];
const makeTempDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3flare-builder-cli-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const sha = (algorithm: "sha256" | "sha512", filePath: string): string =>
  createHash(algorithm).update(fs.readFileSync(filePath)).digest("hex");

/** Builds a real `.tar.gz` containing one executable script (or symlink) and returns its path and hash. */
const makeFakeTarball = (
  dir: string,
  archiveName: string,
  memberName: string,
  options: { readonly script?: string; readonly symlinkTo?: string; readonly algorithm: "sha256" | "sha512" },
) => {
  const srcDir = path.join(dir, `src-${archiveName}`);
  fs.mkdirSync(srcDir, { recursive: true });
  const memberPath = path.join(srcDir, memberName);
  if (options.symlinkTo !== undefined) {
    fs.symlinkSync(options.symlinkTo, memberPath);
  } else {
    fs.writeFileSync(memberPath, options.script ?? "#!/bin/sh\necho 0.0.0\n", { mode: 0o755 });
  }
  const archivePath = path.join(dir, `${archiveName}.tar.gz`);
  const tar = spawnSync("tar", ["-czf", archivePath, "-C", srcDir, memberName], { encoding: "utf8" });
  if (tar.status !== 0) throw new Error(`tar failed: ${tar.stderr}`);
  return { archivePath, digest: sha(options.algorithm, archivePath) };
};

/** Writes portable shims for `curl`, `sha256sum`, and `sha512sum` so tests run identically on macOS and Linux. */
const makeToolShims = (binDir: string, urlToFile: Readonly<Record<string, string>>) => {
  fs.mkdirSync(binDir, { recursive: true });
  const mappingPath = path.join(binDir, "urls.json");
  fs.writeFileSync(mappingPath, JSON.stringify(urlToFile));
  const writeExec = (name: string, body: string) => fs.writeFileSync(path.join(binDir, name), body, { mode: 0o755 });
  writeExec(
    "curl",
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const outIdx = args.indexOf("-o");
const outFile = outIdx >= 0 ? args[outIdx + 1] : null;
const url = args[args.length - 1];
const map = JSON.parse(fs.readFileSync(${JSON.stringify(mappingPath)}, "utf8"));
if (!outFile || !map[url]) {
  process.stderr.write("404: " + url + "\\n");
  process.exit(22);
}
fs.copyFileSync(map[url], outFile);
`,
  );
  for (const [cmd, algo] of [
    ["sha256sum", "sha256"],
    ["sha512sum", "sha512"],
  ] as const) {
    writeExec(
      cmd,
      `#!/usr/bin/env node
const crypto = require("node:crypto");
const fs = require("node:fs");
const line = fs.readFileSync(0, "utf8").trim();
const match = /^([0-9a-f]+)\\s+(.+)$/i.exec(line);
if (!match) process.exit(1);
const actual = crypto.createHash(${JSON.stringify(algo)}).update(fs.readFileSync(match[2])).digest("hex");
if (actual.toLowerCase() !== match[1].toLowerCase()) {
  process.stderr.write("checksum mismatch\\n");
  process.exit(1);
}
`,
    );
  }
};

describe("cliInstallScript, runScript, and proofScript (real bash)", () => {
  it("verifies SHA-256/SHA-512, atomically swaps binaries before Image setup, and fails closed on digest, version, or symlink violations", () => {
    const root = makeTempDir();
    const binDir = path.join(root, "shims");
    const optDir = path.join(root, "opt");
    const builderDir = path.join(root, "builder");
    const workDir = path.join(root, "work");
    fs.mkdirSync(builderDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    const targets = {
      codex: { target: path.join(optDir, "bin/codex"), extractedName: "codex-x86_64-unknown-linux-musl" },
      opencode: { target: path.join(optDir, "opencode/opencode"), extractedName: "opencode" },
      antigravity: { target: path.join(optDir, "antigravity/antigravity"), extractedName: "antigravity" },
    };

    const codexTar = makeFakeTarball(root, "codex", targets.codex.extractedName, {
      algorithm: "sha256",
      script: "#!/bin/sh\necho 'codex-cli 0.180.0'\n",
    });
    const opencodeTar = makeFakeTarball(root, "opencode", targets.opencode.extractedName, {
      algorithm: "sha256",
      script: "#!/bin/sh\necho 'v2.8.0'\n",
    });
    const agyTar = makeFakeTarball(root, "antigravity", targets.antigravity.extractedName, {
      algorithm: "sha512",
      script:
        '#!/bin/sh\nif [ "$AGY_CLI_DISABLE_AUTO_UPDATE" != "true" ]; then exit 9; fi\necho "antigravity 1.7.0 (build 9001)"\n',
    });

    const overrides: ReadonlyArray<Extract<BuilderCliOverride, { readonly kind: "binary" }>> = [
      {
        kind: "binary",
        cli: "codex",
        version: "0.180.0",
        url: binaryCliArtifactUrl("codex", "0.180.0"),
        algorithm: "sha256",
        digest: codexTar.digest,
      },
      {
        kind: "binary",
        cli: "opencode",
        version: "2.8.0",
        url: binaryCliArtifactUrl("opencode", "2.8.0"),
        algorithm: "sha256",
        digest: opencodeTar.digest,
      },
      {
        kind: "binary",
        cli: "antigravity",
        version: "1.7.0",
        build: "9001",
        url: binaryCliArtifactUrl("antigravity", "1.7.0", "9001"),
        algorithm: "sha512",
        digest: agyTar.digest,
      },
    ];

    makeToolShims(binDir, {
      [overrides[0]!.url]: codexTar.archivePath,
      [overrides[1]!.url]: opencodeTar.archivePath,
      [overrides[2]!.url]: agyTar.archivePath,
    });

    // Write cli-install.sh and an Image setup that proves it runs AFTER CLI install by reading the new binaries.
    const seenPath = path.join(workDir, "seen.txt");
    fs.writeFileSync(
      path.join(builderDir, "cli-install.sh"),
      cliInstallScript(overrides, { dir: builderDir, targets }),
    );
    fs.writeFileSync(
      path.join(builderDir, "image-setup.sh"),
      `${targets.codex.target} --version > ${JSON.stringify(seenPath)}\n`,
    );
    const env = { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` };

    const okRun = spawnSync("bash", ["-c", runScript(builderDir, workDir)], { env, encoding: "utf8" });
    expect(okRun.status).toBe(0);
    expect(fs.readFileSync(path.join(builderDir, "exit"), "utf8").trim()).toBe("0");
    expect(fs.readFileSync(seenPath, "utf8").trim()).toBe("codex-cli 0.180.0");
    expect(fs.existsSync(path.join(builderDir, "cli-stage"))).toBe(false);

    // Proof script checks every overridden binary version (swap `grep -qx computerd ...` for `true` outside Linux container).
    const proof = proofScript(overrides, targets).replace("grep -qx computerd /proc/[0-9]*/comm 2>/dev/null", "true");
    expect(spawnSync("bash", ["-c", proof], { env, encoding: "utf8" }).status).toBe(0);

    // 2. Fail-closed checksum mismatch: leaves existing binary untouched, sets stage=cli-install, skips Image setup.
    const beforeContent = fs.readFileSync(targets.codex.target, "utf8");
    const setupMarker = path.join(workDir, "should-not-run");
    fs.writeFileSync(path.join(builderDir, "image-setup.sh"), `touch ${JSON.stringify(setupMarker)}\n`);
    fs.writeFileSync(
      path.join(builderDir, "cli-install.sh"),
      cliInstallScript([{ ...overrides[0]!, digest: "f".repeat(64) }], { dir: builderDir, targets }),
    );
    const badHash = spawnSync("bash", ["-c", runScript(builderDir, workDir)], { env, encoding: "utf8" });
    expect(badHash.status).not.toBe(0);
    expect(fs.readFileSync(path.join(builderDir, "stage"), "utf8").trim()).toBe("cli-install");
    expect(fs.readFileSync(targets.codex.target, "utf8")).toBe(beforeContent);
    expect(fs.existsSync(setupMarker)).toBe(false);

    // 3. Fail-closed version mismatch (binary reports 0.180.0-rc.1 when 0.180.0 expected).
    const wrongVerTar = makeFakeTarball(root, "codex-wrong-ver", targets.codex.extractedName, {
      algorithm: "sha256",
      script: "#!/bin/sh\necho 'codex-cli 0.180.0-rc.1'\n",
    });
    makeToolShims(binDir, { [overrides[0]!.url]: wrongVerTar.archivePath });
    const badVer = spawnSync(
      "bash",
      ["-c", cliInstallScript([{ ...overrides[0]!, digest: wrongVerTar.digest }], { dir: builderDir, targets })],
      { env, encoding: "utf8" },
    );
    expect(badVer.status).not.toBe(0);
    expect(badVer.stderr).toContain("mismatch");

    // 4. Fail-closed symlink member inside tarball.
    const symlinkTar = makeFakeTarball(root, "codex-symlink", targets.codex.extractedName, {
      algorithm: "sha256",
      symlinkTo: "/bin/sh",
    });
    makeToolShims(binDir, { [overrides[0]!.url]: symlinkTar.archivePath });
    const badSym = spawnSync(
      "bash",
      ["-c", cliInstallScript([{ ...overrides[0]!, digest: symlinkTar.digest }], { dir: builderDir, targets })],
      { env, encoding: "utf8" },
    );
    expect(badSym.status).not.toBe(0);
    expect(badSym.stderr).toContain("symlink");
  });
});

describe("BaseBuild staged atomic commit, rollback, and baseStart cliOverridesKey", () => {
  const IMAGE = "registry/workspace@sha256:1111";
  const CODEX_OVERRIDE: BuilderCliOverride = {
    kind: "binary",
    cli: "codex",
    version: "0.180.0",
    url: binaryCliArtifactUrl("codex", "0.180.0"),
    algorithm: "sha256",
    digest: "a".repeat(64),
  };

  const makeBuilderHarness = (initialSettings: {
    imageSetup?: string;
    globalMiseConfig?: string;
    cliOverrides?: ReadonlyArray<BuilderCliOverride>;
    variables?: ReadonlyArray<{ name: string; value: string; secret: boolean }>;
  }) => {
    const kv = new Map<string, unknown>();
    let nowMs = 1_000_000;
    let running = false;
    let nextSnap = 1;
    let runExitCode = 0;
    let runStage = "image-setup";
    let logTail = "";
    let proofPasses = true;
    const writtenFiles = new Map<string, string>();
    const proofCommands: Array<string> = [];
    const pendingWaitUntil: Array<Promise<unknown>> = [];
    const reports: Array<unknown> = [];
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
      start: () => void (running = true),
      exec: async (argv, opts) => {
        if (argv[0] === "true") return { exitCode: 0, stdout: "" };
        const script = argv[2] ?? "";
        if (script.includes("cat >")) {
          writtenFiles.set(argv[4]!, opts.stdin ?? "");
          return { exitCode: 0, stdout: "" };
        }
        if (script.includes("setsid")) return { exitCode: 0, stdout: "launched\n" };
        if (script.includes("/exit")) return { exitCode: 0, stdout: `${runExitCode}\n` };
        if (script.includes("/stage")) return { exitCode: 0, stdout: `${runStage}\n` };
        if (script.includes("tail -c")) return { exitCode: 0, stdout: logTail };
        if (script.includes("computerd")) {
          proofCommands.push(script);
          return { exitCode: proofPasses ? 0 : 1, stdout: "" };
        }
        return { exitCode: 0, stdout: "" };
      },
      snapshot: async () => ({ id: `snap-${nextSnap++}`, size: 42_000 }),
      monitor: () => new Promise(() => {}),
      destroy: async () => void (running = false),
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
        inputs: async () => ({ settings, image: IMAGE }),
        image: () => IMAGE,
        setAlarm: async () => undefined,
        waitUntil: (p) => void pendingWaitUntil.push(p),
        report: (rec) => void reports.push(rec),
        lease: { acquire: async () => ({ ok: true }), release: async () => undefined },
        now: () => nowMs,
        random: (n) => new Uint8Array(n).fill(randCounter++),
      },
      { commandEnv: {} },
    );

    const driveToEnd = async (maxSteps = 10) => {
      for (let i = 0; i < maxSteps; i++) {
        await Promise.all(pendingWaitUntil.splice(0));
        nowMs += 5_000;
        await builder.alarm();
        await Promise.all(pendingWaitUntil.splice(0));
      }
    };

    return {
      builder,
      writtenFiles,
      proofCommands,
      reports,
      setSettings: (next: typeof settings) => void (settings = next),
      setOutcome: (opts: { exitCode?: number; stage?: string; logTail?: string; proofPasses?: boolean }) => {
        if (opts.exitCode !== undefined) runExitCode = opts.exitCode;
        if (opts.stage !== undefined) runStage = opts.stage;
        if (opts.logTail !== undefined) logTail = opts.logTail;
        if (opts.proofPasses !== undefined) proofPasses = opts.proofPasses;
      },
      driveToEnd,
    };
  };

  it("stages CLI updates outside committed good/current, blanks secrets on failure without touching lastGood, and promotes atomically on commitCliUpdate", async () => {
    const h = makeBuilderHarness({
      imageSetup: "echo setup\n",
      variables: [{ name: "API_SECRET", value: "top-secret-token-123", secret: true }],
    });

    // Build initial Base snapshot (`snap-1`).
    await h.builder.poke("initial setup");
    await h.driveToEnd();
    const initial = h.builder.record();
    expect(initial.state).toBe("ready");
    expect(initial.good?.id).toBe("snap-1");

    // 1. Failing staged CLI update leaves `good` (`snap-1`) and committed record completely untouched and blanks secrets.
    h.setOutcome({
      exitCode: 1,
      stage: "cli-install",
      logTail: "curl failed with top-secret-token-123 leaked\n",
    });
    const failedStart = await h.builder.stageCliUpdate({
      updateId: "upd-fail",
      override: CODEX_OVERRIDE,
      reason: "CLI update: Codex 0.167.2 -> 0.180.0",
    });
    expect(failedStart.state).toBe("building");
    // While staged build is running, committed record still points to `snap-1` (untouched) and rejects a concurrent staged update.
    expect(h.builder.record().state).toBe("ready");
    expect(h.builder.record().good?.id).toBe("snap-1");
    await expect(
      h.builder.stageCliUpdate({ updateId: "upd-other", override: CODEX_OVERRIDE, reason: "conflict" }),
    ).rejects.toThrow(/already in progress/);

    await h.driveToEnd();
    const failedStatus = await h.builder.stagedCliStatus("upd-fail");
    expect(failedStatus.state).toBe("failed");
    expect(failedStatus.failure?.message).toContain("CLI override install exited 1");
    expect(failedStatus.failure?.output).not.toContain("top-secret-token-123");
    // Committed record & lastGood snapshot remain untouched.
    expect(h.builder.record().state).toBe("ready");
    expect(h.builder.record().good?.id).toBe("snap-1");

    // 2. Passing staged CLI update proves binary version, holds snapshot outside `good` until `commitCliUpdate`.
    h.setOutcome({ exitCode: 0, stage: "image-setup", logTail: "", proofPasses: true });
    await h.builder.stageCliUpdate({
      updateId: "upd-ok",
      override: CODEX_OVERRIDE,
      reason: "CLI update: Codex 0.167.2 -> 0.180.0",
    });
    expect(h.writtenFiles.get(BUILDER_FILES.cliInstall)).toContain("install_binary_cli 'codex' '0.180.0'");
    await h.driveToEnd();

    const readyStatus = await h.builder.stagedCliStatus("upd-ok");
    expect(readyStatus.state).toBe("ready");
    expect(readyStatus.snapshot?.id).toBe("snap-2");
    expect(h.proofCommands.at(-1)).toContain("/opt/t3flare/bin/codex");
    // Still untouched BEFORE commitCliUpdate!
    expect(h.builder.record().good?.id).toBe("snap-1");

    // Commit promotes `snap-2` and records `cliOverridesKey`.
    const committed = await h.builder.commitCliUpdate("upd-ok");
    expect(committed.state).toBe("ready");
    expect(committed.good?.id).toBe("snap-2");
    expect(committed.cliOverridesKey).toBe(cliOverridesSignature([CODEX_OVERRIDE]));
  });

  it("treats active CLI overrides as something to build even with empty Image setup & Global mise, and returns to nothingToBuild when reset", async () => {
    const h = makeBuilderHarness({});
    await h.builder.poke("boot with empty settings");
    expect(h.builder.record()).toMatchObject({ state: "none", nothingToBuild: true });

    const floorSettings = resolveEnvironment(EMPTY_ENVIRONMENT);
    expect(pickBase(h.builder.record(), floorSettings, IMAGE).kind).toBe("image");

    // Active CLI override with empty Image setup & Global mise -> `pickBase` asks Builder and Builder builds it!
    const withOverride = resolveEnvironment({ revision: 0, settings: { cliOverrides: [CODEX_OVERRIDE] } });
    expect(pickBase(h.builder.record(), withOverride, IMAGE)).toMatchObject({ kind: "ask" });

    h.setSettings(withOverride);
    await h.builder.poke("codex override active");
    expect(h.builder.record().nothingToBuild).toBeUndefined();
    await h.driveToEnd();
    const built = h.builder.record();
    expect(built.state).toBe("ready");
    expect(built.good?.id).toBe("snap-1");
    expect(pickBase(built, withOverride, IMAGE)).toMatchObject({ kind: "base", base: { id: "snap-1" } });

    // Reset back to floor -> `nothingToBuild` returns to true and `pickBase` returns Workspace image directly.
    h.setSettings(floorSettings);
    await h.builder.poke("CLI overrides reset to Workspace image floor");
    expect(h.builder.record()).toMatchObject({ state: "none", nothingToBuild: true });
    expect(pickBase(h.builder.record(), floorSettings, IMAGE).kind).toBe("image");
  });
});
