// t3's `HandoffGit` and `HandoffImport` adapted for the Cloud Environment's Workspaces (fragility U124):
//
// 1. `layerCloudHandoffGit` scopes internal router env markers via a fiber-local `Context.Reference` around `apply`
//    (and its returned `undo`) so handoff git reads wake a cold Container (`GIT_START_CONTAINER_ENV`), `worktreeAdd`
//    carries snapshot/index refs (`WORKTREE_EXTRA_REFS_ENV`) and moved subagent branches (`WORKTREE_CARRY_BRANCHES_ENV`)
//    into the new Worktree Workspace's separate clone, and rollback removals purge instead of tombstoning
//    (`WORKTREE_PURGE_ON_REMOVE_ENV`). Background polls remain passive.
// 2. `apply` resolves the target project through `locate()` (never reaching an unlisted or non-resolving Workspace DO),
//    stages the uploaded bundle from the Environment DO's State directory into `/workspace/.t3flare/tmp/` with a
//    per-attempt random suffix in 4 MiB chunks (under DO RPC's 32 MiB limit), and removes it in `Effect.ensuring`.
// 3. Submodule verification paths strictly below the new `worktreePath` are answered against the Worktree Container's
//    disk via `rpc.exec` so `.git/modules` and `<subPath>/**` remain Container-only (`containerOnly.ts`).
// 4. `layerCloudHandoffImport` makes `HandoffImport`'s collision probe (`fileSystem.exists(preferred)`) treat a
//    tombstoned or deleting Worktree Workspace root as occupied, so a fresh handoff on the same branch lands at
//    `${preferred}-${handoffId.slice(0, 8)}` without disturbing the Tombstone.
import {
  fromWorkspace,
  HARNESS_ROOT,
  normalize,
  REPO_ROOT,
  toWorkspace,
  type FsAnswer,
} from "@t3flare/workspace-client";
import * as ByteSize from "effect/ByteSize";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as HandoffGit from "t3/src/peer/handoff/HandoffGit.ts";
import * as HandoffImport from "t3/src/peer/handoff/HandoffImport.ts";
import * as VcsProcess from "t3/src/vcs/VcsProcess.ts";

import { environmentServices } from "../agents/bindings.ts";
import {
  GIT_START_CONTAINER_ENV,
  WORKTREE_CARRY_BRANCHES_ENV,
  WORKTREE_EXTRA_REFS_ENV,
  WORKTREE_PURGE_ON_REMOVE_ENV,
} from "../agents/gitRoutes.ts";
import { locate, type Located } from "../agents/workspaceClient.ts";

/**
 * Sanity bound (ADR-0048) for streaming an uploaded handoff bundle from the Environment DO's State directory into a
 * project Workspace DO: 4 MiB per RPC stays well below Cloudflare DO RPC's 32 MiB message limit while matching
 * `StateStore.CHUNK_BYTES` and `WorkspaceDO`'s peer copy chunk size.
 */
const BUNDLE_STAGE_CHUNK_BYTES = 4 * 1024 * 1024;

interface HandoffVcsContext {
  readonly startContainer: boolean;
  readonly worktreeExtraRefs: ReadonlyArray<string>;
  readonly worktreeCarryBranches: ReadonlyArray<{ readonly branch: string; readonly commit: string }>;
  readonly purgeWorktreeOnRemove: boolean;
  /** Normalized `worktreePath` during `apply`; paths strictly below it check the Worktree Container's disk. */
  readonly containerFsWorktreeRoot: string | null;
}

const DEFAULT_HANDOFF_VCS_CONTEXT: HandoffVcsContext = {
  startContainer: false,
  worktreeExtraRefs: [],
  worktreeCarryBranches: [],
  purgeWorktreeOnRemove: false,
  containerFsWorktreeRoot: null,
};

const HandoffVcsContextRef = Context.Reference<HandoffVcsContext>("t3flare/t3/HandoffVcsContext", {
  defaultValue: () => DEFAULT_HANDOFF_VCS_CONTEXT,
});

const handoffRef = (handoffId: string, name: string) => `refs/t3code/handoff/${handoffId}/${name}`;

const shellWord = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

const randomHex = (byteLength: number): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(byteLength)), (byte) => byte.toString(16).padStart(2, "0")).join("");

const digestOf = (text: string) =>
  Effect.promise(async () => {
    const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
    return Array.from(bytes.subarray(0, 12), (byte) => byte.toString(16).padStart(2, "0")).join("");
  });

const fsErrorOf = (answer: FsAnswer<unknown>): string | undefined =>
  "ok" in answer ? undefined : `${answer.error}: ${answer.message}`.trim();

const readBundleError = (cause: unknown) =>
  new HandoffGit.HandoffGitStepError({
    step: "bundle",
    detail: "Could not read the uploaded handoff bundle.",
    cause,
  });

/**
 * Copies `bundlePath` (in the Environment DO's State directory) into Workspace `project` at `stagedPath` in 4 MiB
 * chunks, without holding the whole bundle in memory.
 */
const stageBundle = Effect.fn("t3flare.HandoffGit.stageBundle")(function* (
  fileSystem: FileSystem.FileSystem,
  project: Located,
  bundlePath: string,
  stagedPath: string,
) {
  const writeChunk = (data: Uint8Array, append: boolean) =>
    Effect.tryPromise({
      try: () =>
        project.rpc.fs({
          op: "write",
          path: stagedPath,
          data,
          ...(append ? { options: { append: true } } : {}),
        }),
      catch: (cause) =>
        new HandoffGit.HandoffGitStepError({
          step: "bundle",
          detail: `Could not transfer handoff bundle to Workspace ${project.id}.`,
          cause,
        }),
    }).pipe(
      Effect.flatMap((answer) => {
        const failure = fsErrorOf(answer);
        return failure === undefined
          ? Effect.void
          : Effect.fail(
              new HandoffGit.HandoffGitStepError({
                step: "bundle",
                detail: `Could not write handoff bundle to Workspace ${project.id}: ${failure}`,
              }),
            );
      }),
    );

  yield* Effect.scoped(
    Effect.gen(function* () {
      const file = yield* fileSystem.open(bundlePath, { flag: "r" }).pipe(Effect.mapError(readBundleError));
      let wrote = false;
      while (true) {
        const chunk = yield* file.readAlloc(BUNDLE_STAGE_CHUNK_BYTES).pipe(Effect.mapError(readBundleError));
        if (Option.isNone(chunk)) break;
        yield* writeChunk(chunk.value, wrote);
        wrote = true;
      }
      if (!wrote) {
        yield* writeChunk(new Uint8Array(0), false);
      }
    }),
  );
});

const removeStagedBundle = (project: Located, stagedPath: string) =>
  Effect.tryPromise({
    try: () => project.rpc.fs({ op: "remove", path: stagedPath, options: { force: true } }),
    catch: () => undefined,
  }).pipe(Effect.ignore);

const fsPlatformError = (
  method: string,
  path: string,
  tag: "NotFound" | "BadResource" | "Unknown",
  description: string,
) => PlatformError.systemError({ _tag: tag, module: "FileSystem", method, pathOrDescriptor: path, description });

const containerFileInfo = (kind: FileSystem.File.Type): FileSystem.File.Info => ({
  type: kind,
  mtime: Option.none(),
  atime: Option.none(),
  birthtime: Option.none(),
  dev: 2n,
  ino: Option.none(),
  mode: kind === "Directory" ? 0o755 : 0o644,
  nlink: Option.some(1n),
  uid: Option.some(0),
  gid: Option.some(0),
  rdev: Option.none(),
  size: ByteSize.bytes(0),
  blksize: Option.none(),
  blocks: Option.none(),
});

const containerExec = (at: Located, method: string, path: string, script: string, stdin?: string) =>
  Effect.tryPromise({
    try: () => at.rpc.exec({ script, cwd: REPO_ROOT, ...(stdin === undefined ? {} : { stdin }) }),
    catch: (cause) => fsPlatformError(method, path, "Unknown", `t3flare: Workspace ${at.id}: ${String(cause)}`),
  });

/**
 * Resolves `path` to the active handoff Worktree Workspace only when it sits strictly below `containerFsWorktreeRoot`
 * (used for submodule paths and `.git/modules` probes that stay Container-only under `containerOnly.ts`).
 */
const containerTargetOf = (path: string) =>
  Effect.map(HandoffVcsContextRef, (ctx) => {
    if (ctx.containerFsWorktreeRoot === null) return undefined;
    const normal = normalize(path);
    if (!normal.startsWith(`${ctx.containerFsWorktreeRoot}/`)) return undefined;
    return locate(normal);
  });

const containerStat = (at: Located, method: string, path: string, follow: boolean) =>
  containerExec(
    at,
    method,
    path,
    follow
      ? `p=${shellWord(at.inner)}; if [ -d "$p" ]; then echo D; elif [ -f "$p" ]; then echo F; elif [ -e "$p" ]; then echo O; else exit 2; fi`
      : `p=${shellWord(at.inner)}; if [ -L "$p" ]; then echo S; elif [ -d "$p" ]; then echo D; elif [ -f "$p" ]; then echo F; elif [ -e "$p" ]; then echo O; else exit 2; fi`,
  ).pipe(
    Effect.flatMap((result) => {
      if (result.exitCode === 2) return Effect.fail(fsPlatformError(method, path, "NotFound", "ENOENT"));
      if (result.exitCode !== 0) {
        return Effect.fail(
          fsPlatformError(method, path, "Unknown", result.stderr.trim() || `stat failed (exit ${result.exitCode})`),
        );
      }
      const code = result.stdout.trim();
      const type: FileSystem.File.Type =
        code === "S" ? "SymbolicLink" : code === "D" ? "Directory" : code === "F" ? "File" : "Unknown";
      return Effect.succeed(containerFileInfo(type));
    }),
  );

/**
 * `FileSystem` wrapper private to `HandoffGit.layer`: routes paths strictly below the new handoff worktree to that
 * Worktree Workspace's Container disk so submodule checks and `.git/modules` probes see Container-only files.
 */
const layerHandoffFileSystem = Layer.effect(
  FileSystem.FileSystem,
  Effect.gen(function* () {
    const base = yield* FileSystem.FileSystem;

    const access: FileSystem.FileSystem["access"] = (path, options) =>
      Effect.flatMap(containerTargetOf(path), (at) =>
        at === undefined
          ? base.access(path, options)
          : containerExec(at, "access", path, `test -e ${shellWord(at.inner)}`).pipe(
              Effect.flatMap((result) =>
                result.exitCode === 0
                  ? Effect.void
                  : result.exitCode === 1
                    ? Effect.fail(fsPlatformError("access", path, "NotFound", "ENOENT"))
                    : Effect.fail(
                        fsPlatformError(
                          "access",
                          path,
                          "Unknown",
                          result.stderr.trim() || `test failed (exit ${result.exitCode})`,
                        ),
                      ),
              ),
            ),
      );

    const exists: FileSystem.FileSystem["exists"] = (path) =>
      Effect.flatMap(containerTargetOf(path), (at) =>
        at === undefined
          ? base.exists(path)
          : containerExec(at, "exists", path, `test -e ${shellWord(at.inner)}`).pipe(
              Effect.flatMap((result) =>
                result.exitCode === 0
                  ? Effect.succeed(true)
                  : result.exitCode === 1
                    ? Effect.succeed(false)
                    : Effect.fail(
                        fsPlatformError(
                          "exists",
                          path,
                          "Unknown",
                          result.stderr.trim() || `test failed (exit ${result.exitCode})`,
                        ),
                      ),
              ),
            ),
      );

    const lstat: FileSystem.FileSystem["lstat"] = (path) =>
      Effect.flatMap(containerTargetOf(path), (at) =>
        at === undefined ? base.lstat(path) : containerStat(at, "lstat", path, false),
      );

    const stat: FileSystem.FileSystem["stat"] = (path) =>
      Effect.flatMap(containerTargetOf(path), (at) =>
        at === undefined ? base.stat(path) : containerStat(at, "stat", path, true),
      );

    const realPath: FileSystem.FileSystem["realPath"] = (path) =>
      Effect.flatMap(containerTargetOf(path), (at) =>
        at === undefined
          ? base.realPath(path)
          : containerExec(at, "realPath", path, `realpath ${shellWord(at.inner)}`).pipe(
              Effect.flatMap((result) =>
                result.exitCode === 0
                  ? Effect.succeed(fromWorkspace(at.id, result.stdout.trim()))
                  : Effect.fail(
                      fsPlatformError("realPath", path, "NotFound", result.stderr.trim() || "realpath failed"),
                    ),
              ),
            ),
      );

    const readDirectory: FileSystem.FileSystem["readDirectory"] = (path, options) =>
      Effect.flatMap(containerTargetOf(path), (at) =>
        at === undefined || options?.recursive === true
          ? base.readDirectory(path, options)
          : containerExec(
              at,
              "readDirectory",
              path,
              `p=${shellWord(at.inner)}; if [ ! -e "$p" ]; then exit 2; elif [ ! -d "$p" ]; then exit 3; else ls -A1 "$p"; fi`,
            ).pipe(
              Effect.flatMap((result) =>
                result.exitCode === 0
                  ? Effect.succeed(result.stdout.split("\n").filter((entry) => entry !== ""))
                  : result.exitCode === 2
                    ? Effect.fail(fsPlatformError("readDirectory", path, "NotFound", "ENOENT"))
                    : result.exitCode === 3
                      ? Effect.fail(fsPlatformError("readDirectory", path, "BadResource", "ENOTDIR"))
                      : Effect.fail(
                          fsPlatformError(
                            "readDirectory",
                            path,
                            "Unknown",
                            result.stderr.trim() || `readdir failed (exit ${result.exitCode})`,
                          ),
                        ),
              ),
            ),
      );

    const makeDirectory: FileSystem.FileSystem["makeDirectory"] = (path, options) =>
      Effect.flatMap(containerTargetOf(path), (at) =>
        at === undefined
          ? base.makeDirectory(path, options)
          : containerExec(
              at,
              "makeDirectory",
              path,
              `mkdir ${options?.recursive === true ? "-p " : ""}-- ${shellWord(at.inner)}`,
            ).pipe(
              Effect.flatMap((result) =>
                result.exitCode === 0
                  ? Effect.void
                  : Effect.fail(
                      fsPlatformError("makeDirectory", path, "BadResource", result.stderr.trim() || "mkdir failed"),
                    ),
              ),
            ),
      );

    const writeFileString: FileSystem.FileSystem["writeFileString"] = (path, data, options) =>
      Effect.flatMap(containerTargetOf(path), (at) =>
        at === undefined
          ? base.writeFileString(path, data, options)
          : containerExec(
              at,
              "writeFileString",
              path,
              `mkdir -p -- "$(dirname ${shellWord(at.inner)})" && cat > ${shellWord(at.inner)}`,
              data,
            ).pipe(
              Effect.flatMap((result) =>
                result.exitCode === 0
                  ? Effect.void
                  : Effect.fail(
                      fsPlatformError("writeFileString", path, "BadResource", result.stderr.trim() || "write failed"),
                    ),
              ),
            ),
      );

    const remove: FileSystem.FileSystem["remove"] = (path, options) =>
      Effect.flatMap(containerTargetOf(path), (at) =>
        at === undefined
          ? base.remove(path, options)
          : containerExec(
              at,
              "remove",
              path,
              `rm ${options?.recursive === true ? "-r " : ""}${options?.force === true ? "-f " : ""}-- ${shellWord(at.inner)}`,
            ).pipe(
              Effect.flatMap((result) =>
                result.exitCode === 0
                  ? Effect.void
                  : Effect.fail(fsPlatformError("remove", path, "BadResource", result.stderr.trim() || "rm failed")),
              ),
            ),
      );

    return FileSystem.FileSystem.of({
      ...base,
      access,
      exists,
      lstat,
      stat,
      realPath,
      readDirectory,
      makeDirectory,
      writeFileString,
      remove,
    });
  }),
);

/** Wraps `VcsProcess` so git calls inside a scoped handoff carry the router's internal start/extra-refs flags. */
const layerHandoffVcsProcess = Layer.effect(
  VcsProcess.VcsProcess,
  Effect.gen(function* () {
    const base = yield* VcsProcess.VcsProcess;
    return VcsProcess.VcsProcess.of({
      run: Effect.fn("t3flare.HandoffGit.vcsRun")(function* (input) {
        const ctx = yield* HandoffVcsContextRef;
        if (
          !ctx.startContainer &&
          ctx.worktreeExtraRefs.length === 0 &&
          ctx.worktreeCarryBranches.length === 0 &&
          !ctx.purgeWorktreeOnRemove
        ) {
          return yield* base.run(input);
        }
        return yield* base.run({
          ...input,
          env: {
            ...input.env,
            ...(ctx.startContainer ? { [GIT_START_CONTAINER_ENV]: "1" } : {}),
            ...(ctx.worktreeExtraRefs.length > 0
              ? { [WORKTREE_EXTRA_REFS_ENV]: JSON.stringify(ctx.worktreeExtraRefs) }
              : {}),
            ...(ctx.worktreeCarryBranches.length > 0
              ? { [WORKTREE_CARRY_BRANCHES_ENV]: JSON.stringify(ctx.worktreeCarryBranches) }
              : {}),
            ...(ctx.purgeWorktreeOnRemove ? { [WORKTREE_PURGE_ON_REMOVE_ENV]: "1" } : {}),
          },
        });
      }),
    });
  }),
);

/** t3's `HandoffGit`, adapted for remote handoff import into the Cloud Environment's Workspaces. */
export const layerCloudHandoffGit = Layer.effect(
  HandoffGit.HandoffGit,
  Effect.gen(function* () {
    const stock = yield* HandoffGit.HandoffGit;
    const fileSystem = yield* FileSystem.FileSystem;

    const apply: HandoffGit.HandoffGit["Service"]["apply"] = Effect.fn("t3flare.HandoffGit.apply")(function* (input) {
      // Only touch a listed, resolving Workspace DO (`locate`); unlisted/tombstoned paths fall through to stock
      // (which hits `processRouter`'s `no-workspace` error without instantiating any DO).
      const project = locate(normalize(input.repoRoot));
      if (project === undefined) return yield* stock.apply(input);

      const extraRefs = [handoffRef(input.handoffId, "snapshot"), handoffRef(input.handoffId, "index")];
      const carryBranches = input.extras ?? [];
      const needsStage = toWorkspace(input.bundlePath)?.id !== project.id;
      const stagedPath = needsStage
        ? `${HARNESS_ROOT}/tmp/handoff-${yield* digestOf(`${input.handoffId}\0${input.bundlePath}`)}-${randomHex(6)}.bundle`
        : input.bundlePath;

      const worktreeRoot = normalize(input.worktreePath);
      const runApply = Effect.gen(function* () {
        if (needsStage) {
          yield* stageBundle(fileSystem, project, input.bundlePath, stagedPath);
        }
        const applied = yield* stock.apply({
          ...input,
          bundlePath: stagedPath,
        });
        return {
          ...applied,
          undo: applied.undo.pipe(
            Effect.provideService(HandoffVcsContextRef, {
              startContainer: true,
              worktreeExtraRefs: [],
              worktreeCarryBranches: [],
              purgeWorktreeOnRemove: true,
              containerFsWorktreeRoot: null,
            }),
          ),
        };
      }).pipe(
        Effect.provideService(HandoffVcsContextRef, {
          startContainer: true,
          worktreeExtraRefs: extraRefs,
          worktreeCarryBranches: carryBranches,
          purgeWorktreeOnRemove: true,
          containerFsWorktreeRoot: worktreeRoot,
        }),
      );

      return yield* needsStage ? runApply.pipe(Effect.ensuring(removeStagedBundle(project, stagedPath))) : runApply;
    });

    return HandoffGit.HandoffGit.of({
      canPack: stock.canPack,
      pack: stock.pack,
      apply,
    });
  }),
).pipe(
  Layer.provide(HandoffGit.layer.pipe(Layer.provide(Layer.merge(layerHandoffVcsProcess, layerHandoffFileSystem)))),
);

/** Whether `path` names a Worktree Workspace root whose registry row is `tombstoned` or `deleting`. */
const isOccupiedNonResolvingWorktree = (path: string): boolean => {
  const target = toWorkspace(path);
  if (target === null || target.inner !== REPO_ROOT || !target.id.startsWith(".wt/")) return false;
  const row = environmentServices().workspaces.get(target.id);
  return row !== undefined && (row.state === "tombstoned" || row.state === "deleting");
};

/**
 * `FileSystem` wrapper private to `HandoffImport.layer`: reports tombstoned/deleting Worktree Workspace roots as
 * existing so `HandoffImport.applyBundle` avoids colliding with a Tombstone and suffixes `-${handoffId.slice(0, 8)}`.
 */
const layerHandoffImportFileSystem = Layer.effect(
  FileSystem.FileSystem,
  Effect.gen(function* () {
    const base = yield* FileSystem.FileSystem;
    return FileSystem.FileSystem.of({
      ...base,
      access: (path, options) => (isOccupiedNonResolvingWorktree(path) ? Effect.void : base.access(path, options)),
      exists: (path) => (isOccupiedNonResolvingWorktree(path) ? Effect.succeed(true) : base.exists(path)),
    });
  }),
);

/** t3's `HandoffImport` with Tombstone-aware worktree path collision avoidance. */
export const layerCloudHandoffImport = HandoffImport.layer.pipe(Layer.provide(layerHandoffImportFileSystem));
