// Authorization boundary for `tierOf` (free vs asked): ensures agents cannot self-approve widening changes,
// bypass Guards or Settings-server protections, or exploit prototype keys / malformed inputs.
import { describe, expect, it } from "vitest";

import { EMPTY_ENVIRONMENT, type EnvironmentKey, type StoredEnvironment } from "./environment.ts";
import {
  applyChange,
  applyToolsChange,
  EMPTY_HARNESS,
  EXTENSIONS,
  SETTINGS_SERVER,
  type StoredHarness,
  type ToolsChange,
} from "./index.ts";
import { type McpTierChange, tierOf } from "./tiers.ts";

const withExtension = (extension: string, enabled?: boolean, settings?: Record<string, unknown>): StoredHarness => {
  const applied = applyChange(EMPTY_HARNESS, {
    extension,
    ...(enabled === undefined ? {} : { enabled }),
    ...(settings === undefined ? {} : { settings }),
  });
  if (!applied.ok) throw new Error(applied.error);
  return applied.harness;
};

const tier = (input: Parameters<typeof tierOf>[0]) => tierOf(input).tier;

describe("tierOf fail-closed authorization boundaries", () => {
  it("protects Guards, fails closed on unknown/non-boolean inputs, and asks when widening tools or hiding codemode/tool_search", () => {
    expect(EXTENSIONS.filter((entry) => entry.guard === true).map((entry) => entry.id)).toEqual([
      "guardian",
      "permissions",
    ]);
    expect(
      tier({
        entity: "extension",
        stored: withExtension("guardian", true),
        change: { extension: "guardian", enabled: false },
      }),
    ).toBe("asked");
    expect(
      tier({
        entity: "extension",
        stored: EMPTY_HARNESS,
        change: { extension: "guardian", settings: { reviewTimeoutSeconds: 30 } },
      }),
    ).toBe("asked");
    expect(tier({ entity: "extension", stored: EMPTY_HARNESS, change: { extension: "nope", enabled: false } })).toBe(
      "asked",
    );
    const off = withExtension("advisor", false);
    for (const enabled of [null, "false", 0]) {
      expect(
        tier({
          entity: "extension",
          stored: off,
          change: { extension: "advisor", enabled: enabled as unknown as boolean },
        }),
      ).toBe("asked");
    }

    const withTools = (change: ToolsChange): StoredHarness => {
      const applied = applyToolsChange(EMPTY_HARNESS, change);
      if (!applied.ok) throw new Error(applied.error);
      return applied.harness;
    };
    expect(tier({ entity: "tools", stored: EMPTY_HARNESS, change: { tools: { codemode: "hidden" } } })).toBe("asked");
    expect(tier({ entity: "tools", stored: EMPTY_HARNESS, change: { tools: { tool_search: "hidden" } } })).toBe(
      "asked",
    );
    expect(
      tier({
        entity: "tools",
        stored: withTools({ t3: { exposure: "hidden", tools: { t3_x: "hidden" } } }),
        change: { t3: { tools: { t3_x: null } } },
        asksForDirect: () => undefined,
      }),
    ).toBe("asked");
  });

  it("blocks prototype-key exploits and every Settings-server mutation", () => {
    const mcp = (stored: StoredHarness, change: McpTierChange) => tier({ entity: "mcp", stored, change });

    for (const server of ["constructor", "toString", "__proto__"]) {
      expect(mcp(EMPTY_HARNESS, { op: "server", server, enabled: false })).toBe("asked");
    }
    for (const tool of ["toString", "constructor", "__proto__", "hasOwnProperty"]) {
      expect(
        mcp(EMPTY_HARNESS, {
          op: "server",
          server: SETTINGS_SERVER,
          toolExposure: { [tool]: "direct" },
        }),
      ).toBe("asked");
    }

    for (const change of [
      { op: "server", server: SETTINGS_SERVER, enabled: false },
      { op: "server", server: SETTINGS_SERVER, writes: false },
      { op: "server", server: SETTINGS_SERVER, elicitationMode: "browser" },
      { op: "server", server: SETTINGS_SERVER, limits: { askedPerHour: 1 } },
    ] as const) {
      expect(mcp(EMPTY_HARNESS, change)).toBe("asked");
    }
  });

  it("ranks off (0) above finite guardrail limits and requires approval for skill mutations except disable", () => {
    const stored = (key: EnvironmentKey, value: unknown): StoredEnvironment => ({
      revision: 1,
      settings: { ...EMPTY_ENVIRONMENT.settings, [key]: value as never },
    });
    expect(
      tier({
        entity: "environment",
        stored: stored("containerBudget", 3),
        change: { settings: { containerBudget: 0 } },
      }),
    ).toBe("asked");
    expect(tier({ entity: "environment", stored: EMPTY_ENVIRONMENT, change: { settings: { nope: 1 } } })).toBe("asked");

    expect(tierOf({ entity: "skills", change: { op: "install" } })).toMatchObject({
      tier: "asked",
      needsPage: "skills",
    });
    expect(tierOf({ entity: "skills", change: { op: "enable", name: "a", enabled: true } }).tier).toBe("asked");
    expect(tierOf({ entity: "skills", change: { op: "enable", name: "a", enabled: false } }).tier).toBe("free");
    expect(tierOf({ entity: "skills", change: { op: "remove", name: "a" } }).tier).toBe("asked");
  });
});
