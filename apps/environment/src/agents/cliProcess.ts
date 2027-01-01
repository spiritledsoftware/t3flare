// @effect-diagnostics effectFnOpportunity:off
// t3's spawns of a CLI agent (step 4a): `codex app-server` and `pi --mode rpc …` in a Workspace run there, through the
// process channel, as a streaming `ChildProcessHandle`. Fail closed: only the argv our drivers send, only in a
// Workspace, only through a CLI profile (cliProfiles.ts) that fixes the binary, the environment and the home.
import { DEFAULT_PI_SESSION_RETENTION_DAYS } from "@t3flare/harness-registry";
import { endpointsOfApi } from "@t3flare/models/relay";
import { toWorkspace } from "@t3flare/workspace-client";
import * as Effect from "effect/Effect";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as ChildProcess from "effect/process/ChildProcess";

import { environmentServices, parkAfterMsNow } from "./bindings.ts";
import { traceProtocol } from "./processRouter.ts";
import { scratchProjectOf } from "./scratch.ts";
import { type ChannelProcess, type ChannelStart, ProcessRefused } from "./processChannel.ts";
import { isClaudeRelayEndpointSlug, isOpenCodeRelayEndpointSlug } from "./acpProfiles.ts";
import { type CliName, profileLaunch } from "./cliProfiles.ts";
import { isKeepableSession, KEEPABLE_SESSION_LENGTH } from "@t3flare/sandbox-image/process";
import { nativeCallRecorder, nativeProtocolOf } from "../provider/cli/nativeCalls.ts";
import { ANTIGRAVITY_SIGN_IN_DRIVER } from "../provider/cli/antigravityAuth.ts";
import { AntigravitySpawn } from "../provider/cli/antigravityDriver.ts";
import { CliSpawn } from "../provider/cli/wrapper.ts";
import { takeEnvironmentSkillsAt } from "../provider/cli/environmentSkillsTake.ts";
import { claudeRelayOf } from "../provider/cli/claudeEndpoints.ts";
import { CLAUDE_SIGN_IN_DRIVER } from "../provider/cli/claudeAuth.ts";
import { CLAUDE_CLI_DRIVER } from "../provider/cli/claudeDriver.ts";
import { OPENCODE_CLI_DRIVER } from "../provider/cli/opencodeDriver.ts";
import { opencodeRelayOf } from "../provider/cli/opencodeEndpoints.ts";
import { lineMapper, piLineFromPi, piLineToPi, piRelayOf } from "../provider/cli/piEndpoints.ts";
import { piGatewayServersFor } from "../provider/cli/piDriver.ts";
import { currentTextGenerationModel } from "./seedSettings.ts";
import { PI_T3_MCP_EXTENSION_SOURCE } from "../../../../t3code/packages/provider-pi/src/server/mcpExtensionSource.ts";
import * as StateStore from "../platform/stateStore.ts";
import { exitedFields } from "../platform/childProcess.ts";
import { workersLog } from "../platform/workersLog.ts";

/** The CLI binaries this route answers, by the name t3 spawns. */
export const CLI_NAMES: ReadonlySet<string> = new Set([
  "codex",
  "pi",
  "t3flare-probe",
  "claude-agent-acp",
  "opencode",
  "antigravity",
]);

const refused = (name: string, description: string) =>
  PlatformError.systemError({
    _tag: "PermissionDenied",
    module: "ChildProcess",
    method: "spawn",
    description: `t3flare: ${description}`,
    pathOrDescriptor: name,
  });

const failedStart = (name: string, description: string) =>
  PlatformError.systemError({
    _tag: "Unknown",
    module: "ChildProcess",
    method: "spawn",
    description: `t3flare: ${description}`,
    pathOrDescriptor: name,
  });

const cliOf = (name: string): CliName =>
  name === "t3flare-probe" ? "probe" : name === "claude-agent-acp" ? "claude" : (name as CliName);

const DISPLAY: Readonly<Record<string, string>> = {
  pi: "Pi",
  codex: "Codex",
  "claude-agent-acp": "Claude Code",
  opencode: "OpenCode",
  antigravity: "Antigravity",
};

/**
 * The process's protocol lines, each mapped on its way: `toCli` on stdin, `fromCli` on stdout (SPI-1170: pi's model
 * names on the relay, `piEndpoints.ts`; SPI-1389: the CLI's own approval requests read, `nativeCalls.ts`). Without
 * `toCli`, stdin passes as written.
 */
export interface LineMaps {
  readonly toCli?: (line: string) => string;
  readonly fromCli: (line: string) => string;
}

/** The handle t3 reads and writes: the channel's process as Effect streams and a sink. */
export const handleOf = (
  process: ChannelProcess,
  stdinEndOnDone: boolean,
  lines?: LineMaps,
): ChildProcessSpawner.ChildProcessHandle => {
  /** The process's bytes on one of its outputs. */
  const bytesOf = (queue: ChannelProcess["stdout"]) =>
    Stream.fromAsyncIterable(queue, (cause) => failedStart(process.cli, `reading the process: ${String(cause)}`));
  /** One output as t3 reads it: its bytes, or with `map`, its lines each mapped. */
  const outputOf = (queue: ChannelProcess["stdout"], map?: (line: string) => string) => {
    if (map === undefined) return bytesOf(queue);
    const mapper = lineMapper(map);
    return bytesOf(queue).pipe(
      Stream.map(mapper.chunk),
      Stream.concat(Stream.sync(() => mapper.flush())),
      Stream.filter((bytes) => bytes.length > 0),
    );
  };
  const toCli = lines?.toCli === undefined ? undefined : lineMapper(lines.toCli);
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(process.pid),
    ...exitedFields(
      Effect.map(
        Effect.promise(() => process.exit),
        (code) => ChildProcessSpawner.ExitCode(code),
      ),
    ),
    isRunning: Effect.sync(() => process.running),
    kill: () => Effect.sync(() => process.kill()),
    stdin: Sink.forEach((chunk: Uint8Array) =>
      Effect.promise(() => {
        // The resume proof (M5): pi opens a native session file by name, not a handoff.
        if (process.cli === "pi") {
          const text = new TextDecoder().decode(chunk);
          const at = text.indexOf('"type":"switch_session"');
          if (at !== -1) traceProtocol("pi", "switch_session", /"sessionPath":"([^"]+)"/.exec(text)?.[1] ?? "?");
        }
        if (toCli === undefined) return process.write(chunk);
        const mapped = toCli.chunk(chunk);
        return mapped.length === 0 ? Promise.resolve() : process.write(mapped);
      }),
    ).pipe(
      Sink.ensuring(
        Effect.promise(async () => {
          const rest = toCli?.flush();
          if (rest !== undefined && rest.length > 0) await process.write(rest);
          if (stdinEndOnDone) await process.closeStdin();
        }),
      ),
    ),
    stdout: outputOf(process.stdout, lines?.fromCli),
    stderr: outputOf(process.stderr),
    all: Stream.merge(outputOf(process.stdout, lines?.fromCli), outputOf(process.stderr)),
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
};

/** The sessions parked cards wait on (SPI-1389); none when the store cannot be read, and the spawn goes on. */
const parkedSessionsOf = (services: { readonly parked?: { nativeSessions(): ReadonlyArray<string> } }) => {
  try {
    return services.parked?.nativeSessions() ?? [];
  } catch {
    return [];
  }
};

/**
 * Spawns a CLI t3 asked for, or fails without starting anything: the argv is not one our drivers send, the cwd is in
 * no Workspace, or the profile refuses. Resolves once the process runs in the Container (a cold start is spent here,
 * before t3's `initialize`). The caller's scope kills it if it still runs when the scope closes.
 */
export const spawnCli = (command: ChildProcess.StandardCommand) =>
  Effect.gen(function* () {
    const name = command.command.replace(/^.*\//, "");
    const args = command.args.map((word) => (typeof word === "string" ? word : Redacted.value(word)));
    const cwd = command.options.cwd;
    const services = environmentServices();
    if (cwd === undefined || (toWorkspace(cwd) === null && scratchProjectOf(cwd) === undefined)) {
      return yield* refused(
        name,
        `${DISPLAY[name] ?? name} runs in a Workspace's Container; start the thread in a project`,
      );
    }
    const channel = services.processes;
    const key = channel.newKey();
    // The opening session (the wrapper's), when t3's adapter spawns inside `openSession`.
    const session = yield* CliSpawn;
    // SPI-1167: the Model endpoints Codex reaches through the model relay (OpenAI Responses), as stored now.
    const responsesEndpoints = endpointsOfApi(services.modelEndpoints?.(), "openai-responses", "codex");
    // SPI-1168: Claude Code on the Anthropic Messages endpoints through the relay.
    const claudeRelay =
      name === "claude-agent-acp"
        ? claudeRelayOf(services.modelEndpoints?.(), currentTextGenerationModel())
        : undefined;
    // ADR-0051, SPI-1466: Claude Code direct CLI sign-in opaque auth files (loaded only when NOT targeting a relay
    // Model endpoint slug, so relayed API-key launches never receive CLI sign-in auth files).
    const targetsClaudeRelay =
      name === "claude-agent-acp" && isClaudeRelayEndpointSlug(session?.model, claudeRelay?.endpoints ?? []);
    const claudeDirectBundle =
      name === "claude-agent-acp" &&
      !targetsClaudeRelay &&
      services.cliSignIns?.has(CLAUDE_SIGN_IN_DRIVER, CLAUDE_CLI_DRIVER) === true
        ? yield* Effect.promise(() =>
            services.cliSignIns!.load(CLAUDE_SIGN_IN_DRIVER, CLAUDE_CLI_DRIVER).catch(() => undefined),
          )
        : undefined;
    const claudeDirect = claudeDirectBundle === undefined ? undefined : { authFiles: claudeDirectBundle.files };
    // SPI-1169: OpenCode on the endpoints whose API it speaks.
    const opencodeRelay =
      name === "opencode" ? opencodeRelayOf(services.modelEndpoints?.(), currentTextGenerationModel()) : undefined;
    // Option B2b: OpenCode Console direct sign-in (loaded only when NOT targeting a relay Model endpoint slug).
    const targetsOpenCodeRelay =
      name === "opencode" && isOpenCodeRelayEndpointSlug(session?.model, opencodeRelay?.endpoints ?? []);
    let opencodeDirect:
      | { readonly instanceId: string; readonly authFiles: Readonly<Record<string, string>> }
      | undefined;
    if (
      name === "opencode" &&
      !targetsOpenCodeRelay &&
      services.openCodeAuth !== undefined &&
      services.openCodeAuth.status(OPENCODE_CLI_DRIVER).signedIn
    ) {
      const direct = yield* Effect.promise(() => services.openCodeAuth!.directLaunchCredential(OPENCODE_CLI_DRIVER));
      if (!direct.ok) {
        return yield* refused(name, direct.message);
      }
      opencodeDirect = { instanceId: OPENCODE_CLI_DRIVER, authFiles: direct.authFiles };
    }
    // SPI-1170: pi on every endpoint that lists a model.
    const piRelay = name === "pi" ? piRelayOf(services.modelEndpoints?.()) : undefined;
    const piGatewayMcp =
      name === "pi"
        ? piGatewayServersFor(
            typeof command.options.env?.T3CODE_THREAD_ID === "string"
              ? command.options.env.T3CODE_THREAD_ID
              : session?.thread,
          )
        : [];
    // SPI-1463, SPI-1464: Antigravity provider-instance launch configuration from `AntigravityCliDriver`.
    // For `oauth-personal` / `oauth-business`, load the sealed opaque auth bundle under `cli-sign-in/antigravity/<instanceId>`.
    const antigravityBase = name === "antigravity" ? yield* AntigravitySpawn : undefined;
    const antigravityNeedsSignIn =
      antigravityBase !== undefined &&
      (antigravityBase.authMethod === "oauth-personal" || antigravityBase.authMethod === "oauth-business") &&
      antigravityBase.authFiles === undefined &&
      antigravityBase.instanceId !== undefined &&
      services.cliSignIns?.has(ANTIGRAVITY_SIGN_IN_DRIVER, antigravityBase.instanceId) === true;
    const antigravityBundle = antigravityNeedsSignIn
      ? yield* Effect.promise(() =>
          services.cliSignIns!.load(ANTIGRAVITY_SIGN_IN_DRIVER, antigravityBase!.instanceId!).catch(() => undefined),
        )
      : undefined;
    const antigravity =
      antigravityBase === undefined
        ? undefined
        : antigravityBundle === undefined
          ? antigravityBase
          : { ...antigravityBase, authFiles: antigravityBundle.files };
    // SPI-1176: a CLI with no endpoint for its API is refused by its profile, saying so.
    // SPI-1389: Park after at the spawn parks this process's turns for its life.
    const parkAfterMs = parkAfterMsNow();
    const launch = profileLaunch(
      {
        cli: cliOf(name),
        args,
        key,
        cwd,
        env: (command.options.env ?? {}) as Readonly<Record<string, string | undefined>>,
        allowProbe: services.faults,
      },
      {
        readStateFile: (path) => {
          const entry = StateStore.get(path);
          return entry !== undefined && entry.kind === "file"
            ? new TextDecoder().decode(StateStore.readFile(path))
            : undefined;
        },
        piExtensionSource: PI_T3_MCP_EXTENSION_SOURCE,
        endpoints: responsesEndpoints,
        ...(session?.model === undefined ? {} : { model: session.model }),
        ...(claudeRelay === undefined ? {} : { claudeRelay }),
        ...(claudeDirect === undefined ? {} : { claudeDirect }),
        ...(opencodeRelay === undefined ? {} : { opencodeRelay }),
        ...(opencodeDirect === undefined ? {} : { opencodeDirect }),
        ...(piRelay === undefined ? {} : { piRelay }),
        ...(piGatewayMcp.length === 0 ? {} : { piGatewayMcp }),
        ...(antigravity === undefined ? {} : { antigravity }),
        // SPI-1331 (ADR-0047 §9): the Owner's own config for the CLI first, as the Environment says now.
        dotfiles: services.agentsReadDotfiles?.() ?? true,
        // SPI-1323: how long pi's and Claude Code's sessions are kept, as the Environment says now.
        piSessionRetentionDays: services.piSessionRetentionDays?.() ?? DEFAULT_PI_SESSION_RETENTION_DAYS,
        // SPI-1389: the sessions parked cards wait on, kept from pruning.
        parkedSessions: parkedSessionsOf(services),
      },
    );
    if ("refused" in launch) {
      workersLog("warn", { t3flare: "cli-spawn-refused", cli: name, reason: launch.refused, argv: args.slice(0, 6) });
      return yield* refused(name, launch.refused);
    }
    // The resume proof (M5), at spawn: since v0.1.11-nightly.20261117.4825 t3 resumes a persisted pi session with
    // `--session <file>` on the new process instead of a `switch_session` message (the stdin hook below keeps that one).
    if (name === "pi" && args.includes("--session"))
      traceProtocol("pi", "--session", args[args.indexOf("--session") + 1] ?? "?");
    // The relay's wiring for this process (never the handle): whether t3's tools reach it, and through which session.
    workersLog("log", {
      t3flare: "cli-relay",
      cli: name,
      session: session !== undefined,
      t3Tools: launch.env.T3_MCP_URL !== undefined,
    });
    // SPI-1389: a parked session whose id the launcher may not name (too short, or not a plain name) is not kept from
    // pruning: said, never silent. Its length only, never the id.
    const unkept = (launch.keep?.sessions ?? []).filter((session) => !isKeepableSession(session));
    if (unkept.length > 0)
      workersLog("warn", {
        t3flare: "cli-keep-unkept",
        cli: name,
        sessions: unkept.length,
        lengths: unkept.map((session) => session.length),
        minimum: KEEPABLE_SESSION_LENGTH,
      });
    if (launch.droppedEnv.length > 0)
      workersLog("log", { t3flare: "cli-env-dropped", cli: name, keys: launch.droppedEnv });
    const start: ChannelStart = {
      key,
      cli: cliOf(name),
      cwd,
      argv: launch.argv,
      env: launch.env,
      ...(launch.seed === undefined ? {} : { seed: launch.seed }),
      ...(launch.check === undefined ? {} : { check: launch.check }),
      ...(launch.files === undefined ? {} : { files: launch.files }),
      ...(launch.links === undefined ? {} : { links: launch.links }),
      ...(launch.prune === undefined ? {} : { prune: launch.prune }),
      ...(launch.keep === undefined ? {} : { keep: launch.keep }),
      ...(session !== undefined
        ? { thread: session.thread }
        : launch.thread !== undefined
          ? { thread: launch.thread }
          : {}),
      ...(launch.modelRelay === undefined ? {} : { modelRelay: launch.modelRelay }),
      ...(launch.opencodeConsole === undefined ? {} : { opencodeConsole: launch.opencodeConsole }),
      ...(launch.authFiles === undefined ? {} : { authFiles: launch.authFiles }),
      // SPI-1389: its turns park as soon as its MCP tool timeout allows, for its life.
      parkAfterMs,
    };
    if (session !== undefined) {
      session.directCliSignIn = launch.authFiles !== undefined && launch.modelRelay === undefined;
    }
    // SPI-1153: the Workspace takes the Environment skill set first, so a CLI that reads its Skills at start (through
    // its link, or pi's flag) reads the current set. Bounded, and never the spawn's failure.
    yield* takeEnvironmentSkillsAt(cwd);
    const process = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () => channel.start(start),
        catch: (cause) =>
          cause instanceof ProcessRefused ? refused(name, cause.message) : failedStart(name, String(cause)),
      }),
      (running: ChannelProcess) => Effect.sync(() => running.kill()),
    );
    if (session !== undefined) session.process = process;
    const stdin = command.options.stdin;
    const endOnDone =
      typeof stdin === "object" && stdin !== null && "endOnDone" in stdin ? stdin.endOnDone !== false : true;
    // SPI-1170: pi on the relay names an endpoint's model by its own provider id; t3's adapter by the endpoint's.
    const relayEndpointIds = new Set(launch.modelRelay ?? []);
    const piLineMaps: LineMaps | undefined =
      name === "pi" && relayEndpointIds.size > 0
        ? {
            toCli: (line) => piLineToPi(line, relayEndpointIds, piRelay?.model),
            fromCli: (line) => piLineFromPi(line, relayEndpointIds),
          }
        : undefined;
    // SPI-1389: the CLI's own approval requests, read off its stdout for a parked request's allowance.
    const nativeCalls = nativeCallRecorder(nativeProtocolOf(name), {
      stripAntigravityToolSummary: name === "antigravity",
    });
    process.nativeCalls = nativeCalls;
    const lineMaps: LineMaps | undefined =
      nativeProtocolOf(name) === "none"
        ? piLineMaps
        : {
            ...(piLineMaps === undefined ? {} : { toCli: piLineMaps.toCli }),
            fromCli: (line) => {
              nativeCalls.observe(line);
              return piLineMaps === undefined ? line : piLineMaps.fromCli(line);
            },
          };
    const handle = handleOf(process, endOnDone, lineMaps);
    // A stdin given as a Stream is piped in, as Node's spawner does (t3's `codex exec` prompt, parity G7).
    const input = typeof stdin === "object" && stdin !== null && "stream" in stdin ? stdin.stream : stdin;
    if (Stream.isStream(input))
      yield* Effect.forkScoped(
        Stream.run(input as Stream.Stream<Uint8Array, PlatformError.PlatformError>, handle.stdin).pipe(Effect.ignore),
      );
    return handle;
  });
