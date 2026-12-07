// Codex and pi CLI profile security boundaries: argv allowlists, handle/secret isolation,
// fail-closed runtime mode, project trust pinning, and unauthorized extension/session refusal.
import { describe, expect, it } from "vitest";

import { PI_SESSIONS, type PiRelay, type ProfileContext, profileLaunch } from "../src/agents/cliProfiles.ts";

const EXTENSION = "export default function (pi) {}\n";
const STATE_EXTENSION = "/t3/state/cache/pi-t3-mcp-extension.ts";

const anyModel = (id: string) => ({
  id,
  name: `${id} name`,
  reasoning: false,
  input: ["text" as const],
  contextWindow: 100_000,
  maxTokens: 8000,
  cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.25 },
  known: false,
});

const PI_ON: PiRelay = {
  endpoints: [{ id: "comm", label: "Commissary", api: "anthropic-messages", models: [anyModel("claude-haiku-5-5")] }],
  model: "comm/claude-haiku-5-5",
};

const context: ProfileContext = {
  endpoints: [{ id: "openai", label: "OpenAI", models: [anyModel("gpt-5-mini")] }],
  piRelay: PI_ON,
  readStateFile: (path) => (path === STATE_EXTENSION ? EXTENSION : path === "/t3/state/other.ts" ? "evil" : undefined),
  piExtensionSource: EXTENSION,
};

const launch = (cli: "codex" | "pi", args: ReadonlyArray<string>, env: Record<string, string> = {}) =>
  profileLaunch({ cli, args, key: "proc-1", cwd: "/w/demo", env, allowProbe: false }, context);

describe("Codex profile security", () => {
  it("excludes handles from shell env, drops OPENAI_API_KEY/CODEX_HOME, avoids vendor provider names, and refuses arbitrary argv", () => {
    const answer = profileLaunch(
      {
        cli: "codex",
        args: ["app-server"],
        key: "proc-1",
        cwd: "/w/demo",
        env: { OPENAI_API_KEY: "sk-x", CODEX_HOME: "/elsewhere" },
        allowProbe: false,
      },
      {
        ...context,
        endpoints: [
          { id: "openai", label: "OpenAI", models: [] },
          { id: "work-gw", label: 'Work "gateway"', models: [anyModel("gpt-w")] },
        ],
      },
    );
    if ("refused" in answer) throw new Error(answer.refused);
    const overrides = answer.argv.filter((_, index) => answer.argv[index - 1] === "-c");
    expect(overrides).toEqual(
      expect.arrayContaining([
        'model_provider="t3flare-endpoint-work-gw"',
        "allow_login_shell=false",
        'shell_environment_policy.exclude=["T3FLARE_TOOL_HANDLE","T3FLARE_MODEL_HANDLE"]',
        'approval_policy="on-request"',
        'sandbox_mode="read-only"',
      ]),
    );
    expect(overrides.join("\n")).not.toMatch(/name="(?:OpenAI|Work)/);
    expect(answer.droppedEnv.toSorted()).toEqual(["CODEX_HOME", "OPENAI_API_KEY"]);
    expect(JSON.stringify(answer.env)).not.toContain("T3FLARE_MODEL_HANDLE");

    for (const args of [["exec", "hi"], ["app-server", "-c", 'model_provider="openai"'], ["--version"]]) {
      expect(launch("codex", args)).toHaveProperty("refused");
    }
  });
});

describe("pi profile security", () => {
  const rpc = ["--mode", "rpc", "--session", `${PI_SESSIONS}/s1.jsonl`, "--extension", STATE_EXTENSION];

  it("fails closed on missing/unknown runtime modes, pins defaultProjectTrust: never, and strips raw bearer/model handles", () => {
    for (const mode of [undefined, "auto", "yolo"]) {
      const answer = launch("pi", rpc, {
        ...(mode === undefined ? {} : { T3_PI_RUNTIME_MODE: mode }),
        T3_MCP_BEARER_TOKEN: "secret",
        T3FLARE_MODEL_HANDLE: "f".repeat(64),
      });
      if ("refused" in answer) throw new Error(answer.refused);
      expect(answer.env.T3_PI_RUNTIME_MODE).toBe("approval-required");
      expect(answer.env.T3_MCP_BEARER_TOKEN).toBeUndefined();
      expect(answer.droppedEnv).toContain("T3FLARE_MODEL_HANDLE");
      expect(JSON.stringify(answer.env)).not.toContain("f".repeat(64));
      expect(JSON.stringify(answer.files)).not.toContain("f".repeat(64));
      expect(JSON.parse(answer.files!.find((file) => file.path.endsWith("settings.json"))!.text)).toMatchObject({
        defaultProjectTrust: "never",
      });
    }
  });

  it("refuses unauthorized extensions, sessions outside synced dir, --approve, --skill, --prompt-template, or other args", () => {
    for (const args of [
      ["--mode", "rpc"],
      ["--mode", "rpc", "--extension", "/t3/state/other.ts"],
      ["--mode", "rpc", "--extension", "/t3/state/missing.ts"],
      ["--mode", "rpc", "--session", "/workspace/repo/.pi/s.jsonl", "--extension", STATE_EXTENSION],
      ["--mode", "rpc", "--approve", "--extension", STATE_EXTENSION],
      ["--mode", "rpc", "--skill", "/elsewhere", "--extension", STATE_EXTENSION],
      ["--mode", "rpc", "--prompt-template", "/elsewhere", "--extension", STATE_EXTENSION],
      ["--version"],
    ]) {
      expect(launch("pi", args), JSON.stringify(args)).toHaveProperty("refused");
    }
  });

  it("keeps T3FLARE_TOOL_HANDLE out of files/argv and omits mcp.json & handle on forks or empty server lists", () => {
    const HANDLE = "tool-handle-0123456789abcdef";
    const relayed = (args: ReadonlyArray<string>, servers: ReadonlyArray<string> = ["commissary", "settings"]) =>
      profileLaunch(
        { cli: "pi", args, key: "proc-1", cwd: "/w/demo", env: {}, allowProbe: false },
        { ...context, relay: { handle: HANDLE, servers, toolTimeoutSec: 1500, startTimeoutSec: 20 } },
      );

    const normal = relayed(rpc);
    if ("refused" in normal) throw new Error(normal.refused);
    expect(normal.env.T3FLARE_TOOL_HANDLE).toBe(HANDLE);
    for (const file of normal.files ?? []) expect(file.text).not.toContain(HANDLE);
    expect(normal.argv.join(" ")).not.toContain(HANDLE);

    for (const isolated of [
      relayed(["--mode", "rpc", "--offline", "--no-extensions", "--no-tools", "--fork", `${PI_SESSIONS}/s1.jsonl`]),
      relayed(rpc, []),
    ]) {
      if ("refused" in isolated) throw new Error(isolated.refused);
      expect(isolated.files!.some((file) => file.path.endsWith("mcp.json"))).toBe(false);
      expect(isolated.env.T3FLARE_TOOL_HANDLE).toBeUndefined();
    }
  });
});
