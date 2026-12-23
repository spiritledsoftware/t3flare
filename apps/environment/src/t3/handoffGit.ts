// t3's `HandoffGit` service over the Cloud Environment's Workspaces:
//
// 1. `canPack(cwd)` checks a Workspace's `HEAD` through `worktreeHead()` without starting a stopped Container, so
//    opening the Move-thread menu on a cold Workspace answers accurately without waking it.
// 2. `apply(input)` (and `pack(input)`) runs its git commands with `GIT_START_CONTAINER_ENV=1` on a fiber-local
//    `VcsProcess` wrapper so read-only git steps (`rev-parse`, `config`, `worktree list`, `ls-tree`, …) start a cold
//    project/worktree Container instead of failing with `container_stopped` (`git rev-parse failed.`), while leaving
//    background polls passive.
// 3. `apply(input)` stages the uploaded bundle from the Environment DO's State directory into the project Workspace's
//    `/workspace/.t3flare/tmp/` in 4 MiB chunks (under DO RPC's 32 MiB limit) so the Container's git can verify and
//    fetch it, and passes the temporary handoff snapshot/index refs via `WORKTREE_EXTRA_REFS_ENV` so `worktreeAdd`
//    carries those objects into the new Worktree Workspace's separate clone.
import { HARNESS_ROOT, isUnderW, toWorkspace } from "@t3flare/workspace-client";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HandoffGit from "t3/src/peer/handoff/HandoffGit.ts";
import * as VcsProcess from "t3/src/vcs/VcsProcess.ts";

import { GIT_START_CONTAINER_ENV, WORKTREE_EXTRA_REFS_ENV } from "../agents/gitRoutes.ts";
import { workspaceRpc } from "../agents/workspaceClient.ts";

/**
 * Sanity bound (ADR-0048) for streaming an uploaded handoff bundle from the Environment DO's State directory into a
 * project Workspace DO: 4 MiB per RPC stays well below Cloudflare DO RPC's 32 MiB message limit while matching
 * `StateStore.CHUNK_BYTES` and `WorkspaceDO`'s peer copy chunk size.
 */
const BUNDLE_STAGE_CHUNK_BYTES = 4 * 1024 * 1024;

interface HandoffVcsContext {
  readonly startContainer: boolean;
  readonly worktreeExtraRefs: ReadonlyArray<string>;
}

const DEFAULT_HANDOFF_VCS_CONTEXT: HandoffVcsContext = {
  startContainer: false,
  worktreeExtraRefs: [],
};

const HandoffVcsContextRef = Context.Reference<HandoffVcsContext>("t3flare/t3/HandoffVcsContext", {
  defaultValue: () => DEFAULT_HANDOFF_VCS_CONTEXT,
});

const handoffRef = (handoffId: string, name: string) => `refs/t3code/handoff/${handoffId}/${name}`;

const failureMessage = (answer: unknown): string | undefined =>
  answer !== null && typeof answer === "object" && "ok" in answer
    ? undefined
    : `${(answer as { error?: string } | undefined)?.error ?? "no answer"}: ${(answer as { message?: string } | undefined)?.message ?? ""}`.trim();

const digestOf = (text: string) =>
  Effect.promise(async () => {
    const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
    return Array.from(bytes.subarray(0, 12), (byte) => byte.toString(16).padStart(2, "0")).join("");
  });

/**
 * Copies `bundlePath` (in the Environment DO's State directory) into Workspace `workspaceId` at `stagedPath` in 4 MiB
 * chunks, without holding the whole bundle in memory.
 */
const stageBundle = Effect.fn("t3flare.HandoffGit.stageBundle")(function* (
  fileSystem: FileSystem.FileSystem,
  workspaceId: string,
  bundlePath: string,
  stagedPath: string,
) {
  const rpc = workspaceRpc(workspaceId);
  const writeChunk = (data: Uint8Array, append: boolean) =>
    Effect.tryPromise({
      try: () =>
        rpc.fs({
          op: "write",
          path: stagedPath,
          data,
          ...(append ? { options: { append: true } } : {}),
        }),
      catch: (cause) =>
        new HandoffGit.HandoffGitStepError({
          step: "bundle",
          detail: `Could not transfer handoff bundle to Workspace ${workspaceId}.`,
          cause,
        }),
    }).pipe(
      Effect.flatMap((answer) => {
        const failure = failureMessage(answer);
        return failure === undefined
          ? Effect.void
          : Effect.fail(
              new HandoffGit.HandoffGitStepError({
                step: "bundle",
                detail: `Could not write handoff bundle to Workspace ${workspaceId}: ${failure}`,
              }),
            );
      }),
    );

  yield* Effect.scoped(
    Effect.gen(function* () {
      const file = yield* fileSystem.open(bundlePath, { flag: "r" }).pipe(
        Effect.mapError(
          (cause) =>
            new HandoffGit.HandoffGitStepError({
              step: "bundle",
              detail: "Could not read the uploaded handoff bundle.",
              cause,
            }),
        ),
      );
      let wrote = false;
      while (true) {
        const chunk = yield* file.readAlloc(BUNDLE_STAGE_CHUNK_BYTES).pipe(
          Effect.mapError(
            (cause) =>
              new HandoffGit.HandoffGitStepError({
                step: "bundle",
                detail: "Could not read the uploaded handoff bundle.",
                cause,
              }),
          ),
        );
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

const removeStagedBundle = (workspaceId: string, stagedPath: string) =>
  Effect.tryPromise({
    try: () => workspaceRpc(workspaceId).fs({ op: "remove", path: stagedPath, options: { force: true } }),
    catch: () => undefined,
  }).pipe(Effect.ignore);

/** Wraps `VcsProcess` so git calls inside a scoped handoff carry the router's internal start/extra-refs flags. */
const layerHandoffVcsProcess = Layer.effect(
  VcsProcess.VcsProcess,
  Effect.gen(function* () {
    const base = yield* VcsProcess.VcsProcess;
    return VcsProcess.VcsProcess.of({
      run: Effect.fn("t3flare.HandoffGit.vcsRun")(function* (input) {
        const ctx = yield* HandoffVcsContextRef;
        if (!ctx.startContainer && ctx.worktreeExtraRefs.length === 0) {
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
          },
        });
      }),
    });
  }),
);

/** t3's `HandoffGit`, adapted for the Cloud Environment's Workspaces and separated Container storage. */
export const layerCloudHandoffGit = Layer.effect(
  HandoffGit.HandoffGit,
  Effect.gen(function* () {
    const stock = yield* HandoffGit.HandoffGit;
    const fileSystem = yield* FileSystem.FileSystem;

    const canPack: HandoffGit.HandoffGit["Service"]["canPack"] = Effect.fn("t3flare.HandoffGit.canPack")(
      function* (cwd) {
        const ws = toWorkspace(cwd);
        if (ws === null) return yield* stock.canPack(cwd);
        const head = yield* Effect.tryPromise({
          try: () => workspaceRpc(ws.id).worktreeHead(),
          catch: () => ({ head: null, branch: null }),
        }).pipe(Effect.orElseSucceed(() => ({ head: null, branch: null })));
        return head.head !== null;
      },
    );

    const pack: HandoffGit.HandoffGit["Service"]["pack"] = (input) =>
      stock.pack(input).pipe(
        Effect.provideService(HandoffVcsContextRef, {
          startContainer: true,
          worktreeExtraRefs: [],
        }),
      );

    const apply: HandoffGit.HandoffGit["Service"]["apply"] = Effect.fn("t3flare.HandoffGit.apply")(function* (input) {
      const project = toWorkspace(input.repoRoot);
      if (project === null) return yield* stock.apply(input);

      const extraRefs = [handoffRef(input.handoffId, "snapshot"), handoffRef(input.handoffId, "index")];
      const needsStage = !isUnderW(input.bundlePath) && !input.bundlePath.startsWith("/workspace/");
      const stagedPath = needsStage
        ? `${HARNESS_ROOT}/tmp/handoff-${yield* digestOf(`${input.handoffId}\0${input.bundlePath}`)}.bundle`
        : input.bundlePath;

      const runApply = Effect.gen(function* () {
        if (needsStage) {
          yield* stageBundle(fileSystem, project.id, input.bundlePath, stagedPath);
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
            }),
          ),
        };
      }).pipe(
        Effect.provideService(HandoffVcsContextRef, {
          startContainer: true,
          worktreeExtraRefs: extraRefs,
        }),
      );

      return yield* needsStage ? runApply.pipe(Effect.ensuring(removeStagedBundle(project.id, stagedPath))) : runApply;
    });

    return HandoffGit.HandoffGit.of({ canPack, pack, apply });
  }),
).pipe(Layer.provide(HandoffGit.layer.pipe(Layer.provide(layerHandoffVcsProcess))));
