import { describe, expect, it } from "vitest";

import {
  BASE_BUILD_TEXT_CHARACTERS,
  baseBuildRecord,
  STAGED_CLI_UPDATE_OUTPUT_BYTES,
  STAGED_CLI_UPDATE_TEXT_CHARACTERS,
} from "./baseBuild.ts";
import { MAX_SETUP_OUTPUT_KIB } from "./environment.ts";
import { DO_VALUE_BYTES } from "./storedValue.ts";
import { MAX_VARIABLES_BYTES } from "./variables.ts";

const AT = Date.parse("2026-11-22T10:00:00.000Z");
const KEY = "a".repeat(64);

describe("baseBuildRecord DO_VALUE_BYTES invariants", () => {
  it("caps text fields and setup output so a worst-case build record always fits one DO value", () => {
    const record = (length: number) => ({
      key: KEY,
      state: "failed",
      since: AT,
      reason: "r".repeat(length),
      failure: {
        at: AT,
        phase: "running",
        exitCode: 1,
        message: "m".repeat(length),
        output: "o".repeat(MAX_SETUP_OUTPUT_KIB * 1024),
      },
      good: null,
      at: AT,
    });
    const largest = baseBuildRecord(record(BASE_BUILD_TEXT_CHARACTERS));
    expect(largest).toBeDefined();
    expect(2 * JSON.stringify(largest).length).toBeLessThanOrEqual(DO_VALUE_BYTES);
    expect(baseBuildRecord(record(BASE_BUILD_TEXT_CHARACTERS + 1))).toBeUndefined();

    const build = {
      reason: "r".repeat(BASE_BUILD_TEXT_CHARACTERS),
      lastError: "e".repeat(BASE_BUILD_TEXT_CHARACTERS),
      secrets: ["s".repeat(MAX_VARIABLES_BYTES)],
      failure: { message: "m".repeat(BASE_BUILD_TEXT_CHARACTERS), output: "o".repeat(MAX_SETUP_OUTPUT_KIB * 1024) },
    };
    expect(2 * JSON.stringify(build).length + 8 * 1024).toBeLessThanOrEqual(DO_VALUE_BYTES);

    const withStaged = baseBuildRecord({
      ...record(128),
      stagedCliUpdate: {
        updateId: "upd-1",
        cli: "antigravity",
        version: "1.7.0",
        state: "failed",
        since: AT - 5_000,
        reason: "r".repeat(STAGED_CLI_UPDATE_TEXT_CHARACTERS),
        failure: {
          at: AT,
          phase: "running",
          exitCode: 23,
          message: "m".repeat(STAGED_CLI_UPDATE_TEXT_CHARACTERS),
          output: "o".repeat(STAGED_CLI_UPDATE_OUTPUT_BYTES),
        },
        at: AT,
      },
    });
    expect(withStaged?.stagedCliUpdate?.state).toBe("failed");
    expect(2 * JSON.stringify(withStaged).length).toBeLessThanOrEqual(DO_VALUE_BYTES);
    expect(
      baseBuildRecord({
        ...record(128),
        stagedCliUpdate: {
          updateId: "upd-2",
          cli: "codex",
          version: "0.180.0",
          state: "failed",
          since: AT,
          failure: {
            at: AT,
            phase: "running",
            exitCode: 1,
            message: "too big",
            output: "o".repeat(STAGED_CLI_UPDATE_OUTPUT_BYTES + 1),
          },
          at: AT,
        },
      }),
    ).toBeUndefined();
  });
});
