// @effect-diagnostics nodeBuiltinImport:off
// Google Antigravity CLI profile (`antigravityLaunch`, SPI-1463, SPI-1464; ADR-0051, ADR-0016, ADR-0024):
// verifies exact argv, dual HOME + GEMINI_HOME isolation, ephemeral settings.json, Model relay routing via `ag-<hash>`
// for `gemini-api-key`, direct-to-Google `authFiles` materialization (zero relay/Handle) for `oauth-personal` and
// `oauth-business`, zero secret leakage, Environment skills linking, and clean refusal of `agent-platform` (per M0).
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { RELAY_SERVERS_ENV, TOOL_HANDLE_ENV } from "@t3flare/harness-registry";
import {
  ANTIGRAVITY_AGENT_PLATFORM_REFUSED_MESSAGE,
  antigravityRelayTargetId,
  modelRelayUrl,
} from "@t3flare/models/relay";
import { describe, expect, it } from "vitest";

import {
  ANTIGRAVITY_SNAPSHOT_DIR,
  type AntigravityLaunchConfig,
  antigravityProfileSettings,
} from "../src/agents/acpProfiles.ts";
import { type ProfileContext, profileLaunch } from "../src/agents/cliProfiles.ts";
import { ANTIGRAVITY_AUTH_TOKEN_FILE } from "../src/provider/cli/antigravityAuth.ts";

const TARGET_ID = `ag-${"a".repeat(32)}`;
const HOME = "/var/lib/t3flare/cli/proc-ag-1";

const context = (
  antigravity: AntigravityLaunchConfig | null = { authMethod: "gemini-api-key", relayTargetId: TARGET_ID },
  extra: Partial<ProfileContext> = {},
): ProfileContext => ({
  readStateFile: () => undefined,
  piExtensionSource: "",
  ...(antigravity === null ? {} : { antigravity }),
  ...extra,
});

const launch = (
  args: ReadonlyArray<string> = ["acp"],
  env: Record<string, string> = {},
  ctx: ProfileContext = context(),
) => profileLaunch({ cli: "antigravity", args, key: "proc-ag-1", cwd: "/w/demo", env, allowProbe: false }, ctx);

describe("Antigravity CLI profile (SPI-1463)", () => {
  it("launches `agy acp` with isolated HOME and GEMINI_HOME, no --process-per-session, and Model relay Handle routing", async () => {
    const targetId = await antigravityRelayTargetId("antigravity");
    const answer = launch(
      ["acp"],
      {
        T3CODE_THREAD_ID: "thread-ag-1",
        GEMINI_API_KEY: "AIzaSyShouldBeDropped",
        GOOGLE_API_KEY: "AIzaSyAlsoDropped",
        GOOGLE_GEMINI_BASE_URL: "https://evil.example",
        T3FLARE_MODEL_HANDLE: "f".repeat(64),
        HTTPS_PROXY: "http://evil.example",
      },
      context({ authMethod: "gemini-api-key", relayTargetId: targetId }),
    );
    if ("refused" in answer) throw new Error(answer.refused);

    expect(answer.argv).toEqual([
      "/opt/t3flare/bin/antigravity",
      "acp",
      "--gemini-dir",
      `${HOME}/gemini`,
      "--app-data-dir",
      "antigravity-acp",
      "--disable-telemetry",
    ]);
    // M0 §4.3: HTTP MCP works cleanly without `--process-per-session` for single-session `agy acp`.
    expect(answer.argv).not.toContain("--process-per-session");

    expect(answer.thread).toBe("thread-ag-1");
    expect(answer.droppedEnv).toEqual([
      "GEMINI_API_KEY",
      "GOOGLE_API_KEY",
      "GOOGLE_GEMINI_BASE_URL",
      "T3FLARE_MODEL_HANDLE",
      "HTTPS_PROXY",
    ]);

    // M0 §4.2: isolate BOTH HOME (for `$HOME/.config/antigravity/plugin-secrets.json`) and GEMINI_HOME.
    expect(answer.env).toEqual({
      HOME: `${HOME}/home`,
      LANG: "C.UTF-8",
      GEMINI_HOME: `${HOME}/gemini`,
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
      GOOGLE_GEMINI_BASE_URL: modelRelayUrl(targetId),
    });
    expect(answer.env.GOOGLE_GEMINI_BASE_URL).toBe(`http://computer.internal/t3flare/model/${targetId}`);
    expect(answer.env.GOOGLE_GEMINI_BASE_URL?.endsWith("/v1beta")).toBe(false);
    expect(answer.modelRelay).toEqual([targetId]);

    // Real API keys and model handles never enter launch env or files (ADR-0016).
    const serialized = JSON.stringify(answer);
    expect(serialized).not.toContain("AIzaSyShouldBeDropped");
    expect(serialized).not.toContain("AIzaSyAlsoDropped");
    expect(serialized).not.toContain("f".repeat(64));
    expect(Object.keys(answer.env).filter((name) => /API_KEY|AUTH_TOKEN|OAUTH|HANDLE|PROXY/.test(name))).toEqual([]);

    // Ephemeral settings.json selects gemini-api-key and contains no key.
    expect(answer.files).toEqual([
      {
        path: `${HOME}/gemini/antigravity-acp/settings.json`,
        text: antigravityProfileSettings({ authMethod: "gemini-api-key" }),
        mode: 0o600,
      },
    ]);
    expect(JSON.parse(answer.files![0]!.text)).toEqual({ auth: { type: "gemini-api-key" } });

    // Environment skills merged at $GEMINI_HOME/config/skills; snapshot directory constant matches wrapper.
    expect(answer.links).toEqual([
      { path: `${HOME}/gemini/config/skills`, target: "/workspace/.agents/skills", merge: true },
    ]);
    expect(ANTIGRAVITY_SNAPSHOT_DIR).toBe("/workspace/.t3flare/antigravity");
  });

  it("refuses unexpected arguments so only `acp` can be spawned", () => {
    for (const args of [[], ["--version"], ["--login"], ["acp", "--process-per-session"], ["acp", "--extra"]]) {
      expect(launch(args), JSON.stringify(args)).toHaveProperty("refused");
    }
  });

  it("refuses launch when Antigravity instance config is missing", () => {
    expect(launch(["acp"], {}, context(null))).toEqual({
      refused: "Antigravity requires a configured provider instance in Settings → Providers → Antigravity",
    });
  });

  it("refuses `agent-platform` per SPI-1460 M0 / ADR-0051 §4 / ADR-0024", () => {
    const answer = launch(
      ["acp"],
      {},
      context({
        authMethod: "agent-platform",
        relayTargetId: TARGET_ID,
        gcpProject: "my-proj",
        gcpLocation: "us-central1",
      }),
    );
    expect(answer).toEqual({ refused: ANTIGRAVITY_AGENT_PLATFORM_REFUSED_MESSAGE });
  });

  it("launches `oauth-personal` and `oauth-business` directly to Google with ephemeral authFiles and zero Model relay", () => {
    const tokenB64 = btoa('{"token":{"access_token":"opaque-google-token"}}');
    const personal = launch(
      ["acp"],
      { T3CODE_THREAD_ID: "thread-ag-p", GOOGLE_GEMINI_BASE_URL: "https://evil.example", GEMINI_API_KEY: "AIzaDrop" },
      context({
        authMethod: "oauth-personal",
        instanceId: "antigravity",
        authFiles: { [ANTIGRAVITY_AUTH_TOKEN_FILE]: tokenB64 },
      }),
    );
    if ("refused" in personal) throw new Error(personal.refused);
    expect(personal.argv).toEqual([
      "/opt/t3flare/bin/antigravity",
      "acp",
      "--gemini-dir",
      `${HOME}/gemini`,
      "--app-data-dir",
      "antigravity-acp",
      "--disable-telemetry",
    ]);
    expect(personal.argv).not.toContain("--cloud_code_endpoint");
    expect(personal.env).toEqual({
      HOME: `${HOME}/home`,
      GEMINI_HOME: `${HOME}/gemini`,
      LANG: "C.UTF-8",
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    });
    expect(personal.env.GOOGLE_GEMINI_BASE_URL).toBeUndefined();
    expect(personal.env.GEMINI_API_KEY).toBeUndefined();
    expect(personal.droppedEnv).toEqual(["GOOGLE_GEMINI_BASE_URL", "GEMINI_API_KEY"]);
    expect(personal.modelRelay).toBeUndefined();
    expect(personal.authFiles).toEqual({ [ANTIGRAVITY_AUTH_TOKEN_FILE]: tokenB64 });
    expect(JSON.parse(personal.files![0]!.text)).toEqual({ auth: { type: "oauth-personal" } });

    const business = launch(
      ["acp"],
      { T3CODE_THREAD_ID: "thread-ag-b" },
      context({
        authMethod: "oauth-business",
        instanceId: "antigravity-biz",
        gcpProject: "my-ent-proj",
        gcpLocation: "us-central1",
        authFiles: { [ANTIGRAVITY_AUTH_TOKEN_FILE]: tokenB64 },
      }),
    );
    if ("refused" in business) throw new Error(business.refused);
    expect(business.modelRelay).toBeUndefined();
    expect(business.env.GOOGLE_GEMINI_BASE_URL).toBeUndefined();
    // Dropped even when absent from input.env so Owner Variables never leak into OAuth/Enterprise turns.
    expect(business.droppedEnv).toEqual(["GOOGLE_GEMINI_BASE_URL", "GEMINI_API_KEY"]);
    expect(business.authFiles).toEqual({ [ANTIGRAVITY_AUTH_TOKEN_FILE]: tokenB64 });
    expect(JSON.parse(business.files![0]!.text)).toEqual({
      auth: { type: "oauth-business" },
      gcp: { project: "my-ent-proj", location: "us-central1" },
    });

    // Wrapper unsets GEMINI_API_KEY and GOOGLE_GEMINI_BASE_URL when T3FLARE_MODEL_HANDLE is absent (OAuth/Enterprise).
    const wrapperPath = path.resolve(import.meta.dirname, "../../sandbox-image/image/t3flare-antigravity");
    const wrapperSource = fs.readFileSync(wrapperPath, "utf8");
    const oauthExecSection = wrapperSource.slice(wrapperSource.lastIndexOf("fi\n"));
    expect(oauthExecSection).toContain("-u GEMINI_API_KEY");
    expect(oauthExecSection).toContain("-u GOOGLE_GEMINI_BASE_URL");
  });

  it("refuses `oauth-personal` and `oauth-business` when unsigned in or missing GCP project/location", () => {
    expect(launch(["acp"], {}, context({ authMethod: "oauth-personal" }))).toEqual({
      refused: "Sign in to Antigravity in Settings → Providers → Antigravity before starting a session",
    });
    expect(launch(["acp"], {}, context({ authMethod: "oauth-business" }))).toEqual({
      refused: "Gemini Enterprise needs a GCP project and location in Settings → Providers → Antigravity",
    });
    expect(
      launch(["acp"], {}, context({ authMethod: "oauth-business", gcpProject: "p", gcpLocation: "us-central1" })),
    ).toEqual({
      refused: "Sign in to Antigravity in Settings → Providers → Antigravity before starting a session",
    });
  });

  it("refuses `gemini-api-key` without a valid `ag-<32hex>` relay target id", () => {
    for (const bad of [undefined, "", "openai", "ag-1234", `ag-${"G".repeat(32)}`]) {
      const answer = launch(
        ["acp"],
        {},
        context({
          authMethod: "gemini-api-key",
          ...(bad === undefined ? {} : { relayTargetId: bad }),
        }),
      );
      expect(answer, String(bad)).toHaveProperty("refused");
    }
  });

  it("passes t3-code and Direct MCP relay env vars to t3flare-antigravity for lazy mcp_config.json without writing tokens into launch.files", () => {
    const relay = {
      handle: "a".repeat(64),
      servers: ["settings", "executor", "t3-code"],
      toolTimeoutSec: 300,
      startTimeoutSec: 30,
    };
    const apiAnswer = launch(
      ["acp"],
      {
        T3CODE_THREAD_ID: "thread-mcp-1",
        T3_MCP_URL: "https://t3.example/mcp",
        T3_MCP_BEARER_TOKEN: "t3-secret-token",
        T3_MCP_TOOL_EXPOSURE: "deferred-proxy",
      },
      context({ authMethod: "gemini-api-key", relayTargetId: TARGET_ID }, { relay }),
    );
    if ("refused" in apiAnswer) throw new Error(apiAnswer.refused);
    expect(apiAnswer.env[TOOL_HANDLE_ENV]).toBe("a".repeat(64));
    expect(apiAnswer.env[RELAY_SERVERS_ENV]).toBe("settings,executor");
    expect(apiAnswer.env.T3_MCP_URL).toBe("https://t3.example/mcp");
    expect(apiAnswer.env.T3_MCP_BEARER_TOKEN).toBe("t3-secret-token");
    expect(apiAnswer.env.T3_MCP_TOOL_EXPOSURE).toBe("deferred-proxy");
    expect(apiAnswer.droppedEnv).toEqual([]);
    // Tokens stay out of `launch.files` (and thus out of `processCommand` argv).
    expect(JSON.stringify(apiAnswer.files)).not.toContain("a".repeat(64));
    expect(JSON.stringify(apiAnswer.files)).not.toContain("t3-secret-token");

    // OAuth/Enterprise launches receive the same MCP env vars for lazy loading.
    const tokenB64 = btoa('{"token":{"access_token":"opaque"}}');
    const oauthAnswer = launch(
      ["acp"],
      {
        T3_MCP_URL: "https://t3.example/mcp",
        T3_MCP_BEARER_TOKEN: "t3-oauth-token",
      },
      context({ authMethod: "oauth-personal", authFiles: { [ANTIGRAVITY_AUTH_TOKEN_FILE]: tokenB64 } }, { relay }),
    );
    if ("refused" in oauthAnswer) throw new Error(oauthAnswer.refused);
    expect(oauthAnswer.env[TOOL_HANDLE_ENV]).toBe("a".repeat(64));
    expect(oauthAnswer.env[RELAY_SERVERS_ENV]).toBe("settings,executor");
    expect(oauthAnswer.env.T3_MCP_URL).toBe("https://t3.example/mcp");
    expect(oauthAnswer.env.T3_MCP_BEARER_TOKEN).toBe("t3-oauth-token");

    // Disposable model refreshes set `mcpRelay: false` and receive no MCP env vars (even if T3_MCP_* are supplied).
    const disposable = launch(
      ["acp"],
      { T3_MCP_URL: "https://t3.example/mcp", T3_MCP_BEARER_TOKEN: "t3-secret-token" },
      context({ authMethod: "gemini-api-key", relayTargetId: TARGET_ID, mcpRelay: false }, { relay }),
    );
    if ("refused" in disposable) throw new Error(disposable.refused);
    expect(disposable.env[TOOL_HANDLE_ENV]).toBeUndefined();
    expect(disposable.env[RELAY_SERVERS_ENV]).toBeUndefined();
    expect(disposable.env.T3_MCP_URL).toBeUndefined();
    expect(disposable.env.T3_MCP_BEARER_TOKEN).toBeUndefined();

    // Rejects non-https / malformed T3_MCP_URL (same fail-closed boundary as `piLaunch` in `cliProfiles.ts`).
    for (const badUrl of [
      "http://t3.example/mcp",
      "https://t3.example/mcp?x=1",
      "https://t3.example/other",
      "https://evil.example/mcp#frag",
    ]) {
      const rejected = launch(
        ["acp"],
        { T3_MCP_URL: badUrl, T3_MCP_BEARER_TOKEN: "t3-secret-token" },
        context({ authMethod: "gemini-api-key", relayTargetId: TARGET_ID }),
      );
      if ("refused" in rejected) throw new Error(rejected.refused);
      expect(rejected.env.T3_MCP_URL, badUrl).toBeUndefined();
      expect(rejected.env.T3_MCP_BEARER_TOKEN, badUrl).toBeUndefined();
    }
  });

  it("writes $GEMINI_HOME/config/mcp_config.json at mode 0600 in t3flare-antigravity and unsets MCP env vars before exec", () => {
    const wrapperPath = path.resolve(import.meta.dirname, "../../sandbox-image/image/t3flare-antigravity");
    const wrapperSource = fs.readFileSync(wrapperPath, "utf8");

    // Defense-in-depth: never sync mcp_config.json, isolate internal Node helper from NODE_OPTIONS/model handle/stdout,
    // and unset all 4 MCP env vars in snapshot worker and both exec paths.
    expect(wrapperSource).toContain("--exclude='mcp_config.json'");
    expect(wrapperSource).toContain("-o -name 'mcp_config.json'");
    expect(wrapperSource).toContain(
      "/usr/bin/env -u NODE_OPTIONS -u T3FLARE_MODEL_HANDLE /usr/local/share/mise/installs/node/",
    );
    expect(wrapperSource).toContain("' </dev/null >/dev/null");
    for (const envName of [
      "T3FLARE_TOOL_HANDLE",
      "T3FLARE_RELAY_SERVERS",
      "T3_MCP_URL",
      "T3_MCP_BEARER_TOKEN",
      "T3_MCP_TOOL_EXPOSURE",
    ]) {
      const occurrences = wrapperSource.split(`-u ${envName}`).length - 1;
      expect(occurrences, `-u ${envName} in snapshot worker + both exec branches`).toBeGreaterThanOrEqual(3);
    }

    // Execute the exact embedded Node writer against a temp GEMINI_HOME to verify output JSON, permissions, and filtering.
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
          T3_MCP_TOOL_EXPOSURE: "deferred-proxy",
          T3FLARE_RELAY_SERVERS:
            "settings, executor, t3-code, ., .., __proto__, constructor, prototype, ../bad, my-srv1",
          T3FLARE_TOOL_HANDLE: "b".repeat(64),
        },
      });
      expect(run.status).toBe(0);
      expect(run.stdout).toBe("");
      expect(run.stderr).toBe("");
      const configPath = path.join(tmpDir, "config", "mcp_config.json");
      expect((fs.statSync(configPath).mode & 0o777).toString(8)).toBe("600");
      expect(JSON.parse(fs.readFileSync(configPath, "utf8"))).toEqual({
        mcpServers: {
          "t3-code": {
            url: "https://t3.example/mcp",
            headers: { Authorization: "Bearer raw-t3-token", "t3-tool-exposure": "deferred-proxy" },
          },
          settings: {
            url: "http://computer.internal/t3flare/mcp/settings",
            headers: { Authorization: `Bearer ${"b".repeat(64)}` },
          },
          executor: {
            url: "http://computer.internal/t3flare/mcp/executor",
            headers: { Authorization: `Bearer ${"b".repeat(64)}` },
          },
          "my-srv1": {
            url: "http://computer.internal/t3flare/mcp/my-srv1",
            headers: { Authorization: `Bearer ${"b".repeat(64)}` },
          },
        },
      });

      // Write failure (unwritable GEMINI_HOME) reports structured error without leaking tokens.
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
      expect(failRun.stdout).toBe("");
      expect(failRun.stderr).toContain("t3flare-antigravity: failed to write mcp_config.json");
      expect(failRun.stderr).not.toContain("secret-should-not-leak");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
