// The names t3flare sets itself, derived from the code (SPI-1152, ADR-0032's Variables refinement, ADR-0046 §3): every
// name `COMMAND_ENV`, a CLI profile's environment or Codex's shell policy, the managed settings' `env`, a Terminal's
// base environment or its rc file sets, and the model handle a CLI process gets. A Variable may have any of them; the
// Settings page notes beside it that t3flare's value wins. `SET_BY_T3FLARE`, the note's list, must be exactly those and
// the Container's shell's own (`SET_BY_THE_CONTAINER`), so the list can drift neither way.
import { COMMAND_ENV } from "@t3flare/sandbox-image/env";
import { terminalRc } from "@t3flare/sandbox-image/terminal";
import { SET_BY_T3FLARE, SET_BY_THE_CONTAINER, setByT3flare, variableNameProblem } from "@t3flare/harness-registry";
import { MODEL_HANDLE_ENV } from "@t3flare/models/relay";
import { describe, expect, it } from "vitest";

import { claudeManagedSettings, claudeModeOf } from "../src/agents/acpProfiles.ts";
import {
  CLI_PROFILE_NAMES,
  codexExecArgs,
  codexOverrides,
  type CliName,
  type LaunchInput,
  profileLaunch,
  spawnSettingsOf,
  type ProfileContext,
} from "../src/agents/cliProfiles.ts";
import { TERMINAL_BASE_ENV } from "../src/terminal/layer.ts";

const PI_EXTENSION = "/state/t3-pi-extension.js";
const SCHEMA = "/state/output-schema.json";
const MODEL = {
  id: "m",
  name: "M",
  reasoning: false,
  input: ["text" as const],
  contextWindow: 1,
  maxTokens: 1,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  known: false,
};
const ENDPOINT = { id: "e", label: "E", api: "anthropic-messages" as const, models: [MODEL] };
const CLAUDE_RELAY = {
  endpoints: ["e"],
  models: ["e/m"],
  backgroundModel: "e/m",
  opusModel: "e/m",
  sonnetModel: "e/m",
};
/** Every CLI on one endpoint through the model relay (SPI-1176: there is no other way to run one). */
const context: ProfileContext = {
  endpoints: [ENDPOINT],
  piRelay: { endpoints: [ENDPOINT], model: "e/m" },
  claudeRelay: CLAUDE_RELAY,
  opencodeRelay: { endpoints: [ENDPOINT], model: "e/m", smallModel: "e/m" },
  antigravity: { authMethod: "gemini-api-key", relayTargetId: `ag-${"a".repeat(32)}` },
  readStateFile: (path) => (path === PI_EXTENSION ? "// t3's extension" : path === SCHEMA ? "{}" : undefined),
  piExtensionSource: "// t3's extension",
  relay: { handle: "handle", servers: ["executor"], toolTimeoutSec: 1500, startTimeoutSec: 20 },
};

/**
 * Every launch each CLI's profile makes, with the inputs that set the most names. Keyed by `CliName`: a CLI added to
 * `CLI_PROFILE_NAMES` fails the first test below until its launches are listed here.
 */
const LAUNCHES = {
  codex: [{ args: ["app-server"] }, { args: codexExecArgs("gpt-6-luna", SCHEMA) }],
  pi: [
    {
      args: ["--mode", "rpc", "--extension", PI_EXTENSION],
      env: { T3_PI_RUNTIME_MODE: "full-access", T3_MCP_URL: "https://t3.example/mcp", T3_MCP_BEARER_TOKEN: "bearer" },
    },
    { args: ["--mode", "rpc", "--no-extensions"] },
  ],
  claude: [{ args: [] }],
  opencode: [{ args: ["acp"] }],
  antigravity: [
    {
      args: ["acp"],
      env: { T3_MCP_URL: "https://t3.example/mcp", T3_MCP_BEARER_TOKEN: "bearer" },
    },
  ],
  probe: [{ args: [] }],
} satisfies Record<
  CliName,
  ReadonlyArray<{ readonly args: ReadonlyArray<string>; readonly env?: Record<string, string> }>
>;

const launchNames = (): ReadonlyArray<string> =>
  Object.entries(LAUNCHES).flatMap(([cli, launches]) =>
    launches.flatMap(({ args, ...rest }) => {
      const env = "env" in rest ? rest.env : {};
      const input: LaunchInput = {
        cli: cli as CliName,
        args,
        key: "k1",
        cwd: "/w/p/repo",
        env: { T3CODE_THREAD_ID: "t1", ...env },
        allowProbe: true,
      };
      const launch = profileLaunch(input, context);
      if ("refused" in launch) throw new Error(`${cli} ${args.join(" ")}: ${launch.refused}`);
      return Object.keys(launch.env);
    }),
  );

/** The names Codex's shell policy sets in every command it runs (`shell_environment_policy.set.NAME=…`). */
const codexShellNames = (): ReadonlyArray<string> =>
  codexOverrides("k1", [ENDPOINT], undefined).flatMap(
    (value) => /^shell_environment_policy\.set\.([A-Za-z_][A-Za-z0-9_]*)=/.exec(value)?.[1] ?? [],
  );

/** The shell variables a Terminal's rc file assigns after the shell starts (`NAME=…` at a line's start). */
const terminalRcNames = (): ReadonlyArray<string> =>
  terminalRc()
    .split("\n")
    .flatMap((line) => /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(line)?.[1] ?? []);

/** Every name t3flare sets or pins for a command, a Terminal or a CLI agent. */
const derived = (): ReadonlyArray<string> => [
  ...new Set([
    ...Object.keys(COMMAND_ENV),
    ...launchNames(),
    ...codexShellNames(),
    // SPI-1168: on the model relay, every alias Claude Code resolves is pinned too.
    ...Object.keys(claudeManagedSettings(claudeModeOf(CLAUDE_RELAY), [], spawnSettingsOf({})).env),
    ...Object.keys(TERMINAL_BASE_ENV),
    ...terminalRcNames(),
    // SPI-1167: the Workspace DO puts the model handle in a CLI process's environment.
    MODEL_HANDLE_ENV,
  ]),
];

describe("the names t3flare sets itself", () => {
  it("are derived from a launch of every CLI profile", () => {
    expect(Object.keys(LAUNCHES).sort()).toEqual([...CLI_PROFILE_NAMES].sort());
  });

  it("are names a Variable may have, each with the Settings page's note (ADR-0046 §3)", () => {
    const names = derived();
    // Spot checks against each source, so an empty derivation cannot pass.
    expect(names).toEqual(
      expect.arrayContaining([
        "ANTHROPIC_BASE_URL",
        "HTTPS_PROXY",
        "MISE_GLOBAL_CONFIG_FILE",
        "BASH_ENV",
        "CODEX_HOME",
        "T3FLARE_TOOL_HANDLE",
        "T3FLARE_MODEL_HANDLE",
        "T3FLARE_EXEC",
        "TERM",
        "HISTFILE",
        "PS1",
      ]),
    );
    expect(names.filter((name) => variableNameProblem(name) !== undefined)).toEqual([]);
    expect(names.filter((name) => !setByT3flare(name))).toEqual([]);
  });

  it("are listed in SET_BY_T3FLARE exactly, with the Container's shell's own", () => {
    expect([...SET_BY_T3FLARE].sort()).toEqual([...new Set([...derived(), ...SET_BY_THE_CONTAINER])].sort());
  });
});
