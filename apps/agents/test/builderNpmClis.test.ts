// @effect-diagnostics nodeBuiltinImport:off
// Builder npm CLI overrides (ADR-0054 #386): real bash execution of cliInstallScript + runScript + proofScript for Pi
// and Claude Code (exact npm flags `--omit=dev --ignore-scripts --no-audit --no-fund --registry=... --userconfig=/dev/null`,
// Owner env scrubbing for `NPM_CONFIG_*`/`npm_config_*`/`NODE_OPTIONS`, isolated temp home during `--version` probes,
// isolated sibling staging dir with no stale lockfile, verification BEFORE atomic swap, cache/staging cleanup,
// fail-closed on npm install failure / missing native binary / mismatched package/SDK/CLI versions, proofScript runtime
// failures), and BaseBuild staged atomic commit + failure rollback for npm overrides.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { type BuilderCliOverride, cliOverridesSignature } from "@t3flare/harness-registry";
import { afterEach, describe, expect, it } from "vitest";

import {
  BUILDER_FILES,
  CLI_STAGE_PARENT,
  type CliNpmTargets,
  cliInstallScript,
  proofScript,
  runScript,
} from "../src/workspace/builderScripts.ts";
import { makeBuilderHarness } from "./baseBuildHarness.ts";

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
  readonly probeLogPath?: string;
}

/** Writes a portable fake `npm` binary that records every invocation/env and writes controlled package layouts into cwd. */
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
const leakedEnv = Object.keys(process.env).filter(
  (k) => k === "NODE_OPTIONS" || k.startsWith("NPM_CONFIG_") || k.startsWith("npm_config_"),
);
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({
  cwd,
  args,
  hasLock: fs.existsSync(path.join(cwd, "package-lock.json")),
  dependencies: pkg.dependencies,
  leakedEnv,
  httpProxy: process.env.HTTP_PROXY ?? null,
  tmpDir: process.env.TMPDIR ?? null,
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
  const probeLog = cfg.probeLogPath ? \`require("node:fs").appendFileSync(\${JSON.stringify(cfg.probeLogPath)}, JSON.stringify({ cli: "pi", home: process.env.HOME, nodeOptions: process.env.NODE_OPTIONS ?? null, piOffline: process.env.PI_OFFLINE ?? null }) + "\\\\n");\` : "";
  writeFile(
    "node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
    \`\${probeLog}console.log(\${JSON.stringify(cfg.piCliOutput ?? ("pi " + ver))}); process.exit(\${cfg.piCliExit ?? 0});\\n\`,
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
    const probeLine = cfg.probeLogPath
      ? 'printf \\'{"cli":"claude","home":"%s","configDir":"%s","nodeOptions":"%s","disableUpdates":"%s"}\\\\n\\' "$HOME" "$CLAUDE_CONFIG_DIR" "$NODE_OPTIONS" "$DISABLE_UPDATES" >> ' + JSON.stringify(cfg.probeLogPath) + "\\n"
      : "";
    writeFile(
      "node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude",
      \`#!/bin/sh\\n\${probeLine}echo \${JSON.stringify(cfg.claudeBinOutput ?? (codeVer + " (Claude Code)"))}\\nexit \${cfg.claudeBinExit ?? 0}\\n\`,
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
                leakedEnv: ReadonlyArray<string>;
                httpProxy: string | null;
                tmpDir: string | null;
              },
          )
      : [];
  const updateBehavior = (next: FakeNpmBehavior) => fs.writeFileSync(configPath, JSON.stringify(next));
  return { npmBin, readLog, updateBehavior };
};

describe("cliInstallScript, runScript, and proofScript for npm CLIs (real bash)", () => {
  it("scrubs Owner npm/node env, stages with strict flags, verifies before swap, cleans caches, and fails closed on install/binary/version/proof errors", () => {
    const root = makeTempDir();
    const binDir = path.join(root, "shims");
    const optDir = path.join(root, "opt");
    const builderDir = path.join(root, "builder");
    const workDir = path.join(root, "work");
    const probeLogPath = path.join(root, "probes.jsonl");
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
      probeLogPath,
    });

    const stageDir = path.join(root, "disk-stage");

    // Default script puts npm caches & TMPDIR under /var/tmp (off /run tmpfs) with an EXIT cleanup trap.
    const defaultNpmScript = cliInstallScript(overrides);
    expect(defaultNpmScript).toContain(`stage_base="${CLI_STAGE_PARENT}/t3flare-cli-stage.$$"`);
    expect(defaultNpmScript).not.toContain("/run/t3flare-builder/cli-stage");
    expect(defaultNpmScript).toContain("trap cleanup_all_cli_stages EXIT");

    const scriptOpts = {
      dir: builderDir,
      stageDir,
      npmTargets,
      nodeBin: process.execPath,
      npmBin: fakeNpm.npmBin,
    };

    // Hostile Owner environment variables that must be scrubbed from npm install & verifier processes (while preserving proxy).
    const hostileEnv = {
      ...process.env,
      NPM_CONFIG_REGISTRY: "https://private.evil.example/",
      NPM_CONFIG_OMIT: "optional",
      npm_config_registry: "https://private.evil.example/",
      Npm_Config_Registry: "https://private.evil.example/",
      NODE_OPTIONS: "--require=/nonexistent-owner-preload.cjs",
      HTTP_PROXY: "http://proxy.example:8080",
    };

    // 1. Happy path: installs both Pi and Claude via runScript before Image setup, cleans staging/backup/cache dirs.
    const seenPath = path.join(workDir, "seen.txt");
    fs.writeFileSync(path.join(builderDir, "cli-install.sh"), cliInstallScript(overrides, scriptOpts));
    fs.writeFileSync(
      path.join(builderDir, "image-setup.sh"),
      `${path.join(npmTargets.claude.targetDir, npmTargets.claude.nativeBinary)} --version > ${JSON.stringify(seenPath)}\n`,
    );

    const okRun = spawnSync("bash", ["-c", runScript(builderDir, workDir)], { env: hostileEnv, encoding: "utf8" });
    expect(okRun.status, `${okRun.stdout}\n${okRun.stderr}`).toBe(0);
    expect(fs.readFileSync(path.join(builderDir, "exit"), "utf8").trim()).toBe("0");
    expect(fs.readFileSync(seenPath, "utf8").trim()).toBe("2.1.340 (Claude Code)");
    expect(fs.existsSync(path.join(npmTargets.pi.targetDir, "marker.txt"))).toBe(false);
    expect(fs.existsSync(path.join(npmTargets.claude.targetDir, "marker.txt"))).toBe(false);
    expect(fs.readdirSync(optDir).sort()).toEqual(["claude", "pi"]);
    expect(fs.existsSync(stageDir)).toBe(false);
    expect(fs.existsSync(path.join(builderDir, "cli-stage"))).toBe(false);

    // Every npm install ran in a sibling staging directory with mandatory flags, disk-backed cache/TMPDIR, scrubbed env, and proxy preserved.
    const invocations = fakeNpm.readLog();
    expect(invocations).toHaveLength(2);
    for (const inv of invocations) {
      expect(inv.cwd).not.toBe(npmTargets.pi.targetDir);
      expect(inv.cwd).not.toBe(npmTargets.claude.targetDir);
      expect(path.dirname(inv.cwd)).toBe(fs.realpathSync(optDir));
      expect(inv.hasLock).toBe(false);
      expect(inv.leakedEnv).toEqual([]);
      expect(inv.httpProxy).toBe("http://proxy.example:8080");
      expect(inv.tmpDir).toMatch(
        new RegExp(`^${stageDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/npm-cache-(pi|claude)/tmp$`),
      );
      expect(inv.args).toContain("install");
      expect(inv.args).toContain("--registry=https://registry.npmjs.org");
      const userconfigArg = inv.args.find((a) => a.startsWith("--userconfig="));
      const globalconfigArg = inv.args.find((a) => a.startsWith("--globalconfig="));
      expect(userconfigArg).toMatch(/\/userconfig$/);
      expect(globalconfigArg).toMatch(/\/globalconfig$/);
      expect(userconfigArg!.slice("--userconfig=".length)).not.toBe(globalconfigArg!.slice("--globalconfig=".length));
      expect(inv.args).toContain("--omit=dev");
      expect(inv.args).toContain("--ignore-scripts");
      expect(inv.args).toContain("--no-audit");
      expect(inv.args).toContain("--no-fund");
      const cacheIdx = inv.args.indexOf("--cache");
      expect(cacheIdx).toBeGreaterThanOrEqual(0);
      expect(inv.args[cacheIdx + 1]).toMatch(
        new RegExp(`^${stageDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/npm-cache-(pi|claude)$`),
      );
    }

    // Both --version probes ran with scrubbed NODE_OPTIONS and isolated temporary HOME (not process.env.HOME).
    const probes = fs
      .readFileSync(probeLogPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, string | null>);
    const piProbe = probes.find((p) => p.cli === "pi");
    const claudeProbe = probes.find((p) => p.cli === "claude");
    expect(piProbe?.nodeOptions).toBeNull();
    expect(piProbe?.piOffline).toBe("1");
    expect(piProbe?.home).not.toBe(process.env.HOME);
    expect(fs.existsSync(piProbe!.home!)).toBe(false);
    expect(claudeProbe?.nodeOptions).toBe("");
    expect(claudeProbe?.disableUpdates).toBe("1");
    expect(claudeProbe?.home).not.toBe(process.env.HOME);
    expect(fs.existsSync(claudeProbe!.home!)).toBe(false);

    // 2. Post-snapshot proofScript passes with hostile env scrubbed, and rejects malformed overrides.
    const proof = proofScript(overrides, undefined, { npmTargets, nodeBin: process.execPath }).replace(
      "grep -qx computerd /proc/[0-9]*/comm 2>/dev/null",
      "true",
    );
    expect(spawnSync("bash", ["-c", proof], { env: hostileEnv, encoding: "utf8" }).status).toBe(0);
    expect(() =>
      proofScript([{ kind: "npm", cli: "pi", version: "^1.6.0" }], undefined, {
        npmTargets,
        nodeBin: process.execPath,
      }),
    ).toThrow(/invalid CLI override/);

    // 3. Fail-closed: npm install non-zero failure leaves live /opt/t3flare/pi intact and cleans staging/cache.
    const piPkgBefore = fs.readFileSync(
      path.join(npmTargets.pi.targetDir, "node_modules/@earendil-works/pi-coding-agent/package.json"),
      "utf8",
    );
    fakeNpm.updateBehavior({ failInstall: true });
    const installFail = spawnSync(
      "bash",
      ["-c", cliInstallScript([{ kind: "npm", cli: "pi", version: "1.7.0" }], scriptOpts)],
      { encoding: "utf8" },
    );
    expect(installFail.status).not.toBe(0);
    expect(installFail.stderr).toContain("npm install failed for pi");
    expect(
      fs.readFileSync(
        path.join(npmTargets.pi.targetDir, "node_modules/@earendil-works/pi-coding-agent/package.json"),
        "utf8",
      ),
    ).toBe(piPkgBefore);
    expect(fs.readdirSync(optDir).sort()).toEqual(["claude", "pi"]);
    expect(fs.existsSync(stageDir)).toBe(false);

    // 4. Fail-closed: missing Claude native binary & mismatched SDK version leave previous /opt/t3flare/claude untouched.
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

    // 5. Fail-closed: Pi --version mismatch leaves previous /opt/t3flare/pi untouched.
    fakeNpm.updateBehavior({ piVersion: "1.7.0", piCliOutput: "pi 1.7.0-rc.1" });
    const badPiVer = spawnSync(
      "bash",
      ["-c", cliInstallScript([{ kind: "npm", cli: "pi", version: "1.7.0" }], scriptOpts)],
      { encoding: "utf8" },
    );
    expect(badPiVer.status).not.toBe(0);
    expect(badPiVer.stderr).toContain("pi --version mismatch");
    expect(fs.readdirSync(optDir).sort()).toEqual(["claude", "pi"]);

    // 6. proofScript runtime failure paths: mismatched --version, missing Claude native binary, missing Pi entrypoint.
    const claudeBinPath = path.join(npmTargets.claude.targetDir, npmTargets.claude.nativeBinary);
    fs.writeFileSync(claudeBinPath, "#!/bin/sh\necho '2.1.999 (Claude Code)'\n", { mode: 0o755 });
    expect(spawnSync("bash", ["-c", proof], { encoding: "utf8" }).status).not.toBe(0);
    fs.rmSync(claudeBinPath);
    expect(spawnSync("bash", ["-c", proof], { encoding: "utf8" }).status).not.toBe(0);
    fs.rmSync(path.join(npmTargets.pi.targetDir, npmTargets.pi.entrypoint));
    const piProof = proofScript([overrides[0]!], undefined, { npmTargets, nodeBin: process.execPath }).replace(
      "grep -qx computerd /proc/[0-9]*/comm 2>/dev/null",
      "true",
    );
    expect(spawnSync("bash", ["-c", piProof], { encoding: "utf8" }).status).not.toBe(0);
  });
});

describe("BaseBuild npm staged atomic commit and failure rollback", () => {
  const CLAUDE_OVERRIDE: BuilderCliOverride = {
    kind: "npm",
    cli: "claude",
    version: "2.1.340",
    packageVersion: "0.115.0",
    sdkVersion: "0.3.340",
  };

  it("leaves lastGood untouched on failed npm install or failed proofScript, and promotes atomically on commitCliUpdate", async () => {
    const h = makeBuilderHarness({ imageSetup: "echo setup\n" });

    // Build initial Base snapshot (`snap-1`).
    await h.builder.poke("initial");
    await h.driveToEnd();
    expect(h.builder.record().good?.id).toBe("snap-1");

    // 1. Failed npm cli-install leaves committed `good` (`snap-1`) untouched.
    h.setOutcome({ exitCode: 1, stage: "cli-install", logTail: "npm install failed for claude\n" });
    await h.builder.stageCliUpdate({
      updateId: "upd-claude-install-fail",
      override: CLAUDE_OVERRIDE,
      reason: "CLI update: Claude Code 2.1.331 -> 2.1.340",
    });
    await h.driveToEnd();
    expect((await h.builder.stagedCliStatus("upd-claude-install-fail")).state).toBe("failed");
    expect(h.builder.record().good?.id).toBe("snap-1");

    // 2. Failed proofScript after snapshotting leaves committed `good` (`snap-1`) untouched.
    h.setOutcome({ exitCode: 0, stage: "image-setup", logTail: "", proofPasses: false });
    await h.builder.stageCliUpdate({
      updateId: "upd-claude-proof-fail",
      override: CLAUDE_OVERRIDE,
      reason: "CLI update: Claude Code 2.1.331 -> 2.1.340",
    });
    await h.driveToEnd(12, 120_000);
    expect((await h.builder.stagedCliStatus("upd-claude-proof-fail")).state).toBe("failed");
    expect(h.builder.record().good?.id).toBe("snap-1");

    // 3. Passing staged npm update proves via verify_npm_claude, holds outside `good` until commitCliUpdate.
    h.setOutcome({ exitCode: 0, stage: "image-setup", logTail: "", proofPasses: true });
    await h.builder.stageCliUpdate({
      updateId: "upd-claude-ok",
      override: CLAUDE_OVERRIDE,
      reason: "CLI update: Claude Code 2.1.331 -> 2.1.340",
    });
    expect(h.writtenFiles.get(BUILDER_FILES.cliInstall)).toContain("stage_npm_install 'claude'");
    await h.driveToEnd();

    const ready = await h.builder.stagedCliStatus("upd-claude-ok");
    expect(ready.state).toBe("ready");
    // snap-1 = initial, snap-2 = upd-claude-proof-fail incremental, snap-3 = automatic full-rebuild fallback, snap-4 = upd-claude-ok
    expect(ready.snapshot?.id).toBe("snap-4");
    expect(h.proofCommands.at(-1)).toContain("verify_npm_claude");
    expect(h.builder.record().good?.id).toBe("snap-1");

    const committed = await h.builder.commitCliUpdate("upd-claude-ok");
    expect(committed.good?.id).toBe("snap-4");
    expect(committed.cliOverridesKey).toBe(cliOverridesSignature([CLAUDE_OVERRIDE]));
  });
});
