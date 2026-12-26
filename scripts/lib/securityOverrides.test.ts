// @effect-diagnostics nodeBuiltinImport:off
// Unit tests for SECURITY_OVERRIDES activation, edge-pin filtering, and verify-lock allowance in `scripts/lockGraph.ts`.
import * as assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  activeSecurityOverrides,
  filterT3EdgePins,
  securityOverrideAllowance,
  type SecurityOverride,
} from "../lockGraph.ts";

const SAMPLE_OVERRIDES: ReadonlyArray<SecurityOverride> = [
  { name: "cross-spawn", from: ["7.0.6"], to: "7.1.2", why: "CVE test" },
  { name: "dompurify", from: ["3.4.17"], to: "3.5.2", why: "CVE test" },
];

await describe("SECURITY_OVERRIDES", async () => {
  await it("activates only when t3's closure contains a declared from version and never downgrades past it", () => {
    // Matches both snapshot keys with peer suffixes and bare keys.
    const active = activeSecurityOverrides(
      ["cross-spawn@7.0.6(peer@1.0.0)", "dompurify@3.6.0", "other@1.0.0"],
      SAMPLE_OVERRIDES,
    );
    assert.deepEqual(
      active.map((entry) => entry.name),
      ["cross-spawn"],
    );

    // Once upstream moves past `from`, the override deactivates automatically.
    const none = activeSecurityOverrides(["cross-spawn@7.1.2", "dompurify@3.5.2"], SAMPLE_OVERRIDES);
    assert.deepEqual(none, []);
  });

  await it("suppresses T3_EDGE_PINS targeting an actively overridden package while keeping other pins", () => {
    const active = activeSecurityOverrides(["cross-spawn@7.0.6"], SAMPLE_OVERRIDES);
    const pins = {
      "@modelcontextprotocol/sdk@1.32.2>cross-spawn": "7.0.6",
      "@opencode-ai/sdk@1.15.13>cross-spawn": "7.0.6",
      "some-pkg@1.0.0>dompurify": "3.4.17",
      "some-pkg@1.0.0>already-in-ws": "2.0.0",
      "other-pkg@1.0.0>unrelated": "1.2.3",
    };
    const filtered = filterT3EdgePins(pins, { "some-pkg@1.0.0>already-in-ws": "2.1.0" }, active);
    assert.deepEqual(filtered, {
      "other-pkg@1.0.0>unrelated": "1.2.3",
      "some-pkg@1.0.0>dompurify": "3.4.17",
    });
  });

  await it("permits only the exact declared (from -> to) swap in verify-lock and rejects arbitrary drift", () => {
    const theirsRequired = new Set(["dompurify@3.4.17", "react@19.0.0"]);

    // Exact declared swap is permitted.
    const exact = securityOverrideAllowance(
      theirsRequired,
      new Set(["dompurify@3.5.2", "react@19.0.0"]),
      SAMPLE_OVERRIDES,
    );
    assert.deepEqual([...exact.allowedMissing], ["dompurify@3.4.17"]);
    assert.deepEqual([...exact.allowedExtra], ["dompurify@3.5.2"]);
    assert.deepEqual(exact.remainingVulnerable, []);

    // Vulnerable `from` version surviving alongside `to` is rejected (no allowance granted, reported as remaining).
    const bothInstalled = securityOverrideAllowance(
      new Set(["cross-spawn@7.0.6", "cross-spawn@7.1.2", "dompurify@3.4.17"]),
      new Set(["cross-spawn@7.0.6", "cross-spawn@7.1.2", "dompurify@3.4.17", "dompurify@3.5.2"]),
      SAMPLE_OVERRIDES,
    );
    assert.deepEqual([...bothInstalled.allowedMissing], []);
    assert.deepEqual([...bothInstalled.allowedExtra], []);
    assert.deepEqual(bothInstalled.remainingVulnerable, ["cross-spawn@7.0.6", "dompurify@3.4.17"]);

    // Arbitrary version resolution is rejected (neither missing nor extra allowed).
    const wrongVersion = securityOverrideAllowance(
      theirsRequired,
      new Set(["dompurify@3.9.9", "react@19.0.0"]),
      SAMPLE_OVERRIDES,
    );
    assert.deepEqual([...wrongVersion.allowedMissing], []);
    assert.deepEqual([...wrongVersion.allowedExtra], []);

    // Dropping the package completely without resolving to `to` is rejected.
    const dropped = securityOverrideAllowance(theirsRequired, new Set(["react@19.0.0"]), SAMPLE_OVERRIDES);
    assert.deepEqual([...dropped.allowedMissing], []);
    assert.deepEqual([...dropped.allowedExtra], []);

    // An importer that does not contain `from` cannot gain `to` for free.
    const inactiveImporter = securityOverrideAllowance(
      new Set(["react@19.0.0"]),
      new Set(["dompurify@3.5.2", "react@19.0.0"]),
      SAMPLE_OVERRIDES,
    );
    assert.deepEqual([...inactiveImporter.allowedMissing], []);
    assert.deepEqual([...inactiveImporter.allowedExtra], []);

    // Unrelated drift alongside a valid swap is still not allowed.
    const withUnrelated = securityOverrideAllowance(
      theirsRequired,
      new Set(["dompurify@3.5.2", "react@19.0.0", "evil@1.0.0"]),
      SAMPLE_OVERRIDES,
    );
    assert.equal(withUnrelated.allowedExtra.has("evil@1.0.0"), false);
  });
});
