// @effect-diagnostics nodeBuiltinImport:off
// Builder npm CLI overrides (ADR-0054 #386): real bash execution of cliInstallScript + runScript + proofScript for Pi
// and Claude Code (exact npm flags `--omit=dev --ignore-scripts --no-audit --no-fund`, isolated sibling staging dir
// with no stale lockfile, verification BEFORE atomic swap, cache/staging cleanup, fail-closed on missing native binary
// or mismatched package/SDK/CLI versions), BaseBuild staged atomic commit + rollback for npm overrides, and Auth runner
// Claude Code sign-in booting from the proved Base snapshot with non-blocking fallback.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  type BaseBuildRecord,
  type BuilderCliOverride,
  cliOverridesSignature,
  resolveEnvironment,
} from "@t3flare/harness-registry";
import { afterEach, describe, expect, it } from "vitest";

import { AuthRunner, type AuthRunnerContainer } from "../src/workspace/authRunner.ts";
import { BaseBuild, type BuilderContainer } from "../src/workspace/baseBuild.ts";
import {
  BUILDER_FILES,
  type CliNpmTargets,
  cliInstallScript,
  proofScript,
  runScript,
} from "../src/workspace/builderScripts.ts";

const tempDirs: Array<string> = [];
const makeTempDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3flare-builder-npm-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

interface FakeNpmBehavior {
  readonly piVersion?: string;
  readonly piCliOutput?: string;
  readonly piCliExit?: number;
  readonly claudePkgVersion?: string;
  readonly claudeSdkVersion?: string;
  readonly claudeCodeVersion?: string;
  readonly claudeLinuxSdkVersion?: string;
  readonly claudeBinOutput?: string;
  readonly claudeBinExit?: number;
  readonly omitClaudeBinary?: boolean;
  readonly failInstall?: boolean;
}

/** Writes a portable fake `npm` binary that records every invocation and writes controlled package layouts into cwd. */
const makeFakeNpm = (binDir: string, behavior: FakeNpmBehavior) => {
  fs.mkdirSync(binDir, { recursive: true });
  const logPath = path.join(binDir, "npm-invocations.jsonl");
  const configPath = path.join(binDir, "npm-behavior.json");
  fs.writeFileSync(configPath, JSON.stringify(behavior));
  const npmBin = path.join(binDir, "npm");
  fs.writeFileSync(
    npmBin,
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const cwd = process.cwd();
const args = process.argv.slice(2);
const pkg = JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8"));
const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(configPath)}, "utf8"));
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({
  cwd,
  args,
  hasLock: fs.existsSync(path.join(cwd, "package-lock.json")),
  dependencies: pkg.dependencies,
}) + "\\n");
if (cfg.failInstall) {
  process.stderr.write("npm ERR! simulated install failure\\n");
  process.exit(1);
}
const writeFile = (rel, content, mode) => {
  const full = path.join(cwd, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, mode === undefined ? undefined : { mode });
};
if (pkg.dependencies && pkg.dependencies["@earendil-works/pi-coding-agent"]) {
  const ver = cfg.piVersion ?? pkg.dependencies["@earendil-works/pi-coding-agent"];
  writeFile("node_modules/@earendil-works/pi-coding-agent/package.json", JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: ver }));
  writeFile(
    "node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
    \`console.log(\${JSON.stringify(cfg.piCliOutput ?? ("pi " + ver))}); process.exit(\${cfg.piCliExit ?? 0});\\n\`,
  );
}
if (pkg.dependencies && pkg.dependencies["@agentclientprotocol/claude-agent-acp"]) {
  const pkgVer = cfg.claudePkgVersion ?? pkg.dependencies["@agentclientprotocol/claude-agent-acp"];
  const sdkVer = cfg.claudeSdkVersion ?? "0.3.340";
  const linuxVer = cfg.claudeLinuxSdkVersion ?? sdkVer;
  const codeVer = cfg.claudeCodeVersion ?? "2.1.340";
  writeFile("node_modules/@agentclientprotocol/claude-agent-acp/package.json", JSON.stringify({ name: "@agentclientprotocol/claude-agent-acp", version: pkgVer }));
  writeFile("node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js", "// acp entrypoint\\n");
  writeFile("node_modules/@anthropic-ai/claude-agent-sdk/package.json", JSON.stringify({ name: "@anthropic-ai/claude-agent-sdk", version: sdkVer, claudeCodeVersion: codeVer }));
  writeFile("node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/package.json", JSON.stringify({ name: "@anthropic-ai/claude-agent-sdk-linux-x64", version: linuxVer }));
  if (!cfg.omitClaudeBinary) {
    writeFile(
      "node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude",
      \`#!/bin/sh\\necho \${JSON.stringify(cfg.claudeBinOutput ?? (codeVer + " (Claude Code)"))}\\nexit \${cfg.claudeBinExit ?? 0}\\n\`,
      0o755,
    );
  }
}
`,
    { mode: 0o755 },
  );
  const readLog = () =>
    fs.existsSync(logPath)
      ? fs
          .readFileSync(logPath, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map(
            (line) =>
              JSON.parse(line) as {
                cwd: string;
                args: ReadonlyArray<string>;
                hasLock: boolean;
                dependencies: Record<string, string>;
              },
          )
      : [];
  const updateBehavior = (next: FakeNpmBehavior) => fs.writeFileSync(configPath, JSON.stringify(next));
  return { npmBin, readLog, updateBehavior };
};

describe("cliInstallScript, runScript, and proofScript for npm CLIs (real bash)", () => {
  it("stages Pi and Claude with --omit=dev --ignore-scripts --no-audit --no-fund, verifies before atomic swap, cleans staging/caches, and fails closed leaving prior installs untouched", () => {
    const root = makeTempDir();
    const binDir = path.join(root, "shims");
    const optDir = path.join(root, "opt");
    const builderDir = path.join(root, "builder");
    const workDir = path.join(root, "work");
    fs.mkdirSync(builderDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    const npmTargets: CliNpmTargets = {
      pi: {
        targetDir: path.join(optDir, "pi"),
        packageName: "@earendil-works/pi-coding-agent",
        entrypoint: "node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
      },
      claude: {
        targetDir: path.join(optDir, "claude"),
        packageName: "@agentclientprotocol/claude-agent-acp",
        entrypoint: "node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js",
        sdkPackage: "@anthropic-ai/claude-agent-sdk",
        sdkLinuxPackage: "@anthropic-ai/claude-agent-sdk-linux-x64",
        nativeBinary: "node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude",
      },
    };

    // Seed pre-existing floor installs (including stale package-lock.json files that must NOT be reused in staging).
    fs.mkdirSync(npmTargets.pi.targetDir, { recursive: true });
    fs.writeFileSync(path.join(npmTargets.pi.targetDir, "marker.txt"), "old-pi-floor\n");
    fs.writeFileSync(path.join(npmTargets.pi.targetDir, "package-lock.json"), '{"stale":true}\n');
    fs.mkdirSync(npmTargets.claude.targetDir, { recursive: true });
    fs.writeFileSync(path.join(npmTargets.claude.targetDir, "marker.txt"), "old-claude-floor\n");
    fs.writeFileSync(path.join(npmTargets.claude.targetDir, "package-lock.json"), '{"stale":true}\n');

    const overrides: ReadonlyArray<BuilderCliOverride> = [
      { kind: "npm", cli: "pi", version: "1.6.0" },
      { kind: "npm", cli: "claude", version: "2.1.340", packageVersion: "0.115.0", sdkVersion: "0.3.340" },
    ];

    const fakeNpm = makeFakeNpm(binDir, {
      piVersion: "1.6.0",
      claudePkgVersion: "0.115.0",
      claudeSdkVersion: "0.3.340",
      claudeCodeVersion: "2.1.340",
    });

    const scriptOpts = {
      dir: builderDir,
      npmTargets,
      nodeBin: process.execPath,
      npmBin: fakeNpm.npmBin,
    };

    // 1. Happy path: installs both Pi and Claude via runScript before Image setup, cleans staging/backup/cache dirs.
    const seenPath = path.join(workDir, "seen.txt");
    fs.writeFileSync(path.join(builderDir, "cli-install.sh"), cliInstallScript(overrides, scriptOpts));
    fs.writeFileSync(
      path.join(builderDir, "image-setup.sh"),
      `${path.join(npmTargets.claude.targetDir, npmTargets.claude.nativeBinary)} --version > ${JSON.stringify(seenPath)}\n`,
    );

    const okRun = spawnSync("bash", ["-c", runScript(builderDir, workDir)], { encoding: "utf8" });
    expect(okRun.status).toBe(0);
    expect(fs.readFileSync(path.join(builderDir, "exit"), "utf8").trim()).toBe("0");
    expect(fs.readFileSync(seenPath, "utf8").trim()).toBe("2.1.340 (Claude Code)");
    expect(fs.existsSync(path.join(npmTargets.pi.targetDir, "marker.txt"))).toBe(false);
    expect(fs.existsSync(path.join(npmTargets.claude.targetDir, "marker.txt"))).toBe(false);
    // Staging dirs, backup dirs, and tmpfs npm cache are all cleaned up.
    expect(fs.readdirSync(optDir).sort()).toEqual(["claude", "pi"]);
    expect(fs.existsSync(path.join(builderDir, "cli-stage"))).toBe(false);

    // Every npm install ran in a sibling staging directory (never directly in targetDir) with mandatory flags & no stale lock.
    const invocations = fakeNpm.readLog();
    expect(invocations).toHaveLength(2);
    for (const inv of invocations) {
      expect(inv.cwd).not.toBe(npmTargets.pi.targetDir);
      expect(inv.cwd).not.toBe(npmTargets.claude.targetDir);
      expect(path.dirname(inv.cwd)).toBe(fs.realpathSync(optDir));
      expect(inv.hasLock).toBe(false);
      expect(inv.args).toContain("install");
      expect(inv.args).toContain("--omit=dev");
      expect(inv.args).toContain("--ignore-scripts");
      expect(inv.args).toContain("--no-audit");
      expect(inv.args).toContain("--no-fund");
      expect(inv.args).toContain("--cache");
    }

    // 2. Post-snapshot proofScript passes on the swapped directories and rejects malformed overrides.
    const proof = proofScript(overrides, undefined, { npmTargets, nodeBin: process.execPath }).replace(
      "grep -qx computerd /proc/[0-9]*/comm 2>/dev/null",
      "true",
    );
    expect(spawnSync("bash", ["-c", proof], { encoding: "utf8" }).status).toBe(0);
    expect(() =>
      proofScript([{ kind: "npm", cli: "pi", version: "^1.6.0" }], undefined, {
        npmTargets,
        nodeBin: process.execPath,
      }),
    ).toThrow(/invalid CLI override/);

    // 3. Fail-closed: missing Claude native binary leaves previous /opt/t3flare/claude untouched and cleans staging.
    const claudePkgBefore = fs.readFileSync(
      path.join(npmTargets.claude.targetDir, "node_modules/@agentclientprotocol/claude-agent-acp/package.json"),
      "utf8",
    );
    fakeNpm.updateBehavior({
      claudePkgVersion: "0.116.0",
      claudeSdkVersion: "0.3.341",
      claudeCodeVersion: "2.1.341",
      omitClaudeBinary: true,
    });
    const missingBin = spawnSync(
      "bash",
      [
        "-c",
        cliInstallScript(
          [{ kind: "npm", cli: "claude", version: "2.1.341", packageVersion: "0.116.0", sdkVersion: "0.3.341" }],
          scriptOpts,
        ),
      ],
      { encoding: "utf8" },
    );
    expect(missingBin.status).not.toBe(0);
    expect(missingBin.stderr).toContain("claude native binary missing");
    expect(
      fs.readFileSync(
        path.join(npmTargets.claude.targetDir, "node_modules/@agentclientprotocol/claude-agent-acp/package.json"),
        "utf8",
      ),
    ).toBe(claudePkgBefore);
    expect(fs.readdirSync(optDir).sort()).toEqual(["claude", "pi"]);

    // 4. Fail-closed: SDK version mismatch leaves previous /opt/t3flare/claude untouched.
    fakeNpm.updateBehavior({
      claudePkgVersion: "0.116.0",
      claudeSdkVersion: "0.3.999",
      claudeCodeVersion: "2.1.341",
    });
    const badSdk = spawnSync(
      "bash",
      [
        "-c",
        cliInstallScript(
          [{ kind: "npm", cli: "claude", version: "2.1.341", packageVersion: "0.116.0", sdkVersion: "0.3.341" }],
          scriptOpts,
        ),
      ],
      { encoding: "utf8" },
    );
    expect(badSdk.status).not.toBe(0);
    expect(badSdk.stderr).toContain("claude-agent-sdk version mismatch");
    expect(
      fs.readFileSync(
        path.join(npmTargets.claude.targetDir, "node_modules/@agentclientprotocol/claude-agent-acp/package.json"),
        "utf8",
      ),
    ).toBe(claudePkgBefore);

    // 5. Fail-closed: Pi --version mismatch leaves previous /opt/t3flare/pi untouched.
    const piPkgBefore = fs.readFileSync(
      path.join(npmTargets.pi.targetDir, "node_modules/@earendil-works/pi-coding-agent/package.json"),
      "utf8",
    );
    fakeNpm.updateBehavior({ piVersion: "1.7.0", piCliOutput: "pi 1.7.0-rc.1" });
    const badPiVer = spawnSync(
      "bash",
      ["-c", cliInstallScript([{ kind: "npm", cli: "pi", version: "1.7.0" }], scriptOpts)],
      { encoding: "utf8" },
    );
    expect(badPiVer.status).not.toBe(0);
    expect(badPiVer.stderr).toContain("pi --version mismatch");
    expect(
      fs.readFileSync(
        path.join(npmTargets.pi.targetDir, "node_modules/@earendil-works/pi-coding-agent/package.json"),
        "utf8",
      ),
    ).toBe(piPkgBefore);
    expect(fs.readdirSync(optDir).sort()).toEqual(["claude", "pi"]);
  });
});

describe("BaseBuild npm staged commit/rollback and Auth runner Claude Base snapshot boot", () => {
  const IMAGE = "registry/workspace@sha256:1111";
  const CLAUDE_OVERRIDE: BuilderCliOverride = {
    kind: "npm",
    cli: "claude",
    version: "2.1.340",
    packageVersion: "0.115.0",
    sdkVersion: "0.3.340",
  };

  it("stages Claude npm override outside committed good/current, proves it, and promotes atomically on commitCliUpdate", async () => {
    const kv = new Map<string, unknown>();
    let nowMs = 1_000_000;
    let running = false;
    let nextSnap = 1;
    const writtenFiles = new Map<string, string>();
    const proofCommands: Array<string> = [];
    const pendingWaitUntil: Array<Promise<unknown>> = [];
    const settings = resolveEnvironment({ revision: 1, settings: { imageSetup: "echo setup\n" } });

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
        if (script.includes("/exit")) return { exitCode: 0, stdout: "0\n" };
        if (script.includes("/stage")) return { exitCode: 0, stdout: "image-setup\n" };
        if (script.includes("computerd")) {
          proofCommands.push(script);
          return { exitCode: 0, stdout: "" };
        }
        return { exitCode: 0, stdout: "" };
      },
      snapshot: async () => ({ id: `snap-${nextSnap++}`, size: 50_000 }),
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
        report: () => undefined,
        lease: { acquire: async () => ({ ok: true }), release: async () => undefined },
        now: () => nowMs,
        random: (n) => new Uint8Array(n).fill(randCounter++),
      },
      { commandEnv: {} },
    );

    const drive = async () => {
      for (let i = 0; i < 8; i++) {
        await Promise.all(pendingWaitUntil.splice(0));
        nowMs += 5_000;
        await builder.alarm();
        await Promise.all(pendingWaitUntil.splice(0));
      }
    };

    await builder.poke("initial");
    await drive();
    expect(builder.record().good?.id).toBe("snap-1");

    await builder.stageCliUpdate({
      updateId: "upd-claude",
      override: CLAUDE_OVERRIDE,
      reason: "CLI update: Claude Code 2.1.331 -> 2.1.340",
    });
    expect(writtenFiles.get(BUILDER_FILES.cliInstall)).toContain("stage_npm_install 'claude'");
    await drive();

    const ready = await builder.stagedCliStatus("upd-claude");
    expect(ready.state).toBe("ready");
    expect(ready.snapshot?.id).toBe("snap-2");
    expect(proofCommands.at(-1)).toContain("verify_proved_npm_claude");
    expect(builder.record().good?.id).toBe("snap-1");

    const committed = await builder.commitCliUpdate("upd-claude");
    expect(committed.good?.id).toBe("snap-2");
    expect(committed.cliOverridesKey).toBe(cliOverridesSignature([CLAUDE_OVERRIDE]));
  });

  it("boots Auth runner from the proved Base snapshot for Claude Code sign-in with non-blocking fallback to Workspace image", async () => {
    const starts: Array<{ readonly image?: string; readonly snapshot?: string }> = [];
    const spawned: Array<ReadonlyArray<string>> = [];
    let running = false;
    let refuseSnapshot = false;
    const restoredIds: Array<string> = [];
    const refusedIds: Array<string> = [];

    const container: AuthRunnerContainer = {
      running: () => running,
      start: ({ from }) => {
        starts.push(from);
        if ("snapshot" in from && refuseSnapshot) {
          throw new Error("container snapshot not found");
        }
        running = true;
      },
      exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      spawn: async (argv) => {
        spawned.push(argv);
        return {
          stdin: null,
          stdout: null,
          stderr: null,
          exitCode: new Promise<number>(() => {}),
        };
      },
      monitor: () => new Promise(() => {}),
      destroy: async () => void (running = false),
    };

    const kv = new Map<string, unknown>();
    const makeRunner = () =>
      new AuthRunner({
        container,
        storage: {
          get: <T>(key: string) => kv.get(key) as T | undefined,
          put: <T>(key: string, value: T) => void kv.set(key, value),
          delete: (key: string) => kv.delete(key),
        },
        image: () => IMAGE,
        builder: {
          record: async () =>
            ({
              key: "b".repeat(64),
              state: "ready",
              cliOverridesKey: cliOverridesSignature([CLAUDE_OVERRIDE]),
              good: {
                id: "snap-claude-21340",
                size: 50_000,
                key: "b".repeat(64),
                imageDigest: IMAGE,
                builtAt: 1_000,
                tookMs: 500,
              },
              at: 1_000,
            }) satisfies BaseBuildRecord,
          restored: async (id) => void restoredIds.push(id),
          refused: async (id) => void refusedIds.push(id),
        },
        setAlarm: async () => undefined,
        deleteAlarm: async () => undefined,
        epoch: 1,
        now: () => 2_000,
      });

    // 1. Boots from proved Base snapshot for Claude Code sign-in.
    const r1 = makeRunner();
    const ok = await r1.start({
      key: "proc-claude-login-1",
      environmentEpoch: 1,
      argv: ["/opt/t3flare/claude/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude", "auth", "login"],
      env: {},
    });
    expect(ok.ok).toBe(true);
    expect(starts).toEqual([{ snapshot: "snap-claude-21340" }]);
    expect(restoredIds).toEqual(["snap-claude-21340"]);
    expect(spawned[0]?.join(" ")).toContain(
      "/opt/t3flare/claude/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude",
    );
    await r1.stop();

    // 2. Snapshot refused -> falls back cleanly to Workspace image without blocking.
    starts.length = 0;
    refuseSnapshot = true;
    const r2 = makeRunner();
    const fallback = await r2.start({
      key: "proc-claude-login-2",
      environmentEpoch: 1,
      argv: ["/opt/t3flare/claude/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude", "auth", "login"],
      env: {},
    });
    expect(fallback.ok).toBe(true);
    expect(starts).toEqual([{ snapshot: "snap-claude-21340" }, { image: IMAGE }]);
    expect(refusedIds).toEqual(["snap-claude-21340"]);
    await r2.stop();
  });
});
