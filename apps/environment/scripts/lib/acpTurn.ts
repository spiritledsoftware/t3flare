// @effect-diagnostics globalDate:off
// Step 4b: Claude Code and OpenCode turns from t3's own client protocol, shared by `scripts/cli4b.ts` (the milestones'
// evidence) and `scripts/acceptance.ts --claude --opencode`.
import { admin, endpointModelFor, itemsOf, projectionOf, runsOf, threadWindow, wsCall } from "./client.ts";
import { createThread, ensureFixtureProject, settleTurn, type TurnOptions } from "./turn.ts";

export type { TurnOptions };

export const INSTANCE: Readonly<
  Record<string, { readonly instanceId: string; readonly driver: string; readonly model: string }>
> = {
  claude: { instanceId: "claudeAgent", driver: "claudeAgent", model: "anthropic/claude-sonnet-5-5" },
  opencode: { instanceId: "opencode", driver: "opencode", model: "anthropic/claude-sonnet-5-5" },
};

/** A Workspace with the fixture cloned through t3's own clone, and its project (made once per id in this run). */
const projects = new Map<string, { projectId: string; root: string }>();
export const ensureProject = async (cookie: string, id: string): Promise<{ projectId: string; root: string }> => {
  const known = projects.get(id);
  if (known !== undefined) return known;
  const project = await ensureFixtureProject(cookie, id, { ignoreCreateError: true });
  projects.set(id, project);
  return project;
};

export const enable = async (cookie: string, cli: string) =>
  wsCall(cookie, "server.updateSettings", {
    patch: {},
    providerInstanceMutation: {
      operation: "upsert",
      instanceId: INSTANCE[cli]!.instanceId,
      instance: { driver: INSTANCE[cli]!.driver, enabled: true },
    },
  });

/** One turn on a CLI thread (a new one, or `threadId`), every request answered; the projection's evidence. */
export const cliTurn = async (cookie: string, options: TurnOptions) => {
  const started = Date.now();
  const { projectId, root } = await ensureProject(cookie, options.workspace);
  // No model given: the first endpoint model this CLI runs on (`endpointModelFor`), else the old default.
  const given = options.model ?? (await endpointModelFor(options.cli as "claude" | "opencode"));
  const model = {
    instanceId: INSTANCE[options.cli]!.instanceId,
    model: given ?? INSTANCE[options.cli]!.model,
    options: [],
  };
  let threadId = options.threadId;
  if (threadId === undefined) {
    threadId = await createThread(cookie, {
      projectId,
      title: `${options.cli} ${options.mode}${options.plan ? " plan" : ""}`,
      modelSelection: model,
      runtimeMode: options.mode,
      interactionMode: options.plan ? "plan" : "default",
    });
  }
  const before = projectionOf(await threadWindow(cookie, threadId));
  const runsBefore = runsOf(before).length;
  const requestsBefore = new Set<string>((before?.runtimeRequests ?? []).map((r: any) => r.id));
  const projection = await settleTurn(cookie, threadId, {
    prompt: options.prompt,
    model,
    runsBefore,
    started,
    plan: options.plan,
    ...(options.approve === undefined ? {} : { approve: options.approve }),
  });
  const items = itemsOf(projection);
  const runs = runsOf(projection);
  const last = runs.at(-1) as any;
  const turnItems = items.filter(
    (item: any) => last === undefined || item.runId === undefined || item.runId === last.id,
  );
  return {
    threadId,
    root,
    model: model.model,
    runs: runs.map((run: any) => ({ id: run.id, status: run.status, failure: run.failure ?? null })),
    items: turnItems.map((item: any) => ({
      type: item.type,
      status: item.status ?? null,
      title: item.title ?? item.toolName ?? null,
      fileName: item.fileName ?? null,
      input: typeof item.input === "string" ? item.input.slice(0, 120) : null,
    })),
    proposedPlan: turnItems
      .filter((item: any) => item.type === "proposed_plan")
      .map((item: any) => String(item.planMarkdown ?? item.markdown ?? item.text ?? "").slice(0, 300)),
    text: turnItems
      .filter((item: any) => item.type === "assistant_message")
      .map((item: any) => String(item.text ?? ""))
      .join("")
      .slice(-400),
    // This turn's requests only (the projection keeps the thread's).
    requests: (projection?.runtimeRequests ?? [])
      .filter((r: any) => !requestsBefore.has(r.id))
      .map((r: any) => ({
        id: r.id,
        kind: r.kind,
        requestKind: r.requestKind ?? null,
        status: r.status,
        decision: r.decision ?? null,
        options: (r.options ?? []).map((o: any) => o.decision),
      })),
    providerThreads: (projection?.providerThreads ?? []).map((thread: any) => ({
      id: thread.id,
      nativeThreadRef: thread.nativeThreadRef ?? null,
      providerInstanceId: thread.providerInstanceId ?? null,
    })),
    ms: Date.now() - started,
  };
};

export const EDIT_AND_TEST =
  "In src/greeting.txt add a new last line `Hello from the CLI.` with your file edit tool (not the shell), then run `bash test.sh` and tell me in one sentence whether it passed.";

/** The files of a Workspace's repo that differ from HEAD (git status), through the admin route. */
export const changed = async (workspace: string): Promise<string> => {
  const answer = (
    await admin("POST", `/_t3flare/agents/workspace-call?id=${encodeURIComponent(workspace)}`, {
      exec: { script: "cd /workspace/repo && git status --porcelain && git diff --stat", timeoutMs: 30_000 },
    })
  ).json as any;
  return String(answer?.result?.stdout ?? answer?.result?.error ?? "").trim();
};
export const reset = async (workspace: string) =>
  admin("POST", `/_t3flare/agents/workspace-call?id=${encodeURIComponent(workspace)}`, {
    exec: { script: "cd /workspace/repo && git checkout -- . && git clean -fdq -e .t3flare", timeoutMs: 30_000 },
  });
