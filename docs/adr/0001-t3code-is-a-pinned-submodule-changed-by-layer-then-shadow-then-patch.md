# t3code is a pinned submodule, changed by Layer, then Shadow, then Patch

t3flare runs t3code's own server code so that stock t3 clients and Peer links work unchanged. We take t3code as a git submodule pinned to a nightly tag (ADR-0017), and our packages import its modules. A change to t3's behaviour is made, in order of preference:

1. our own Layer for one of t3's Effect services;
2. a **Shadow**: a bundler alias that replaces a whole module;
3. a **Patch** file, applied in memory at bundle time (ADR-0020).

Beside these sit **Build shims**: import-scoped aliases of Node builtins, stubs for dependencies that do something workerd forbids at module load, and build-time defines (`import.meta.url` and friends). They are counted apart from Shadows. The step 0 spike needed 1 Patch, 0 Shadows and six Build shims. Step 1 keeps 1 Patch and 0 Shadows; its Build shims are the import-scoped `node:fs`/`fs`/`node:fs/promises`/`fs/promises` and `node:module`/`module` aliases of t3's modules, the `node:sea` stub, the generated `@anthropic-ai/claude-agent-sdk` stub and the three `import.meta` defines, plus one diagnostic transform that changes no behaviour: the module-state probe, which registers t3's module-level mutable bindings for the twice-in-one-isolate boot check (ADR-0003). `apps/environment/build.ts` writes the counts to `dist/build-report.json` on every build, and refuses to build when a Patch fails `git apply --check`.

Most of the Node-only code (`server.ts`, the platform Layers) is never imported, because we write our own composition root. The outer workspace's catalog, overrides and patched dependencies are generated from t3's `pnpm-workspace.yaml`, so we resolve the same versions t3 does (toolchain in ADR-0019).

## Considered Options

- **A straight fork with our app in-tree**: no workspace mechanics, but edits in place cost nothing, so the fork drifts silently.
- **A vendored subtree**: easier to hack on, harder to rebase.

## Refinement (step 2a, M2)

The order is a preference by default, not a rule over size: **a Patch beats a large Shadow when the change is tiny**, because `git apply --check` flags drift in the lines the Patch touches on every bump, while a Shadow of a large module silently freezes all of it. Step 2a's `0002-new-project-root-is-w.patch` changes one line of `ManagedProjectFolders` (the named-projects root becomes `/w`); the Shadow it replaces would have copied 472 lines. Evidence: `steps-evidence-1:docs/steps/step-2a/m2-new-project.png` (New project creates `/w/<name>` with an initial commit), the bump's `git apply --check`. Counts after step 2a part 1: Shadows 1 (`builtInDrivers`), Patches 2.

## Counts after step 4a

Shadows 2: `builtInDrivers` (now registering the Codex and Pi CLI drivers too) and `processGroup` (`@t3tools/provider-core/server/processGroup`, imported by package subpath, so the Shadow plugin also resolves bare `@t3tools/*` specifiers): t3's pi adapter signals its process group with `process.kill`, which cannot reach a Container, so a process channel pid is signalled through the channel instead. Patches 3: `0003-provider-session-idle-10-minutes.patch` (one line of `runtimeLayer.ts`: `ProviderSessionManager.layerWithOptions({ idleTimeoutMs: 10 minutes })`), chosen over a Shadow of the 300-line runtime layer. Build shims: the `node:fs` alias now skips `provider-pi/src/server/mcpExtensionSource.ts`, whose `node:fs` import is the text of a program pi runs in the Container (`FS_ALIAS_SKIP`).

## Counts after step 4b

Unchanged: Shadows 2 (`builtInDrivers` registers Claude Code and OpenCode too; `processGroup` now also stops their process groups, through t3's `AcpSessionRuntime`), Patches 3, no new Build shim (`@t3tools/provider-acp` and `effect-acp` were already in the Worker through `AcpRegistrySupport`). Everything else is a Layer: our flavors passed to t3's exported `makeAcpAdapterV2`, a runtime wrapper around t3's `AcpSessionRuntime`, and one composition departure (t3's idle compaction worker is not started, `composition.ts`). `reg/claudeAcp.ts`'s subagent extractors are imported by source path (not a package export).

## Counts after the parity batch (G7, G4, G12)

Shadows 2 (unchanged), Patches 4: `0004-scratch-root-is-a-workspace.patch` (parity G4) changes one line of `ManagedProjectFolders`, the No project folder, to `/w/t3-scratch`, so scratch threads run in a Workspace. A Layer could not do it: `ManagedProjectFolders` is built inside t3's private runtime graph (`orchestration-v2/runtimeLayer.ts`) from the one `ServerConfig`, whose `baseDir` everything else reads too, and the Shadow would copy 515 lines. The review guide's scratch checkout (G7) and the webhook origin and PR-watch wake (G12) are Layers and our own code. Evidence: `docs-archive-1:docs/steps/parity-batch.md`.

## Counts after parity batch 2 (G8, G13, the Storage page, OTLP)

Shadows 2 (unchanged; `builtInDrivers` now also lists usage readers in `BUILT_IN_USAGE_DRIVERS`), Patches 4 (unchanged). The rest are Layers over t3's services (`UsageLimitSources`, `AcpRegistryCatalog`, `DatabaseStorage`) and `ServerConfig` fields built from t3's own settings parser. Evidence: `docs-archive-1:docs/steps/parity-batch-2.md`.

## Counts after G11 (previews)

Shadows 4, Patches 5.

- Shadow `apps/server/src/preview/ServerBrowserContexts.ts`: a class `ServerBrowser.make` builds with `new`, whose whole job is getting Playwright browsers, which is exactly the seam.
- Shadow `apps/server/src/htmlRender/publicProxy.ts`: workerd has no `node:net` server, and Browser Run's egress stands in for its guard. It replaces the plan's Shadow of `headlessChrome.ts` (638 lines), which stays stock behind a CDP bridge in our process router (a Layer).
- Patch `0005-server-browser-context-thread.patch`: one argument at the one `contextFor` call, the tab's thread. A Shadow of the 3,011-line `ServerBrowser.ts` would be far worse.

Port discovery, `PreviewBrowser` and agent browser access are Layers, or the removal of ours. Evidence: `docs-archive-1:docs/steps/previews.md`.

## Counts after SPI-1162 (Model endpoints)

Shadows 4 (unchanged), Patches 6.

- Patch `0006-endpoint-models-are-not-retained.patch`: one line at the top of `ProviderRegistry.ts`'s `shouldRetainMissingProviderModels`, so `piDurable` and the CLI drivers (`codex`, `claudeAgent`, `opencode`, `pi`, since SPI-1176) retain no model they stopped listing: a removed Model endpoint's models leave the picker, and a provider in the setup state lists none. No Layer reaches the registry's merge, and a Shadow would copy the 1,194-line file. Evidence: `docs-archive-1:docs/steps/spi-1162.md`.

## Counts after the Settings server (SPI-1195)

Shadows 4 (unchanged), Patches 7.

- Patch `0007-pi-relay-tools-are-judged-by-the-relay.patch` (SPI-1076): retired in 2026-12 when the Direct MCP host and CLI MCP relay were replaced by stock t3's MCP gateway and in-process `/mcp/up/settings`.

## Counts after in-app updates (ADR-0037)

Shadows 4 (unchanged), Patches 7 (unchanged). One new Build shim: the **Server version stamp** (`serverVersionStamp` in
`apps/environment/build.ts`), which serves t3's `apps/server/package.json` with the pin's version
(`apps/environment/serverVersion.ts`), as t3's release CI writes it into the manifest before it builds. It replaces no
module and changes no code, only the manifest's `version`, so every reader of `packageJson.version` (15 importing
modules at `v0.1.11-nightly.20261117.4825`) reports the pin. Counted in `dist/build-report.json` as
`buildShims.manifestStamps` (the files and their importers). Everything else is a Layer: t3flare's `ServerSelfUpdate`
and `ServiceLauncherClient` in place of t3's (`apps/environment/src/updates/selfUpdate.ts`), and the CLI drivers'
maintenance capabilities.

## Counts after SPI-1182

Shadows 4 (unchanged), Patches 8.

- Patch `0008-git-errors-keep-t3flares-reason.patch`: one helper beside `gitFailureDetail` and two call sites in `GitVcsDriverCore.ts`, so the `GitCommandError` that `executeGit` and `executeRaw` build carries the text of the router's `fatal: t3flare: ` stderr lines, and nothing else of stderr; see U99 in `docs/upstream-fragility.md`. A Layer cannot reach it: the text is dropped inside `executeGit`, before any service boundary, and `GitVcsDriver` is also built inside t3's private runtime graph. A Shadow would copy the 6,000-line file.

## Counts after SPI-1391

Shadows 4 (unchanged), Patches 9.

- Patch `0009-terminal-history-lives-in-its-log.patch`: t3's terminal `Manager.ts` keeps each Terminal's history in its log file, not in memory. Memory holds only output not yet written; a snapshot reads the log's tail (`readHistoryTail`) and that output. The client protocol is unchanged. See U107 in `docs/upstream-fragility.md`. A Layer cannot reach it: `makeWithOptions` takes no history store, and the history lives in the session state its closure owns. A Shadow would copy the 3,960-line file.

## Counts after SPI-1375

Shadows 4 (unchanged), Patches 10.

- Patch `0010-git-output-cap-reaches-the-router.patch`: one entry in the env `executeRaw` in `GitVcsDriverCore.ts` spawns git with, `T3FLARE_GIT_MAX_OUTPUT_BYTES`, the call's `maxOutputBytes`, so the process router can ask the Workspace for the head of git's output just past t3's cap rather than take computer's silent 64 KiB tail; see U108 in `docs/upstream-fragility.md`. A Layer cannot reach it: the spawner (ours) sees only the command, its args, cwd and env, and the cap is a local of `executeRaw`; a Layer over `GitVcsDriver` would see only outside callers' `execute`, while t3's own reads go through `executeGit` to the inner `execute` closure, before any service boundary. A Shadow would copy the 6,600-line file.

## Counts after the secret files fix

Shadows 4 (unchanged), Patches 11.

- Patch `0011-secret-files-go-where-the-thread-runs.patch`: an optional `placeThreadFile` on t3's `ServerSecretStore`, which `SecretRequests`'s `saveToFile` and `savePasted` call in place of their write to `<directory>/files`; our store, which has no directory, writes the file in the thread's Workspace; see U111 in `docs/upstream-fragility.md`. A Layer cannot reach it: `SecretRequests` is built inside t3's private runtime graph (`orchestration-v2/runtimeLayer.ts`), and the store's hook is the one seam t3flare provides; t3's file system cannot be it, since it does not know the thread. A Shadow would copy the 400-line module.

## Counts after Environment DO hibernation (2026-12-07)

Shadows 7, Patches 11 (unchanged). Three small leaf-module Shadows eliminate per-second background loops inside workerd, where `node:fs.watch` and `node:v8` heap statistics are unavailable and Cloudflare's WebSocket Hibernation API owns socket liveness:

- Shadow `apps/server/src/watchDirectoryReplacements.ts` (`apps/environment/src/shadows/watchDirectoryReplacements.ts`): replaces the 1 s `Stream.tick` `fs.stat` fallback loop with `Stream.empty`, since the State directory in DO SQLite is never replaced externally; see [U118](../upstream-fragility.md#u118-environment-do-hibernation-shadows-hostresources-layer-and-hibernatable-ws-frame-classification).
- Shadow `apps/server/src/socketHeartbeat.ts` (`apps/environment/src/shadows/socketHeartbeat.ts`): makes `withSocketHeartbeat` a pass-through; Cloudflare's edge auto-pong handles Effect RPC `Ping`/`Pong` without a 20 s server write loop (ADR-0002).
- Shadow `apps/server/src/observability/HeapAttribution.ts` (`apps/environment/src/shadows/heapAttribution.ts`): replaces the 1 s `node:v8` heap sampler and open-span tracking map with a pass-through tracer and `Effect.void` runner (forking no fiber), since workerd has no `node:v8` heap statistics.

`HostResources.layer` is replaced by a Layer (`apps/environment/src/t3/composition.ts`) reporting calm host pressure with `Stream.never` instead of polling `/proc` and `/sys` every 5 s.

## Counts after t3code v0.1.16 (2026-12-13)

Shadows 8, Patches 10 (patch `0007` was retired earlier; `0003` rebased).

- Shadow `apps/server/src/peer/PeerNameLookup.ts` (`apps/environment/src/shadows/peerNameLookup.ts`): stock `PeerLinks` unconditionally invokes `PeerNameLookup.makeWorkerResolver` (spawning a Node child process) and `PeerNameLookup.makeFetch` (`createRequire("undici")`) at layer construction; the Shadow delegates peer requests directly to workerd's native `globalThis.fetch` (see [U45](../upstream-fragility.md#u45-the-cause-stripping-layer-over-t3s-peerlinks-spi-1061)).

## Counts after raising `maxBatchThreads` to 100

Shadows 8 (unchanged), Patches 11.

- Patch `0012-raise-max-batch-threads-to-100.patch`: raises `create_threads`'s batch cap from 20 to 100 in both `OrchestratorMcpService.ts` (`features.maxBatchThreads`) and `packages/contracts/src/orchestratorMcp.ts` (`OrchestratorMcpCreateThreadsInput`'s `Schema.isMaxLength`); see [U125](../upstream-fragility.md#u125-patch-0012-create_threads-batch-limit-raised-to-100). A Layer cannot reach either literal, and Shadows would copy the 4,878-line service and 1,321-line contracts module.
