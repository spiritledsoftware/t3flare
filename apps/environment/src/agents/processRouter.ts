// @effect-diagnostics globalDate:off effectFnOpportunity:off globalConsole:off
// The Environment's process spawner (step 2a plan, section 2): the Environment DO runs no processes, so every command
// t3 spawns is answered here. `git` in a Workspace (`/w/<id>/…`) runs in that Workspace's Container; t3's clone into
// `/w` makes a Workspace; `gh auth token` is the Environment's own GitHub token (t3's PR features); everything else is
// a missing binary, as in step 1. Every routed command is kept in a short trace (admin `GET /_t3flare/agents/router-trace`).
import {
  describeFailure,
  fromWorkspaceText,
  headBytes,
  isUnderW,
  isWorktreeId,
  MOUNT_FILE_LIMIT_MESSAGE,
  MOUNT_LIMIT,
  normalize,
  REPO_ROOT,
  startRefusal,
  toWorkspace,
  utf8AtLeast,
} from "@t3flare/workspace-client";
import { containerGitHubPermissions, ENVIRONMENT_GITHUB_PERMISSIONS } from "@t3flare/github-app/permissions";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as ChildProcess from "effect/process/ChildProcess";

import * as StateStore from "../platform/stateStore.ts";
import { exitedFields } from "../platform/childProcess.ts";
import { registerRuntimeCleanup } from "../host/memoryCleanup.ts";
import { HTML_BROWSER_KEEP_ALIVE_SECONDS, ROUTER_TRACE_ENTRIES } from "@t3flare/harness-registry";

import { checkpointMsNow, cloneMsNow, environmentServices } from "./bindings.ts";
import {
  cloneRequestOf,
  gitEnvOf,
  gitOutputCapOf,
  gitStartsContainerOf,
  intoWorkspace,
  isRefsSnapshot,
  mayStartContainer,
  parseWorktreeList,
  readScopeOf,
  remoteRepoOf,
  startPointOf,
  subcommandOf,
  T3FLARE_FATAL,
  type WorktreeCommand,
  worktreeCarryBranchesOf,
  worktreeCommandOf,
  type WorktreeEntry,
  worktreeDestinationOf,
  worktreeExtraRefsOf,
  worktreeListPorcelain,
  worktreePurgeOnRemoveOf,
  withWorktreeBranches,
} from "./gitRoutes.ts";
import { makeGitBridge } from "./gitBridge.ts";
import { bindScratchCheckout, isScratchDir, scratchProjectOf } from "./scratch.ts";
import { workspaceRpc } from "./workspaceClient.ts";
import type { WorkspaceRecord } from "./workspaces.ts";
import { CLI_NAMES, spawnCli } from "./cliProcess.ts";
import { HTML_BROWSER_EXECUTABLE, spawnHtmlBrowser } from "../preview/htmlBrowser.ts";
import { isCliUpdateSpawn, runCliUpdate } from "../updates/cliUpdate.ts";

/** Commands t3 tried to spawn that nothing answers (step 1's report). */
export const spawnAttempts = new Map<string, number>();

export type Route =
  | "protocol"
  | "process"
  | "container"
  | "cache"
  | "stale-patched"
  | "stale-last-answer"
  | "container-stopped"
  | "clone"
  | "worktree"
  | "scratch"
  | "gh-token"
  | "update"
  | "emulated"
  | "no-workspace"
  | "not-found"
  | "error";

export interface TraceEntry {
  readonly at: number;
  readonly command: string;
  readonly argv: ReadonlyArray<string>;
  readonly cwd: string | null;
  readonly route: Route;
  readonly exitCode: number | null;
  readonly ms: number;
  readonly detail?: string;
}

/**
 * The most the router trace holds, in bytes. A sanity bound (ADR-0048) under the named constraint, the Environment
 * isolate's 128 MB, which t3's server and its SQLite cache share: a sixteenth of it. Nothing measured sets the share.
 * An entry's texts (git's stderr, a failure's reason) are kept whole, so the trace is bounded here once, by bytes,
 * instead of by a cut per entry (SPI-1360).
 */
export const ROUTER_TRACE_BYTES = 8 * 1024 * 1024;

/** What `entry` takes in memory, near enough: two bytes per UTF-16 unit of its JSON. */
export const traceEntryBytes = (entry: TraceEntry): number => 2 * JSON.stringify(entry).length;

/**
 * The latest routed commands, in memory: at most `ROUTER_TRACE_ENTRIES` (SPI-1364) of them, and at most
 * `ROUTER_TRACE_BYTES` together, the latest entry always kept.
 */
const trace: Array<{ readonly entry: TraceEntry; readonly bytes: number }> = [];
let traceTotal = 0;

export const routerTrace = (): ReadonlyArray<TraceEntry> => trace.map((kept) => kept.entry);

/** Step 4a: a CLI protocol step worth proving later (a native thread resumed), in the same trace. */
export const traceProtocol = (cli: string, step: string, detail: string): void =>
  record({
    at: Date.now(),
    command: cli,
    argv: [step],
    cwd: null,
    route: "protocol",
    exitCode: null,
    ms: 0,
    detail,
  });
export const clearRouterTrace = (): void => {
  trace.splice(0);
  traceTotal = 0;
};
registerRuntimeCleanup(clearRouterTrace);

const record = (entry: TraceEntry) => {
  const bytes = traceEntryBytes(entry);
  trace.push({ entry, bytes });
  traceTotal += bytes;
  const max = ROUTER_TRACE_ENTRIES;
  while (trace.length > 1 && (trace.length > max || traceTotal > ROUTER_TRACE_BYTES))
    traceTotal -= trace.shift()!.bytes;
};

interface Answer {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly route: Route;
  readonly detail?: string;
}

/** Every live GitHub token taken out of `text`. */
const redactTokens = (text: string): string => {
  let out = text;
  // Copied only where a token is in it: a whole git answer is held once more for nothing otherwise (SPI-1375).
  for (const token of environmentServices().github().live())
    if (out.includes(token)) out = out.replaceAll(token, "***");
  return out;
};

/** Credentials in URLs (`//user:pass@`) and every live GitHub token taken out of `text`. */
const redactSecrets = (text: string): string => redactTokens(text.replace(/\/\/[^/@\s]+@/g, "//***@"));

/**
 * A line the router writes to stderr: one line, credentials in URLs and every live token taken out. t3 shows and persists
 * the text of a `fatal: t3flare: ` line (Patch 0008, SPI-1182), and a refused worktree's line can carry the Container's
 * own git stderr, so it must hold no secret and no line break.
 */
const routerLine = (text: string): string =>
  `${redactSecrets(text)
    .replace(/\s*[\r\n]+\s*/g, " ")
    .trim()}\n`;

/**
 * The Container's stderr as passed through: a line of it starting with the router's marker (a hook's output, or git's own
 * words about a path named `t3flare`) is indented by one space, so only the router's own lines carry the marker t3 shows.
 */
const passedThrough = (stderr: string): string =>
  stderr
    .split("\n")
    .map((line) => (line.startsWith(T3FLARE_FATAL) ? ` ${line}` : line))
    .join("\n");

/** An argv as the trace keeps it: credentials in URLs and anything token-like removed. */
const traceArgv = (args: ReadonlyArray<string>) => args.map((arg) => redactSecrets(arg));

const ghToken = async (): Promise<Answer> => {
  const services = environmentServices();
  const repos = services.workspaces
    .list()
    .filter((ws) => ws.host === "github.com" && ws.owner !== null && ws.name !== null);
  const owner = repos[0]?.owner;
  if (owner === undefined || owner === null) {
    return {
      exitCode: 1,
      stdout: "",
      stderr: "no oauth token: no GitHub Workspace in this Environment\n",
      route: "gh-token",
    };
  }
  const names = [...new Set(repos.filter((ws) => ws.owner === owner).map((ws) => ws.name!))];
  const minted = await services
    .github()
    .mint({ owner, repositories: names, permissions: ENVIRONMENT_GITHUB_PERMISSIONS });
  return {
    exitCode: 0,
    stdout: `${minted.token}\n`,
    stderr: "",
    route: "gh-token",
    detail: `${owner}: ${names.join(",")}`,
  };
};

const clone = async (request: { readonly id: string; readonly url: string }): Promise<Answer> => {
  const services = environmentServices();
  const remote = remoteRepoOf(request.url);
  const url = remote?.https ?? request.url;
  const fields = {
    host: remote?.host ?? null,
    owner: remote?.owner ?? null,
    name: remote?.name ?? null,
    cloneUrl: url,
  };
  // t3 creates the project, and with it the folder (an empty Workspace), before it clones into it.
  const existing = services.workspaces.get(request.id);
  if (existing !== undefined && existing.cloneUrl !== null) {
    return {
      exitCode: 128,
      stdout: "",
      stderr: `fatal: destination path '${request.id}' already exists and is not an empty directory.\n`,
      route: "clone",
    };
  }
  try {
    if (existing === undefined) services.workspaces.create({ id: request.id, ...fields });
    else services.workspaces.setRemote(request.id, fields);
  } catch (error) {
    return { exitCode: 128, stdout: "", stderr: `fatal: ${(error as Error).message}\n`, route: "clone" };
  }
  // The clone's credential helper asks the Workspace DO, which asks this object for the repo's token (ADR-0013). Not in
  // the App's installation: a public repo still clones, a private one fails with git's own message.
  const detail = remote?.host === "github.com" ? "github-app" : "public";
  // The clone time limit as stored now (SPI-1324): a new Workspace's first clone has no Workspace DO copy of it.
  const answer = await workspaceRpc(request.id).clone({ id: request.id, url, timeoutMs: cloneMsNow() });
  if (!answer.ran || answer.exitCode !== 0) {
    if (existing === undefined) services.workspaces.remove(request.id);
    else services.workspaces.setRemote(request.id, { host: null, owner: null, name: null, cloneUrl: null });
    // The Container's stderr as `git` passes it through; a clone that did not run answers with a router line. A clone
    // the mount stopped at its per-file cap gets the router's own line for the limit: the answer's flag, never the
    // Container's stderr, decides it (its marker lines are indented above and stay hidden from t3).
    const passed = answer.ran ? passedThrough(redactTokens(answer.stderr)) : "";
    const limitLine =
      answer.ran && answer.mountLimit === MOUNT_LIMIT
        ? `${passed !== "" && !passed.endsWith("\n") ? "\n" : ""}${routerLine(`${T3FLARE_FATAL}${MOUNT_FILE_LIMIT_MESSAGE}`)}`
        : "";
    const stderr = answer.ran ? `${passed}${limitLine}` : routerLine(`fatal: ${answer.detail}`);
    return { exitCode: answer.ran ? answer.exitCode || 128 : 128, stdout: "", stderr, route: "clone", detail };
  }
  services.workspaces.setState(request.id, "ready");
  return { exitCode: 0, stdout: "", stderr: passedThrough(redactTokens(answer.stderr)), route: "clone", detail };
};

/**
 * A Workspace's token for its one repo (ADR-0013), with the repo and its expiry, for the Container's credential helper:
 * `contents: write` and `pull_requests: write`, and `workflows` only when the Workspace is opted in (back to stock,
 * owner 2026-11-12: the Container's git pushes with it). Null for a Workspace without a GitHub remote or outside the App.
 */
export const workspaceGitHubToken = async (
  id: string,
): Promise<{
  readonly token: string;
  readonly expiresAt: number;
  readonly repo: { readonly owner: string; readonly name: string };
} | null> => {
  const record = environmentServices().workspaces.resolve(id);
  if (record === undefined || record.host !== "github.com" || record.owner === null || record.name === null)
    return null;
  try {
    const minted = await environmentServices()
      .github()
      .mint({
        owner: record.owner.toLowerCase(),
        repositories: [record.name],
        permissions: containerGitHubPermissions(record.workflows),
      });
    return { token: minted.token, expiresAt: minted.expiresAt, repo: { owner: record.owner, name: record.name } };
  } catch (error) {
    console.warn(JSON.stringify({ t3flare: "container-token-failed", id, error: String(error) }));
    return null;
  }
};

/**
 * Whether a path git is handed is t3's own, which the Container cannot see: absolute, outside `/w`, and held by the State
 * directory, or a file t3 has yet to make in a folder it holds (a draft's index when the repo has none). The bridge
 * and the alternates list use this one rule. For an alternate, the parent clause can also drop a Container path that
 * is a direct child of a folder the State directory holds (`/tmp/<leaf>`); real Container alternates sit deeper
 * (`/tmp/ref.git/objects`) or under `/w`, so none is dropped in practice.
 */
const onT3Side = (path: string): boolean => {
  if (!path.startsWith("/") || isUnderW(path)) return false;
  if (StateStore.get(path) !== undefined) return true;
  const parent = StateStore.parentOf(StateStore.normalize(path));
  return parent !== "/" && StateStore.get(parent) !== undefined;
};

/**
 * t3's temporary git material (a commit draft's `GIT_INDEX_FILE` and `GIT_OBJECT_DIRECTORY`, a review's index), made
 * in its State directory, bridged into the Workspace's harness `tmp/` and removed once t3's copy is gone (SPI-1186,
 * `gitBridge.ts`).
 */
export const gitBridge = makeGitBridge({
  fs: (id, op) => workspaceRpc(id).fs(op),
  onT3Side,
  stateEntry: (path) => StateStore.get(path),
  readStateFile: (path) => StateStore.readFile(path),
  // Not `resolve`: a tombstoned Workspace keeps its files and its DO answers, so its bridges are still reaped.
  workspaceExists: (id) => {
    const record = environmentServices().workspaces.get(id);
    return record !== undefined && record.state !== "deleting";
  },
});

/** git's environment for Workspace `id`: translated (`gitEnvOf`), its alternates checked, t3's temp material bridged. */
const bridgedGitEnv = async (
  id: string,
  env: Readonly<Record<string, unknown>> | undefined,
): Promise<Record<string, string>> => {
  const dropped: Array<string> = [];
  const translated = gitEnvOf(id, env, { onT3Side, dropped });
  if (dropped.length > 0)
    console.warn(JSON.stringify({ t3flare: "git-alternate-dropped", id, dropped: dropped.map((entry) => entry) }));
  return gitBridge.bridge(id, translated);
};

/**
 * What answers one command: its env and stdin, and `signal`, aborted when t3 gives up on the command (its own timeout,
 * or an interrupt) and closes the spawn's scope.
 */
type RouteRun = (
  env: Readonly<Record<string, unknown>> | undefined,
  stdin: string | undefined,
  signal?: AbortSignal,
) => Promise<Answer>;

const git = async (
  args: ReadonlyArray<string>,
  cwd: string,
  env: Readonly<Record<string, unknown>> | undefined,
  stdin: string | undefined,
  options: { readonly action?: boolean; readonly route?: Route; readonly signal?: AbortSignal | undefined } = {},
): Promise<Answer> => {
  const at = toWorkspace(cwd);
  if (at === null || environmentServices().workspaces.resolve(at.id) === undefined) {
    return {
      exitCode: 128,
      stdout: "",
      stderr: `fatal: cannot change to '${cwd}': No such file or directory\n`,
      route: "no-workspace",
    };
  }
  const startContainer = options.action === true || mayStartContainer(args) || gitStartsContainerOf(env);
  // Drafts whose t3 copy is gone lose their bridged folders (never one in flight); t3's polls make this prompt.
  void gitBridge
    .reap()
    .catch((error: unknown) =>
      console.warn(JSON.stringify({ t3flare: "git-bridge-reap-failed", error: String(error) })),
    );
  // SPI-1364: t3 times its git commands by giving up on them (GitVcsDriverCore's `timeoutMs`); the Workspace ends the
  // command's exec then, by its run id. One t3 never gives up on ends at the Owner's command time limit.
  const signal = options.signal;
  // t3 gave up before the command was sent: nothing reads its answer, so it never runs.
  if (signal?.aborted === true)
    return {
      exitCode: 128,
      stdout: "",
      stderr: routerLine(`${T3FLARE_FATAL}t3 gave up on this command`),
      route: "error",
    };
  // @effect-diagnostics-next-line cryptoRandomUUID:off -- a plain async function, outside Effect: an id, not a secret
  const runId = signal === undefined ? undefined : crypto.randomUUID();
  let answered = false;
  const cancel = () => {
    if (!answered && runId !== undefined)
      void workspaceRpc(at.id)
        .cancelRun(runId)
        .catch(() => undefined);
  };
  signal?.addEventListener("abort", cancel, { once: true });
  // SPI-1375: t3's cap for this call (Patch 0010); the Workspace answers each stream's head just past it.
  const maxOutputBytes = gitOutputCapOf(env);
  // No token goes with any git command: the Container's credential helper asks for the Workspace's (ADR-0013).
  const answer = await workspaceRpc(at.id)
    .git({
      argv: args.map((arg) => intoWorkspace(at.id, arg)),
      cwd: at.inner,
      env: await bridgedGitEnv(at.id, env),
      ...(stdin === undefined ? {} : { stdin }),
      startContainer,
      readScope: readScopeOf(args),
      ...(maxOutputBytes === undefined ? {} : { maxOutputBytes }),
      // SPI-1382: with this boot's epoch, by which the Workspace ends the run once a restart leaves nothing to cancel it.
      ...(runId === undefined ? {} : { runId, environmentEpoch: environmentServices().processes.environmentEpoch }),
    })
    .finally(() => {
      answered = true;
      signal?.removeEventListener("abort", cancel);
    });
  if (!answer.ran) {
    const stopped = answer.reason === "container_stopped";
    return {
      exitCode: 128,
      stdout: "",
      stderr: routerLine(`${T3FLARE_FATAL}${stopped ? "the Workspace's Container is stopped" : answer.detail}`),
      route: stopped ? "container-stopped" : "error",
      detail: answer.detail,
    };
  }
  const stdout = headForCap(
    redactTokens(fromWorkspaceText(at.id, answer.stdout)),
    answer.cut?.stdout === true,
    maxOutputBytes,
  );
  const stderr = headForCap(
    passedThrough(redactTokens(fromWorkspaceText(at.id, answer.stderr))),
    answer.cut?.stderr === true,
    maxOutputBytes,
  );
  if (stdout === null || stderr === null)
    return {
      exitCode: 128,
      stdout: "",
      stderr: routerLine(
        `${T3FLARE_FATAL}${
          maxOutputBytes === undefined
            ? "the Workspace cut git's output, and t3 set no cap to judge the cut by"
            : `git's output passed t3's ${maxOutputBytes}-byte cap, but its head came back within the cap (its Workspace paths written as /w paths), so t3 cannot tell it was cut`
        }`,
      ),
      route: "error",
      detail: "head shrank under t3's cap",
    };
  return {
    exitCode: answer.exitCode,
    stdout,
    stderr,
    route:
      options.route ??
      (answer.stale !== undefined ? `stale-${answer.stale}` : answer.cached === true ? "cache" : "container"),
    // An action's failure keeps git's own words in the trace (tokens taken out), as the evidence of what the remote said.
    detail: `${startContainer ? "action" : "passive"} ${answer.ms}ms${answer.startedContainer === undefined ? "" : ` started the Container: first ${answer.startedContainer} read`}${
      startContainer && answer.exitCode !== 0 ? `: ${redactTokens(answer.stderr).trim()}` : ""
    }`,
  };
};

/**
 * A stream of a git answer as t3 gets it (SPI-1375): `shown` (the Workspace's, its paths written as `/w` paths) as it
 * is, unless the Workspace flagged it `cut` (`GitAnswer.cut`, never judged by its length); then its head one byte past
 * t3's cap `maxOutputBytes`, so t3's own rule for output past its cap applies. Null when that head is within the cap
 * (the rewritten paths took more than the Workspace's slack, or a cut came back without a cap): t3 would read a cut
 * answer as whole.
 */
export const headForCap = (shown: string, cut: boolean, maxOutputBytes: number | undefined): string | null => {
  if (!cut) return shown;
  if (maxOutputBytes === undefined) return null;
  const head = headBytes(shown, maxOutputBytes + 1);
  return utf8AtLeast(head, maxOutputBytes + 1) ? head : null;
};

// ---------------------------------------------------------------------------------------------------------------------
// Worktrees (step 2b, plan sections 3.2–3.5): a worktree is a Workspace of its own, a full clone.

// t3 shows a `fatal: t3flare: ` line's text in its git error (Patch 0008), never the rest of git's stderr; the trace keeps
// the reason too.
const fail = (text: string, detail?: string): Answer => {
  const stderr = routerLine(text);
  return {
    exitCode: 128,
    stdout: "",
    stderr,
    route: "worktree",
    detail: `${detail === undefined ? "" : `${detail}: `}${stderr.trim()}`,
  };
};

/**
 * A detached scratch checkout (parity G7, `scratch.ts`): t3's own `git worktree add --detach <scratch dir>/<name> <commit>`
 * runs as written in the project's Container, at t3's path; every later command in it runs there too.
 */
const scratchAdd = async (
  args: ReadonlyArray<string>,
  cwd: string,
  command: Extract<WorktreeCommand, { verb: "add" }>,
  env: Readonly<Record<string, unknown>> | undefined,
): Promise<Answer> => {
  const project = toWorkspace(cwd);
  const record = project === null ? undefined : environmentServices().workspaces.resolve(project.id);
  if (project === null || record === undefined || record.kind !== "project" || project.inner !== REPO_ROOT) {
    return fail(`${T3FLARE_FATAL}a scratch checkout is made from a project's root in /w`, "scratch refused");
  }
  const bound = bindScratchCheckout(command.path, project.id);
  if ("refused" in bound) return fail(`${T3FLARE_FATAL}'${command.path}': ${bound.refused}`, "scratch refused");
  return git(args, cwd, env, undefined, { action: true, route: "scratch" });
};

/** t3's `git worktree add -- <path> <ref>` in a project: provisions the worktree Workspace (plan section 3.2). */
const worktreeAdd = async (
  cwd: string,
  command: Extract<WorktreeCommand, { verb: "add" }>,
  env: Readonly<Record<string, unknown>> | undefined,
): Promise<Answer> => {
  const services = environmentServices();
  const destination = worktreeDestinationOf(cwd, command.path);
  if ("refused" in destination) return fail(destination.refused, "destination refused");
  const project = toWorkspace(cwd);
  const parent = project === null ? undefined : services.workspaces.resolve(project.id);
  if (parent === undefined || parent.kind !== "project")
    return fail(`${T3FLARE_FATAL}the project at ${cwd} is not a Workspace`);
  const ref = command.detach ? command.ref : (command.newBranch ?? command.ref);
  if (ref === null) return fail(`${T3FLARE_FATAL}a worktree needs a branch or commit`);
  const carryBranches = worktreeCarryBranchesOf(env);
  const extraRefs = [
    ...new Set([...worktreeExtraRefsOf(env), ...carryBranches.map(({ branch }) => `refs/heads/${branch}`)]),
  ];
  const id = destination.id;
  const existing = services.workspaces.get(id);
  if (existing !== undefined) {
    if (existing.state === "ready" || existing.state === "provisioning")
      return fail(`fatal: '${command.path}' already exists`);
    // Review F5: t3 makes a worktree's path from its branch, and re-creates a missing one at the same path. A tombstone
    // there is restored (its work kept); a removal still under way is finished first; a failed attempt starts again.
    if (existing.state === "tombstoned") {
      if (extraRefs.length > 0 || command.noCheckout) {
        return fail(
          `${T3FLARE_FATAL}'${command.path}' is a Tombstone (its work is kept): restore or purge it before making it again`,
          "tombstone refused",
        );
      }
      const { restoreWorkspace } = await import("./deletion.ts");
      const restoreError = await restoreWorkspace(id).then(
        () => undefined,
        (error: unknown) => String(error),
      );
      if (restoreError !== undefined)
        return fail(`${T3FLARE_FATAL}'${command.path}' could not be restored: ${restoreError}`);
      return {
        exitCode: 0,
        stdout: "",
        stderr: `Preparing worktree (restoring '${command.path}')\n`,
        route: "worktree",
        detail: "tombstone restored",
      };
    }
    if (existing.state === "deleting") {
      const { purgeWorkspace, referencesFrom } = await import("./deletion.ts");
      const purged = await purgeWorkspace(id, referencesFrom(services.sql).deletedThreads.get(id) ?? []);
      if (!purged.destroyed)
        return fail(`${T3FLARE_FATAL}'${command.path}' is still being removed: ${purged.error ?? ""}`, "deleting");
    } else services.workspaces.remove(id);
  }
  const started = Date.now();
  services.workspaces.createWorktree({ id, parent, branch: command.detach ? null : ref });
  const timings: Record<string, number> = {};
  const step = async <A>(name: string, run: () => Promise<A>): Promise<A> => {
    const at = Date.now();
    try {
      return await run();
    } finally {
      timings[name] = Date.now() - at;
    }
  };
  const failed = (raw: string): Answer => {
    // The budget's own reason, matched in the text (the Workspace DO's answers already carry it whole, read from the
    // error's cause chain there); `raw` is a string, so this is the message regex, not a cause-chain walk.
    const budget = startRefusal(raw);
    const reason = budget === undefined ? raw : `the Container cannot start: ${budget}`;
    services.workspaces.setState(id, "failed", { lastError: raw });
    console.warn(JSON.stringify({ t3flare: "worktree-failed", id, reason: redactTokens(reason), timings }));
    return fail(
      `${T3FLARE_FATAL}the worktree Workspace was not made: ${redactTokens(reason)}`,
      JSON.stringify(timings),
    );
  };
  try {
    const worktree = workspaceRpc(id);
    // Each step carries the clone or checkpoint time limit as stored now (SPI-1324).
    const cloned = await step("clone", () =>
      worktree.worktreeClone({ id, url: parent.cloneUrl, parent: parent.id, timeoutMs: cloneMsNow() }),
    );
    if (!cloned.ok) return failed(`clone: ${cloned.error ?? "failed"}`);
    const name = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(id)))]
      .slice(0, 8)
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
    const projectRpc = workspaceRpc(parent.id);
    const bundled = await step("bundle", () =>
      projectRpc.worktreeBundle({
        ref,
        tips: cloned.tips,
        name,
        ...(extraRefs.length > 0 ? { extraRefs } : {}),
        timeoutMs: checkpointMsNow(),
      }),
    );
    if (!bundled.ok || bundled.commit === undefined) {
      const raw = `bundle: ${bundled.error ?? "failed"}`;
      return explainHeldBase(parent.id, ref, failed(raw), raw);
    }
    const finished = await step("checkout", () =>
      worktree.worktreeFinish({
        parent: parent.id,
        bundle: bundled.bundle ?? null,
        ref,
        commit: bundled.commit!,
        config: bundled.config ?? [],
        ...(command.detach ? { detach: true } : {}),
        ...(command.noCheckout ? { noCheckout: true } : {}),
        ...(carryBranches.length > 0 ? { carryBranches } : {}),
        timeoutMs: cloneMsNow(),
      }),
    );
    if (bundled.bundle)
      await projectRpc.fs({ op: "remove", path: bundled.bundle, options: { force: true } }).catch(() => undefined);
    if (!finished.ok) return failed(`checkout: ${finished.error ?? "failed"}`);
    // The project-root view (plan section 4.2): the project's untracked files, for setup scripts' `$T3CODE_PROJECT_ROOT`.
    const view = await step("projectRoot", () => worktree.seedProjectRoot({ parent: parent.id })).catch(
      (error: unknown) => ({ error: describeFailure(error) }),
    );
    services.workspaces.setState(id, "ready", { lastError: null });
    worktreeEntriesMemo.delete(parent.id);
    const detail = JSON.stringify({
      ...timings,
      totalMs: Date.now() - started,
      bundled: bundled.bundle !== null && bundled.bundle !== undefined,
      projectRoot: view,
    });
    console.log(JSON.stringify({ t3flare: "worktree-ready", id, detail }));
    return {
      exitCode: 0,
      stdout: "",
      stderr: `Preparing worktree (${command.detach ? "detached HEAD" : `checking out '${ref}'`})\nHEAD is now at ${bundled.commit.slice(0, 7)}\n`,
      route: "worktree",
      detail,
    };
  } catch (error) {
    return failed(describeFailure(error));
  }
};

/**
 * A worktree Workspace as its project presents it: its path, and HEAD and current branch read from its own files (never
 * starting a Container). The registry's branch stands in only when its files gave neither (a detached HEAD has none).
 */
const worktreeEntryOf = async (ws: WorkspaceRecord): Promise<WorktreeEntry> => {
  const head = await workspaceRpc(ws.id)
    .worktreeHead()
    .catch(() => ({ head: null, branch: null }));
  return {
    path: `/w/${ws.id}`,
    head: head.head,
    branch: head.branch ?? (head.head !== null || ws.branch === null ? null : `refs/heads/${ws.branch}`),
    createdAt: ws.createdAt,
  };
};

/**
 * Each ready worktree Workspace of project `projectId` (`worktreeEntryOf`). t3 reads the worktree list and the ref
 * snapshot together, so one read feeds both answers for about a second: a rename landing between them cannot split
 * the pair.
 */
const WORKTREE_ENTRIES_MS = 1_000;
const worktreeEntriesMemo = new Map<
  string,
  { readonly at: number; readonly entries: Promise<ReadonlyArray<WorktreeEntry>> }
>();
const worktreeEntriesOf = (projectId: string): Promise<ReadonlyArray<WorktreeEntry>> => {
  const now = Date.now();
  const memo = worktreeEntriesMemo.get(projectId);
  if (memo !== undefined && now - memo.at < WORKTREE_ENTRIES_MS) return memo.entries;
  for (const [id, old] of worktreeEntriesMemo) if (now - old.at >= WORKTREE_ENTRIES_MS) worktreeEntriesMemo.delete(id);
  const entries = Promise.all(
    environmentServices()
      .workspaces.worktreesOf(projectId)
      .filter((ws) => ws.state === "ready")
      .map(worktreeEntryOf),
  );
  worktreeEntriesMemo.set(projectId, { at: now, entries });
  return entries;
};

/** Forgets the memoised worktree entries (tests). */
export const clearWorktreeEntries = (): void => worktreeEntriesMemo.clear();

/**
 * `git worktree list --porcelain [-z]` in a project: the project's own entry (its real answer, passive), then one per
 * worktree Workspace of it (`worktreeEntriesOf`).
 */
const worktreeList = async (
  args: ReadonlyArray<string>,
  cwd: string,
  env: Readonly<Record<string, unknown>> | undefined,
  command: Extract<WorktreeCommand, { verb: "list" }>,
): Promise<Answer> => {
  const own = await git(args, cwd, env, undefined);
  if (own.exitCode !== 0 || !command.porcelain) return own;
  const entries = await worktreeEntriesOf(toWorkspace(cwd)!.id);
  const main = parseWorktreeList(own.stdout, command.z).slice(0, 1);
  return {
    ...own,
    stdout: worktreeListPorcelain([...main, ...entries], command.z),
    route: "worktree",
    detail: `${entries.length} worktree Workspaces`,
  };
};

/**
 * t3's ref snapshot in a project (`isRefsSnapshot`): the project's own refs (passive), plus each ready worktree
 * Workspace's current branch, which lives only in its clone. t3 pairs refs with the worktree list by name, so a branch
 * renamed in a clone (t3's first-turn rename) stays offered with its worktree (SPI-1307, U18).
 */
const refsSnapshot = async (
  args: ReadonlyArray<string>,
  cwd: string,
  env: Readonly<Record<string, unknown>> | undefined,
): Promise<Answer> => {
  const own = await git(args, cwd, env, undefined);
  if (own.exitCode !== 0) return own;
  const { stdout, added } = withWorktreeBranches(own.stdout, await worktreeEntriesOf(toWorkspace(cwd)!.id));
  if (added === 0) return own;
  return { ...own, stdout, route: "worktree", detail: addedDetail(`${added} worktree branches added`, own) };
};

/** A detail for an answer the router added to: what it added, then the read's own route and detail. */
const addedDetail = (what: string, own: Answer): string =>
  `${what} (${own.route}${own.detail === undefined ? "" : ` ${own.detail}`})`;

/**
 * t3's ref snapshot in a worktree Workspace's own cwd: t3's branch selector reads it to confirm a worktree it lists
 * (`readSelectedRef`) and keeps the worktree only when the read finds that branch checked out. A live answer is git's
 * own. One that is not (a last answer, perhaps from before t3's rename, or none at all with the Container stopped) gets
 * the Workspace's current branch from its own files: added when missing, or alone when there is no earlier answer.
 */
const worktreeOwnSnapshot = async (
  args: ReadonlyArray<string>,
  cwd: string,
  env: Readonly<Record<string, unknown>> | undefined,
): Promise<Answer> => {
  const own = await git(args, cwd, env, undefined);
  const notLive = own.route === "container-stopped" || own.route.startsWith("stale-");
  if (!notLive || (own.exitCode !== 0 && own.route !== "container-stopped")) return own;
  const record = environmentServices().workspaces.resolve(toWorkspace(cwd)!.id);
  if (record === undefined || record.kind !== "worktree" || record.state !== "ready") return own;
  const self = await worktreeEntryOf(record);
  const { stdout, added } = withWorktreeBranches(own.exitCode === 0 ? own.stdout : "", [self]);
  if (added === 0) return own;
  if (own.exitCode !== 0)
    return { exitCode: 0, stdout, stderr: "", route: "worktree", detail: addedDetail("its current branch only", own) };
  return { ...own, stdout, route: "worktree", detail: addedDetail("its current branch added", own) };
};

/**
 * A failed project command whose start point is a branch only a worktree Workspace's clone holds (the ref snapshot
 * offers it, the project's refs lack it): the reason names that worktree, which t3 shows (Patch 0008). Anything else
 * is returned as it is.
 */
const explainHeldBase = async (
  projectId: string,
  start: string,
  answer: Answer,
  gitStderr: string = answer.stderr,
): Promise<Answer> => {
  if (answer.exitCode === 0 || !/not a valid object name|invalid reference/.test(gitStderr)) return answer;
  const branch = start.startsWith("refs/heads/") ? start : `refs/heads/${start}`;
  const holder = (await worktreeEntriesOf(projectId)).find((entry) => entry.branch === branch);
  if (holder === undefined) return answer;
  return fail(
    `${T3FLARE_FATAL}'${start}' is a branch of the worktree Workspace at ${holder.path}, not of the project; its commits reach the project once it is pushed and fetched`,
    `held base (${answer.route})`,
  );
};

/** The worktree verbs in a project; null for a worktree command that its own Workspace's git answers. */
const worktreeRouteOf = (args: ReadonlyArray<string>, cwd: string): RouteRun | null => {
  const command = worktreeCommandOf(args);
  const at = toWorkspace(cwd);
  if (command === null || at === null || at.id.startsWith(".wt/")) return null;
  switch (command.verb) {
    case "add":
      if (command.detach && isScratchDir(command.path.replace(/\/[^/]+\/?$/, "")))
        return (env) => scratchAdd(args, cwd, command, env);
      return (env) => worktreeAdd(cwd, command, env);
    case "list":
      return (env) => worktreeList(args, cwd, env, command);
    case "prune":
      // The registry keeps no stale links.
      return async () => ({ exitCode: 0, stdout: "", stderr: "", route: "worktree" });
    case "remove":
      // t3's own removal of a scratch checkout, as written, in the project's Container.
      if (scratchProjectOf(command.path) === at.id)
        return (env, _stdin, signal) => git(args, cwd, env, undefined, { action: true, route: "scratch", signal });
      return async (env) => {
        const services = environmentServices();
        if (worktreePurgeOnRemoveOf(env)) {
          const target = toWorkspace(command.path);
          const record = target === null ? undefined : services.workspaces.resolve(target.id);
          if (record !== undefined && record.kind === "worktree" && record.parent === at.id) {
            const { purgeWorkspace } = await import("./deletion.ts");
            const purged = await purgeWorkspace(record.id, []);
            worktreeEntriesMemo.delete(at.id);
            if (!purged.destroyed) {
              return fail(`${T3FLARE_FATAL}'${command.path}' could not be removed: ${purged.error ?? ""}`, "purge");
            }
            return { exitCode: 0, stdout: "", stderr: "", route: "worktree", detail: "rollback purged" };
          }
        }
        const { removeWorktree } = await import("./deletion.ts");
        const answer = await removeWorktree(cwd, command.path, command.force, services.sql, services.sweep());
        worktreeEntriesMemo.delete(at.id);
        return {
          exitCode: answer.exitCode,
          stdout: "",
          stderr: answer.stderr,
          route: "worktree",
          detail: answer.detail,
        };
      };
    case "unsupported":
      return async () =>
        fail(`${T3FLARE_FATAL}'git worktree ${command.name}' is not supported in the Cloud Environment`);
  }
};

/** What `git --version` says: the Workspace image's git (apps/sandbox-image; M0's check printed 2.56.0). */
const GIT_VERSION = "git version 2.56.0";

/** `-C <dir>` options folded into the cwd, as git applies them (each relative to the last). */
const withoutDashC = (
  argv: ReadonlyArray<string>,
  cwd: string | undefined,
): { readonly args: ReadonlyArray<string>; readonly cwd: string | undefined } => {
  const args: Array<string> = [];
  let at = cwd;
  let i = 0;
  for (; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-C" && i + 1 < argv.length) {
      const dir = argv[++i]!;
      at = dir.startsWith("/") ? dir : at === undefined ? undefined : `${at}/${dir}`;
    } else if (arg === "-c" && i + 1 < argv.length) {
      args.push(arg, argv[++i]!);
    } else if (arg.startsWith("-")) {
      args.push(arg);
    } else break;
  }
  return { args: [...args, ...argv.slice(i)], cwd: at === undefined ? undefined : normalize(at) };
};

/** The account `gh auth status` names when no GitHub Workspace names the GitHub App installation's account yet. */
const GH_APP_LOGIN = "t3flare[bot]";

/**
 * `gh auth status --json hosts`: always signed in to github.com, as the Environment's GitHub tokens come from the
 * GitHub App (ADR-0013), not a login. The account is the installation's (a GitHub Workspace's owner, the one
 * `gh auth token` mints for), else the App's own label. In the shape t3's `parseGitHubAuth` reads (gh 2.81+).
 */
const ghAuthStatus = async (): Promise<Answer> => {
  const owner = environmentServices()
    .workspaces.list()
    .find((ws) => ws.host === "github.com" && ws.owner !== null)?.owner;
  const login = owner ?? GH_APP_LOGIN;
  const hosts = {
    "github.com": [{ state: "success", active: true, host: "github.com", login, tokenSource: "t3flare-github-app" }],
  };
  return { exitCode: 0, stdout: `${JSON.stringify({ hosts })}\n`, stderr: "", route: "emulated" };
};

/** gh as t3's GitHub provider uses it: its version, its sign-in, and its token, from the GitHub App. */
const ghRouteOf = (args: ReadonlyArray<string>): (() => Promise<Answer>) | null => {
  if (args[0] === "--version")
    return async () => ({ exitCode: 0, stdout: "gh version 2.83.0 (t3flare)\n", stderr: "", route: "emulated" });
  if (args[0] === "config" && args[1] === "get")
    return async () => ({ exitCode: 0, stdout: "\n", stderr: "", route: "emulated" });
  if (args[0] === "auth" && args[1] === "token") return () => ghToken();
  if (args[0] === "auth" && args[1] === "status") return () => ghAuthStatus();
  return null;
};

/** What answers `command`, or null when nothing does (a missing binary). */
const routeOf = (name: string, argv: ReadonlyArray<string>, spawnCwd: string | undefined): RouteRun | null => {
  if (name === "gh") return ghRouteOf(argv);
  if (name !== "git") return null;
  if (argv.length === 1 && argv[0] === "--version")
    return async () => ({ exitCode: 0, stdout: `${GIT_VERSION}\n`, stderr: "", route: "emulated" });
  // `git -C <dir> …`: the directory is the command's cwd.
  const { args, cwd } = withoutDashC(argv, spawnCwd);
  if (cwd === undefined) return null;
  const cloneRequest = cloneRequestOf(args, cwd);
  if (cloneRequest !== null) return () => clone(cloneRequest);
  const normal = normalize(cwd);
  // A command in a scratch checkout (parity G7): in its project's Container, at t3's path, never from the read cache.
  const scratchProject = scratchProjectOf(normal);
  if (scratchProject !== undefined) {
    return (env, stdin, signal) =>
      git(["-C", normal, ...args], `/w/${scratchProject}`, env, stdin, { action: true, route: "scratch", signal });
  }
  const worktree = worktreeRouteOf(args, normal);
  if (worktree !== null) return worktree;
  const workspace = toWorkspace(normal);
  if (workspace !== null && isWorktreeId(workspace.id)) {
    if (isRefsSnapshot(args)) return (env) => worktreeOwnSnapshot(args, normal, env);
  } else if (workspace !== null) {
    if (isRefsSnapshot(args)) return (env) => refsSnapshot(args, normal, env);
    const start = startPointOf(args);
    if (start !== null)
      return async (env, stdin, signal) =>
        explainHeldBase(workspace.id, start, await git(args, normal, env, stdin, { signal }));
  }
  // Outside the Workspaces there is no repository: git says so, as it would on a laptop.
  if (!normal.startsWith("/w/")) {
    return async () => ({
      exitCode: 128,
      stdout: "",
      stderr: "fatal: not a git repository (or any of the parent directories): .git\n",
      route: "no-workspace",
    });
  }
  return (env, stdin, signal) => git(args, normal, env, stdin, { signal });
};

const notFound = (name: string) =>
  Effect.fail(
    PlatformError.systemError({
      _tag: "NotFound",
      module: "ChildProcess",
      method: "spawn",
      description: `t3flare: the Environment DO cannot run '${name}'`,
      pathOrDescriptor: name,
    }),
  );

const encoder = new TextEncoder();

/**
 * Streams an in-place CLI update (`t3flare-cli-update <cli>`) so t3's `ProviderMaintenanceRunner` receives live phase
 * progress lines on stdout instead of buffering silently for up to 31 minutes, and wires `isRunning`, `kill`, and
 * scope/abort cancellation cleanly.
 */
const spawnCliUpdate = (name: string, args: ReadonlyArray<string>, cwd: string | undefined) =>
  Effect.gen(function* () {
    const abandoned = yield* Effect.abortSignal;
    const started = Date.now();
    const stdoutQueue = yield* Queue.unbounded<Uint8Array, Cause.Done>();
    const stderrQueue = yield* Queue.unbounded<Uint8Array, Cause.Done>();
    const allQueue = yield* Queue.unbounded<Uint8Array, Cause.Done>();
    const exited = yield* Deferred.make<number>();
    const controller = new AbortController();
    let open = true;

    const pushStdout = (text: string) => {
      if (!open || text === "") return;
      const bytes = encoder.encode(text);
      Queue.offerUnsafe(stdoutQueue, bytes);
      Queue.offerUnsafe(allQueue, bytes);
    };
    const pushStderr = (text: string) => {
      if (!open || text === "") return;
      const bytes = encoder.encode(text);
      Queue.offerUnsafe(stderrQueue, bytes);
      Queue.offerUnsafe(allQueue, bytes);
    };

    const onAbort = () => {
      if (!controller.signal.aborted) controller.abort();
    };
    if (abandoned.aborted) onAbort();
    else abandoned.addEventListener("abort", onAbort, { once: true });

    const finish = (code: number, route: Route, stdoutText: string, stderrText: string, detail?: string) => {
      if (!open) return;
      pushStdout(stdoutText);
      pushStderr(stderrText);
      open = false;
      abandoned.removeEventListener("abort", onAbort);
      Queue.endUnsafe(stdoutQueue);
      Queue.endUnsafe(stderrQueue);
      Queue.endUnsafe(allQueue);
      try {
        record({
          at: started,
          command: name,
          argv: traceArgv(args),
          cwd: cwd ?? null,
          route,
          exitCode: code,
          ms: Date.now() - started,
          ...(detail === undefined ? {} : { detail: redactTokens(detail) }),
        });
      } catch {
        // Trace recording must never prevent the handle from settling.
      }
      Deferred.doneUnsafe(exited, Effect.succeed(code));
    };

    void runCliUpdate(args, {
      onProgress: (line) => pushStdout(`${line}\n`),
      signal: controller.signal,
    }).then(
      (result) => finish(result.exitCode, "update", result.stdout, result.stderr, result.detail),
      (error: unknown) =>
        finish(1, "error", "", `t3flare: ${name}: ${describeFailure(error)}\n`, describeFailure(error)),
    );

    yield* Effect.addFinalizer(() => Effect.sync(onAbort));

    return ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(1),
      ...exitedFields(Effect.map(Deferred.await(exited), ChildProcessSpawner.ExitCode)),
      isRunning: Effect.sync(() => open),
      kill: () => Effect.sync(onAbort),
      stdin: Sink.drain,
      stdout: Stream.fromQueue(stdoutQueue),
      stderr: Stream.fromQueue(stderrQueue),
      all: Stream.fromQueue(allQueue),
      getInputFd: () => Sink.drain,
      getOutputFd: () => Stream.empty,
      unref: Effect.succeed(Effect.void),
    });
  });

export const spawn = (command: ChildProcess.Command) =>
  Effect.gen(function* () {
    if (command._tag !== "StandardCommand") {
      spawnAttempts.set("pipeline", (spawnAttempts.get("pipeline") ?? 0) + 1);
      return yield* notFound("pipeline");
    }
    // G11 (ADR-0031): t3's HTML renders' Chrome is a bridge to Browser Run (`preview/htmlBrowser.ts`).
    if (command.command === HTML_BROWSER_EXECUTABLE) {
      return yield* spawnHtmlBrowser(command, {
        binding: () => environmentServices().browserRun,
        store: () => environmentServices().previewStore,
        // SPI-1366, SPI-1387: a fixed keep-alive.
        keepAliveMs: () => HTML_BROWSER_KEEP_ALIVE_SECONDS * 1000,
      });
    }
    const name = command.command.replace(/^.*\//, "");
    const args = command.args.map((word) => (typeof word === "string" ? word : Redacted.value(word)));
    const cwd = command.options.cwd;
    // Step 4a: a CLI agent streams through the process channel to its Workspace's Container.
    if (CLI_NAMES.has(name)) {
      const started = yield* Clock.currentTimeMillis;
      return yield* spawnCli(command).pipe(
        Effect.tap(() =>
          Effect.map(Clock.currentTimeMillis, (now) =>
            record({
              at: started,
              command: name,
              argv: traceArgv(args),
              cwd: cwd ?? null,
              route: "process",
              exitCode: null,
              ms: now - started,
            }),
          ),
        ),
        Effect.tapError((error) =>
          Effect.map(Clock.currentTimeMillis, (now) =>
            record({
              at: started,
              command: name,
              argv: traceArgv(args),
              cwd: cwd ?? null,
              route: "error",
              exitCode: null,
              ms: now - started,
              detail: String(error),
            }),
          ),
        ),
      );
    }
    // In-app updates (ADR-0054): t3's provider-update runner's command runs an in-place CLI update in the Builder and
    // streams live progress lines; only with this isolate's token in its environment and exactly its argv (review A4).
    if (isCliUpdateSpawn(command.command, args, command.options.env as Readonly<Record<string, unknown>> | undefined)) {
      return yield* spawnCliUpdate(name, args, cwd);
    }
    const route = routeOf(name, args, cwd);
    if (route === null) {
      spawnAttempts.set(name, (spawnAttempts.get(name) ?? 0) + 1);
      record({
        at: yield* Clock.currentTimeMillis,
        command: name,
        argv: traceArgv(args),
        cwd: cwd ?? null,
        route: "not-found",
        exitCode: null,
        ms: 0,
      });
      return yield* notFound(name);
    }

    // stdin arrives through the handle's sink, written alongside the output's reads; the command runs once it ends
    // (or at once, when nothing writes it within a few milliseconds).
    // Aborted when t3 closes the spawn's scope: after the answer (nothing to do), or when it gave up on the command.
    const abandoned = yield* Effect.abortSignal;
    const stdinChunks: Array<Uint8Array> = [];
    let stdinStarted = false;
    const stdinDone = yield* Deferred.make<void>();
    const env = command.options.env as Readonly<Record<string, unknown>> | undefined;
    const started = yield* Clock.currentTimeMillis;
    const answer = yield* Effect.cached(
      Effect.gen(function* () {
        yield* Effect.sleep(5);
        if (stdinStarted) yield* Deferred.await(stdinDone);
        let stdin: string | undefined;
        if (stdinChunks.length > 0) {
          const decoder = new TextDecoder();
          let text = "";
          for (const chunk of stdinChunks) text += decoder.decode(chunk, { stream: true });
          stdin = text + decoder.decode();
        }
        return yield* Effect.tryPromise({
          try: () => route(env, stdin, abandoned),
          catch: (cause) =>
            PlatformError.systemError({
              _tag: "Unknown",
              module: "ChildProcess",
              method: "spawn",
              description: `t3flare: ${name}: ${describeFailure(cause)}`,
              pathOrDescriptor: name,
            }),
        });
      }).pipe(
        Effect.tap((result) =>
          Effect.map(Clock.currentTimeMillis, (now) =>
            record({
              at: started,
              command: name,
              argv: traceArgv(args),
              cwd: cwd ?? null,
              route: result.route,
              exitCode: result.exitCode,
              ms: now - started,
              ...(result.detail === undefined ? {} : { detail: redactTokens(result.detail) }),
            }),
          ),
        ),
        Effect.tapError((error) =>
          Effect.map(Clock.currentTimeMillis, (now) =>
            record({
              at: started,
              command: name,
              argv: traceArgv(args),
              cwd: cwd ?? null,
              route: "error",
              exitCode: null,
              ms: now - started,
              detail: String(error),
            }),
          ),
        ),
      ),
    );

    const output = (pick: (result: Answer) => string) =>
      Stream.fromEffect(answer).pipe(
        Stream.map((result) => encoder.encode(pick(result))),
        Stream.filter((bytes) => bytes.byteLength > 0),
      );

    return ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(1),
      ...exitedFields(Effect.map(answer, (result) => ChildProcessSpawner.ExitCode(result.exitCode))),
      isRunning: Effect.succeed(false),
      kill: () => Effect.void,
      stdin: Sink.forEach((chunk: Uint8Array) =>
        Effect.sync(() => {
          stdinStarted = true;
          stdinChunks.push(chunk);
        }),
      ).pipe(Sink.ensuring(Deferred.succeed(stdinDone, undefined))),
      stdout: output((result) => result.stdout),
      stderr: output((result) => result.stderr),
      all: Stream.concat(
        output((result) => result.stdout),
        output((result) => result.stderr),
      ),
      getInputFd: () => Sink.drain,
      getOutputFd: () => Stream.empty,
      unref: Effect.succeed(Effect.void),
    });
  });

export const layer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, ChildProcessSpawner.make(spawn));

/** For tests: the subcommand a traced argv ran. */
export const subcommand = (argv: ReadonlyArray<string>) => subcommandOf(argv).name;
