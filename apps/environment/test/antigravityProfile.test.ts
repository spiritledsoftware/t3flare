// Google Antigravity CLI profile security boundaries: argv allowlist, HOME/GEMINI_HOME & OAuth/relay isolation,
// and env scrubbing (including dropping T3_MCP_* now that `t3-code` travels over ACP `session/new` HTTP MCP).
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

  it("drops T3_MCP_* env vars so t3-code bearer tokens never enter Container env or launch.files", () => {
    const answer = launch(
      ["acp"],
      {
        T3_MCP_URL: "https://t3.example/mcp",
        T3_MCP_BEARER_TOKEN: "t3-secret-token",
        T3_MCP_TOOL_EXPOSURE: "deferred-proxy",
      },
      context({ authMethod: "gemini-api-key", relayTargetId: TARGET_ID }),
    );
    if ("refused" in answer) throw new Error(answer.refused);
    expect(answer.env.T3_MCP_URL).toBeUndefined();
    expect(answer.env.T3_MCP_BEARER_TOKEN).toBeUndefined();
    expect(answer.env.T3_MCP_TOOL_EXPOSURE).toBeUndefined();
    expect(answer.droppedEnv).toEqual(["T3_MCP_URL", "T3_MCP_BEARER_TOKEN", "T3_MCP_TOOL_EXPOSURE"]);
    expect(JSON.stringify(answer.files)).not.toContain("t3-secret-token");
  });

  it("links its highest-precedence Skill root to its own directory (#362)", () => {
    // Both auth branches link the same root; the relay one needs no sign-in.
    const answer = launch(["acp"], {}, context({ authMethod: "gemini-api-key", relayTargetId: TARGET_ID }));
    if ("refused" in answer) throw new Error(answer.refused);
    expect(answer.links).toEqual([
      {
        path: "/var/lib/t3flare/cli/proc-ag-1/gemini/config/skills",
        target: "/workspace/.t3flare/skills/antigravity",
        merge: true,
      },
    ]);
  });
});
