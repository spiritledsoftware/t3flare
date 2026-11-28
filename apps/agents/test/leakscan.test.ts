// The Container's credential scanner (step 4a, plan §4.7, review F3) on Node over fixture files: a credential is found
// by prefix, length and hash wherever it sits, a changed file with one is moved out of the synced tree, an unchanged
// one is not read, and nothing like a credential but not one is reported.
// @effect-diagnostics nodeBuiltinImport:off globalDate:off
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  CLI_AUTH_BLOCKED_FILENAMES,
  LEAKSCAN_JS,
  type LeakScanAnswer,
  type LeakScanInput,
  patternOf,
} from "@t3flare/sandbox-image/leakscan";
import { describe, expect, it } from "vitest";

const KEY = "cms_live_9f8e7d6c5b4a39281706f5e4d3c2b1a0ZZ";
const GH = "ghs_abcdefghijklmnopqrstuvwxyz0123456789";

const scan = (input: LeakScanInput): LeakScanAnswer => {
  const result = spawnSync(process.execPath, ["-e", LEAKSCAN_JS, JSON.stringify(input)], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr);
  return JSON.parse(result.stdout) as LeakScanAnswer;
};

describe("the leak scanner", () => {
  it("finds each credential wherever it sits, quarantines changed files, and skips unchanged ones", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "leakscan-"));
    const synced = path.join(root, "workspace");
    fs.mkdirSync(path.join(synced, "sessions"), { recursive: true });
    fs.mkdirSync(path.join(synced, "node_modules"), { recursive: true });
    fs.writeFileSync(path.join(synced, "sessions", "rollout.jsonl"), `{"type":"tool","output":"key=${KEY}\\n"}\n`);
    fs.writeFileSync(
      path.join(synced, "sessions", "near-miss.jsonl"),
      `${KEY.slice(0, -1)}X ghs_short ${KEY.slice(0, 20)}\n`,
    );
    fs.writeFileSync(path.join(synced, "token.txt"), `x${GH}y`);
    fs.writeFileSync(path.join(synced, "node_modules", "skipped.js"), KEY);
    const old = path.join(synced, "old.txt");
    fs.writeFileSync(old, KEY);
    const before = Date.now() - 1000;
    fs.utimesSync(old, new Date(before - 60_000), new Date(before - 60_000));
    const patterns = [await patternOf("model-key", KEY), await patternOf("github-token", GH)];
    expect(JSON.stringify(patterns)).not.toContain(KEY.slice(4));
    const answer = scan({
      patterns,
      roots: [synced],
      since: before,
      quarantine: path.join(root, "quarantine"),
      skip: ["node_modules"],
    });
    expect(
      answer.hits
        .map((hit) => [hit.name, path.relative(synced, hit.path)])
        .toSorted((a, b) => a.join().localeCompare(b.join())),
    ).toEqual([
      ["github-token", "token.txt"],
      ["model-key", "sessions/rollout.jsonl"],
    ]);
    expect(fs.existsSync(path.join(synced, "sessions", "rollout.jsonl"))).toBe(false);
    expect(fs.readdirSync(path.join(root, "quarantine"))).toHaveLength(2);
    expect(fs.existsSync(old)).toBe(true);
    const full = scan({ patterns, roots: [synced], since: 0 });
    expect(full.hits.map((hit) => path.relative(synced, hit.path)).toSorted((a, b) => a.localeCompare(b))).toEqual([
      "node_modules/skipped.js",
      "old.txt",
    ]);
  });

  it("scans a file of any size, finding a credential across two chunks and one past 64 MiB (SPI-1368)", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "leakscan-big-"));
    const file = path.join(root, "big.bin");
    const size = 72 * 1024 * 1024;
    const content = Buffer.alloc(size, 0x2e);
    // Straddles the scanner's first 8 MiB chunk boundary; the other sits past 64 MiB.
    content.write(KEY, 8 * 1024 * 1024 - 10, "latin1");
    content.write(GH, size - GH.length - 1, "latin1");
    fs.writeFileSync(file, content);
    const patterns = [await patternOf("model-key", KEY), await patternOf("github-token", GH)];
    const answer = scan({ patterns, roots: [root], since: 0 });
    expect(answer.hits.map((hit) => hit.name).toSorted()).toEqual(["github-token", "model-key"]);
    expect(answer.bytes).toBe(size);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("blocks and quarantines known CLI auth filenames even when patterns is empty (ADR-0051, SPI-1461)", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "leakscan-auth-"));
    const synced = path.join(root, "workspace");
    const quarantine = path.join(root, "quarantine");
    try {
      fs.mkdirSync(path.join(synced, ".gemini"), { recursive: true });
      fs.mkdirSync(path.join(synced, ".claude"), { recursive: true });
      fs.mkdirSync(path.join(synced, ".config", "antigravity"), { recursive: true });
      fs.writeFileSync(path.join(synced, ".gemini", "oauth_creds.json"), '{"access_token":"opaque"}');
      fs.writeFileSync(path.join(synced, ".gemini", "google_accounts.json"), '{"active":"user@example.com"}');
      fs.writeFileSync(path.join(synced, ".gemini", "antigravity-oauth-token"), '{"access_token":"agy"}');
      fs.writeFileSync(path.join(synced, ".config", "antigravity", "plugin-secrets.json"), '{"secret":"s"}');
      fs.writeFileSync(path.join(synced, ".claude", ".credentials.json"), '{"claudeAiOauth":{}}');
      fs.writeFileSync(path.join(synced, ".claude", ".claude.json"), '{"oauthAccount":{}}');
      fs.writeFileSync(path.join(synced, "README.md"), "# ordinary repo file\n");

      const answer = scan({
        patterns: [],
        roots: [synced],
        since: 0,
        quarantine,
        blockedFilenames: CLI_AUTH_BLOCKED_FILENAMES,
      });

      expect(answer.hits.map((hit) => hit.name).toSorted()).toEqual([
        "cli-auth-file:.claude.json",
        "cli-auth-file:.credentials.json",
        "cli-auth-file:antigravity-oauth-token",
        "cli-auth-file:google_accounts.json",
        "cli-auth-file:oauth_creds.json",
        "cli-auth-file:plugin-secrets.json",
      ]);
      expect(fs.existsSync(path.join(synced, ".gemini", "oauth_creds.json"))).toBe(false);
      expect(fs.existsSync(path.join(synced, ".gemini", "google_accounts.json"))).toBe(false);
      expect(fs.existsSync(path.join(synced, ".gemini", "antigravity-oauth-token"))).toBe(false);
      expect(fs.existsSync(path.join(synced, ".config", "antigravity", "plugin-secrets.json"))).toBe(false);
      expect(fs.existsSync(path.join(synced, ".claude", ".credentials.json"))).toBe(false);
      expect(fs.existsSync(path.join(synced, ".claude", ".claude.json"))).toBe(false);
      expect(fs.existsSync(path.join(synced, "README.md"))).toBe(true);
      expect(fs.readdirSync(quarantine)).toHaveLength(6);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
