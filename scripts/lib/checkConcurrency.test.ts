// @effect-diagnostics nodeBuiltinImport:off
// Unit tests for `scripts/lib/checkConcurrency.ts`.
import * as assert from "node:assert/strict";
import { describe, it } from "node:test";

import { MAX_CONCURRENCY_LIMIT, MIN_CONCURRENCY_LIMIT, resolveConcurrencyLimit } from "./checkConcurrency.ts";

await describe("resolveConcurrencyLimit", async () => {
  await it("clamps available parallelism to [2, 16] and guards non-finite or non-positive values", () => {
    assert.equal(resolveConcurrencyLimit(4), 4);
    assert.equal(resolveConcurrencyLimit(1), MIN_CONCURRENCY_LIMIT);
    assert.equal(resolveConcurrencyLimit(16), MAX_CONCURRENCY_LIMIT);
    assert.equal(resolveConcurrencyLimit(32), MAX_CONCURRENCY_LIMIT);
    assert.equal(resolveConcurrencyLimit(0), MIN_CONCURRENCY_LIMIT);
    assert.equal(resolveConcurrencyLimit(-4), MIN_CONCURRENCY_LIMIT);
    assert.equal(resolveConcurrencyLimit(Number.NaN), MIN_CONCURRENCY_LIMIT);
    assert.equal(resolveConcurrencyLimit(Number.POSITIVE_INFINITY), MIN_CONCURRENCY_LIMIT);
  });

  await it("honors positive integer CHECK_CONCURRENCY overrides", () => {
    assert.equal(resolveConcurrencyLimit(4, "1"), 1);
    assert.equal(resolveConcurrencyLimit(4, "8"), 8);
    assert.equal(resolveConcurrencyLimit(4, " 24 "), 24);
  });

  await it("falls back to CPU-based concurrency on empty or invalid CHECK_CONCURRENCY values", () => {
    for (const invalid of ["", "   ", "0", "-1", "-8", "abc", "2.5", "4px", "1e2"]) {
      assert.equal(resolveConcurrencyLimit(4, invalid), 4, `expected fallback for ${JSON.stringify(invalid)}`);
    }
  });
});
