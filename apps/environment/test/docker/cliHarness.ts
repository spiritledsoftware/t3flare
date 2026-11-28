// @effect-diagnostics nodeBuiltinImport:off globalTimers:off
// test:docker's harness for the skills probes (SPI-1151's `skills.docker.test.ts`, SPI-1153's `envSkills.docker.test.ts`):
// the image, a stand-in `computer.internal` on an internal network (no model is called), a CLI launched as the Workspace
// DO launches it (`profileLaunch` → `processCommand`) on a probe Model endpoint through the relay, and the JSON-RPC
// drivers.
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import type { EndpointModel } from "@t3flare/models/endpoints";
import { CLIS } from "@t3flare/sandbox-image/clis";
import { PROCESS_SHELL, processCommand } from "@t3flare/sandbox-image/process";

import { PI_T3_MCP_EXTENSION_SOURCE } from "../../../../t3code/packages/provider-pi/src/server/mcpExtensionSource.ts";
import { type Launch, type LaunchInput, profileLaunch } from "../../src/agents/cliProfiles.ts";

const here = import.meta.dirname;
const imageContext = path.resolve(here, "../../../sandbox-image/image");
export const IMAGE = "t3flare-cli-test";
export const T3_PATH = "/w/fixture";
export const EXTENSION = "/t3/caches/pi-t3-mcp-extension.ts";

export type Cli = "codex" | "pi" | "claude" | "opencode";

export const docker = (args: ReadonlyArray<string>, options: { quiet?: boolean } = {}) => {
  const result = spawnSync("docker", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0 && options.quiet !== true)
    throw new Error(`docker ${args.slice(0, 3).join(" ")} failed: ${(result.stderr ?? "").slice(-1500)}`);
  return result;
};

/**
 * Removes a directory a container wrote into through a bind mount. On a Linux host the container's files keep its uid
 * (root, or the image's user), which the host user may not delete; Docker Desktop maps them to the host user. What the
 * host cannot remove is removed from a container, so a cleanup never replaces a test's own result.
 */
export const removeMounted = (dir: string, image: string = IMAGE) => {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    docker(
      [
        "run",
        "--rm",
        "--user",
        "0",
        "--entrypoint",
        "sh",
        "-v",
        `${dir}:/gone`,
        image,
        "-c",
        "find /gone -mindepth 1 -delete",
      ],
      { quiet: true },
    );
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

/**
 * A file a container wrote into a bind-mounted directory, or "" when there is none. A CLI's shell may write it
 * owner-only, which a Linux host's user cannot read (Docker Desktop maps it to the host user): then it is read from a
 * container.
 */
export const readMounted = (file: string, image: string = IMAGE) => {
  if (!fs.existsSync(file)) return "";
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    const dir = path.dirname(file);
    return docker([
      "run",
      "--rm",
      "--user",
      "0",
      "--entrypoint",
      "cat",
      "-v",
      `${dir}:/mounted:ro`,
      image,
      `/mounted/${path.basename(file)}`,
    ]).stdout;
  }
};

/** The probe endpoint's one model (no model is called). */
const PROBE_MODEL: EndpointModel = {
  id: "claude-haiku-5-5",
  name: "Probe",
  reasoning: false,
  input: ["text"],
  contextWindow: 200_000,
  maxTokens: 32_000,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  known: false,
};
/** Every CLI's relay on one probe Anthropic Messages endpoint (Codex's a Responses one of the same id). */
const PROBE = { id: "probe", label: "Probe", api: "anthropic-messages" as const, models: [PROBE_MODEL] };
const PROBE_SLUG = `${PROBE.id}/${PROBE_MODEL.id}`;

/** The profile's launch at the fixture's path, with the MCP relay's entries when `relay` names them; a refusal throws. */
export const launchOf = (
  input: Omit<LaunchInput, "allowProbe" | "cwd">,
  relay?: Parameters<typeof profileLaunch>[1]["relay"],
): Launch => {
  const answer = profileLaunch(
    { ...input, cwd: T3_PATH, allowProbe: false },
    {
      ...(relay === undefined ? {} : { relay }),
      readStateFile: (file) => (file === EXTENSION ? PI_T3_MCP_EXTENSION_SOURCE : undefined),
      piExtensionSource: PI_T3_MCP_EXTENSION_SOURCE,
      endpoints: [PROBE],
      claudeRelay: {
        endpoints: [PROBE.id],
        models: [PROBE_SLUG],
        backgroundModel: PROBE_SLUG,
        opusModel: PROBE_SLUG,
        sonnetModel: PROBE_SLUG,
      },
      opencodeRelay: { endpoints: [PROBE], model: PROBE_SLUG, smallModel: PROBE_SLUG },
      piRelay: { endpoints: [PROBE], model: PROBE_SLUG },
    },
  );
  if ("refused" in answer) throw new Error(`the profile refused: ${answer.refused}`);
  return answer;
};

/** pi's launch as t3 asks for it. */
export const piLaunchOf = (key: string): Launch =>
  launchOf({
    cli: "pi",
    args: [
      "--mode",
      "rpc",
      "--extension",
      EXTENSION,
      "--provider",
      "t3flare-endpoint-probe",
      "--model",
      "claude-haiku-5-5",
    ],
    key,
    env: { T3_PI_RUNTIME_MODE: "approval-required" },
  });

/** Builds `IMAGE` (`apps/environment/test/docker/Dockerfile`) with the pinned CLI ARGs from `clis.ts`. */
export const buildTestImage = () => {
  docker([
    "build",
    "-q",
    "-t",
    IMAGE,
    "-f",
    path.join(here, "Dockerfile"),
    "--build-arg",
    `CODEX_VERSION=${CLIS.codex.version}`,
    "--build-arg",
    `CODEX_SHA256=${CLIS.codex.sha256}`,
    "--build-arg",
    `CODEX_SHA256_ARM64=${CLIS.codex.sha256Arm64}`,
    "--build-arg",
    `OPENCODE_VERSION=${CLIS.opencode.version}`,
    "--build-arg",
    `OPENCODE_SHA256=${CLIS.opencode.sha256}`,
    "--build-arg",
    `OPENCODE_SHA256_ARM64=${CLIS.opencode.sha256Arm64}`,
    "--build-arg",
    `ANTIGRAVITY_VERSION=${CLIS.antigravity.version}`,
    "--build-arg",
    `ANTIGRAVITY_BUILD=${CLIS.antigravity.build}`,
    "--build-arg",
    `ANTIGRAVITY_SHA512=${CLIS.antigravity.sha512}`,
    "--build-arg",
    `ANTIGRAVITY_SHA512_ARM64=${CLIS.antigravity.sha512Arm64}`,
    imageContext,
  ]);
};

/** The image built, and the stand-in key host up on its internal network; `stop` removes both containers' network. */
export const startHarness = (
  name: string,
  options: {
    readonly modelHandle?: string;
    /**
     * SPI-1389: the test's own MCP relay, as the keyhost reaches the host (`http://host.docker.internal:<port>`): every
     * `/t3flare/mcp/` request is forwarded to it, and the keyhost (not the CLI) gets a way out to the host.
     */
    readonly mcpUpstream?: string;
    /** SPI-1389: the relayed tool the stand-in model calls (its upstream name), and its arguments. */
    readonly callTool?: { readonly name: string; readonly args: Readonly<Record<string, unknown>> };
    /** SPI-1389: Codex's `exec_command` is a shell tool the stand-in model runs (its own approval's test). */
    readonly codexShell?: boolean;
  } = {},
) => {
  const keyhost = `${name}-keyhost`;
  const network = `${name}-int`;
  const stop = () => {
    docker(["rm", "-f", keyhost], { quiet: true });
    docker(["network", "rm", network], { quiet: true });
  };
  stop();
  buildTestImage();
  docker(["network", "create", "--internal", network]);
  // The stand-in `computer.internal`: NXDOMAIN for every name; with `modelHandle`, a stand-in model relay (SPI-1168).
  docker([
    "run",
    "-d",
    "--name",
    keyhost,
    "--network",
    network,
    "--network-alias",
    "computer.internal",
    ...(options.modelHandle === undefined ? [] : ["-e", `KEYHOST_MODEL_HANDLE=${options.modelHandle}`]),
    ...(options.mcpUpstream === undefined
      ? []
      : ["-e", `KEYHOST_MCP_UPSTREAM=${options.mcpUpstream}`, "--add-host", "host.docker.internal:host-gateway"]),
    ...(options.codexShell === true ? ["-e", "KEYHOST_CODEX_SHELL=1"] : []),
    ...(options.callTool === undefined
      ? []
      : [
          "-e",
          `KEYHOST_CALL_TOOL=${options.callTool.name}`,
          "-e",
          `KEYHOST_CALL_ARGS=${JSON.stringify(options.callTool.args)}`,
        ]),
    "-v",
    `${here}:/k:ro`,
    "node:26.13.0-bookworm-slim",
    "node",
    "/k/keyhost.mjs",
  ]);
  // The keyhost alone reaches the host (the test's relay); the CLI's network stays internal.
  if (options.mcpUpstream !== undefined) docker(["network", "connect", "bridge", keyhost]);
  const keyhostIp = docker([
    "inspect",
    "-f",
    `{{(index .NetworkSettings.Networks "${network}").IPAddress}}`,
    keyhost,
  ]).stdout.trim();
  return { network, keyhostIp, stop };
};

export interface RunInput {
  readonly harness: { readonly network: string; readonly keyhostIp: string };
  readonly name: string;
  readonly launch: Launch;
  readonly marker: string;
  /** The host directory mounted at /workspace. */
  readonly workspace: string;
  /** The argv in place of the launch's. */
  readonly argv?: ReadonlyArray<string>;
  /** Files written besides the launch's. */
  readonly files?: Launch["files"];
  /** Shell run before the launcher. */
  readonly setup?: string;
  /** More `docker run` arguments (volumes). */
  readonly dockerArgs?: ReadonlyArray<string>;
}

/** The `docker run` command of one CLI process, launched as the Workspace DO launches it. */
export const runCommand = (input: RunInput): Array<string> => {
  const env: Record<string, string> = {
    ...input.launch.env,
    PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    T3FLARE_EXEC: input.marker,
  };
  const command = processCommand({
    marker: input.marker,
    t3Path: T3_PATH,
    cwd: T3_PATH,
    argv: input.argv ?? input.launch.argv,
    files: [...(input.launch.files ?? []), ...(input.files ?? [])],
    ...(input.launch.links ? { links: input.launch.links } : {}),
  });
  return [
    "docker",
    "run",
    "--rm",
    "-i",
    "--name",
    `${input.name}-${input.marker}`,
    "--network",
    input.harness.network,
    "--dns",
    input.harness.keyhostIp,
    "-v",
    `${input.workspace}:/workspace`,
    ...(input.dockerArgs ?? []),
    ...Object.entries(env).flatMap(([name, value]) => ["-e", `${name}=${value}`]),
    IMAGE,
    PROCESS_SHELL,
    "-c",
    `${input.setup ?? ""}\n${command}`,
  ];
};

/** Runs a JSON-RPC driver (`codex-rpc.mjs`, `pi-rpc.mjs`, `acp-rpc.mjs`) over `command`; its summary, or why it failed. */
export const drive = (driver: string, scenario: unknown, command: ReadonlyArray<string>): any => {
  const result = spawnSync("node", [path.join(here, driver), JSON.stringify(scenario), "--", ...command], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 300_000,
  });
  const line = (result.stdout ?? "").trim().split("\n").at(-1) ?? "";
  try {
    return JSON.parse(line);
  } catch {
    return { driverFailed: `${result.stdout ?? ""}${result.stderr ?? ""}`.slice(-1500) };
  }
};

/**
 * `drive`, without blocking the test's process (SPI-1389): the test's own MCP relay answers the CLI meanwhile. `log`:
 * where the driver writes every message.
 */
export const driveAsync = (
  driver: string,
  scenario: unknown,
  command: ReadonlyArray<string>,
  log?: string,
): Promise<any> =>
  new Promise((resolve) => {
    const child = spawn("node", [path.join(here, driver), JSON.stringify(scenario), "--", ...command], {
      stdio: ["ignore", "pipe", "pipe"],
      // The driver's own log of every message, when the test keeps one.
      env: log === undefined ? process.env : { ...process.env, LOG: log },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk) => (stderr = (stderr + chunk.toString("utf8")).slice(-4000)));
    const timer = setTimeout(() => child.kill("SIGKILL"), 300_000);
    child.on("close", () => {
      clearTimeout(timer);
      const line = stdout.trim().split("\n").at(-1) ?? "";
      try {
        resolve(JSON.parse(line));
      } catch {
        resolve({ driverFailed: `${stdout}${stderr}`.slice(-1500) });
      }
    });
  });

/** OpenCode's Skills for the fixture's cwd from its own server's `GET /api/skill` (it lists none over ACP), with the profile's environment and system configuration. */
export const openCodeServedSkills = (
  input: Omit<RunInput, "argv">,
): { readonly skills: ReadonlyArray<any>; readonly raw: unknown } => {
  const home = `/var/lib/t3flare/cli/${input.marker}`;
  const script = [
    "set -eu",
    `mkdir -p /etc/opencode "$XDG_DATA_HOME/opencode/log" && install -m 644 ${home}/opencode.json /etc/opencode/opencode.json`,
    "OPENCODE_SERVER_PASSWORD=probe /opt/t3flare/opencode/opencode serve --hostname 127.0.0.1 --port 4096 >/dev/null 2>&1 &",
    "for i in $(seq 1 60); do curl -fsS -u opencode:probe -o /dev/null http://127.0.0.1:4096/api/location 2>/dev/null && break; sleep 1; done",
    // The first request boots the location, whose skill scan settles after it: ask again once it has.
    `curl -fsS -u opencode:probe -G --data-urlencode 'location[directory]=${T3_PATH}' -o /dev/null http://127.0.0.1:4096/api/skill`,
    "sleep 5",
    `curl -fsS -u opencode:probe -G --data-urlencode 'location[directory]=${T3_PATH}' http://127.0.0.1:4096/api/skill`,
  ].join("\n");
  const [binary, ...args] = runCommand({
    ...input,
    files: [...(input.files ?? []), { path: `${home}/serve.sh`, text: script, mode: 0o700 }],
    argv: ["/bin/bash", `${home}/serve.sh`],
  });
  const serve = spawnSync(binary!, args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 180_000 });
  let served: any;
  try {
    served = JSON.parse(serve.stdout);
  } catch {
    served = undefined;
  }
  const skills: ReadonlyArray<any> = Array.isArray(served) ? served : (served?.data ?? served?.value ?? []);
  return {
    skills,
    raw: {
      status: serve.status,
      stdout: skills.length > 0 ? undefined : String(serve.stdout).slice(0, 1500),
      stderr: String(serve.stderr ?? "").slice(-1200),
    },
  };
};
