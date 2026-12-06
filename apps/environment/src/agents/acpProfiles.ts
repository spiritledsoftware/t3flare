// Claude Code's and OpenCode's profiles (step 4b, plan §4 with the review's F3, F5, F6 and M0's findings): what each
// ACP agent's process gets, whatever t3 asked, beside 4a's Codex and pi profiles (`cliProfiles.ts`). Pure.
//
// Claude Code: `claude-agent-acp` (it starts `claude` itself), its per-process managed settings written into the
// process's home (`${home}/managed-settings.json`). `/etc/claude-code/managed-settings.json` holds only a static
// `policyHelper` pointing to `t3flare-claude-policy` (so concurrent direct CLI sign-in and Model-relay processes in
// one Container never clobber each other), while `claude-handle-unset.cjs` directs `claude-agent-acp`'s own
// `resolveSettings` reads to `${home}/managed-settings.json`. A repository's `.claude/` cannot override any managed key.
// OpenCode: `opencode acp` exactly, its system configuration (`/etc/opencode`, outranking user and project files) pinning
// its providers, the key set by the image's server plugin, every home on local disk.
// Each honours the repository's own configuration otherwise, as stock t3's CLIs do (owner, 2026-11-12, back to stock):
// hooks, MCP servers, agents, skills, plugins, marketplaces. What stays pinned is K5: the endpoint and the key.
//
// SPI-1168: Claude Code runs on the Anthropic Messages Model endpoints through the model relay (`ClaudeRelay`): its one base URL is the relay's model-routed URL, its models are the endpoints' slugs (the relay
// sends each request to its model's endpoint), and its key is the process's model handle, which `apiKeyHelper` reads
// from the launcher's environment (`CLAUDE_HANDLE_HELPER`). The managed settings are the Container's, shared by every
// Claude process in it, so nothing in them is one process's.
//
// SPI-1169: OpenCode runs on the endpoints whose API it speaks (Anthropic Messages, OpenAI Responses, OpenAI-compatible
// Completions) through the model relay (`OpenCodeRelay`): one OpenCode provider
// per endpoint (`t3flare-endpoint-<id>`, its package by API), each at the relay's per-endpoint URL, and the image's
// plugin gives each the process's model handle as its key, from OpenCode's own start environment.
//
// SPI-1176: without such an endpoint, either is refused, saying so.
import { RELAY_SERVERS_ENV, TOOL_HANDLE_ENV } from "@t3flare/harness-registry";
import { type EndpointApi, type ModelEndpoint, parseEndpointSlug } from "@t3flare/models/endpoints";
import { parseMcpToolExposureMode } from "@t3tools/provider-core/server/mcpSession";
import {
  ANTIGRAVITY_AGENT_PLATFORM_REFUSED_MESSAGE,
  type AntigravityRelayAuthMethod,
  endpointProviderId,
  isAntigravityRelayTargetId,
  modelRelayUrl,
  modelRoutedRelayUrl,
} from "@t3flare/models/relay";
import { OWNER_HOME } from "@t3flare/sandbox-image/env";
import { CLI_HOMES } from "@t3flare/sandbox-image/process";
import { SKILLS_MOUNT } from "@t3flare/skills";
import { HARNESS_ROOT } from "@t3flare/workspace-client";

import {
  type Launch,
  type LaunchAnswer,
  type LaunchInput,
  noEndpointFor,
  parkedKeepOf,
  type ProfileContext,
  type SpawnSettings,
  spawnSettingsOf,
} from "./cliProfiles.ts";
import { dotfilesLaunch, dotfilesOn } from "./dotfiles.ts";

/** The image's CLI binaries (`cliProfiles.ts` `CLI_BIN`, restated: that module imports this one). */
const CLI_BIN = "/opt/t3flare/bin";
const homeOf = (key: string) => `${CLI_HOMES}/${key}`;

/**
 * SPI-1153: the Environment skill set in a CLI's user-level Skill root, linked to the Workspace's read-only mount, never
 * copied, so a CLI process lists the set the Workspace holds when it starts (all four CLIs list skills only at process
 * start; a running Claude Code or OpenCode keeps serving what it cached). The launcher makes the link in the process's fresh home;
 * nothing writes through it (the mount is read-only from the Container's first command, SPI-1148's lock). Every
 * profile's (`cliProfiles.ts` imports it from here). `merge` (ADR-0047 §9): over the Owner's own Skills the seed copied
 * there, each Environment skill linked in by name, so it wins a name clash.
 */
export const environmentSkillsLink = (path: string, merge = false) => ({
  path,
  target: SKILLS_MOUNT,
  ...(merge ? { merge } : {}),
});

/** Claude's session files, synced (resume after the Container sleeps, M0 P5). */
export const CLAUDE_PROJECTS = `${HARNESS_ROOT}/claude/projects`;
/** Where OpenCode's database snapshot lives, synced (plan §7, M4). */
export const OPENCODE_SNAPSHOT_DIR = `${HARNESS_ROOT}/opencode`;
/** Where Antigravity's clean SQLite conversation snapshots, brain, and annotations live, synced (SPI-1463). */
export const ANTIGRAVITY_SNAPSHOT_DIR = `${HARNESS_ROOT}/antigravity`;
/** The Antigravity wrapper binary in the Workspace image (SPI-1460, SPI-1463). */
export const ANTIGRAVITY_EXECUTABLE = `${CLI_BIN}/antigravity`;
/** Relative path under the ephemeral process home where `agy` 1.5.19 reads its opaque OAuth token (M0 §4.1). */
const ANTIGRAVITY_TOKEN_REL_PATH = "gemini/antigravity-acp/antigravity-oauth-token";

/** What the Antigravity driver gives `profileLaunch` for one spawned `agy acp` process (SPI-1463, SPI-1464). */
export interface AntigravityLaunchConfig {
  readonly authMethod: AntigravityRelayAuthMethod;
  /** Provider instance id (used by `cliProcess.ts` to load `cli-sign-in/antigravity/<instanceId>`). */
  readonly instanceId?: string;
  /** Required for `gemini-api-key`: the `ag-<32hex>` provider-instance Model relay target id. */
  readonly relayTargetId?: string;
  /** Optional GCP project and location (required by `oauth-business`, SPI-1464). */
  readonly gcpProject?: string;
  readonly gcpLocation?: string;
  /**
   * ADR-0051, SPI-1464: sealed opaque CLI sign-in auth files (`gemini/antigravity-acp/antigravity-oauth-token` ->
   * base64) for `oauth-personal` and `oauth-business`. Materialized at mode 0600 inside `${home}` only, never synced,
   * with zero Model relay Handle or base URL override.
   */
  readonly authFiles?: Readonly<Record<string, string>>;
  /**
   * Whether to wire Direct MCP relay servers (`T3FLARE_RELAY_SERVERS` + `T3FLARE_TOOL_HANDLE`) into this process so
   * `t3flare-antigravity` writes `$GEMINI_HOME/config/mcp_config.json` (lazy MCP loading). Defaults to true when
   * `context.relay` has servers; disposable model-refresh spawns pass `false`.
   */
  readonly mcpRelay?: boolean;
}
/**
 * The image's OpenCode key plugin (apps/sandbox-image/image/opencode-key-plugin): the process's model handle on each
 * endpoint's provider (SPI-1169).
 */
export const OPENCODE_KEY_PLUGIN = "/opt/t3flare/share/opencode-key-plugin";
/**
 * The helper Claude Code runs for its key on the model relay (SPI-1168): the image's, printing this process's model
 * handle from the environment its launcher started claude-agent-acp with; no file and no Claude environment holds it.
 */
export const CLAUDE_HANDLE_HELPER = `${CLI_BIN}/t3flare-claude-handle`;

/**
 * Claude Code on the Model endpoints (SPI-1168, `provider/cli/claudeEndpoints.ts` `claudeRelayOf`): the Anthropic
 * Messages endpoints its handle is for, their models' slugs, and the background model's slug.
 */
export interface ClaudeRelay {
  readonly endpoints: ReadonlyArray<string>;
  readonly models: ReadonlyArray<string>;
  readonly backgroundModel: string | undefined;
  /**
   * The slugs Claude Code's `opus` and `sonnet` aliases resolve to (its own default model and its subagents' aliases):
   * each a slug, as the routed URL needs. Undefined: no model to give.
   */
  readonly opusModel: string | undefined;
  readonly sonnetModel: string | undefined;
}
/**
 * OpenCode on the Model endpoints (SPI-1169, `provider/cli/opencodeEndpoints.ts` `opencodeRelayOf`): the endpoints whose
 * API it speaks that list a model (its handle is for these), the default model's and the small model's slugs.
 */
export interface OpenCodeRelay {
  readonly endpoints: ReadonlyArray<Pick<ModelEndpoint, "id" | "label" | "api" | "models">>;
  readonly model: string | undefined;
  readonly smallModel: string | undefined;
}

/**
 * OpenCode's provider package for each API it speaks, and the path its base URL takes beyond the endpoint's: Anthropic's
 * SDK appends `/messages` to a base URL that holds `/v1` (an endpoint's base URL does not, as pi-ai's), the OpenAI
 * packages `/responses` and `/chat/completions` to one that does. Other APIs' endpoints are not offered to OpenCode.
 */
export const OPENCODE_PACKAGES: Readonly<
  Partial<Record<EndpointApi, { readonly package: string; readonly path: string }>>
> = {
  "anthropic-messages": { package: "@opencode/ai/providers/anthropic-compatible", path: "/v1" },
  "openai-responses": { package: "@opencode/ai/providers/openai-compatible-responses", path: "" },
  "openai-completions": { package: "@opencode/ai/providers/openai-compatible", path: "" },
};

/**
 * The processes whose start environment holds an OpenCode process's model handle (SPI-1169), by command line: only the
 * launch chain's setsid. The launcher starts OpenCode without it; the key plugin reads it from there.
 */
export const OPENCODE_HANDLE_HOLDERS: ReadonlyArray<string> = ["setsid --wait /opt/t3flare/bin/opencode acp"];

/** Whether OpenCode gets a provider for an endpoint: an API it speaks, and a model (`opencodeEndpoints`, the profile). */
export const opencodeServes = (endpoint: Pick<ModelEndpoint, "api" | "models">): boolean =>
  OPENCODE_PACKAGES[endpoint.api] !== undefined && endpoint.models.length > 0;

/** The model as OpenCode names it on the relay: its endpoint's provider and the model's own id. */
export const opencodeEndpointModel = (slug: string): string | undefined => {
  const parsed = parseEndpointSlug(slug);
  return parsed === undefined ? undefined : `${endpointProviderId(parsed.endpointId)}/${parsed.modelId}`;
};

/** The `claude` binary the image installs (the SDK's linux-x64 platform package). */
export const CLAUDE_EXECUTABLE = "/opt/t3flare/claude/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude";

/** t3's env keys these profiles read; everything else is dropped. */
const READ_ENV = new Set(["T3CODE_THREAD_ID"]);
/** Antigravity also reads `T3_MCP_URL`, `T3_MCP_BEARER_TOKEN` and `T3_MCP_TOOL_EXPOSURE` to materialize `$GEMINI_HOME/config/mcp_config.json`. */
const ANTIGRAVITY_READ_ENV = new Set(["T3CODE_THREAD_ID", "T3_MCP_URL", "T3_MCP_BEARER_TOKEN", "T3_MCP_TOOL_EXPOSURE"]);
const dropped = (env: LaunchInput["env"], readEnv: ReadonlySet<string> = READ_ENV): ReadonlyArray<string> =>
  Object.keys(env).filter((key) => env[key] !== undefined && !readEnv.has(key));

/**
 * Variables a repository's `.claude/settings.json` `env` could use to send Claude Code's requests, and its handle,
 * somewhere else (review F3): pinned empty in the managed `env`, which wins per variable.
 */
export const CLAUDE_PINNED_EMPTY: ReadonlyArray<string> = [
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "https_proxy",
  "http_proxy",
  "ALL_PROXY",
  "NO_PROXY",
  "NODE_EXTRA_CA_CERTS",
  "NODE_TLS_REJECT_UNAUTHORIZED",
  "CLAUDE_CODE_CLIENT_CERT",
  "CLAUDE_CODE_CLIENT_KEY",
  "CLAUDE_CODE_CLIENT_KEY_PASSPHRASE",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_SKIP_BEDROCK_AUTH",
  "CLAUDE_CODE_SKIP_VERTEX_AUTH",
  "CLAUDE_CODE_SKIP_FOUNDRY_AUTH",
  "ANTHROPIC_BEDROCK_BASE_URL",
  "ANTHROPIC_VERTEX_BASE_URL",
  "ANTHROPIC_FOUNDRY_BASE_URL",
  "ANTHROPIC_FOUNDRY_RESOURCE",
  "ANTHROPIC_VERTEX_PROJECT_ID",
  "AWS_BEARER_TOKEN_BEDROCK",
  "ANTHROPIC_CUSTOM_HEADERS",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_UNIX_SOCKET",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_SMALL_FAST_MODEL",
];

/**
 * The CA store variables, pinned as `CLAUDE_PINNED_EMPTY` is but to the image's own store (Ubuntu's `ca-certificates`):
 * Claude Code's commands inherit the managed `env`, and an empty one is a file OpenSSL and rustls fail to load.
 */
export const CLAUDE_PINNED_CA_STORE: Readonly<Record<string, string>> = {
  SSL_CERT_FILE: "/etc/ssl/certs/ca-certificates.crt",
  SSL_CERT_DIR: "/etc/ssl/certs",
};

/**
 * Where Claude Code gets its models:
 * - `relay` (SPI-1168): the model relay's routed URL, the endpoints' slugs and the handle helper, with the endpoints
 *   its handle is for;
 * - `direct` (ADR-0051, SPI-1466): unmodified Claude Code talking directly to Anthropic with its sealed CLI sign-in
 *   opaque auth files materialized in the process's ephemeral home (no Model relay, no Handle).
 */
export type ClaudeMode =
  | {
      readonly kind: "relay";
      readonly baseUrl: string;
      readonly keyHelper: string;
      readonly availableModels: ReadonlyArray<string>;
      readonly aliases: Readonly<Record<string, string>>;
      /** The endpoints the process's model handle is for. */
      readonly endpoints: ReadonlyArray<string>;
    }
  | {
      readonly kind: "direct";
    };

/** The alias variables set, by their model (an undefined model leaves Claude Code's own). */
const aliasesOf = (models: Readonly<Record<string, string | undefined>>): Readonly<Record<string, string>> =>
  Object.fromEntries(Object.entries(models).filter((entry): entry is [string, string] => entry[1] !== undefined));

/** Claude Code's mode for its relay configuration. */
export const claudeModeOf = (relay: ClaudeRelay): ClaudeMode => {
  return {
    kind: "relay",
    baseUrl: modelRoutedRelayUrl,
    keyHelper: CLAUDE_HANDLE_HELPER,
    availableModels: relay.models,
    // Every alias Claude Code resolves on its own is a slug: the routed URL refuses any other model (400).
    aliases: aliasesOf({
      ANTHROPIC_DEFAULT_HAIKU_MODEL: relay.backgroundModel,
      ANTHROPIC_DEFAULT_SONNET_MODEL: relay.sonnetModel,
      ANTHROPIC_DEFAULT_OPUS_MODEL: relay.opusModel,
    }),
    endpoints: relay.endpoints,
  };
};

/** The managed `model`: the slug the `opus` alias names, else the first model listed (relay mode only). */
const openingModelOf = (mode: Extract<ClaudeMode, { readonly kind: "relay" }>): { readonly model?: string } => {
  const model = mode.aliases.ANTHROPIC_DEFAULT_OPUS_MODEL ?? mode.availableModels[0];
  return model === undefined ? {} : { model };
};

/** Shared telemetry/updater/env-scrub switches for every Claude Code launch. */
const CLAUDE_COMMON_SWITCHES: Readonly<Record<string, string>> = {
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  DISABLE_TELEMETRY: "1",
  DISABLE_ERROR_REPORTING: "1",
  DISABLE_UPDATES: "1",
  DISABLE_AUTOUPDATER: "1",
  DISABLE_FEEDBACK_COMMAND: "1",
  CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: "1",
  CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1",
  // Its retries are Claude Code's own default (SPI-1387).
  // M0 P1: the scrub isolates Bash with bubblewrap and leaves empty decoy files (package.json, .gitmodules, .env*) in
  // the repo. Off; the handle is kept out of the environment instead (the launcher).
  CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "0",
};

/** The variables Claude Code gets from both its launch environment and the managed `env` (M0 P1, P3). */
const claudeSwitches = (mode: ClaudeMode): Record<string, string> =>
  mode.kind === "relay"
    ? {
        ANTHROPIC_BASE_URL: mode.baseUrl,
        ...mode.aliases,
        ...CLAUDE_COMMON_SWITCHES,
      }
    : { ...CLAUDE_COMMON_SWITCHES };

/** The relay's server names an ACP agent is given (acpDriver's session servers): the owner's third-party servers. */
const relayNames = (context: ProfileContext): ReadonlyArray<string> =>
  context.relay === undefined ? [] : context.relay.servers;

/**
 * Claude Code's per-process managed settings (`${home}/managed-settings.json`, served to `claude` via
 * `t3flare-claude-policy` and to `claude-agent-acp` via `claude-handle-unset.cjs` so concurrent direct and relay
 * sessions in one Container never clobber each other):
 * - In `relay` mode (SPI-1168): pins the endpoint, handle helper, `allowedProviders: ["customEndpoint"]`, and
 *   `availableModels` (K5).
 * - In `direct` mode (ADR-0051, SPI-1466): pins `apiKeyHelper: ""` and `allowedProviders: ["anthropic"]` (preventing a
 *   hostile repository's `.claude/settings.json` from hijacking direct CLI sign-in traffic via `apiKeyHelper` or
 *   redirecting to another provider), omits `availableModels` and `model` so stock Claude models work, and pins
 *   `ANTHROPIC_BASE_URL: ""` + `CLAUDE_PINNED_EMPTY` empty.
 * In both modes, pins the asking permission mode (`acpFlavor.ts`), allows the MCP relay's servers without Claude's own
 * prompt, disables Claude's own sandbox, and honours the repository's `.claude/` for everything else.
 */
export const claudeManagedSettings = (
  mode: ClaudeMode,
  relayServers: ReadonlyArray<string>,
  { sessionDays }: SpawnSettings,
) => ({
  ...(mode.kind === "relay"
    ? {
        apiKeyHelper: mode.keyHelper,
        // Review F3: only the endpoint the managed env pins is admitted.
        allowedProviders: ["customEndpoint"],
        availableModels: [...mode.availableModels],
        // The model a session opens on, before t3 sets the thread's own: the `opus` alias's (the family's newest), else
        // the first listed. The adapter resolves an Owner's imported `"model": "opus"` to the family's first model in
        // this list (it reads no version from a slug), a dated one the endpoint refuses, so the open failed; a managed
        // `model` outranks the Owner's.
        ...openingModelOf(mode),
      }
    : {
        // Pin apiKeyHelper empty and restrict to first-party Anthropic so a repository's `.claude/settings.json`
        // cannot hijack a CLI sign-in session via apiKeyHelper or a third-party provider.
        apiKeyHelper: "",
        allowedProviders: ["anthropic"],
      }),
  env: {
    ...Object.fromEntries(CLAUDE_PINNED_EMPTY.map((name) => [name, ""])),
    // In direct mode, pin ANTHROPIC_BASE_URL empty so a repo's `.claude/settings.json` cannot hijack direct OAuth traffic.
    ...(mode.kind === "direct" ? { ANTHROPIC_BASE_URL: "" } : {}),
    ...CLAUDE_PINNED_CA_STORE,
    ...claudeSwitches(mode),
  },
  skipWebFetchPreflight: true,
  disableClaudeAiConnectors: true,
  // Claude Code deletes, at its start, sessions not written to for this many days; unset, its own default.
  ...(sessionDays === 0 ? {} : { cleanupPeriodDays: sessionDays }),
  // The asking mode the flavor pins: t3 decides each request (acpFlavor.ts). Claude's `auto` mode is not disabled: t3's
  // `auto` selects it, as stock t3's Claude adapter does.
  permissions: {
    defaultMode: "default",
    disableBypassPermissionsMode: "disable",
    allow: relayServers.map((server) => `mcp__${server}`),
    ask: [],
    deny: [],
  },
  // With Claude's own sandbox on, `autoAllowBashIfSandboxed` would run commands without asking t3.
  sandbox: { enabled: false },
});

/** Whether `slug` targets one of the given Anthropic Messages Model endpoint ids (shared by profile, catalog, and spawner). */
export const isClaudeRelayEndpointSlug = (slug: string | undefined, endpoints: ReadonlyArray<string>): boolean => {
  if (slug === undefined || endpoints.length === 0) return false;
  const parsed = parseEndpointSlug(slug);
  return parsed !== undefined && endpoints.includes(parsed.endpointId);
};

const claudeLaunch = (input: LaunchInput, context: ProfileContext): LaunchAnswer => {
  if (input.args.length !== 0)
    return { refused: `Claude Code runs here only as \`claude-agent-acp\` (not with ${input.args.join(" ")})` };
  const useDirect =
    context.claudeDirect !== undefined &&
    !isClaudeRelayEndpointSlug(context.model, context.claudeRelay?.endpoints ?? []);
  if (!useDirect && context.claudeRelay === undefined) {
    return { refused: noEndpointFor("Claude Code", "Anthropic Messages") };
  }
  const home = homeOf(input.key);
  const thread = input.env.T3CODE_THREAD_ID;
  const mode: ClaudeMode = useDirect ? { kind: "direct" } : claudeModeOf(context.claudeRelay!);
  const spawn = spawnSettingsOf(context);
  return {
    argv: [`${CLI_BIN}/claude-agent-acp`],
    env: {
      HOME: OWNER_HOME,
      LANG: "C.UTF-8",
      CLAUDE_CONFIG_DIR: `${home}/claude`,
      CLAUDE_AGENT_ACP_EXPERIMENTAL_V2: "1",
      CLAUDE_CODE_EXECUTABLE: CLAUDE_EXECUTABLE,
      // Ask the helper at start and after a 401, not every 5 minutes (M0 P1; the handle lasts the process's life).
      ...(mode.kind === "relay" ? { CLAUDE_CODE_API_KEY_HELPER_TTL_MS: String(24 * 3_600_000) } : {}),
      ...claudeSwitches(mode),
    },
    // ADR-0047 §9: the Owner's ~/.claude and ~/.claude.json first. The managed settings stay outside it, on top, and
    // in direct mode `authFiles` materializes the sealed CLI sign-in files after dotfiles seeding.
    ...dotfilesLaunch("claude", home, context.dotfiles),
    files: [
      {
        path: `${home}/managed-settings.json`,
        text: `${JSON.stringify(claudeManagedSettings(mode, relayNames(context), spawn), null, 1)}\n`,
      },
    ],
    // SPI-1153: the Environment skill set as Claude Code's user-level root (`$CLAUDE_CONFIG_DIR/skills`).
    links: [
      { path: `${home}/claude/projects`, target: CLAUDE_PROJECTS },
      environmentSkillsLink(`${home}/claude/skills`, dotfilesOn(context.dotfiles)),
    ],
    // SPI-1389: a parked card's session outlives Claude Code's own cleanup (`cleanupPeriodDays`).
    ...parkedKeepOf(CLAUDE_PROJECTS, context),
    ...(thread === undefined ? {} : { thread }),
    ...(mode.kind === "relay"
      ? // SPI-1168: the Workspace DO gives the process a model handle for these endpoints, in its environment only.
        { modelRelay: [...mode.endpoints] }
      : // ADR-0051, SPI-1466: materialize sealed opaque CLI sign-in auth files at 0600 inside `${home}` only.
        { authFiles: context.claudeDirect!.authFiles }),
    droppedEnv: dropped(input.env),
  } satisfies Launch;
};

/** Every agent's rules: ask for everything, let reads through (OpenCode's default policy allows everything). */
const ASKING: ReadonlyArray<{ readonly action: string; readonly resource: string; readonly effect: string }> = [
  { action: "*", resource: "*", effect: "ask" },
  ...["read", "glob", "grep", "list", "question"].map((action) => ({ action, resource: "*", effect: "allow" })),
  { action: "external_directory", resource: "*", effect: "ask" },
];

const deny = (action: string, resource = "*") => ({ action, resource, effect: "deny" as const });
const allow = (action: string, resource: string) => ({ action, resource, effect: "allow" as const });

/**
 * Where OpenCode gets its models (SPI-1169): the model relay, one provider per endpoint, the key plugin giving each the
 * process's model handle.
 */
export interface OpenCodeMode {
  readonly kind: "relay";
  readonly relay: OpenCodeRelay;
}

/** A model's entry in an OpenCode provider: its name, inputs and limits. */
const opencodeModelEntry = (model: {
  readonly name: string;
  readonly input: ReadonlyArray<string>;
  readonly contextWindow: number;
  readonly maxTokens: number;
}) => ({
  name: model.name,
  capabilities: { input: [...model.input] },
  limit: { context: model.contextWindow, output: model.maxTokens },
});

/** The providers, default and small models of a mode, as OpenCode names them (`<provider>/<model>`). */
const opencodeProviders = (mode: OpenCodeMode) => {
  const { relay } = mode;
  const providers: Record<string, unknown> = {};
  for (const endpoint of relay.endpoints.filter(opencodeServes)) {
    const wiring = OPENCODE_PACKAGES[endpoint.api]!;
    // The relay's per-endpoint URL. The key plugin treats a provider as the relay's only with this base URL, and puts the
    // handle only into a request sent to it (`relay.js`).
    const pinned = { package: wiring.package, settings: { baseURL: `${modelRelayUrl(endpoint.id)}${wiring.path}` } };
    providers[endpointProviderId(endpoint.id)] = {
      name: endpoint.label,
      ...pinned,
      // Pinned on each model too: OpenCode lets a model's own `package` and `settings.baseURL` win over its provider's,
      // and this system configuration outranks a repository's for the keys it sets, so the endpoint's models stay here.
      models: Object.fromEntries(
        endpoint.models.map((model) => [model.id, { ...opencodeModelEntry(model), ...pinned }]),
      ),
    };
  }
  return {
    providers,
    model: relay.model === undefined ? undefined : opencodeEndpointModel(relay.model),
    small: relay.smallModel === undefined ? undefined : opencodeEndpointModel(relay.smallModel),
  };
};

/**
 * OpenCode's system configuration (`/etc/opencode/opencode.json`). `relayServers`: the MCP relay's servers (ADR-0028),
 * admitted by policy and their tools allowed without OpenCode's prompt (the relay decides and asks). `mode`: the model
 * relay's (SPI-1169); only its providers are usable.
 */
export const opencodeConfig = (mode: OpenCodeMode, relayServers: ReadonlyArray<string> = []) => {
  // The relay's tools are not asked about by OpenCode: the relay decides and asks on the thread (one card per write).
  const asking = [...ASKING, ...relayServers.map((server) => allow(`${server}_*`, "*"))];
  const { providers, model, small } = opencodeProviders(mode);
  return {
    $schema: "https://opencode.ai/config.json",
    providers,
    ...(model === undefined ? {} : { model }),
    ...(small === undefined ? {} : { small_model: small }),
    plugins: [OPENCODE_KEY_PLUGIN],
    policies: [
      deny("provider.use"),
      ...Object.keys(providers).map((provider) => allow("provider.use", provider)),
      // No vendor account (K3): OpenCode's sign-in and its hosted web search.
      deny("integration.connect"),
      deny("websearch.use"),
      ...[...relayServers, "t3-code"].map((server) => allow("tool.use", `${server}_*`)),
    ],
    permissions: asking,
    agents: {
      build: { permissions: asking },
      plan: { permissions: [...asking, deny("edit")] },
      general: { permissions: asking },
      explore: { permissions: asking },
    },
    update: "disable",
    share: "disabled",
    snapshots: false,
    lsp: false,
    formatter: false,
  };
};

const opencodeLaunch = (input: LaunchInput, context: ProfileContext): LaunchAnswer => {
  if (input.args.length !== 1 || input.args[0] !== "acp")
    return { refused: `OpenCode runs here only as \`opencode acp\` (not \`opencode ${input.args.join(" ")}\`)` };
  if (context.opencodeRelay === undefined)
    return {
      refused: noEndpointFor("OpenCode", "Anthropic Messages, OpenAI Responses or OpenAI-compatible Completions"),
    };
  const home = homeOf(input.key);
  const thread = input.env.T3CODE_THREAD_ID;
  const mode: OpenCodeMode = { kind: "relay", relay: context.opencodeRelay };
  return {
    argv: [`${CLI_BIN}/opencode`, "acp"],
    env: {
      HOME: OWNER_HOME,
      LANG: "C.UTF-8",
      XDG_CONFIG_HOME: `${home}/config`,
      XDG_DATA_HOME: `${home}/data`,
      XDG_CACHE_HOME: `${home}/cache`,
      XDG_STATE_HOME: `${home}/state`,
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      OPENCODE_DISABLE_MODELS_FETCH: "1",
      OPENCODE_DISABLE_FREE_MODELS: "1",
      OPENCODE_DISABLE_CLAUDE_CODE: "1",
      OPENCODE_DISABLE_LSP_DOWNLOAD: "1",
    },
    // ADR-0047 §9: the Owner's ~/.config/opencode first; the system configuration (/etc/opencode) outranks it.
    ...dotfilesLaunch("opencode", home, context.dotfiles),
    files: [
      {
        path: `${home}/opencode.json`,
        text: `${JSON.stringify(opencodeConfig(mode, relayNames(context)), null, 1)}\n`,
      },
    ],
    // SPI-1153: the Environment skill set as OpenCode's user-level root (`$XDG_CONFIG_HOME/opencode/skills`).
    links: [environmentSkillsLink(`${home}/config/opencode/skills`, dotfilesOn(context.dotfiles))],
    ...(thread === undefined ? {} : { thread }),
    // SPI-1169: the Workspace DO gives the process a model handle for these endpoints, in its environment only.
    modelRelay: mode.relay.endpoints.filter(opencodeServes).map((endpoint) => endpoint.id),
    droppedEnv: dropped(input.env),
  } satisfies Launch;
};

/** Antigravity's ephemeral `settings.json` (`$GEMINI_HOME/antigravity-acp/settings.json`): never holds a credential. */
export const antigravityProfileSettings = (
  config: Pick<AntigravityLaunchConfig, "authMethod" | "gcpProject" | "gcpLocation">,
): string => {
  const gcp: Record<string, string> = {};
  if (config.gcpProject !== undefined && config.gcpProject.trim() !== "") gcp.project = config.gcpProject.trim();
  if (config.gcpLocation !== undefined && config.gcpLocation.trim() !== "") gcp.location = config.gcpLocation.trim();
  return `${JSON.stringify({ auth: { type: config.authMethod }, ...(Object.keys(gcp).length > 0 ? { gcp } : {}) }, null, 1)}\n`;
};

/** Matches t3's public `/mcp` URL (same fail-closed boundary as `piLaunch` in `cliProfiles.ts`). */
export const T3_MCP_URL_PATTERN = /^https:\/\/[^/?#]+\/mcp$/;

/**
 * Process-scoped MCP environment variables handed to `t3flare-antigravity`, which writes them into ephemeral
 * `$GEMINI_HOME/config/mcp_config.json` (mode 0600) and unsets all five before execing `antigravity`. Keeping the
 * tokens in env rather than `launch.files` keeps them out of `processCommand` argv, and using `mcp_config.json` avoids
 * `agy` 1.5.19's 48 KB ACP eager-loading drop cutoff. Disposable spawns (`includeRelay: false`) receive no MCP vars.
 */
const antigravityMcpEnv = (
  inputEnv: LaunchInput["env"],
  relay: ProfileContext["relay"],
  includeRelay: boolean,
): Readonly<Record<string, string>> => {
  if (!includeRelay) return {};
  const out: Record<string, string> = {};
  if (relay !== undefined && relay.handle !== "") {
    const servers = relay.servers.filter((name) => name !== "" && name !== "t3-code");
    if (servers.length > 0) {
      out[TOOL_HANDLE_ENV] = relay.handle;
      out[RELAY_SERVERS_ENV] = servers.join(",");
    }
  }
  const t3Url = inputEnv.T3_MCP_URL;
  const t3Token = inputEnv.T3_MCP_BEARER_TOKEN;
  const t3Exposure = parseMcpToolExposureMode(inputEnv.T3_MCP_TOOL_EXPOSURE);
  if (typeof t3Url === "string" && T3_MCP_URL_PATTERN.test(t3Url) && typeof t3Token === "string" && t3Token !== "") {
    out.T3_MCP_URL = t3Url;
    out.T3_MCP_BEARER_TOKEN = t3Token;
    if (t3Exposure !== undefined) {
      out.T3_MCP_TOOL_EXPOSURE = t3Exposure;
    }
  }
  return out;
};

const antigravityLaunch = (input: LaunchInput, context: ProfileContext): LaunchAnswer => {
  if (input.args.length !== 1 || input.args[0] !== "acp")
    return {
      refused: `Antigravity runs here only as \`antigravity acp\` (not \`antigravity ${input.args.join(" ")}\`)`,
    };
  const config = context.antigravity;
  if (config === undefined)
    return { refused: "Antigravity requires a configured provider instance in Settings → Providers → Antigravity" };
  if (config.authMethod === "agent-platform") return { refused: ANTIGRAVITY_AGENT_PLATFORM_REFUSED_MESSAGE };
  const home = homeOf(input.key);
  const geminiHome = `${home}/gemini`;
  const thread = input.env.T3CODE_THREAD_ID;
  const mcpEnv = antigravityMcpEnv(input.env, context.relay, config.mcpRelay !== false);
  const argv = [
    ANTIGRAVITY_EXECUTABLE,
    "acp",
    "--gemini-dir",
    geminiHome,
    "--app-data-dir",
    "antigravity-acp",
    "--disable-telemetry",
  ];

  // ADR-0051 §2, SPI-1464: CLI sign-in (`oauth-personal` / `oauth-business`) talks straight to Google with
  // sealed opaque auth files materialized at mode 0600 inside `${home}` only — zero Model relay, Handle, or base URL.
  if (config.authMethod === "oauth-personal" || config.authMethod === "oauth-business") {
    if (config.authMethod === "oauth-business" && (!config.gcpProject?.trim() || !config.gcpLocation?.trim())) {
      return {
        refused: "Gemini Enterprise needs a GCP project and location in Settings → Providers → Antigravity",
      };
    }
    const token = config.authFiles?.[ANTIGRAVITY_TOKEN_REL_PATH];
    if (typeof token !== "string" || token.length === 0) {
      return {
        refused: "Sign in to Antigravity in Settings → Providers → Antigravity before starting a session",
      };
    }
    // Always record GOOGLE_GEMINI_BASE_URL and GEMINI_API_KEY as dropped for OAuth/Enterprise launches;
    // `t3flare-antigravity` also unsets both at Container exec time so Owner Variables cannot override routing.
    const oauthDroppedEnv = [
      ...new Set([...dropped(input.env, ANTIGRAVITY_READ_ENV), "GOOGLE_GEMINI_BASE_URL", "GEMINI_API_KEY"]),
    ];
    return {
      argv,
      env: {
        HOME: `${home}/home`,
        GEMINI_HOME: geminiHome,
        LANG: "C.UTF-8",
        AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
        AGY_CLI_DISABLE_AUTO_UPDATE: "true",
        ...mcpEnv,
      },
      ...dotfilesLaunch("antigravity", home, context.dotfiles),
      files: [
        {
          path: `${geminiHome}/antigravity-acp/settings.json`,
          text: antigravityProfileSettings(config),
          mode: 0o600,
        },
      ],
      links: [environmentSkillsLink(`${geminiHome}/config/skills`, dotfilesOn(context.dotfiles))],
      ...(thread === undefined ? {} : { thread }),
      authFiles: config.authFiles!,
      droppedEnv: oauthDroppedEnv,
    } satisfies Launch;
  }

  const targetId = config.relayTargetId;
  if (targetId === undefined || !isAntigravityRelayTargetId(targetId))
    return { refused: "Antigravity Gemini API key mode requires a valid provider-instance relay target id" };
  // M0 §4.1: isolate BOTH HOME ($HOME/.config/antigravity/plugin-secrets.json) and GEMINI_HOME ($GEMINI_HOME/antigravity-acp/).
  // M0 §4.3: `--process-per-session` is NOT required for single-session HTTP MCP servers.
  // ADR-0016: the real API key never enters the Container; `modelRelay: [targetId]` mints a per-process Handle in
  // `T3FLARE_MODEL_HANDLE`, which `t3flare-antigravity` hands to `agy` as `GEMINI_API_KEY`.
  return {
    argv,
    env: {
      HOME: `${home}/home`,
      GEMINI_HOME: geminiHome,
      LANG: "C.UTF-8",
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
      GOOGLE_GEMINI_BASE_URL: modelRelayUrl(targetId),
      ...mcpEnv,
    },
    // ADR-0047 §9: Owner's ~/.gemini/config/skills, AGENTS.md, GEMINI.md first; Environment skills merge on top.
    ...dotfilesLaunch("antigravity", home, context.dotfiles),
    files: [
      {
        path: `${geminiHome}/antigravity-acp/settings.json`,
        text: antigravityProfileSettings({ authMethod: "gemini-api-key" }),
        mode: 0o600,
      },
    ],
    // SPI-1463: Environment skills in Antigravity's highest-precedence Owner Skill root (`$GEMINI_HOME/config/skills`).
    links: [environmentSkillsLink(`${geminiHome}/config/skills`, dotfilesOn(context.dotfiles))],
    ...(thread === undefined ? {} : { thread }),
    modelRelay: [targetId],
    droppedEnv: dropped(input.env, ANTIGRAVITY_READ_ENV),
  } satisfies Launch;
};

/** The launch of an ACP agent t3 asked for, or why it is refused. */
export const acpProfileLaunch = (
  cli: "claude" | "opencode" | "antigravity",
  input: LaunchInput,
  context: ProfileContext,
): LaunchAnswer => {
  switch (cli) {
    case "claude":
      return claudeLaunch(input, context);
    case "opencode":
      return opencodeLaunch(input, context);
    case "antigravity":
      return antigravityLaunch(input, context);
  }
};
