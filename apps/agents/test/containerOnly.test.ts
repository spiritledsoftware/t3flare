// Security boundary for `.gitmodules` submodule paths interpolated into Container shell scripts (`containerOnly.ts`).
// @effect-diagnostics nodeBuiltinImport:off
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { describe, expect, it } from "vitest";

import { containerPatterns, submoduleDirsScript, submodulePaths } from "../src/workspace/containerOnly.ts";
import { REPO_ROOT, WORKSPACE_ROOT } from "../src/workspace/constants.ts";

describe("submoduleDirsScript shell escaping", () => {
  it("escapes single quotes in .gitmodules paths so embedded shell commands cannot execute", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "submodule-escape-"));
    try {
      const marker = path.join(tmp, "pwned");
      const maliciousPath = `vendor/a'; touch ${marker}; echo 'b`;
      const gitmodules = `[submodule "evil"]\n\tpath = ${maliciousPath}\n\turl = https://example.com/evil.git\n`;
      const patterns = containerPatterns([], submodulePaths(gitmodules));
      const script = submoduleDirsScript(patterns);
      expect(script).not.toBe("");

      // Rewrite `/workspace` to the temp dir and run the exact generated shell line in bash.
      const repoDir = path.join(tmp, "repo");
      fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
      const localized = script.replaceAll(REPO_ROOT, repoDir).replaceAll(WORKSPACE_ROOT, tmp);
      const run = spawnSync("bash", ["-c", localized], { encoding: "utf8" });
      expect(run.status).toBe(0);
      expect(fs.existsSync(marker)).toBe(false);
      expect(fs.existsSync(path.join(repoDir, maliciousPath))).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
