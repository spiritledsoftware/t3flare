// @effect-diagnostics globalConsole:off nodeBuiltinImport:off
// `pnpm run check`'s run of vp's `check:all` (ADR-0030's SPI-1346 refinement), plus `--changed [base-ref]`
// (`pnpm run check:changed`) for fast local targeted verification.
//
// Full mode (`node scripts/check.ts [target]`): runs `target` (default `check:all`), forwards vp's output unchanged as
// it arrives, and exits with vp's code. When the check fails it then asks vp for its last run's details and ends the
// output with a block naming the task that failed, and the tasks vp stopped as stopped (lib/checkFailure.ts), so a log
// cut short still has them.
//
// Changed mode (`node scripts/check.ts --changed [base-ref]`): maps changed files against `<base-ref>` (default
// `origin/main`) plus unstaged/untracked files to the minimal safe subset of `check:all` tasks and runs `vp fmt --check`
// only on changed files. Root config edits fall back to `check:all`.
//
// Plain node, no dependencies, like workspace-guard.ts; vp is on `PATH` under pnpm. The environment passes through to
// vp and its tasks, with each Vitest run's workers capped (SPI-1400).
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { parseCheckArgs, planChangedCheck } from "./lib/changedTasks.ts";
import { resolveConcurrencyLimit } from "./lib/checkConcurrency.ts";
import { failureReport, type LastDetails } from "./lib/checkFailure.ts";

/**
 * The most of `vp run --last-details` read back. Its summary is about 300 bytes a task (13 KB for the 45 tasks in
 * lib/fixtures/check-run-test.details.txt), so this is room for far more tasks than `check:all` has; past it the read
 * fails with ENOBUFS and the block says the details could not be read.
 */
const LAST_DETAILS_MAX_BYTES = 64 * 1024 * 1024;

/**
 * The most worker processes each of the check's Vitest runs starts, as Vitest's own `VITEST_MAX_WORKERS`, which
 * overrides every package's config; one already in the environment wins. The check starts thirteen Vitest runs at once
 * (splitting `node` and `workerd` projects for `@t3flare/environment` and `@t3flare/agents`, now that `isolate: false`
 * on the Node projects and trimmed workerd fixtures keep SQLite compaction well under timeout) beside the typechecks
 * and lints, and each would otherwise size its own pool to the machine's cores less one. 2 bounds the test processes a
 * full check starts to about 13 runs × 2; a machine can set another with `VITEST_MAX_WORKERS`. Tests run alone keep
 * Vitest's default.
 */
const CHECK_TEST_WORKERS = 2;

/**
 * Maximum concurrent tasks for `vp run` and the `--changed` worker pool. Bounded by CPU count (clamped to `[2, 16]`)
 * so 4-vCPU CI runners do not oversubscribe heavy typechecks, lints, and `workerd` SQLite suites past timeout;
 * `CHECK_CONCURRENCY` overrides this when set to a positive integer.
 */
const CONCURRENCY_LIMIT = resolveConcurrencyLimit(os.availableParallelism(), process.env.CHECK_CONCURRENCY);

const checkEnv = (): NodeJS.ProcessEnv => ({
  ...process.env,
  VITEST_MAX_WORKERS: process.env.VITEST_MAX_WORKERS ?? String(CHECK_TEST_WORKERS),
});

const runCheckTarget = (target = "check:all") => {
  const child = spawn("vp", ["run", "--log", "grouped", "--concurrency-limit", String(CONCURRENCY_LIMIT), target], {
    stdio: ["inherit", "pipe", "pipe"],
    env: checkEnv(),
  });
  const output: Array<Buffer> = [];
  child.stdout.on("data", (chunk: Buffer) => {
    output.push(chunk);
    process.stdout.write(chunk);
  });
  child.stderr.on("data", (chunk: Buffer) => {
    output.push(chunk);
    process.stderr.write(chunk);
  });
  // Exits by `process.exitCode`, not `process.exit()`, which could drop output still queued for a pipe.
  child.on("error", (error) => {
    console.error(`check: could not run vp: ${String(error)}`);
    process.exitCode = 1;
  });
  child.on("close", (code, signal) => {
    if (code === 0) return;
    if (code === null) {
      // Node passes `close` a null code only with the signal that ended vp.
      console.error(`check: vp was stopped by ${signal}`);
      process.exitCode = 128 + os.constants.signals[signal!];
      return;
    }
    const details = spawnSync("vp", ["run", "--last-details"], { encoding: "utf8", maxBuffer: LAST_DETAILS_MAX_BYTES });
    const lastDetails: LastDetails =
      details.error === undefined ? `${details.stdout}${details.stderr}` : { unreadable: String(details.error) };
    console.error(`\n${failureReport(Buffer.concat(output).toString("utf8"), lastDetails, code)}`);
    process.exitCode = code;
  });
};

interface TargetedJob {
  readonly label: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}

interface TargetedResult {
  readonly label: string;
  readonly code: number;
  readonly durationMs: number;
}

const runJob = (job: TargetedJob, root: string, env: NodeJS.ProcessEnv): Promise<TargetedResult> =>
  new Promise((resolve) => {
    const startedAt = performance.now();
    const child = spawn(job.command, job.args, { cwd: root, stdio: ["ignore", "pipe", "pipe"], env });
    const chunks: Array<Buffer> = [];
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("error", (error) => {
      const durationMs = performance.now() - startedAt;
      console.error(`[${job.label}] failed to start: ${String(error)}`);
      resolve({ label: job.label, code: 1, durationMs });
    });
    child.on("close", (code, signal) => {
      const durationMs = performance.now() - startedAt;
      const exitCode = code ?? 128 + os.constants.signals[signal!];
      const status = exitCode === 0 ? "✓" : `✗ (exit ${exitCode})`;
      const header = `\n=== ${job.label} ${status} (${(durationMs / 1000).toFixed(1)}s) ===\n`;
      const body = Buffer.concat(chunks).toString("utf8");
      if (exitCode === 0) {
        process.stdout.write(header);
        if (body.length > 0) process.stdout.write(body.endsWith("\n") ? body : `${body}\n`);
      } else {
        process.stderr.write(header);
        if (body.length > 0) process.stderr.write(body.endsWith("\n") ? body : `${body}\n`);
      }
      resolve({ label: job.label, code: exitCode, durationMs });
    });
  });

const runTargetedJobs = async (jobs: ReadonlyArray<TargetedJob>, root: string) => {
  const env = checkEnv();
  const queue = [...jobs];
  const results: Array<TargetedResult> = [];
  const workers = Array.from({ length: Math.min(CONCURRENCY_LIMIT, jobs.length) }, async () => {
    while (queue.length > 0) {
      const job = queue.shift()!;
      results.push(await runJob(job, root, env));
    }
  });
  await Promise.all(workers);

  const failed = results.filter((r) => r.code !== 0);
  if (failed.length > 0) {
    console.error(
      `\ncheck:changed FAILED (${failed.length}/${results.length} failed): ${failed.map((f) => `${f.label} (exit ${f.code})`).join(", ")}`,
    );
    process.exitCode = failed[0]!.code;
    return;
  }
  console.log(`\ncheck:changed passed (${results.length} task${results.length === 1 ? "" : "s"})`);
};

const cli = parseCheckArgs(process.argv.slice(2));
if (!cli.changed) {
  runCheckTarget(cli.target);
} else {
  const root = path.resolve(import.meta.dirname, "..");
  let plan;
  try {
    plan = planChangedCheck(root, cli.baseRef);
  } catch (error) {
    console.error(`check:changed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    plan = undefined;
  }
  if (plan !== undefined) {
    console.log(`check:changed: base=${plan.baseRef}, changed=${plan.changedFiles.length} file(s)`);
    if (plan.mode === "empty") {
      console.log("check:changed: no changed files; nothing to run");
    } else if (plan.mode === "full") {
      console.log(`check:changed: ${plan.reason} — falling back to check:all`);
      if (!cli.dryRun) runCheckTarget("check:all");
    } else {
      const existingFmtFiles = plan.fmtFiles.filter((file) => {
        try {
          return fs.lstatSync(path.join(root, file)).isFile();
        } catch {
          return false;
        }
      });
      const selectedLabels = [
        ...plan.tasks,
        ...(existingFmtFiles.length > 0 ? [`fmt (${existingFmtFiles.length} file(s))`] : []),
      ];
      console.log(`check:changed: selected (${selectedLabels.length}): ${selectedLabels.join(", ") || "(none)"}`);
      console.log(`check:changed: skipped (${plan.skippedTasks.length}): ${plan.skippedTasks.join(", ") || "(none)"}`);

      const jobs: Array<TargetedJob> = [
        ...plan.tasks.map((task) => ({ label: task, command: "vp", args: ["run", "--log", "grouped", task] })),
        ...(existingFmtFiles.length > 0
          ? [
              {
                label: `vp fmt --check (${existingFmtFiles.length} file(s))`,
                command: "vp",
                args: ["fmt", "--check", "--no-error-on-unmatched-pattern", ...existingFmtFiles],
              },
            ]
          : []),
      ];

      if (jobs.length === 0) {
        console.log("check:changed: no matching check tasks for changed files; nothing to run");
      } else if (!cli.dryRun) {
        await runTargetedJobs(jobs, root);
      }
    }
  }
}
