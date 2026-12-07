// @effect-diagnostics nodeBuiltinImport:off
// Google Antigravity CLI profile security boundaries: argv allowlist, HOME/GEMINI_HOME & OAuth/relay isolation,
// env scrubbing, T3_MCP_URL validation, and real execution of `t3flare-antigravity`'s 0600 `mcp_config.json` writer.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { RELAY_SERVERS_ENV, TOOL_HANDLE_ENV } from "@t3flare/harness-registry";
import { antigravityRelayTargetId, modelRelayUrl } from "@t3flare/models/relay";
import { describe, expect, it } from "vitest";

import type { AntigravityLaunchConfig } from "../src/agents/acpProfiles.ts";
import { type ProfileContext, profileLaunch } from "../src/agents/cliProfiles.ts";
import { ANTIGRAVITY_AUTH_TOKEN_FILE } from "../src/provider/cli/antigravityAuth.ts";

const TARGET_ID = `ag-${"a".repeat(32)}`;
const HOME = "/var/lib/t3flare/cli/proc-ag-1";

const context = (
  antigravity: AntigravityLaunchConfig = { authMethod: "gemini-api-key", relayTargetId: TARGET_ID },
  extra: Partial<ProfileContext> = {},
): ProfileContext => ({
  readStateFile: () => undefined,
  piExtensionSource: "",
  antigravity,
  ...extra,
});

const launch = (
  args: ReadonlyArray<string> = ["acp"],
  env: Record<string, string> = {},
  ctx: ProfileContext = context(),
) => profileLaunch({ cli: "antigravity", args, key: "proc-ag-1", cwd: "/w/demo", env, allowProbe: false }, ctx);

describe("Antigravity CLI profile security boundaries", () => {
  it("isolates HOME/GEMINI_HOME and OAuth vs relay modes, scrubs secret/proxy env vars, and refuses unexpected argv", async () => {
    const targetId = await antigravityRelayTargetId("antigravity");
    const answer = launch(
      ["acp"],
      {
        GEMINI_API_KEY: "AIzaSyShouldBeDropped",
        GOOGLE_API_KEY: "AIzaSyAlsoDropped",
        GOOGLE_GEMINI_BASE_URL: "https://evil.example",
        T3FLARE_MODEL_HANDLE: "f".repeat(64),
        HTTPS_PROXY: "http://evil.example",
      },
      context({ authMethod: "gemini-api-key", relayTargetId: targetId }),
    );
    if ("refused" in answer) throw new Error(answer.refused);
    expect(answer.env).toMatchObject({
      HOME: `${HOME}/home`,
      GEMINI_HOME: `${HOME}/gemini`,
      GOOGLE_GEMINI_BASE_URL: modelRelayUrl(targetId),
    });
    expect(answer.droppedEnv).toEqual([
      "GEMINI_API_KEY",
      "GOOGLE_API_KEY",
      "GOOGLE_GEMINI_BASE_URL",
      "T3FLARE_MODEL_HANDLE",
      "HTTPS_PROXY",
    ]);
    expect(Object.keys(answer.env).filter((name) => /API_KEY|AUTH_TOKEN|OAUTH|HANDLE|PROXY/.test(name))).toEqual([]);

    for (const args of [[], ["--version"], ["--login"], ["acp", "--process-per-session"], ["acp", "--extra"]]) {
      expect(launch(args), JSON.stringify(args)).toHaveProperty("refused");
    }

    const tokenB64 = btoa('{"token":{"access_token":"opaque-google-token"}}');
    const personal = launch(
      ["acp"],
      { GOOGLE_GEMINI_BASE_URL: "https://evil.example", GEMINI_API_KEY: "AIzaDrop" },
      context({
        authMethod: "oauth-personal",
        instanceId: "antigravity",
        authFiles: { [ANTIGRAVITY_AUTH_TOKEN_FILE]: tokenB64 },
      }),
    );
    if ("refused" in personal) throw new Error(personal.refused);
    expect(personal.modelRelay).toBeUndefined();
    expect(personal.env.GOOGLE_GEMINI_BASE_URL).toBeUndefined();
    expect(personal.authFiles).toEqual({ [ANTIGRAVITY_AUTH_TOKEN_FILE]: tokenB64 });
  });

  it("keeps MCP tokens out of launch.files, strips MCP env for disposable refreshes, and rejects bad T3_MCP_URL", () => {
    const relay = {
      handle: "a".repeat(64),
      servers: ["settings", "executor", "t3-code"],
      toolTimeoutSec: 300,
      startTimeoutSec: 30,
    };
    const apiAnswer = launch(
      ["acp"],
      { T3_MCP_URL: "https://t3.example/mcp", T3_MCP_BEARER_TOKEN: "t3-secret-token" },
      context({ authMethod: "gemini-api-key", relayTargetId: TARGET_ID }, { relay }),
    );
    if ("refused" in apiAnswer) throw new Error(apiAnswer.refused);
    expect(apiAnswer.env[TOOL_HANDLE_ENV]).toBe("a".repeat(64));
    expect(apiAnswer.env[RELAY_SERVERS_ENV]).toBe("settings,executor");
    expect(JSON.stringify(apiAnswer.files)).not.toContain("a".repeat(64));
    expect(JSON.stringify(apiAnswer.files)).not.toContain("t3-secret-token");

    const disposable = launch(
      ["acp"],
      { T3_MCP_URL: "https://t3.example/mcp", T3_MCP_BEARER_TOKEN: "t3-secret-token" },
      context({ authMethod: "gemini-api-key", relayTargetId: TARGET_ID, mcpRelay: false }, { relay }),
    );
    if ("refused" in disposable) throw new Error(disposable.refused);
    expect(disposable.env[TOOL_HANDLE_ENV]).toBeUndefined();
    expect(disposable.env.T3_MCP_BEARER_TOKEN).toBeUndefined();

    for (const badUrl of [
      "http://t3.example/mcp",
      "https://t3.example/mcp?x=1",
      "https://t3.example/other",
      "https://evil.example/mcp#frag",
    ]) {
      const rejected = launch(["acp"], { T3_MCP_URL: badUrl, T3_MCP_BEARER_TOKEN: "t3-secret-token" });
      if ("refused" in rejected) throw new Error(rejected.refused);
      expect(rejected.env.T3_MCP_URL, badUrl).toBeUndefined();
      expect(rejected.env.T3_MCP_BEARER_TOKEN, badUrl).toBeUndefined();
    }
  });

  it("writes $GEMINI_HOME/config/mcp_config.json at mode 0600, filters unsafe server names, and never leaks tokens on error", () => {
    const wrapperSource = fs.readFileSync(
      path.resolve(import.meta.dirname, "../../sandbox-image/image/t3flare-antigravity"),
      "utf8",
    );
    const match = /\/node -e '\n([\s\S]+?)\n' <\/dev\/null >\/dev\/null/.exec(wrapperSource);
    expect(match?.[1]).toBeTruthy();

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3flare-ag-mcp-cfg-"));
    try {
      const run = spawnSync(process.execPath, ["-e", match![1]!], {
        encoding: "utf8",
        env: {
          GEMINI_HOME: tmpDir,
          T3_MCP_URL: "https://t3.example/mcp",
          T3_MCP_BEARER_TOKEN: "raw-t3-token",
          T3FLARE_RELAY_SERVERS: "settings, t3-code, ., .., __proto__, constructor, prototype, ../bad, my-srv1",
          T3FLARE_TOOL_HANDLE: "b".repeat(64),
        },
      });
      expect(run.status).toBe(0);
      const configPath = path.join(tmpDir, "config", "mcp_config.json");
      expect((fs.statSync(configPath).mode & 0o777).toString(8)).toBe("600");
      expect(Object.keys(JSON.parse(fs.readFileSync(configPath, "utf8")).mcpServers).sort()).toEqual([
        "my-srv1",
        "settings",
        "t3-code",
      ]);

      const blockedFile = path.join(tmpDir, "not-a-dir");
      fs.writeFileSync(blockedFile, "x");
      const failRun = spawnSync(process.execPath, ["-e", match![1]!], {
        encoding: "utf8",
        env: {
          GEMINI_HOME: blockedFile,
          T3_MCP_URL: "https://t3.example/mcp",
          T3_MCP_BEARER_TOKEN: "secret-should-not-leak",
        },
      });
      expect(failRun.status).toBe(1);
      expect(failRun.stderr).not.toContain("secret-should-not-leak");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
