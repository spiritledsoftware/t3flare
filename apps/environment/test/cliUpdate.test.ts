// CLI updates from t3's provider-update button (ADR-0037; in-app updates plan D21, D16): the drivers' maintenance
// capabilities (a real `update` only with an update target), the npm advisory per CLI, and the command the process router
// answers by dispatching `cli-bump.yml` and following its run.
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { CLIS } from "@t3flare/sandbox-image/clis";
import type * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import type { ManagedServerProvider } from "@t3tools/provider-core/server/snapshot";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { ANTIGRAVITY_CLI_MANIFEST_BASE } from "t3/src/provider/antigravityCliRelease.ts";
import { describe, expect, it } from "vitest";

import {
  CLI_UPDATE_COMMAND,
  CLI_UPDATE_TOKEN_ENV,
  cliMaintenance,
  isCliUpdateSpawn,
  lookupLatestCliVersion,
  runCliUpdate,
  withCliVersionAdvisory,
} from "../src/updates/cliUpdate.ts";
import { NO_UPDATE_TARGET, updates, type UpdateStore } from "../src/updates/records.ts";
import type { ActionsClient, WorkflowRun } from "../src/updates/actions.ts";

const npm = (documents: Record<string, unknown>) => async (url: string) => {
  const path = decodeURIComponent(new URL(url).pathname.slice(1));
  return path in documents ? Response.json(documents[path]) : new Response("{}", { status: 404 });
};

describe("the CLIs' latest versions (the card's advisory)", () => {
  const registry = npm({
    "@openai/codex/latest": { version: "0.169.0" },
    "@earendil-works/pi-coding-agent/latest": { version: "1.6.0" },
    "@agentclientprotocol/claude-agent-acp/latest": {
      version: "0.108.0",
      dependencies: { "@anthropic-ai/claude-agent-sdk": "0.3.326" },
    },
    "@anthropic-ai/claude-agent-sdk/0.3.326": { version: "0.3.326", claudeCodeVersion: "2.1.326" },
  });

  it("reads Codex and pi from npm, and Claude Code from the SDK the newest adapter pins", async () => {
    expect(await lookupLatestCliVersion("codex", registry)).toBe("0.169.0");
    expect(await lookupLatestCliVersion("pi", registry)).toBe("1.6.0");
    expect(await lookupLatestCliVersion("claude", registry)).toBe("2.1.326");
  });

  it("asks npm for each package with its scope's slash encoded", async () => {
    const asked: Array<string> = [];
    const recording = async (url: string) => {
      asked.push(url);
      return registry(url);
    };
    await lookupLatestCliVersion("pi", recording);
    await lookupLatestCliVersion("claude", recording);
    expect(asked).toEqual([
      "https://registry.npmjs.org/@earendil-works%2Fpi-coding-agent/latest",
      "https://registry.npmjs.org/@agentclientprotocol%2Fclaude-agent-acp/latest",
      "https://registry.npmjs.org/@anthropic-ai%2Fclaude-agent-sdk/0.3.326",
    ]);
  });

  it("says nothing when npm does not answer", async () => {
    expect(await lookupLatestCliVersion("codex", npm({}))).toBeNull();
    expect(await lookupLatestCliVersion("claude", async () => Promise.reject(new Error("offline")))).toBeNull();
  });

  it("reads Antigravity from Google's official linux_amd64 manifest and validates with parseAntigravityCliRelease", async () => {
    const validSha512 = "a".repeat(128);
    const asked: Array<string> = [];
    const manifestFetch = async (url: string) => {
      asked.push(url);
      return Response.json({
        version: "1.6.0",
        url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.0-9999999999999999/linux-x64/cli_linux_x64.tar.gz",
        sha512: validSha512,
      });
    };
    expect(await lookupLatestCliVersion("antigravity", manifestFetch)).toBe("1.6.0");
    expect(asked).toEqual([`${ANTIGRAVITY_CLI_MANIFEST_BASE}/linux_amd64.json`]);

    // Rejects a manifest pointing outside Google's official bucket, bad sha512, HTTP 404, or network failure.
    expect(
      await lookupLatestCliVersion("antigravity", async () =>
        Response.json({
          version: "1.6.0",
          url: "https://evil.example/antigravity-cli/1.6.0-123/linux-x64/cli_linux_x64.tar.gz",
          sha512: validSha512,
        }),
      ),
    ).toBeNull();
    expect(
      await lookupLatestCliVersion("antigravity", async () =>
        Response.json({
          version: "1.6.0",
          url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.0-123/linux-x64/cli_linux_x64.tar.gz",
          sha512: "short",
        }),
      ),
    ).toBeNull();
    expect(
      await lookupLatestCliVersion("antigravity", async () => new Response("not found", { status: 404 })),
    ).toBeNull();
    expect(await lookupLatestCliVersion("antigravity", async () => Promise.reject(new Error("offline")))).toBeNull();
  });
});

describe("the CLI drivers' maintenance capabilities", () => {
  const codex = ProviderDriverKind.make("codex");

  it("has a real update, run through the process router, on a stage with an update target", async () => {
    const capabilities = cliMaintenance(codex, "codex", {
      configured: true,
      fetch: npm({ "@openai/codex/latest": { version: "0.169.0" } }),
    });
    expect(capabilities.update).toMatchObject({
      executable: CLI_UPDATE_COMMAND,
      args: ["codex"],
      lockKey: "t3flare-cli:codex",
      command: `${CLI_UPDATE_COMMAND} codex`,
    });
    expect(capabilities.latestVersion).toBeNull();
    expect(await Effect.runPromise(capabilities.lookupLatestVersion!)).toBe("0.169.0");
  });

  it("answers only t3's runner: the exact argv with this isolate's token, which no client sees (review A4)", () => {
    const update = cliMaintenance(codex, "codex", { configured: true }).update!;
    const token = update.env?.[CLI_UPDATE_TOKEN_ENV];
    expect(token).toMatch(/^[0-9a-f-]{36}$/);
    // What a client sees: the advisory's command and the runner's message, neither with the token.
    expect(update.command).toBe(`${CLI_UPDATE_COMMAND} codex`);
    expect([update.executable, ...update.args].join(" ")).not.toContain(token);
    expect(isCliUpdateSpawn(CLI_UPDATE_COMMAND, ["codex"], update.env)).toBe(true);
    // A client-settable command (a custom text generator, a setup script) knows no token.
    expect(isCliUpdateSpawn(CLI_UPDATE_COMMAND, ["codex"], {})).toBe(false);
    expect(isCliUpdateSpawn(CLI_UPDATE_COMMAND, ["codex"], { [CLI_UPDATE_TOKEN_ENV]: "guess" })).toBe(false);
    expect(isCliUpdateSpawn(`/usr/bin/${CLI_UPDATE_COMMAND}`, ["codex"], update.env)).toBe(false);
    expect(isCliUpdateSpawn(CLI_UPDATE_COMMAND, ["codex", "--extra"], update.env)).toBe(false);
    expect(isCliUpdateSpawn(CLI_UPDATE_COMMAND, ["opencode"], update.env)).toBe(false);
  });

  it("stays manual-only elsewhere (ADR-0024)", () => {
    expect(cliMaintenance(codex, "codex", { configured: false }).update).toBeNull();
    expect(
      cliMaintenance(ProviderDriverKind.make("antigravity"), "antigravity", { configured: false }).update,
    ).toBeNull();
  });

  it("wires Antigravity maintenance capability with Google manifest lookup and isolate token", async () => {
    const antigravity = ProviderDriverKind.make("antigravity");
    const capabilities = cliMaintenance(antigravity, "antigravity", {
      configured: true,
      fetch: async () =>
        Response.json({
          version: "1.6.0",
          url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.0-123456/linux-x64/cli_linux_x64.tar.gz",
          sha512: "f".repeat(128),
        }),
    });
    expect(capabilities.update).toMatchObject({
      executable: CLI_UPDATE_COMMAND,
      args: ["antigravity"],
      lockKey: "t3flare-cli:antigravity",
      command: `${CLI_UPDATE_COMMAND} antigravity`,
    });
    expect(isCliUpdateSpawn(CLI_UPDATE_COMMAND, ["antigravity"], capabilities.update!.env)).toBe(true);
    expect(await Effect.runPromise(capabilities.lookupLatestVersion!)).toBe("1.6.0");
  });
});

const mapStore = (): UpdateStore => {
  const map = new Map<string, unknown>();
  return {
    get: (key) => structuredClone(map.get(key)),
    put: (key, value) => void map.set(key, structuredClone(value)),
  };
};

const fakeRuns = (conclusion: string) => {
  const dispatched: Array<Readonly<Record<string, string>>> = [];
  let polls = 0;
  const run = (): WorkflowRun => ({
    id: 5,
    url: "https://github.com/o/r/actions/runs/5",
    status: polls > 1 ? "completed" : "in_progress",
    conclusion: polls > 1 ? conclusion : null,
    started: true,
  });
  const client: ActionsClient = {
    dispatch: async (_workflow, inputs) => void dispatched.push(inputs),
    findRun: async (workflow, runName) =>
      workflow === "cli-bump.yml" && runName === `CLI update ${dispatched.at(-1)?.update_id}` ? run() : undefined,
    getRun: async () => {
      polls++;
      return run();
    },
    failedStep: async () => "bump / acceptance (the CLI's sub-test)",
  };
  return { client, dispatched };
};

describe("t3flare-cli-update", () => {
  const options = (client: ActionsClient) => ({
    updates: updates({ store: mapStore(), actions: client, now: () => 0, newId: () => "c1" }),
    now: () => 0,
    sleep: async () => {},
  });

  it("dispatches cli-bump.yml for the CLI and exits 0 once its run lands", async () => {
    const { client, dispatched } = fakeRuns("success");
    const answer = await runCliUpdate(["pi"], options(client));
    expect(dispatched).toEqual([{ cli: "pi", update_id: "c1", dry_run: "false", running: CLIS.pi.version }]);
    expect(answer.exitCode).toBe(0);
  });

  it("exits 1 with the failed step and the run's URL", async () => {
    const { client } = fakeRuns("failure");
    const answer = await runCliUpdate(["codex"], options(client));
    expect(answer.exitCode).toBe(1);
    expect(answer.stderr).toContain('"bump / acceptance (the CLI\'s sub-test)"');
    expect(answer.stderr).toContain("https://github.com/o/r/actions/runs/5");
  });

  it("refuses an unknown CLI, and every CLI where no update target is configured", async () => {
    expect((await runCliUpdate(["opencode"], options(fakeRuns("success").client))).exitCode).toBe(2);
    expect((await runCliUpdate(["claude"], { updates: undefined })).stderr).toBe(`${NO_UPDATE_TARGET}\n`);
  });

  it("dispatches cli-bump.yml for Antigravity and exits 0 once its run lands", async () => {
    const { client, dispatched } = fakeRuns("success");
    const answer = await runCliUpdate(["antigravity"], options(client));
    expect(dispatched).toEqual([
      { cli: "antigravity", update_id: "c1", dry_run: "false", running: CLIS.antigravity.version },
    ]);
    expect(answer.exitCode).toBe(0);
    expect(answer.stdout).toContain("Antigravity");
  });

  it("starts from the image's pin", async () => {
    const store = mapStore();
    const subject = updates({ store, actions: fakeRuns("success").client, now: () => 0, newId: () => "c1" });
    await runCliUpdate(["claude"], { updates: subject, now: () => 0, sleep: async () => {} });
    expect(subject.record("cli:claude")).toMatchObject({
      from: CLIS.claude.version,
      target: "latest",
      runName: "CLI update c1",
      workflow: "cli-bump.yml",
    });
  });
});

describe("withCliVersionAdvisory", () => {
  const antigravity = ProviderDriverKind.make("antigravity");

  const makeSnapshot = (overrides: Partial<ServerProvider> = {}): ServerProvider => ({
    instanceId: ProviderInstanceId.make("antigravity"),
    driver: antigravity,
    displayName: "Antigravity",
    enabled: true,
    installed: true,
    version: "1.5.19",
    status: "ready",
    auth: { status: "authenticated", canLogout: false },
    checkedAt: "2026-11-28T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    setup: { canAuthenticate: false, canInstall: false },
    ...overrides,
  });

  const makeAdvisoryLayer = () =>
    Layer.mergeAll(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("unexpected http client call")),
      ),
      Layer.succeed(ProviderLatestVersions.ProviderLatestVersions, {
        cached: (_key, load) => load,
        lastKnown: () => Effect.succeed(null),
        invalidate: () => Effect.void,
        invalidateAll: Effect.void,
      } as ProviderLatestVersions.ProviderLatestVersions["Service"]),
    );

  const waitFor = Effect.fn("waitFor")(function* (
    wrapped: ManagedServerProvider,
    predicate: (snap: ServerProvider) => boolean,
  ) {
    const fiber = yield* wrapped.streamChanges.pipe(Stream.filter(predicate), Stream.runHead, Effect.forkScoped);
    yield* Effect.yieldNow;
    return fiber;
  });

  const makeHarness = Effect.fn("makeHarness")(function* (options: {
    readonly initial: ServerProvider;
    readonly enableProviderUpdateChecks?: boolean;
    readonly emitOnRefresh?: boolean;
    readonly latestVersion?: string;
    readonly onLookup?: () => void;
    readonly onRefresh?: (ctx: {
      readonly getSnapshot: Effect.Effect<ServerProvider>;
      readonly setSnapshot: (next: ServerProvider) => Effect.Effect<void>;
      readonly emitSnapshot: (next: ServerProvider) => Effect.Effect<void>;
    }) => Effect.Effect<ServerProvider>;
  }) {
    const snapshotRef = yield* Ref.make(options.initial);
    const changesPubSub = yield* Effect.acquireRelease(PubSub.unbounded<ServerProvider>(), PubSub.shutdown);
    const settingsRef = yield* Ref.make({
      enableProviderUpdateChecks: options.enableProviderUpdateChecks ?? true,
    });
    const settingsPubSub = yield* Effect.acquireRelease(
      PubSub.unbounded<{ readonly enableProviderUpdateChecks: boolean }>(),
      PubSub.shutdown,
    );

    const setSnapshot = (next: ServerProvider) => Ref.set(snapshotRef, next);
    const emitSnapshot = (next: ServerProvider) =>
      Ref.set(snapshotRef, next).pipe(Effect.andThen(PubSub.publish(changesPubSub, next)));

    const maintenance = cliMaintenance(antigravity, "antigravity", {
      configured: true,
      fetch: async () => {
        options.onLookup?.();
        const version = options.latestVersion ?? "9.9.9";
        return Response.json({
          version,
          url: `https://storage.googleapis.com/antigravity-public/antigravity-cli/${version}-123456/linux-x64/cli_linux_x64.tar.gz`,
          sha512: "a".repeat(128),
        });
      },
    });

    const managed: ManagedServerProvider = {
      resolveMaintenance: () => Effect.succeed(maintenance),
      getSnapshot: Ref.get(snapshotRef),
      refresh:
        options.onRefresh !== undefined
          ? Effect.suspend(() =>
              options.onRefresh!({
                getSnapshot: Ref.get(snapshotRef),
                setSnapshot,
                emitSnapshot,
              }),
            )
          : Effect.gen(function* () {
              const next = yield* Ref.get(snapshotRef);
              if (options.emitOnRefresh !== false) yield* PubSub.publish(changesPubSub, next);
              return next;
            }),
      get streamChanges() {
        return Stream.fromPubSub(changesPubSub);
      },
      applyUsageLimits: () => Effect.void,
    };

    const host = {
      settings: {
        get: Ref.get(settingsRef),
        subscribe: Effect.succeed(Stream.fromPubSub(settingsPubSub)),
      },
    } as unknown as ProviderHost.ProviderHost["Service"];

    const wrapped = yield* withCliVersionAdvisory(managed, maintenance, host);

    const setUpdateChecks = (enabled: boolean) =>
      Ref.set(settingsRef, { enableProviderUpdateChecks: enabled }).pipe(
        Effect.andThen(PubSub.publish(settingsPubSub, { enableProviderUpdateChecks: enabled })),
      );

    return { wrapped, setSnapshot, emitSnapshot, setUpdateChecks };
  });

  it("clears a previously published advisory when disabled or when the version changes", async () => {
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { wrapped, emitSnapshot } = yield* makeHarness({
            initial: makeSnapshot({ version: "1.5.19" }),
            latestVersion: "9.9.9",
          });

          const initialSnap = yield* wrapped.getSnapshot;
          if (initialSnap.versionAdvisory?.status !== "behind_latest") {
            const f = yield* waitFor(wrapped, (snap) => snap.versionAdvisory?.status === "behind_latest");
            yield* wrapped.refresh;
            yield* Effect.timeout(Fiber.join(f), "5 seconds");
          }
          const enriched = yield* wrapped.getSnapshot;

          // Disabling the provider must clear the stale versionAdvisory on both streamChanges and getSnapshot.
          const disabledFiber = yield* waitFor(wrapped, (snap) => !snap.enabled);
          yield* emitSnapshot(makeSnapshot({ enabled: false, status: "disabled" }));
          const disabledStreamSnap = yield* Effect.timeout(Fiber.join(disabledFiber), "5 seconds");
          const disabledGetSnap = yield* wrapped.getSnapshot;

          // Re-enabling at a new version must not expose the previous version's advisory, and re-enriches for the new version.
          const versionChangeFiber = yield* waitFor(
            wrapped,
            (snap) => snap.enabled && snap.version === "9.9.9" && snap.versionAdvisory?.status === "current",
          );
          yield* emitSnapshot(makeSnapshot({ enabled: true, version: "9.9.9" }));
          yield* Effect.timeout(Fiber.join(versionChangeFiber), "5 seconds");
          const upgradedSnap = yield* wrapped.getSnapshot;

          return { enriched, disabledStreamSnap, disabledGetSnap, upgradedSnap };
        }),
      ).pipe(Effect.provide(makeAdvisoryLayer())),
    );

    expect(result.enriched.versionAdvisory?.status).toBe("behind_latest");
    expect(
      result.disabledStreamSnap._tag === "Some" ? result.disabledStreamSnap.value.versionAdvisory : "missing",
    ).toBeUndefined();
    expect(result.disabledGetSnap.versionAdvisory).toBeUndefined();
    expect(result.upgradedSnap.versionAdvisory).toMatchObject({
      status: "current",
      currentVersion: "9.9.9",
      latestVersion: "9.9.9",
    });
  });

  it("reacts to enableProviderUpdateChecks turning off by replacing behind_latest with unknown without another lookup", async () => {
    let lookups = 0;
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { wrapped, setUpdateChecks } = yield* makeHarness({
            initial: makeSnapshot({ version: "1.5.19" }),
            latestVersion: "9.9.9",
            onLookup: () => {
              lookups += 1;
            },
          });

          const initialSnap = yield* wrapped.getSnapshot;
          if (initialSnap.versionAdvisory?.status !== "behind_latest") {
            const f = yield* waitFor(wrapped, (snap) => snap.versionAdvisory?.status === "behind_latest");
            yield* wrapped.refresh;
            yield* Effect.timeout(Fiber.join(f), "5 seconds");
          }
          const lookupsBeforeDisable = lookups;

          const hiddenFiber = yield* waitFor(wrapped, (snap) => snap.versionAdvisory?.status === "unknown");
          yield* setUpdateChecks(false);
          yield* Effect.timeout(Fiber.join(hiddenFiber), "5 seconds");
          const hiddenSnap = yield* wrapped.getSnapshot;

          return { lookupsBeforeDisable, lookupsAfterDisable: lookups, hiddenSnap };
        }),
      ).pipe(Effect.provide(makeAdvisoryLayer())),
    );

    expect(result.lookupsBeforeDisable).toBeGreaterThanOrEqual(1);
    expect(result.lookupsAfterDisable).toBe(result.lookupsBeforeDisable);
    expect(result.hiddenSnap.versionAdvisory).toMatchObject({
      status: "unknown",
      currentVersion: "1.5.19",
      latestVersion: null,
    });
  });

  it("triggers a single enrichment lookup on refresh() without duplicate concurrent fetches", async () => {
    let lookups = 0;
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { wrapped } = yield* makeHarness({
            // Start disabled so initial construction does not trigger a lookup before refresh().
            initial: makeSnapshot({ enabled: false, status: "disabled" }),
            emitOnRefresh: true,
            latestVersion: "9.9.9",
            onLookup: () => {
              lookups += 1;
            },
          });
          // Now test with an enabled harness where initial lookup settles first, then reset counter and call refresh().
          return yield* wrapped.getSnapshot;
        }),
      ).pipe(Effect.provide(makeAdvisoryLayer())),
    );
    expect(result.versionAdvisory).toBeUndefined();
    expect(lookups).toBe(0);

    // Enabled harness: let initial lookup complete, reset counter, then call refresh() (which emits on streamChanges).
    let refreshLookups = 0;
    const afterRefresh = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { wrapped } = yield* makeHarness({
            initial: makeSnapshot({ version: "1.5.19" }),
            emitOnRefresh: true,
            latestVersion: "9.9.9",
            onLookup: () => {
              refreshLookups += 1;
            },
          });
          // Wait until initial enrichment populates the advisory.
          const waitForEnriched = Effect.gen(function* () {
            for (let i = 0; i < 100; i += 1) {
              const snap = yield* wrapped.getSnapshot;
              if (snap.versionAdvisory?.status === "behind_latest") return;
              yield* Effect.sleep("10 millis");
            }
          });
          yield* waitForEnriched;

          refreshLookups = 0;
          yield* wrapped.refresh;
          // Give any duplicate fiber a chance to run if one were erroneously spawned.
          yield* Effect.sleep("50 millis");
          return yield* wrapped.getSnapshot;
        }),
      ).pipe(Effect.provide(makeAdvisoryLayer())),
    );

    expect(refreshLookups).toBe(1);
    expect(afterRefresh.versionAdvisory?.status).toBe("behind_latest");
  });

  it("still enriches once on refresh() when managed.refresh does not emit on streamChanges", async () => {
    let lookups = 0;
    const afterRefresh = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { wrapped, setSnapshot } = yield* makeHarness({
            initial: makeSnapshot({ version: "1.5.19" }),
            emitOnRefresh: false,
            latestVersion: "9.9.9",
            onLookup: () => {
              lookups += 1;
            },
          });
          // Wait for initial enrichment to settle.
          for (let i = 0; i < 100; i += 1) {
            if ((yield* wrapped.getSnapshot).versionAdvisory?.currentVersion === "1.5.19") break;
            yield* Effect.sleep("10 millis");
          }
          lookups = 0;
          yield* setSnapshot(makeSnapshot({ version: "1.5.20" }));
          const enrichedFiber = yield* waitFor(wrapped, (snap) => snap.versionAdvisory?.currentVersion === "1.5.20");
          yield* wrapped.refresh;
          yield* Effect.timeout(Fiber.join(enrichedFiber), "5 seconds");
          yield* Effect.sleep("30 millis");
          return yield* wrapped.getSnapshot;
        }),
      ).pipe(Effect.provide(makeAdvisoryLayer())),
    );

    expect(lookups).toBe(1);
    expect(afterRefresh.versionAdvisory).toMatchObject({
      status: "behind_latest",
      currentVersion: "1.5.20",
      latestVersion: "9.9.9",
    });
  });

  it("resets refresh state when managed.refresh fails so later streamChanges and refresh() still enrich cleanly", async () => {
    let lookups = 0;
    let shouldFail = true;
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { wrapped, emitSnapshot } = yield* makeHarness({
            initial: makeSnapshot({ version: "1.5.19" }),
            latestVersion: "9.9.9",
            onLookup: () => {
              lookups += 1;
            },
            onRefresh: Effect.fn("onRefresh")(function* ({ emitSnapshot: emit }) {
              if (shouldFail) return yield* Effect.die(new Error("refresh boom"));
              const next = makeSnapshot({ version: "1.5.21" });
              yield* emit(next);
              return next;
            }),
          });
          for (let i = 0; i < 100; i += 1) {
            if ((yield* wrapped.getSnapshot).versionAdvisory?.currentVersion === "1.5.19") break;
            yield* Effect.sleep("10 millis");
          }

          const failedExit = yield* Effect.exit(wrapped.refresh);

          // A subsequent streamChanges emission must still trigger enrichment.
          lookups = 0;
          const afterStreamFiber = yield* waitFor(wrapped, (snap) => snap.versionAdvisory?.currentVersion === "1.5.20");
          yield* emitSnapshot(makeSnapshot({ version: "1.5.20" }));
          yield* Effect.timeout(Fiber.join(afterStreamFiber), "5 seconds");
          const streamLookups = lookups;
          const afterStreamSnap = yield* wrapped.getSnapshot;

          // A subsequent successful refresh() must enrich cleanly once.
          shouldFail = false;
          lookups = 0;
          const afterRefreshFiber = yield* waitFor(
            wrapped,
            (snap) => snap.versionAdvisory?.currentVersion === "1.5.21",
          );
          yield* wrapped.refresh;
          yield* Effect.timeout(Fiber.join(afterRefreshFiber), "5 seconds");
          yield* Effect.sleep("30 millis");
          const refreshLookups = lookups;
          const afterRefreshSnap = yield* wrapped.getSnapshot;

          return { failedExit, streamLookups, afterStreamSnap, refreshLookups, afterRefreshSnap };
        }),
      ).pipe(Effect.provide(makeAdvisoryLayer())),
    );

    expect(Exit.isFailure(result.failedExit)).toBe(true);
    expect(result.streamLookups).toBe(1);
    expect(result.afterStreamSnap.versionAdvisory?.currentVersion).toBe("1.5.20");
    expect(result.refreshLookups).toBe(1);
    expect(result.afterRefreshSnap.versionAdvisory?.currentVersion).toBe("1.5.21");
  });

  it("does not let an unrelated mid-refresh streamChanges event suppress enriching the newer returned snapshot", async () => {
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { wrapped } = yield* makeHarness({
            initial: makeSnapshot({ version: "1.5.19" }),
            latestVersion: "9.9.9",
            onRefresh: Effect.fn("onRefresh")(function* ({ setSnapshot, emitSnapshot }) {
              // Unrelated stream emission arrives while managed.refresh is active.
              yield* emitSnapshot(makeSnapshot({ version: "1.5.19", status: "warning" }));
              yield* Effect.yieldNow;
              // managed.refresh then completes with a newer snapshot (without emitting it on streamChanges).
              const newer = makeSnapshot({ version: "9.9.9", status: "ready" });
              yield* setSnapshot(newer);
              return newer;
            }),
          });
          for (let i = 0; i < 100; i += 1) {
            if ((yield* wrapped.getSnapshot).versionAdvisory?.currentVersion === "1.5.19") break;
            yield* Effect.sleep("10 millis");
          }

          const newerEnrichedFiber = yield* waitFor(
            wrapped,
            (snap) => snap.version === "9.9.9" && snap.versionAdvisory?.status === "current",
          );
          yield* wrapped.refresh;
          yield* Effect.timeout(Fiber.join(newerEnrichedFiber), "5 seconds");
          return yield* wrapped.getSnapshot;
        }),
      ).pipe(Effect.provide(makeAdvisoryLayer())),
    );

    expect(result.version).toBe("9.9.9");
    expect(result.versionAdvisory).toMatchObject({
      status: "current",
      currentVersion: "9.9.9",
      latestVersion: "9.9.9",
    });
  });
});
