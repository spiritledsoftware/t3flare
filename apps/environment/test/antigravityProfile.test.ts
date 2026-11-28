// Google Antigravity CLI profile (`antigravityLaunch`, SPI-1463; ADR-0051 §4, ADR-0016, ADR-0024):
// verifies exact argv, dual HOME + GEMINI_HOME isolation, ephemeral settings.json, Model relay routing via `ag-<hash>`,
// zero secret leakage, Environment skills linking, and clean refusals of `agent-platform` (per SPI-1460 M0) and
// `oauth-*` (deferred to SPI-1464).
import {
  ANTIGRAVITY_AGENT_PLATFORM_REFUSED_MESSAGE,
  antigravityRelayTargetId,
  modelRelayUrl,
} from "@t3flare/models/relay";
import { describe, expect, it } from "vitest";

import {
  ANTIGRAVITY_OAUTH_UNAVAILABLE_MESSAGE,
  ANTIGRAVITY_SNAPSHOT_DIR,
  type AntigravityLaunchConfig,
  antigravityProfileSettings,
} from "../src/agents/acpProfiles.ts";
import { type ProfileContext, profileLaunch } from "../src/agents/cliProfiles.ts";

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

  it("refuses `oauth-personal` and `oauth-business` with a clean SPI-1464 message", () => {
    for (const authMethod of ["oauth-personal", "oauth-business"] as const) {
      expect(launch(["acp"], {}, context({ authMethod }))).toEqual({
        refused: ANTIGRAVITY_OAUTH_UNAVAILABLE_MESSAGE,
      });
    }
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
});
