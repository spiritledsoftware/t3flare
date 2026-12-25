// @effect-diagnostics nodeBuiltinImport:off
// Unit tests for `scripts/lib/changedTasks.ts` (file-to-task selection, dependent propagation, and git porcelain parsing).
import * as assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  isFormattableFile,
  parseCheckArgs,
  parsePorcelainZ,
  selectChangedTasks,
  type WorkspacePackage,
} from "./changedTasks.ts";

const pkg = (
  name: string,
  dir: string,
  scripts: ReadonlyArray<string>,
  workspaceDeps: ReadonlyArray<string> = [],
  publicEntryFiles: ReadonlyArray<string> = [`${dir}/package.json`, `${dir}/src/index.ts`],
): WorkspacePackage => ({
  name,
  dir,
  scripts: new Set(scripts),
  workspaceDeps: new Set(workspaceDeps),
  publicEntryFiles: new Set(publicEntryFiles),
});

const WORKSPACE: ReadonlyArray<WorkspacePackage> = [
  pkg("@t3flare/session-protocol", "packages/session-protocol", ["typecheck", "lint", "test"]),
  pkg(
    "@t3flare/models",
    "packages/models",
    ["typecheck", "lint"],
    [],
    ["packages/models/package.json", "packages/models/src/index.ts", "packages/models/src/lists.ts"],
  ),
  pkg(
    "@t3flare/harness-registry",
    "packages/harness-registry",
    ["typecheck", "lint", "test"],
    ["@t3flare/session-protocol"],
  ),
  pkg(
    "@t3flare/agents",
    "apps/agents",
    ["typecheck", "lint", "test"],
    ["@t3flare/models", "@t3flare/harness-registry"],
  ),
  pkg(
    "@t3flare/environment",
    "apps/environment",
    ["typecheck", "lint", "test", "test:node", "test:workerd"],
    ["@t3flare/models", "@t3flare/session-protocol"],
  ),
];

await describe("changedTasks", async () => {
  await it("falls back to check:all when a root config file changes", () => {
    for (const file of ["package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml", "vite.config.ts", "tsconfig.json"]) {
      const plan = selectChangedTasks([file, "scripts/check.ts"], WORKSPACE, "origin/main");
      assert.equal(plan.mode, "full", file);
      assert.deepEqual(plan.tasks, ["check:all"], file);
      assert.deepEqual(plan.skippedTasks, [], file);
    }
  });

  await it("scopes internal package edits to that package alone and skips dependents", () => {
    const plan = selectChangedTasks(["packages/models/src/internal.ts"], WORKSPACE, "origin/main");
    assert.equal(plan.mode, "targeted");
    assert.deepEqual(plan.tasks, ["@t3flare/models#typecheck", "@t3flare/models#lint"]);
    assert.deepEqual(plan.fmtFiles, ["packages/models/src/internal.ts"]);
    assert.ok(plan.skippedTasks.includes("@t3flare/agents#test"));
    assert.ok(plan.skippedTasks.includes("@t3flare/environment#test:node"));
  });

  await it("propagates transitive dependents when a package's public export or package.json changes", () => {
    const plan = selectChangedTasks(["packages/session-protocol/src/index.ts"], WORKSPACE, "origin/main");
    assert.equal(plan.mode, "targeted");
    assert.deepEqual(plan.tasks, [
      "@t3flare/session-protocol#typecheck",
      "@t3flare/session-protocol#lint",
      "@t3flare/session-protocol#test",
      "@t3flare/harness-registry#typecheck",
      "@t3flare/harness-registry#lint",
      "@t3flare/harness-registry#test",
      "@t3flare/agents#typecheck",
      "@t3flare/agents#lint",
      "@t3flare/agents#test",
      "@t3flare/environment#typecheck",
      "@t3flare/environment#lint",
      "@t3flare/environment#test:node",
      "@t3flare/environment#test:workerd",
    ]);
    assert.ok(plan.skippedTasks.includes("@t3flare/models#typecheck"));
  });

  await it("maps scripts, apps/environment patches, and t3code submodule changes to their exact check tasks", () => {
    const scriptsPlan = selectChangedTasks(["scripts/check.ts"], WORKSPACE, "origin/main");
    assert.deepEqual(scriptsPlan.tasks, ["typecheck:scripts", "lint:scripts", "test:scripts"]);

    const genWsPlan = selectChangedTasks(["scripts/gen-workspace.ts"], WORKSPACE, "origin/main");
    assert.deepEqual(genWsPlan.tasks, [
      "check:workspace",
      "check:lock",
      "typecheck:scripts",
      "lint:scripts",
      "test:scripts",
    ]);

    const patchPlan = selectChangedTasks(["apps/environment/patches/01-fix.patch"], WORKSPACE, "origin/main");
    assert.deepEqual(patchPlan.tasks, [
      "check:patches",
      "check:fs",
      "@t3flare/environment#typecheck",
      "@t3flare/environment#lint",
      "@t3flare/environment#test:node",
      "@t3flare/environment#test:workerd",
    ]);

    const t3Plan = selectChangedTasks(["t3code"], WORKSPACE, "origin/main");
    assert.deepEqual(t3Plan.tasks, ["check:patches", "check:fs", "check:workspace", "check:lock"]);
    assert.deepEqual(t3Plan.fmtFiles, []);
  });

  await it("parses git status --porcelain=v1 -uall -z including renames and spaces", () => {
    const raw =
      " M scripts/check.ts\0?? packages/models/src/new file.ts\0R  packages/models/src/b.ts\0packages/models/src/a.ts\0";
    assert.deepEqual(parsePorcelainZ(raw), [
      "scripts/check.ts",
      "packages/models/src/new file.ts",
      "packages/models/src/b.ts",
      "packages/models/src/a.ts",
    ]);
  });

  await it("respects fmt ignorePatterns and parses CLI flags", () => {
    assert.equal(isFormattableFile("t3code/apps/server/src/index.ts"), false);
    assert.equal(isFormattableFile("tools/demo-video/src/index.ts"), false);
    assert.equal(isFormattableFile("package.json"), false);
    assert.equal(isFormattableFile("packages/models/package.json"), true);
    assert.equal(isFormattableFile("apps/environment/test/fixtures/sample.json"), false);
    assert.equal(isFormattableFile("apps/environment/__snapshots__/page.html"), false);

    assert.deepEqual(parseCheckArgs([]), { target: "check:all", changed: false, baseRef: undefined, dryRun: false });
    assert.deepEqual(parseCheckArgs(["check:static"]), {
      target: "check:static",
      changed: false,
      baseRef: undefined,
      dryRun: false,
    });
    assert.deepEqual(parseCheckArgs(["--changed"]), {
      target: "check:all",
      changed: true,
      baseRef: undefined,
      dryRun: false,
    });
    assert.deepEqual(parseCheckArgs(["--changed", "origin/main"]), {
      target: "check:all",
      changed: true,
      baseRef: "origin/main",
      dryRun: false,
    });
    assert.deepEqual(parseCheckArgs(["--changed", "--base", "HEAD~2", "--dry-run"]), {
      target: "check:all",
      changed: true,
      baseRef: "HEAD~2",
      dryRun: true,
    });
    assert.deepEqual(parseCheckArgs(["--changed", "--", "HEAD"]), {
      target: "check:all",
      changed: true,
      baseRef: "HEAD",
      dryRun: false,
    });
  });
});
