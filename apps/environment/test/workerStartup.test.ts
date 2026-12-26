// @effect-diagnostics nodeBuiltinImport:off
// Worker startup regression test: builds the real Environment Worker bundle into a temp directory and boots it in
// workerd, proving module initialization completes without ScriptStartupError (e.g. uninlined t3 `rawAsset(...)` or
// `__T3CODE_PI_MCP_EXTENSION__` defines falling back to `fs.readFileSync("/bundle/...")` at startup).
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { unstable_startWorker } from "wrangler";

import { buildWorker, COMPATIBILITY, t3EmbeddedAssetDefines } from "../build.ts";

describe("Environment Worker bundle startup", () => {
  it("inlines t3 server raw assets and the Pi MCP extension, and boots in workerd without startup errors", async () => {
    const embedded = t3EmbeddedAssetDefines();
    const serverAssets = JSON.parse(embedded.__T3CODE_SERVER_ASSETS__!) as Record<string, string>;
    expect(serverAssets["persistence/snapshot.raw.cjs"]).toBeTruthy();
    expect(JSON.parse(embedded.__T3CODE_PI_MCP_EXTENSION__!)).toBeTypeOf("string");

    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3flare-worker-startup-"));
    const outDir = path.join(workDir, "worker");
    try {
      const report = await buildWorker({ track: "stable", quiet: true, write: true, outDir });
      expect(report.buildShims.defines).toContain("__T3CODE_SERVER_ASSETS__");
      expect(report.buildShims.defines).toContain("__T3CODE_PI_MCP_EXTENSION__");

      const worker = await unstable_startWorker({
        name: "t3flare-environment-startup-test",
        entrypoint: path.join(outDir, "worker.js"),
        bundle: false,
        compatibilityDate: COMPATIBILITY.date,
        compatibilityFlags: COMPATIBILITY.flags,
        dev: { server: { port: 0 }, inspector: false, persist: path.join(workDir, "persist") },
        bindings: {
          ENVIRONMENT: { type: "durable_object_namespace", class_name: "EnvironmentDO" },
        },
      });
      try {
        await worker.ready;
        const response = await worker.fetch("http://localhost/_t3flare/health");
        expect(response.status).toBe(404);
      } finally {
        await worker.dispose();
      }
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }, 90_000);
});
