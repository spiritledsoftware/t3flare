// Claude Code direct CLI OAuth URL/callback origin validation (ADR-0051, SPI-1466): mirrors antigravityAuth.test.ts
// security boundaries without fake-runner boilerplate.
import { describe, expect, it } from "vitest";

import { extractClaudeAuthorizationUrl, normalizeClaudeLoginCode } from "../src/provider/cli/claudeAuth.ts";

describe("claudeAuth URL and callback origin validation", () => {
  it("accepts only HTTPS Anthropic authorize URLs and rejects HTTP or foreign hosts", () => {
    expect(
      extractClaudeAuthorizationUrl(
        "Opening browser to sign in…\nIf the browser didn't open, visit:\nhttps://claude.ai/oauth/authorize?z-abc123_XYZ\nPaste code here if prompted > ",
      ),
    ).toBe("https://claude.ai/oauth/authorize?z-abc123_XYZ");
    expect(
      extractClaudeAuthorizationUrl("Visit https://claude.com/cai/oauth/authorize?code=true&client_id=abc&state=xyz."),
    ).toBe("https://claude.com/cai/oauth/authorize?code=true&client_id=abc&state=xyz");
    expect(extractClaudeAuthorizationUrl("http://claude.ai/oauth/authorize?z-insecure")).toBeUndefined();
    expect(extractClaudeAuthorizationUrl("https://evil.example/oauth/authorize?z-bad")).toBeUndefined();
  });

  it("accepts platform.claude.com callback URLs and rejects foreign hosts or control/newline injection", () => {
    expect(normalizeClaudeLoginCode("  abc123#state456  ")).toBe("abc123#state456");
    expect(normalizeClaudeLoginCode("https://platform.claude.com/oauth/code/callback?code=mycode&state=mystate")).toBe(
      "mycode#mystate",
    );
    expect(normalizeClaudeLoginCode("https://evil.example/oauth/code/callback?code=a&state=b")).toBeUndefined();
    expect(normalizeClaudeLoginCode("line1\nline2")).toBeUndefined();
    expect(normalizeClaudeLoginCode("   ")).toBeUndefined();
  });
});
