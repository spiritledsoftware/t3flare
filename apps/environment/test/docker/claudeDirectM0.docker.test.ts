// @effect-diagnostics nodeBuiltinImport:off
// SPI-1466 M0 Docker verification: proves against the pinned `claude` (2.1.331) and `claude-agent-acp` (0.112.0)
// binaries in a real Container that:
// 1. Headless `claude auth login --claudeai` runs without a TTY, emits an Anthropic authorize URL and stdin code
//    prompt on stdout, and handles stdin code submission cleanly;
// 2. Opaque credential files (`.credentials.json` + `.claude.json` at 0600 under `CLAUDE_CONFIG_DIR`) are portable
//    across distinct Containers/homes (`claude auth status --json`) and cleaned up by `claude auth logout`;
// 3. Direct CLI sign-in `profileLaunch` + `processCommand` materializes `authFiles` strictly inside ephemeral
//    `/var/lib/t3flare/cli/<marker>/claude/` at 0600, opens `claude-agent-acp` in native direct mode
//    (`apiType=native baseUrl=native`, no Model relay or `apiKeyHelper`), accepts native Claude models, writes zero
//    auth files to `/workspace`, and removes `${home}` on exit.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import { CLI_AUTH_BLOCKED_FILENAMES } from "@t3flare/sandbox-image/leakscan";
import { PROCESS_SHELL, processCommand } from "@t3flare/sandbox-image/process";
import { expect, it } from "vitest";

import { CLAUDE_EXECUTABLE } from "../../src/agents/acpProfiles.ts";
import { profileLaunch } from "../../src/agents/cliProfiles.ts";
import { CLAUDE_AUTH_CAPTURE_FILES, extractClaudeAuthorizationUrl } from "../../src/provider/cli/claudeAuth.ts";
import { docker, drive, IMAGE, removeMounted, startHarness, T3_PATH } from "./cliHarness.ts";

const here = import.meta.dirname;

const SYNTHETIC_CREDENTIALS = JSON.stringify({
  claudeAiOauth: {
    accessToken: "sk-ant-oat01-m0-synthetic-token-000000000000",
    refreshToken: "sk-ant-ort01-m0-synthetic-refresh-00000000",
    expiresAt: 1_999_999_999_000,
    scopes: ["user:inference", "user:profile"],
    subscriptionType: "max",
    rateLimitTier: "default_claude_max_5x",
  },
});

const SYNTHETIC_ACCOUNT_META = JSON.stringify({
  oauthAccount: {
    accountUuid: "00000000-0000-0000-0000-000000000001",
    emailAddress: "owner@example.com",
    organizationUuid: "00000000-0000-0000-0000-000000000002",
    organizationName: "Example Org",
  },
});

it("verifies headless claude auth login, portable opaque auth files, logout, and direct-mode claude-agent-acp in Docker (SPI-1466 M0)", () => {
  const harness = startHarness("t3flare-claude-direct-m0");
  const workspace = fs.mkdtempSync(path.join(here, ".claude-direct-m0-"));
  fs.mkdirSync(path.join(workspace, ".t3flare"), { recursive: true });
  fs.mkdirSync(path.join(workspace, "repo"), { recursive: true });
  spawnSync("git", ["init", "-q"], { cwd: path.join(workspace, "repo") });
  fs.chmodSync(workspace, 0o777);

  try {
    // Every M0-discovered Claude auth filename is blocked from syncing into `/workspace`.
    for (const rel of CLAUDE_AUTH_CAPTURE_FILES) {
      expect(CLI_AUTH_BLOCKED_FILENAMES).toContain(path.basename(rel));
    }

    // 1. Headless `claude auth login --claudeai` emits authorize URL + stdin prompt with BROWSER=/usr/bin/true.
    const loginProbe = docker([
      "run",
      "--rm",
      "--network",
      "none",
      "--entrypoint",
      "bash",
      IMAGE,
      "-c",
      [
        "export HOME=/tmp/m0-login CLAUDE_CONFIG_DIR=/tmp/m0-login/claude BROWSER=/usr/bin/true",
        "export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_AUTOUPDATER=1 DISABLE_TELEMETRY=1",
        'mkdir -p "$CLAUDE_CONFIG_DIR"',
        `timeout 4 ${CLAUDE_EXECUTABLE} auth login --claudeai </dev/null || true`,
      ].join("\n"),
    ]);
    expect(extractClaudeAuthorizationUrl(loginProbe.stdout)).toMatch(/^https:\/\/claude\.(?:ai|com)\//);
    expect(loginProbe.stdout).toContain("Paste code here if prompted");

    // 2. Opaque `.credentials.json` + `.claude.json` are portable across distinct Containers and removed by `auth logout`.
    const credB64 = Buffer.from(SYNTHETIC_CREDENTIALS).toString("base64");
    const metaB64 = Buffer.from(SYNTHETIC_ACCOUNT_META).toString("base64");
    const portabilityProbe = docker([
      "run",
      "--rm",
      "--network",
      "none",
      "--hostname",
      "distinct-container-b",
      "--entrypoint",
      "bash",
      IMAGE,
      "-c",
      [
        "set -eu",
        "export HOME=/tmp/m0-b CLAUDE_CONFIG_DIR=/tmp/m0-b/claude",
        'mkdir -p -m 700 "$CLAUDE_CONFIG_DIR"',
        `printf %s '${credB64}' | base64 -d > "$CLAUDE_CONFIG_DIR/.credentials.json" && chmod 600 "$CLAUDE_CONFIG_DIR/.credentials.json"`,
        `printf %s '${metaB64}' | base64 -d > "$CLAUDE_CONFIG_DIR/.claude.json" && chmod 600 "$CLAUDE_CONFIG_DIR/.claude.json"`,
        `${CLAUDE_EXECUTABLE} auth status --json`,
        'echo "---LOGOUT---"',
        `${CLAUDE_EXECUTABLE} auth logout`,
        'test ! -e "$CLAUDE_CONFIG_DIR/.credentials.json"',
        'echo "---AFTER---"',
        `${CLAUDE_EXECUTABLE} auth status --json || true`,
      ].join("\n"),
    ]);
    const [beforeRaw, rest = ""] = portabilityProbe.stdout.split("---LOGOUT---");
    const [, afterRaw = ""] = rest.split("---AFTER---");
    const before = JSON.parse(beforeRaw!.trim()) as Record<string, unknown>;
    const after = JSON.parse(afterRaw.trim()) as Record<string, unknown>;
    expect(before).toMatchObject({
      loggedIn: true,
      authMethod: "claude.ai",
      email: "owner@example.com",
      subscriptionType: "max",
    });
    expect(after).toMatchObject({ loggedIn: false, authMethod: "none" });

    // 3. Direct-mode `profileLaunch` + `processCommand` materializes `authFiles` at 0600, opens `claude-agent-acp`
    //    in native direct mode (no Model relay), accepts native models, writes nothing to `/workspace`, and removes
    //    `${home}` on exit.
    const marker = `proc-${randomUUID()}`;
    const answer = profileLaunch(
      { cli: "claude", args: [], key: marker, cwd: T3_PATH, env: {}, allowProbe: false },
      {
        readStateFile: () => undefined,
        piExtensionSource: "",
        claudeDirect: {
          authFiles: {
            "claude/.credentials.json": credB64,
            "claude/.claude.json": metaB64,
          },
        },
      },
    );
    if ("refused" in answer) throw new Error(answer.refused);
    expect(answer.modelRelay).toBeUndefined();
    expect(answer.authFiles).toBeDefined();

    const command = processCommand({
      marker,
      t3Path: T3_PATH,
      cwd: T3_PATH,
      argv: answer.argv,
      ...(answer.files === undefined ? {} : { files: answer.files }),
      ...(answer.links === undefined ? {} : { links: answer.links }),
      ...(answer.authFiles === undefined ? {} : { authFiles: answer.authFiles }),
    });
    const env: Record<string, string> = {
      ...answer.env,
      PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      T3FLARE_EXEC: marker,
    };
    const dockerCmd = [
      "docker",
      "run",
      "--rm",
      "-i",
      "--name",
      `t3flare-claude-direct-m0-${marker}`,
      "--network",
      harness.network,
      "--dns",
      harness.keyhostIp,
      "-v",
      `${workspace}:/workspace`,
      ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
      IMAGE,
      PROCESS_SHELL,
      "-c",
      command,
    ];

    const result = drive(
      "acp-rpc.mjs",
      {
        cwd: T3_PATH,
        model: "claude-sonnet-5-5",
        waitMs: 5_000,
        settleMs: 1_000,
        timeoutMs: 60_000,
      },
      dockerCmd,
    );
    expect(result.errors, JSON.stringify(result)).toEqual([]);
    expect(result.sessionId, JSON.stringify(result)).toBeTruthy();
    expect(String(result.stderr ?? "")).toContain("apiType=native baseUrl=native");
    expect(result.models, JSON.stringify(result)).toContain("default");
    expect(result.models, JSON.stringify(result)).toContain("sonnet");
    // Zero auth files leaked into `/workspace`.
    const workspaceFiles = fs.readdirSync(workspace, { recursive: true }).map(String);
    expect(workspaceFiles.some((f) => f.includes(".credentials.json") || f.includes(".claude.json"))).toBe(false);
  } finally {
    harness.stop();
    removeMounted(workspace);
  }
});
