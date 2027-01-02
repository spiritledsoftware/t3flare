// @effect-diagnostics effectFnOpportunity:off
// The pi CLI in the Cloud Environment (step 4a, plan §3, §5.2, §5.3): t3's own Pi adapter (`makePiAdapter`) with
// t3flare's readiness (the image's version and the Model endpoints, SPI-1170; it needs setup without one, SPI-1176; never
// a spawning probe), t3's MCP credential withheld (OD-3), the spawn's profile from `agents/cliProfiles.ts` (t3's
// permission extension required, its mode always set), plan turns refused, text generation on the Model endpoints (Pi
// Durable's), and the wrapper. Shown as "Pi", beside "Pi Durable".
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { buildServerProvider } from "@t3tools/provider-core/server/snapshotProbe";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
} from "@t3tools/provider-core/server/snapshotSettings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { makePiAdapter } from "../../../../../t3code/packages/provider-pi/src/server/adapter.ts";
import { PiSettings } from "../../../../../t3code/packages/provider-pi/src/settings.ts";
import { effectiveCliVersionNow, environmentServices } from "../../agents/bindings.ts";
import { refreshOnCliOverridesChanged } from "../../updates/cliOverrides.ts";
import { cliMaintenance, cliVersionAdvisory } from "../../updates/cliUpdate.ts";
import { refreshOnEndpointsChanged } from "../../endpoints/changes.ts";
import { makePiDurableTextGeneration } from "../textGeneration.ts";
import { readinessOf } from "../readiness.ts";
import { noEndpointFor } from "../../agents/cliProfiles.ts";
import { cliSnapshotForCwdOf } from "../skills.ts";
import { CLI_BUILT_IN_COMMANDS } from "./builtInCommands.ts";
import { piModelsOf } from "./piEndpoints.ts";
import type { PiGatewayMcpServer } from "../../agents/cliProfiles.ts";
import { t3McpForCli } from "./relayedMcp.ts";
import { type CliSessions, wrapCliAdapter } from "./wrapper.ts";

export const PI_CLI_DRIVER = ProviderDriverKind.make("pi");

/** t3's Pi presentation (`provider-pi/src/server/status.ts` `PI_PRESENTATION`): no plan toggle, no `auto`. */
const PRESENTATION = {
  displayName: "Pi",
  showInteractionModeToggle: false,
  supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
  reportsContextWindow: true,
} as const;

const decodeSettings = Schema.decodeSync(PiSettings);

/** pi's extension's notice when t3's MCP is absent: t3flare withholds it on purpose (OD-3, review F10). */
export const MCP_UNAVAILABLE_NOTICE = "t3-code MCP unavailable";

/** Whether an adapter event is pi's t3-code MCP-unavailable notice (never user or assistant text). */
export const isMcpUnavailableNotice = (event: ProviderAdapter.ProviderAdapterEvent): boolean =>
  event.type === "turn_item.updated" &&
  event.turnItem.type === "system_notice" &&
  event.turnItem.message.includes(MCP_UNAVAILABLE_NOTICE);

export type PiCliDriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | ProviderContinuationRequests.ProviderContinuationRequests
  | ProviderHost.ProviderHost;

const snapshotOf = (enabled: boolean) =>
  Effect.gen(function* () {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    // SPI-1170: the endpoints' models (pi runs on them through the model relay); none, and pi needs setup (SPI-1176).
    const models = piModelsOf(environmentServices().modelEndpoints?.());
    return buildServerProvider({
      presentation: PRESENTATION,
      enabled,
      checkedAt,
      models,
      // SPI-1151: stock's `/compact` (t3's Pi adapter runs it as pi's RPC compaction).
      slashCommands: CLI_BUILT_IN_COMMANDS.pi,
      probe: readinessOf(models, effectiveCliVersionNow("pi"), `${noEndpointFor("Pi")}.`),
    });
  });

/**
 * pi's managed snapshot (its model list): built from the Model endpoints (`piModelsOf`), checked when the driver starts,
 * and again at each endpoint change (SPI-1170) while the caller's scope is open.
 */
export const piSnapshot = (
  effective: PiSettings,
  stamp: (draft: Omit<ServerProvider, "instanceId" | "driver">) => ServerProvider,
) =>
  Effect.gen(function* () {
    const settingsSource = yield* makeProviderSnapshotSettingsSource(effective);
    // In-app updates (ADR-0037, plan D21): on prod, t3's provider-update button lands a CLI bump.
    const maintenance = cliMaintenance(PI_CLI_DRIVER, "pi");
    const enrichSnapshot = yield* cliVersionAdvisory(maintenance);
    const snapshot = yield* makeManagedServerProvider({
      resolveMaintenance: () => Effect.succeed(maintenance),
      ...(enrichSnapshot === undefined ? {} : { enrichSnapshot }),
      getSettings: settingsSource.getSettings,
      streamSettings: settingsSource.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) => snapshotOf(settings.provider.enabled).pipe(Effect.map(stamp)),
      checkProvider: Effect.suspend(() => snapshotOf(effective.enabled)).pipe(Effect.map(stamp)),
    }).pipe(Effect.orDie);
    yield* Effect.forkScoped(snapshot.refresh);
    // SPI-1170: the list follows the endpoints at once, as the other drivers' do.
    yield* refreshOnEndpointsChanged(snapshot.refresh);
    yield* refreshOnCliOverridesChanged(snapshot.refresh);
    return snapshot;
  });

/** Latest safe HTTP MCP servers per thread read by `PiCliDriver`, consumed by `cliProcess.ts` when spawning `pi`. */
const piGatewayServers = new Map<string, ReadonlyArray<PiGatewayMcpServer>>();

/** Returns the thread's stock t3 MCP gateway / headerless HTTPS servers recorded at `PiAdapter`'s MCP session read. */
export const piGatewayServersFor = (threadId: string | undefined): ReadonlyArray<PiGatewayMcpServer> =>
  threadId === undefined ? [] : (piGatewayServers.get(threadId) ?? []);

/** Clears module-level Pi gateway server entries when a warm isolate reboots t3's runtime. */
export const resetPiGatewayServers = (): void => {
  piGatewayServers.clear();
};

export const PiCliDriver: ProviderDriver<PiSettings, PiCliDriverEnv> = {
  driverKind: PI_CLI_DRIVER,
  metadata: { displayName: "Pi", supportsMultipleInstances: false, hasDefaultInstance: true },
  configSchema: PiSettings,
  defaultConfig: () => decodeSettings({}),
  create: Effect.fn("PiCliDriver.create")(function* ({ instanceId, displayName, accentColor, enabled, config }) {
    const continuationIdentity = defaultProviderContinuationIdentity({ driverKind: PI_CLI_DRIVER, instanceId });
    const stamp = (draft: Omit<ServerProvider, "instanceId" | "driver">): ServerProvider => ({
      ...draft,
      instanceId,
      driver: PI_CLI_DRIVER,
      ...(displayName ? { displayName } : {}),
      ...(accentColor ? { accentColor } : {}),
      continuation: { groupKey: continuationIdentity.continuationKey },
    });
    const snapshot = yield* piSnapshot({ ...config, enabled }, stamp);
    const realMcpSessions = yield* McpProviderSessions.McpProviderSessions;
    const sessions: CliSessions = new Map();
    // t3's own tools and MCP gateway servers at t3's public `/mcp` (owner, 2026-11-12, back to stock; relayedMcp.ts).
    // Pi's upstream adapter ignores `tools.servers`, so we also record the thread's safe HTTP servers for `cliProcess.ts`
    // to write into pi's per-process `mcp.json`.
    const baseRelayed = t3McpForCli(realMcpSessions, () => environmentServices().t3McpUrl());
    const relayed = McpProviderSessions.McpProviderSessions.of({
      ...baseRelayed,
      read: (threadId) =>
        baseRelayed.read(threadId).pipe(
          Effect.tap((config) =>
            Effect.sync(() => {
              if (config === undefined) {
                piGatewayServers.delete(threadId);
                return;
              }
              const gatewayPrefix = `${config.endpoint}/up/`;
              const servers: Array<PiGatewayMcpServer> = [];
              for (const server of config.tools?.servers ?? []) {
                if (server.transport.type !== "http") continue;
                servers.push({
                  name: server.name,
                  url: server.transport.url,
                  useT3Bearer: server.transport.url.startsWith(gatewayPrefix),
                });
              }
              if (servers.length === 0) piGatewayServers.delete(threadId);
              else piGatewayServers.set(threadId, servers);
            }),
          ),
        ),
      clear: (threadId) =>
        baseRelayed.clear(threadId).pipe(Effect.tap(() => Effect.sync(() => void piGatewayServers.delete(threadId)))),
    });
    const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    // binaryPath and launchArgs are not used: the profile decides the binary and the flags (plan §3).
    const adapter = yield* makePiAdapter({
      instanceId,
      settings: { ...config, enabled, binaryPath: "pi", launchArgs: "" },
      environment: {},
      continuationRequests,
    }).pipe(Effect.provideService(McpProviderSessions.McpProviderSessions, relayed));
    return {
      instanceId,
      driverKind: PI_CLI_DRIVER,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      // SPI-1151: the Workspace's Repo skills and Prompt templates at pi's roots (the ones its profile names by flag).
      snapshotForCwd: cliSnapshotForCwdOf({
        machine: snapshot.getSnapshot,
        driver: PI_CLI_DRIVER,
        instanceId,
        agent: "pi",
      }),
      orchestrationAdapter: wrapCliAdapter(adapter, {
        sessions,
        dropEvent: isMcpUnavailableNotice,
      }),
      textGeneration: makePiDurableTextGeneration(),
    } satisfies ProviderInstance;
  }),
};
