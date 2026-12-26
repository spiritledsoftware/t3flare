// Truthful capabilities & managed policy: upstream ExecutionEnvironmentCapabilities contract check,
// fail-closed stripping of unclassified/update capabilities, and ManagedPolicy lock enforcement.
import { ExecutionEnvironmentCapabilities } from "@t3tools/contracts/environment";
import { DEFAULT_SERVER_SETTINGS, globalIdleCompaction } from "@t3tools/contracts/settings";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as ManagedPolicy from "t3/src/policy/ManagedPolicy.ts";
import { describe, expect, it } from "vitest";

import { CAPABILITIES, cloudCapabilities, unclassifiedCapabilities } from "../src/t3/capabilities.ts";
import { layerManagedPolicy } from "../src/t3/managedPolicy.ts";

describe("capabilities contract with upstream t3", () => {
  it("classifies only fields present on ExecutionEnvironmentCapabilities and strips unknown flags fail-closed", () => {
    const fields = Object.keys(ExecutionEnvironmentCapabilities.fields);
    const stale = Object.keys(CAPABILITIES).filter((key) => !fields.includes(key));
    expect(stale, "t3 no longer has these; remove them from apps/environment/src/t3/capabilities.ts").toEqual([]);

    expect(
      unclassifiedCapabilities(["repositoryIdentity", "accessTokenRenewal", "sessionKeyPairing", "someNewFlag"]),
    ).toEqual(["someNewFlag"]);
    expect(
      cloudCapabilities({
        repositoryIdentity: true,
        accessTokenRenewal: true,
        sessionKeyPairing: true,
        someNewFlag: true,
      } as unknown as ExecutionEnvironmentCapabilities),
    ).toEqual({ repositoryIdentity: true, accessTokenRenewal: true });
  });

  it("advertises serverSelfUpdate only when configured and always strips t3's own update machinery", () => {
    const fromT3 = {
      repositoryIdentity: true,
      serverSelfUpdate: "boot-service",
      serverSelfUpdateProgress: true,
      serverUpdateStaging: true,
      serverUpdateThreadContinuation: true,
      serverInstallation: true,
      npmReleaseLookup: true,
      desktopAppUpdate: true,
    } as unknown as ExecutionEnvironmentCapabilities;
    expect(cloudCapabilities(fromT3)).toEqual({ repositoryIdentity: true });
    expect(cloudCapabilities(fromT3, { serverSelfUpdate: "respawn" })).toEqual({
      repositoryIdentity: true,
      serverSelfUpdate: "respawn",
    });
  });
});

describe("t3flare's managed policy against real t3 ManagedPolicy", () => {
  const policy = Effect.runPromise(ManagedPolicy.ManagedPolicy.pipe(Effect.provide(layerManagedPolicy)));

  it("enforces locked settings (guestSharing, deviceSupport, idleCompaction) and leaves owner settings unlocked", async () => {
    const { settings, summary } = await policy;
    expect(summary?.limits).toEqual({ telemetry: false, previewTunnel: false });

    const stored = { ...DEFAULT_SERVER_SETTINGS, guestSharingEnabled: true, enableDeviceSupport: true };
    const applied = settings.applyLocks(stored);
    expect(applied.guestSharingEnabled).toBe(false);
    expect(applied.enableDeviceSupport).toBe(false);
    expect(globalIdleCompaction(settings.applyLocks(settings.defaults))).toBe("off");
    expect(
      Duration.toMillis(resolveServerBackgroundActivitySettings(settings.defaults).automaticGitFetchInterval),
    ).toBe(0);

    expect(settings.vetWrite(DEFAULT_SERVER_SETTINGS, stored, { guestSharingEnabled: true })).toMatchObject({
      _tag: "Locked",
    });
    expect(
      settings.vetWrite(settings.defaults, settings.defaults, { idleCompaction: "beforeCacheExpires" }),
    ).toMatchObject({ _tag: "Locked" });
    expect(
      settings.vetWrite(DEFAULT_SERVER_SETTINGS, DEFAULT_SERVER_SETTINGS, { textGenerators: {} }),
    ).not.toMatchObject({ _tag: "Locked" });
    expect(
      settings.vetWrite(settings.defaults, settings.defaults, {
        backgroundActivity: { schemaVersion: 1, profile: "balanced", overrides: {} },
      }),
    ).not.toMatchObject({ _tag: "Locked" });
  });
});
