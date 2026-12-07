// @effect-diagnostics nodeBuiltinImport:off effectFnOpportunity:off
// Patch 0010 (SPI-1375): proves against real patched `t3code/apps/server/src/vcs/GitVcsDriverCore.ts` and real git
// that t3's git output arrives as its head under t3's cap (never computer's silent tail), respects truncation markers
// and rewrite slack, and fails closed when a cut answer comes back shorter than the cap.
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { fromWorkspaceText, GIT_HEAD_SLACK_BYTES } from "@t3flare/workspace-client";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ServerConfig from "t3/src/config.ts";
import * as CheckoutCloner from "t3/src/vcs/CheckoutCloner.ts";
import * as GitVcsDriver from "t3/src/vcs/GitVcsDriver.ts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { gitAnswerOf, gitExecOf, gitOutcome } from "../../agents/src/workspace/gitOutput.ts";
import { computerExec } from "../../agents/test/computerExec.fixture.ts";
import { bindEnvironmentServices, type EnvironmentServices } from "../src/agents/bindings.ts";
import { GIT_OUTPUT_CAP_ENV } from "../src/agents/gitRoutes.ts";
import * as ProcessRouter from "../src/agents/processRouter.ts";
import type { WorkspaceRecord } from "../src/agents/workspaces.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const T3 = path.resolve(here, "../../../t3code");
const VCS = path.join(T3, "apps/server/src/vcs");
const PATCHES = ["0008-git-errors-keep-t3flares-reason.patch", "0010-git-output-cap-reaches-the-router.patch"].map(
  (name) => path.resolve(here, "../../../patches", name),
);
const SOURCE = "apps/server/src/vcs/GitVcsDriverCore.ts";
const REPO_ROOT = "/workspace/repo";
const CWD = "/w/t3flare";

type MakeCore = () => Effect.Effect<GitVcsDriver.GitVcsDriver["Service"], never, never>;
let patchedCore: MakeCore;
let work: string;
let root: string;
afterAll(() => {
  if (work !== undefined) fs.rmSync(work, { recursive: true, force: true });
  if (root !== undefined) fs.rmSync(root, { recursive: true, force: true });
});

beforeAll(async () => {
  fs.mkdirSync(path.resolve(here, "../dist"), { recursive: true });
  work = fs.mkdtempSync(path.resolve(here, "../dist/patch-0010-"));
  root = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "t3flare-git-output-")));
  fs.mkdirSync(path.join(work, path.dirname(SOURCE)), { recursive: true });
  fs.copyFileSync(path.join(T3, SOURCE), path.join(work, SOURCE));
  execFileSync("git", ["init", "-q", work]);
  for (const patch of PATCHES) {
    const applied = spawnSync("git", ["apply", "--whitespace=nowarn", patch], { cwd: work, encoding: "utf8" });
    expect(applied.stderr).toBe("");
    expect(applied.status).toBe(0);
  }
  const file = path.join(work, SOURCE);
  const text = fs
    .readFileSync(file, "utf8")
    .replace(
      /from "(\.\.?\/[^"]+)"/g,
      (_, specifier: string) => `from ${JSON.stringify(path.resolve(VCS, specifier))}`,
    );
  fs.writeFileSync(file, text);
  expect(text).toContain(`${GIT_OUTPUT_CAP_ENV}: String(maxOutputBytes)`);
  patchedCore = ((await import(/* @vite-ignore */ file)) as { makeGitVcsDriverCore: MakeCore }).makeGitVcsDriverCore;
});

const ENV = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};
const git = (cwd: string, args: ReadonlyArray<string>) =>
  execFileSync("git", args, { cwd, env: { ...process.env, ...ENV }, maxBuffer: 256 * 1024 * 1024 }).toString("utf8");

const BIG = Array.from({ length: 30_000 }, (_, at) => `line ${at + 1}\n`).join("");
const PATHS = Array.from({ length: 20_000 }, (_, at) => `${REPO_ROOT}/src/f${at}.ts\n`).join("");

const project = () => {
  const dir = path.join(root, "t3flare");
  if (fs.existsSync(dir)) return dir;
  git(root, ["init", "-q", "-b", "main", dir]);
  fs.writeFileSync(path.join(dir, "big.txt"), BIG);
  fs.writeFileSync(path.join(dir, "paths.txt"), PATHS);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "one"]);
  return dir;
};

const workspace = (
  options: {
    readonly whole?: boolean;
    readonly patch?: (answer: ReturnType<typeof gitAnswerOf>) => ReturnType<typeof gitAnswerOf>;
  } = {},
) => {
  const dir = project();
  const inDir = (word: string) => word.replaceAll(REPO_ROOT, dir);
  const runs: Array<number | undefined> = [];
  const stub = {
    git: async (run: {
      argv: ReadonlyArray<string>;
      cwd: string;
      env?: Record<string, string>;
      stdin?: string;
      maxOutputBytes?: number;
    }) => {
      runs.push(run.maxOutputBytes);
      const exec = gitExecOf({
        argv: run.argv.map(inDir),
        ...(run.maxOutputBytes === undefined ? {} : { maxOutputBytes: run.maxOutputBytes }),
      });
      const result = computerExec({
        ...exec,
        wholeOutput: options.whole ?? exec.wholeOutput,
        cwd: inDir(run.cwd),
        env: {
          ...ENV,
          ...Object.fromEntries(Object.entries(run.env ?? {}).map(([key, value]) => [key, inDir(value)])),
        },
        ...(run.stdin === undefined ? {} : { stdin: run.stdin }),
      });
      const outcome = gitOutcome(result, run.maxOutputBytes);
      if (!outcome.ok) return { ran: false, reason: "container_refused", detail: outcome.detail };
      const back = (text: string) => text.replaceAll(dir, REPO_ROOT);
      const answer = (options.patch ?? ((same) => same))(gitAnswerOf(outcome.answer));
      return { ran: true, ...answer, stdout: back(answer.stdout), stderr: back(answer.stderr), ms: 0 };
    },
  };
  const record = { id: "t3flare", kind: "project", state: "ready", name: "t3flare" } as unknown as WorkspaceRecord;
  bindEnvironmentServices({
    processes: { environmentEpoch: 1 },
    workspaces: {
      resolve: (id: string) => (id === "t3flare" ? record : undefined),
      get: () => record,
      list: () => [record],
    },
    github: () => ({ live: () => [], mint: () => Promise.reject(new Error("no GitHub in this test")) }),
    agents: { WORKSPACES: { idFromName: (name: string) => name, get: () => stub } },
  } as unknown as EnvironmentServices);
  return { runs };
};

const workspacePathsExist = Layer.effect(
  FileSystem.FileSystem,
  Effect.gen(function* () {
    const local = yield* FileSystem.FileSystem;
    return FileSystem.FileSystem.of({
      ...local,
      exists: (at: string) => (/^\/w\/[^/]+$/.test(at) ? Effect.succeed(true) : local.exists(at)),
    });
  }),
);

const driver = <A>(
  use: (git: GitVcsDriver.GitVcsDriver["Service"]) => Effect.Effect<A, { readonly message: string }>,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* Effect.result(use(yield* GitVcsDriver.GitVcsDriver));
    }).pipe(
      Effect.provide(
        Layer.effect(
          GitVcsDriver.GitVcsDriver,
          Effect.map(patchedCore(), (core) => GitVcsDriver.GitVcsDriver.of(core)),
        ).pipe(
          Layer.provide(CheckoutCloner.layer),
          Layer.provideMerge(ServerConfig.layerTest(root, { prefix: "t3flare-git-output-config-" })),
          Layer.provideMerge(ProcessRouter.layer),
          Layer.provideMerge(workspacePathsExist),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
      Effect.scoped,
    ),
  );

const show =
  (file: string, options: { readonly maxOutputBytes?: number; readonly appendTruncationMarker?: boolean }) =>
  (git: GitVcsDriver.GitVcsDriver["Service"]) =>
    git.execute({ operation: "Test.show", cwd: CWD, args: ["show", `main:${file}`], ...options });

const ok = <A>(result: { readonly _tag: "Success"; readonly success: A } | { readonly _tag: "Failure" }): A => {
  if (result._tag !== "Success") throw new Error(`expected a success: ${JSON.stringify(result)}`);
  return result.success;
};

describe("Patch 0010: t3's git output is its head under t3's own cap (SPI-1375)", { timeout: 120_000 }, () => {
  it("delivers whole output under t3's cap (catching tailed default window), enforces truncation/failure, rewrite slack, and short-cut refusal", async () => {
    const { runs } = workspace();
    expect(ok(await driver(show("big.txt", {}))).stdout).toBe(BIG);
    expect(runs).toEqual([1_000_000]);

    workspace({ whole: false });
    const tailed = ok(await driver(show("big.txt", {})));
    expect(tailed.stdout).not.toBe(BIG);
    expect(BIG.endsWith(tailed.stdout)).toBe(true);

    workspace();
    const marked = ok(await driver(show("big.txt", { maxOutputBytes: 10_000, appendTruncationMarker: true })));
    expect(marked.stdout).toBe(BIG.slice(0, 10_000));
    expect(marked.stdoutTruncated).toBe(true);

    const exceeded = await driver(show("big.txt", { maxOutputBytes: 10_000 }));
    expect(exceeded._tag === "Failure" && exceeded.failure.message).toContain("Git output exceeded 10000 bytes");

    const rewritten = ok(await driver(show("paths.txt", { maxOutputBytes: 10_000, appendTruncationMarker: true })));
    expect(rewritten.stdout).toBe(fromWorkspaceText("t3flare", PATHS).slice(0, 10_000));
    expect(rewritten.stdoutTruncated).toBe(true);
    expect(PATHS.length).toBeGreaterThan(10_000 + GIT_HEAD_SLACK_BYTES);

    workspace({ patch: (answer) => ({ ...answer, stdout: answer.stdout.slice(0, 5_000) }) });
    const shortCut = await driver(show("big.txt", { maxOutputBytes: 10_000, appendTruncationMarker: true }));
    expect(shortCut._tag === "Failure" && shortCut.failure.message).toContain("t3 cannot tell it was cut");
  });
});
