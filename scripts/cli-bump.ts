// @effect-diagnostics globalDate:off globalConsole:off nodeBuiltinImport:off
// `pnpm run cli-bump --cli pi|codex|claude|opencode|antigravity`: move one CLI agent's pin in the Workspace image to
// its newest version and verify its pin & compatibility manifest (ADR-0037; SPI-1465; #278). `cli-bump.yml` runs it
// for t3's provider-update button.
//
//   pnpm run cli-bump --cli <cli> [--version <v>] [--commit] [--report <file>] [--fail-at <step>]
//
//  1. Resolve the newest version (latest only): npm's `@openai/codex` (its versions are Codex's `rust-v*` releases),
//     `@earendil-works/pi-coding-agent`, `@agentclientprotocol/claude-agent-acp`, `@opencode/cli` (OpenCode 2.x's npm
//     package, whose versions are the `v*` GitHub releases), or Google's official Antigravity
//     `manifests/linux_amd64.json`. The pin already there: unchanged, done.
//  2. Edit the pin:
//     - Codex: the Dockerfile's CODEX_VERSION and CODEX_SHA256 (the musl release tarball, downloaded and hashed here),
//       and clis.ts (with the arm64 tarball's hash, which test:docker builds with on an arm64 host);
//     - OpenCode: the Dockerfile's OPENCODE_VERSION and OPENCODE_SHA256 (the linux-x64 release tarball, downloaded and
//       hashed here), and clis.ts (with the arm64 tarball's hash, which test:docker builds with on an arm64 host);
//     - Antigravity: Google's `manifests/linux_amd64.json` and `manifests/linux_arm64.json` (both tarballs downloaded
//       and SHA-512 verified), the Dockerfile's ANTIGRAVITY_VERSION, ANTIGRAVITY_BUILD, and ANTIGRAVITY_SHA512, and
//       clis.ts (with `sha512Arm64` for test:docker on an arm64 host);
//     - pi: image/cli's package.json and its npm lock;
//     - Claude: image/claude's package.json (the adapter) and its npm lock; the SDK follows the adapter's range, and
//       Claude Code's version is the SDK's npm `claudeCodeVersion`;
//     - all five: apps/sandbox-image/src/clis.ts, checked against t3's compatibility manifest (`cli-compatibility.ts`
//       and `test/cliManifest.test.ts`).
//  3. Report. On any failure the edited files go back; with --commit a passing pin is committed.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import { keptReportJson } from "../apps/environment/scripts/lib/modelEndpointSpec.ts";
import {
  applyCliPin,
  CLI_PIN_FILES,
  defaultPinIo,
  resolveLatestCliVersion,
} from "../apps/environment/scripts/lib/cliPins.ts";
import {
  isUpdatableCli,
  pinVersionOf,
  UPDATABLE_CLIS,
  type UpdatableCli,
} from "../apps/environment/src/updates/pins.ts";
import { CLIS } from "../apps/sandbox-image/src/clis.ts";

const root = path.resolve(import.meta.dirname, "..");
const environment = path.join(root, "apps/environment");
const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const option = (name: string) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : undefined);
const reportFile = option("report") ?? path.join(root, "cli-bump-report.json");
const failAt = option("fail-at");
const cli = option("cli");
// Every pnpm command belongs to this workspace, never t3code's (AGENTS.md).
process.env.NPM_CONFIG_WORKSPACE_DIR = root;

if (!isUpdatableCli(cli)) {
  console.error(
    `usage: pnpm run cli-bump --cli ${UPDATABLE_CLIS.join("|")} [--version <v>] [--commit] [--report <file>]`,
  );
  process.exit(2);
}
const which: UpdatableCli = cli;

interface Step {
  readonly name: string;
  readonly ok: boolean;
  readonly seconds: number;
  readonly detail?: string;
}
const steps: Array<Step> = [];
const DETAIL_CHARS = 4000;

const sh = (command: string, commandArgs: Array<string>, cwd: string, options: { quiet?: boolean } = {}) => {
  const result = spawnSync(command, commandArgs, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, FORCE_COLOR: "0" },
    maxBuffer: 256 * 1024 * 1024,
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  if (!options.quiet) process.stdout.write(output);
  return { ok: result.status === 0, output };
};

const step = async (
  name: string,
  run: () => { ok: boolean; detail?: string } | Promise<{ ok: boolean; detail?: string }>,
): Promise<boolean> => {
  const started = performance.now();
  console.log(`\n== ${name}`);
  let result: { ok: boolean; detail?: string };
  try {
    result = await run();
  } catch (error) {
    result = { ok: false, detail: String(error) };
  }
  if (failAt !== undefined && name.startsWith(failAt))
    result = { ok: false, detail: `forced to fail by --fail-at ${failAt}` };
  const seconds = Math.round((performance.now() - started) / 100) / 10;
  steps.push({
    name,
    ok: result.ok,
    seconds,
    ...(result.detail === undefined ? {} : { detail: result.detail.slice(-DETAIL_CHARS) }),
  });
  console.log(`== ${name}: ${result.ok ? "ok" : "FAILED"} (${seconds} s)`);
  return result.ok;
};

/** The pin now, as the branch names it: Codex's and pi's version, the Claude adapter's. */
const from = pinVersionOf(which, CLIS);
let to: string | undefined = option("version");
let changedTo: Record<string, string> = {};

const finish = (ok: boolean, note?: string): never => {
  const report = {
    ok,
    cli: which,
    gate: "update",
    // The pin as the branch names it, before and after (`from`, `to`).
    from,
    to: to ?? null,
    changed: to !== undefined && to !== from,
    pins: changedTo,
    note: note ?? null,
    at: new Date().toISOString(),
    steps,
  };
  fs.writeFileSync(reportFile, `${keptReportJson(report, process.env)}\n`);
  console.log(
    `\ncli-bump ${ok ? "PASSED" : "FAILED"}: ${which} ${from} → ${to ?? "?"}${note ? ` (${note})` : ""}; report in ${path.relative(root, reportFile)}`,
  );
  for (const s of steps) console.log(`  ${s.ok ? "ok  " : "FAIL"} ${s.name} (${s.seconds} s)`);
  process.exit(ok ? 0 : 1);
};

const rollback = () => {
  console.log("\n== rolling back the CLI pins");
  sh("git", ["checkout", "--", ...CLI_PIN_FILES], root);
};

const resolved = await step(`resolve ${which}'s newest version`, async () => {
  if (to !== undefined) return { ok: true, detail: `given: ${to}` };
  to = await resolveLatestCliVersion(which, defaultPinIo);
  return to === undefined
    ? { ok: false, detail: `no newest version resolved for ${which}` }
    : { ok: true, detail: `${from} → ${to}` };
});
if (!resolved) finish(false);
if (to === from) finish(true, "unchanged: the pin is already the newest version");

const ok =
  (await step(`pin ${which} ${to}`, async () => {
    changedTo = await applyCliPin(root, which, to!);
    return { ok: true, detail: JSON.stringify(changedTo) };
  })) &&
  (await step(`check ${which} against t3code's compatibility manifest`, () => {
    const version = changedTo.version ?? to!;
    const result = sh(process.execPath, ["scripts/cli-compatibility.ts", which, version], environment);
    return { ok: result.ok, detail: result.output };
  })) &&
  (await step("verify the CLI manifest (test/cliManifest.test.ts)", () => {
    const result = sh(
      "pnpm",
      ["--filter", "@t3flare/environment", "exec", "vitest", "run", "test/cliManifest.test.ts"],
      root,
    );
    return { ok: result.ok, detail: result.output };
  }));

if (!ok) {
  rollback();
  finish(false, "pin unchanged");
}

if (flag("commit")) {
  await step("commit the new pin", () => {
    const add = sh("git", ["add", ...CLI_PIN_FILES], root);
    const commit = sh(
      "git",
      ["commit", "--quiet", "-m", `chore: bump ${which} to ${to}`, "-m", "Proven by the update gate."],
      root,
    );
    return { ok: add.ok && commit.ok, detail: commit.output };
  });
}
finish(true);
