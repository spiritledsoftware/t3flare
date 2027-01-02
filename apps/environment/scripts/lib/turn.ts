// @effect-diagnostics globalDate:off
// Shared stage-script turn plumbing: the fixture project clone, a thread on it, and one prompted turn with every
// request answered, read from t3's own client protocol.
import {
  dispatch,
  mutateProject,
  projectionOf,
  runsOf,
  sendMessage,
  SETTLED,
  sleep,
  threadWindow,
  uuid,
  wsCall,
} from "./client.ts";
import { fixtureRepo } from "./scriptSettings.ts";

/** A Workspace with the fixture cloned through t3's own clone, and its project. */
export const ensureFixtureProject = async (
  cookie: string,
  id: string,
  options: { readonly ignoreCreateError?: boolean } = {},
): Promise<{ projectId: string; root: string }> => {
  const root = `/w/${id}`;
  const cloned = (await wsCall(cookie, "sourceControl.cloneRepository", {
    remoteUrl: `https://github.com/${fixtureRepo()}.git`,
    destinationPath: root,
  }).catch((error: unknown) => ({
    error: String(error).slice(0, 300),
  }))) as { cwd?: string; error?: string };
  if (cloned.cwd !== root && !String(cloned.error).includes("exist"))
    throw new Error(`clone of ${id} failed: ${cloned.error}`);
  const projectId = uuid();
  const created = mutateProject(cookie, {
    type: "project.create",
    commandId: uuid(),
    projectId,
    title: id,
    workspaceRoot: root,
    createWorkspaceRootIfMissing: false,
  });
  await (options.ignoreCreateError === true ? created.catch(() => undefined) : created);
  return { projectId, root };
};

/** Creates a thread on `projectId` with the given model selection and modes; its id. */
export const createThread = async (
  cookie: string,
  input: {
    readonly projectId: string;
    readonly title: string;
    readonly modelSelection: Record<string, unknown>;
    readonly runtimeMode: string;
    readonly interactionMode: string;
  },
): Promise<string> => {
  const threadId = uuid();
  await dispatch(cookie, {
    type: "thread.create",
    commandId: uuid(),
    threadId,
    projectId: input.projectId,
    title: input.title,
    modelSelection: input.modelSelection,
    runtimeMode: input.runtimeMode,
    interactionMode: input.interactionMode,
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  return threadId;
};

/** The thread's current projection, or the last one when the snapshot fails. */
export const projectionOfThread = async (cookie: string, threadId: string): Promise<any> =>
  projectionOf(await threadWindow(cookie, threadId).catch(() => undefined));

/** Settled run states for scripts whose threads roll back checkpoints (`p1100`, `p997`, `pbatch`). */
export const THREAD_SETTLED: ReadonlySet<string> = new Set([...SETTLED, "rolled_back"]);

/** Waits until the thread has a run of ordinal `ordinal` or later and all runs settled, answering pending requests. */
export const settleThread = async (
  cookie: string,
  threadId: string,
  ordinal: number,
  options: {
    readonly timeoutMs?: number;
    readonly pollMs?: number;
    readonly projection?: (threadId: string) => Promise<any>;
    readonly settled?: ReadonlySet<string>;
  } = {},
): Promise<any> => {
  const read = options.projection ?? ((id: string) => projectionOfThread(cookie, id));
  const settled = options.settled ?? SETTLED;
  const started = Date.now();
  let current: any;
  const answered = new Set<string>();
  while (Date.now() - started < (options.timeoutMs ?? 8 * 60_000)) {
    current = await read(threadId);
    for (const request of (current?.runtimeRequests ?? []).filter(
      (r: any) => r.status === "pending" && !answered.has(r.id),
    )) {
      answered.add(request.id);
      await dispatch(cookie, {
        type: "runtime-request.respond",
        commandId: uuid(),
        threadId,
        requestId: request.id,
        decision: "accept",
      }).catch(() => undefined);
    }
    const runs = runsOf(current);
    if (runs.some((run: any) => run.ordinal >= ordinal) && runs.every((run) => settled.has(run.status))) return current;
    await sleep(options.pollMs ?? 1500);
  }
  throw new Error(`timed out: runs ${JSON.stringify(runsOf(current).map((run) => run.status))}`);
};

export interface TurnOptions {
  readonly cli: string;
  readonly workspace: string;
  readonly model?: string;
  readonly mode: string;
  readonly plan: boolean;
  readonly prompt: string;
  readonly threadId?: string;
  readonly approve?: "accept" | "decline";
}

/** Sends `prompt` and polls the thread until a run past `runsBefore` has settled, answering every pending request. */
export const settleTurn = async (
  cookie: string,
  threadId: string,
  options: {
    readonly prompt: string;
    readonly model: any;
    readonly runsBefore: number;
    readonly started: number;
    readonly approve?: "accept" | "decline";
    readonly plan?: boolean;
    readonly timeoutMs?: number;
    readonly pollMs?: number;
  },
): Promise<any> => {
  await sendMessage(
    cookie,
    threadId,
    options.prompt,
    options.model,
    options.plan === true ? { interactionMode: "plan" } : {},
  );
  const answered = new Set<string>();
  let projection: any;
  while (Date.now() - options.started < (options.timeoutMs ?? 10 * 60_000)) {
    projection = projectionOf(await threadWindow(cookie, threadId).catch(() => undefined));
    for (const request of (projection?.runtimeRequests ?? []).filter(
      (r: any) => r.status === "pending" && !answered.has(r.id),
    )) {
      answered.add(request.id);
      await dispatch(cookie, {
        type: "runtime-request.respond",
        commandId: uuid(),
        threadId,
        requestId: request.id,
        decision: options.approve ?? "accept",
      });
    }
    const runs = runsOf(projection);
    if (runs.length > options.runsBefore && runs.every((run) => SETTLED.has(run.status))) break;
    await sleep(options.pollMs ?? 1500);
  }
  return projection;
};
