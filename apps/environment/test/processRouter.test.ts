// @effect-diagnostics globalDate:off
// The process router's GitHub token scoping and stderr secret masking / marker neutralisation (SPI-1182, SPI-1398).
import { describe, expect, it } from "vitest";

import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";

import { CONTAINER_GITHUB_PERMISSIONS, ENVIRONMENT_GITHUB_PERMISSIONS } from "@t3flare/github-app/permissions";
import { cloneFailureStderr, MOUNT_FILE_LIMIT_MESSAGE } from "@t3flare/workspace-client";
import { bindEnvironmentServices, type EnvironmentServices } from "../src/agents/bindings.ts";
import { T3FLARE_FATAL } from "../src/agents/gitRoutes.ts";
import type { MintRequest } from "../src/agents/github.ts";
import { spawn, workspaceGitHubToken } from "../src/agents/processRouter.ts";
import type { WorkspaceRecord } from "../src/agents/workspaces.ts";
import { CLI_UPDATE_COMMAND, CLI_UPDATE_TOKEN_ENV, cliUpdateToken } from "../src/updates/cliUpdate.ts";
import type { InPlaceCliUpdater } from "../src/updates/inPlaceCliUpdate.ts";

const workspace = (owner: string, name: string): WorkspaceRecord =>
  ({
    id: name,
    host: "github.com",
    owner,
    name,
    cloneUrl: `https://github.com/${owner}/${name}.git`,
    createdAt: 0,
    state: "ready",
    workflows: false,
    kind: "project",
    parent: null,
    branch: null,
    unreferencedSince: null,
    deletedAt: null,
    purgeAfter: null,
    lastError: null,
  }) as unknown as WorkspaceRecord;

/** Runs `<name> <args>` through the router's spawner: its exit code, stdout and stderr. */
const run = (name: string, args: ReadonlyArray<string>, cwd?: string) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const handle = yield* spawn(
        ChildProcess.make(name, [...args], cwd === undefined ? {} : { cwd }) as ChildProcess.Command,
      );
      const text = <E>(stream: Stream.Stream<Uint8Array, E>) =>
        Stream.runFold(
          stream,
          () => "",
          (acc, bytes) => acc + new TextDecoder().decode(bytes),
        );
      const stdout = yield* text(handle.stdout);
      const stderr = yield* text(handle.stderr);
      const exitCode = yield* handle.exitCode;
      return { exitCode, stdout, stderr };
    }).pipe(Effect.scoped),
  );

/** The Environment's services with these Workspaces and a minter that records what it is asked for. */
const bindMinting = (records: ReadonlyArray<WorkspaceRecord>, requests: Array<MintRequest>) =>
  bindEnvironmentServices({
    workspaces: { list: () => records, resolve: (id: string) => records.find((ws) => ws.id === id) },
    github: () => ({
      live: () => [],
      mint: async (request: MintRequest) => {
        requests.push(request);
        return { token: `token:${request.owner}/${request.repositories.join(",")}`, expiresAt: Date.now() + 3_600_000 };
      },
    }),
  } as unknown as EnvironmentServices);

// SPI-1398 widened only t3's repository lookups (`t3/repositoryLookup.ts`): the other tokens keep their scope.
describe("the GitHub tokens' scope", () => {
  it("`gh auth token` names only the first owner's Workspaces' repos, and has none before the first Workspace", async () => {
    const requests: Array<MintRequest> = [];
    bindMinting([workspace("acme", "web"), workspace("acme", "api"), workspace("other", "lib")], requests);
    const answer = await run("gh", ["auth", "token", "--hostname", "github.com"]);
    expect(answer).toEqual({ exitCode: 0, stdout: "token:acme/web,api\n", stderr: "" });
    expect(requests).toEqual([
      { owner: "acme", repositories: ["web", "api"], permissions: ENVIRONMENT_GITHUB_PERMISSIONS },
    ]);

    requests.length = 0;
    bindMinting([], requests);
    const empty = await run("gh", ["auth", "token", "--hostname", "github.com"]);
    expect(empty.exitCode).toBe(1);
    expect(requests).toEqual([]);
  });

  it("a Container's token (agents' git and gh) is still its Workspace's one repo", async () => {
    const requests: Array<MintRequest> = [];
    bindMinting([workspace("acme", "web"), workspace("acme", "api")], requests);
    const minted = await workspaceGitHubToken("web");
    expect(minted?.repo).toEqual({ owner: "acme", name: "web" });
    expect(requests).toEqual([{ owner: "acme", repositories: ["web"], permissions: CONTAINER_GITHUB_PERMISSIONS }]);
  });
});

describe("the router's refusals and clone stderr masking", () => {
  it("strips live GitHub tokens and URL credentials from refusals on one line", async () => {
    const token = "ghs_liveTokenForThisTest";
    bindEnvironmentServices({
      workspaces: { list: () => [workspace("ian-pascoe", "t3flare")] },
      github: () => ({ live: () => [token] }),
    } as unknown as EnvironmentServices);
    const answer = await run("git", ["worktree", "add", "--", `/tmp/elsewhere\n${token}`, "main"], "/w/t3flare");
    expect(answer.exitCode).toBe(128);
    expect(answer.stderr.startsWith(T3FLARE_FATAL)).toBe(true);
    expect(answer.stderr).toMatch(/^[^\n]*\n$/);
    expect(answer.stderr).toContain("/tmp/elsewhere ***");
    expect(answer.stderr).not.toContain(token);

    const urlAnswer = await run(
      "git",
      ["worktree", "add", "--", "https://user:pass@host/o/r.git", "main"],
      "/w/t3flare",
    );
    expect(urlAnswer.stderr.startsWith(T3FLARE_FATAL)).toBe(true);
    expect(urlAnswer.stderr).toContain("https://***@host/o/r.git");
    expect(urlAnswer.stderr).not.toContain("user:pass");
  });

  it("neutralises the router's marker and strips live tokens from Container clone stderr", async () => {
    const token = "ghs_liveTokenForThisTest";
    bindEnvironmentServices({
      workspaces: {
        list: () => [],
        get: () => undefined,
        create: () => undefined,
        remove: () => undefined,
        setState: () => undefined,
      },
      github: () => ({ live: () => [token] }),
      agents: {
        WORKSPACES: {
          idFromName: (name: string) => name,
          get: () => ({
            clone: async () => ({
              ran: true,
              exitCode: 128,
              stderr: `${T3FLARE_FATAL}from a hook ${token}\nfatal: denied\n`,
              ms: 0,
            }),
          }),
        },
      },
    } as unknown as EnvironmentServices);
    const answer = await run("git", ["clone", "https://github.com/ian-pascoe/repo.git", "repo"], "/w");
    expect(answer.exitCode).toBe(128);
    expect(answer.stderr).toBe(` ${T3FLARE_FATAL}from a hook ***\nfatal: denied\n`);
  });

  it("a clone stopped at the mount's 256 MiB limit gets the router's own trusted line, not a Container marker line", async () => {
    bindEnvironmentServices({
      workspaces: {
        list: () => [],
        get: () => undefined,
        create: () => undefined,
        remove: () => undefined,
        setState: () => undefined,
      },
      github: () => ({ live: () => [] }),
      agents: {
        WORKSPACES: {
          idFromName: (name: string) => name,
          get: () => ({
            clone: async () => ({
              ran: true,
              exitCode: 128,
              stderr: `Cloning into 'repo'...\nfatal: write error: File too large\n${T3FLARE_FATAL}spoofed from the Container\n`,
              ms: 0,
              mountLimit: "mount-file-size",
            }),
          }),
        },
      },
    } as unknown as EnvironmentServices);
    const answer = await run("git", ["clone", "https://github.com/ian-pascoe/repo.git", "repo"], "/w");
    expect(answer.exitCode).toBe(128);
    // Only one line carries the router's marker: its own, naming the limit and its value, and the explanation appears
    // once in trimmed stderr lines (which t3's SourceControlRepositoryService joins into its clone error detail).
    const lines = answer.stderr.split("\n");
    const trusted = lines.filter((line) => line.startsWith(T3FLARE_FATAL));
    expect(trusted).toEqual([`${T3FLARE_FATAL}${MOUNT_FILE_LIMIT_MESSAGE}`]);
    expect(trusted[0]).toContain("256 MiB");
    expect(lines.filter((line) => line.trim().includes(MOUNT_FILE_LIMIT_MESSAGE))).toHaveLength(1);
    expect(answer.stderr).toContain(` ${T3FLARE_FATAL}spoofed from the Container`);
    expect(answer.stderr).toContain("fatal: write error: File too large\n");
  });

  it("a worktree clone stopped at the mount's 256 MiB limit names the limit once with no nested marker", async () => {
    const parent = workspace("ian-pascoe", "t3flare");
    bindEnvironmentServices({
      workspaces: {
        list: () => [parent],
        resolve: (id: string) => (id === "t3flare" ? parent : undefined),
        get: (id: string) => (id === "t3flare" ? parent : undefined),
        createWorktree: () => undefined,
        setState: () => undefined,
        worktreesOf: () => [],
      },
      github: () => ({ live: () => [] }),
      agents: {
        WORKSPACES: {
          idFromName: (name: string) => name,
          get: () => ({
            worktreeClone: async () => ({
              ok: false,
              tips: [],
              error: cloneFailureStderr(128, "fatal: write error: File too large\n"),
            }),
          }),
        },
      },
    } as unknown as EnvironmentServices);
    const answer = await run("git", ["worktree", "add", "--", "/w/.wt/t3flare/feature", "main"], "/w/t3flare");
    expect(answer.exitCode).toBe(128);
    expect(answer.stderr.startsWith(T3FLARE_FATAL)).toBe(true);
    expect(answer.stderr).toContain(MOUNT_FILE_LIMIT_MESSAGE);
    // Only the outer router prefix carries `fatal: t3flare:`, never a nested marker mid-line.
    expect(answer.stderr.slice(T3FLARE_FATAL.length)).not.toContain(T3FLARE_FATAL);
  });

  it("a clone answer without the limit flag adds no router line, even when its stderr says File too large", async () => {
    bindEnvironmentServices({
      workspaces: {
        list: () => [],
        get: () => undefined,
        create: () => undefined,
        remove: () => undefined,
        setState: () => undefined,
      },
      github: () => ({ live: () => [] }),
      agents: {
        WORKSPACES: {
          idFromName: (name: string) => name,
          get: () => ({
            clone: async () => ({ ran: true, exitCode: 128, stderr: "fatal: write error: File too large\n", ms: 0 }),
          }),
        },
      },
    } as unknown as EnvironmentServices);
    const answer = await run("git", ["clone", "https://github.com/ian-pascoe/repo.git", "repo"], "/w");
    expect(answer.exitCode).toBe(128);
    expect(answer.stderr).toBe("fatal: write error: File too large\n");
  });
});

describe("streaming CLI update spawns and kill cancellation", () => {
  it("streams progress chunks on stdout before exit, reports isRunning, and cancels via kill()", async () => {
    const token = cliUpdateToken();
    let aborted = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => void (release = resolve));

    const fakeUpdater: InPlaceCliUpdater = {
      isActive: () => false,
      run: async (_cli, options) => {
        options?.onProgress?.("Builder (Codex 0.180.0): installing CLI override…");
        await new Promise<void>((resolve) => {
          if (options?.signal?.aborted) {
            aborted = true;
            resolve();
            return;
          }
          options?.signal?.addEventListener(
            "abort",
            () => {
              aborted = true;
              resolve();
            },
            { once: true },
          );
          void gate.then(resolve);
        });
        if (aborted) return { exitCode: 130, stdout: "", stderr: "canceled\n" };
        return { exitCode: 0, stdout: "Updated Codex.\n", stderr: "" };
      },
    };
    bindEnvironmentServices({
      github: () => ({ live: () => [] }),
      inPlaceCliUpdates: fakeUpdater,
    } as unknown as EnvironmentServices);

    const streamed = await Effect.runPromise(
      Effect.gen(function* () {
        const handle = yield* spawn(
          ChildProcess.make(CLI_UPDATE_COMMAND, ["codex"], {
            env: { [CLI_UPDATE_TOKEN_ENV]: token },
          }) as ChildProcess.Command,
        );
        const runningAtStart = yield* handle.isRunning;
        const firstChunk = yield* Stream.runHead(handle.stdout.pipe(Stream.take(1)));
        yield* handle.kill();
        const exitCode = yield* handle.exitCode;
        const runningAtEnd = yield* handle.isRunning;
        return {
          runningAtStart,
          runningAtEnd,
          firstText: firstChunk._tag === "Some" ? new TextDecoder().decode(firstChunk.value) : "",
          exitCode,
        };
      }).pipe(Effect.scoped),
    );
    release();
    expect(streamed.runningAtStart).toBe(true);
    expect(streamed.firstText).toBe("Builder (Codex 0.180.0): installing CLI override…\n");
    expect(aborted).toBe(true);
    expect(streamed.exitCode).toBe(130);
    expect(streamed.runningAtEnd).toBe(false);
  });

  it("propagates a pre-aborted Effect.abortSignal immediately to runCliUpdate", async () => {
    const token = cliUpdateToken();
    let seenAbortedAtCall: boolean | undefined;
    const fakeUpdater: InPlaceCliUpdater = {
      isActive: () => false,
      run: async (_cli, options) => {
        seenAbortedAtCall = options?.signal?.aborted;
        return options?.signal?.aborted
          ? { exitCode: 130, stdout: "", stderr: "canceled\n" }
          : { exitCode: 0, stdout: "ok\n", stderr: "" };
      },
    };
    bindEnvironmentServices({
      github: () => ({ live: () => [] }),
      inPlaceCliUpdates: fakeUpdater,
    } as unknown as EnvironmentServices);

    const exitCode = await Effect.runPromise(
      Effect.gen(function* () {
        const closedScope = yield* Scope.make();
        yield* Scope.close(closedScope, Exit.void);
        const handle = yield* spawn(
          ChildProcess.make(CLI_UPDATE_COMMAND, ["codex"], {
            env: { [CLI_UPDATE_TOKEN_ENV]: token },
          }) as ChildProcess.Command,
        ).pipe(Scope.provide(closedScope));
        return yield* handle.exitCode;
      }),
    );

    expect(seenAbortedAtCall).toBe(true);
    expect(exitCode).toBe(130);
  });
});
