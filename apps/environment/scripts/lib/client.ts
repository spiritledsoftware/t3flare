// @effect-diagnostics globalDate:off globalFetch:off cryptoRandomUUID:off globalTimers:off anyUnknownInErrorContext:off
// A headless stock-protocol t3 client for the stage scripts (step 2a): pairs with the armed bootstrap token, sends
// commands over /ws (t3's own WsRpcGroup), and reads threads through the bounded HTTP snapshot.
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { RpcClient, RpcSerialization } from "effect/rpc";
import * as Socket from "effect/socket/Socket";

import { CLI_APIS } from "./modelEndpointSpec.ts";
import { withSocketRetry } from "./socketRetry.ts";

export const base = new URL(process.env.T3_URL ?? "http://localhost:8791");
const bootstrapToken = process.env.T3_BOOTSTRAP_TOKEN ?? "local-bootstrap-token-0123456789";
const adminToken = process.env.T3FLARE_ADMIN_TOKEN ?? "local-admin-token";
const accessHeaders: Record<string, string> =
  process.env.T3FLARE_ACCESS_CLIENT_ID && process.env.T3FLARE_ACCESS_CLIENT_SECRET
    ? {
        "cf-access-client-id": process.env.T3FLARE_ACCESS_CLIENT_ID,
        "cf-access-client-secret": process.env.T3FLARE_ACCESS_CLIENT_SECRET,
      }
    : {};

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
export const uuid = () => crypto.randomUUID();

export const admin = async (
  method: string,
  pathname: string,
  body?: unknown,
): Promise<{ status: number; json: any }> => {
  const response = await fetch(new URL(pathname, base), {
    method,
    redirect: "manual",
    headers: {
      ...accessHeaders,
      authorization: `Bearer ${adminToken}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  try {
    return { status: response.status, json: JSON.parse(text) };
  } catch {
    return { status: response.status, json: text.slice(0, 500) };
  }
};

/** Arms pairing and pairs: the session cookie of a browser client. */
export const pair = async (): Promise<string> => {
  await admin("POST", "/_t3flare/arm-bootstrap?minutes=15");
  const response = await fetch(new URL("/api/auth/browser-session", base), {
    method: "POST",
    headers: { "content-type": "application/json", origin: base.origin },
    body: JSON.stringify({ credential: bootstrapToken }),
  });
  if (response.status !== 200) throw new Error(`pairing failed: ${response.status} ${await response.text()}`);
  return response.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
};

/** Mints a one-time pairing credential via `POST /_t3flare/pairing-token` without arming bootstrap or disturbing sessions. */
export const mintAdminPairingToken = async (
  options: {
    readonly label?: string;
    readonly access?: string;
    readonly scopes?: ReadonlyArray<string>;
    readonly purpose?: "peer-link";
  } = {},
): Promise<{
  readonly id: string;
  readonly credential: string;
  readonly expiresAt: string;
  readonly scopes: ReadonlyArray<string>;
  readonly label?: string;
  readonly access?: string;
  readonly purpose?: "peer-link";
  readonly pairUrl?: string;
}> => {
  const result = await admin("POST", "/_t3flare/pairing-token", options);
  if (result.status !== 200 || typeof result.json?.credential !== "string") {
    throw new Error(`admin pairing-token failed: HTTP ${result.status}`);
  }
  return result.json;
};

/** The WebSocket and HTTP helpers against one t3 server: the stage's, or the laptop's (step 3). */
export const clientAt = (base: URL) => {
  const protocol = (cookie: string) => {
    const socketUrl = new URL("/ws?orchestrationProtocol=2", base);
    socketUrl.protocol = base.protocol === "https:" ? "wss:" : "ws:";
    return Layer.effect(RpcClient.Protocol, RpcClient.makeProtocolSocket({ retryTransientErrors: false })).pipe(
      Layer.provide(
        Layer.mergeAll(
          Socket.layerWebSocket(socketUrl.toString()).pipe(
            Layer.provide(
              Layer.succeed(
                Socket.WebSocketConstructor,
                (url) => new WebSocket(url, { headers: { cookie, origin: base.origin } } as never),
              ),
            ),
          ),
          RpcSerialization.layerJson,
        ),
      ),
    );
  };

  /** Opens a /ws client for one call and closes it: the Environment sees a client only while a command is sent. */
  const dispatch = (cookie: string, command: Record<string, unknown>) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* RpcClient.make(WsRpcGroup);
        return yield* client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](command as never);
      }).pipe(Effect.provide(protocol(cookie)), Effect.scoped),
    );

  /** One WS method's answer (any of t3's `WS_METHODS`), on a socket opened for the call; an idempotent method is sent
   * again once if the edge drops the socket (socketRetry.ts). */
  const wsCall = withSocketRetry((cookie, method, payload) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const client = (yield* RpcClient.make(WsRpcGroup)) as unknown as Record<
          string,
          (input: unknown) => Effect.Effect<unknown, unknown>
        >;
        return yield* client[method]!(payload);
      }).pipe(Effect.provide(protocol(cookie)), Effect.scoped),
    ),
  );

  /** Every event of a streaming WS method, until it ends. */
  const wsStream = (cookie: string, method: string, payload: unknown): Promise<ReadonlyArray<unknown>> =>
    Effect.runPromise(
      Effect.gen(function* () {
        const client = (yield* RpcClient.make(WsRpcGroup)) as unknown as Record<
          string,
          (input: unknown) => Stream.Stream<unknown, unknown>
        >;
        return yield* Stream.runCollect(client[method]!(payload));
      }).pipe(Effect.provide(protocol(cookie)), Effect.scoped),
    ).then((chunk) => [...chunk]);

  /** The first event of a streaming WS method (a subscription's snapshot), on a socket opened for the call; sent again
   * once if the edge drops the socket (socketRetry.ts). */
  const wsFirst = withSocketRetry((cookie, method, payload) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const client = (yield* RpcClient.make(WsRpcGroup)) as unknown as Record<
          string,
          (input: unknown) => Stream.Stream<unknown, unknown>
        >;
        return yield* Stream.runHead(client[method]!(payload));
      }).pipe(Effect.provide(protocol(cookie)), Effect.scoped),
    ).then((head) => (head._tag === "Some" ? head.value : undefined)),
  );

  const updateSettings = (cookie: string, patch: Record<string, unknown>) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* RpcClient.make(WsRpcGroup);
        return yield* client[WS_METHODS.serverUpdateSettings]({ patch } as never);
      }).pipe(Effect.provide(protocol(cookie)), Effect.scoped),
    );

  const mutateProject = (cookie: string, command: Record<string, unknown>) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* RpcClient.make(WsRpcGroup);
        return yield* client[WS_METHODS.projectsMutate](command as never);
      }).pipe(Effect.provide(protocol(cookie)), Effect.scoped),
    );

  /** The thread's projection, through the bounded HTTP snapshot the web client reads. */
  const threadWindow = async (cookie: string, threadId: string): Promise<any> => {
    const response = await fetch(new URL(`/api/orchestration/threads/${threadId}/bounded`, base), {
      headers: { cookie, "x-t3-orchestration-protocol": "2" },
    });
    if (response.status !== 200) throw new Error(`thread window ${response.status}`);
    return response.json();
  };

  /** Finds the projection inside the bounded snapshot's answer, whatever wraps it. */
  const projectionOf = (window: any): any => window?.projection ?? window?.snapshot?.projection ?? window;

  const DEFAULT_MODEL = {
    instanceId: "piDurable",
    model: "anthropic/claude-haiku-5-5",
    options: [{ id: "thinking", value: "low" }],
  };

  const createProjectAndThread = async (
    cookie: string,
    options: { readonly title: string; readonly workspaceRoot: string; readonly runtimeMode?: string },
  ) => {
    const projectId = uuid();
    await mutateProject(cookie, {
      type: "project.create",
      commandId: uuid(),
      projectId,
      title: options.title,
      workspaceRoot: options.workspaceRoot,
      createWorkspaceRootIfMissing: true,
    });
    const threadId = uuid();
    await dispatch(cookie, {
      type: "thread.create",
      commandId: uuid(),
      threadId,
      projectId,
      title: options.title,
      modelSelection: DEFAULT_MODEL,
      runtimeMode: options.runtimeMode ?? "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    return { projectId, threadId };
  };

  const sendMessage = (
    cookie: string,
    threadId: string,
    text: string,
    model = DEFAULT_MODEL,
    extra: Record<string, unknown> = {},
  ) => {
    const messageId = uuid();
    return dispatch(cookie, {
      type: "message.dispatch",
      commandId: uuid(),
      threadId,
      messageId,
      text,
      attachments: [],
      modelSelection: model,
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
      ...extra,
    }).then(() => messageId);
  };
  return {
    protocol,
    dispatch,
    wsCall,
    wsStream,
    wsFirst,
    updateSettings,
    mutateProject,
    threadWindow,
    projectionOf,
    DEFAULT_MODEL,
    createProjectAndThread,
    sendMessage,
  };
};

const stage = clientAt(base);
export const protocol = stage.protocol;
export const dispatch = stage.dispatch;
export const wsCall = stage.wsCall;
export const wsStream = stage.wsStream;
export const wsFirst = stage.wsFirst;
export const updateSettings = stage.updateSettings;
export const mutateProject = stage.mutateProject;
export const threadWindow = stage.threadWindow;
export const projectionOf = stage.projectionOf;
export const DEFAULT_MODEL = stage.DEFAULT_MODEL;
export const createProjectAndThread = stage.createProjectAndThread;
export const sendMessage = stage.sendMessage;

export interface RunView {
  readonly id: string;
  readonly status: string;
  readonly restartContinuationOfRunId?: string;
}

/**
 * The model a CLI turn names when its caller gives none: the first model of the first Model endpoint the CLI runs on
 * (`CLI_APIS`), read through the panel's API, so the turn runs on a real endpoint model, not an old selection's
 * fallback. Undefined without one (a stage in the setup state).
 */
export const endpointModelFor = async (cli: "codex" | "pi" | "claude" | "opencode"): Promise<string | undefined> => {
  const listed = ((await admin("GET", "/_t3flare/settings/api/endpoints")).json?.endpoints ?? []) as Array<{
    id: string;
    api: string;
    models?: Array<{ id: string }>;
  }>;
  const apis = CLI_APIS[cli] as ReadonlyArray<string>;
  const endpoint = listed.find((entry) => apis.includes(entry.api) && (entry.models?.length ?? 0) > 0);
  return endpoint === undefined ? undefined : `${endpoint.id}/${endpoint.models![0]!.id}`;
};

export const runsOf = (projection: any): Array<RunView> => projection?.runs ?? [];
export const itemsOf = (projection: any): Array<any> => projection?.turnItems ?? [];

/** Polls until `done(projection)` holds or `timeoutMs` passes. */
export const waitFor = async (
  cookie: string,
  threadId: string,
  done: (projection: any) => boolean,
  timeoutMs = 180_000,
  at: Pick<ReturnType<typeof clientAt>, "threadWindow"> = stage,
) => {
  const started = Date.now();
  let projection: any;
  while (Date.now() - started < timeoutMs) {
    // A window read while the Environment boots again (an idle reset, a restart) can fail: read it again.
    const window = await at.threadWindow(cookie, threadId).catch(() => undefined);
    if (window === undefined) {
      await sleep(1000);
      continue;
    }
    projection = projectionOf(window);
    if (done(projection)) return { projection, ms: Date.now() - started };
    await sleep(1000);
  }
  throw new Error(`timed out after ${timeoutMs} ms; runs: ${JSON.stringify(runsOf(projection).map((r) => r.status))}`);
};

export const SETTLED = new Set(["completed", "failed", "interrupted", "cancelled"]);

/** A file of a Workspace DO's own files (never its Container), as text; "" when it is missing. */
export const readDoText = async (id: string, path: string): Promise<string> => {
  const read = await admin("POST", `/_t3flare/agents/workspace-call?id=${encodeURIComponent(id)}`, {
    fs: { op: "read", path },
  });
  const ok = read.json?.result?.ok;
  if (ok === undefined || ok === null) return "";
  return typeof ok === "string" ? ok : Buffer.from(Object.values(ok as Record<string, number>)).toString("utf8");
};

/**
 * Turns the Durable agent provider on, as the client's onboarding "Turn on" does: a new Environment has it off, and t3
 * resolves a text-generation selection on a provider that is off to its own fallback (upstream-fragility U67).
 */
export const enablePiDurable = (cookie: string) =>
  wsCall(cookie, "server.updateSettings", {
    patch: {},
    providerInstanceMutation: {
      operation: "upsert",
      instanceId: "piDurable",
      instance: { driver: "piDurable", enabled: true },
    },
  });

/** The text-generation setting as t3 resolves it (`server.getConfig`), or null. */
export const textGenerationSetting = async (
  cookie: string,
): Promise<{ readonly instanceId: string; readonly model: string } | null> => {
  const selection =
    ((await wsCall(cookie, "server.getConfig", {})) as any)?.settings?.textGenerationModelSelection ?? null;
  return selection === null ? null : { instanceId: selection.instanceId, model: selection.model };
};

/** Polls the text-generation setting until it names `model` or `timeoutMs` passes; the last one seen. */
export const waitForTextGenerationSetting = async (cookie: string, model: string | undefined, timeoutMs = 30_000) => {
  const started = Date.now();
  let seen = await textGenerationSetting(cookie);
  while (seen?.model !== model && Date.now() - started < timeoutMs) {
    await sleep(1000);
    seen = await textGenerationSetting(cookie);
  }
  return seen;
};

/** The first value under `key` anywhere in `value`. */
export const findKey = (value: any, key: string): any => {
  if (value === null || typeof value !== "object") return undefined;
  if (key in value) return value[key];
  for (const child of Object.values(value)) {
    const found = findKey(child, key);
    if (found !== undefined) return found;
  }
  return undefined;
};

/**
 * Generates a thread's title again on the text-generation model (t3's `thread.metadata.update` with `regenerateTitle`),
 * after putting it back to "New thread", so a renamed title is this model's; the outcome t3 records in
 * `lastTitleRegeneration` (upstream-fragility U67).
 */
export const regenerateTitle = async (cookie: string, threadId: string, timeoutMs = 3 * 60_000) => {
  await dispatch(cookie, { type: "thread.metadata.update", commandId: uuid(), threadId, title: "New thread" });
  const commandId = uuid();
  await dispatch(cookie, { type: "thread.metadata.update", commandId, threadId, regenerateTitle: true });
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const projection = projectionOf(await threadWindow(cookie, threadId).catch(() => undefined));
    const last = findKey(projection, "lastTitleRegeneration");
    if (last?.requestId === commandId)
      return {
        outcome: last.status as string,
        message: (last.message ?? null) as string | null,
        title: findKey(projection, "title") as string | null,
      };
    await sleep(1500);
  }
  return { outcome: "timeout", message: null, title: null };
};
