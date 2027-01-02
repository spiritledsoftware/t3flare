// @effect-diagnostics globalDate:off
// Step 4a: one CLI agent turn from t3's own client protocol (a Codex or Pi thread in a Workspace of the fixture), every
// request answered, and the projection's evidence. Used by `scripts/cli4a.ts` and `acceptance.ts --codex/--pi`.
import { endpointModelFor, itemsOf, projectionOf, runsOf, threadWindow, wsCall } from "./client.ts";
import { cloudProjects } from "./fixtureProject.ts";
import { createThread, ensureFixtureProject, settleTurn, type TurnOptions } from "./turn.ts";

export type { TurnOptions };

/** A Workspace with the fixture cloned through t3's own clone, and its project (made once per id). */
export const ensureProject = async (cookie: string, id: string): Promise<{ projectId: string; root: string }> => {
  const root = `/w/${id}`;
  const existing = (await cloudProjects(cookie)).find((project) => project.workspaceRoot === root);
  if (existing !== undefined) return { projectId: existing.id, root };
  return ensureFixtureProject(cookie, id);
};

export const enable = async (cookie: string, instanceId: string, driver: string) =>
  wsCall(cookie, "server.updateSettings", {
    patch: {},
    providerInstanceMutation: { operation: "upsert", instanceId, instance: { driver, enabled: true } },
  });

export const modelOf = (cli: string, slug: string | undefined) =>
  cli === "codex"
    ? { instanceId: "codex", model: slug ?? "gpt-6-luna", options: [] }
    : { instanceId: "pi", model: slug ?? "anthropic/claude-haiku-5-5", options: [] };

/** One turn on a CLI thread (a new one, or `threadId`), every request answered; the projection's evidence. */
export const cliTurn = async (cookie: string, options: TurnOptions) => {
  const started = Date.now();
  const { projectId, root } = await ensureProject(cookie, options.workspace);
  // No model given: the first endpoint model this CLI runs on (`endpointModelFor`), else the old default.
  const model = modelOf(options.cli, options.model ?? (await endpointModelFor(options.cli as "codex" | "pi")));
  let threadId = options.threadId;
  if (threadId === undefined) {
    threadId = await createThread(cookie, {
      projectId,
      title: `${options.cli} ${options.workspace}`,
      modelSelection: model,
      runtimeMode: options.mode,
      interactionMode: options.plan ? "plan" : "default",
    });
  }
  const runsBefore = runsOf(projectionOf(await threadWindow(cookie, threadId))).length;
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
      fileName: item.fileName ?? null,
      input: typeof item.input === "string" ? item.input.slice(0, 120) : null,
      exitCode: item.exitCode ?? null,
      ...(item.type === "error" || item.type === "proposed_plan" ? { detail: JSON.stringify(item).slice(0, 800) } : {}),
    })),
    text: turnItems
      .filter((item: any) => item.type === "assistant_message")
      .map((item: any) => String(item.text ?? ""))
      .join("")
      .slice(-400),
    requests: (projection?.runtimeRequests ?? []).map((r: any) => ({
      id: r.id,
      kind: r.kind,
      requestKind: r.requestKind ?? null,
      status: r.status,
      decision: r.decision ?? null,
    })),
    providerThreads: (projection?.providerThreads ?? []).map((thread: any) => ({
      id: thread.id,
      nativeThreadRef: thread.nativeThreadRef ?? null,
      providerSessionId: thread.providerSessionId ?? null,
      providerInstanceId: thread.providerInstanceId ?? null,
    })),
    providerSessions: (projection?.providerSessions ?? []).map((session: any) => ({
      id: session.id,
      status: session.status,
      cwd: session.cwd ?? null,
    })),
    ms: Date.now() - started,
  };
};
