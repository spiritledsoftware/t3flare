import { describe, expect, it } from "vitest";

import {
  applyEnvironmentChange,
  CONTAINER_SIZES,
  containerInstance,
  EMPTY_ENVIRONMENT,
  MAX_PREVIEW_PORTS,
  MAX_TIMED_SECONDS,
  OFF_DEADLINE_MS,
  RESERVED_CONTAINER_PORT_USES,
  resolveEnvironment,
  TEXT_GENERATION_MARGIN_MS,
} from "./environment.ts";
import { fitPorts } from "./fields.ts";
import { DO_VALUE_BYTES, storedBytes } from "./storedValue.ts";

describe("Environment storage, timer, and port security bounds", () => {
  it("resolves custom cpu-* presets to resource objects, named standard-* types to names, and orders presets by memory", () => {
    const entries = Object.entries(CONTAINER_SIZES);
    for (let i = 1; i < entries.length; i++) {
      expect(entries[i]![1].resources.memoryMib).toBeGreaterThanOrEqual(entries[i - 1]![1].resources.memoryMib);
    }
    for (const [name, entry] of entries) {
      const instance = containerInstance(name as keyof typeof CONTAINER_SIZES);
      if (entry.custom) expect(instance).toEqual(entry.resources);
      else expect(instance).toBe(name);
    }
  });
  it("refuses a change whose combined settings exceed one Durable Object value", () => {
    const big = "x".repeat(1_000_000);
    const first = applyEnvironmentChange(EMPTY_ENVIRONMENT, { settings: { imageSetup: big, containerSetup: big } });
    if (!first.ok) throw new Error(first.error);
    expect(storedBytes(first.environment)).toBeLessThanOrEqual(DO_VALUE_BYTES);
    expect(applyEnvironmentChange(first.environment, { settings: { globalMiseConfig: big } })).toMatchObject({
      ok: false,
    });
  });

  it("keeps maximum timer bounds under a 32-bit JS timer (2^31 - 1 ms)", () => {
    expect(OFF_DEADLINE_MS).toBeLessThan(2 ** 31 - 1);
    expect(MAX_TIMED_SECONDS * 1000 + TEXT_GENERATION_MARGIN_MS).toBeLessThan(2 ** 31 - 1);
  });

  it("refuses and strips reserved internal Container ports (8080, 17781)", () => {
    expect(applyEnvironmentChange(EMPTY_ENVIRONMENT, { settings: { previewPorts: "3000, 8080" } })).toMatchObject({
      ok: false,
    });
    expect(applyEnvironmentChange(EMPTY_ENVIRONMENT, { settings: { previewPorts: "17781" } })).toMatchObject({
      ok: false,
    });
    expect(
      resolveEnvironment({ revision: 1, settings: { previewPorts: [4200, 8080, 17_781, 0, "x"] } }).previewPorts,
    ).toEqual([4200]);
    expect(fitPorts([4200, 8080, 4200, 17_781], MAX_PREVIEW_PORTS, RESERVED_CONTAINER_PORT_USES)).toEqual({
      ports: [4200],
      dropped: [8080, 17_781],
    });
  });
});
