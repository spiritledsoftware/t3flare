// Authorization boundary for `tierOf` (free vs asked): ensures agents cannot self-approve widening changes,
// bypass Guards or Settings-server protections, or exploit prototype keys / malformed inputs.
import { describe, expect, it } from "vitest";

import { EMPTY_ENVIRONMENT, type EnvironmentKey, type StoredEnvironment } from "./environment.ts";
import {
  applyChange,
  applyMcpChange,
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

  it("blocks prototype-key exploits and judges the Settings server's own entry by direction (#364)", () => {
    const mcp = (stored: StoredHarness, change: McpTierChange) => tier({ entity: "mcp", stored, change });
    const applied = (change: McpTierChange): StoredHarness => {
      const next = applyMcpChange(EMPTY_HARNESS, change);
      if (!next.ok) throw new Error(next.error);
      return next.harness;
    };

    for (const server of ["constructor", "toString", "__proto__"]) {
      expect(mcp(EMPTY_HARNESS, { op: "server", server, enabled: false })).toBe("asked");
    }
    // A prototype-named tool is a plain key to `ownEntry`, never the object's prototype: judged by direction like any
    // other, widening off a narrowed base asked.
    const narrowed = applied({ op: "server", server: SETTINGS_SERVER, exposure: "hidden" });
    for (const tool of ["toString", "constructor", "__proto__", "hasOwnProperty"]) {
      expect(mcp(narrowed, { op: "server", server: SETTINGS_SERVER, toolExposure: { [tool]: "direct" } })).toBe(
        "asked",
      );
    }

    // The implied entry is on, deferred, read-write, every limit off: narrowing it is free, widening it is asked.
    for (const narrowing of [
      { op: "server", server: SETTINGS_SERVER, enabled: false },
      { op: "server", server: SETTINGS_SERVER, writes: false },
      { op: "server", server: SETTINGS_SERVER, exposure: "codemode" },
      { op: "server", server: SETTINGS_SERVER, toolExposure: { change_environment: "hidden" } },
      { op: "server", server: SETTINGS_SERVER, limits: { askedPerHour: 1 } },
    ] as const) {
      expect(mcp(EMPTY_HARNESS, narrowing)).toBe("free");
    }
    for (const widening of [
      { op: "server", server: SETTINGS_SERVER, elicitationMode: "browser" },
      { op: "server", server: SETTINGS_SERVER, exposure: "deferred" },
      { op: "server", server: SETTINGS_SERVER, toolExposure: { get_settings: "direct" } },
      { op: "server", server: SETTINGS_SERVER, limits: { nope: 1 } },
    ] as const) {
      expect(mcp(narrowed, widening)).toBe("asked");
    }
    // Turned off, switching the Settings server back on widens: only the panel can.
    expect(
      mcp(applied({ op: "server", server: SETTINGS_SERVER, enabled: false }), {
        op: "server",
        server: SETTINGS_SERVER,
        enabled: true,
      }),
    ).toBe("asked");
    // A count limit set (2): lowering it is free; raising it, or turning it off, is asked.
    const limited = applied({ op: "server", server: SETTINGS_SERVER, limits: { askedPerHour: 2 } });
    expect(mcp(limited, { op: "server", server: SETTINGS_SERVER, limits: { askedPerHour: 1 } })).toBe("free");
    for (const raising of [
      { op: "server", server: SETTINGS_SERVER, limits: { askedPerHour: 3 } },
      { op: "server", server: SETTINGS_SERVER, limits: { askedPerHour: 0 } },
    ] as const) {
      expect(mcp(limited, raising)).toBe("asked");
    }
    // Lockout/cooldown limits are tighter when higher (mcp.ts): raising/lengthening is free, lowering/shortening asked.
    // strikeWindowMinutes=0 means strikes within a week (widest/tightest); strikeLockMinutes=0 and
    // declinedRepeatMinutes=0 mean disabled (0 minutes, loosest).
    const windowed = applied({ op: "server", server: SETTINGS_SERVER, limits: { strikeWindowMinutes: 60 } });
    expect(mcp(windowed, { op: "server", server: SETTINGS_SERVER, limits: { strikeWindowMinutes: 120 } })).toBe("free");
    expect(mcp(windowed, { op: "server", server: SETTINGS_SERVER, limits: { strikeWindowMinutes: 0 } })).toBe("free");
    expect(mcp(windowed, { op: "server", server: SETTINGS_SERVER, limits: { strikeWindowMinutes: 30 } })).toBe("asked");
    expect(mcp(EMPTY_HARNESS, { op: "server", server: SETTINGS_SERVER, limits: { strikeWindowMinutes: 60 } })).toBe(
      "asked",
    );

    for (const key of ["strikeLockMinutes", "declinedRepeatMinutes"] as const) {
      expect(mcp(EMPTY_HARNESS, { op: "server", server: SETTINGS_SERVER, limits: { [key]: 60 } })).toBe("free");
      const set = applied({ op: "server", server: SETTINGS_SERVER, limits: { [key]: 60 } });
      expect(mcp(set, { op: "server", server: SETTINGS_SERVER, limits: { [key]: 120 } })).toBe("free");
      expect(mcp(set, { op: "server", server: SETTINGS_SERVER, limits: { [key]: 30 } })).toBe("asked");
      expect(mcp(set, { op: "server", server: SETTINGS_SERVER, limits: { [key]: 0 } })).toBe("asked");
    }
    // A writes-off server made read-only: only the panel turns writes back on.
    expect(
      mcp(applied({ op: "server", server: SETTINGS_SERVER, writes: false }), {
        op: "server",
        server: SETTINGS_SERVER,
        writes: true,
      }),
    ).toBe("asked");
  });

  it("ranks off (0) above finite guardrail limits and requires approval for skill mutations except disable and remove", () => {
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
    expect(tierOf({ entity: "skills", change: { op: "remove", name: "a" } }).tier).toBe("free");

    // Per-agent skill scope (#368): narrowing is free, widening or sideways is asked, identical is unchanged.
    expect(
      tierOf({ entity: "skills", change: { op: "set_agents", name: "a", before: "all", after: ["durable", "claude"] } })
        .tier,
    ).toBe("free");
    // Explicit list of all six still narrows from `"all"` (future agents are excluded).
    expect(
      tierOf({
        entity: "skills",
        change: {
          op: "set_agents",
          name: "a",
          before: "all",
          after: ["durable", "codex", "pi", "claude", "opencode", "antigravity"],
        },
      }).tier,
    ).toBe("free");
    expect(
      tierOf({
        entity: "skills",
        change: { op: "set_agents", name: "a", before: ["durable", "codex", "claude"], after: ["durable", "claude"] },
      }).tier,
    ).toBe("free");
    expect(
      tierOf({ entity: "skills", change: { op: "set_agents", name: "a", before: ["durable"], after: "all" } }).tier,
    ).toBe("asked");
    expect(
      tierOf({
        entity: "skills",
        change: { op: "set_agents", name: "a", before: ["durable"], after: ["durable", "claude"] },
      }).tier,
    ).toBe("asked");
    // Sideways move adds an agent that did not previously see the skill -> asked.
    expect(
      tierOf({ entity: "skills", change: { op: "set_agents", name: "a", before: ["durable"], after: ["codex"] } }).tier,
    ).toBe("asked");
    expect(
      tierOf({ entity: "skills", change: { op: "set_agents", name: "a", before: "all", after: "all" } }).tier,
    ).toBe("unchanged");
    expect(
      tierOf({
        entity: "skills",
        change: { op: "set_agents", name: "a", before: ["durable", "codex"], after: ["codex", "durable"] },
      }).tier,
    ).toBe("unchanged");
    // Malformed empty or blank-ID scope fails closed to asked.
    expect(tierOf({ entity: "skills", change: { op: "set_agents", name: "a", before: "all", after: [] } }).tier).toBe(
      "asked",
    );
    expect(
      tierOf({ entity: "skills", change: { op: "set_agents", name: "a", before: "all", after: ["", "  "] } }).tier,
    ).toBe("asked");
  });

  it("judges the Environment settings' narrowing directions (#364): shrinking and clearing free, widening asked", () => {
    const stored = (settings: Record<string, unknown>): StoredEnvironment => ({
      revision: 1,
      settings: { ...EMPTY_ENVIRONMENT.settings, ...settings } as StoredEnvironment["settings"],
    });
    const environment = (before: Record<string, unknown>, after: Record<string, unknown>) =>
      tier({ entity: "environment", stored: stored(before), change: { settings: after } });

    // The Container size: a smaller one free, a larger one asked, custom judged against the resolved resources.
    expect(environment({}, { containerSize: "standard-1" })).toBe("free");
    expect(environment({ containerSize: "standard-1" }, { containerSize: "standard-3" })).toBe("asked");
    // Equal-RAM/disk presets (`cpu-2` vs `standard-2`): lowering vCPU shrinks (free), raising vCPU widens (asked).
    expect(environment({ containerSize: "cpu-2" }, { containerSize: "standard-2" })).toBe("free");
    expect(environment({ containerSize: "standard-2" }, { containerSize: "cpu-2" })).toBe("asked");
    // Sideways presets (`cpu-1.5` 1.5 vCPU / 4.5 GiB vs `standard-2` 1 vCPU / 6 GiB): asked in both directions.
    expect(environment({ containerSize: "cpu-1.5" }, { containerSize: "standard-2" })).toBe("asked");
    expect(environment({ containerSize: "standard-2" }, { containerSize: "cpu-1.5" })).toBe("asked");
    // High-tier presets (`cpu-8` -> `cpu-6` shrinks, `standard-4` -> `cpu-6` widens).
    expect(environment({ containerSize: "cpu-8" }, { containerSize: "cpu-6" })).toBe("free");
    expect(environment({ containerSize: "standard-4" }, { containerSize: "cpu-6" })).toBe("asked");
    expect(environment({ containerSize: "standard-4" }, { containerSize: "custom", customMemoryMib: 4096 })).toBe(
      "free",
    );
    expect(environment({ customMemoryMib: 4096 }, { customMemoryMib: 8192 })).toBe("asked");
    // Each custom resource within its schema's own minimum (Cloudflare's least): shrinking free, raising asked.
    const customCases: ReadonlyArray<[EnvironmentKey, number, number]> = [
      ["customVcpu", 4, 2],
      ["customMemoryMib", 8192, 4096],
      ["customDiskMb", 8000, 4000],
    ];
    for (const [key, up, down] of customCases) {
      expect(environment({ [key]: up }, { [key]: down })).toBe("free");
      expect(environment({ [key]: down }, { [key]: up })).toBe("asked");
    }

    // Variables: removing some free; adding, changing or reordering asked.
    const two = [
      { name: "A", value: "1", secret: false },
      { name: "B", value: "2", secret: false },
    ];
    expect(environment({ variables: two }, { variables: [two[0]!] })).toBe("free");
    expect(environment({ variables: two }, { variables: [...two, { name: "C", value: "3", secret: false }] })).toBe(
      "asked",
    );
    expect(environment({ variables: two }, { variables: [{ name: "A", value: "9", secret: false }, two[1]!] })).toBe(
      "asked",
    );
    expect(environment({ variables: two }, { variables: [two[1]!, two[0]!] })).toBe("asked");

    // The file settings: cleared free; any other change new text or code, asked.
    for (const key of ["containerSetup", "imageSetup", "globalMiseConfig"]) {
      expect(environment({ [key]: "apt-get update\n" }, { [key]: "" })).toBe("free");
      expect(environment({ [key]: "" }, { [key]: "apt-get update\n" })).toBe("asked");
      expect(environment({ [key]: "apt-get update\n" }, { [key]: "apt-get upgrade\n" })).toBe("asked");
    }

    // builderInBudget disabled (true -> false) and rebuildEveryDays shortened/off (down-free, #364) are free; the reverse is asked.
    expect(environment({ builderInBudget: true }, { builderInBudget: false })).toBe("free");
    expect(environment({ builderInBudget: false }, { builderInBudget: true })).toBe("asked");
    expect(environment({ rebuildEveryDays: 7 }, { rebuildEveryDays: 3 })).toBe("free");
    expect(environment({ rebuildEveryDays: 7 }, { rebuildEveryDays: 0 })).toBe("free");
    expect(environment({ rebuildEveryDays: 3 }, { rebuildEveryDays: 7 })).toBe("asked");
    expect(environment({ rebuildEveryDays: 0 }, { rebuildEveryDays: 7 })).toBe("asked");

    // The Container preview ports stay asked whichever way they move (ADR-0035 §3, kept by #364).
    expect(environment({ previewPorts: [] }, { previewPorts: [3000] })).toBe("asked");
    expect(environment({ previewPorts: [3000] }, { previewPorts: [] })).toBe("asked");
  });
});
