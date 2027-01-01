// @effect-diagnostics globalDate:off globalConsole:off globalTimers:off extendsNativeError:off anyUnknownInErrorContext:off
// The admin routes (`/_t3flare/*`, ADR-0010). The Worker has verified the caller (Access assertion plus the
// admin token, ../access.ts) before forwarding; these never boot t3 unless the route is about booting it.
//
//   GET  /_t3flare/health                       boot record, safe mode, runtime, activity, alarm, SQL adapter and row counters
//   POST /_t3flare/safe-mode?on=1|0             toggle safe mode by hand
//   POST /_t3flare/fault/boot-failures?count=N  make the next N boots fail (to prove automatic safe mode)
//   POST /_t3flare/sql                          read-only SQL: {"sql": "...", "params": [...]}
//   GET  /_t3flare/peer-links/count             SPI-1061 pre-B: how many outward link rows t3 stores (a count only; prod-safe)
//   POST /_t3flare/arm-bootstrap?minutes=15     seed t3's bootstrap grant for a window (restarts t3 in place); 400 unless minutes > 0
//   POST /_t3flare/disarm-bootstrap
//   POST /_t3flare/pairing-token                mint a one-time pairing credential directly without arming bootstrap or restarting t3
//   POST /_t3flare/restart?mode=abort|in-place  reset the object (as an eviction does), or restart t3 only
//   POST /_t3flare/idle-check?force=1           run the idle check now (force: ignore the idle delay)
//   POST /_t3flare/check/reboot                 boot t3 twice in this isolate, report module state that survived
//   POST /_t3flare/check/sql                    withTransaction rollback and >100 parameters through t3's client
//   POST /_t3flare/fixtures/turn-items          {"threadIds": [...], "runs": 3, "marker": "..."}
//   POST /_t3flare/check/workspaces             step 2a M2: unlisted `/w` ids fail without touching a DO; `/w` lists the registry
//   POST /_t3flare/check/agents?repo=<o/n>&other=<o/n>[&budget=0|1]  step 2a M0: the agents Worker both ways, Containers,
//                                               paths, budget, token scope (repo and other required: 400 without them)
//   GET  /_t3flare/agents/session?thread=<id>   a Session's state as it would push it (differ fixtures, diagnosis)
//   POST /_t3flare/agents/drop-turns?thread=<id> a test's fault: the Session forgets its turns (the inverse guard)
//   GET  /_t3flare/agents/session-diagnostics?thread=<id>  a Session's start and alarm counts
//   POST /_t3flare/agents/session-restart?thread=<id>  a test's fault: the Session DO restarts (as an eviction does)
//   POST /_t3flare/agents/proxy-fault?thread=<id> a test's fault (stages only; the Session refuses on prod): its model
//                                               requests get {"fixture","resetAt"}'s answer until that reset
//   GET  /_t3flare/agents/router-trace?clear=1   the process router's recent commands (git, gh, missing binaries), and its live git bridges
//   GET  /_t3flare/agents/workspaces            the Workspace registry, each with its Container's and terminals' state
//   POST /_t3flare/agents/workspace-stop?id=<id>  stop a ready Workspace's Container now (audited, ADR-0044)
//   POST /_t3flare/agents/workspace-remove?id=<id> purge a Workspace (step 2b: its DO's files with it; forced)
//   POST /_t3flare/agents/workspace-purge?id=<id>[&force=1]  step 2b: purge, with a project's Worktree Workspaces,
//                                               refused while any is referenced unless forced (audited, ADR-0044)
//   POST /_t3flare/agents/workspace-restore?id=<id> step 2b: a tombstone back to ready (audited, ADR-0044)
//   GET  /_t3flare/agents/budget                step 2b: the Container budget's leases, by Workspace
//   GET  /_t3flare/agents/sweep[?dry=1]           step 2b: the Workspace sweep (dry: what it would do, with reasons)
//   POST /_t3flare/agents/workspace-probe?id=<id>  the repo revision moves on a write and a delete (read cache check)
//   POST /_t3flare/agents/workspace-workflows?id=<id>&on=1|0  the owner's opt-in to `workflows: write` on the Workspace's Container tokens
//   POST /_t3flare/agents/workspace-call?id=<id>   step 2a M3 checks: {"fs"|"git"|"checkpoint"|"exec"|"credentialHelper"|"killExecs"|"reclaimReason": input} on the Workspace DO
//   GET  /_t3flare/agents/checkpoint-trace?clear=1 the checkpoint operations the Workspace DOs answered, and by which side
//   POST /_t3flare/check/connect-leak            step 3+: T3 Connect's secrets (names only) found in {"text"} (Workers Logs)
//   POST /_t3flare/check/peer-leak               step 3: secrets (names only) in a Workspace's Container and Sessions' state
//   GET  /_t3flare/agents/session-tools?thread=<id>  step 3: the T3 tools a Session offers and those left out
//   POST /_t3flare/check/terminal-leak           step 2b: a terminal's `env` output compared with this Worker's binding values (names only)
//   POST /_t3flare/check/terminal-close-idle?thread=<id>  step 2b: t3's own `closeIdle` for a thread's terminals (as settling runs it)
//   /_t3flare/connect/*, POST /_t3flare/check/connect-refusals  step 3+: the T3 Connect link (connect/admin.ts)
//   POST /_t3flare/agents/process-check           step 4a (stages only): the probe through t3's spawner and the process channel
//   POST /_t3flare/agents/acp-check               step 4b (stages only): Claude Code or OpenCode over ACP through the channel
//   GET  /_t3flare/agents/process-state?id=<id>   step 4a: a Workspace's CLI processes and this instance's channel
//   POST /_t3flare/check/leak?id=<id>             step 4a: credentials in a Workspace's files (DO and Container), names and paths only;
//                                                the Model endpoints' keys too (SPI-1167), the sign-ins' tokens by hash (SPI-1171)
//   POST /_t3flare/check/sign-in-expire?id=<id>  SPI-1171 (stages only): a sign-in's access token marked expired, so its
//                                                next use renews it
import { adminFailureBody, logAdminFailure } from "./adminFailure.ts";
import * as BootState from "./bootState.ts";
import * as Idle from "./idle.ts";
import * as ModuleState from "./moduleState.ts";
import * as Pairing from "./pairing.ts";
import { redactions } from "./redactingConsole.ts";
import { type EnvironmentDO, SafeModeError, isolate } from "../environmentDO.ts";
import { sqlStats } from "../platform/sqlAdapter.ts";
import { spawnAttempts } from "../platform/services.ts";
import * as StateStore from "../platform/stateStore.ts";

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value, null, 2), { status, headers: { "content-type": "application/json" } });

/** Declared by the build (build.ts `define`): which t3 pin, on which t3 track, and which commit of ours this bundle is. */
declare const __T3FLARE_BUILD__:
  | {
      readonly t3: string;
      readonly serverVersion?: string;
      readonly t3Track?: string;
      readonly commit: string;
      readonly builtAt: string;
    }
  | undefined;
const build = typeof __T3FLARE_BUILD__ === "undefined" ? null : __T3FLARE_BUILD__;

class ReadOnlyRollback extends Error {}

/** The admin routes' actor in the audit log (ADR-0044 §4): the admin token's caller, never the Owner's page. */
const ADMIN = { caller: "admin" } as const;

/** Runs one statement and rolls back whatever it wrote: DO SQLite has no read-only connection. */
const readOnlySql = (environment: EnvironmentDO, query: string, params: ReadonlyArray<unknown>) => {
  const statement = query.trim().replace(/;\s*$/, "");
  if (statement.includes(";")) throw new Error("One statement only");
  if (!/^(SELECT|WITH|EXPLAIN|PRAGMA\s+(table_info|table_list|index_list|index_info))\b/i.test(statement)) {
    throw new Error("Read-only: SELECT, WITH, EXPLAIN or schema PRAGMAs");
  }
  let result: { columns: Array<string>; rows: Array<Array<unknown>> } | undefined;
  try {
    environment.ctxStorage.transactionSync(() => {
      const cursor = environment.ctxStorage.sql.exec(statement, ...params);
      result = { columns: cursor.columnNames, rows: Array.from(cursor.raw()) as Array<Array<unknown>> };
      throw new ReadOnlyRollback();
    });
  } catch (error) {
    if (!(error instanceof ReadOnlyRollback)) throw error;
  }
  return result!;
};

/**
 * SPI-1061 pre-B: how many rows t3's `peer_environment_links` holds, without booting t3 and without a column of them
 * (no address, label or secret name), so the owner can run it on prod. `null` before t3 has made the table.
 */
const peerLinkCount = (environment: EnvironmentDO): { readonly count: number | null } => {
  const table = readOnlySql(
    environment,
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'peer_environment_links'",
    [],
  );
  if (table.rows.length === 0) return { count: null };
  return { count: Number(readOnlySql(environment, "SELECT COUNT(*) FROM peer_environment_links", []).rows[0]![0]) };
};

/** The health route shows an unreadable idle query (fragility U2) as its error rather than failing. */
const unreadableAsError = <A>(read: () => A): A | { readonly unreadable: string } => {
  try {
    return read();
  } catch (error) {
    if (!(error instanceof Idle.UnreadableTables)) throw error;
    return { unreadable: error.message };
  }
};

const health = async (environment: EnvironmentDO) => {
  const storage = environment.ctxStorage;
  const runtime =
    environment.runtimeIfBooted === undefined ? undefined : await environment.runtimeIfBooted.catch(() => null);
  const alarm = await storage.getAlarm();
  return {
    build,
    safeMode: await BootState.readSafeMode(storage),
    bootRecord: await BootState.readBootRecord(storage),
    runtime: runtime === undefined ? "stopped" : runtime === null ? "failed" : "running",
    lastBoot: environment.lastBoot ?? null,
    bootstrap: {
      armedUntil: (await environment.armedUntil())?.toISOString() ?? null,
      armed: await environment.isArmed(),
    },
    isolate: { ...isolate, startedAt: new Date(isolate.startedAt).toISOString() },
    object: { constructedAt: new Date(environment.constructedAt).toISOString() },
    activity: {
      ...Idle.activity,
      hibernatingSockets: environment.hibernatingSockets,
      idleSince: new Date(Idle.activity.idleSince).toISOString(),
    },
    holds: Object.fromEntries(
      [...Idle.holds].map(([name, { until, capped }]) => [name, { until: new Date(until).toISOString(), capped }]),
    ),
    alarm: alarm === null ? null : new Date(alarm).toISOString(),
    openWork: unreadableAsError(() => Idle.openWork(storage.sql, new Date())),
    // As the alarm reads it: the PR watch's wake is the one the last reset stored (parity G12).
    nextDue: unreadableAsError(() =>
      Idle.nextDue(storage.sql, new Date(), storage.kv.get<number>(Idle.PR_WATCH_WAKE_KEY) ?? Date.now()),
    ),
    // SPI-1061 D7: the retry of Remote tasks whose machine does not answer, if one is pending.
    remoteRetry: storage.kv.get<Idle.RemoteRetry>(Idle.REMOTE_RETRY_KEY) ?? null,
    // Parity G12: the PR watch's wake the last reset set, and the watches now.
    prWatch: {
      wake: ((at) => (at === undefined ? null : new Date(at).toISOString()))(
        storage.kv.get<number>(Idle.PR_WATCH_WAKE_KEY),
      ),
      watched: unreadableAsError(() => Idle.watchedPullRequests(storage.sql)),
    },
    // The rows are t3's statements through the adapter since `isolate.startedAt` (cost audit F2).
    sql: { ...sqlStats, databaseSize: storage.sql.databaseSize },
    stateDirectory: StateStore.usage(),
    redactions,
    spawnAttempts: Object.fromEntries(spawnAttempts),
  };
};

const rebootCheck = async (environment: EnvironmentDO, request: Request) => {
  const before = new Set(ModuleState.globalKeys());
  const first = await environment.boot("check-reboot", request);
  const probe = async (runtime: typeof first) => {
    const response = await runtime.fetch(new Request(new URL("/.well-known/t3/environment", request.url)));
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const firstProbe = await probe(first);
  const afterFirst = ModuleState.changedSinceEvaluation();
  await environment.stopRuntime();
  const second = await environment.boot("check-reboot-second");
  const secondProbe = await probe(second);
  const afterSecond = ModuleState.changedSinceEvaluation();
  const globalsAdded = ModuleState.globalKeys().filter((key) => !before.has(key));
  return {
    registered: ModuleState.registeredCount(),
    bothBootsServed: firstProbe.status === 200 && secondProbe.status === 200,
    sameEnvironmentId: firstProbe.body.environmentId === secondProbe.body.environmentId,
    isolateBoots: isolate.boots,
    // What survived: module bindings that differ from their state at module evaluation after the second boot.
    survivedIntoSecondBoot: afterSecond,
    changedAfterFirstBoot: afterFirst.length,
    globalsAddedDuringCheck: globalsAdded,
    // Step 4a (review F6): the process channel's handles and pids belong to this object, not to module state.
    processChannelOnInstance:
      (await import("../agents/bindings.ts")).environmentServices().processes === environment.processChannel,
  };
};

const sqlCheck = async (environment: EnvironmentDO, request: Request) => {
  const runtime = await environment.boot("check-sql", request);
  const { sqlChecks } = await import("./checks.ts");
  return runtime.run(sqlChecks);
};

export const handleAdmin = async (request: Request, environment: EnvironmentDO): Promise<Response> => {
  environment.ensureInitialized?.();
  const url = new URL(request.url);
  const storage = environment.ctxStorage;
  const route = `${request.method} ${url.pathname}`;
  try {
    // Step 3+: the T3 Connect routes (connect/admin.ts), loaded only when called.
    if (url.pathname.startsWith("/_t3flare/connect/") || route === "POST /_t3flare/check/connect-refusals") {
      const { handleConnectAdmin } = await import("../connect/admin.ts");
      return await handleConnectAdmin(request, environment);
    }
    switch (route) {
      case "GET /_t3flare/health":
        return json(await health(environment));
      case "POST /_t3flare/safe-mode": {
        const on = url.searchParams.get("on") === "1";
        const safeMode = await BootState.setSafeMode(storage, on, on ? "manual" : null, new Date());
        // Entering safe mode stops t3; leaving it lets the next request boot it.
        if (on) await environment.stopRuntime();
        return json({ safeMode });
      }
      case "POST /_t3flare/fault/boot-failures": {
        const count = Number(url.searchParams.get("count") ?? "0");
        await BootState.injectBootFailures(storage, count);
        await environment.stopRuntime();
        return json({ injected: count });
      }
      case "POST /_t3flare/sql": {
        const body = (await request.json()) as { sql?: string; params?: Array<unknown> };
        if (typeof body.sql !== "string") return json({ error: "sql is required" }, 400);
        return json(readOnlySql(environment, body.sql, body.params ?? []));
      }
      case "GET /_t3flare/peer-links/count":
        return json(peerLinkCount(environment));
      case "POST /_t3flare/arm-bootstrap": {
        return await Pairing.armRoute(url, {
          arm: async (minutes) => {
            const until = await environment.arm(minutes);
            console.log(JSON.stringify({ t3flare: "bootstrap-armed", until: until.toISOString() }));
            return until;
          },
        });
      }
      case "POST /_t3flare/disarm-bootstrap":
        await environment.disarm();
        return json({ armed: false });
      case "POST /_t3flare/pairing-token": {
        const { handlePairingToken } = await import("./pairingToken.ts");
        return await handlePairingToken(request, environment);
      }
      case "POST /_t3flare/restart": {
        if (url.searchParams.get("mode") === "in-place") {
          await environment.restartRuntime("admin-restart");
          return json({ restarted: "in-place", lastBoot: environment.lastBoot });
        }
        // As an eviction or deploy does: memory and sockets go, storage stays. After the response.
        setTimeout(() => environment.abort("t3flare: restart requested"), 0);
        return json({ restarted: "abort" });
      }
      case "POST /_t3flare/idle-check":
        return json(await environment.checkIdle({ force: url.searchParams.get("force") === "1" }));
      case "POST /_t3flare/check/reboot":
        return json(await rebootCheck(environment, request));
      case "POST /_t3flare/check/sql":
        return json(await sqlCheck(environment, request));
      case "GET /_t3flare/agents/session": {
        const { byName } = await import("../agents/rpc.ts");
        const thread = url.searchParams.get("thread") ?? "";
        return json(await byName(environment.agents.SESSIONS, `thread:${thread}`, "SESSIONS").snapshot({}));
      }
      case "POST /_t3flare/agents/drop-turns": {
        const { byName } = await import("../agents/rpc.ts");
        const thread = url.searchParams.get("thread") ?? "";
        return json(await byName(environment.agents.SESSIONS, `thread:${thread}`, "SESSIONS").dropTurns());
      }
      case "GET /_t3flare/agents/session-diagnostics": {
        const { byName } = await import("../agents/rpc.ts");
        const thread = url.searchParams.get("thread") ?? "";
        return json(await byName(environment.agents.SESSIONS, `thread:${thread}`, "SESSIONS").diagnostics());
      }
      case "POST /_t3flare/agents/session-restart": {
        const { byName } = await import("../agents/rpc.ts");
        const thread = url.searchParams.get("thread") ?? "";
        return json(await byName(environment.agents.SESSIONS, `thread:${thread}`, "SESSIONS").restart());
      }
      case "POST /_t3flare/agents/proxy-fault": {
        const { byName } = await import("../agents/rpc.ts");
        const thread = url.searchParams.get("thread") ?? "";
        const body = (await request.json()) as { fixture: string; resetAt: number };
        return json(await byName(environment.agents.SESSIONS, `thread:${thread}`, "SESSIONS").proxyFault(body));
      }
      case "GET /_t3flare/agents/router-trace": {
        const { routerTrace, clearRouterTrace, gitBridge } = await import("../agents/processRouter.ts");
        const entries = routerTrace();
        const { workspacePathAccesses } = await import("../platform/stateStore.ts");
        if (url.searchParams.get("clear") === "1") clearRouterTrace();
        // SPI-1186: t3's temporary git material bridged into Workspaces, while its draft is in flight.
        return json({ entries, nodeFsWorkspacePaths: workspacePathAccesses(), gitBridges: gitBridge.live() });
      }
      case "GET /_t3flare/agents/workspaces": {
        const { environmentServices } = await import("../agents/bindings.ts");
        const { workspaceRpc } = await import("../agents/workspaceClient.ts");
        const records = environmentServices().workspaces.list();
        const { referencesFrom } = await import("../agents/deletion.ts");
        let references: ReadonlyMap<string, ReadonlyArray<string>> = new Map();
        try {
          references = referencesFrom(environmentServices().sql).byWorkspace;
        } catch {
          // t3's tables not there yet
        }
        return json({
          workspaces: await Promise.all(
            records.map(async (record) => ({
              ...record,
              references: references.get(record.id) ?? [],
              container: await workspaceRpc(record.id)
                .containerState()
                .catch((error: unknown) => ({ error: String(error) })),
              info: await workspaceRpc(record.id)
                .info()
                .catch((error: unknown) => ({ error: String(error) })),
              terminals: await workspaceRpc(record.id)
                .terminalState()
                .catch((error: unknown) => ({ error: String(error) })),
            })),
          ),
        });
      }
      case "POST /_t3flare/agents/workspace-stop": {
        // ADR-0044 §2–3: through the Owner's act, audited as the admin's; a `ready` Workspace only.
        const { stop } = await import("../agents/workspaceActions.ts");
        const stopped = await stop((await environment.workspacesApi()).deps, url.searchParams.get("id") ?? "", {
          actor: ADMIN,
        });
        return stopped.ok ? json({ stopped: true }) : json({ error: stopped.error }, stopped.status);
      }
      case "POST /_t3flare/agents/workspace-probe": {
        const { workspaceRpc } = await import("../agents/workspaceClient.ts");
        const rpc = workspaceRpc(url.searchParams.get("id") ?? "");
        const path = "/workspace/repo/.t3flare-probe";
        const first = await rpc.info();
        const before = first.revision;
        await rpc.writeText(path, `probe ${Date.now()}\n`);
        const afterWrite = await rpc.info();
        const written = afterWrite.revision;
        const gitDirUnmoved = first.gitRevision === afterWrite.gitRevision;
        await rpc.writeText(path, `probe again ${Date.now()}\n`);
        const rewritten = (await rpc.info()).revision;
        await rpc.fs({ op: "remove", path, options: { force: true } });
        const removed = (await rpc.info()).revision;
        const outside = "/workspace/.t3flare/probe";
        await rpc.writeText(outside, "x");
        const outsideWrite = (await rpc.info()).revision;
        return json({
          before,
          written,
          rewritten,
          removed,
          outsideWrite,
          gitRevision: { before: first.gitRevision, afterWrite: afterWrite.gitRevision },
          ok:
            before! < written! &&
            written! < rewritten! &&
            rewritten! < removed! &&
            outsideWrite === removed &&
            gitDirUnmoved,
        });
      }
      case "POST /_t3flare/agents/workspace-workflows": {
        const { environmentServices } = await import("../agents/bindings.ts");
        const id = url.searchParams.get("id") ?? "";
        environmentServices().workspaces.setWorkflows(id, url.searchParams.get("on") === "1");
        return json(environmentServices().workspaces.get(id) ?? { error: "no such Workspace" });
      }
      case "POST /_t3flare/agents/workspace-call": {
        const { workspaceRpc } = await import("../agents/workspaceClient.ts");
        const rpc = workspaceRpc(url.searchParams.get("id") ?? "");
        const body = (await request.json()) as Record<string, unknown>;
        const started = Date.now();
        const result =
          "fs" in body
            ? await rpc.fs(body.fs as never)
            : "git" in body
              ? await rpc.git(body.git as never)
              : "checkpoint" in body
                ? await rpc.checkpoint(body.checkpoint as never)
                : "exec" in body
                  ? await rpc.exec(body.exec as never)
                  : "credentialHelper" in body
                    ? await rpc.ensureCredentialHelper(url.searchParams.get("id") ?? "")
                    : "killExecs" in body
                      ? await rpc.killExecs(body.killExecs as never)
                      : "probeProcess" in body
                        ? await rpc.probeProcess(body.probeProcess as never)
                        : // SPI-1148: the Environment skill set taken now (the hash a turn would carry), and the discovery with it.
                          "takeSkills" in body
                          ? await rpc.takeEnvironmentSkills(environment.skills.hash())
                          : "skills" in body
                            ? await rpc.skills(
                                String(body.skills),
                                undefined,
                                body.repoOnly === true ? { repoOnly: true } : undefined,
                              )
                            : "reclaimReason" in body
                              ? await rpc.reclaimReason()
                              : // SPI-1333, test stages only: the next fresh start uses this snapshot id (a refused one's fallback).
                                "baseFault" in body
                                ? await rpc.faultBaseSnapshot(body.baseFault as never)
                                : {
                                    error:
                                      "one of fs, git, checkpoint, exec, credentialHelper, killExecs, probeProcess, takeSkills, skills, reclaimReason, baseFault",
                                  };
        return json({ ms: Date.now() - started, result, container: await rpc.containerState() });
      }
      case "GET /_t3flare/agents/base-builder": {
        // SPI-1333: the Builder's record as a Workspace's start reads it (its key, revision, state and last good one).
        const { environmentServices } = await import("../agents/bindings.ts");
        const { byName } = await import("../agents/rpc.ts");
        const { BUILDERS } = await import("@t3flare/harness-registry");
        return json(await byName(environmentServices().agents.WORKSPACES, BUILDERS.base, "WORKSPACES").builderRecord());
      }
      case "POST /_t3flare/check/connect-leak": {
        // Step 3+: which T3 Connect secrets (names only) appear in text the caller collected, such as Workers Logs; and,
        // SPI-1061, which Outbound link bearers.
        const { connectSecrets, leakedIn, peerLinkSecrets } = await import("./peerLeak.ts");
        const body = (await request.json()) as { text?: string };
        const runtime = await environment.boot("check-connect-leak", request);
        const secrets = [...(await runtime.run(connectSecrets)), ...(await runtime.run(peerLinkSecrets))];
        return json({
          checked: secrets.map(({ name }) => name),
          bytes: (body.text ?? "").length,
          leaked: leakedIn(body.text ?? "", secrets),
        });
      }
      case "POST /_t3flare/agents/process-check": {
        const { environmentServices } = await import("../agents/bindings.ts");
        if (!environmentServices().faults) return json({ error: "stages only" }, 403);
        const { processCheck, releaseHeld } = await import("./processCheck.ts");
        const body = (await request.json()) as { op: string; workspace: string; marker?: string; roundTrips?: number };
        if (body.op === "release") return json({ released: await releaseHeld() });
        return json(await processCheck(body));
      }
      case "POST /_t3flare/agents/acp-check": {
        // Step 4b M1 (stages only): Claude Code or OpenCode through t3's spawner and the channel, driven over ACP.
        const { environmentServices } = await import("../agents/bindings.ts");
        if (!environmentServices().faults) return json({ error: "stages only" }, 403);
        const { acpCheck } = await import("./acpCheck.ts");
        // A check outlasts the idle window: like every admin call, it holds the Environment while in flight (SPI-1145).
        return json(await acpCheck((await request.json()) as never));
      }
      case "POST /_t3flare/previews/spike": {
        // G11 (stages only): Browser Run under t3's Playwright calls, the Container preview routes, and what a page reaches.
        const { environmentServices } = await import("../agents/bindings.ts");
        if (!environmentServices().faults) return json({ error: "stages only" }, 403);
        const { runSpike } = await import("../preview/spike.ts");
        // Like every admin call, it holds the Environment while in flight (SPI-1145).
        const body =
          request.method === "POST"
            ? ((await request.json().catch(() => ({}))) as { match?: string; expression?: string })
            : {};
        return json(await runSpike(url.searchParams.get("op") ?? "", storage, environment, body));
      }
      case "POST /_t3flare/check/leak": {
        const { workspaceRpc } = await import("../agents/workspaceClient.ts");
        // SPI-1167: every Model endpoint's key is looked for too (by value in the DO's files, by hash in the Container);
        // SPI-1171: every sign-in's access and refresh tokens, as stored.
        const { endpointLeakCredentials } = await import("../endpoints/leak.ts");
        const { credentials, patterns, notScanned } = await endpointLeakCredentials({
          endpoints: () => environment.modelEndpoints(),
          providerTargets: () => environment.antigravityRelayTargetIds(),
          target: (endpointId) => environment.modelRelayTarget({ endpointId }),
          signIn: (endpointId) => environment.signInLeakPatterns(endpointId),
          extraPatterns: async () => [await environment.openCodeLeakPatterns()],
        });
        // The names looked for (never a value), so a scan's coverage shows; a sign-in's token too short to hash is named.
        const lookedFor = [...credentials, ...patterns].map((credential) => credential.name);
        const scan = await workspaceRpc(url.searchParams.get("id") ?? "").leakCheck({ credentials, patterns });
        return json({ ...scan, notScanned: [...(scan.notScanned ?? []), ...notScanned], lookedFor });
      }
      case "POST /_t3flare/check/sign-in-expire": {
        // SPI-1171 (stages only): a sign-in's access token marked expired, so the next use renews it (expireHook.ts).
        const [{ environmentServices }, { expireRoute }] = await Promise.all([
          import("../agents/bindings.ts"),
          import("../endpoints/expireHook.ts"),
        ]);
        return expireRoute(url, {
          faults: () => environmentServices().faults,
          expire: (endpointId) => environment.expireSignIn(endpointId),
        });
      }
      case "GET /_t3flare/agents/process-state": {
        const { workspaceRpc } = await import("../agents/workspaceClient.ts");
        const id = url.searchParams.get("id") ?? "";
        return json({
          channel: {
            live: environment.processChannel.size,
            environmentEpoch: environment.processChannel.environmentEpoch,
          },
          workspace: id === "" ? null : await workspaceRpc(id).processState(),
        });
      }
      case "POST /_t3flare/check/peer-leak": {
        // Step 3 (plan section 4.6, review C8): after turns that called t3's tools and answered linked work, look for
        // every secret this Environment knows (its string bindings, its live GitHub tokens, t3's MCP credential of each
        // named thread, and values the harness adds, such as the link's token) in the Workspace's Container (`env`,
        // every `/proc/*/environ`, the files of /workspace, /tmp and home) and in each Session's snapshot (the state
        // its pushes carry, and `/_t3flare/agents/session`). Answers names and sizes only, never a value.
        const body = (await request.json()) as {
          readonly workspace: string;
          readonly threads: ReadonlyArray<string>;
          readonly extra?: ReadonlyArray<{ readonly name: string; readonly value: string }>;
          readonly text?: string;
        };
        const { peerLeakCheck } = await import("./peerLeak.ts");
        return json(await peerLeakCheck(environment, body));
      }
      case "GET /_t3flare/agents/session-tools": {
        // Step 3: the T3 tools a Session offers (names only), and those its catalog left out.
        const { byName } = await import("../agents/rpc.ts");
        const thread = url.searchParams.get("thread") ?? "";
        return json(await byName(environment.agents.SESSIONS, `thread:${thread}`, "SESSIONS").t3Tools());
      }
      case "POST /_t3flare/check/terminal-leak": {
        // Step 2b M1 (review F0): a terminal's `env` output, posted by the evidence script, compared here with the values
        // of this Worker's string bindings (secrets included). Answers names only, never a value.
        const { text } = (await request.json()) as { readonly text: string };
        const env = (environment as unknown as { readonly env: Record<string, unknown> }).env;
        const checked: Array<string> = [];
        const leaked: Array<string> = [];
        for (const [name, value] of Object.entries(env)) {
          if (typeof value !== "string" || value.length < 8) continue;
          checked.push(name);
          if (text.includes(value) || value.split("\n").some((line) => line.length >= 16 && text.includes(line)))
            leaked.push(name);
        }
        const processEnv = Object.keys((globalThis as { process?: { env?: object } }).process?.env ?? {});
        return json({ checked: checked.toSorted(), leaked, processEnvKeys: processEnv.toSorted() });
      }
      case "POST /_t3flare/check/terminal-close-idle": {
        // Step 2b M1 (review F1): t3's own `closeIdle` for a thread's terminals, as settling a thread runs it.
        const runtime = await environment.boot("admin-terminal-close-idle");
        const { closeIdleFor } = await import("../terminal/checks.ts");
        return json(await runtime.run(closeIdleFor(url.searchParams.get("thread") ?? "")));
      }
      case "GET /_t3flare/agents/checkpoint-trace": {
        const { checkpointTrace } = await import("../workspace/checkpoints.ts");
        const entries = [...checkpointTrace];
        if (url.searchParams.get("clear") === "1") checkpointTrace.length = 0;
        return json({ entries });
      }
      case "POST /_t3flare/agents/workspace-remove":
      case "POST /_t3flare/agents/workspace-purge": {
        // Step 2b: a purge (the DO's files with it), refused while referenced unless `force=1`; `workspace-remove`
        // (step 2a's, which left the files) is a forced purge now. ADR-0044 §2–3: through the Owner's act, so a
        // project's Worktree Workspaces go with it and the purge is audited; `force` is this route's alone.
        const { purgeNow } = await import("../agents/workspaceActions.ts");
        const force = url.searchParams.get("force") === "1" || url.pathname.endsWith("workspace-remove");
        const purged = await purgeNow((await environment.workspacesApi()).deps, url.searchParams.get("id") ?? "", {
          force,
          actor: ADMIN,
        });
        if (purged.ok) return json(purged);
        return json(
          purged.status === 409
            ? { refused: true, error: purged.error, references: purged.references }
            : { error: purged.error },
          purged.status,
        );
      }
      case "POST /_t3flare/agents/workspace-restore": {
        const { restore } = await import("../agents/workspaceActions.ts");
        const restored = await restore((await environment.workspacesApi()).deps, url.searchParams.get("id") ?? "", {
          actor: ADMIN,
        });
        return restored.ok ? json({ restored: restored.restored }) : json({ error: restored.error }, restored.status);
      }
      case "GET /_t3flare/agents/budget": {
        // Step 2b: the Container budget's leases, and which Workspace each holder is (DO ids in hex).
        const { environmentServices } = await import("../agents/bindings.ts");
        const { byName } = await import("../agents/rpc.ts");
        const services = environmentServices();
        const state = await byName(services.agents.CONTAINER_BUDGET, "budget", "CONTAINER_BUDGET").state();
        const names = new Map(
          services.workspaces.list().map((ws) => [String(services.agents.WORKSPACES?.idFromName(ws.id)), ws.id]),
        );
        return json({
          ...state,
          leases: state.leases.map((lease) => ({ ...lease, workspace: names.get(lease.holder) ?? null })),
        });
      }
      case "GET /_t3flare/agents/sweep":
      case "POST /_t3flare/agents/sweep":
        // `dry=1` reports what it would do and writes nothing; with purging off (the Grace's setting) a run marks and purges nothing.
        // A real run waits behind a scheduled Sweep rather than run beside it (agents/sweepWake.ts).
        return json({
          report: await environment.ownerSweep(url.searchParams.get("dry") === "1"),
          last: environment.lastSweep,
        });
      case "POST /_t3flare/check/workspaces": {
        const { workspacesCheck } = await import("./workspacesCheck.ts");
        return json(await workspacesCheck());
      }
      case "POST /_t3flare/check/agents": {
        const { agentsCheck, agentsCheckRepos } = await import("./agentsCheck.ts");
        const repos = agentsCheckRepos(url);
        if ("error" in repos) return json({ error: repos.error }, 400);
        return json(await agentsCheck(environment, request, repos));
      }
      case "POST /_t3flare/fixtures/turn-items": {
        const body = (await request.json()) as { threadIds?: Array<string>; runs?: number; marker?: string };
        const runtime = await environment.boot("fixtures", request);
        const { writeFixtures } = await import("./fixtures.ts");
        const report = await writeFixtures(runtime, {
          threadIds: body.threadIds ?? [],
          // The caller's own count, at least one (SPI-1366: no maximum; a large one is the caller's choice).
          runs: Math.max(body.runs ?? 3, 1),
          marker: body.marker ?? "t3flare-fixture",
        });
        return json(report);
      }
      default:
        return new Response("Not found\n", { status: 404 });
    }
  } catch (error) {
    if (error instanceof SafeModeError) return json({ error: error.message, safeMode: error.safeMode }, 503);
    // The stack goes to Workers Logs, never into the answer.
    logAdminFailure(route, error);
    return json(adminFailureBody(error), 500);
  }
};
