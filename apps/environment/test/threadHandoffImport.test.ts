// @effect-diagnostics nodeBuiltinImport:off
// End-to-end thread handoff import into a Cloud Environment project: packs real handoff bundles with t3's
// `HandoffGit.pack`, stores them in the Environment DO's State directory as uploaded attachments, and runs
// `layerCloudHandoffGit` through t3flare's real `ProcessRouter` and `RoutingFileSystem` against real git repos
// backed by WorkspaceDO's passive/stale read rules and worktree scripts.
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as nodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as HandoffGit from "t3/src/peer/handoff/HandoffGit.ts";
import * as VcsProcess from "t3/src/vcs/VcsProcess.ts";
import { HARNESS_ROOT, REPO_ROOT } from "@t3flare/workspace-client";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { repoFacts, withinGuard } from "../../agents/src/workspace/gitRepo.ts";
import { staleRead } from "../../agents/src/workspace/staleReads.ts";
import {
  parseBundleAnswer,
  parseTips,
  worktreeBundleScript,
  worktreeCloneScript,
  worktreeFinishScript,
} from "../../agents/src/workspace/worktreeScripts.ts";
import { bindEnvironmentServices, type EnvironmentServices } from "../src/agents/bindings.ts";
import * as ProcessRouter from "../src/agents/processRouter.ts";
import { workspaceRegistry } from "../src/agents/workspaces.ts";
import * as DoServices from "../src/platform/services.ts";
import * as StateStore from "../src/platform/stateStore.ts";
import { layerCloudHandoffGit } from "../src/t3/handoffGit.ts";
import { nodeSqlStorage, nodeTransaction } from "./nodeSqlStorage.ts";

const root = fs.realpathSync(fs.mkdtempSync(nodePath.join(tmpdir(), "t3flare-handoff-import-")));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const GIT_ENV: Record<string, string> = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

const runGit = (cwd: string, args: ReadonlyArray<string>, env?: Record<string, string>, stdin?: string) => {
  try {
    return {
      exitCode: 0,
      stdout: execFileSync("git", args, {
        cwd,
        env: { ...GIT_ENV, ...env },
        input: stdin,
        stdio: ["pipe", "pipe", "pipe"],
      }).toString("utf8"),
      stderr: "",
    };
  } catch (error) {
    const failed = error as { status?: number; stdout?: Buffer; stderr?: Buffer };
    return {
      exitCode: failed.status ?? 1,
      stdout: failed.stdout?.toString("utf8") ?? "",
      stderr: failed.stderr?.toString("utf8") ?? "",
    };
  }
};

const runBash = (cwd: string, script: string) => {
  const result = spawnSync("bash", ["-c", script], { cwd, encoding: "utf8", env: GIT_ENV });
  return { exitCode: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
};

interface FakeWorkspace {
  readonly id: string;
  readonly rootDir: string;
  readonly repoDir: string;
  readonly harnessDir: string;
  running: boolean;
  readonly answers: Map<string, { exitCode: number; stdout: string; stderr: string }>;
}

const makeCloudHarness = (originDir: string, projectDir: string) => {
  const sql = nodeSqlStorage();
  StateStore.bindStateStorage({ sql, transactionSync: nodeTransaction(sql) });
  const registry = workspaceRegistry(sql);
  const projectRecord = registry.create({
    id: "dotfiles",
    host: "github.com",
    owner: "ian-pascoe",
    name: "dotfiles",
    cloneUrl: originDir,
  });
  registry.setState(projectRecord.id, "ready");

  const workspacesRoot = nodePath.join(root, `ws-${Math.random().toString(16).slice(2)}`);
  fs.mkdirSync(workspacesRoot, { recursive: true });

  const makeWs = (id: string, existingRepo?: string): FakeWorkspace => {
    const rootDir = nodePath.join(workspacesRoot, id.replaceAll("/", "__"));
    const repoDir = existingRepo ?? nodePath.join(rootDir, "repo");
    const harnessDir = nodePath.join(rootDir, ".t3flare");
    fs.mkdirSync(rootDir, { recursive: true });
    fs.mkdirSync(harnessDir, { recursive: true });
    return { id, rootDir, repoDir, harnessDir, running: false, answers: new Map() };
  };

  const map = new Map<string, FakeWorkspace>([["dotfiles", makeWs("dotfiles", projectDir)]]);
  const getWs = (id: string): FakeWorkspace => {
    let ws = map.get(id);
    if (!ws) {
      ws = makeWs(id);
      map.set(id, ws);
    }
    return ws;
  };

  const toHostPath = (ws: FakeWorkspace, inner: string): string => {
    if (inner === REPO_ROOT || inner.startsWith(`${REPO_ROOT}/`)) {
      return `${ws.repoDir}${inner.slice(REPO_ROOT.length)}`;
    }
    if (inner === HARNESS_ROOT || inner.startsWith(`${HARNESS_ROOT}/`)) {
      return `${ws.harnessDir}${inner.slice(HARNESS_ROOT.length)}`;
    }
    return inner;
  };

  const fromHostText = (ws: FakeWorkspace, text: string): string =>
    text.replaceAll(ws.repoDir, REPO_ROOT).replaceAll(ws.harnessDir, HARNESS_ROOT);

  const keyOf = (argv: ReadonlyArray<string>, cwd: string, env?: Record<string, string>) =>
    JSON.stringify([argv, cwd, Object.entries(env ?? {}).toSorted(([a], [b]) => a.localeCompare(b))]);

  const stubFor = (id: string) => ({
    fs: async (op: {
      op: string;
      path: string;
      data?: Uint8Array | string;
      recursive?: boolean;
      options?: { recursive?: boolean; force?: boolean; append?: boolean };
      follow?: boolean;
    }) => {
      const ws = getWs(id);
      const host = toHostPath(ws, op.path);
      try {
        switch (op.op) {
          case "stat": {
            const st = op.follow === false ? fs.lstatSync(host) : fs.statSync(host);
            return {
              ok: {
                kind: st.isDirectory() ? "directory" : st.isSymbolicLink() ? "symlink" : "file",
                size: st.size,
                mtimeMs: st.mtimeMs,
                mode: st.mode,
              },
            };
          }
          case "mkdir":
            fs.mkdirSync(host, { recursive: op.recursive === true });
            return { ok: null };
          case "write":
            fs.mkdirSync(nodePath.dirname(host), { recursive: true });
            if (op.options?.append === true) fs.appendFileSync(host, op.data ?? "");
            else fs.writeFileSync(host, op.data ?? "");
            return { ok: null };
          case "read":
            return { ok: new Uint8Array(fs.readFileSync(host)) };
          case "readdir":
            return {
              ok: fs.readdirSync(host, { withFileTypes: true }).map((entry) => ({
                name: entry.name,
                kind: entry.isDirectory() ? "directory" : entry.isSymbolicLink() ? "symlink" : "file",
              })),
            };
          case "remove":
            fs.rmSync(host, { recursive: op.options?.recursive === true, force: op.options?.force === true });
            return { ok: null };
          case "realPath":
            return { ok: fromHostText(ws, fs.realpathSync(host)) };
          default:
            return { error: "ENOSYS", message: `unsupported op ${op.op}` };
        }
      } catch (error) {
        const err = error as NodeJS.ErrnoException;
        return { error: err.code ?? "EIO", message: err.message };
      }
    },
    git: async (run: {
      argv: ReadonlyArray<string>;
      cwd: string;
      env?: Record<string, string>;
      stdin?: string;
      startContainer: boolean;
      readScope?: "git-dir" | "repo";
    }) => {
      const ws = getWs(id);
      const passive = !run.startContainer;
      if (passive) {
        const key = keyOf(run.argv, run.cwd, run.env);
        if (!ws.running) {
          const outcome = await staleRead(run, {
            last: async (argv) => {
              const found = ws.answers.get(keyOf(argv, run.cwd, run.env));
              return found === undefined ? undefined : { rev: 0, answer: found };
            },
            journalSince: () => [],
            withinGuard: () => withinGuard({ fs, dir: ws.repoDir, cache: {} }),
            facts: (base) => repoFacts({ fs, dir: ws.repoDir, cache: {} }, base),
          });
          if (!outcome.found) {
            return {
              ran: false,
              reason: "container_stopped",
              detail: "needs the Workspace's Container, which is stopped, and has no earlier answer",
            };
          }
          return { ran: true, ...outcome.answer, ms: 0, cached: true, stale: outcome.stale };
        }
        const translatedArgs = run.argv.map((arg) => toHostPath(ws, arg));
        const translatedEnv: Record<string, string> = {};
        for (const [k, v] of Object.entries(run.env ?? {})) {
          translatedEnv[k] = toHostPath(ws, v);
        }
        const res = runGit(toHostPath(ws, run.cwd), translatedArgs, translatedEnv, run.stdin);
        const back = {
          exitCode: res.exitCode,
          stdout: fromHostText(ws, res.stdout),
          stderr: fromHostText(ws, res.stderr),
        };
        ws.answers.set(key, back);
        return { ran: true, ...back, ms: 0 };
      }

      ws.running = true;
      const translatedArgs = run.argv.map((arg) => toHostPath(ws, arg));
      const translatedEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(run.env ?? {})) {
        translatedEnv[k] = toHostPath(ws, v);
      }
      const res = runGit(toHostPath(ws, run.cwd), translatedArgs, translatedEnv, run.stdin);
      const back = {
        exitCode: res.exitCode,
        stdout: fromHostText(ws, res.stdout),
        stderr: fromHostText(ws, res.stderr),
      };
      return { ran: true, ...back, ms: 0 };
    },
    worktreeClone: async (input: { id: string; url: string | null }) => {
      const ws = getWs(input.id);
      ws.running = true;
      const script = worktreeCloneScript({
        repo: ws.repoDir,
        url: input.url,
        helper: "",
        name: "t3flare",
        email: "t3flare@example.com",
      });
      const res = runBash(ws.rootDir, script);
      if (res.exitCode !== 0) return { ok: false, tips: [], error: res.stderr };
      return { ok: true, tips: parseTips(res.stdout) };
    },
    worktreeBundle: async (input: {
      ref: string;
      tips: ReadonlyArray<string>;
      name: string;
      extraRefs?: ReadonlyArray<string>;
    }) => {
      const ws = getWs(id);
      ws.running = true;
      const bundleInner = `${HARNESS_ROOT}/tmp/wt-${input.name}.bundle`;
      const bundleHost = toHostPath(ws, bundleInner);
      const script = worktreeBundleScript({
        ref: input.ref,
        tips: input.tips,
        bundle: bundleHost,
        ...(input.extraRefs === undefined ? {} : { extraRefs: input.extraRefs }),
      });
      const res = runBash(ws.repoDir, script);
      if (res.exitCode !== 0) return { ok: false, error: res.stderr };
      const answer = parseBundleAnswer(res.stdout);
      if (answer.commit === null) return { ok: false, error: `no commit for ${input.ref}` };
      return {
        ok: true,
        commit: answer.commit,
        bundle: answer.bundled ? bundleInner : null,
        config: answer.config,
      };
    },
    worktreeFinish: async (input: {
      parent: string;
      bundle: string | null;
      ref: string;
      commit: string;
      config: ReadonlyArray<string>;
      detach?: boolean;
      noCheckout?: boolean;
    }) => {
      const ws = getWs(id);
      const parent = getWs(input.parent);
      ws.running = true;
      let localHost: string | null = null;
      if (input.bundle !== null) {
        const srcHost = toHostPath(parent, input.bundle);
        localHost = nodePath.join(ws.harnessDir, "tmp", "seed.bundle");
        fs.mkdirSync(nodePath.dirname(localHost), { recursive: true });
        fs.copyFileSync(srcHost, localHost);
      }
      const script = worktreeFinishScript({
        bundle: localHost,
        ref: input.ref,
        commit: input.commit,
        config: input.config,
        ...(input.detach === undefined ? {} : { detach: input.detach }),
        ...(input.noCheckout === undefined ? {} : { noCheckout: input.noCheckout }),
      });
      const res = runBash(ws.repoDir, script);
      const head = res.stdout.trim().split("\n").at(-1) ?? "";
      if (res.exitCode !== 0) return { ok: false, error: res.stderr };
      if (head !== input.commit) return { ok: false, error: `HEAD is ${head}, not ${input.commit}` };
      return { ok: true, head };
    },
    seedProjectRoot: async () => ({ files: 0, bytes: 0, capped: false, names: [] }),
    worktreeHead: async () => {
      const ws = getWs(id);
      const head = runGit(ws.repoDir, ["rev-parse", "HEAD"]);
      const branch = runGit(ws.repoDir, ["symbolic-ref", "--quiet", "HEAD"]);
      return {
        head: head.exitCode === 0 ? head.stdout.trim() : null,
        branch: branch.exitCode === 0 ? branch.stdout.trim() : null,
      };
    },
    cancelRun: async () => false,
  });

  bindEnvironmentServices({
    sql,
    workspaces: registry,
    github: () => ({ live: () => [] }),
    processes: { environmentEpoch: 1 },
    agents: {
      WORKSPACES: {
        idFromName: (name: string) => name,
        get: (name: string) => stubFor(name),
      },
    },
  } as unknown as EnvironmentServices);

  return { registry, getWs };
};

const setupRepos = (name: string) => {
  const caseDir = nodePath.join(root, name);
  const seedDir = nodePath.join(caseDir, "seed");
  const originDir = nodePath.join(caseDir, "origin.git");
  const laptopDir = nodePath.join(caseDir, "laptop");
  const cloudProjectDir = nodePath.join(caseDir, "cloud-dotfiles");
  fs.mkdirSync(seedDir, { recursive: true });

  expect(runGit(seedDir, ["init", "-q", "-b", "main"]).exitCode).toBe(0);
  fs.writeFileSync(nodePath.join(seedDir, "README.md"), "# dotfiles\n");
  fs.writeFileSync(nodePath.join(seedDir, "staged.txt"), "base\n");
  expect(runGit(seedDir, ["add", "-A"]).exitCode).toBe(0);
  expect(runGit(seedDir, ["commit", "-q", "-m", "initial"]).exitCode).toBe(0);
  expect(runGit(caseDir, ["clone", "-q", "--bare", seedDir, originDir]).exitCode).toBe(0);
  expect(runGit(caseDir, ["clone", "-q", originDir, laptopDir]).exitCode).toBe(0);
  expect(runGit(caseDir, ["clone", "-q", originDir, cloudProjectDir]).exitCode).toBe(0);

  return { originDir, laptopDir, cloudProjectDir };
};

const packFromLaptop = (laptopDir: string, handoffId: string) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const handoffGit = yield* HandoffGit.HandoffGit;
      const outDir = nodePath.join(root, `pack-${handoffId}`);
      fs.mkdirSync(outDir, { recursive: true });
      return yield* handoffGit.pack({ cwd: laptopDir, handoffId, outDir });
    }).pipe(Effect.provide(HandoffGit.layer.pipe(Layer.provide(VcsProcess.layer), Layer.provide(NodeServices.layer)))),
  );

const cloudHandoffLayer = layerCloudHandoffGit.pipe(
  Layer.provide(VcsProcess.layer),
  Layer.provideMerge(DoServices.layer),
);

describe("thread handoff import into Cloud Environment", () => {
  beforeEach(() => {
    ProcessRouter.clearRouterTrace();
    ProcessRouter.clearWorktreeEntries();
  });

  it("imports a thread on main into a cold project (detached checkout, staged/unstaged/untracked preserved, temp bundle cleaned)", async () => {
    const { originDir, laptopDir, cloudProjectDir } = setupRepos("cold-main");
    fs.writeFileSync(nodePath.join(laptopDir, "staged.txt"), "staged on mac\n");
    expect(runGit(laptopDir, ["add", "staged.txt"]).exitCode).toBe(0);
    fs.writeFileSync(nodePath.join(laptopDir, "README.md"), "# dotfiles edited\n");
    fs.writeFileSync(nodePath.join(laptopDir, "local-note.txt"), "from mac\n");

    const handoffId = "handoff-cold-main";
    const packed = await packFromLaptop(laptopDir, handoffId);

    const { registry, getWs } = makeCloudHarness(originDir, cloudProjectDir);
    expect(getWs("dotfiles").running).toBe(false);

    const imported = await Effect.runPromise(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const handoffGit = yield* HandoffGit.HandoffGit;
        const bundlePath = `/t3/attachments/${handoffId}.bundle`;
        yield* fileSystem.makeDirectory("/t3/attachments", { recursive: true });
        yield* fileSystem.writeFile(bundlePath, new Uint8Array(fs.readFileSync(packed.bundlePath)));

        return yield* handoffGit.apply({
          repoRoot: "/w/dotfiles",
          worktreePath: "/w/.wt/dotfiles/main",
          handoffId,
          bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });
      }).pipe(Effect.provide(cloudHandoffLayer)),
    );

    // `main` is checked out in `/w/dotfiles`, so the imported worktree lands detached at `tip`.
    expect(imported.branch).toBeNull();
    expect(registry.resolve(".wt/dotfiles/main")?.branch).toBeNull();

    const wtWs = getWs(".wt/dotfiles/main");
    expect(runGit(wtWs.repoDir, ["rev-parse", "HEAD"]).stdout.trim()).toBe(packed.tip);
    expect(runGit(wtWs.repoDir, ["symbolic-ref", "--quiet", "HEAD"]).exitCode).not.toBe(0);
    expect(fs.readFileSync(nodePath.join(wtWs.repoDir, "README.md"), "utf8")).toBe("# dotfiles edited\n");
    expect(fs.readFileSync(nodePath.join(wtWs.repoDir, "local-note.txt"), "utf8")).toBe("from mac\n");
    expect(runGit(wtWs.repoDir, ["status", "--short"]).stdout).toBe(" M README.md\nM  staged.txt\n?? local-note.txt\n");

    // Temporary staged bundle and temporary refs are cleaned up.
    const tmpDir = nodePath.join(getWs("dotfiles").harnessDir, "tmp");
    expect(fs.existsSync(tmpDir) ? fs.readdirSync(tmpDir) : []).toEqual([]);
    expect(runGit(cloudProjectDir, ["for-each-ref", "refs/t3code", "refs/t3flare"]).stdout.trim()).toBe("");
    expect(runGit(wtWs.repoDir, ["for-each-ref", "refs/t3code", "refs/t3flare"]).stdout.trim()).toBe("");
  });

  it("imports unpushed commits on main (detached bare-SHA seed bundle) into a cold project", async () => {
    const { originDir, laptopDir, cloudProjectDir } = setupRepos("cold-main-unpushed");
    fs.writeFileSync(nodePath.join(laptopDir, "unpushed.txt"), "unpushed commit\n");
    expect(runGit(laptopDir, ["add", "unpushed.txt"]).exitCode).toBe(0);
    expect(runGit(laptopDir, ["commit", "-q", "-m", "unpushed on main"]).exitCode).toBe(0);
    fs.writeFileSync(nodePath.join(laptopDir, "unpushed.txt"), "unpushed commit + dirty edit\n");

    const handoffId = "handoff-unpushed-main";
    const packed = await packFromLaptop(laptopDir, handoffId);

    const { getWs } = makeCloudHarness(originDir, cloudProjectDir);
    expect(getWs("dotfiles").running).toBe(false);

    const imported = await Effect.runPromise(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const handoffGit = yield* HandoffGit.HandoffGit;
        const bundlePath = `/t3/attachments/${handoffId}.bundle`;
        yield* fileSystem.makeDirectory("/t3/attachments", { recursive: true });
        yield* fileSystem.writeFile(bundlePath, new Uint8Array(fs.readFileSync(packed.bundlePath)));

        return yield* handoffGit.apply({
          repoRoot: "/w/dotfiles",
          worktreePath: "/w/.wt/dotfiles/main",
          handoffId,
          bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });
      }).pipe(Effect.provide(cloudHandoffLayer)),
    );

    expect(imported.branch).toBeNull();
    const wtWs = getWs(".wt/dotfiles/main");
    expect(runGit(wtWs.repoDir, ["rev-parse", "HEAD"]).stdout.trim()).toBe(packed.tip);
    expect(fs.readFileSync(nodePath.join(wtWs.repoDir, "unpushed.txt"), "utf8")).toBe("unpushed commit + dirty edit\n");
    expect(runGit(cloudProjectDir, ["for-each-ref", "refs/t3flare"]).stdout.trim()).toBe("");
  });

  it("imports a feature branch with unpushed commits into a branch-bound worktree Workspace", async () => {
    const { originDir, laptopDir, cloudProjectDir } = setupRepos("cold-feature");
    expect(runGit(laptopDir, ["checkout", "-q", "-b", "feat/handoff"]).exitCode).toBe(0);
    fs.writeFileSync(nodePath.join(laptopDir, "feature.txt"), "feature commit\n");
    expect(runGit(laptopDir, ["add", "feature.txt"]).exitCode).toBe(0);
    expect(runGit(laptopDir, ["commit", "-q", "-m", "feat"]).exitCode).toBe(0);
    fs.writeFileSync(nodePath.join(laptopDir, "README.md"), "# feat dirty\n");

    const handoffId = "handoff-feature";
    const packed = await packFromLaptop(laptopDir, handoffId);

    const { registry, getWs } = makeCloudHarness(originDir, cloudProjectDir);

    const imported = await Effect.runPromise(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const handoffGit = yield* HandoffGit.HandoffGit;
        const bundlePath = `/t3/attachments/${handoffId}.bundle`;
        yield* fileSystem.makeDirectory("/t3/attachments", { recursive: true });
        yield* fileSystem.writeFile(bundlePath, new Uint8Array(fs.readFileSync(packed.bundlePath)));

        return yield* handoffGit.apply({
          repoRoot: "/w/dotfiles",
          worktreePath: "/w/.wt/dotfiles/feat-handoff",
          handoffId,
          bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });
      }).pipe(Effect.provide(cloudHandoffLayer)),
    );

    expect(imported.branch).toBe("feat/handoff");
    expect(registry.resolve(".wt/dotfiles/feat-handoff")?.branch).toBe("feat/handoff");
    const wtWs = getWs(".wt/dotfiles/feat-handoff");
    expect(runGit(wtWs.repoDir, ["rev-parse", "HEAD"]).stdout.trim()).toBe(packed.tip);
    expect(runGit(wtWs.repoDir, ["symbolic-ref", "--quiet", "HEAD"]).stdout.trim()).toBe("refs/heads/feat/handoff");
    expect(fs.readFileSync(nodePath.join(wtWs.repoDir, "feature.txt"), "utf8")).toBe("feature commit\n");
    expect(fs.readFileSync(nodePath.join(wtWs.repoDir, "README.md"), "utf8")).toBe("# feat dirty\n");
  });

  it("checks canPack on a cold Workspace without starting its Container, while ordinary passive reads stay passive", async () => {
    const { originDir, cloudProjectDir } = setupRepos("cold-passive-boundary");
    const { getWs } = makeCloudHarness(originDir, cloudProjectDir);
    expect(getWs("dotfiles").running).toBe(false);

    const packable = await Effect.runPromise(
      Effect.gen(function* () {
        const handoffGit = yield* HandoffGit.HandoffGit;
        return yield* handoffGit.canPack("/w/dotfiles");
      }).pipe(Effect.provide(cloudHandoffLayer)),
    );
    expect(packable).toBe(true);
    expect(getWs("dotfiles").running).toBe(false);

    // An ordinary passive `git rev-parse --show-toplevel` outside handoff still refuses to wake a stopped Container.
    const passive = await Effect.runPromise(
      Effect.gen(function* () {
        const handle = yield* ProcessRouter.spawn(
          ChildProcess.make("git", ["rev-parse", "--show-toplevel"], { cwd: "/w/dotfiles" }) as ChildProcess.Command,
        );
        const stderr = yield* Stream.runFold(
          handle.stderr,
          () => "",
          (acc, bytes) => acc + new TextDecoder().decode(bytes),
        );
        const exitCode = yield* handle.exitCode;
        return { exitCode, stderr };
      }).pipe(Effect.scoped),
    );
    expect(passive.exitCode).toBe(128);
    expect(passive.stderr).toContain("the Workspace's Container is stopped");
    expect(getWs("dotfiles").running).toBe(false);
  });
});
