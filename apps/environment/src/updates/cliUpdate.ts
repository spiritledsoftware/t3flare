// @effect-diagnostics globalFetch:off globalDate:off globalTimers:off effectFnOpportunity:off cryptoRandomUUID:off
// CLI updates from t3's stock provider-update button (ADR-0054 #384–#387): Codex, Claude Code, OpenCode, Pi, and
// Antigravity each get a real `update` capability on every Stage that has a Builder, whose command is
// `t3flare-cli-update <cli>`. t3's `ProviderMaintenanceRunner` runs it through the `ChildProcessSpawner`, which is our
// process router: it stages and proves the updated Base snapshot in place in the Builder and commits the CLI override
// in `EnvironmentDO` with zero GitHub Actions runs and zero `EnvironmentDO` restarts. Automatic `cli-bump.yml`
// dispatch from `EnvironmentDO` is retired (#387); manual `cli-bump.yml` remains available for periodic Workspace
// image floor bumps.
//
// `lookupLatestVersion` is the advisory the card compares the effective runtime version with (latest only; t3's
// `ProviderLatestVersions` caches it): npm's `@openai/codex` (its versions are the `rust-v*` releases),
// `@earendil-works/pi-coding-agent`, the `claudeCodeVersion` of the Claude Agent SDK the newest
// `@agentclientprotocol/claude-agent-acp` pins, `@opencode/cli` (OpenCode 2.x's npm package, whose versions are the
// `v*` GitHub releases), and Google's official Antigravity CLI `manifests/linux_amd64.json` validated with t3's
// `parseAntigravityCliRelease`. Pi Durable is ours and has no update.
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider, ServerProviderVersionAdvisory } from "@t3tools/contracts/server";
import { CLIS } from "@t3flare/sandbox-image/clis";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  makeManualOnlyProviderMaintenanceCapabilities,
  makeProviderMaintenanceCapabilities,
  type ProviderMaintenanceCapabilities,
} from "@t3tools/provider-core/server/maintenanceResolver";
import type * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import type { ManagedServerProvider } from "@t3tools/provider-core/server/snapshot";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import { ANTIGRAVITY_CLI_MANIFEST_BASE, parseAntigravityCliRelease } from "t3/src/provider/antigravityCliRelease.ts";

import { environmentServices } from "../agents/bindings.ts";
import type { InPlaceCliUpdater, InPlaceCliUpdateRunOptions } from "./inPlaceCliUpdate.ts";
import { parseClaudeAcpReleaseDocument } from "./npmRelease.ts";
import { isUpdatableCli, UPDATABLE_CLIS, type UpdatableCli } from "./pins.ts";

/** The command t3's runner spawns; the process router answers it (`agents/processRouter.ts`). */
export const CLI_UPDATE_COMMAND = "t3flare-cli-update";
/** The environment variable carrying this isolate's update token (review A4). */
export const CLI_UPDATE_TOKEN_ENV = "T3FLARE_CLI_UPDATE_TOKEN";

let token: string | undefined;
/**
 * This isolate's token for `t3flare-cli-update` (review A4). Other t3 paths spawn commands a client can set (a custom
 * text generator's command, a project's setup script), so the router answers the command only with this token in its
 * environment. It goes into the update capability's `env`, which t3's runner passes to the spawn and never sends to a
 * client (the advisory carries only the display command; the running message only the executable and argv). Made at
 * first use: workerd forbids randomness at module load.
 */
export const cliUpdateToken = (): string => (token ??= crypto.randomUUID());

/** How long one release-metadata request may take (t3's own lookup allows 4 s). */
const LOOKUP_TIMEOUT_MS = 4_000;

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** A package's name as one segment of a registry URL: a scope's `/` encoded (every one, should a name hold more). */
const registryName = (name: string): string => name.replaceAll("/", "%2F");

const npmDocument = async (fetchFn: Fetch, path: string): Promise<Record<string, unknown> | null> => {
  const response = await fetchFn(`https://registry.npmjs.org/${path}`, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
  });
  return response.ok ? ((await response.json()) as Record<string, unknown>) : null;
};

const stringField = (document: Record<string, unknown> | null, field: string): string | null => {
  const value = document?.[field];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
};

/** The newest version of `cli` as its card compares it with the pin, or null when upstream does not say. */
export const lookupLatestCliVersion = async (
  cli: UpdatableCli,
  fetchFn: Fetch = (url, init) => fetch(url, init),
): Promise<string | null> => {
  try {
    if (cli === "codex") return stringField(await npmDocument(fetchFn, "@openai%2Fcodex/latest"), "version");
    if (cli === "opencode") return stringField(await npmDocument(fetchFn, "@opencode%2Fcli/latest"), "version");
    if (cli === "pi")
      return stringField(await npmDocument(fetchFn, `${registryName(CLIS.pi.package)}/latest`), "version");
    if (cli === "antigravity") {
      const response = await fetchFn(`${ANTIGRAVITY_CLI_MANIFEST_BASE}/linux_amd64.json`, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
      });
      if (!response.ok) return null;
      return parseAntigravityCliRelease(await response.json(), "linux", "x64")?.version ?? null;
    }
    const adapter = await npmDocument(fetchFn, `${registryName(CLIS.claude.package)}/latest`);
    const acp = parseClaudeAcpReleaseDocument(adapter);
    if (acp === null) return null;
    return stringField(
      await npmDocument(fetchFn, `@anthropic-ai%2Fclaude-agent-sdk/${encodeURIComponent(acp.sdkVersion)}`),
      "claudeCodeVersion",
    );
  } catch {
    return null;
  }
};

/** The Stage's in-place Builder CLI updater, or undefined on local/test Stages with no Builder. */
const configuredInPlaceCliUpdates = (): InPlaceCliUpdater | undefined => {
  try {
    return environmentServices().inPlaceCliUpdates;
  } catch {
    return undefined;
  }
};

/**
 * `cli`'s maintenance capabilities (ADR-0054 #385–#387):
 * Enabled for all five CLI agents on every Stage that has a Builder (independent of `T3FLARE_UPDATE_REPO`);
 * Stages without a Builder stay manual-only (automatic `cli-bump.yml` dispatch is retired).
 */
export const cliMaintenance = (
  provider: ProviderDriverKind,
  cli: UpdatableCli,
  options: { readonly configured?: boolean; readonly fetch?: Fetch } = {},
): ProviderMaintenanceCapabilities =>
  (options.configured ?? configuredInPlaceCliUpdates() !== undefined)
    ? makeProviderMaintenanceCapabilities({
        provider,
        packageName: null,
        updateExecutable: CLI_UPDATE_COMMAND,
        updateArgs: [cli],
        updateLockKey: `t3flare-cli:${cli}`,
        platform: "linux",
        env: { [CLI_UPDATE_TOKEN_ENV]: cliUpdateToken() },
        latestVersion: null,
        lookupLatestVersion: Effect.promise(() => lookupLatestCliVersion(cli, options.fetch)),
      })
    : makeManualOnlyProviderMaintenanceCapabilities({ provider, packageName: null });

/**
 * The managed provider's `enrichSnapshot` for a CLI with an update: t3's version advisory against the latest version
 * (`behind_latest` shows the card's Update button). Undefined without an update, as before.
 */
export const cliVersionAdvisory = (maintenance: ProviderMaintenanceCapabilities) =>
  Effect.gen(function* () {
    if (maintenance.update === null) return undefined;
    // Optional services: t3's hydration provides both (stock drivers need them); a test's bare context has neither.
    const httpClientOption = yield* Effect.serviceOption(HttpClient.HttpClient);
    const latestVersionsOption = yield* Effect.serviceOption(ProviderLatestVersions.ProviderLatestVersions);
    if (Option.isNone(httpClientOption) || Option.isNone(latestVersionsOption)) return undefined;
    const httpClient = httpClientOption.value;
    const latestVersions = latestVersionsOption.value;
    return (input: {
      readonly settings: { readonly enableProviderUpdateChecks?: boolean | undefined };
      readonly snapshot: ServerProvider;
      readonly publishSnapshot: (snapshot: ServerProvider) => Effect.Effect<void>;
    }) =>
      enrichProviderSnapshotWithVersionAdvisory(input.snapshot, maintenance, {
        enableProviderUpdateChecks: input.settings.enableProviderUpdateChecks,
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, httpClient),
        Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
        Effect.flatMap(input.publishSnapshot),
      );
  });

const versionOf = (snapshot: ServerProvider): string | null =>
  snapshot.installedVersion !== undefined ? snapshot.installedVersion : snapshot.version;

const isAdvisoryValidFor = (
  snapshot: ServerProvider,
  advisory: ServerProviderVersionAdvisory | undefined,
): advisory is ServerProviderVersionAdvisory =>
  advisory !== undefined &&
  snapshot.enabled &&
  snapshot.installed &&
  versionOf(snapshot) !== null &&
  advisory.currentVersion === versionOf(snapshot);

const attachAdvisory = (
  snapshot: ServerProvider,
  advisory: ServerProviderVersionAdvisory | undefined,
): ServerProvider => {
  if (!isAdvisoryValidFor(snapshot, advisory)) {
    const { versionAdvisory: _stale, ...rest } = snapshot;
    return rest;
  }
  return { ...snapshot, versionAdvisory: advisory };
};

/**
 * Layers `cliVersionAdvisory` around a `ManagedServerProvider` whose upstream builder (such as stock
 * `makeAntigravityProvider`) already owns `makeManagedServerProvider`'s `enrichSnapshot` slot. When no update target or
 * advisory service is present, returns `managed` unchanged.
 */
export const withCliVersionAdvisory = (
  managed: ManagedServerProvider,
  maintenance: ProviderMaintenanceCapabilities,
  host: ProviderHost.ProviderHost["Service"],
) =>
  Effect.gen(function* () {
    const enrichSnapshot = yield* cliVersionAdvisory(maintenance);
    if (enrichSnapshot === undefined) return managed;
    const scope = yield* Effect.scope;
    const advisoryRef = yield* Ref.make<ServerProviderVersionAdvisory | undefined>(undefined);
    const lastPublishedRef = yield* Ref.make<ServerProvider | undefined>(undefined);
    const generationRef = yield* Ref.make(0);
    const fiberRef = yield* Ref.make<Fiber.Fiber<void, unknown> | null>(null);
    const enrichmentSemaphore = yield* Semaphore.make(1);
    const refreshSemaphore = yield* Semaphore.make(1);
    const refreshStateRef = yield* Ref.make<{
      readonly active: boolean;
      readonly streamTriggeredSnapshot: ServerProvider | undefined;
      readonly suppressSnapshot: ServerProvider | undefined;
    }>({ active: false, streamTriggeredSnapshot: undefined, suppressSnapshot: undefined });
    const changesPubSub = yield* Effect.acquireRelease(PubSub.unbounded<ServerProvider>(), PubSub.shutdown);

    const publishIfChanged = (snapshot: ServerProvider) =>
      Effect.gen(function* () {
        const shouldPublish = yield* Ref.modify(lastPublishedRef, (previous) =>
          previous !== undefined && Equal.equals(previous, snapshot)
            ? ([false, previous] as const)
            : ([true, snapshot] as const),
        );
        if (shouldPublish) yield* PubSub.publish(changesPubSub, snapshot);
      });

    const validAdvisoryFor = (snapshot: ServerProvider) =>
      Ref.modify(advisoryRef, (current) =>
        isAdvisoryValidFor(snapshot, current) ? ([current, current] as const) : ([undefined, undefined] as const),
      );

    const restartEnrichment = (snapshot: ServerProvider) =>
      enrichmentSemaphore.withPermits(1)(
        Effect.gen(function* () {
          const previous = yield* Ref.getAndSet(fiberRef, null);
          if (previous !== null) yield* Fiber.interrupt(previous).pipe(Effect.ignore);
          const generation = yield* Ref.updateAndGet(generationRef, (current) => current + 1);
          const targetVersion = versionOf(snapshot);
          if (!snapshot.enabled || !snapshot.installed || targetVersion === null) {
            yield* Ref.set(advisoryRef, undefined);
            yield* publishIfChanged(attachAdvisory(snapshot, undefined));
            return;
          }
          yield* validAdvisoryFor(snapshot);
          const fiber = yield* Effect.gen(function* () {
            const enableProviderUpdateChecks = yield* host.settings.get.pipe(
              Effect.map((settings) => settings.enableProviderUpdateChecks),
              Effect.orElseSucceed(() => undefined),
            );
            yield* enrichSnapshot({
              settings: { enableProviderUpdateChecks },
              snapshot,
              publishSnapshot: (enriched) =>
                Effect.gen(function* () {
                  if ((yield* Ref.get(generationRef)) !== generation) return;
                  const latest = yield* managed.getSnapshot;
                  if (!latest.enabled || !latest.installed || versionOf(latest) !== targetVersion) {
                    yield* Ref.set(advisoryRef, undefined);
                    yield* publishIfChanged(attachAdvisory(latest, undefined));
                    return;
                  }
                  yield* Ref.set(advisoryRef, enriched.versionAdvisory);
                  yield* publishIfChanged(attachAdvisory(latest, enriched.versionAdvisory));
                }),
            });
          }).pipe(Effect.ignoreCause({ log: true }), Effect.forkIn(scope));
          yield* Ref.set(fiberRef, fiber);
        }),
      );

    yield* managed.streamChanges.pipe(
      Stream.runForEach((snapshot) =>
        Effect.gen(function* () {
          const advisory = yield* validAdvisoryFor(snapshot);
          const next = attachAdvisory(snapshot, advisory);
          yield* Ref.set(lastPublishedRef, next);
          yield* PubSub.publish(changesPubSub, next);
          const shouldEnrich = yield* Ref.modify(refreshStateRef, (state) => {
            if (state.suppressSnapshot !== undefined && Equal.equals(state.suppressSnapshot, snapshot)) {
              return [false, { ...state, suppressSnapshot: undefined }] as const;
            }
            if (state.active) {
              return [true, { ...state, streamTriggeredSnapshot: snapshot, suppressSnapshot: undefined }] as const;
            }
            return [true, { ...state, suppressSnapshot: undefined }] as const;
          });
          if (shouldEnrich) yield* restartEnrichment(snapshot);
        }),
      ),
      Effect.ignoreCause({ log: true }),
      Effect.forkIn(scope),
    );

    const serverSettingsChanges = yield* host.settings.subscribe;
    yield* serverSettingsChanges.pipe(
      Stream.map((settings) => settings.enableProviderUpdateChecks),
      Stream.changes,
      Stream.runForEach(() => managed.getSnapshot.pipe(Effect.flatMap(restartEnrichment))),
      Effect.ignoreCause({ log: true }),
      Effect.forkIn(scope),
    );
    yield* Effect.yieldNow;

    const initial = yield* managed.getSnapshot;
    if (initial.enabled && initial.installed && versionOf(initial) !== null) {
      yield* restartEnrichment(initial);
    }

    return {
      ...managed,
      getSnapshot: Effect.gen(function* () {
        const snapshot = yield* managed.getSnapshot;
        const advisory = yield* validAdvisoryFor(snapshot);
        return attachAdvisory(snapshot, advisory);
      }),
      refresh: refreshSemaphore.withPermits(1)(
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            yield* Ref.set(refreshStateRef, {
              active: true,
              streamTriggeredSnapshot: undefined,
              suppressSnapshot: undefined,
            });
            const exit = yield* Effect.exit(restore(managed.refresh));
            if (Exit.isFailure(exit)) {
              yield* Ref.set(refreshStateRef, {
                active: false,
                streamTriggeredSnapshot: undefined,
                suppressSnapshot: undefined,
              });
              return yield* exit;
            }
            const snapshot = exit.value;
            const alreadyEnriched = yield* Ref.modify(refreshStateRef, (state) => {
              const matched =
                state.streamTriggeredSnapshot !== undefined && Equal.equals(state.streamTriggeredSnapshot, snapshot);
              return [
                matched,
                {
                  active: false,
                  streamTriggeredSnapshot: undefined,
                  suppressSnapshot: matched ? undefined : snapshot,
                },
              ] as const;
            });
            if (!alreadyEnriched) yield* restore(restartEnrichment(snapshot));
            const advisory = yield* validAdvisoryFor(snapshot);
            return attachAdvisory(snapshot, advisory);
          }),
        ),
      ),
      get streamChanges() {
        return Stream.fromPubSub(changesPubSub);
      },
    } satisfies ManagedServerProvider;
  });

export interface CommandAnswer {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly detail?: string;
}

/**
 * `t3flare-cli-update <cli>`:
 * Runs in place via the Base snapshot Builder for all five CLI agents (`codex`, `opencode`, `antigravity`, `pi`,
 * `claude`, ADR-0054 #385–#387) with zero GitHub Actions runs and zero `EnvironmentDO` restarts. When a Stage has no
 * Builder configured, refuses cleanly without dispatching `cli-bump.yml`.
 */
export const runCliUpdate = async (
  argv: ReadonlyArray<string>,
  options: {
    readonly inPlace?: InPlaceCliUpdater | undefined;
    readonly onProgress?: InPlaceCliUpdateRunOptions["onProgress"];
    readonly signal?: InPlaceCliUpdateRunOptions["signal"];
  } = {},
): Promise<CommandAnswer> => {
  const cli = argv[0];
  if (!isUpdatableCli(cli) || argv.length !== 1)
    return { exitCode: 2, stdout: "", stderr: `usage: ${CLI_UPDATE_COMMAND} ${UPDATABLE_CLIS.join("|")}\n` };
  const inPlace = "inPlace" in options ? options.inPlace : configuredInPlaceCliUpdates();
  if (inPlace === undefined) {
    return {
      exitCode: 1,
      stdout: "",
      stderr: "This Environment has no Builder configured for in-place CLI updates.\n",
    };
  }
  const runOptions: InPlaceCliUpdateRunOptions = {
    ...(options.onProgress === undefined ? {} : { onProgress: options.onProgress }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  };
  return inPlace.run(cli, runOptions);
};

/**
 * Whether a spawn is t3's provider-update runner running a CLI update (review A4): exactly `t3flare-cli-update <cli>`,
 * with this isolate's token in its environment. Anything else is not answered (a missing binary).
 */
export const isCliUpdateSpawn = (
  command: string,
  argv: ReadonlyArray<string>,
  env: Readonly<Record<string, unknown>> | undefined,
): boolean =>
  command === CLI_UPDATE_COMMAND &&
  argv.length === 1 &&
  isUpdatableCli(argv[0]) &&
  token !== undefined &&
  env?.[CLI_UPDATE_TOKEN_ENV] === token;
