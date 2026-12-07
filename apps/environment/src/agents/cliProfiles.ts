// CLI profiles (step 4a, plan §4 with the review's F2, F4, F5 and M0's findings): what a CLI agent process gets, fixed
// here whatever t3 asked: its binary in the image, an allowlisted environment (never `process.env`), the Model endpoints
// whose API it speaks as its only model providers, through the model relay with a per-process handle (SPI-1167–1170),
// and a home built fresh on the Container's own disk with only its session directory synced. A CLI with no endpoint for
// its API is refused, saying so (SPI-1176). The pure part: no I/O beyond reading the State directory for pi's extension.
import { isSignIn, type ModelEndpoint, parseEndpointSlug, SETUP_HINT, SIGN_IN_COMPAT } from "@t3flare/models/endpoints";
import { endpointProviderId, MODEL_HANDLE_ENV, modelRelayUrl, type RelayedEndpoint } from "@t3flare/models/relay";
import {
  cliToolTimeoutSec,
  DEFAULT_MCP_CALL_MS,
  DEFAULT_PARK_AFTER_MS,
  DEFAULT_PI_SESSION_RETENTION_DAYS,
  MCP_RELAY_PREFIX,
  RELAY_SERVERS_ENV,
  TOOL_HANDLE_ENV,
} from "@t3flare/harness-registry";
import { CLI_ROOTS, directoriesUp, SKILLS_MOUNT } from "@t3flare/skills";
import { HARNESS_ROOT, normalize, REPO_ROOT, toWorkspace } from "@t3flare/workspace-client";

import { codexModelRoute, type CodexRouteEndpoint } from "../provider/cli/codexGuard.ts";
import { RESERVED_MCP_SERVER_NAMES } from "../provider/cli/relayedMcp.ts";
import { isHttpsWithoutCredentials } from "../t3/mcpGateway.ts";
import { OWNER_HOME } from "@t3flare/sandbox-image/env";
import type { ProcessCheck, ProcessFile, ProcessLink, ProcessSeed } from "@t3flare/sandbox-image/process";

import {
  acpProfileLaunch,
  type AntigravityLaunchConfig,
  type ClaudeRelay,
  environmentSkillsLink,
  type OpenCodeRelay,
} from "./acpProfiles.ts";
import { dotfilesLaunch, dotfilesOn } from "./dotfiles.ts";

/**
 * The CLIs the channel runs; `probe` is M1's test program (stages only). Step 4b: Claude Code and OpenCode over ACP.
 * SPI-1463: Antigravity over ACP. A list as well as a type, so a test can derive every profile's names (SPI-1152,
 * ADR-0032's Variables refinement).
 */
export const CLI_PROFILE_NAMES = ["codex", "pi", "probe", "claude", "opencode", "antigravity"] as const;
export type CliName = (typeof CLI_PROFILE_NAMES)[number];

export const CLI_BIN = "/opt/t3flare/bin";
/** Where CLI homes live in the Container (`apps/sandbox-image/src/process.ts` `CLI_HOMES`). */
export const CLI_HOMES = "/var/lib/t3flare/cli";
/** The synced session directories (beside the repo, outside every t3 path): the only CLI state that outlives a Container. */
export const CODEX_SESSIONS = `${HARNESS_ROOT}/codex/sessions`;
export const PI_SESSIONS = `${HARNESS_ROOT}/pi/sessions`;
/**
 * A CLI's refusal when no Model endpoint it can use lists a model (SPI-1176): which API it needs, and where to add one.
 */
export const noEndpointFor = (cli: string, apis?: string): string =>
  `${cli} has no Model endpoint to run on: it needs one ${apis === undefined ? "" : `that speaks ${apis} and `}that lists a model; ${SETUP_HINT}`;

export interface LaunchInput {
  readonly cli: CliName;
  /** The argv after the binary, as t3 sent it. */
  readonly args: ReadonlyArray<string>;
  readonly key: string;
  readonly cwd: string;
  /** The env t3 put on the spawn: read for a few named values, never passed on. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly allowProbe: boolean;
}

/** An HTTP MCP server from t3's Settings → Tools (`McpGateway` or headerless public HTTPS) for pi's `mcp.json`. */
export interface PiGatewayMcpServer {
  readonly name: string;
  readonly url: string;
  /** True when routed through `/mcp/up/<name>` (authenticates with `${T3_MCP_BEARER_TOKEN}`); false for headerless public HTTPS. */
  readonly useT3Bearer: boolean;
}

export interface ProfileContext {
  /** pi's extension as t3 wrote it, by its State-directory path; undefined when there is no such file. */
  readonly readStateFile: (path: string) => string | undefined;
  /** t3's own extension source: a copy is accepted only when it is exactly this (plan §5.2). */
  readonly piExtensionSource: string;
  /**
   * The MCP relay's entries for this process (ADR-0028): its tool handle, the servers it gets, and their MCP tool
   * timeout in seconds (`cliToolTimeoutSec` of Park after at the spawn, SPI-1389). The handle goes only into this
   * process's environment (review H2: never a Container-wide file).
   */
  readonly relay?: {
    readonly handle: string;
    readonly servers: ReadonlyArray<string>;
    readonly toolTimeoutSec: number;
    /** How long Codex waits for each relay server to start, in seconds (`CLI_MCP_START_SECONDS`, SPI-1366, SPI-1387). */
    readonly startTimeoutSec: number;
  };
  /**
   * The Model endpoints that speak OpenAI Responses (SPI-1167), as stored at the spawn: Codex gets one provider each,
   * through the model relay. Absent or empty: none, and Codex is refused.
   */
  readonly endpoints?: ReadonlyArray<RelayedEndpoint & CodexRouteEndpoint>;
  /** The model the CLI's session was opened with, when known (SPI-1167: Codex's process provider is its model's). */
  readonly model?: string;
  /** SPI-1168: Claude Code on the Anthropic Messages endpoints through the model relay (`claudeRelayOf`). Absent: refused (unless `claudeDirect` is set). */
  readonly claudeRelay?: ClaudeRelay;
  /**
   * ADR-0051, SPI-1466: Claude Code direct CLI sign-in opaque auth files (relative POSIX paths under the ephemeral
   * process home, e.g. `claude/.credentials.json`, mapped to base64). When set (and the launch is not targeting a
   * Model endpoint slug), Claude Code runs directly against Anthropic with no Model relay or Handle.
   */
  readonly claudeDirect?: { readonly authFiles: Readonly<Record<string, string>> };
  /** SPI-1169: OpenCode on the endpoints whose API it speaks through the model relay (`opencodeRelayOf`). Absent: refused. */
  readonly opencodeRelay?: OpenCodeRelay;
  /** SPI-1170: pi on the endpoints through the model relay (`piRelayOf`). Absent: refused. */
  readonly piRelay?: PiRelay;
  /** Stock t3 MCP gateway / headerless HTTPS servers for pi's `mcp.json` (ADR-0028). */
  readonly piGatewayMcp?: ReadonlyArray<PiGatewayMcpServer>;
  /** SPI-1463: Antigravity provider-instance launch configuration (`AntigravitySpawn`). Absent: refused. */
  readonly antigravity?: AntigravityLaunchConfig;
  /**
   * SPI-1331 (ADR-0047 §9): the Environment's `agentsReadDotfiles` at the spawn: the CLI's home is first filled from the
   * Owner's own config for it in their home (`dotfiles.ts`). Absent: on, the setting's default.
   */
  readonly dotfiles?: boolean;
  /**
   * SPI-1323: the Environment's `piSessionRetentionDays` at the spawn: pi sessions untouched this long are removed at
   * this pi start (review F2); 0 is off, and none are (SPI-1386). Absent: `DEFAULT_PI_SESSION_RETENTION_DAYS`, the
   * setting's default.
   */
  readonly piSessionRetentionDays?: number;
  /**
   * SPI-1389: the CLI sessions parked cards wait on (`ParkedCards.nativeSessions`), at the spawn: pi's and Claude Code's
   * launches keep their files from session pruning (`Launch.keep`). Absent: none.
   */
  readonly parkedSessions?: ReadonlyArray<string>;
}

/** The keep of a launch whose sessions live in `dir` (SPI-1389): the parked ones, when there are any. */
export const parkedKeepOf = (
  dir: string,
  context: Pick<ProfileContext, "parkedSessions">,
): { readonly keep?: NonNullable<Launch["keep"]> } =>
  context.parkedSessions === undefined || context.parkedSessions.length === 0
    ? {}
    : { keep: { dirs: [dir], sessions: context.parkedSessions } };

/**
 * The spawn's Environment settings a CLI's own config takes (SPI-1323), resolved once here: how many days a session
 * nobody wrote to is kept. A failed model request is retried as each CLI's own default retries it (SPI-1387 removed
 * t3flare's count).
 */
export interface SpawnSettings {
  readonly sessionDays: number;
}

export const spawnSettingsOf = (context: Pick<ProfileContext, "piSessionRetentionDays">): SpawnSettings => ({
  sessionDays: context.piSessionRetentionDays ?? DEFAULT_PI_SESSION_RETENTION_DAYS,
});

/**
 * pi on the Model endpoints (SPI-1170, `provider/cli/piEndpoints.ts` `piRelayOf`): the endpoints pi serves, each of which
 * lists a model (`piServes`; pi speaks every endpoint API, through pi-ai; its handle is for exactly these), and the model
 * it starts on.
 */
export interface PiRelay {
  /** Its auth, when a sign-in: its models take the sign-in's compatibility overrides (`SIGN_IN_COMPAT`, SPI-1171). */
  readonly endpoints: ReadonlyArray<
    Pick<ModelEndpoint, "id" | "label" | "api" | "models"> & Partial<Pick<ModelEndpoint, "auth">>
  >;
  readonly model: string | undefined;
}

/** The relay's URL for `server` as the Container reaches it. */
export const relayUrl = (server: string): string => `http://computer.internal${MCP_RELAY_PREFIX}${server}`;

export interface Launch {
  readonly argv: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
  /** Copies of the Owner's config for the CLI from their home, made before the files (ADR-0047 §9, `dotfiles.ts`). */
  readonly seed?: ReadonlyArray<ProcessSeed>;
  /** A check of what the seed copied, before the start (Codex's `config.toml`). */
  readonly check?: ProcessCheck;
  readonly files?: ReadonlyArray<ProcessFile>;
  readonly links?: ReadonlyArray<ProcessLink>;
  readonly prune?: ReadonlyArray<{ readonly dir: string; readonly days: number }>;
  /** SPI-1389: parked sessions kept from pruning (`ProcessStartInput.keep`). */
  readonly keep?: { readonly dirs: ReadonlyArray<string>; readonly sessions: ReadonlyArray<string> };
  readonly thread?: string;
  /** The Model endpoints the process reaches through the relay (SPI-1167): the Workspace DO gives it a handle for these. */
  readonly modelRelay?: ReadonlyArray<string>;
  /**
   * Opaque CLI sign-in auth files materialized at mode `0600` strictly inside the process's ephemeral Container-local
   * home (`/var/lib/t3flare/cli/<key>/…`), never in `/workspace`, removed on exit (ADR-0051, SPI-1461, SPI-1466).
   */
  readonly authFiles?: Readonly<Record<string, string>>;
  /** Names of t3's env keys not passed on (for the log). */
  readonly droppedEnv: ReadonlyArray<string>;
}

export type LaunchAnswer = Launch | { readonly refused: string };

const homeOf = (key: string) => `${CLI_HOMES}/${key}`;

/**
 * Where Codex gets the set: a directory inside its user-level root (`$CODEX_HOME/skills`, SPI-1151's M0 table), which
 * Codex walks following directory links. Not the root itself: Codex installs its bundled Skills into `skills/.system`
 * at start, which a read-only root would refuse (SPI-1153 M0).
 */
export const CODEX_ENVIRONMENT_SKILLS = "codex/skills/t3flare-environment";

/** t3's env keys the profiles read; everything else is dropped. */
const READ_ENV = new Set([
  "T3CODE_THREAD_ID",
  "T3_PI_RUNTIME_MODE",
  "T3_PI_MCP_EXTENSION_PATH",
  "T3_MCP_URL",
  "T3_MCP_BEARER_TOKEN",
]);

const dropped = (env: LaunchInput["env"]): ReadonlyArray<string> =>
  Object.keys(env).filter((key) => env[key] !== undefined && !READ_ENV.has(key));

const tomlString = (value: string) => JSON.stringify(value);

/**
 * Codex's MCP relay entries (ADR-0028, plan §3.2): one server per relayed source, the handle from the process's
 * environment, Codex's own approval off for them (the relay decides and asks on the thread), the tool timeout
 * `toolTimeoutSec` above the relay's cards and a call (review M11, `cliToolTimeoutSec`), the start wait `startTimeoutSec`
 * (`CLI_MCP_START_SECONDS`, SPI-1387: left out, Codex would use its own default).
 */
export const codexRelayOverrides = (
  servers: ReadonlyArray<string>,
  toolTimeoutSec: number,
  startTimeoutSec: number,
): ReadonlyArray<string> =>
  servers.map(
    (server) =>
      `mcp_servers.${server}={url=${tomlString(relayUrl(server))},bearer_token_env_var=${tomlString(TOOL_HANDLE_ENV)},default_tools_approval_mode="approve",tool_timeout_sec=${toolTimeoutSec},startup_timeout_sec=${startTimeoutSec}}`,
  );

/**
 * Codex's providers for the Model endpoints (SPI-1167): one per OpenAI Responses endpoint, at the model relay with the
 * process's model handle as its key (`env_key`), named by its id; the Workers swap it for the endpoint's credential. Codex's shells never
 * see the handle (`shell_environment_policy.exclude`).
 */
export const codexEndpointOverrides = (endpoints: ReadonlyArray<RelayedEndpoint>): ReadonlyArray<string> =>
  endpoints.map((endpoint) => {
    const provider = [
      // A fixed name, never the owner's label: Codex reads some names as a vendor's ("OpenAI" turns on its remote
      // compaction, "Azure" its Azure rules), which no endpoint at the relay is (SPI-1171 review 2).
      `name=${tomlString(endpointProviderId(endpoint.id))}`,
      `base_url=${tomlString(modelRelayUrl(endpoint.id))}`,
      `wire_api="responses"`,
      `env_key=${tomlString(MODEL_HANDLE_ENV)}`,
      "requires_openai_auth=false",
      "supports_websockets=false",
      // Its request and stream retries are Codex's own defaults (SPI-1387).
    ].join(",");
    return `model_providers.${endpointProviderId(endpoint.id)}={${provider}}`;
  });

/**
 * The process's provider (SPI-1167): Codex runs a thread's turns only on its process's provider ("This chat uses <a>, but
 * your current provider is <b>"), so it is the session's model's (`codexModelRoute`): its endpoint's for an endpoint's
 * slug, the first endpoint's for none or an old one (`isRetiredSlug`).
 */
export const codexProcessProvider = (
  endpoints: ReadonlyArray<CodexRouteEndpoint>,
  model: string | undefined,
): string => {
  const routed = codexModelRoute(model ?? "default", endpoints, endpointProviderId).provider;
  return routed !== "" ? routed : endpoints[0] === undefined ? "" : endpointProviderId(endpoints[0].id);
};

/** Codex's `-c` overrides (plan §4.3; M0: P3, P10, P11). Each value is TOML. */
export const codexOverrides = (
  key: string,
  endpoints: ReadonlyArray<RelayedEndpoint & CodexRouteEndpoint>,
  model: string | undefined,
): ReadonlyArray<string> => {
  return [
    `model_provider=${tomlString(codexProcessProvider(endpoints, model))}`,
    ...codexEndpointOverrides(endpoints),
    // The process's own defaults (review F5; 0.167.2 refuses "untrusted" here, so every turn/start carries the guard's).
    `approval_policy="on-request"`,
    `sandbox_mode="read-only"`,
    // M0 P3: Ubuntu's /etc/profile resets PATH in a login shell, which hides Codex's apply_patch.
    "allow_login_shell=false",
    "check_for_update_on_startup=false",
    // M0 P10: these alone reach github.com and chatgpt.com.
    "features.plugins=false",
    "features.plugin_discovery_prefetch=false",
    "features.remote_plugin=false",
    "features.plugin_sharing=false",
    "features.apps=false",
    "features.tool_suggest=false",
    "features.image_generation=false",
    // `features.multi_agent` is left at Codex's default, as stock t3 leaves it (owner, 2026-11-12, back to stock): it
    // was turned off with M0 P10's batch, not for a vendor call of its own; its subagents use the thread's provider.
    "analytics.enabled=false",
    // Review F4: the handles stay out of Codex's shells; the marker stays in them (part 2's kill script).
    `shell_environment_policy.exclude=[${tomlString(TOOL_HANDLE_ENV)},${tomlString(MODEL_HANDLE_ENV)}]`,
    `shell_environment_policy.set.T3FLARE_EXEC=${tomlString(key)}`,
    // ADR-0047 §9: Codex's shells inherit the whole process environment (Codex's default), whatever an Owner's kept
    // config.toml says: `core` or `none` would drop COMMAND_ENV's MISE_* and the Variables, and mise with them.
    `shell_environment_policy.inherit="all"`,
    // ADR-0047 §9: no filter after it. Codex applies `include_only` after `set`, so an Owner's `include_only` in their
    // kept config.toml would drop the marker from Codex's shells, and the kill script would miss their children.
    "shell_environment_policy.include_only=[]",
  ];
};

/** The argv the Codex driver's investigating text generation sends (`provider/cli/codexInvestigation.ts`), with its model and schema file. */
export const codexExecArgs = (model: string, schemaPath: string): ReadonlyArray<string> => [
  "exec",
  "--json",
  "--ephemeral",
  "--skip-git-repo-check",
  "-s",
  "read-only",
  "--model",
  model,
  "--output-schema",
  schemaPath,
  "-",
];

/** The Owner's ~/.codex for a Codex process's home, when the Environment says so (ADR-0047 §9). */
const codexDotfiles = (
  home: string,
  context: ProfileContext,
  overrides: ReadonlyArray<string>,
): Pick<Launch, "seed" | "check"> =>
  dotfilesLaunch("codex", home, context.dotfiles, { bin: `${CLI_BIN}/codex`, overrides });

/**
 * Codex's `config.toml`: t3flare's placeholder, every setting of its own being a `-c` override, which wins over the
 * file. With the dotfiles, the Owner's own file is kept instead: their keys, t3flare's on top (ADR-0047 §9).
 */
const codexConfig = (home: string, context: ProfileContext): ProcessFile => ({
  path: `${home}/codex/config.toml`,
  text: "# t3flare: every setting comes from the command line (-c)\n",
  ...(dotfilesOn(context.dotfiles) ? { keep: true } : {}),
});

/** Codex's refusal without an OpenAI Responses endpoint (SPI-1176). */
const NO_CODEX_ENDPOINT = noEndpointFor("Codex", "OpenAI Responses");

/**
 * `codex exec` for an investigation (parity G7: t3's review guide, `CodexTextGeneration`'s `-s read-only` run): only the
 * driver's own argv, read-only, never asking, no MCP servers, the output schema copied from the State directory into
 * the process's home. Its model goes as Codex names it (`codexModelRoute`: an endpoint's own id, on its provider, the
 * default model for an old one, `isRetiredSlug`), through the model relay as the app-server's do (SPI-1176).
 */
const codexExecLaunch = (input: LaunchInput, context: ProfileContext): LaunchAnswer => {
  const model = input.args[7] ?? "";
  const schemaPath = input.args[9] ?? "";
  const expected = codexExecArgs(model, schemaPath);
  if (input.args.length !== expected.length || input.args.some((arg, at) => arg !== expected[at]))
    return { refused: "Codex runs `codex exec` here only for t3's read-only investigations" };
  // The characters keep the one argv element plain (SPI-1366): no length bound, Linux takes 128 KiB a string.
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(model)) return { refused: `Codex's model ${model} is not a model name` };
  const schema = schemaPath.startsWith("/") ? context.readStateFile(schemaPath) : undefined;
  if (schema === undefined) return { refused: `Codex's output schema ${schemaPath} is not in the State directory` };
  const endpoints = context.endpoints ?? [];
  if (endpoints.length === 0) return { refused: NO_CODEX_ENDPOINT };
  const home = homeOf(input.key);
  const overrides = [
    ...codexOverrides(input.key, endpoints, model).filter(
      (value) => !value.startsWith("approval_policy=") && !value.startsWith("sandbox_mode="),
    ),
    // `codex exec` cannot ask anyone: a command the read-only sandbox refuses fails back to the model.
    `approval_policy="never"`,
  ];
  const asCodexNames = codexModelRoute(model, endpoints, endpointProviderId).model;
  return {
    argv: [
      `${CLI_BIN}/codex`,
      ...overrides.flatMap((value) => ["-c", value]),
      ...expected.slice(0, 7),
      asCodexNames,
      expected[8]!,
      `${home}/output-schema.json`,
      "-",
    ],
    env: { HOME: OWNER_HOME, LANG: "C.UTF-8", CODEX_HOME: `${home}/codex`, CODEX_SQLITE_HOME: `${home}/sqlite` },
    ...codexDotfiles(home, context, overrides),
    files: [codexConfig(home, context), { path: `${home}/output-schema.json`, text: schema }],
    modelRelay: endpoints.map((endpoint) => endpoint.id),
    droppedEnv: dropped(input.env),
  };
};

const codexLaunch = (input: LaunchInput, context: ProfileContext): LaunchAnswer => {
  if (input.args[0] === "exec") return codexExecLaunch(input, context);
  if (input.args.length !== 1 || input.args[0] !== "app-server")
    return { refused: `Codex runs here only as \`codex app-server\` (not \`codex ${input.args.join(" ")}\`)` };
  const endpoints = context.endpoints ?? [];
  if (endpoints.length === 0) return { refused: NO_CODEX_ENDPOINT };
  const home = homeOf(input.key);
  const thread = input.env.T3CODE_THREAD_ID;
  const relay = context.relay;
  const overrides = [
    ...codexOverrides(input.key, endpoints, context.model),
    ...(relay === undefined ? [] : codexRelayOverrides(relay.servers, relay.toolTimeoutSec, relay.startTimeoutSec)),
  ];
  return {
    argv: [`${CLI_BIN}/codex`, "app-server", ...overrides.flatMap((value) => ["-c", value])],
    env: {
      HOME: OWNER_HOME,
      LANG: "C.UTF-8",
      CODEX_HOME: `${home}/codex`,
      CODEX_SQLITE_HOME: `${home}/sqlite`,
      ...(relay === undefined ? {} : { [TOOL_HANDLE_ENV]: relay.handle }),
    },
    ...codexDotfiles(home, context, overrides),
    files: [codexConfig(home, context)],
    links: [
      { path: `${home}/codex/sessions`, target: CODEX_SESSIONS },
      environmentSkillsLink(`${home}/${CODEX_ENVIRONMENT_SKILLS}`),
    ],
    ...(thread === undefined ? {} : { thread }),
    modelRelay: endpoints.map((endpoint) => endpoint.id),
    droppedEnv: dropped(input.env),
  };
};

/** pi's flags t3's Pi adapter sends (`buildPiRpcLaunch`, its fork); each with whether it takes a value. */
const PI_FLAGS: ReadonlyMap<string, boolean> = new Map([
  ["--session", true],
  ["--no-session", false],
  ["--extension", true],
  ["--offline", false],
  ["--no-extensions", false],
  ["--no-tools", false],
  ["--fork", true],
  ["--provider", true],
  ["--model", true],
  ["--thinking", true],
]);

const RUNTIME_MODES = new Set(["approval-required", "auto-accept-edits", "full-access"]);

/**
 * The command pi runs for an endpoint provider's API key on the model relay (SPI-1170): the image's, printing this pi
 * process's model handle from the start environment of the launch chain's setsid. No file and no pi environment holds it.
 */
export const PI_HANDLE_COMMAND = `${CLI_BIN}/t3flare-pi-handle`;

/**
 * The processes whose start environment holds a pi process's model handle (SPI-1170), by the start of their command
 * line: only the launch chain's setsid. The launcher starts pi without it; `PI_HANDLE_COMMAND` reads it from there.
 */
export const PI_HANDLE_HOLDERS: ReadonlyArray<string> = ["setsid --wait /opt/t3flare/bin/pi --mode rpc"];

/** pi's models of an endpoint, at its relay URL, each pinned to the endpoint's API and base URL. */
const piEndpointModels = (endpoint: PiRelay["endpoints"][number]) =>
  endpoint.models.map((model) => ({
    id: model.id,
    name: model.name,
    api: endpoint.api,
    baseUrl: modelRelayUrl(endpoint.id),
    reasoning: model.reasoning,
    input: [...model.input],
    cost: { ...model.cost },
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    // pi-ai's own entry's, as the Session's pi-ai models have them (`apps/agents/src/session/models.ts`).
    ...(model.thinkingLevelMap === undefined ? {} : { thinkingLevelMap: { ...model.thinkingLevelMap } }),
    ...compatOf(endpoint, model),
  }));

/** A model's compat in pi's `models.json`: its catalog entry's, with its sign-in's overrides, as the Session's pi-ai has it. */
const compatOf = (endpoint: PiRelay["endpoints"][number], model: PiRelay["endpoints"][number]["models"][number]) => {
  const overrides = endpoint.auth !== undefined && isSignIn(endpoint.auth) ? SIGN_IN_COMPAT[endpoint.auth] : undefined;
  return model.compat === undefined && overrides === undefined ? {} : { compat: { ...model.compat, ...overrides } };
};

/**
 * pi's `models.json` on the model relay (SPI-1170): one provider per endpoint it serves,
 * `t3flare-endpoint-<id>` (prefixed, so no endpoint id changes one of pi's built-in providers), with the endpoint's API
 * and its relay URL (an endpoint's base URL follows pi-ai's convention, so pi-ai appends each API's own path), and the
 * handle command as its API key. pi reads `models.json` only from its agent directory, the process's own home.
 */
export const piRelayModelsJson = (relay: PiRelay): string =>
  `${JSON.stringify(
    {
      providers: Object.fromEntries(
        relay.endpoints.map((endpoint) => [
          endpointProviderId(endpoint.id),
          {
            name: endpoint.label,
            baseUrl: modelRelayUrl(endpoint.id),
            api: endpoint.api,
            apiKey: `!${PI_HANDLE_COMMAND}`,
            models: piEndpointModels(endpoint),
          },
        ]),
      ),
    },
    null,
    1,
  )}\n`;

/**
 * pi's MCP entries (ADR-0028, SPI-1076, settings-mcp plan D4): its user-level `mcp.json` in the agent directory
 * (`PI_CODING_AGENT_DIR`), one streamable-HTTP server per relayed source plus any stock t3 MCP gateway or headerless
 * HTTPS servers. Tokens are named as env references (`${T3FLARE_TOOL_HANDLE}` / `${T3_MCP_BEARER_TOKEN}`), never
 * written literally into `mcp.json`. A repository's `.pi/mcp.json` cannot replace an entry: project trust stays off.
 */
export const piMcpJson = (
  servers: ReadonlyArray<string>,
  toolTimeoutSec: number,
  gatewayServers: ReadonlyArray<PiGatewayMcpServer> = [],
): string => {
  const blocked = new Set([...RESERVED_MCP_SERVER_NAMES, ...servers]);
  const entries: Array<[string, Record<string, unknown>]> = servers.map((server) => [
    server,
    {
      url: relayUrl(server),
      headers: { Authorization: `Bearer \${${TOOL_HANDLE_ENV}}` },
      timeout: toolTimeoutSec,
      exposure: "deferred",
    },
  ]);
  for (const server of gatewayServers) {
    if (blocked.has(server.name)) continue;
    entries.push([
      server.name,
      {
        url: server.url,
        ...(server.useT3Bearer ? { headers: { Authorization: "Bearer ${T3_MCP_BEARER_TOKEN}" } } : {}),
        timeout: toolTimeoutSec,
        exposure: "deferred",
      },
    ]);
  }
  return `${JSON.stringify({ mcpServers: Object.fromEntries(entries) }, null, 1)}\n`;
};

/**
 * pi's agent settings on the model relay (SPI-1170): no project is trusted (review F2), and the model pi starts on (its
 * default, which t3's `default` model keeps), as pi names it: its endpoint's provider and the model's own id. Its retries
 * are pi's own default (SPI-1387).
 */
export const piRelaySettings = (relay: PiRelay): string => {
  const start = relay.model === undefined ? undefined : parseEndpointSlug(relay.model);
  const defaults =
    start === undefined ? {} : { defaultProvider: endpointProviderId(start.endpointId), defaultModel: start.modelId };
  return `${JSON.stringify({ defaultProjectTrust: "never", ...defaults }, null, 1)}\n`;
};

/**
 * The t3 path of the repo root that normalized t3 path `path` is in: its Workspace's `/w/<id>` (a project) or
 * `/w/.wt/<project>/<dir>` (a worktree), or `path` itself outside a Workspace.
 */
export const repoRootOf = (path: string): string => {
  const workspace = toWorkspace(path);
  if (workspace === null) return path;
  // `path` is the root followed by what `inner` holds after REPO_ROOT.
  const below = workspace.inner.slice(REPO_ROOT.length);
  return below === "" ? path : path.slice(0, -below.length);
};

/**
 * SPI-1151: the repo's Skill roots and Prompt templates (`CLI_ROOTS.pi`), named to pi by flag as pi would find them
 * trusted: `.pi/skills` at the cwd, `.agents/skills` in each directory from the cwd up to the Workspace's repo root
 * (a project may sit below it), nearest first; `.pi/prompts` at the cwd. pi loads what a flag names whatever the
 * project's trust, so trust stays off (`--no-approve`): the repo's extensions, settings and packages do not load
 * (SPI-1001's D3). An absent root is only a diagnostic pi keeps, which RPC mode does not print.
 */
export const piRepoResourceArgs = (cwd: string): ReadonlyArray<string> => {
  const base = normalize(cwd);
  const root = repoRootOf(base);
  return [
    // SPI-1153: the Environment skill set first: pi keeps the first Skill of a name, so an Environment skill beats a
    // Repo skill of its name (SPI-1001's rule; pi's flag order is the one precedence t3flare chooses).
    "--skill",
    SKILLS_MOUNT,
    ...directoriesUp(base, root).flatMap((directory, depth) =>
      CLI_ROOTS.pi.skills
        .filter((skillRoot) => depth === 0 || !skillRoot.cwdOnly)
        .flatMap((skillRoot) => ["--skill", `${directory}/${skillRoot.directory}`]),
    ),
    ...CLI_ROOTS.pi.commands.flatMap((source) => ["--prompt-template", `${base}/${source.directory}`]),
  ];
};

const piLaunch = (input: LaunchInput, context: ProfileContext): LaunchAnswer => {
  if (input.args[0] !== "--mode" || input.args[1] !== "rpc")
    return { refused: `pi runs here only as \`pi --mode rpc\`` };
  const home = homeOf(input.key);
  const rest: Array<string> = [];
  let extension: string | undefined;
  for (let i = 2; i < input.args.length; i++) {
    const arg = input.args[i]!;
    const takesValue = PI_FLAGS.get(arg);
    if (takesValue === undefined) return { refused: `pi's flag ${arg} is not one t3flare passes on` };
    if (!takesValue) {
      rest.push(arg);
      continue;
    }
    const value = input.args[++i];
    if (value === undefined) return { refused: `pi's flag ${arg} needs a value` };
    if (arg === "--extension") {
      if (extension !== undefined) return { refused: "pi gets one extension, t3's" };
      extension = value;
      continue;
    }
    if ((arg === "--session" || arg === "--fork") && !value.startsWith(`${PI_SESSIONS}/`)) {
      return { refused: `pi's session file must be in ${PI_SESSIONS} (got ${value})` };
    }
    rest.push(arg, value);
  }
  const forking = rest.includes("--no-extensions");
  // SPI-1170: the endpoints through the model relay; none that lists a model, and pi is refused (SPI-1176).
  const piRelay = context.piRelay;
  if (piRelay === undefined) return { refused: noEndpointFor("Pi") };
  const files: Array<{ path: string; text: string; mode?: number }> = [
    { path: `${home}/agent/models.json`, text: piRelayModelsJson(piRelay) },
    { path: `${home}/agent/settings.json`, text: piRelaySettings(piRelay) },
  ];
  const env: Record<string, string> = {
    HOME: OWNER_HOME,
    LANG: "C.UTF-8",
    PI_CODING_AGENT_DIR: `${home}/agent`,
    PI_CODING_AGENT_SESSION_DIR: PI_SESSIONS,
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    PI_TELEMETRY: "0",
  };
  const extensionArgs: Array<string> = [];
  if (!forking) {
    // The extension is the permission hook (plan §5.2): required, exactly t3's, copied into the home.
    if (extension === undefined) return { refused: "pi starts here only with t3's permission extension" };
    const source = context.readStateFile(extension);
    if (source === undefined) return { refused: `pi's extension ${extension} is not in the State directory` };
    if (source !== context.piExtensionSource)
      return { refused: "pi's extension is not t3's own (its content differs)" };
    const bridged = `${home}/ext/${extension.replace(/^.*\//, "")}`;
    files.push({ path: bridged, text: source });
    extensionArgs.push("--extension", bridged);
    env.T3_PI_MCP_EXTENSION_PATH = bridged;
    // A missing or unknown mode is the extension's full access: here it is always set, and never above what t3 asked.
    const mode = input.env.T3_PI_RUNTIME_MODE;
    env.T3_PI_RUNTIME_MODE = mode !== undefined && RUNTIME_MODES.has(mode) ? mode : "approval-required";
    // SPI-1039: t3's MCP server as stock t3 hands it, t3's public `/mcp` with t3's per-thread bearer (relayedMcp.ts;
    // owner, 2026-11-12, back to stock). Only an https `/mcp` URL passes.
    const t3Url = input.env.T3_MCP_URL;
    const hasT3Bearer =
      t3Url !== undefined &&
      /^https:\/\/[^/?#]+\/mcp$/.test(t3Url) &&
      input.env.T3_MCP_BEARER_TOKEN !== undefined &&
      input.env.T3_MCP_BEARER_TOKEN !== "";
    if (hasT3Bearer) {
      env.T3_MCP_URL = t3Url;
      env.T3_MCP_BEARER_TOKEN = input.env.T3_MCP_BEARER_TOKEN!;
    }
    // SPI-1076 (plan D4): the relay's servers and stock t3 MCP gateway servers through pi's built-in MCP, which the
    // fork's `--no-extensions` turns off (M0 P16), so only this launch gets them. The handle is in this process's
    // environment alone (review H2); relay servers go in `T3FLARE_RELAY_SERVERS` (Patch 0007), while gateway servers do
    // not so pi's permission hook enforces t3's runtime mode on them.
    const relay = context.relay;
    const relayServers = relay?.servers ?? [];
    const gatewayServers = (context.piGatewayMcp ?? []).filter(
      (server) =>
        isHttpsWithoutCredentials(server.url) &&
        (!server.useT3Bearer || (hasT3Bearer && server.url.startsWith(`${t3Url}/up/`))),
    );
    if (relayServers.length > 0 || gatewayServers.length > 0) {
      const toolTimeoutSec = relay?.toolTimeoutSec ?? cliToolTimeoutSec(DEFAULT_PARK_AFTER_MS, DEFAULT_MCP_CALL_MS);
      files.push({
        path: `${home}/agent/mcp.json`,
        text: piMcpJson(relayServers, toolTimeoutSec, gatewayServers),
      });
      if (relay !== undefined && relayServers.length > 0) {
        env[TOOL_HANDLE_ENV] = relay.handle;
        // Patch 0007: t3's extension lets a built-in MCP tool through unasked only when its server is one of these.
        env[RELAY_SERVERS_ENV] = relayServers.join(",");
      }
    }
  }
  const thread = input.env.T3CODE_THREAD_ID;
  return {
    argv: [
      `${CLI_BIN}/pi`,
      "--mode",
      "rpc",
      ...rest,
      ...extensionArgs,
      ...piRepoResourceArgs(input.cwd),
      "--no-approve",
    ],
    env,
    // ADR-0047 §9: the Owner's user directory first; t3flare's models.json, settings.json and mcp.json over it.
    ...dotfilesLaunch("pi", home, context.dotfiles),
    files,
    // SPI-1386: off (0), pi keeps its sessions for good, as it does locally.
    ...(spawnSettingsOf(context).sessionDays === 0
      ? {}
      : { prune: [{ dir: PI_SESSIONS, days: spawnSettingsOf(context).sessionDays }] }),
    // SPI-1389: a parked card's session outlives the prune.
    ...parkedKeepOf(PI_SESSIONS, context),
    ...(thread === undefined ? {} : { thread }),
    // SPI-1170: the Workspace DO gives the process a model handle for these endpoints, in its environment only.
    modelRelay: piRelay.endpoints.map((endpoint) => endpoint.id),
    droppedEnv: dropped(input.env),
  };
};

/** M1's probe: echoes stdin lines to stdout and stderr, sleeps, and leaves a child that ignores TERM. */
export const PROBE_SCRIPT = [
  "trap '' TERM",
  "( trap '' TERM; while :; do sleep 1; done ) &",
  "trap - TERM",
  'while IFS= read -r line; do case "$line" in',
  '  exit*) exit "${line#exit }";;',
  '  big*) head -c "${line#big }" /dev/zero | tr "\\0" x; echo;;',
  '  *) printf "out:%s\\n" "$line"; printf "err:%s\\n" "$line" >&2;;',
  "esac; done",
].join("\n");

const probeLaunch = (input: LaunchInput): LaunchAnswer => {
  if (!input.allowProbe) return { refused: "the probe program runs on test stages only" };
  const home = homeOf(input.key);
  return {
    argv: ["/bin/bash", `${home}/probe.sh`],
    env: { HOME: OWNER_HOME, LANG: "C.UTF-8" },
    files: [{ path: `${home}/probe.sh`, text: PROBE_SCRIPT, mode: 0o700 }],
    droppedEnv: dropped(input.env),
  };
};

/** The launch of a CLI t3 asked for, or why it is refused. */
export const profileLaunch = (input: LaunchInput, context: ProfileContext): LaunchAnswer => {
  switch (input.cli) {
    case "codex":
      return codexLaunch(input, context);
    case "pi":
      return piLaunch(input, context);
    case "probe":
      return probeLaunch(input);
    case "claude":
    case "opencode":
    case "antigravity":
      return acpProfileLaunch(input.cli, input, context);
  }
};
