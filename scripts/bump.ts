// @effect-diagnostics globalDate:off globalConsole:off nodeBuiltinImport:off
// `pnpm run bump`: move t3code to the newest tag on the Deployment's t3 track and verify it with the check suite
// (ADR-0017, ADR-0037, ADR-0041). The track is the T3FLARE_T3_TRACK Deployment setting: `stable` (`v<x.y.z>`) or
// `nightly`.
//
//   pnpm run bump [--tag <tag>] [--skip-if-current] [--commit] [--report <file>]
//                 [--gate full|update]   gate label recorded in the report (ADR-0037; default full)
//                 [--fail-at <step>]     fail the step whose name starts so, to prove the rollback
//
//  1. Find the newest tag on the track on t3code's origin (or take --tag).
//  2. Move the submodule to it, only forward: its commit must descend from the pin's, so t3's migrations never go back
//     (after a switch to stable, the bump waits for a stable that contains the nightly pin).
//  3. Regenerate the workspace and the lock from t3's pnpm-workspace.yaml and pnpm-lock.yaml (scripts/relock.ts), and
//     check that t3's importers install exactly what t3's lock installs, with a single `effect` (ADR-0030).
//  4. `pnpm run check`, the whole of it: every Patch applies (`git apply --check`), typecheck, lint, tests. The upstream
//     fingerprint test only reports here (SPI-1011): its own step records the t3 code we restate that changed since its
//     last review (`upstreamFingerprint` in the report, the commit message and the PR's body). It never fails the bump;
//     the land check holds such a pin for a person (ADR-0037's SPI-1011 refinement).
//  5. Report. On any failure the submodule and PINNED_FILES go back to the last good pin and a frozen install
//     restores node_modules, so the pin is unchanged (the report's `rollback` says whether that worked); on success
//     they stay (and are committed with --commit).
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import { DETERMINISTIC_STEPS, findingSummary, HELD_BUMP_STEPS } from "../apps/environment/scripts/lib/land.ts";
import { keptReportJson } from "../apps/environment/scripts/lib/modelEndpointSpec.ts";
import {
  type Finding,
  REPORT_ONLY,
  REPORT_ONLY_ENV,
} from "../apps/environment/scripts/lib/upstreamFingerprintFixture.ts";
import { T3_ERRORS_COUNT } from "../apps/environment/scripts/lib/typecheckFilter.ts";
import { t3ServerVersion, t3TrackSetting } from "../apps/environment/serverVersion.ts";
import { newestOnTrack, PINNED_FILES, type T3Track } from "../apps/environment/src/updates/pins.ts";
import { checkDetail, LONG_DETAIL_CHARS } from "./lib/checkDetail.ts";

const root = path.resolve(import.meta.dirname, "..");
const t3 = path.join(root, "t3code");
const environment = path.join(root, "apps/environment");
const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const option = (name: string) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : undefined);
const reportFile = option("report") ?? path.join(root, "bump-report.json");
const failAt = option("fail-at");
const gate = option("gate") ?? "full";
if (gate !== "full" && gate !== "update") {
  console.error(`bump: --gate is full or update, not ${gate}`);
  process.exit(2);
}
let track: T3Track;
try {
  track = t3TrackSetting();
} catch (error) {
  console.error(`bump: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(2);
}
// Every pnpm command belongs to this workspace, never t3code's (AGENTS.md; review M3).
process.env.NPM_CONFIG_WORKSPACE_DIR = root;

interface Step {
  readonly name: string;
  readonly ok: boolean;
  readonly seconds: number;
  readonly detail?: string;
}

const steps: Array<Step> = [];
/** The tail of a failed step's output the report keeps. */
const DETAIL_CHARS = 4000;

const sh = (
  command: string,
  commandArgs: Array<string>,
  cwd: string,
  options: { quiet?: boolean; env?: Record<string, string> } = {},
) => {
  const result = spawnSync(command, commandArgs, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, FORCE_COLOR: "0", ...options.env },
    maxBuffer: 256 * 1024 * 1024,
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  if (!options.quiet) process.stdout.write(output);
  return { ok: result.status === 0, output, stdout: result.stdout ?? "" };
};

const step = (name: string, run: () => { ok: boolean; detail?: string }, detailChars = DETAIL_CHARS): boolean => {
  const started = performance.now();
  console.log(`\n== ${name}`);
  let result: { ok: boolean; detail?: string };
  try {
    result = run();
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
    ...(result.detail === undefined ? {} : { detail: result.detail.slice(-detailChars) }),
  });
  console.log(`== ${name}: ${result.ok ? "ok" : "FAILED"} (${seconds} s)`);
  return result.ok;
};

let lockLine: string | undefined;
/** The descriptor flags the new pin has and `capabilities.ts` does not classify: stripped until classified (U4). */
let unclassifiedCapabilities: Array<string> | undefined;
/** The upstream fingerprint's findings (SPI-1011, fragility T2): t3 code we restate that changed since its review. */
let upstreamFingerprint: Array<Finding> | undefined;
/** Type errors in t3's own files the typecheck passed over (U10): not ours to fix, but a new one is worth a look. */
let t3TypeErrors: number | undefined;
let rollbackResult: { ok: boolean; t3code: string; pinnedFiles: string; install: string } | undefined;
/** The pin, named by its tag on the track as the Server version is (a stable's commit carries a nightly tag too), else by its commit. */
const from = t3ServerVersion(track, t3).tag ?? sh("git", ["rev-parse", "HEAD"], t3, { quiet: true }).output.trim();
const fromCommit = sh("git", ["rev-parse", "HEAD"], t3, { quiet: true }).output.trim();
/** The commit of t3flare this run tested: the plan job skips an hourly retry of a failure nothing has changed since. */
const base = sh("git", ["rev-parse", "HEAD"], root, { quiet: true }).output.trim();

let to: string | undefined;
step(`find the newest ${track} tag`, () => {
  if (process.env.T3FLARE_BUMP_TAGS_FRESH !== "1") {
    const fetched = sh("git", ["fetch", "--tags", "--force", "--quiet", "origin"], t3, { quiet: true });
    if (!fetched.ok) return { ok: false, detail: fetched.output };
  }
  to =
    option("tag") ??
    newestOnTrack(
      sh("git", ["tag", "-l", "v*"], t3, { quiet: true })
        .stdout.split("\n")
        .map((t) => t.trim()),
      track,
    );
  return to === undefined
    ? { ok: false, detail: `no tag on the ${track} track` }
    : { ok: true, detail: `${from} → ${to}` };
});

const finish = (ok: boolean, note?: string) => {
  const report = {
    ok,
    gate,
    base,
    from,
    to: to ?? null,
    changed: to !== undefined && toCommit !== fromCommit,
    note: note ?? null,
    at: new Date().toISOString(),
    steps,
    lock: lockLine ?? null,
    unclassifiedCapabilities: unclassifiedCapabilities ?? null,
    upstreamFingerprint: upstreamFingerprint ?? null,
    t3TypeErrors: t3TypeErrors ?? 0,
    rollback: rollbackResult ?? null,
  };
  // SPI-1175: the report is an artifact; scrub any secrets that happen to be in the environment.
  fs.writeFileSync(reportFile, `${keptReportJson(report, process.env)}\n`);
  console.log(
    `\nbump ${ok ? "PASSED" : "FAILED"}: ${from} → ${to ?? "?"}${note ? ` (${note})` : ""}; report in ${path.relative(root, reportFile)}`,
  );
  for (const s of steps) console.log(`  ${s.ok ? "ok  " : "FAIL"} ${s.name} (${s.seconds} s)`);
  process.exit(ok ? 0 : 1);
};

if (to === undefined) finish(false);
/** The commit the target tag names: a pin moves when the commit does, whichever track's tag names it. */
const toCommit = sh("git", ["rev-parse", "--verify", "--quiet", `${to!}^{commit}`], t3, { quiet: true }).stdout.trim();
const moves = toCommit !== fromCommit;
if (!moves && flag("skip-if-current")) {
  console.log(`t3code is already at the newest ${track} tag, ${to}`);
  finish(true, `already at the newest ${track} tag; nothing changed`);
}

const rollback = () => {
  console.log(`\n== rolling back to ${from}`);
  sh("git", ["checkout", "--quiet", fromCommit], t3);
  sh("git", ["checkout", "--", ...PINNED_FILES], root);
  // The last good pin's lock, as committed: a frozen install must take it as is.
  const install = sh("pnpm", ["install", "--frozen-lockfile"], root, { quiet: true });
  const t3Status = sh("git", ["status", "--porcelain"], t3, { quiet: true }).output.trim();
  const t3Head = sh("git", ["rev-parse", "HEAD"], t3, { quiet: true }).output.trim();
  const pinned = sh("git", ["status", "--porcelain", "--", ...PINNED_FILES], root, { quiet: true }).output.trim();
  rollbackResult = {
    ok: install.ok && t3Status === "" && t3Head === fromCommit && pinned === "",
    t3code:
      t3Head === fromCommit && t3Status === ""
        ? `clean at ${from}`
        : `at ${t3Head}, ${t3Status === "" ? "clean" : "dirty"}`,
    pinnedFiles: pinned === "" ? "unchanged" : pinned,
    install: install.ok ? "frozen install passed" : install.output.slice(-2000),
  };
  console.log(`== rollback ${rollbackResult.ok ? "ok" : "FAILED"}: ${JSON.stringify(rollbackResult)}`);
};

const ok =
  step(`${DETERMINISTIC_STEPS.move} ${to}`, () => {
    // Only forward (ADR-0041): t3's migrations never go back, and a tag newer by version need not contain the pin (a
    // stable promotes an older nightly than a nightly pin may be). The plan's retry stop covers a refusal here.
    const forward = sh("git", ["merge-base", "--is-ancestor", fromCommit, `${to!}^{commit}`], t3, { quiet: true });
    if (!forward.ok)
      return {
        ok: false,
        detail: `${to} does not contain the pin ${from} (${fromCommit}): t3code moves only forward\n${forward.output}`,
      };
    const result = sh("git", ["checkout", "--quiet", to!], t3);
    return { ok: result.ok, detail: result.output };
  }) &&
  // gen-workspace, seed-lock, `pnpm install --no-frozen-lockfile` (CI defaults to frozen; review H3). An unused or
  // unappliable patch fails here now (U20, T9).
  step("regenerate the workspace and install", () => {
    const result = sh(process.execPath, ["scripts/relock.ts"], root);
    return { ok: result.ok, detail: result.output };
  }) &&
  step(DETERMINISTIC_STEPS.lock, () => {
    const result = sh(process.execPath, ["scripts/verify-lock.ts"], root);
    lockLine = result.output.split("\n").find((line) => line.startsWith("{"));
    return { ok: result.ok, detail: result.output };
  }) &&
  // The whole check, as prod's deploy runs it (D9; closes U27): the patches apply, typecheck, lint, tests.
  step(
    DETERMINISTIC_STEPS.check,
    () => {
      const result = sh("pnpm", ["run", "check"], root, { env: { [REPORT_ONLY_ENV]: REPORT_ONLY } });
      const t3Errors = T3_ERRORS_COUNT.exec(result.output)?.[1];
      if (t3Errors !== undefined) t3TypeErrors = Number(t3Errors);
      // A failure's tail is vp's per-task summary, so its detail leads with the first errors (SPI-1293); a pass keeps
      // the short tail every step keeps.
      return {
        ok: result.ok,
        detail: result.ok ? result.output.slice(-DETAIL_CHARS) : checkDetail(result.output, LONG_DETAIL_CHARS),
      };
    },
    LONG_DETAIL_CHARS,
  ) &&
  // Never fails the bump: a new flag is stripped until classified (U4). The report and the PR name each one.
  step("capability flags not yet classified (stripped until they are)", () => {
    const result = sh(process.execPath, ["scripts/capabilities-unclassified.ts"], environment, { quiet: true });
    try {
      const parsed: unknown = JSON.parse(result.output.trim().split("\n").at(-1) ?? "");
      if (Array.isArray(parsed) && parsed.every((key) => typeof key === "string")) unclassifiedCapabilities = parsed;
    } catch {
      // Unread: the report says null, and the bump goes on.
    }
    return {
      ok: true,
      detail:
        unclassifiedCapabilities === undefined
          ? `unread: ${result.output.slice(-1000)}`
          : JSON.stringify(unclassifiedCapabilities),
    };
  }) &&
  // Never fails the bump: a change holds the pin for a person at the land check (SPI-1011). The report and the PR name
  // each finding with our file to review.
  step("t3 code we restate, changed since its last review (holds the land for a person)", () => {
    const result = sh(process.execPath, ["scripts/upstream-fingerprint.ts", "--json"], environment, { quiet: true });
    try {
      const parsed: unknown = JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "");
      if (Array.isArray(parsed)) upstreamFingerprint = parsed as Array<Finding>;
    } catch {
      // Unread: the report says null, and the bump goes on; the land check still compares the files.
    }
    return {
      ok: true,
      detail:
        upstreamFingerprint === undefined
          ? `unread: ${result.output.slice(-1000)}`
          : JSON.stringify(upstreamFingerprint),
    };
  });

if (!ok) {
  rollback();
  finish(false, "pin unchanged");
}

if (flag("commit") && moves) {
  step("commit the new pin", () => {
    const add = sh("git", ["add", "t3code", ...PINNED_FILES], root);
    const notes = [
      `Proven by the ${gate} gate (pnpm run check).`,
      ...(unclassifiedCapabilities !== undefined && unclassifiedCapabilities.length > 0
        ? [
            `Capability flags stripped until classified in apps/environment/src/t3/capabilities.ts: ${unclassifiedCapabilities.join(", ")}.`,
          ]
        : []),
      ...(upstreamFingerprint !== undefined && upstreamFingerprint.length > 0
        ? [
            [
              "t3 files the upstream fingerprint watches changed since its last review, so this pin does not land by itself (fragility T2)",
              upstreamFingerprint.flatMap((finding) => findingSummary(finding) ?? []).join("; "),
            ]
              .filter((part) => part.length > 0)
              .join(": ") + `. To land it: ${HELD_BUMP_STEPS} (ADR-0037's SPI-1011 refinement).`,
          ]
        : []),
      ...(t3TypeErrors !== undefined && t3TypeErrors > 0
        ? [`The typecheck passed over ${t3TypeErrors} type error(s) in t3's own files (fragility U10).`]
        : []),
    ];
    const commit = sh(
      "git",
      ["commit", "--quiet", "-m", `chore: bump t3code to ${to}`, ...notes.flatMap((note) => ["-m", note])],
      root,
    );
    return { ok: add.ok && commit.ok, detail: commit.output };
  });
}
finish(true, !moves ? `already at the newest ${track} tag; re-proved through the check` : undefined);
