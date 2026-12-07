// Upstream pin on @cloudflare/computer's container backend storage key for the Container runtime id.
// @effect-diagnostics nodeBuiltinImport:off
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { COMPUTER_RUNTIME_KEY } from "../src/workspace/containerStepsGate.ts";

describe("computer runtime storage key pin", () => {
  it("matches @cloudflare/computer's STORAGE_KEY and { id } shape", () => {
    const code = readFileSync(
      `${import.meta.dirname}/../node_modules/@cloudflare/computer/dist/backends/container/index.js`,
      "utf8",
    );
    expect(code).toContain(`const STORAGE_KEY = "${COMPUTER_RUNTIME_KEY}";`);
    expect(code).toMatch(/STORAGE_KEY[\s\S]{0,800}\{\s*id\b/);
  });
});
