// T3F-10: Environment settings reads are memoized per KvStorage instance and invalidated synchronously on save,
// keeping repeated idle/preview-port checks to one KV read and one resolveEnvironment() call per revision while
// preventing callers from mutating cached snapshots.
import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    readonly ctx: unknown;
    readonly env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

vi.mock("@t3flare/harness-registry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@t3flare/harness-registry")>();
  return {
    ...actual,
    resolveEnvironment: vi.fn(actual.resolveEnvironment),
  };
});

import { resolveEnvironment, type StoredEnvironment } from "@t3flare/harness-registry";
import { environmentServices } from "../src/agents/bindings.ts";
import { EnvironmentDO } from "../src/environmentDO.ts";
import type { KvStorage } from "../src/harness/keys.ts";
import { ENVIRONMENT_KEY, harnessStore, resolveEnvironmentCached } from "../src/harness/store.ts";
import { nodeSqlStorage } from "./nodeSqlStorage.ts";

const spyKv = (initial?: StoredEnvironment) => {
  const values = new Map<string, unknown>();
  if (initial !== undefined) values.set(ENVIRONMENT_KEY, structuredClone(initial));
  let envGets = 0;
  const kv: KvStorage & {
    delete(key: string): boolean;
    list(): Map<string, unknown>;
  } = {
    get: <T>(key: string): T | undefined => {
      if (key === ENVIRONMENT_KEY) envGets++;
      const value = values.get(key);
      return value === undefined ? undefined : (structuredClone(value) as T);
    },
    put: <T>(key: string, value: T) => {
      values.set(key, structuredClone(value));
    },
    delete: (key: string) => values.delete(key),
    list: () => new Map(values),
  };
  return {
    kv,
    envGets: () => envGets,
    resetEnvGets: () => {
      envGets = 0;
    },
  };
};

describe("Environment settings WeakMap cache", () => {
  it("memoizes loadEnvironment and resolveEnvironmentCached per KvStorage and invalidates synchronously on save", () => {
    const resolveSpy = vi.mocked(resolveEnvironment);
    resolveSpy.mockClear();

    const { kv, envGets } = spyKv({
      revision: 1,
      settings: { idleAfterSeconds: 45, previewPorts: [3000, 8080] },
    });
    const store = harnessStore(kv);

    for (let i = 0; i < 100; i++) {
      const resolved = resolveEnvironmentCached(kv);
      const loaded = harnessStore(kv).loadEnvironment();
      expect(resolved.revision).toBe(1);
      expect(resolved.idleAfterSeconds).toBe(45);
      expect(loaded.revision).toBe(1);
    }
    expect(envGets()).toBe(1);
    expect(resolveSpy).toHaveBeenCalledTimes(1);

    // Synchronous invalidation: the very next read sees revision 2.
    const next: StoredEnvironment = {
      revision: 2,
      settings: { idleAfterSeconds: 90, previewPorts: [4000] },
    };
    store.saveEnvironment(next);

    const updated = resolveEnvironmentCached(kv);
    expect(updated.revision).toBe(2);
    expect(updated.idleAfterSeconds).toBe(90);
    expect(updated.previewPorts).toEqual([4000]);
    expect(envGets()).toBe(2);
    expect(resolveSpy).toHaveBeenCalledTimes(2);

    // Cached snapshots are deeply frozen so callers cannot mutate them.
    expect(() => {
      (updated as { idleAfterSeconds: number }).idleAfterSeconds = 999;
    }).toThrow(TypeError);
    expect(() => {
      (updated.previewPorts as Array<number>).push(5000);
    }).toThrow(TypeError);
    expect(() => {
      (store.loadEnvironment().settings as Record<string, unknown>).idleAfterSeconds = 999;
    }).toThrow(TypeError);

    // A separate KvStorage instance has an independent cache entry.
    const other = spyKv({ revision: 7, settings: { idleAfterSeconds: 120 } });
    expect(resolveEnvironmentCached(other.kv).revision).toBe(7);
    expect(other.envGets()).toBe(1);
    expect(resolveEnvironmentCached(kv).revision).toBe(2);
    expect(envGets()).toBe(2);
  });

  it("shares one cached snapshot across repeated EnvironmentDO #environmentNow and #previewPortsNow calls", () => {
    const resolveSpy = vi.mocked(resolveEnvironment);
    resolveSpy.mockClear();

    const { kv, envGets, resetEnvGets } = spyKv({
      revision: 3,
      settings: { idleAfterSeconds: 60, previewPorts: [3000, 5173] },
    });
    const ctx = {
      storage: { sql: nodeSqlStorage(), kv, transactionSync: <T>(closure: () => T) => closure() },
      waitUntil: () => {},
      exports: {},
    };
    const environment = new EnvironmentDO(ctx as never, { T3FLARE_CREDENTIALS_KEY: "k".repeat(44) } as never);
    environment.ensureInitialized();
    resetEnvGets();
    resolveSpy.mockClear();

    const services = environmentServices();
    const readEnv = services.environment;
    const readPreviewPorts = services.previewPorts;
    expect(readEnv).toBeDefined();
    expect(readPreviewPorts).toBeDefined();
    for (let i = 0; i < 100; i++) {
      expect(readEnv!().idleAfterSeconds).toBe(60);
      expect(readPreviewPorts!()).toEqual([3000, 5173]);
    }
    expect(envGets()).toBe(1);
    expect(resolveSpy).toHaveBeenCalledTimes(1);

    // Saving a new revision invalidates immediately for EnvironmentDO's bindings too.
    harnessStore(kv).saveEnvironment({
      revision: 4,
      settings: { idleAfterSeconds: 120, previewPorts: [4200] },
    });
    expect(readEnv!().revision).toBe(4);
    expect(readEnv!().idleAfterSeconds).toBe(120);
    expect(readPreviewPorts!()).toEqual([4200]);
    expect(envGets()).toBe(2);
    expect(resolveSpy).toHaveBeenCalledTimes(2);
  }, 60_000);
});
