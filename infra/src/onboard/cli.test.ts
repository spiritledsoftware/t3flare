import { describe, expect, it } from "vitest";
import { ONBOARD_SUBCOMMANDS, parseOnboardArgs } from "./cli.ts";
import { buildMcpSnippets, createOnboardIO } from "./shared.ts";

describe("CLI argument parsing", () => {
  it("supports bare wizard mode and every subcommand with global flags in any position", () => {
    expect(parseOnboardArgs([])).toEqual({
      ok: true,
      parsed: { command: "wizard", help: false, json: false, nonInteractive: false, args: [] },
    });

    expect(parseOnboardArgs(["--", "--json", "preflight", "--check-only", "--non-interactive"])).toEqual({
      ok: true,
      parsed: {
        command: "preflight",
        help: false,
        json: true,
        nonInteractive: true,
        args: ["--check-only"],
      },
    });

    expect(parseOnboardArgs(["--profile", "work", "auth", "--token-file", "/tmp/tok", "--json"])).toEqual({
      ok: true,
      parsed: {
        command: "auth",
        help: false,
        json: true,
        nonInteractive: false,
        args: ["--profile", "work", "--token-file", "/tmp/tok"],
      },
    });

    for (const subcommand of ONBOARD_SUBCOMMANDS) {
      const res = parseOnboardArgs([subcommand, "--help"]);
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.parsed.command).toBe(subcommand);
        expect(res.parsed.help).toBe(true);
      }
    }
  });

  it("rejects unknown subcommands with a clear error", () => {
    const res = parseOnboardArgs(["bogus-step"]);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toMatch(/Unknown subcommand "bogus-step"/);
    }
  });
});

describe("--json stdout purity and MCP snippets", () => {
  it("routes all human logs to stderr in --json mode so stdout holds only valid JSON", () => {
    let stdout = "";
    let stderr = "";
    const io = createOnboardIO({
      json: true,
      nonInteractive: true,
      stdout: (chunk) => {
        stdout += chunk;
      },
      stderr: (chunk) => {
        stderr += chunk;
      },
    });

    io.info("Starting preflight...");
    io.warn("[warn] Docker not running");
    io.error("Non-fatal note");
    io.writeJson({ ok: true, step: "preflight" });

    expect(JSON.parse(stdout)).toEqual({ ok: true, step: "preflight" });
    expect(stderr).toContain("Starting preflight...");
    expect(stderr).toContain("[warn] Docker not running");
    expect(stderr).toContain("Non-fatal note");
  });

  it("generates bare /_t3flare/mcp URLs with no elicitation_mode query parameter", () => {
    const snippets = buildMcpSnippets("t3.example.com");
    expect(snippets.url).toBe("https://t3.example.com/_t3flare/mcp");
    expect(snippets.claudeCode).toBe(
      "claude mcp add --transport http t3flare-settings https://t3.example.com/_t3flare/mcp",
    );
    expect(snippets.claudeCode).not.toContain("elicitation_mode");
    expect(snippets.codexToml).toContain('url = "https://t3.example.com/_t3flare/mcp"');
    expect(snippets.t3Code).toContain('"url": "https://t3.example.com/_t3flare/mcp"');
  });
});
