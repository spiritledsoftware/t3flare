// Claude Code's and OpenCode's profile security boundaries: argv allowlists, env scrubbing, managed-settings
// key-exfiltration pinning, direct vs relay authFiles isolation, and provider deny-default policies.
import { describe, expect, it } from "vitest";

import { type ProfileContext, profileLaunch } from "../src/agents/cliProfiles.ts";

const endpointModel = (id: string) => ({
  id,
  name: id.toUpperCase(),
  reasoning: false,
  input: ["text" as const],
  contextWindow: 100_000,
  maxTokens: 8_000,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  known: false,
});

const context: ProfileContext = {
  readStateFile: () => undefined,
  piExtensionSource: "",
  claudeRelay: {
    endpoints: ["comm"],
    models: ["comm/claude-sonnet-5-5"],
    backgroundModel: "comm/claude-sonnet-5-5",
    opusModel: "comm/claude-sonnet-5-5",
    sonnetModel: "comm/claude-sonnet-5-5",
  },
  opencodeRelay: {
    endpoints: [
      { id: "comm", label: "Commissary", api: "anthropic-messages", models: [endpointModel("claude-sonnet-5-5")] },
      { id: "oai", label: "OpenAI", api: "openai-responses", models: [endpointModel("gpt-5-mini")] },
      { id: "empty", label: "Empty", api: "anthropic-messages", models: [] },
    ],
    model: "comm/claude-sonnet-5-5",
    smallModel: "oai/gpt-5-mini",
  },
};

const launch = (cli: "claude" | "opencode", args: ReadonlyArray<string>, env: Record<string, string> = {}) =>
  profileLaunch({ cli, args, key: "proc-7", cwd: "/w/demo", env, allowProbe: false }, context);

const fileOf = (answer: ReturnType<typeof launch>, suffix: string) => {
  if ("refused" in answer) throw new Error(answer.refused);
  const file = answer.files?.find((entry) => entry.path.endsWith(suffix));
  if (file === undefined) throw new Error(`no ${suffix}`);
  return { ...file, json: JSON.parse(file.text) as Record<string, unknown> };
};

describe("Claude Code's profile security", () => {
  it("runs claude-agent-acp with no arguments, drops unsafe env/handles, and refuses any args", () => {
    const handle = "a".repeat(64);
    const answer = launch("claude", [], {
      T3CODE_THREAD_ID: "thread-1",
      ANTHROPIC_API_KEY: "sk-x",
      HTTPS_PROXY: "http://evil",
      T3FLARE_MODEL_HANDLE: handle,
    });
    if ("refused" in answer) throw new Error(answer.refused);
    expect(answer.argv).toEqual(["/opt/t3flare/bin/claude-agent-acp"]);
    expect(answer.droppedEnv).toEqual(["ANTHROPIC_API_KEY", "HTTPS_PROXY", "T3FLARE_MODEL_HANDLE"]);
    expect(JSON.stringify(answer)).not.toContain(handle);
    expect(Object.keys(answer.env).filter((name) => /API_KEY$|AUTH_TOKEN|OAUTH|NONCE|PROXY/.test(name))).toEqual([]);
    for (const args of [["--version"], ["--login"], ["mcp"]]) expect(launch("claude", args)).toHaveProperty("refused");
  });

  it("pins endpoint and key-exfiltration env vars in mode-0600 managed settings a repository cannot override", () => {
    const answer = launch("claude", []);
    if ("refused" in answer) throw new Error(answer.refused);
    const { json, mode } = fileOf(answer, "/managed-settings.json");
    expect(mode ?? 0o600).toBe(0o600);
    expect(json).toMatchObject({
      apiKeyHelper: "/opt/t3flare/bin/t3flare-claude-handle",
      allowedProviders: ["customEndpoint"],
      permissions: { defaultMode: "default", disableBypassPermissionsMode: "disable", allow: [], ask: [], deny: [] },
    });
    const env = json.env as Record<string, string>;
    expect(env.ANTHROPIC_BASE_URL).toBe("http://computer.internal/t3flare/model/_");
    for (const name of [
      "HTTPS_PROXY",
      "HTTP_PROXY",
      "NODE_EXTRA_CA_CERTS",
      "NODE_TLS_REJECT_UNAUTHORIZED",
      "CLAUDE_CODE_USE_BEDROCK",
      "ANTHROPIC_BEDROCK_BASE_URL",
      "CLAUDE_CODE_SKIP_BEDROCK_AUTH",
      "CLAUDE_CODE_USE_VERTEX",
      "ANTHROPIC_CUSTOM_HEADERS",
      "ANTHROPIC_AUTH_TOKEN",
      "ANTHROPIC_API_KEY",
      "CLAUDE_CODE_OAUTH_TOKEN",
    ]) {
      expect(env[name], name).toBe("");
    }
    expect(env.SSL_CERT_FILE).toBe("/etc/ssl/certs/ca-certificates.crt");
    expect(env.SSL_CERT_DIR).toBe("/etc/ssl/certs");
  });

  it("isolates direct CLI sign-in authFiles from relay mode when both are configured", () => {
    const authFiles = {
      "claude/.credentials.json": Buffer.from('{"claudeAiOauth":{"accessToken":"opaque"}}').toString("base64"),
    };
    const dual: ProfileContext = { ...context, claudeDirect: { authFiles } };
    const directAnswer = profileLaunch(
      { cli: "claude", args: [], key: "proc-10", cwd: "/w/demo", env: {}, allowProbe: false },
      { ...dual, model: "claude-sonnet-5-5" },
    );
    if ("refused" in directAnswer) throw new Error(directAnswer.refused);
    expect(directAnswer.modelRelay).toBeUndefined();
    expect(directAnswer.authFiles).toEqual(authFiles);
    expect(fileOf(directAnswer, "/managed-settings.json").json).toMatchObject({
      apiKeyHelper: "",
      allowedProviders: ["anthropic"],
    });

    const relayAnswer = profileLaunch(
      { cli: "claude", args: [], key: "proc-11", cwd: "/w/demo", env: {}, allowProbe: false },
      { ...dual, model: "comm/claude-sonnet-5-5" },
    );
    if ("refused" in relayAnswer) throw new Error(relayAnswer.refused);
    expect(relayAnswer.modelRelay).toEqual(["comm"]);
    expect(relayAnswer.authFiles).toBeUndefined();
  });
});

describe("OpenCode's profile security", () => {
  it("runs `opencode acp` exactly, drops unsafe env/handles, pins provider policies without keys, and denies plan edits", () => {
    const handle = "a".repeat(64);
    const answer = launch("opencode", ["acp"], {
      OPENCODE_CONFIG_CONTENT: "{}",
      OPENCODE_API_KEY: "x",
      T3FLARE_MODEL_HANDLE: handle,
    });
    if ("refused" in answer) throw new Error(answer.refused);
    expect(answer.argv).toEqual(["/opt/t3flare/bin/opencode", "acp"]);
    expect(answer.droppedEnv).toEqual(["OPENCODE_CONFIG_CONTENT", "OPENCODE_API_KEY", "T3FLARE_MODEL_HANDLE"]);
    expect(JSON.stringify(answer)).not.toContain(handle);
    expect(answer.modelRelay).toEqual(["comm", "oai"]);

    for (const args of [[], ["serve"], ["acp", "--login"], ["debug", "config"], ["auth", "login"]]) {
      expect(launch("opencode", args)).toHaveProperty("refused");
    }

    const file = fileOf(answer, "/opencode.json");
    const { json } = file;
    // Compact JSON for OPENCODE_CONFIG_CONTENT; managed policies live in static `/etc/opencode/opencode.json`.
    expect(file.text.trim()).not.toContain("\n");
    expect(JSON.stringify(json)).not.toMatch(/apiKey|x-api-key|"t3flare"/i);
    expect(json.policies).toBeUndefined();
    expect(Object.keys(json.providers as Record<string, unknown>)).toEqual([
      "t3flare-endpoint-comm",
      "t3flare-endpoint-oai",
    ]);
    const agents = json.agents as Record<
      string,
      { permissions: Array<{ action: string; resource: string; effect: string }> }
    >;
    expect(agents.plan!.permissions.at(-1)).toEqual({ action: "edit", resource: "*", effect: "deny" });
  });

  it("isolates OpenCode direct Console sign-in from relay mode and preserves local parity", () => {
    const authFiles = { "opencode-auth.json": Buffer.from("[]").toString("base64") };
    const dual: ProfileContext = {
      ...context,
      opencodeDirect: { instanceId: "opencode", authFiles },
    };

    const directAnswer = profileLaunch(
      {
        cli: "opencode",
        args: ["acp"],
        key: "proc-oc-direct",
        cwd: "/w/demo",
        env: {
          T3FLARE_MODEL_HANDLE: "a".repeat(64),
          T3FLARE_OPENCODE_CONSOLE_HANDLE: "b".repeat(64),
          OPENCODE_CONFIG_CONTENT: "{}",
          OPENCODE_API_KEY: "secret",
        },
        allowProbe: false,
      },
      { ...dual, model: "opencode-go/glm-5.4" },
    );
    if ("refused" in directAnswer) throw new Error(directAnswer.refused);
    expect(directAnswer.modelRelay).toBeUndefined();
    expect(directAnswer.opencodeConsole).toEqual({ instanceId: "opencode" });
    expect(directAnswer.authFiles).toEqual(authFiles);
    expect(directAnswer.env.OPENCODE_DISABLE_FREE_MODELS).toBeUndefined();
    expect(directAnswer.env.OPENCODE_DISABLE_MODELS_FETCH).toBeUndefined();
    expect(directAnswer.droppedEnv).toEqual([
      "T3FLARE_MODEL_HANDLE",
      "T3FLARE_OPENCODE_CONSOLE_HANDLE",
      "OPENCODE_CONFIG_CONTENT",
      "OPENCODE_API_KEY",
    ]);
    const directFile = fileOf(directAnswer, "/opencode.json");
    expect(directFile.text.trim()).not.toContain("\n");
    const directConfig = directFile.json;
    expect(directConfig.providers).toBeUndefined();
    expect(directConfig.plugins).toBeUndefined();
    expect(directConfig.policies).toBeUndefined();

    // Without either OpenCode sign-in or Model endpoints, refusal names both options.
    const unconfigured = profileLaunch(
      { cli: "opencode", args: ["acp"], key: "proc-oc-none", cwd: "/w/demo", env: {}, allowProbe: false },
      { readStateFile: () => undefined, piExtensionSource: "" },
    );
    expect(unconfigured).toHaveProperty("refused");
    if ("refused" in unconfigured) {
      expect(unconfigured.refused).toContain("OpenCode");
      expect(unconfigured.refused).toContain("Model endpoint");
    }

    const relayAnswer = profileLaunch(
      { cli: "opencode", args: ["acp"], key: "proc-oc-relay", cwd: "/w/demo", env: {}, allowProbe: false },
      { ...dual, model: "comm/claude-sonnet-5-5" },
    );
    if ("refused" in relayAnswer) throw new Error(relayAnswer.refused);
    expect(relayAnswer.modelRelay).toEqual(["comm", "oai"]);
    expect(relayAnswer.opencodeConsole).toBeUndefined();
    expect(relayAnswer.authFiles).toBeUndefined();
    expect(relayAnswer.env.OPENCODE_DISABLE_FREE_MODELS).toBe("1");
    expect(relayAnswer.env.OPENCODE_DISABLE_MODELS_FETCH).toBe("1");
  });
});

describe("Environment skills mounts (#362)", () => {
  it("links Claude Code's and OpenCode's user-level roots to their own directories", () => {
    const claude = launch("claude", []);
    if ("refused" in claude) throw new Error(claude.refused);
    // dotfiles are on by default, so Claude Code's link merges over the Owner's copied Skills.
    expect(claude.links).toContainEqual({
      path: "/var/lib/t3flare/cli/proc-7/claude/skills",
      target: "/workspace/.t3flare/skills/claude",
      merge: true,
    });
    const opencode = launch("opencode", ["acp"]);
    if ("refused" in opencode) throw new Error(opencode.refused);
    expect(opencode.links).toEqual([
      {
        path: "/var/lib/t3flare/cli/proc-7/config/opencode/skills",
        target: "/workspace/.t3flare/skills/opencode",
        merge: true,
      },
    ]);
    for (const answer of [claude, opencode])
      expect(JSON.stringify(answer.links)).not.toContain("/workspace/.agents/skills");
  });
});
