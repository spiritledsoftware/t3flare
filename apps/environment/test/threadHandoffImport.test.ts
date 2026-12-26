// @effect-diagnostics nodeBuiltinImport:off
// End-to-end thread handoff import into a Cloud Environment project (fragility U124): packs real handoff bundles with
// t3's `HandoffGit.pack`, stores them in the Environment DO's State directory as uploaded attachments, and runs
// `layerCloudHandoffGit` + `layerCloudHandoffImport` through t3flare's real `ProcessRouter` and `RoutingFileSystem`
// against real git repos backed by WorkspaceDO's passive/stale rules, Container-only submodule isolation, and worktree
// scripts.
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as nodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as PendingUploadOwners from "t3/src/assets/PendingUploadOwners.ts";
import { createPendingAttachmentId } from "t3/src/attachmentStore.ts";
import * as ServerConfig from "t3/src/config.ts";
import * as HandoffGit from "t3/src/peer/handoff/HandoffGit.ts";
import * as HandoffImport from "t3/src/peer/handoff/HandoffImport.ts";
import * as ServerSettings from "t3/src/serverSettings.ts";
import * as VcsProcess from "t3/src/vcs/VcsProcess.ts";
import { HARNESS_ROOT, REPO_ROOT, WORKTREES_ROOT } from "@t3flare/workspace-client";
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
import { layerCloudHandoffGit, layerCloudHandoffImport } from "../src/t3/handoffGit.ts";
import { otlpConfigFromSettings } from "../src/t3/otlp.ts";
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
  // Allow file:// submodule clones in local fixture repos without colliding with HandoffGit's GIT_CONFIG_COUNT.
  GIT_CONFIG_PARAMETERS: "'protocol.file.allow=always'",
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

const runBash = (cwd: string, script: string, stdin?: string) => {
  const result = spawnSync("bash", ["-c", script], {
    cwd,
    encoding: "utf8",
    env: GIT_ENV,
    ...(stdin === undefined ? {} : { input: stdin }),
  });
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

const makeCloudHarness = (
  originDir: string,
  projectDir: string,
  options: { readonly containerOnlySubpaths?: ReadonlyArray<string> } = {},
) => {
  const sql = nodeSqlStorage();
  StateStore.bindStateStorage({ sql, transactionSync: nodeTransaction(sql) });
  const registry = workspaceRegistry(sql);
  const projectRecord = registry.create({
    id: "fixture",
    host: "github.com",
    owner: "acme",
    name: "fixture",
    cloneUrl: originDir,
  });
  registry.setState(projectRecord.id, "ready");

  const workspacesRoot = nodePath.join(root, `ws-${Math.random().toString(16).slice(2)}`);
  fs.mkdirSync(workspacesRoot, { recursive: true });
  const rpcTouched: Array<string> = [];

  const makeWs = (id: string, existingRepo?: string): FakeWorkspace => {
    const rootDir = nodePath.join(workspacesRoot, id.replaceAll("/", "__"));
    const repoDir = existingRepo ?? nodePath.join(rootDir, "repo");
    const harnessDir = nodePath.join(rootDir, ".t3flare");
    fs.mkdirSync(rootDir, { recursive: true });
    fs.mkdirSync(harnessDir, { recursive: true });
    return { id, rootDir, repoDir, harnessDir, running: false, answers: new Map() };
  };

  const map = new Map<string, FakeWorkspace>([["fixture", makeWs("fixture", projectDir)]]);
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

  const isContainerOnlyPath = (inner: string): boolean => {
    if (inner === `${REPO_ROOT}/.git/modules` || inner.startsWith(`${REPO_ROOT}/.git/modules/`)) return true;
    for (const sub of options.containerOnlySubpaths ?? []) {
      const prefix = `${REPO_ROOT}/${sub}`;
      if (inner.startsWith(`${prefix}/`)) return true;
    }
    return false;
  };

  const keyOf = (argv: ReadonlyArray<string>, cwd: string, env?: Record<string, string>) =>
    JSON.stringify([argv, cwd, Object.entries(env ?? {}).toSorted(([a], [b]) => a.localeCompare(b))]);

  const runInWs = (
    ws: FakeWorkspace,
    run: { argv: ReadonlyArray<string>; cwd: string; env?: Record<string, string>; stdin?: string },
  ) => {
    const translatedArgs = run.argv.map((arg) => toHostPath(ws, arg));
    const translatedEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(run.env ?? {})) {
      translatedEnv[k] = toHostPath(ws, v);
    }
    const res = runGit(toHostPath(ws, run.cwd), translatedArgs, translatedEnv, run.stdin);
    return {
      exitCode: res.exitCode,
      stdout: fromHostText(ws, res.stdout),
      stderr: fromHostText(ws, res.stderr),
    };
  };

  const stubFor = (id: string) => ({
    fs: async (op: {
      op: string;
      path: string;
      data?: Uint8Array | string;
      recursive?: boolean;
      options?: { recursive?: boolean; force?: boolean; append?: boolean };
      follow?: boolean;
    }) => {
      rpcTouched.push(id);
      const ws = getWs(id);
      // Simulate `CONTAINER_IGNORE`: Container-only paths (`.git/modules`, `<subPath>/**`) are absent from DO VFS.
      if (isContainerOnlyPath(op.path)) {
        return { error: "ENOENT", message: `container-only path hidden from DO VFS: ${op.path}` };
      }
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
    exec: async (input: { script: string; cwd?: string; stdin?: string }) => {
      rpcTouched.push(id);
      const ws = getWs(id);
      ws.running = true;
      const script = input.script.replaceAll(REPO_ROOT, ws.repoDir).replaceAll(HARNESS_ROOT, ws.harnessDir);
      const cwd = input.cwd === undefined ? ws.repoDir : toHostPath(ws, input.cwd);
      const res = runBash(cwd, script, input.stdin);
      return {
        exitCode: res.exitCode,
        status: res.exitCode === 0 ? "completed" : "failed",
        stdout: fromHostText(ws, res.stdout),
        stderr: fromHostText(ws, res.stderr),
        ms: 0,
      };
    },
    git: async (run: {
      argv: ReadonlyArray<string>;
      cwd: string;
      env?: Record<string, string>;
      stdin?: string;
      startContainer: boolean;
      readScope?: "git-dir" | "repo";
    }) => {
      rpcTouched.push(id);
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
        const back = runInWs(ws, run);
        ws.answers.set(key, back);
        return { ran: true, ...back, ms: 0 };
      }
      ws.running = true;
      return { ran: true, ...runInWs(ws, run), ms: 0 };
    },
    worktreeClone: async (input: { id: string; url: string | null }) => {
      rpcTouched.push(input.id);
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
      rpcTouched.push(id);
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
      carryBranches?: ReadonlyArray<{ readonly branch: string; readonly commit: string }>;
    }) => {
      rpcTouched.push(id);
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
        ...(input.carryBranches === undefined ? {} : { carryBranches: input.carryBranches }),
      });
      const res = runBash(ws.repoDir, script);
      const head = res.stdout.trim().split("\n").at(-1) ?? "";
      if (res.exitCode !== 0) return { ok: false, error: res.stderr };
      if (head !== input.commit) return { ok: false, error: `HEAD is ${head}, not ${input.commit}` };
      return { ok: true, head };
    },
    seedProjectRoot: async () => ({ files: 0, bytes: 0, capped: false, names: [] }),
    worktreeHead: async () => {
      rpcTouched.push(id);
      const ws = getWs(id);
      const head = runGit(ws.repoDir, ["rev-parse", "HEAD"]);
      const branch = runGit(ws.repoDir, ["symbolic-ref", "--quiet", "HEAD"]);
      return {
        head: head.exitCode === 0 ? head.stdout.trim() : null,
        branch: branch.exitCode === 0 ? branch.stdout.trim() : null,
      };
    },
    destroy: async () => {
      rpcTouched.push(id);
      const ws = map.get(id);
      if (ws) {
        fs.rmSync(ws.rootDir, { recursive: true, force: true });
        map.delete(id);
      }
      return { destroyed: true as const };
    },
    cancelRun: async () => false,
  });

  bindEnvironmentServices({
    sql,
    workspaces: registry,
    github: () => ({ live: () => [] }),
    processes: { environmentEpoch: 1 },
    sweep: () => ({ graceDays: 7, graceMs: 7 * 86_400_000, overridden: false }),
    agents: {
      WORKSPACES: {
        idFromName: (name: string) => name,
        get: (name: string) => stubFor(name),
      },
      SESSIONS: {
        idFromName: (name: string) => name,
        get: () => ({ destroy: async () => ({ destroyed: true }) }),
      },
    },
  } as unknown as EnvironmentServices);

  return { registry, getWs, rpcTouched };
};

const setupRepos = (name: string) => {
  const caseDir = nodePath.join(root, name);
  const seedDir = nodePath.join(caseDir, "seed");
  const originDir = nodePath.join(caseDir, "origin.git");
  const senderDir = nodePath.join(caseDir, "sender");
  const cloudProjectDir = nodePath.join(caseDir, "cloud-fixture");
  fs.mkdirSync(seedDir, { recursive: true });

  expect(runGit(seedDir, ["init", "-q", "-b", "main"]).exitCode).toBe(0);
  fs.writeFileSync(nodePath.join(seedDir, "README.md"), "# fixture\n");
  fs.writeFileSync(nodePath.join(seedDir, "staged.txt"), "base\n");
  expect(runGit(seedDir, ["add", "-A"]).exitCode).toBe(0);
  expect(runGit(seedDir, ["commit", "-q", "-m", "initial"]).exitCode).toBe(0);
  expect(runGit(caseDir, ["clone", "-q", "--bare", seedDir, originDir]).exitCode).toBe(0);
  expect(runGit(caseDir, ["clone", "-q", originDir, senderDir]).exitCode).toBe(0);
  expect(runGit(caseDir, ["clone", "-q", originDir, cloudProjectDir]).exitCode).toBe(0);

  return { caseDir, originDir, senderDir, cloudProjectDir };
};

const packFromSender = (
  senderDir: string,
  handoffId: string,
  extras?: ReadonlyArray<{ readonly branch: string; readonly cwd?: string }>,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const handoffGit = yield* HandoffGit.HandoffGit;
      const outDir = nodePath.join(root, `pack-${handoffId}`);
      fs.mkdirSync(outDir, { recursive: true });
      return yield* handoffGit.pack({ cwd: senderDir, handoffId, outDir, ...(extras ? { extras } : {}) });
    }).pipe(Effect.provide(HandoffGit.layer.pipe(Layer.provide(VcsProcess.layer), Layer.provide(NodeServices.layer)))),
  );

const cloudHandoffLayer = layerCloudHandoffGit.pipe(
  Layer.provide(VcsProcess.layer),
  Layer.provideMerge(DoServices.layer),
);

const applyUploadedBundle = (input: {
  readonly packed: HandoffGit.HandoffPackage;
  readonly handoffId: string;
  readonly repoRoot?: string;
  readonly worktreePath: string;
  readonly submodules?: "none" | "top-level" | "recursive" | null;
}) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const handoffGit = yield* HandoffGit.HandoffGit;
      const bundlePath = `/t3/attachments/${input.handoffId}.bundle`;
      yield* fileSystem.makeDirectory("/t3/attachments", { recursive: true });
      yield* fileSystem.writeFile(bundlePath, new Uint8Array(fs.readFileSync(input.packed.bundlePath)));

      const extras = input.packed.extras.flatMap(({ branch, commit }) => (commit === null ? [] : [{ branch, commit }]));
      return yield* handoffGit.apply({
        repoRoot: input.repoRoot ?? "/w/fixture",
        worktreePath: input.worktreePath,
        handoffId: input.handoffId,
        bundlePath,
        branch: input.packed.branch,
        tip: input.packed.tip,
        snapshot: input.packed.snapshot,
        ...(input.submodules === undefined ? {} : { submodules: input.submodules }),
        ...(extras.length === 0 ? {} : { extras }),
      });
    }).pipe(Effect.provide(cloudHandoffLayer)),
  );

describe("thread handoff import into Cloud Environment", () => {
  beforeEach(() => {
    ProcessRouter.clearRouterTrace();
    ProcessRouter.clearWorktreeEntries();
  });

  it("imports a thread on main into a cold project (detached checkout, staged/unstaged/untracked preserved, temp bundle cleaned)", async () => {
    const { originDir, senderDir, cloudProjectDir } = setupRepos("cold-main");
    fs.writeFileSync(nodePath.join(senderDir, "staged.txt"), "staged on sender\n");
    expect(runGit(senderDir, ["add", "staged.txt"]).exitCode).toBe(0);
    fs.writeFileSync(nodePath.join(senderDir, "README.md"), "# fixture edited\n");
    fs.writeFileSync(nodePath.join(senderDir, "local-note.txt"), "from sender\n");

    const handoffId = "handoff-cold-main";
    const packed = await packFromSender(senderDir, handoffId);

    const { registry, getWs } = makeCloudHarness(originDir, cloudProjectDir);
    expect(getWs("fixture").running).toBe(false);

    const imported = await applyUploadedBundle({
      packed,
      handoffId,
      worktreePath: "/w/.wt/fixture/main",
    });

    // `main` is checked out in `/w/fixture`, so the imported worktree lands detached at `tip`.
    expect(imported.branch).toBeNull();
    expect(registry.resolve(".wt/fixture/main")?.branch).toBeNull();

    const wtWs = getWs(".wt/fixture/main");
    expect(runGit(wtWs.repoDir, ["rev-parse", "HEAD"]).stdout.trim()).toBe(packed.tip);
    expect(runGit(wtWs.repoDir, ["symbolic-ref", "--quiet", "HEAD"]).exitCode).not.toBe(0);
    expect(fs.readFileSync(nodePath.join(wtWs.repoDir, "README.md"), "utf8")).toBe("# fixture edited\n");
    expect(fs.readFileSync(nodePath.join(wtWs.repoDir, "local-note.txt"), "utf8")).toBe("from sender\n");
    expect(runGit(wtWs.repoDir, ["status", "--short"]).stdout).toBe(" M README.md\nM  staged.txt\n?? local-note.txt\n");

    const tmpDir = nodePath.join(getWs("fixture").harnessDir, "tmp");
    expect(fs.existsSync(tmpDir) ? fs.readdirSync(tmpDir) : []).toEqual([]);
    expect(runGit(cloudProjectDir, ["for-each-ref", "refs/t3code", "refs/t3flare"]).stdout.trim()).toBe("");
    expect(runGit(wtWs.repoDir, ["for-each-ref", "refs/t3code", "refs/t3flare"]).stdout.trim()).toBe("");
  });

  it("fetches missing base commits into a stale cold project and bundles detached unpushed commits", async () => {
    const { originDir, senderDir, cloudProjectDir } = setupRepos("cold-stale-origin-unpushed");
    // Advance origin past cloudProjectDir, then add an unpushed commit on top on sender.
    fs.writeFileSync(nodePath.join(senderDir, "pushed.txt"), "pushed\n");
    expect(runGit(senderDir, ["add", "pushed.txt"]).exitCode).toBe(0);
    expect(runGit(senderDir, ["commit", "-q", "-m", "pushed to origin"]).exitCode).toBe(0);
    expect(runGit(senderDir, ["push", "-q", "origin", "main"]).exitCode).toBe(0);

    fs.writeFileSync(nodePath.join(senderDir, "unpushed.txt"), "unpushed commit\n");
    expect(runGit(senderDir, ["add", "unpushed.txt"]).exitCode).toBe(0);
    expect(runGit(senderDir, ["commit", "-q", "-m", "unpushed on main"]).exitCode).toBe(0);
    fs.writeFileSync(nodePath.join(senderDir, "unpushed.txt"), "unpushed commit + dirty edit\n");

    const handoffId = "handoff-unpushed-main";
    const packed = await packFromSender(senderDir, handoffId);

    const { getWs } = makeCloudHarness(originDir, cloudProjectDir);
    expect(getWs("fixture").running).toBe(false);

    const imported = await applyUploadedBundle({
      packed,
      handoffId,
      worktreePath: "/w/.wt/fixture/main",
    });

    expect(imported.branch).toBeNull();
    const wtWs = getWs(".wt/fixture/main");
    expect(runGit(wtWs.repoDir, ["rev-parse", "HEAD"]).stdout.trim()).toBe(packed.tip);
    expect(fs.readFileSync(nodePath.join(wtWs.repoDir, "pushed.txt"), "utf8")).toBe("pushed\n");
    expect(fs.readFileSync(nodePath.join(wtWs.repoDir, "unpushed.txt"), "utf8")).toBe("unpushed commit + dirty edit\n");
    expect(runGit(cloudProjectDir, ["for-each-ref", "refs/t3flare"]).stdout.trim()).toBe("");
  });

  it("imports a feature branch and carries moved subagent branches into the new Worktree Workspace", async () => {
    const { caseDir, originDir, senderDir, cloudProjectDir } = setupRepos("cold-feature-subagents");
    expect(runGit(senderDir, ["checkout", "-q", "-b", "feat/handoff"]).exitCode).toBe(0);
    fs.writeFileSync(nodePath.join(senderDir, "feature.txt"), "feature commit\n");
    expect(runGit(senderDir, ["add", "feature.txt"]).exitCode).toBe(0);
    expect(runGit(senderDir, ["commit", "-q", "-m", "feat"]).exitCode).toBe(0);
    fs.writeFileSync(nodePath.join(senderDir, "README.md"), "# feat dirty\n");

    // Create a sibling subagent worktree checkout with its own unpushed commit.
    const subWtDir = nodePath.join(caseDir, "sender-subagent-wt");
    expect(runGit(senderDir, ["worktree", "add", "-q", "-b", "sub-work", subWtDir, "main"]).exitCode).toBe(0);
    fs.writeFileSync(nodePath.join(subWtDir, "sub.txt"), "subagent output\n");
    expect(runGit(subWtDir, ["add", "sub.txt"]).exitCode).toBe(0);
    expect(runGit(subWtDir, ["commit", "-q", "-m", "subagent work"]).exitCode).toBe(0);
    const subCommit = runGit(subWtDir, ["rev-parse", "HEAD"]).stdout.trim();

    const handoffId = "handoff-feature-sub";
    const movedBranch = "t3code/moved/12345678/1-sub";
    const packed = await packFromSender(senderDir, handoffId, [{ branch: movedBranch, cwd: subWtDir }]);

    const { registry, getWs } = makeCloudHarness(originDir, cloudProjectDir);

    const imported = await applyUploadedBundle({
      packed,
      handoffId,
      worktreePath: "/w/.wt/fixture/feat-handoff",
    });

    expect(imported.branch).toBe("feat/handoff");
    expect(registry.resolve(".wt/fixture/feat-handoff")?.branch).toBe("feat/handoff");
    const wtWs = getWs(".wt/fixture/feat-handoff");
    expect(runGit(wtWs.repoDir, ["rev-parse", "HEAD"]).stdout.trim()).toBe(packed.tip);
    expect(runGit(wtWs.repoDir, ["symbolic-ref", "--quiet", "HEAD"]).stdout.trim()).toBe("refs/heads/feat/handoff");
    // The moved subagent branch and its commit must exist inside the new Worktree Workspace clone.
    expect(runGit(wtWs.repoDir, ["rev-parse", `refs/heads/${movedBranch}`]).stdout.trim()).toBe(subCommit);
    expect(runGit(wtWs.repoDir, ["show", `${movedBranch}:sub.txt`]).stdout).toBe("subagent output\n");
  });

  it("imports a repository with submodules while keeping .git/modules and submodule paths Container-only", async () => {
    const { caseDir, originDir, senderDir, cloudProjectDir } = setupRepos("cold-submodules");
    const subSeed = nodePath.join(caseDir, "sub-seed");
    const subOrigin = nodePath.join(caseDir, "sub-origin.git");
    fs.mkdirSync(subSeed, { recursive: true });
    expect(runGit(subSeed, ["init", "-q", "-b", "main"]).exitCode).toBe(0);
    fs.writeFileSync(nodePath.join(subSeed, "lib.txt"), "submodule v1\n");
    expect(runGit(subSeed, ["add", "-A"]).exitCode).toBe(0);
    expect(runGit(subSeed, ["commit", "-q", "-m", "sub initial"]).exitCode).toBe(0);
    expect(runGit(caseDir, ["clone", "-q", "--bare", subSeed, subOrigin]).exitCode).toBe(0);

    expect(runGit(senderDir, ["submodule", "add", "-q", subOrigin, "deps/lib"]).exitCode).toBe(0);
    expect(runGit(senderDir, ["commit", "-q", "-m", "add submodule"]).exitCode).toBe(0);
    expect(runGit(senderDir, ["push", "-q", "origin", "main"]).exitCode).toBe(0);
    const subSha = runGit(nodePath.join(senderDir, "deps/lib"), ["rev-parse", "HEAD"]).stdout.trim();

    const handoffId = "handoff-submodules";
    const packed = await packFromSender(senderDir, handoffId);

    const { getWs } = makeCloudHarness(originDir, cloudProjectDir, {
      containerOnlySubpaths: ["deps/lib"],
    });

    const imported = await applyUploadedBundle({
      packed,
      handoffId,
      worktreePath: "/w/.wt/fixture/main",
      submodules: "recursive",
    });

    expect(imported.branch).toBeNull();
    const wtWs = getWs(".wt/fixture/main");
    expect(runGit(nodePath.join(wtWs.repoDir, "deps/lib"), ["rev-parse", "HEAD"]).stdout.trim()).toBe(subSha);
    expect(fs.readFileSync(nodePath.join(wtWs.repoDir, "deps/lib/lib.txt"), "utf8")).toBe("submodule v1\n");
  });

  it("avoids Tombstone collisions via layerCloudHandoffImport and purges rolled-back imports without tombstoning", async () => {
    const { originDir, senderDir, cloudProjectDir } = setupRepos("tombstone-and-rollback");
    fs.writeFileSync(nodePath.join(senderDir, "README.md"), "# dirty handoff\n");

    const handoffId = "handoff-rollback-1";
    const packed = await packFromSender(senderDir, handoffId);
    const { registry, getWs } = makeCloudHarness(originDir, cloudProjectDir);

    // 1. Apply and then run `undo` (simulating a post-checkout ThreadImportService failure): must purge, not tombstone.
    const first = await applyUploadedBundle({
      packed,
      handoffId,
      worktreePath: "/w/.wt/fixture/main",
    });
    expect(registry.resolve(".wt/fixture/main")?.state).toBe("ready");

    await Effect.runPromise(first.undo.pipe(Effect.provide(cloudHandoffLayer)));
    expect(registry.get(".wt/fixture/main")).toBeUndefined();

    // Retrying on the exact same path succeeds cleanly because rollback did not leave a Tombstone.
    const retried = await applyUploadedBundle({
      packed,
      handoffId,
      worktreePath: "/w/.wt/fixture/main",
    });
    expect(retried.branch).toBeNull();
    expect(registry.resolve(".wt/fixture/main")?.state).toBe("ready");

    // 2. If a prior deleted dirty thread left a Tombstone at `.wt/fixture/main`, `layerCloudHandoffImport` sees it as
    // occupied and lands the fresh handoff at `/w/.wt/fixture/main-<handoffId.slice(0, 8)>` without touching the Tombstone.
    registry.setState(".wt/fixture/main", "tombstoned", { deletedAt: Date.now(), purgeAfter: null });
    const freshHandoffId = "abcd1234-tombstone-avoid";
    const freshPacked = await packFromSender(senderDir, freshHandoffId);

    const attachmentsHostDir = nodePath.join(root, "tombstone-attachments");
    fs.mkdirSync(attachmentsHostDir, { recursive: true });
    const importLayer = Layer.merge(layerCloudHandoffImport, PendingUploadOwners.layer).pipe(
      Layer.provideMerge(layerCloudHandoffGit),
      Layer.provide(VcsProcess.layer),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provideMerge(
        Layer.effect(
          ServerConfig.ServerConfig,
          Effect.gen(function* () {
            const derived = yield* ServerConfig.deriveServerPaths("/t3", undefined);
            yield* ServerConfig.ensureServerDirectories(derived);
            return ServerConfig.ServerConfig.of({
              ...derived,
              ...otlpConfigFromSettings(undefined),
              attachmentsDir: attachmentsHostDir,
              cwd: "/t3",
              baseDir: "/t3",
              worktreesDir: WORKTREES_ROOT,
              logLevel: "Info",
              traceMinLevel: "Info",
              traceTimingEnabled: false,
              traceBatchWindowMs: 100,
              traceMaxBytes: 1024 * 1024,
              traceMaxFiles: 2,
              otelEnvironment: undefined as never,
              mode: "web",
              autoBootstrapProjectFromCwd: false,
              logWebSocketEvents: false,
              tailscaleServeEnabled: false,
              tailscaleServePort: 443,
              port: 443,
              host: "t3flare.example.com",
              desktopBootstrapToken: undefined,
              desktopTelemetryFd: undefined,
              desktopTelemetryControlFd: undefined,
              desktopBrowserFd: undefined,
              desktopBrowserControlFd: undefined,
              resourceMonitorPath: undefined,
              staticDir: undefined,
              devUrl: undefined,
              devAllowedOrigins: [],
              noBrowser: true,
              startupPresentation: "browser",
            });
          }),
        ),
      ),
      Layer.provideMerge(DoServices.layer),
    );

    const avoided = await Effect.runPromise(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const owners = yield* PendingUploadOwners.PendingUploadOwners;
        const handoffs = yield* HandoffImport.HandoffImport;
        const attachmentId = createPendingAttachmentId("bundle");
        const bundleFile = nodePath.join(attachmentsHostDir, `${attachmentId}.bundle`);
        yield* owners.record(attachmentId, "client:sender");
        // Marker on host disk for `attachmentStore.ts`'s `NodeFS.existsSync`; real bundle bytes live in StateStore.
        fs.writeFileSync(bundleFile, "");
        yield* fileSystem.makeDirectory(attachmentsHostDir, { recursive: true });
        yield* fileSystem.writeFile(bundleFile, new Uint8Array(fs.readFileSync(freshPacked.bundlePath)));
        return yield* handoffs.applyBundle({
          projectId: ProjectId.make("project-fixture"),
          repoRoot: "/w/fixture",
          handoffId: freshHandoffId,
          uploadOwner: "client:sender",
          fenced: false,
          bundle: {
            attachmentId,
            branch: freshPacked.branch,
            tip: freshPacked.tip,
            snapshot: freshPacked.snapshot,
          },
        });
      }).pipe(Effect.provide(importLayer)),
    );
    expect(avoided.worktreePath).toBe("/w/.wt/fixture/main-abcd1234");
    expect(registry.get(".wt/fixture/main")?.state).toBe("tombstoned");
    expect(registry.resolve(".wt/fixture/main-abcd1234")?.state).toBe("ready");

    // Direct `worktreeAdd` with `--no-checkout` refuses to silently overwrite a Tombstone.
    const directCollision = await Effect.runPromise(
      Effect.gen(function* () {
        const handle = yield* ProcessRouter.spawn(
          ChildProcess.make(
            "git",
            ["worktree", "add", "--no-checkout", "--detach", "/w/.wt/fixture/main", packed.tip],
            {
              cwd: "/w/fixture",
            },
          ) as ChildProcess.Command,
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
    expect(directCollision.exitCode).toBe(128);
    expect(directCollision.stderr).toContain("is a Tombstone");
    expect(registry.get(".wt/fixture/main")?.state).toBe("tombstoned");
    expect(getWs(".wt/fixture/main")).toBeDefined();
  });

  it("never touches an unlisted or tombstoned Workspace DO and keeps ordinary passive reads passive", async () => {
    const { originDir, senderDir, cloudProjectDir } = setupRepos("isolation-and-passive");
    const handoffId = "handoff-unlisted";
    const packed = await packFromSender(senderDir, handoffId);

    const { registry, getWs, rpcTouched } = makeCloudHarness(originDir, cloudProjectDir);
    expect(getWs("fixture").running).toBe(false);

    // Unlisted Workspace path must fail without invoking any Workspace DO RPC.
    const unlistedFailure = await applyUploadedBundle({
      packed,
      handoffId,
      repoRoot: "/w/unlisted-project",
      worktreePath: "/w/.wt/unlisted-project/main",
    }).catch((error: unknown) => error);
    expect(unlistedFailure).toBeInstanceOf(Error);
    expect(rpcTouched).toEqual([]);

    // Tombstoned project Workspace must likewise fail without invoking any Workspace DO RPC.
    registry.setState("fixture", "tombstoned", { deletedAt: Date.now(), purgeAfter: null });
    const tombstonedFailure = await applyUploadedBundle({
      packed,
      handoffId: "handoff-tombstoned-project",
      repoRoot: "/w/fixture",
      worktreePath: "/w/.wt/fixture/main",
    }).catch((error: unknown) => error);
    expect(tombstonedFailure).toBeInstanceOf(Error);
    expect(rpcTouched).toEqual([]);

    // Restore project and verify an ordinary passive `git rev-parse --show-toplevel` still refuses to wake a cold Container.
    registry.setState("fixture", "ready", { deletedAt: null, purgeAfter: null });
    const passive = await Effect.runPromise(
      Effect.gen(function* () {
        const handle = yield* ProcessRouter.spawn(
          ChildProcess.make("git", ["rev-parse", "--show-toplevel"], { cwd: "/w/fixture" }) as ChildProcess.Command,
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
    expect(getWs("fixture").running).toBe(false);
  });
});
