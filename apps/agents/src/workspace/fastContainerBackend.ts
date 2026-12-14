// @effect-diagnostics globalDate:off globalTimers:off globalConsole:off
// Direct inbound WebSocket Container backend for `@cloudflare/computer`'s `Workspace`.
//
// `@cloudflare/computer`'s stock `ContainerBackend` connects through a 7-step serial waterfall:
//   start -> interceptOutboundHttp (~100 ms) -> HEAD /health (250/500/1000/2000 ms backoff)
//   -> GET /api -> POST /connect (computerd -> computer.internal/health -> WorkspaceProxy -> DO)
//   -> outbound WS upgrade through WorkspaceProxy -> GET /__computerd/info.
//
// `computerd` (0.11.2) already accepts authenticated inbound WebSocket upgrades directly on
// `GET http://container:8080/api` (`Authorization: Bearer <RPC_CLIENT_SECRET>`, `Upgrade: websocket`),
// calling the exact same `acceptWebSocketSession(ws, rpc)`. Driving that endpoint directly over
// `ctx.container.getTcpPort(8080)` eliminates `POST /connect`, the outbound `computer.internal/health`
// probe, and the `WorkspaceProxy` hop for every Cap'n Web RPC frame, while overlapping
// `interceptOutboundHttp`, `/__computerd/info`, and the unauthenticated `/api` 401 check with VM boot.
import type { BackendHandle, WorkspaceBackend } from "@cloudflare/computer";
import type {
  ContainerInstanceSize,
  ContainerLaunchSpec,
  ContainerRuntimeInfo,
  IWorkspaceContainerAPI,
  WorkspaceRef,
} from "@cloudflare/computer/backends/container";
import { newWebSocketRpcSession } from "capnweb";

import { isSnapshotRefusal } from "./baseStart.ts";
import { WORKSPACE_ROOT } from "./constants.ts";

const DEFAULT_EGRESS_HOST = "computer.internal";
const DEFAULT_CONTAINER_PORT = 8080;
const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 20_000;
const DEFAULT_RESTART_ATTEMPTS = 1;
const DEFAULT_PROBE_TIMEOUT_MS = 2_000;
const EGRESS_HEALTH_PATH = "/health";
const EGRESS_API_PATH = "/api";

/** Adaptive poll delay while waiting for computerd to open port 8080: tight during normal boot, gentle on slow image pulls. */
export const pollDelayMs = (elapsedMs: number): number => {
  if (elapsedMs < 1_500) return 10;
  if (elapsedMs < 4_000) return 25;
  if (elapsedMs < 10_000) return 50;
  return 250;
};

/** Transport error recognized by `@cloudflare/computer`'s `isWorkspaceTransportFailure` via `.name`. */
// @effect-diagnostics-next-line extendsNativeError:off -- matched by name in @cloudflare/computer's transport classifier.
export class FastContainerTransportError extends Error {
  override readonly name = "WorkspaceTransportError";
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message, options);
  }
}

/** Ignore-pattern mismatch recognized by `ContainerOnlyBackend` via `.name`. */
// @effect-diagnostics-next-line extendsNativeError:off -- matched by name in ContainerOnlyBackend.
export class ContainerIgnoreMismatchError extends Error {
  override readonly name = "ContainerIgnoreMismatchError";
  readonly declared: ReadonlyArray<string>;
  readonly actual: ReadonlyArray<string>;
  readonly supported: boolean;
  constructor(
    message: string,
    details: {
      readonly declared: ReadonlyArray<string>;
      readonly actual: ReadonlyArray<string>;
      readonly supported: boolean;
    },
  ) {
    super(message);
    this.declared = details.declared;
    this.actual = details.actual;
    this.supported = details.supported;
  }
}

export interface IgnoreReport {
  readonly patterns: ReadonlyArray<string>;
  readonly root: string | undefined;
  readonly mountPoint: string | undefined;
  readonly supported: boolean;
}

const UNSUPPORTED_REPORT: IgnoreReport = {
  patterns: [],
  root: undefined,
  mountPoint: undefined,
  supported: false,
};

const stripSlashes = (value: string): string => {
  let out = value;
  while (out.startsWith("/")) out = out.slice(1);
  while (out.endsWith("/")) out = out.slice(0, -1);
  return out;
};

const normalizePattern = (raw: string, mountPoint: string | undefined): string => {
  const pattern = raw.trim();
  const exclude = pattern.startsWith("!");
  let body = exclude ? pattern.slice(1) : pattern;
  const base = mountPoint?.replace(/\/+$/, "") ?? "";
  if (base !== "" && (body === base || body.startsWith(`${base}/`))) body = body.slice(base.length) || "/";
  const parts = stripSlashes(body).split("/");
  const canonical = parts[0] === "**" ? parts.join("/") : `/${parts.join("/")}`;
  return `${exclude ? "!" : ""}${canonical}`;
};

const formatList = (entries: ReadonlyArray<string>): string =>
  entries.length === 0 ? "(none)" : entries.map((entry) => JSON.stringify(entry)).join(", ");

export const readIgnoreReport = (info: unknown): IgnoreReport => {
  if (typeof info !== "object" || info === null || !("ignore" in info)) return UNSUPPORTED_REPORT;
  const report = (info as { readonly ignore?: unknown }).ignore;
  if (typeof report !== "object" || report === null) return UNSUPPORTED_REPORT;
  const typed = report as { readonly supported?: unknown; readonly patterns?: unknown; readonly root?: unknown };
  if (typed.supported !== true) return UNSUPPORTED_REPORT;
  if (!Array.isArray(typed.patterns) || !typed.patterns.every((entry): entry is string => typeof entry === "string"))
    return UNSUPPORTED_REPORT;
  const mountPoint = (info as { readonly mountPoint?: unknown }).mountPoint;
  return {
    patterns: typed.patterns,
    root: typeof typed.root === "string" ? typed.root : undefined,
    mountPoint: typeof mountPoint === "string" && mountPoint !== "" ? mountPoint : WORKSPACE_ROOT,
    supported: true,
  };
};

export const assertIgnoreMatches = (declared: ReadonlyArray<string> | undefined, resolved: IgnoreReport): void => {
  if (declared === undefined) return;
  if (!resolved.supported) {
    throw new ContainerIgnoreMismatchError(
      `This container's computerd does not support MOUNT_IGNORE patterns, but \`ignore\` declared ${formatList(declared)}.`,
      { declared: [...declared], actual: [], supported: false },
    );
  }
  const expected = declared.map((pattern) => normalizePattern(pattern, resolved.mountPoint));
  const actual = resolved.patterns.map((pattern) => normalizePattern(pattern, undefined));
  if (expected.length === actual.length && expected.every((value, i) => value === actual[i])) return;
  const actualSet = new Set(actual);
  const expectedSet = new Set(expected);
  const missing = expected.filter((value) => !actualSet.has(value));
  const unexpected = actual.filter((value) => !expectedSet.has(value));
  const parts: Array<string> = [];
  if (missing.length > 0) parts.push(`declared but not applied by the container: ${formatList(missing)}`);
  if (unexpected.length > 0) parts.push(`applied by the container but not declared: ${formatList(unexpected)}`);
  if (parts.length === 0)
    parts.push(`the container applies the same patterns in a different order (${formatList(actual)})`);
  throw new ContainerIgnoreMismatchError(`Container MOUNT_IGNORE does not match \`ignore\`: ${parts.join("; ")}.`, {
    declared: [...declared],
    actual: [...resolved.patterns],
    supported: true,
  });
};

const bearerMatches = (header: string | null, expected: string | undefined): boolean => {
  if (expected === undefined || expected === "" || header === null) return false;
  const separator = header.indexOf(" ");
  if (separator === -1) return false;
  if (header.slice(0, separator).toLowerCase() !== "bearer") return false;
  const presented = header.slice(separator + 1).trim();
  if (presented.length !== expected.length) return false;
  let differences = 0;
  for (let i = 0; i < expected.length; i += 1) differences |= presented.charCodeAt(i) ^ expected.charCodeAt(i);
  return differences === 0;
};

const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Non-blocking Base snapshot watch returned by `startContainer` when a fresh start used a snapshot. */
export interface SnapshotWatch {
  readonly snapshotId: string;
  readonly monitor: () => Promise<void>;
  readonly destroy: () => Promise<void>;
  readonly refused: (id: string, message: string, late: boolean) => void;
  readonly restored: (id: string) => void;
  /** Re-runs start from the Workspace image (no snapshot) after a fast refusal. */
  readonly startFromImage: () => Promise<ContainerRuntimeInfo>;
}

/** Extended start result from WorkspaceDO: allows overlapping lease/storage writes and non-blocking snapshot watch. */
export interface FastStartResult {
  readonly info: ContainerRuntimeInfo;
  /** Background tasks (e.g. budget=0 lease & alarm) kicked off beside VM boot and awaited before connect resolves. */
  readonly postStart?: Promise<void>;
  /** Set when a fresh Container started from a Base snapshot so connect races `monitor()` instead of sleeping 1 s. */
  readonly snapshotWatch?: SnapshotWatch;
}

export interface FastContainerHost extends IWorkspaceContainerAPI {
  startFast?(spec: ContainerLaunchSpec): Promise<FastStartResult>;
  restartFast?(spec: ContainerLaunchSpec): Promise<FastStartResult>;
}

export interface FastContainerBackendOptions {
  readonly id?: string;
  readonly container: () => { getWorkspaceContainer(): FastContainerHost | Promise<FastContainerHost> };
  readonly workspace: WorkspaceRef;
  readonly name: string;
  readonly instance: ContainerInstanceSize;
  readonly egressHost?: string;
  readonly containerPort?: number;
  readonly connectTimeoutMs?: number;
  readonly heartbeatIntervalMs?: number;
  readonly restartAttempts?: number;
  readonly probeTimeoutMs?: number;
  readonly ignore?: ReadonlyArray<string>;
  readonly containerEnv?: Readonly<Record<string, string>>;
}

export class FastContainerBackend implements WorkspaceBackend {
  readonly type = "cloudflare-container";
  readonly id: string;
  readonly description =
    "A shell in a full Linux container: npm, node, python, package managers, test runners, and native binaries. It has network access. Starts much more slowly than an in-Worker backend because the container must boot.";

  readonly #options: {
    readonly container: FastContainerBackendOptions["container"];
    readonly workspace: WorkspaceRef;
    readonly name: string;
    readonly instance: ContainerInstanceSize;
    readonly egressHost: string;
    readonly containerPort: number;
    readonly connectTimeoutMs: number;
    readonly heartbeatIntervalMs: number;
    readonly restartAttempts: number;
    readonly probeTimeoutMs: number;
    readonly ignore: ReadonlyArray<string> | undefined;
    readonly containerEnv: Readonly<Record<string, string>> | undefined;
  };

  #handle: BackendHandle | undefined;
  #clientSecret: string | undefined;
  #pendingUpgrade: Promise<WebSocket> | undefined;
  #resolveUpgrade: ((ws: WebSocket) => void) | undefined;
  #rejectUpgrade: ((error: unknown) => void) | undefined;
  #cleanFreshRemoteRev: (() => Promise<number | undefined>) | undefined;

  constructor(options: FastContainerBackendOptions) {
    this.id = options.id ?? "container-shell";
    this.#options = {
      container: options.container,
      workspace: options.workspace,
      name: options.name,
      instance: options.instance,
      egressHost: options.egressHost ?? DEFAULT_EGRESS_HOST,
      containerPort: options.containerPort ?? DEFAULT_CONTAINER_PORT,
      connectTimeoutMs: options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
      heartbeatIntervalMs: options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS,
      restartAttempts: options.restartAttempts ?? DEFAULT_RESTART_ATTEMPTS,
      probeTimeoutMs: options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
      ignore: options.ignore,
      containerEnv: options.containerEnv,
    };
  }

  async connect(): Promise<BackendHandle> {
    if (this.#handle !== undefined) return this.#handle;
    const connectStarted = Date.now();
    const deadline = connectStarted + this.#options.connectTimeoutMs;
    const host = await this.#options.container().getWorkspaceContainer();
    const priorExit = await host.exitInfo().catch(() => null);
    const env: Record<string, string> = {
      PORT: String(this.#options.containerPort),
      MOUNT_POINT: WORKSPACE_ROOT,
      COMPUTERD_DB: "memory",
      ...(this.#options.ignore !== undefined ? { MOUNT_IGNORE: this.#options.ignore.join(",") } : {}),
      ...this.#options.containerEnv,
    };
    const spec = this.#launchSpec(env);

    let startResult: FastStartResult;
    try {
      startResult = host.startFast !== undefined ? await host.startFast(spec) : { info: await host.start(spec) };
    } catch (error) {
      throw new FastContainerTransportError(
        this.#formatStageError("start", {
          attempt: 1,
          maxAttempts: this.#options.restartAttempts + 1,
          restarts: 0,
          lastError: error,
          priorExit,
        }),
        { cause: error },
      );
    }

    let runtimeId = startResult.info.runtimeId;
    let clientSecret = startResult.info.clientSecret;
    let startOutcome = startResult.info.outcome;
    let postStart = startResult.postStart;
    let snapshotWatch = startResult.snapshotWatch;
    this.#clientSecret = clientSecret;

    // Kick off interceptOutboundHttp immediately in parallel with VM boot & WebSocket polling so git
    // credential helper + CLI model relay egress are ready without adding ~60-115 ms to the critical path.
    let egressReady = this.#startEgress(host);

    const maxAttempts = this.#options.restartAttempts + 1;
    const totalBudget = Math.max(0, deadline - Date.now());
    const perAttemptBudget = Math.max(250, Math.floor(totalBudget / maxAttempts));

    let ws: WebSocket | undefined;
    let attempt = 0;
    let restarts = 0;
    let lastError: unknown;
    let snapshotFallenBack = false;
    let cancelPriorWatch: (() => void) | undefined;

    while (attempt < maxAttempts) {
      attempt++;
      const attemptDeadline = Math.min(deadline, Date.now() + perAttemptBudget);

      // Attach a non-blocking snapshot refusal race (only when this start used a Base snapshot).
      let watchActive = snapshotWatch !== undefined;
      let watchSuperseded = false;
      let refusalMessage: string | undefined;
      let notifyRefusal: (() => void) | undefined;
      const refusalPromise = new Promise<"refused">((resolve) => {
        notifyRefusal = () => resolve("refused");
      });
      const currentWatch = snapshotWatch;
      if (currentWatch !== undefined) {
        cancelPriorWatch = () => {
          watchSuperseded = true;
        };
        void currentWatch.monitor().then(
          () => undefined,
          (error: unknown) => {
            if (watchSuperseded || !isSnapshotRefusal(error)) return;
            const message = describeError(error);
            if (watchActive) {
              refusalMessage = message;
              notifyRefusal?.();
            } else {
              void currentWatch
                .destroy()
                .catch(() => undefined)
                .then(() => {
                  if (!watchSuperseded) currentWatch.refused(currentWatch.snapshotId, message, true);
                });
            }
          },
        );
      }

      const dialResult = await this.#dialDirectOrFallback(
        host,
        clientSecret,
        attemptDeadline,
        connectStarted,
        egressReady,
        currentWatch === undefined ? undefined : refusalPromise,
        () => refusalMessage !== undefined,
      );
      watchActive = false;

      if (dialResult.kind === "refused" && currentWatch !== undefined && !snapshotFallenBack) {
        snapshotFallenBack = true;
        watchSuperseded = true;
        cancelPriorWatch = undefined;
        snapshotWatch = undefined;
        await currentWatch.destroy().catch(() => undefined);
        currentWatch.refused(currentWatch.snapshotId, refusalMessage ?? "snapshot not found", false);
        try {
          const fallbackInfo = await currentWatch.startFromImage();
          runtimeId = fallbackInfo.runtimeId;
          clientSecret = fallbackInfo.clientSecret;
          startOutcome = fallbackInfo.outcome;
          this.#clientSecret = clientSecret;
          egressReady = this.#startEgress(host);
          attempt--;
          continue;
        } catch (error) {
          throw new FastContainerTransportError(
            this.#formatStageError("start", { attempt, maxAttempts, restarts, lastError: error, priorExit }),
            { cause: error },
          );
        }
      }

      if (dialResult.kind === "connected") {
        ws = dialResult.ws;
        if (currentWatch !== undefined) currentWatch.restored(currentWatch.snapshotId);
        break;
      }

      lastError = dialResult.kind === "failed" ? dialResult.error : new Error("snapshot refused");
      if (attempt < maxAttempts) {
        cancelPriorWatch?.();
        cancelPriorWatch = undefined;
        snapshotWatch = undefined;
        try {
          const restarted =
            host.restartFast !== undefined ? await host.restartFast(spec) : { info: await host.restart(spec) };
          runtimeId = restarted.info.runtimeId;
          clientSecret = restarted.info.clientSecret;
          startOutcome = restarted.info.outcome;
          postStart = restarted.postStart;
          snapshotWatch = restarted.snapshotWatch;
          this.#clientSecret = clientSecret;
          egressReady = this.#startEgress(host);
          restarts++;
        } catch (error) {
          throw new FastContainerTransportError(
            this.#formatStageError("restart", { attempt, maxAttempts, restarts, lastError: error, priorExit }),
            { cause: error },
          );
        }
      }
    }

    if (ws === undefined) {
      cancelPriorWatch?.();
      throw new FastContainerTransportError(
        this.#formatStageError("health", { attempt, maxAttempts, restarts, lastError, priorExit }),
        lastError instanceof Error ? { cause: lastError } : undefined,
      );
    }

    // Create the Cap'n Web session immediately and run auth check, ignore check, egress, and postStart in parallel.
    const stub = newWebSocketRpcSession(ws) as unknown as BackendHandle["rpc"] & {
      onRpcBroken(callback: (error: unknown) => void): void;
      [Symbol.dispose]?(): void;
    };

    let stopHeartbeat: (() => void) | undefined;
    let currentHandle: BackendHandle | undefined;
    const closed = new Promise<void>((resolve) => {
      let fired = false;
      const onClose = () => {
        if (fired) return;
        fired = true;
        stopHeartbeat?.();
        resolve();
        if (currentHandle !== undefined && this.#handle === currentHandle) {
          this.#handle = undefined;
          this.#cleanFreshRemoteRev = undefined;
        }
      };
      ws.addEventListener("close", onClose, { once: true });
      ws.addEventListener("error", onClose, { once: true });
      stub.onRpcBroken(onClose);
    });

    const cleanup = () => {
      stopHeartbeat?.();
      try {
        stub[Symbol.dispose]?.();
      } catch {
        // Already disposed.
      }
      try {
        ws.close();
      } catch {
        // Already closed.
      }
    };

    const freshMemoryStart =
      (startOutcome === "launched" || startOutcome === "relaunched") && env.COMPUTERD_DB === "memory";

    // Verify MOUNT_IGNORE, unauthenticated /api 401 enforcement, egress interception, and any deferred lease
    // concurrently before returning the handle so no command or sync ever runs on an unverified Container.
    let resolvedIgnore: IgnoreReport;
    try {
      const [ignoreReport] = await Promise.all([
        this.#resolveIgnore(host, clientSecret),
        this.#requireAuthEnforced(host, deadline),
        egressReady,
        postStart ?? Promise.resolve(),
      ]);
      resolvedIgnore = ignoreReport;
      assertIgnoreMatches(this.#options.ignore, resolvedIgnore);
    } catch (error) {
      cleanup();
      throw error;
    }

    if (this.#options.heartbeatIntervalMs > 0) {
      stopHeartbeat = startHeartbeat(
        this.#options.heartbeatIntervalMs,
        () => stub.sync.watermarks(),
        () => {
          try {
            ws.close();
          } catch {
            // Already closed.
          }
        },
      );
    }

    // On a freshly launched in-memory `computerd`, before any sync mutation or shell command runs:
    // - `watermarks()` is guaranteed to be `{ currentRev: 0, pushRev: 0, fetchCursor: { rev: 0, path: null } }`.
    // - `hasObjects()` is guaranteed to be `[]` (the empty in-memory blob store holds no objects yet).
    // Short-circuiting these initial probes eliminates 1-2 Cap'n Web round-trips on every cold start.
    // Property reads (e.g. `typeof remote.applyChangePack === "function"` in `runPushBlock`) must not
    // invalidate `emptyObjectsStore`; only invoking a sync mutation/fetch or accessing `shell` clears it.
    let initialWatermarksAvailable = freshMemoryStart;
    let emptyObjectsStore = freshMemoryStart;
    let shellAccessed = false;
    let lastPushRev: number | undefined;
    const syncRpc: BackendHandle["rpc"]["sync"] = freshMemoryStart
      ? new Proxy(stub.sync, {
          get(target, prop, receiver) {
            if (prop === "watermarks") {
              return (input?: { readonly settle?: boolean }) => {
                if (initialWatermarksAvailable && input?.settle !== true) {
                  initialWatermarksAvailable = false;
                  return Promise.resolve({
                    currentRev: 0,
                    pushRev: 0,
                    fetchCursor: { rev: 0, path: null },
                  });
                }
                initialWatermarksAvailable = false;
                return input === undefined ? target.watermarks() : target.watermarks(input);
              };
            }
            if (prop === "hasObjects") {
              return (hashes: Array<Uint8Array>) => {
                initialWatermarksAvailable = false;
                if (emptyObjectsStore) return Promise.resolve([]);
                return target.hasObjects(hashes);
              };
            }
            if (prop === "push") {
              const value: unknown = Reflect.get(target, prop, receiver);
              if (typeof value === "function") {
                return async (...args: Array<unknown>) => {
                  initialWatermarksAvailable = false;
                  emptyObjectsStore = false;
                  const result = (await Reflect.apply(value, target, args)) as { readonly rev?: unknown } | undefined;
                  if (typeof result?.rev === "number" && result.rev > 0) lastPushRev = result.rev;
                  return result;
                };
              }
              return value;
            }
            if (prop === "applyChangePack") {
              const value: unknown = Reflect.get(target, prop, receiver);
              if (typeof value === "function") {
                return (...args: Array<unknown>) => {
                  initialWatermarksAvailable = false;
                  emptyObjectsStore = false;
                  // Pack push does not return `computerd`'s post-apply `rev`; clear cached rev so
                  // `cleanFreshRemoteRev()` queries real `watermarks().currentRev`.
                  lastPushRev = undefined;
                  return Reflect.apply(value, target, args);
                };
              }
              return value;
            }
            const value: unknown = Reflect.get(target, prop, receiver);
            if (typeof value === "function") {
              return (...args: Array<unknown>) => {
                initialWatermarksAvailable = false;
                emptyObjectsStore = false;
                return Reflect.apply(value, target, args);
              };
            }
            return value;
          },
        })
      : stub.sync;

    const handle: BackendHandle = {
      rpc: {
        sync: syncRpc,
        get shell() {
          initialWatermarksAvailable = false;
          emptyObjectsStore = false;
          shellAccessed = true;
          return stub.shell;
        },
      },
      runtimeId,
      closed,
      ignore: resolvedIgnore,
      close: async () => {
        cleanup();
        if (this.#handle === handle) {
          this.#handle = undefined;
          this.#cleanFreshRemoteRev = undefined;
        }
      },
    };
    currentHandle = handle;
    this.#cleanFreshRemoteRev = freshMemoryStart
      ? async () => {
          if (this.#handle !== handle || shellAccessed) return undefined;
          if (lastPushRev !== undefined) return lastPushRev;
          try {
            const wm = await stub.sync.watermarks();
            if (this.#handle !== handle || shellAccessed) return undefined;
            return typeof wm.currentRev === "number" && wm.currentRev > 0 ? wm.currentRev : undefined;
          } catch {
            return undefined;
          }
        }
      : undefined;
    this.#handle = handle;
    return handle;
  }

  /**
   * Returns `computerd`'s current revision when the active connection is a freshly launched in-memory `computerd`
   * whose `shell` RPC has never been accessed yet, so `WorkspaceDO` can align `fetchCursor` immediately after a
   * cold-boot push without streaming the just-pushed workspace back on the first pull.
   */
  async cleanFreshRemoteRev(): Promise<number | undefined> {
    return this.#cleanFreshRemoteRev === undefined ? undefined : this.#cleanFreshRemoteRev();
  }

  /** Fallback handler for outbound `/api` WebSocket upgrade when `POST /connect` is used. */
  async handleFetch(req: Request): Promise<Response> {
    if (new URL(req.url).pathname !== EGRESS_API_PATH) return new Response("not found", { status: 404 });
    if (req.headers.get("upgrade") !== "websocket")
      return new Response(`${EGRESS_API_PATH} requires a websocket upgrade`, { status: 400 });
    if (!bearerMatches(req.headers.get("authorization"), this.#clientSecret)) {
      return new Response("unauthorized", { status: 401, headers: { "www-authenticate": "Bearer" } });
    }
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    server.accept();
    if (this.#resolveUpgrade !== undefined) {
      this.#resolveUpgrade(server);
    } else {
      server.close(1011, "no pending connect");
      return new Response("no pending connect", { status: 409 });
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  #launchSpec(env: Record<string, string>): ContainerLaunchSpec {
    return {
      env,
      enableInternet: true,
      name: this.#options.name,
      instance: this.#options.instance,
    };
  }

  /** Starts egress interception and attaches a no-op rejection handler so discarded attempts never leak unhandled rejections. */
  #startEgress(host: FastContainerHost): Promise<void> {
    const ready = this.#setupEgress(host);
    void ready.catch(() => undefined);
    return ready;
  }

  async #setupEgress(host: FastContainerHost): Promise<void> {
    try {
      await host.interceptOutboundHttp(this.#options.egressHost, this.#options.workspace);
    } catch (error) {
      throw new FastContainerTransportError(
        this.#formatStageError("egress", {
          attempt: 1,
          maxAttempts: this.#options.restartAttempts + 1,
          restarts: 0,
          lastError: error,
        }),
        { cause: error },
      );
    }
  }

  async #dialDirectOrFallback(
    host: FastContainerHost,
    clientSecret: string,
    deadline: number,
    startedAt: number,
    egressReady: Promise<void>,
    refusalPromise: Promise<"refused"> | undefined,
    isRefused: () => boolean,
  ): Promise<
    | { readonly kind: "connected"; readonly ws: WebSocket }
    | { readonly kind: "refused" }
    | { readonly kind: "failed"; readonly error: unknown }
  > {
    let lastError: unknown;
    const retryOrStop = async (
      error: unknown,
    ): Promise<{ readonly kind: "refused" } | { readonly kind: "failed"; readonly error: unknown } | undefined> => {
      lastError = error;
      if (isRefused()) return { kind: "refused" };
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { kind: "failed", error: lastError };
      const waitMs = Math.min(pollDelayMs(Date.now() - startedAt), remaining);
      const slept =
        refusalPromise === undefined
          ? await sleep(waitMs).then(() => "slept" as const)
          : await Promise.race([sleep(waitMs).then(() => "slept" as const), refusalPromise]);
      return slept === "refused" ? { kind: "refused" } : undefined;
    };
    while (Date.now() < deadline) {
      if (isRefused()) return { kind: "refused" };
      const timeoutMs = Math.min(this.#options.probeTimeoutMs, Math.max(50, deadline - Date.now()));
      // Use a manually cleared AbortController instead of AbortSignal.timeout(timeoutMs): in workerd, a fetch()
      // signal stays attached to an upgraded 101 WebSocket, so an uncancelled timeout aborts the live WS with 1006
      // after probeTimeoutMs (2 s), killing multi-block syncs and long-lived sessions.
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(new DOMException(`direct /api upgrade timed out after ${timeoutMs}ms`, "TimeoutError")),
        timeoutMs,
      );
      let outcome: Response | "refused";
      try {
        const fetchPromise = host.fetchPort(this.#options.containerPort, "http://container/api", {
          headers: {
            upgrade: "websocket",
            authorization: `Bearer ${clientSecret}`,
          },
          signal: controller.signal,
        });
        outcome =
          refusalPromise === undefined ? await fetchPromise : await Promise.race([fetchPromise, refusalPromise]);
        if (outcome === "refused") {
          controller.abort(new DOMException("snapshot refused", "AbortError"));
          void fetchPromise
            .then((res) => {
              res.webSocket?.close();
              return res.body?.cancel();
            })
            .catch(() => undefined);
          return { kind: "refused" };
        }
      } catch (error) {
        const terminal = await retryOrStop(error);
        if (terminal !== undefined) return terminal;
        continue;
      } finally {
        clearTimeout(timer);
      }
      if (outcome.status === 101 && outcome.webSocket != null) {
        if (controller.signal.aborted) {
          // Guard against a same-turn timer race: never hand back a WebSocket whose upgrade signal already fired.
          try {
            outcome.webSocket.close();
          } catch {
            // Already closed.
          }
          const terminal = await retryOrStop(controller.signal.reason ?? new Error("direct /api upgrade aborted"));
          if (terminal !== undefined) return terminal;
          continue;
        }
        outcome.webSocket.accept();
        return { kind: "connected", ws: outcome.webSocket };
      }
      await outcome.body?.cancel().catch(() => undefined);
      if (outcome.status >= 500 && outcome.status <= 599) {
        // Transient container/proxy startup error (e.g. 502/503 while port 8080 warms up): retry instead of restarting.
        const terminal = await retryOrStop(new Error(`direct /api returned ${outcome.status}`));
        if (terminal !== undefined) return terminal;
        continue;
      }
      // Container port answered HTTP, but did not upgrade WebSocket directly: fall back to POST /connect
      // outside the poll-retry catch so non-transient egress or /connect errors fail fast / trigger restart.
      if (outcome.status === 401 || outcome.status === 403) {
        return { kind: "failed", error: new Error(`direct /api returned ${outcome.status}`) };
      }
      try {
        await egressReady;
        const ws = await this.#connectViaOutbound(host, deadline, clientSecret);
        return { kind: "connected", ws };
      } catch (error) {
        return { kind: "failed", error };
      }
    }
    return { kind: "failed", error: lastError ?? new Error("computerd connect timed out") };
  }

  /** Fallback path matching stock `ContainerBackend`'s `POST /connect` -> outbound WS upgrade. */
  async #connectViaOutbound(host: FastContainerHost, deadline: number, clientSecret: string): Promise<WebSocket> {
    this.#pendingUpgrade = new Promise<WebSocket>((resolve, reject) => {
      this.#resolveUpgrade = resolve;
      this.#rejectUpgrade = reject;
    });
    this.#pendingUpgrade.catch(() => undefined);
    const remaining = Math.max(0, deadline - Date.now());
    let res: Response;
    try {
      res = await host.fetchPort(this.#options.containerPort, "http://container/connect", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${clientSecret}`,
        },
        body: JSON.stringify({
          base: `http://${this.#options.egressHost}`,
          health: EGRESS_HEALTH_PATH,
          api: EGRESS_API_PATH,
          healthTimeoutMs: remaining,
        }),
      });
    } catch (error) {
      this.#rejectUpgrade?.(error);
      this.#clearUpgrade();
      throw new FastContainerTransportError(
        `ContainerBackend(${this.id}) [stage=connect]: POST /connect failed: ${describeError(error)}`,
        {
          cause: error,
        },
      );
    }
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      const cause = new Error(`/connect ${res.status}`);
      this.#rejectUpgrade?.(cause);
      this.#clearUpgrade();
      throw new FastContainerTransportError(
        `ContainerBackend(${this.id}) [stage=connect]: POST /connect returned ${res.status}: ${body}`,
        {
          cause,
        },
      );
    }
    await res.body?.cancel().catch(() => undefined);
    const upgrade = this.#pendingUpgrade;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        upgrade,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new FastContainerTransportError(
                  `ContainerBackend(${this.id}) [stage=ws]: /api upgrade did not arrive within ${this.#options.connectTimeoutMs}ms`,
                ),
              ),
            Math.max(0, deadline - Date.now()),
          );
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      this.#clearUpgrade();
    }
  }

  #clearUpgrade(): void {
    this.#pendingUpgrade = undefined;
    this.#resolveUpgrade = undefined;
    this.#rejectUpgrade = undefined;
  }

  async #requireAuthEnforced(host: FastContainerHost, deadline: number): Promise<void> {
    let status: number;
    try {
      const res = await host.fetchPort(this.#options.containerPort, "http://container/api", {
        signal: AbortSignal.timeout(Math.min(this.#options.probeTimeoutMs, Math.max(50, deadline - Date.now()))),
      });
      status = res.status;
      await res.text().catch(() => "");
    } catch {
      return;
    }
    if (status === 401) return;
    throw new FastContainerTransportError(
      `ContainerBackend(${this.id}) [stage=auth]: container served an unauthenticated request to /api with ${status}, so this workspace would run without authorization.`,
    );
  }

  async #resolveIgnore(host: FastContainerHost, clientSecret: string): Promise<IgnoreReport> {
    try {
      const res = await host.fetchPort(this.#options.containerPort, "http://container/__computerd/info", {
        headers: { authorization: `Bearer ${clientSecret}` },
        signal: AbortSignal.timeout(this.#options.probeTimeoutMs),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        return UNSUPPORTED_REPORT;
      }
      return readIgnoreReport(await res.json());
    } catch {
      return UNSUPPORTED_REPORT;
    }
  }

  #formatStageError(
    stage: string,
    info: {
      readonly attempt: number;
      readonly maxAttempts: number;
      readonly restarts: number;
      readonly lastError: unknown;
      readonly priorExit?: { readonly reason: string } | null;
    },
  ): string {
    const priorExit = info.priorExit ? ` priorExit=${JSON.stringify(info.priorExit.reason)}` : "";
    return `ContainerBackend(${this.id}): connect failed at stage=${stage} port=${this.#options.containerPort} attempt=${info.attempt}/${info.maxAttempts} restarts=${info.restarts} timeoutMs=${this.#options.connectTimeoutMs}${priorExit} lastError=${describeError(info.lastError)}`;
  }
}

const startHeartbeat = (intervalMs: number, ping: () => Promise<unknown>, onFailure: () => void): (() => void) => {
  let stopped = false;
  const stop = () => {
    stopped = true;
    clearInterval(timer);
  };
  const timer = setInterval(() => {
    if (stopped) return;
    void ping().catch(() => {
      if (stopped) return;
      stop();
      onFailure();
    });
  }, intervalMs);
  return stop;
};
