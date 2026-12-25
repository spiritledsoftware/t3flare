// Builder image-watch idle suppression: verifies `BaseBuild` neither writes `BUILDER_KEYS.watch` nor schedules
// 30 s image-watch alarms when `nothingToBuild` is true or no Workspace image is present, clears stale watches on
// alarm/transition, and still arms the watch when build inputs are configured with an image.
import { resolveEnvironment } from "@t3flare/harness-registry";
import { describe, expect, it } from "vitest";

import {
  BaseBuild,
  BUILDER_KEYS,
  IMAGE_WATCH_MS,
  IMAGE_WATCH_POLL_MS,
  type BuilderContainer,
} from "../src/workspace/baseBuild.ts";

const IMAGE = "registry/workspace@sha256:1111";

const makeWatchHarness = (options: { imageSetup?: string; globalMiseConfig?: string; image?: string | undefined }) => {
  const kv = new Map<string, unknown>();
  let nowMs = 1_000_000;
  let running = false;
  let watchWrites = 0;
  const scheduledAlarms: Array<number> = [];
  let currentImage: string | undefined = "image" in options ? options.image : IMAGE;
  let settings = resolveEnvironment({
    revision: 1,
    settings: {
      imageSetup: options.imageSetup ?? "",
      globalMiseConfig: options.globalMiseConfig ?? "",
    },
  });

  const container: BuilderContainer = {
    running: () => running,
    start: () => void (running = true),
    exec: async (argv) => {
      if (argv[0] === "true") return { exitCode: 0, stdout: "" };
      const script = argv[2] ?? "";
      if (script.includes("setsid")) return { exitCode: 0, stdout: "launched\n" };
      if (script.includes("/exit")) return { exitCode: 0, stdout: "0\n" };
      if (script.includes("/stage")) return { exitCode: 0, stdout: "image-setup\n" };
      if (script.includes("computerd")) return { exitCode: 0, stdout: "" };
      return { exitCode: 0, stdout: "" };
    },
    snapshot: async () => ({ id: "snap-1", size: 100 }),
    monitor: () => new Promise(() => {}),
    destroy: async () => void (running = false),
  };

  let randCounter = 1;
  const builder = new BaseBuild(
    {
      container,
      storage: {
        get: <T>(key: string) => kv.get(key) as T | undefined,
        put: <T>(key: string, value: T) => {
          if (key === BUILDER_KEYS.watch) watchWrites += 1;
          kv.set(key, structuredClone(value));
        },
        delete: (key: string) => void kv.delete(key),
      },
      inputs: async () => ({ settings, image: currentImage as string }),
      image: () => currentImage,
      setAlarm: async (at) => {
        scheduledAlarms.push(at);
      },
      waitUntil: () => undefined,
      report: () => undefined,
      lease: { acquire: async () => ({ ok: true }), release: async () => undefined },
      now: () => nowMs,
      random: (n) => new Uint8Array(n).fill(randCounter++),
    },
    { commandEnv: {} },
  );

  /** Runs every scheduled alarm until none are queued (or `maxTicks` is reached). */
  const drainAlarms = async (maxTicks = 30): Promise<number> => {
    let fired = 0;
    let cursor = 0;
    while (cursor < scheduledAlarms.length && fired < maxTicks) {
      const nextAt = scheduledAlarms[cursor++]!;
      nowMs = Math.max(nowMs, nextAt);
      fired += 1;
      await builder.alarm();
    }
    return fired;
  };

  return {
    builder,
    kv,
    scheduledAlarms,
    get watchWrites() {
      return watchWrites;
    },
    setSettings: (next: typeof settings) => void (settings = next),
    setImage: (next: string | undefined) => void (currentImage = next),
    now: () => nowMs,
    drainAlarms,
  };
};

describe("BaseBuild image watch when idle", () => {
  it("writes no watch key and schedules 0 alarms on boot poke when nothingToBuild is true", async () => {
    const h = makeWatchHarness({});
    const record = await h.builder.poke("the Environment booted");

    expect(record.state).toBe("none");
    expect(record.nothingToBuild).toBe(true);
    expect(h.watchWrites).toBe(0);
    expect(h.kv.get(BUILDER_KEYS.watch)).toBeUndefined();
    expect(h.scheduledAlarms).toEqual([]);
    expect(await h.drainAlarms()).toBe(0);
  });

  it("writes no watch key and schedules 0 alarms when inputs.image is undefined", async () => {
    const h = makeWatchHarness({ imageSetup: "echo hello", image: undefined });
    await h.builder.poke("the Environment booted");

    expect(h.watchWrites).toBe(0);
    expect(h.kv.get(BUILDER_KEYS.watch)).toBeUndefined();
    expect(h.scheduledAlarms).toEqual([]);
    expect(await h.drainAlarms()).toBe(0);
  });

  it("drops a pre-existing watch on alarm when current.nothingToBuild is true or watch.image is undefined", async () => {
    const h = makeWatchHarness({});
    await h.builder.poke("the Environment booted");
    // Simulate a watch key left over from before the fix.
    h.kv.set(BUILDER_KEYS.watch, { until: h.now() + IMAGE_WATCH_MS, image: IMAGE });
    await h.builder.alarm();

    expect(h.kv.get(BUILDER_KEYS.watch)).toBeUndefined();
    expect(h.scheduledAlarms).toEqual([]);

    // Also drop a watch whose stored image is undefined even if current has something to build.
    h.kv.set(BUILDER_KEYS.current, {
      key: "k",
      nothingToBuild: false,
      rebuildEveryDays: 0,
      at: h.now(),
    });
    h.kv.set(BUILDER_KEYS.watch, { until: h.now() + IMAGE_WATCH_MS, image: undefined });
    await h.builder.alarm();

    expect(h.kv.get(BUILDER_KEYS.watch)).toBeUndefined();
    expect(h.scheduledAlarms).toEqual([]);
  });

  it("arms watch and schedules alarms when imageSetup is configured with an image, and clears watch when reset to empty", async () => {
    const h = makeWatchHarness({});
    await h.builder.poke("the Environment booted");
    expect(h.kv.get(BUILDER_KEYS.watch)).toBeUndefined();
    expect(h.scheduledAlarms).toEqual([]);

    // Owner saves non-empty Image setup -> EnvironmentDO calls pokeBuilder -> watch is armed and build starts.
    h.setSettings(resolveEnvironment({ revision: 2, settings: { imageSetup: "echo setup" } }));
    const building = await h.builder.poke("the Image setup changed");

    expect(building.state).toBe("building");
    expect(h.watchWrites).toBe(1);
    expect(h.kv.get(BUILDER_KEYS.watch)).toEqual({
      until: h.now() + IMAGE_WATCH_MS,
      image: IMAGE,
    });
    expect(h.scheduledAlarms.length).toBeGreaterThan(0);

    // Owner clears Image setup back to empty -> poke cancels build, deletes watch, and schedules no watch poll.
    const alarmsBeforeClear = h.scheduledAlarms.length;
    h.setSettings(resolveEnvironment({ revision: 3, settings: { imageSetup: "" } }));
    const cleared = await h.builder.poke("the Image setup changed");

    expect(cleared.state).toBe("none");
    expect(cleared.nothingToBuild).toBe(true);
    expect(h.kv.get(BUILDER_KEYS.watch)).toBeUndefined();
    expect(h.scheduledAlarms.length).toBe(alarmsBeforeClear);
    expect(h.scheduledAlarms.at(-1)).not.toBe(h.now() + IMAGE_WATCH_POLL_MS);
  });
});
