// Our composition root for t3's server (ADR-0001): the layer graph of
// t3code/apps/server/src/server.ts, with the Node platform swapped for the Durable
// Object's and the host-bound features left out or stubbed. server.ts's layers are
// module-private, so this file restates the ones we keep; each departure is marked
// `t3flare:`.
import type { DurableObjectStorage } from "@cloudflare/workers-types";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import { CALM_HOST_PRESSURE } from "@t3tools/contracts/resourceTelemetry";
import * as Clock from "effect/Clock";
import * as Option from "effect/Option";
import { isAgentMcpServerOff } from "@t3tools/shared/agentTools";
import * as OtelEnvironment from "@t3tools/shared/otelEnvironment";
import * as NetService from "@t3tools/shared/Net";
import * as RelayClient from "@t3tools/shared/relayClient";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as OpenCodeRuntime from "@t3tools/provider-opencode/server/OpenCodeRuntime";
import * as OpenCodeServerLedger from "@t3tools/provider-opencode/server/OpenCodeServerLedger";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as MuseUsageHome from "@t3tools/provider-muse/server/MuseUsageHome";
import * as CursorAccountReader from "@t3tools/provider-cursor/server/CursorAccountReader";
import * as CursorUsageAccounts from "@t3tools/provider-cursor/server/CursorUsageAccounts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as LogLevel from "effect/LogLevel";
import * as References from "effect/References";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpRouter, HttpServer } from "effect/http";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as EnvironmentKeys from "t3/src/cloud/environmentKeys.ts";
import * as AssetSigner from "t3/src/assets/AssetSigner.ts";
import * as WorkspacePreviewRevisions from "t3/src/assets/WorkspacePreviewRevisions.ts";
import * as MilestoneHub from "t3/src/milestones/MilestoneHub.ts";
import * as OrchestrationMilestones from "t3/src/milestones/OrchestrationMilestones.ts";
import * as WorkflowForge from "t3/src/workflows/WorkflowForge.ts";
import * as ProviderMaintenanceRunner from "t3/src/provider/providerMaintenanceRunner.ts";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as DatabaseStorage from "t3/src/persistence/DatabaseStorage.ts";
import * as StorageCleanup from "t3/src/storageCleanup.ts";
import * as PullRequestSyncReactor from "t3/src/orchestration-v2/PullRequestSyncReactor.ts";
import * as AgentPullRequestEnds from "t3/src/orchestration-v2/AgentPullRequestEnds.ts";
import * as PullRequestWatchReactor from "t3/src/orchestration-v2/PullRequestWatchReactor.ts";
import * as ThreadCommandExecutor from "t3/src/orchestration-v2/ThreadCommandExecutor.ts";
import * as DelegatedTaskQuestionReactor from "t3/src/orchestration-v2/DelegatedTaskQuestionReactor.ts";
import * as BackgroundPolicy from "t3/src/background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "t3/src/background/HostPowerMonitor.ts";
import * as ServerConfig from "t3/src/config.ts";
import * as ServerHttp from "t3/src/http.ts";
import * as Ws from "t3/src/ws.ts";
import * as AgentScopeLive from "t3/src/process/agentScope.ts";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as ProviderProcesses from "t3/src/process/providerProcesses.ts";
import * as ExternalLauncher from "t3/src/process/externalLauncher.ts";
import * as PullRequestHttp from "t3/src/pullRequest/http.ts";
import * as PreviewHttp from "t3/src/preview/http.ts";
import * as ThreadBrowser from "t3/src/preview/ThreadBrowser.ts";
import * as SpeechCleanupTagger from "t3/src/speech/cleanup/CleanupTagger.ts";
import * as SpeechModelStore from "t3/src/speech/SpeechModelStore.ts";
import * as LocalSpeechSynthesis from "t3/src/speech/LocalSpeechSynthesis.ts";
import * as MathSpeech from "t3/src/speech/MathSpeech.ts";
import * as SpeechAligner from "t3/src/speech/SpeechAligner.ts";
import * as SpeechService from "t3/src/speech/SpeechService.ts";
import * as CloudSpeech from "t3/src/speech/CloudSpeech.ts";
import { speechHttpApiLayer } from "t3/src/speech/http.ts";
import * as OpenRouterSignIn from "t3/src/speech/OpenRouterSignIn.ts";
import * as SpeechSynthesisStreams from "t3/src/speech/synthesisStreams.ts";
import * as PullRequestService from "t3/src/pullRequest/PullRequestService.ts";
import * as IssueService from "t3/src/issue/IssueService.ts";
import * as IssueTrackerConnections from "t3/src/issue/IssueTrackerConnections.ts";
import * as IssueTrackerBindings from "t3/src/persistence/IssueTrackerBindings.ts";
import * as PullRequestFilesViewed from "t3/src/persistence/PullRequestFilesViewed.ts";
import * as PullRequestReviewGuides from "t3/src/persistence/PullRequestReviewGuides.ts";
import * as PullRequestReviewGuideService from "t3/src/pullRequest/PullRequestReviewGuideService.ts";
import * as ServerLifecycleEvents from "t3/src/serverLifecycleEvents.ts";
import * as AnalyticsService from "t3/src/telemetry/AnalyticsService.ts";
import * as DelegatedTaskAnalytics from "t3/src/telemetry/DelegatedTaskAnalytics.ts";
import * as ProviderUsageAnalytics from "t3/src/telemetry/ProviderUsageAnalytics.ts";
import * as ModelManifest from "t3/src/provider/ModelManifest.ts";
import * as ResetCreditCoordinator from "t3/src/provider/resetCreditCoordinator.ts";
import * as ProviderHostLive from "t3/src/provider/ProviderHostLive.ts";
import * as DocumentText from "t3/src/provider/DocumentText.ts";
import * as CheckpointDiffQuery from "t3/src/checkpointing/CheckpointDiffQuery.ts";
import * as NativeChildWorkQuery from "t3/src/orchestration-v2/NativeChildWorkQuery.ts";
import * as CheckpointStore from "t3/src/checkpointing/CheckpointStore.ts";
import * as SourceControlBuiltInDrivers from "t3/src/sourceControl/builtInDrivers.ts";
import * as SourceControlSignIn from "t3/src/sourceControl/SourceControlSignIn.ts";
import { sourceControlDefinitions } from "t3/src/sourceControl/sourceControlDefinitions.ts";
import * as TextGeneration from "t3/src/textGeneration/TextGeneration.ts";
import * as SecretCheck from "t3/src/secrets/SecretCheck.ts";
import * as SecretResolver from "t3/src/secrets/SecretResolver.ts";
import * as ProviderInstanceRegistryHydration from "t3/src/provider/ProviderInstanceRegistryHydration.ts";
import * as ProjectSettingsOverrideSweep from "t3/src/provider/ProjectSettingsOverrideSweep.ts";
import * as TerminalLayer from "../terminal/layer.ts";
import * as PreviewBrowserLayer from "../preview/previewBrowser.ts";
import { layerServerBrowserNotesInput } from "../preview/previewInput.ts";
import * as PortDiscoveryLayer from "../preview/portDiscovery.ts";
import * as McpHttpServer from "t3/src/mcp/McpHttpServer.ts";
import * as PeerForwarding from "t3/src/peer/PeerForwarding.ts";
import * as PeerClientPairing from "t3/src/peer/PeerClientPairing.ts";
import * as PeerClientPairingHttp from "t3/src/peer/http.ts";
import * as PeerThreadRelay from "t3/src/peer/PeerThreadRelay.ts";
import * as LinkThreadHttp from "t3/src/peer/linkThreadHttp.ts";
import * as RemoteDelegation from "t3/src/peer/RemoteDelegation.ts";
import * as PeerLinkRequests from "t3/src/peer/PeerLinkRequests.ts";
import * as ThreadHandoff from "t3/src/peer/handoff/ThreadHandoff.ts";
import * as PeerLinks from "t3/src/peer/PeerLinks.ts";
import * as PeerMcpClient from "t3/src/peer/PeerMcpClient.ts";
import * as McpSessionRegistry from "t3/src/mcp/McpSessionRegistry.ts";
import * as AgentMcpServers from "t3/src/mcp/AgentMcpServers.ts";
import * as PreviewAutomationBroker from "t3/src/mcp/PreviewAutomationBroker.ts";
import * as DeviceService from "t3/src/device/DeviceService.ts";
import * as PreviewManager from "t3/src/preview/Manager.ts";
import * as ServerBrowser from "t3/src/preview/ServerBrowser.ts";
import * as ServerBrowserStream from "t3/src/preview/ServerBrowserStream.ts";
import * as PreviewAgentActivity from "t3/src/preview/PreviewAgentActivity.ts";
import * as DesktopBrowserChannel from "t3/src/preview/DesktopBrowserChannel.ts";
import * as ProcessRunner from "t3/src/processRunner.ts";
import * as GitManager from "t3/src/git/GitManager.ts";
import * as EnvironmentTheme from "t3/src/environmentTheme.ts";
import * as HomeWidgets from "t3/src/homeWidgets.ts";
import * as Keybindings from "t3/src/keybindings.ts";
import * as ServerRuntimeStartup from "t3/src/serverRuntimeStartup.ts";
import * as AgentAwarenessRelay from "t3/src/relay/AgentAwarenessRelay.ts";
import * as ServerSettings from "t3/src/serverSettings.ts";
import * as ProjectEnrichmentService from "t3/src/project/ProjectEnrichmentService.ts";
import * as NativeAppIconResolver from "t3/src/assets/NativeAppIconResolver.ts";
import * as AntigravityInstallation from "t3/src/provider/AntigravityInstallation.ts";
import * as ProviderInstallation from "t3/src/provider/providerInstallation.ts";
import * as VendorCliInstallation from "t3/src/provider/VendorCliInstallation.ts";
import * as CodexInstallation from "t3/src/provider/CodexInstallation.ts";
import * as ProviderInstallationGate from "t3/src/provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "t3/src/provider/ProviderInstanceRegistry.ts";
import * as ProviderAdapterRegistry from "t3/src/orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRegistry from "t3/src/provider/ProviderRegistry.ts";
import * as ProviderUsageLimitsIngestion from "t3/src/provider/ProviderUsageLimitsIngestion.ts";
import { EMPTY_ENDPOINTS } from "@t3flare/models/endpoints";
import * as LimitSources from "../usage/limitSources.ts";
import { layerAcpRegistry } from "../provider/acpRegistry.ts";
import * as DurableObjectDatabaseStorage from "./databaseStorage.ts";
import * as DeletionWake from "./deletionWake.ts";
import { layerDelegateBaseFetch } from "./delegateBaseFetch.ts";
import { layerWorktreeCreateRetry } from "./worktreeCreateRetry.ts";
import { layerCloudHandoffGit, layerCloudHandoffImport } from "./handoffGit.ts";
import * as ProviderTokens from "./providerTokens.ts";
import * as RepositoryLookup from "./repositoryLookup.ts";
import { otlpConfigFromSettings } from "./otlp.ts";
import * as ProjectFaviconResolver from "t3/src/project/ProjectFaviconResolver.ts";
import * as T3ProjectFileLoader from "t3/src/project/T3ProjectFileLoader.ts";
import * as RepositoryIdentityResolver from "t3/src/project/RepositoryIdentityResolver.ts";
import * as WorkspaceEntries from "t3/src/workspace/WorkspaceEntries.ts";
import * as KnownWorkspaces from "t3/src/workspace/KnownWorkspaces.ts";
import * as WorkspaceFileSystem from "t3/src/workspace/WorkspaceFileSystem.ts";
import * as WorkspaceFolders from "t3/src/workspace/WorkspaceFolders.ts";
import * as LayoutCommandApprovals from "t3/src/workspace/LayoutCommandApprovals.ts";
import * as LayoutCommandApprovalWrites from "t3/src/workspace/LayoutCommandApprovalWrites.ts";
import * as TaskFolders from "t3/src/workspace/TaskFolders.ts";
import * as TaskFolderStore from "t3/src/workspace/TaskFolderStore.ts";
import * as WorkspacePaths from "t3/src/workspace/WorkspacePaths.ts";
import * as VcsDriverRegistry from "t3/src/vcs/VcsDriverRegistry.ts";
import * as VcsProjectConfig from "t3/src/vcs/VcsProjectConfig.ts";
import * as VcsProcess from "t3/src/vcs/VcsProcess.ts";
import * as VcsProvisioningService from "t3/src/vcs/VcsProvisioningService.ts";
import * as VcsStatusBroadcaster from "t3/src/vcs/VcsStatusBroadcaster.ts";
import * as VcsAutomaticFetchInterval from "t3/src/vcs/VcsAutomaticFetchInterval.ts";
import * as UsageLimitSources from "t3/src/usage/UsageLimitSources.ts";
import * as ProjectCloneTracker from "t3/src/project/ProjectCloneTracker.ts";
import * as GitWorkflowService from "t3/src/git/GitWorkflowService.ts";
import * as ReviewService from "t3/src/review/ReviewService.ts";
import * as SourceControlProviderRegistry from "t3/src/sourceControl/SourceControlProviderRegistry.ts";
import * as PullRequestReadCache from "t3/src/pullRequest/PullRequestReadCache.ts";
import * as WorktreeSetupTracker from "t3/src/project/WorktreeSetupTracker.ts";
import * as Observability from "t3/src/observability/Observability.ts";
import * as ServerEnvironment from "t3/src/environment/ServerEnvironment.ts";
import * as DirectEndpoints from "t3/src/environment/DirectEndpoints.ts";
import * as PrivateNetworkListener from "t3/src/environment/PrivateNetworkListener.ts";
import * as RemoteOpenTargets from "t3/src/environment/RemoteOpenTargets.ts";
import * as AuthHttp from "t3/src/auth/http.ts";
import * as CodexManagedTokenBroker from "t3/src/provider/CodexManagedTokenBroker.ts";
import * as WebhookRoute from "t3/src/scheduledTasks/webhookRoute.ts";
import * as RelayDeliveryProof from "t3/src/scheduledTasks/RelayDeliveryProof.ts";
import * as HeldHooksWaker from "t3/src/relay/HeldHooksWaker.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpSignInNotices from "t3/src/mcp/McpSignInNotices.ts";
import * as McpOAuth from "t3/src/auth/McpOAuth.ts";
import * as McpOAuthHttp from "t3/src/auth/mcpOAuthHttp.ts";
import { ScheduledTaskWebhookOrigin } from "t3/src/scheduledTasks/ScheduledTaskService.ts";
import * as EnvironmentAuth from "t3/src/auth/EnvironmentAuth.ts";
import * as CloudHttp from "t3/src/cloud/http.ts";
import * as CloudLink from "t3/src/cloud/CloudLink.ts";
import * as ConnectReachability from "t3/src/cloud/ConnectReachability.ts";
import * as RelayTracing from "t3/src/cloud/relayTracing.ts";
import * as CloudManagedEndpointRuntime from "t3/src/cloud/ManagedEndpointRuntime.ts";
import * as RelayClientLedger from "t3/src/cloud/RelayClientLedger.ts";
import * as CloudCliTokenManager from "t3/src/cloud/CliTokenManager.ts";
import * as ProcessDiagnostics from "t3/src/diagnostics/ProcessDiagnostics.ts";
import * as HostResources from "t3/src/resourceTelemetry/HostResources.ts";
import * as ProcessResourceMonitor from "t3/src/diagnostics/ProcessResourceMonitor.ts";
import * as TraceDiagnostics from "t3/src/diagnostics/TraceDiagnostics.ts";
import * as TriageService from "t3/src/triage/TriageService.ts";
import * as DesktopTelemetryReceiver from "t3/src/resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as NativeTelemetryClient from "t3/src/resourceTelemetry/NativeTelemetryClient.ts";
import * as ResourceAttribution from "t3/src/resourceTelemetry/ResourceAttribution.ts";
import * as ResourceMonitorBinary from "t3/src/resourceTelemetry/ResourceMonitorBinary.ts";
import * as ProcessGroupMetrics from "t3/src/resourceTelemetry/ProcessGroupMetrics.ts";
import * as ResourceTelemetry from "t3/src/resourceTelemetry/ResourceTelemetry.ts";
import * as AntigravityUsage from "t3/src/provider/Drivers/AntigravityUsage.ts";
import * as UsageService from "t3/src/usage/UsageService.ts";
import * as WrappedService from "t3/src/wrapped/WrappedService.ts";
import * as CodexUsageHistory from "t3/src/usage/CodexUsageHistory.ts";
import * as RuntimeLayer from "t3/src/orchestration-v2/runtimeLayer.ts";
import * as ThreadViewers from "t3/src/orchestration-v2/ThreadViewers.ts";
import * as ProjectStore from "t3/src/orchestration-v2/ProjectStore.ts";
import * as ThreadSearch from "t3/src/orchestration-v2/ThreadSearch.ts";
import * as PendingSettleScripts from "t3/src/orchestration-v2/PendingSettleScripts.ts";
import * as ThreadSettlementService from "t3/src/orchestration-v2/ThreadSettlementService.ts";
import * as ThreadPullRequestService from "t3/src/orchestration-v2/ThreadPullRequestService.ts";
import * as ThreadIssueService from "t3/src/orchestration-v2/ThreadIssueService.ts";
import * as RunFinalizationService from "t3/src/orchestration-v2/RunFinalizationService.ts";
import * as ProjectionMaintenance from "t3/src/orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStoreV2 from "t3/src/orchestration-v2/ProjectionStore.ts";
import * as OrchestrationHttp from "t3/src/orchestration-v2/http.ts";
import * as ProjectHttp from "t3/src/project/http.ts";
import * as ServerActivation from "t3/src/serverActivation.ts";
import { runMigrations } from "t3/src/persistence/Migrations.ts";

import * as DoHttpServer from "../platform/httpServer.ts";
import type { HibernatingSocketHub } from "../platform/hibernatingSockets.ts";
import * as DoServices from "../platform/services.ts";
import * as WorkspaceLayers from "../workspace/layers.ts";
import * as WorkspaceCheckpoints from "../workspace/checkpoints.ts";
import * as DoSql from "../platform/sql.ts";
import * as SecretStore from "../platform/secretStore.ts";
import { threadWorkspaceFrom } from "../preview/portDiscovery.ts";
import { workspaceRpc } from "../agents/workspaceClient.ts";
import * as RedactingConsole from "../host/redactingConsole.ts";
import { environmentServices } from "../agents/bindings.ts";
import { webhookBaseUrl } from "./webhookOrigin.ts";
import { layerFlareTheme } from "./flareTheme.ts";
import { resolveLogLevel } from "./logLevel.ts";
import { cloudCapabilities } from "./capabilities.ts";
import * as CloudSelfUpdate from "../updates/selfUpdate.ts";
import { layerManagedPolicy } from "./managedPolicy.ts";
import {
  type InternalSettingsMcpHandler,
  layerCloudMcpClientOAuth,
  layerCloudMcpGateway,
  layerCloudMcpGatewayHttp,
  layerCloudMcpGatewayPrewarmer,
  layerCloudMcpServerIcons,
  makeGatewayFetch,
  type McpGatewayFetchBinding,
} from "./mcpGateway.ts";
import { SETTINGS_MCP_INTERNAL_URL, SETTINGS_SERVER } from "@t3flare/harness-registry/mcp";
import { layerPeerLinksWithoutCause } from "./peerLinks.ts";
import * as ConnectService from "../connect/service.ts";
import { CONNECT_PUBLISH_LOG_KEPT, TRACE_BATCH_WINDOW_MS, TRACE_FILES, TRACE_KIB } from "@t3flare/harness-registry";
import { makePublishRecorder } from "../connect/recorder.ts";
import {
  layerFollowTextGenerationModel,
  layerPinFastWorktreeCheckoutOff,
  layerSeedTextGenerationModel,
} from "../agents/seedSettings.ts";
import { WORKTREES_ROOT } from "@t3flare/workspace-client";

export interface CompositionOptions {
  readonly storage: DurableObjectStorage;
  /** Hibernatable WebSocket hub from `EnvironmentDO` (ADR-0002). */
  readonly sockets: HibernatingSocketHub;
  /**
   * t3's bootstrap token for the first pairing, from a Worker secret (ADR-0010). Set only while an admin
   * route has armed pairing; otherwise t3 seeds no bootstrap grant.
   */
  readonly bootstrapToken: string | undefined;
  /**
   * The public host the Environment is reached on. Setting it makes t3's auth policy `remote-reachable`
   * (a host that is not loopback); without it t3 assumes `loopback-browser`.
   */
  readonly host: string;
  /** Step 3+: the publish-only T3 Connect link's policy (ADR-0025). */
  readonly connect: ConnectService.ConnectPolicy;
  /** ADR-0028: bindings-free `t3flare-mcp` Worker entrypoint for t3's MCP gateway, OAuth client, and icon lookups. */
  readonly mcpGatewayFetch?: McpGatewayFetchBinding | undefined;
  /** ADR-0028 / ADR-0035: in-process Streamable HTTP handler for `/mcp/up/settings`. */
  readonly settingsMcp?: InternalSettingsMcpHandler | undefined;
  /** Optional `T3FLARE_LOG_LEVEL` override for t3's Effect `MinimumLogLevel` (default `"Warn"`). */
  readonly logLevel?: string | undefined;
}

/** One-time seed marker so `mcpServers.settings` is seeded once and respects later disables/deletes. */
const SETTINGS_MCP_SEEDED_KEY = "t3flare:settings-mcp-seeded";

/** Where the publish recorder keeps its last events (step 3+). */
const PUBLISHES_KEY = "t3flare:connect-publishes";
/** Each live thread's last published phase, apart from the log (SPI-1366): the republish after a boot reads it. */
const PUBLISHED_PHASES_KEY = "t3flare:connect-published-phases";

/** The State directory's root in DO SQLite (ADR-0007). */
export const BASE_DIR = "/t3";

// find-my-way refuses (404) a route parameter longer than `maxParamLength` (its default 100; escaped MCP handoff
// provenance is longer). A fixed value (SPI-1367): Cloudflare Workers refuse a request URL over 16 KB before it reaches
// the router, so no parameter can be longer and the router's own cap never binds first.
const HTTP_ROUTER_CONFIG = { maxParamLength: 16 * 1024 } as const;

export const make = (options: CompositionOptions) => {
  const logLevel = resolveLogLevel(options.logLevel);
  const httpServer = DoHttpServer.make(options.sockets);
  const gatewayFetch = makeGatewayFetch(options.mcpGatewayFetch);
  // t3flare: the outcome of each T3 Connect publish, read from t3's own log events (step 3+, plan section 4.4).
  const publishRecorder = makePublishRecorder(
    {
      read: () => options.storage.kv.get(PUBLISHES_KEY),
      write: (entries) => options.storage.kv.put(PUBLISHES_KEY, entries),
      readPhases: () => options.storage.kv.get(PUBLISHED_PHASES_KEY),
      writePhases: (phases) => options.storage.kv.put(PUBLISHED_PHASES_KEY, phases),
    },
    // SPI-1366, SPI-1387: a fixed count.
    () => CONNECT_PUBLISH_LOG_KEPT,
  );

  // t3flare: the Node platform (NodeServices, NodeCrypto) becomes the DO's.
  const layerPlatformServices = DocumentText.layer.pipe(Layer.provideMerge(DoServices.layer));

  // t3flare: ServerConfig is built here, not from CLI flags. The State directory lives
  // under BASE_DIR in DO SQLite; the bootstrap token comes from the Worker secret.
  const layerConfig = Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const derived = yield* ServerConfig.deriveServerPaths(BASE_DIR, undefined);
      yield* ServerConfig.ensureServerDirectories(derived);
      // t3's file secret store creates `secretsDir`; ours keeps secrets and replay markers in DO KV (pruned by
      // `EnvironmentDO.runSweep`, ADR-0010, U122), while keeping the directory present for `serverInternalPaths.ts`.
      yield* (yield* FileSystem.FileSystem).makeDirectory(derived.secretsDir, { recursive: true });
      // The home directory t3 offers when browsing for a project folder (HostProcess.HomeDirectory).
      yield* (yield* FileSystem.FileSystem).makeDirectory(`${BASE_DIR}/home`, { recursive: true });
      // t3flare: the trace file's size and older files kept (SPI-1367, SPI-1387: fixed for the isolate's memory).
      const savedSettings = yield* (yield* FileSystem.FileSystem)
        .readFileString(derived.settingsPath)
        .pipe(Effect.option, Effect.map(Option.getOrUndefined));
      return ServerConfig.ServerConfig.of({
        // t3flare: default to Warn to avoid formatting/redacting every t3 Info log on Workers Logs (T3F-16);
        // `T3FLARE_LOG_LEVEL` overrides when debugging. `traceMinLevel` stays Info for trace files.
        logLevel,
        traceMinLevel: "Info",
        traceTimingEnabled: false,
        // t3flare: coalesce span bursts into DO SQLite appends (`TRACE_BATCH_WINDOW_MS` in harness-registry).
        traceBatchWindowMs: TRACE_BATCH_WINDOW_MS,
        traceMaxBytes: TRACE_KIB * 1024,
        traceMaxFiles: TRACE_FILES,
        // t3flare: the OTLP endpoints the owner saved in t3's settings, read at boot as t3 reads them (`otlp.ts`).
        ...otlpConfigFromSettings(savedSettings),
        otelEnvironment: OtelEnvironment.none,
        cwd: BASE_DIR,
        baseDir: BASE_DIR,
        ...derived,
        // t3flare: worktrees are Workspaces at /w/.wt/<project dir>/<dir> (step 2b, ADR-0008).
        worktreesDir: WORKTREES_ROOT,
        mode: "web",
        autoBootstrapProjectFromCwd: false,
        logWebSocketEvents: false,
        tailscaleServeEnabled: false,
        tailscaleServePort: 443,
        port: 443,
        // t3flare: the Worker's public host, so t3's auth descriptor reports `remote-reachable`.
        host: options.host,
        desktopBootstrapToken: options.bootstrapToken,
        desktopTelemetryFd: undefined,
        desktopTelemetryControlFd: undefined,
        desktopBrowserFd: undefined,
        desktopBrowserControlFd: undefined,
        resourceMonitorPath: undefined,
        staticDir: undefined,
        devUrl: undefined,
        devAllowedOrigins: [],
        noBrowser: true,
        startupPresentation: "browser",
      });
    }),
  ).pipe(Layer.provide(layerPlatformServices));

  // t3flare: SQL is DO SQLite (ADR-0006). t3's Sqlite.layerSetup sets PRAGMAs DO SQLite
  // refuses (journal_mode, synchronous, …), so only its migrations run here.
  const layerPersistence = Layer.effectDiscard(runMigrations().pipe(Effect.withSpan("t3flare.migrations"))).pipe(
    Layer.provideMerge(DoSql.layer(options.storage)),
  );

  // t3flare: a thread's secret files go to its Workspace, where its commands run (patch 0011).
  const layerSecretStore = SecretStore.layer(options.storage, (threadId) => {
    const id = threadWorkspaceFrom(environmentServices().sql)(threadId);
    return id === undefined || environmentServices().workspaces.resolve(id) === undefined
      ? undefined
      : workspaceRpc(id);
  }).pipe(Layer.provide(layerPlatformServices));

  const layerResourceAttribution = ResourceAttribution.layer;
  // t3flare: no event-loop monitor (perf_hooks.monitorEventLoopDelay is not in workerd);
  // EventLoopMonitor is a Reference whose default reports no stalls.
  const layerApplicationObservability = Observability.layer.pipe(Layer.provideMerge(layerResourceAttribution));

  // t3flare: no provider event log files; providers run elsewhere (step 2a).
  const layerProviderEventLoggers = Layer.succeed(
    ProviderEventLoggers.ProviderEventLoggers,
    ProviderEventLoggers.NoOpProviderEventLoggers,
  );

  const layerServerSettings = ServerSettings.layer.pipe(
    Layer.provide(layerSecretStore),
    // t3flare: t3flare's built-in managed policy, not a file on the host (ADR-0023).
    Layer.provideMerge(layerManagedPolicy),
    Layer.provideMerge(layerPersistence),
  );

  const layerNativeTelemetry = NativeTelemetryClient.layer.pipe(Layer.provide(ResourceMonitorBinary.layer));
  const layerDesktopTelemetryReceiver = DesktopTelemetryReceiver.layer.pipe(Layer.provideMerge(layerServerSettings));
  // As t3's `server.ts`: the launcher reads the receiver optionally, so provide it explicitly.
  const layerExternalLauncher = ExternalLauncher.layer.pipe(Layer.provide(layerDesktopTelemetryReceiver));
  const layerResourceTelemetry = ResourceTelemetry.layer.pipe(
    Layer.provideMerge(layerNativeTelemetry),
    Layer.provideMerge(layerDesktopTelemetryReceiver),
  );
  const layerHostPowerMonitor = HostPowerMonitor.layer.pipe(Layer.provide(layerDesktopTelemetryReceiver));
  const layerBackground = BackgroundPolicy.layer.pipe(
    Layer.provide(layerHostPowerMonitor),
    Layer.provideMerge(layerServerSettings),
  );

  // t3flare: t3's usage-limit sources plus one source per subscription endpoint from the limit readings of its answers
  // (SPI-1174).
  const layerUsageLimitSources = LimitSources.layer(() => ({
    store: environmentServices().limits,
    endpoints: () => environmentServices().modelEndpoints?.() ?? EMPTY_ENDPOINTS,
  }));

  const layerUsage = UsageService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        AntigravityUsage.layer,
        MuseUsageHome.layer,
        CodexUsageHistory.layer,
        CursorUsageAccounts.layer.pipe(Layer.provide(CursorAccountReader.layer)),
      ).pipe(Layer.provide(ProviderHostLive.layer.pipe(Layer.provide(layerSecretStore)))),
    ),
    Layer.provide(layerServerSettings),
  );

  // t3flare: the Environment DO has no Linux `/proc` or `/sys/fs/cgroup`; stock `HostResources.layer`
  // polls 7 `/proc` & `/sys` paths through `FileSystem` (DO SQLite `t3flare_files`) every 5 s while any
  // client subscribes to server config (~5,040 wasted SQLite reads/hr). Answer calm pressure with no timer.
  const layerHostResources = Layer.succeed(
    HostResources.HostResources,
    HostResources.HostResources.of({
      read: Clock.currentTimeMillis.pipe(
        Effect.map((sampledAt) => ({
          sampledAt,
          cpuUtilization: null,
          cpuCount: 1,
          availableMemoryBytes: 0,
          totalMemoryBytes: 0,
          diskFreeBytes: null,
          diskTotalBytes: null,
        })),
      ),
      pressure: Stream.never,
      readPressure: Effect.succeed(CALM_HOST_PRESSURE),
    }),
  );

  const layerResourceDiagnostics = Layer.mergeAll(
    layerHostResources,
    layerResourceTelemetry,
    ProcessDiagnostics.layer.pipe(Layer.provide(layerResourceTelemetry)),
    ProcessResourceMonitor.layer.pipe(Layer.provide(layerResourceTelemetry)),
    ProcessGroupMetrics.layer.pipe(Layer.provide(layerResourceTelemetry)),
  );

  // t3flare: no T3 Connect tunnel (ADR-0010, ADR-0011); cloudflared is never installed.
  const layerRelayClient = RelayClient.layerCloudflared({ baseDir: BASE_DIR });

  // t3flare: checkpoints of a Workspace's repo are its Durable Object's (isomorphic-git), not a Container per turn.
  const layerVcsDriverRegistry = WorkspaceCheckpoints.layerVcsDriverRegistry(
    VcsDriverRegistry.layer.pipe(Layer.provide(VcsProjectConfig.layer)),
  );
  // t3flare: t3's GitHub providers run each operation on a GitHub App token for its repo's owner (`providerTokens.ts`).
  // t3flare: every `GitVcsDriver` slot uses `layerWorktreeCreateRetry` (ADR-0001 Layer) so transient DO resets,
  // Container reconnects, and 30 s cold-start timeouts retry on `createWorktree`/`createBranch` without raw
  // `GitVcsDriver.layer` shadowing it in `provideMerge` compositions.
  const layerSourceControlProviderRegistry = ProviderTokens.layerSourceControlProviderRegistry.pipe(
    Layer.provideMerge(SourceControlBuiltInDrivers.layer),
    Layer.provideMerge(layerWorktreeCreateRetry),
    Layer.provideMerge(layerVcsDriverRegistry),
  );

  const layerRepositoryIdentityResolver = Layer.effect(
    RepositoryIdentityResolver.RepositoryIdentityResolver,
    Effect.gen(function* () {
      const registry = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
      return yield* RepositoryIdentityResolver.make({
        refine: Effect.fn(function* (identity: RepositoryIdentity) {
          const claimed = identity.provider !== undefined && identity.provider !== "unknown";
          for (const { kind } of sourceControlDefinitions.definitions) {
            // A host refines only identities it claimed or no host did, so others stay unloaded.
            if (claimed && kind !== identity.provider) continue;
            const provider = yield* registry.get(kind);
            if (provider.refineRepositoryIdentity === undefined) continue;
            const refined = yield* provider.refineRepositoryIdentity({
              identity,
              resolveContext: (input) => registry.resolveHandle(input).pipe(Effect.map((handle) => handle.context)),
            });
            if (refined !== identity) return refined;
          }
          return identity;
        }),
      });
    }),
  ).pipe(Layer.provide(layerSourceControlProviderRegistry), Layer.provide(ProcessRunner.layer));

  const layerPullRequestService = PullRequestService.layer.pipe(
    Layer.provide(ProviderTokens.layerPullRequestProviderRegistry),
    Layer.provide(PullRequestFilesViewed.layer),
    Layer.provide(PullRequestReadCache.layer),
    Layer.provide(layerSourceControlProviderRegistry),
    Layer.provide(SourceControlRateLimit.layer),
  );

  // As t3's `server.ts`: both read the one registry, so a tracker connected in Settings is the instance the listing reads.
  const layerIssueService = Layer.merge(IssueService.layer, IssueTrackerConnections.layer).pipe(
    Layer.provide(Layer.merge(ProviderTokens.layerIssueTrackerRegistry, IssueTrackerBindings.layer)),
  );

  const layerGitManager = GitManager.layer.pipe(
    Layer.provide(Layer.merge(ProjectionStoreV2.layer, ProjectStore.layer)),
    Layer.provide(layerPullRequestService.pipe(Layer.provide(RuntimeLayer.layerProjectService))),
    Layer.provideMerge(RuntimeLayer.layerProjectSetupScriptRunner),
    Layer.provideMerge(WorktreeSetupTracker.layer),
    Layer.provideMerge(layerWorktreeCreateRetry),
    Layer.provideMerge(layerSourceControlProviderRegistry),
    Layer.provideMerge(TextGeneration.layer.pipe(Layer.provide(layerSourceControlProviderRegistry))),
  );
  const layerGit = Layer.empty.pipe(Layer.provideMerge(layerGitManager), Layer.provideMerge(layerWorktreeCreateRetry));
  const layerGitWorkflow = GitWorkflowService.layer.pipe(
    Layer.provideMerge(layerVcsDriverRegistry),
    Layer.provideMerge(layerGit),
  );
  // t3flare: t3's GitHub lookups run on a GitHub App token minted for the repo they name (SPI-1398, `repositoryLookup.ts`).
  const layerSourceControlRepositoryService = RepositoryLookup.layer.pipe(
    Layer.provideMerge(layerWorktreeCreateRetry),
    Layer.provideMerge(layerSourceControlProviderRegistry),
  );
  const layerProjectCloneTracker = ProjectCloneTracker.layer.pipe(Layer.provide(layerSourceControlRepositoryService));
  const layerKnownWorkspaces = KnownWorkspaces.layer.pipe(
    Layer.provide(ProjectStore.layer),
    Layer.provide(layerWorktreeCreateRetry),
  );
  const layerReview = ReviewService.layer.pipe(
    Layer.provideMerge(layerKnownWorkspaces),
    Layer.provideMerge(layerWorktreeCreateRetry),
    Layer.provideMerge(layerVcsDriverRegistry),
  );
  const layerVcs = Layer.empty.pipe(
    Layer.provideMerge(VcsProjectConfig.layer),
    Layer.provideMerge(layerVcsDriverRegistry),
    Layer.provideMerge(VcsProvisioningService.layer.pipe(Layer.provide(layerVcsDriverRegistry))),
    Layer.provideMerge(layerGitWorkflow),
    Layer.provideMerge(layerReview),
    Layer.provideMerge(layerSourceControlRepositoryService),
    Layer.provideMerge(SourceControlSignIn.layer.pipe(Layer.provide(layerSourceControlProviderRegistry))),
    Layer.provideMerge(layerProjectCloneTracker),
    Layer.provideMerge(
      VcsStatusBroadcaster.layer.pipe(
        Layer.provide(layerGitWorkflow),
        Layer.provide(VcsStatusBroadcaster.layerAutoPullPolicy.pipe(Layer.provide(ProjectStore.layer))),
      ),
    ),
  );

  const layerCheckpointStore = CheckpointStore.layer.pipe(Layer.provide(layerVcsDriverRegistry));
  // t3flare (G11, ADR-0031): listeners come from each running Container's own `/proc`, through its Workspace DO.
  const layerPortScanner = PortDiscoveryLayer.layer;
  // t3flare: t3's TerminalManager over our PTY adapter: shells in the Workspace's Container (step 2b, ADR-0021).
  const layerTerminal = TerminalLayer.layer;
  // t3flare: no `PreviewTunnel.layer` (nor its `routeLayer`): it dials this process's loopback, where nothing listens;
  // a Workspace's servers are in its Container (G11). `/api/preview/tunnel` answers 404, as from a server without it.
  const layerPreview = Layer.empty.pipe(Layer.provideMerge(PreviewManager.layer), Layer.provideMerge(layerPortScanner));
  const layerDevice = DeviceService.layer.pipe(
    Layer.provide(layerServerSettings),
    Layer.provide(ProcessRunner.layer),
    Layer.provide(NetService.layer),
  );

  // t3flare: paths in a Workspace (`/w/…`) are its Durable Object's files, over RPC; the stock services keep the rest.
  const layerWorkspaceEntries = WorkspaceLayers.layerWorkspaceEntries(
    WorkspaceEntries.layer.pipe(Layer.provide(WorkspacePaths.layer)),
  );
  const layerWorkspaceFileSystem = WorkspaceLayers.layerWorkspaceFileSystem(
    WorkspaceFileSystem.layer.pipe(
      Layer.provide(WorkspacePaths.layer),
      Layer.provide(layerWorkspaceEntries),
      Layer.provide(layerKnownWorkspaces),
    ),
  );
  const layerWorkspace = Layer.mergeAll(
    WorkspacePaths.layer,
    layerWorkspaceEntries,
    layerWorkspaceFileSystem,
    WorkspaceFolders.layer.pipe(
      Layer.provide(Layer.mergeAll(ProjectStore.layer, TaskFolderStore.layer, layerWorktreeCreateRetry)),
    ),
  );
  const layerProjectFaviconResolver = ProjectFaviconResolver.layer.pipe(
    Layer.provide(WorkspacePaths.layer),
    Layer.provide(T3ProjectFileLoader.layer),
  );

  // t3flare: the capabilities of what the Cloud Environment does (`./capabilities.ts`) and `platform.machine: "cloud"`.
  const layerServerEnvironment = Layer.effect(
    ServerEnvironment.ServerEnvironment,
    Effect.map(ServerEnvironment.make, (environment) =>
      ServerEnvironment.ServerEnvironment.of({
        getEnvironmentId: environment.getEnvironmentId,
        getDescriptor: Effect.map(environment.getDescriptor, (descriptor) => ({
          ...descriptor,
          label: "t3flare",
          platform: { ...descriptor.platform, os: "linux" as const, machine: "cloud" as const },
          // In-app updates (ADR-0037, plan D14): the server Update only where an update target is configured (prod).
          capabilities: cloudCapabilities(
            descriptor.capabilities,
            environmentServices().updates?.configured === true ? { serverSelfUpdate: "respawn" } : {},
          ),
        })),
      }),
    ),
  ).pipe(
    Layer.provideMerge(ServerEnvironment.layerIdentity),
    Layer.provide(ProcessRunner.layer),
    Layer.provide(layerSecretStore),
    Layer.provide(layerServerSettings),
  );

  const layerAuth = EnvironmentAuth.layer.pipe(
    Layer.provideMerge(layerPersistence),
    Layer.provide(layerServerEnvironment),
    Layer.provide(layerSecretStore),
  );

  const untracked = Effect.succeed(Effect.void);
  const layerCloudManagedEndpointRuntime = Layer.mergeAll(
    layerRelayClient,
    CloudManagedEndpointRuntime.layer.pipe(
      Layer.provide(layerSecretStore),
      Layer.provide(layerRelayClient),
      // t3flare (G12): no relay client process is ever started here, so none is tracked; stock's ledger reads `/proc`
      // and `ps` and keeps files in the State directory to stop a crashed server's leftovers.
      Layer.provide(
        Layer.succeed(RelayClientLedger.RelayClientLedger, {
          track: Effect.fn("RelayClientLedger.untracked")(function* () {
            return yield* untracked;
          }),
        }),
      ),
    ),
  );

  // t3flare (parity G12): no relay; the t3 host is public and serves t3's hook route itself (`/api/hooks/:hookId/:token`,
  // ADR-0010), so a task's hook URL is on it. Stock t3's relay URL is `<relay>/v1/hooks/<endpoint key>`, which forwards there.
  const layerScheduledTaskWebhookOrigin = Layer.succeed(
    ScheduledTaskWebhookOrigin,
    Effect.sync(() => ({ relayHookBaseUrl: webhookBaseUrl(environmentServices().publicOrigin()) })),
  );

  // As t3's `server.ts` (since v0.1.13), with our managed policy for t3's.
  const layerTaskFolders = TaskFolders.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        TaskFolderStore.layer,
        LayoutCommandApprovals.layer,
        layerManagedPolicy,
        ProjectStore.layer,
        ProjectionStoreV2.layer,
        VcsProcess.layer,
      ),
    ),
    Layer.provide(layerGitWorkflow),
  );

  const layerOrchestrationV2Runtime = RuntimeLayer.layerProduction.pipe(
    Layer.provide(
      WorkflowForge.layer.pipe(
        Layer.provide(layerIssueService),
        Layer.provide(layerPullRequestService),
        Layer.provide(RuntimeLayer.layerProjectService),
      ),
    ),
    Layer.provide(UsageLimitSources.layerResetFallback),
    Layer.provide(layerTaskFolders),
    Layer.provide(layerScheduledTaskWebhookOrigin),
    Layer.provide(ProviderUsageAnalytics.layer),
    Layer.provide(layerCheckpointStore),
    Layer.provide(layerGitWorkflow),
    Layer.provide(
      RunFinalizationService.layerObserver.pipe(
        Layer.provide(ProjectionStoreV2.layer),
        Layer.provide(layerPullRequestService),
        Layer.provide(RuntimeLayer.layerProjectService),
      ),
    ),
  );

  const layerOrchestrationApplication = Layer.merge(CheckpointDiffQuery.layer, NativeChildWorkQuery.layer).pipe(
    Layer.provideMerge(layerCheckpointStore),
    Layer.provideMerge(layerOrchestrationV2Runtime),
  );

  const layerThreadSettlementWorker = Layer.effectDiscard(
    ThreadSettlementService.make.pipe(Effect.flatMap((service) => service.start())),
  ).pipe(Layer.provide(layerPullRequestService), Layer.provide(ProjectionStoreV2.layer));
  // t3flare: t3's idle compaction worker is not started. It times a thread's `/compact` from the prompt cache's expiry a
  // provider turn reports (`promptCacheExpiresAt`), which only t3's native Claude adapter reports; t3flare runs Claude
  // Code over ACP, which reports none, so it could never fire. Its setting is locked off (`managedPolicy.ts`, SPI-1367).
  // t3flare: t3's background compaction worker (`BackgroundCompactionService`) is also not started. Codex handles
  // `backgroundCompactionEnabled` natively inside its own process (via `ProviderSessionManager`); the worker only drives
  // `prepareCompaction` on adapters that implement it (`PiAdapter`), which reads the Container's `sessionFile` from the
  // DO's SQLite VFS (`ENOENT`) and spawns `pi --session-dir` (rejected by `PI_FLAGS`, outside `CliSpawn`).
  const layerThreadPullRequestWorker = Layer.effectDiscard(
    ThreadPullRequestService.make.pipe(Effect.flatMap((service) => service.start())),
  ).pipe(Layer.provide(layerPullRequestService));

  const layerProviderInstallationRefresh = Layer.effectDiscard(
    Effect.gen(function* () {
      const antigravity = yield* AntigravityInstallation.AntigravityInstallation;
      const codex = yield* CodexInstallation.CodexInstallation;
      const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
      const providers = yield* ProviderRegistry.ProviderRegistry;
      yield* Stream.merge(
        antigravity.changes.pipe(
          Stream.changesWith((a, b) => a.installedVersion === b.installedVersion),
          Stream.drop(1),
        ),
        codex.changes.pipe(
          Stream.changesWith((a, b) => a.installedVersion === b.installedVersion),
          Stream.drop(1),
        ),
      ).pipe(
        Stream.runForEach((state) =>
          instances.listInstances.pipe(
            Effect.flatMap((entries) =>
              Effect.forEach(
                entries.filter((instance) => instance.driverKind === state.driver),
                (instance) => providers.refreshInstance(instance.instanceId),
                { discard: true },
              ),
            ),
          ),
        ),
        Effect.forkScoped,
      );
    }),
  );

  // t3flare: nothing restarts the DO on request; a restart is an eviction.
  const layerServerRestart = Layer.succeed(DatabaseStorage.ServerRestart, null);

  const layerRuntimeCoreDependenciesBase = Layer.mergeAll(
    // t3flare: AgentAwarenessRelay logs publish lifecycle events at Info, which `publishRecorder` reads (U28).
    // Keep Info enabled on its fibers even when the server's default `logLevel` is Warn.
    AgentAwarenessRelay.layer.pipe(
      Layer.provide(
        Layer.succeed(References.MinimumLogLevel, LogLevel.isGreaterThan(logLevel, "Info") ? "Info" : logLevel),
      ),
    ),
    HeldHooksWaker.layer,
    layerThreadSettlementWorker,
    StorageCleanup.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ProjectionStoreV2.layer,
          ThreadCommandExecutor.layer,
          RuntimeLayer.layerEventSink,
          IdAllocator.layer,
        ),
      ),
    ),
    // t3flare: a project's or a thread's deletion wakes the Workspace Sweep (ADR-0043 §5).
    DeletionWake.layer,
    // t3flare: the size from Durable Object storage, no repair (DO SQLite refuses the storage PRAGMAs).
    DurableObjectDatabaseStorage.layer(
      DatabaseStorage.layer.pipe(Layer.provide(ProjectionMaintenance.layer), Layer.provide(layerServerRestart)),
      () => environmentServices().sql.databaseSize,
    ),
    layerThreadPullRequestWorker,
    // t3flare: no KeepAwake: it holds `caffeinate` or `systemd-inhibit` on the host while agents work; there is no host.
    DelegatedTaskAnalytics.layer,
    Layer.effectDiscard(
      Effect.gen(function* () {
        const service = yield* PullRequestSyncReactor.PullRequestSyncReactor;
        yield* service.start();
      }),
    ).pipe(
      Layer.provideMerge(PullRequestSyncReactor.layer),
      Layer.provide(layerPullRequestService),
      Layer.provide(ProjectionStoreV2.layer),
    ),
    Layer.effectDiscard(
      Effect.gen(function* () {
        const service = yield* PullRequestWatchReactor.PullRequestWatchReactor;
        yield* service.start();
      }),
    ).pipe(
      Layer.provide(PullRequestWatchReactor.layer),
      Layer.provide(AgentPullRequestEnds.layer),
      Layer.provide(layerPullRequestService),
      Layer.provide(ProjectionStoreV2.layer),
    ),
    Layer.effectDiscard(
      Effect.gen(function* () {
        const service = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
        yield* service.start();
      }),
    ).pipe(Layer.provide(DelegatedTaskQuestionReactor.layer), Layer.provide(ProjectionStoreV2.layer)),
    Layer.effectDiscard(
      Effect.gen(function* () {
        yield* (yield* OrchestrationMilestones.OrchestrationMilestones).start();
      }),
    ).pipe(Layer.provide(OrchestrationMilestones.layer), Layer.provide(ProjectionStoreV2.layer)),
    // t3flare: no ProviderHostPathWatcher: it rebuilds providers when the desktop app reports a new shell PATH, and no
    // desktop app runs this server.
    ProviderUsageLimitsIngestion.layer,
    layerProviderInstallationRefresh,
    ProviderInstallation.layer,
    // t3flare: no upstream `ReplayMarkers.layer` — it scans `secretsDir` via `FileSystem` (DO SQLite), whereas
    // `SecretStore.layer` writes replay markers to DO KV; `EnvironmentDO.runSweep` prunes them there (ADR-0010, U122).
    Layer.effectDiscard(ProjectSettingsOverrideSweep.sweep),
    Layer.effectDiscard(
      Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        // A removed or disabled server won't start again to report recovery.
        const changes = yield* settings.subscribeChanges;
        let previous = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => undefined));
        yield* changes.pipe(
          Stream.runForEach((current) => {
            const before = previous;
            previous = current;
            return sessions.clearStartupFailures(({ name, definedBy, projectId }) => {
              if (definedBy === "agent") return isAgentMcpServerOff(current, name);
              if (before === undefined) return false;
              const config = (value: typeof current) =>
                projectId === null
                  ? value.mcpServers[name]
                  : value.projectSettingsOverrides[projectId]?.mcpServers?.[name];
              return JSON.stringify(config(before)) !== JSON.stringify(config(current));
            });
          }),
          Effect.forkScoped,
        );
      }),
    ),
    // t3flare: text generation's model points at the Durable agent provider (step 2a, R12).
    layerSeedTextGenerationModel,
    // t3flare: the setting's model for Claude Code's background model at a spawn (SPI-1168).
    layerFollowTextGenerationModel,
    // t3flare: every worktree is a Workspace of its own (step 2b): no fast checkout cache.
    layerPinFastWorktreeCheckoutOff,
    // t3flare: the Settings page's look as an Environment theme, the default once while the owner has set none.
    layerFlareTheme,
  ).pipe(
    Layer.provideMerge(layerOrchestrationApplication),
    // As t3's `server.ts`: one hub, which the feeders above and the workflow store inside the runtime publish to.
    Layer.provideMerge(MilestoneHub.layer),
    Layer.provideMerge(Layer.merge(layerTaskFolders, LayoutCommandApprovalWrites.layer)),
    Layer.provideMerge(RuntimeLayer.layerEventInfrastructure),
    // As t3's `server.ts` (since v0.1.14): settlement registers queued settle scripts; storage cleanup reads them.
    Layer.provideMerge(
      Layer.mergeAll(ProjectStore.layer, ThreadSearch.layer, PendingSettleScripts.layer, WrappedService.layer),
    ),
    Layer.provideMerge(SecretCheck.layer),
    Layer.provideMerge(SecretResolver.layer),
    // Above the settings it writes when a theme is applied (as t3's `server.ts`).
    Layer.provideMerge(Layer.merge(EnvironmentTheme.layer, HomeWidgets.layer)),
    Layer.provideMerge(layerServerSettings),
    Layer.provideMerge(layerSourceControlProviderRegistry),
    Layer.provideMerge(layerGit),
    Layer.provideMerge(layerVcs),
    Layer.provideMerge(Layer.mergeAll(layerTerminal, layerPreview, layerDevice)),
    // t3flare: no `HistoryReads.layer` — its `Context.Reference` defaults to `null` and only activates when
    // `T3CODE_DEBUG_HISTORY_READS=1` in `process.env` (empty in workerd).
    Layer.provideMerge(layerPersistence),
    Layer.provideMerge(Layer.mergeAll(Keybindings.layer, layerUsageLimitSources)),
    Layer.provideMerge(ProviderRegistry.layer),
    Layer.provideMerge(ProviderInstanceRegistryHydration.layer.pipe(Layer.provide(layerPersistence))),
    // One gate for the server, below hydration, as t3's server.ts: layers memoize by reference.
    Layer.provideMerge(ProviderInstallationGate.layer),
    Layer.provideMerge(layerPortScanner),
    Layer.provideMerge(
      Layer.mergeAll(
        AntigravityInstallation.AntigravityInstallation.layer.pipe(Layer.provide(layerServerSettings)),
        CodexInstallation.CodexInstallation.layer,
        VendorCliInstallation.layer,
      ),
    ),
  );

  const layerRuntimeCoreDependencies = layerRuntimeCoreDependenciesBase.pipe(
    Layer.provideMerge(DoServices.layerPty),
    // t3flare: the registry is listed with each agent's standing here; installs are refused (parity G13).
    Layer.provideMerge(layerAcpRegistry.pipe(Layer.provide(ProviderHostLive.layer))),
    Layer.provideMerge(
      Layer.mergeAll(
        layerProviderEventLoggers,
        ModelManifest.layerModelCatalog.pipe(Layer.provideMerge(ModelManifest.layer)),
        ResetCreditCoordinator.layer,
        ProviderLatestVersions.layer,
        McpProviderSessions.layer,
      ),
    ),
    Layer.provideMerge(
      OpenCodeRuntime.layer.pipe(
        Layer.provide(
          Layer.unwrap(
            Effect.gen(function* () {
              const config = yield* ServerConfig.ServerConfig;
              return OpenCodeServerLedger.layer({ stateDir: config.stateDir });
            }),
          ),
        ),
      ),
    ),
    Layer.provideMerge(layerWorkspace),
    Layer.provideMerge(ProjectEnrichmentService.layer),
    Layer.provideMerge(Layer.mergeAll(NativeAppIconResolver.layer, layerProjectFaviconResolver)),
    Layer.provideMerge(layerRepositoryIdentityResolver),
    Layer.provideMerge(CodexManagedTokenBroker.layer),
    Layer.provideMerge(layerServerEnvironment),
    Layer.provideMerge(layerAuth),
    Layer.provideMerge(Layer.mergeAll(AssetSigner.layer, EnvironmentKeys.layer, WorkspacePreviewRevisions.layer)),
    Layer.provideMerge(layerSecretStore),
    Layer.provideMerge(
      Layer.mergeAll(
        CloudCliTokenManager.layer.pipe(Layer.provide(layerSecretStore), Layer.provide(layerExternalLauncher)),
        layerCloudManagedEndpointRuntime,
      ),
    ),
  );

  const layerRuntimeDependencies = layerRuntimeCoreDependencies.pipe(
    Layer.provideMerge(layerUsage),
    Layer.provideMerge(layerBackground),
    // As t3's `server.ts`: the same layer the event sink uses (`RuntimeLayer.layerEventSink`); memoized, `/ws` thread
    // subscriptions and the sink's batch ranking share one registry of viewed threads.
    Layer.provideMerge(ThreadViewers.layer),
    Layer.provideMerge(layerResourceDiagnostics),
    Layer.provideMerge(TraceDiagnostics.layer),
    Layer.provideMerge(TriageService.layer.pipe(Layer.provide(layerWorktreeCreateRetry))),
    Layer.provideMerge(
      AnalyticsService.layer.pipe(
        Layer.provide(layerManagedPolicy),
        Layer.provide(layerServerSettings),
        Layer.provide(layerSecretStore),
      ),
    ),
    Layer.provideMerge(layerExternalLauncher),
    Layer.provideMerge(RemoteOpenTargets.layer.pipe(Layer.provide(ProcessRunner.layer))),
    Layer.provideMerge(
      DirectEndpoints.layer.pipe(
        Layer.provide(layerServerEnvironment),
        Layer.provide(layerCloudManagedEndpointRuntime.pipe(Layer.provide(layerManagedPolicy))),
        // t3flare: no host LAN sockets in a Durable Object; DirectEndpoints reads an empty listener set.
        Layer.provide(
          Layer.succeed(
            PrivateNetworkListener.PrivateNetworkListener,
            PrivateNetworkListener.PrivateNetworkListener.of({
              listen: () => Effect.succeed(new Set<string>()),
            }),
          ),
        ),
      ),
    ),
    Layer.provideMerge(ServerLifecycleEvents.layer),
    Layer.provide(NetService.layer),
  );

  const layerCommandReadiness = HttpRouter.middleware(
    (httpEffect) =>
      Effect.flatMap(ServerRuntimeStartup.ServerRuntimeStartup, (startup) =>
        startup.awaitCommandReady.pipe(Effect.orDie, Effect.andThen(httpEffect)),
      ),
    { global: true },
  );

  // t3flare: only the routes a paired client needs (ADR-0010): no guest links,
  // device hub, speech stream or static files (assets serve the web client). The server
  // browser stream is mounted since G11 (ADR-0031). The HttpApi groups stay whole, because HttpApiBuilder needs every group.
  const layerMakeRoutes = Layer.mergeAll(
    Layer.mergeAll(
      HttpApiBuilder.layer(EnvironmentHttpApi).pipe(
        Layer.provide(AuthHttp.layer),
        Layer.provide(McpOAuthHttp.layer.pipe(Layer.provide(McpOAuth.layer))),
        Layer.provide(PeerClientPairingHttp.layer.pipe(Layer.provide(PeerClientPairing.layerIssuer))),
        Layer.provide(CloudHttp.layer),
        Layer.provide(OrchestrationHttp.layer),
        Layer.provide(PullRequestHttp.layer),
        Layer.provide(PreviewHttp.layer.pipe(Layer.provide(ThreadBrowser.layer))),
        Layer.provide(ProjectHttp.layer),
        Layer.provide(speechHttpApiLayer),
        Layer.provide(ServerHttp.layerServerEnvironmentHttpApi),
        Layer.provide(WebhookRoute.layer.pipe(Layer.provide(RelayDeliveryProof.layer))),
        Layer.provide(AuthHttp.layerAuthenticatedAuth),
        Layer.provide(ServerHttp.layerApiBodyLimit),
      ),
      // t3flare: no desktop readiness proof route: no desktop app starts this server.
      ServerHttp.layerAssetRoute,
      ServerHttp.layerAttachmentUploadRoute,
      // t3flare: t3's browser-trace forwarder, as stock mounts it (answers 204 unless a traces endpoint is saved).
      ServerHttp.layerOtlpTracesProxyRoute,
      // t3flare (G11, ADR-0031): t3's server browser stream, as stock mounts it (`server.ts` `layerMakeRoutes`).
      ServerBrowserStream.routeLayer,
      // As t3's `server.ts` (since v0.1.13): a linked client's thread stream, history and items.
      LinkThreadHttp.layer,
      Ws.layer,
      // As t3's `server.ts` (since v0.1.15): serves audio chunks for cloud Read Aloud (`GET /api/voice/synthesis/audio`).
      SpeechSynthesisStreams.speechSynthesisAudioRouteLayer,
    ),
    // t3flare (ADR-0028 / ADR-0035): seed the built-in `settings` MCP server once in stock Settings → Tools so every
    // agent gets it by default while allowing the Owner to disable or remove it permanently.
    Layer.effectDiscard(
      Effect.gen(function* () {
        if (options.storage.kv.get(SETTINGS_MCP_SEEDED_KEY) === true) return;
        const serverSettings = yield* ServerSettings.ServerSettingsService;
        const current = yield* serverSettings.getSettings;
        if (!Object.hasOwn(current.mcpServers, SETTINGS_SERVER)) {
          yield* serverSettings.updateSettings({
            mcpServers: {
              [SETTINGS_SERVER]: {
                enabled: true,
                transport: { type: "http", url: SETTINGS_MCP_INTERNAL_URL, headers: [] },
              },
            },
          });
        }
        options.storage.kv.put(SETTINGS_MCP_SEEDED_KEY, true);
      }).pipe(Effect.ignore),
    ).pipe(Layer.provide(layerServerSettings)),
    // t3flare (ADR-0028): t3's `/mcp/up/*` gateway plus static-header relay and in-process `/mcp/up/settings`, with
    // every external outbound request executed in the bindings-free `t3flare-mcp` Worker (`gatewayFetch`).
    layerCloudMcpGatewayHttp(gatewayFetch, options.settingsMcp).pipe(
      Layer.provide(
        Layer.mergeAll(
          ProjectionStoreV2.layer,
          McpSignInNotices.layer.pipe(
            Layer.provide(Layer.mergeAll(ProjectionStoreV2.layer, RuntimeLayer.layerEventSink, IdAllocator.layer)),
          ),
        ),
      ),
    ),
    McpHttpServer.layer.pipe(
      // t3flare (SPI-1454): `delegate_task`'s check fetches a parent's commit the project's clone lacks.
      Layer.provide(layerDelegateBaseFetch),
      Layer.provide(ProviderAdapterRegistry.layerFromProviderInstanceRegistry),
      Layer.provide(McpOAuth.layerMcpClientAuthenticator),
      Layer.provide(ProjectionStoreV2.layer),
    ),
    Layer.effectDiscard(RemoteDelegation.RemoteDelegation.pipe(Effect.flatMap((remote) => remote.start()))),
    // As t3's `server.ts` (since v0.1.14): runs moves that waited for a turn to end, and settles any a restart cut short.
    Layer.effectDiscard(ThreadHandoff.ThreadHandoff.pipe(Effect.flatMap((handoff) => handoff.start_()))),
    // t3flare: no `ProviderAutoUpdate.layer` — it polls every 30 minutes and holds a host work-lease directory to
    // self-install CLIs locally; cloud CLI updates run in place via the Base snapshot Builder (`cliUpdate.ts`, ADR-0054).
  ).pipe(
    Layer.provide(PullRequestReviewGuideService.layer.pipe(Layer.provide(PullRequestReviewGuides.layer))),
    Layer.provide(RemoteDelegation.layer.pipe(Layer.provide(ProjectionStoreV2.layer))),
    Layer.provide(PeerLinkRequests.layer),
    Layer.provide(
      Layer.merge(ThreadHandoff.layer.pipe(Layer.provide(ProjectionStoreV2.layer)), layerCloudHandoffImport).pipe(
        // t3flare (U124): wakes cold project Containers for handoff git reads, stages bundles from StateStore, carries
        // handoff snapshot/index refs and subagent branches into the Worktree Workspace's separate clone, and avoids
        // Tombstone collisions / rollback tombstoning.
        Layer.provideMerge(layerCloudHandoffGit),
      ),
    ),
    Layer.provide(layerPullRequestService),
    // As t3's `server.ts`: one instance serves the MCP link calls and refreshes snapshots on thread events.
    Layer.provide(ThreadIssueService.layer),
    Layer.provide(layerIssueService),
    // t3flare (SPI-1448): t3's own `ServerBrowser` under a Layer of ours that notes the Owner's preview input on the
    // tab's Workspace DO (Workspace input, as Terminal typing is; fragility U113).
    Layer.provide(
      layerServerBrowserNotesInput.pipe(
        Layer.provide(
          ServerBrowser.layer.pipe(Layer.provide(Layer.merge(DesktopBrowserChannel.layer, PreviewAgentActivity.layer))),
        ),
      ),
    ),
    // t3flare (G11, ADR-0031): Chrome is never downloaded; its executable is the bridge to Browser Run.
    Layer.provide(PreviewBrowserLayer.layer),
    Layer.provide(
      Layer.mergeAll(PeerForwarding.layer, PeerThreadRelay.layer, PeerClientPairing.layer).pipe(
        Layer.provideMerge(PeerMcpClient.layer),
        // t3flare: t3's own `PeerLinks`, with no error's `cause` (the request it may carry) sent back (SPI-1061, U45).
        Layer.provideMerge(layerPeerLinksWithoutCause.pipe(Layer.provide(PeerLinks.layer))),
      ),
    ),
    Layer.provide(
      SpeechSynthesisStreams.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            SpeechService.layer.pipe(
              Layer.provide(layerServerSettings),
              // t3flare: local speech cleanup downloads a 27 MB ONNX model and runs `onnxruntime-node` in a worker
              // thread, neither of which runs in the Environment DO; answer undefined so dictation skips local cleanup.
              Layer.provide(
                Layer.succeed(
                  SpeechCleanupTagger.SpeechCleanupTagger,
                  SpeechCleanupTagger.SpeechCleanupTagger.of({
                    clean: () => Effect.undefined,
                    release: Effect.void,
                  }),
                ),
              ),
            ),
            SpeechAligner.layer.pipe(Layer.provideMerge(LocalSpeechSynthesis.layer)),
            MathSpeech.layer,
          ).pipe(Layer.provide(SpeechModelStore.layer)),
        ),
      ),
    ),
    Layer.provide(
      OpenRouterSignIn.layer.pipe(Layer.provideMerge(CloudSpeech.layer.pipe(Layer.provide(SecretResolver.layer)))),
    ),
    Layer.provide(layerServerSettings),
    Layer.provide(PreviewAutomationBroker.layer),
    // t3flare (ADR-0037, in-app updates plan D3): the server Update dispatches CI, which proves and lands the bump.
    Layer.provide(CloudSelfUpdate.layer),
    Layer.provide(ProviderMaintenanceRunner.layer),
    Layer.provide(layerCommandReadiness),
    Layer.provide(ServerHttp.layerBrowserApiCors),
    // t3flare: no response compression in t3; Cloudflare's edge compresses, and workerd
    // would compress a body t3 already gzipped a second time.
  );

  // t3flare: t3's AgentScope without its ProviderProcesses layer, which on Linux reads `/proc/sys/kernel/random/boot_id`
  // (workerd has none: t3 would not boot) and records the server's CLI processes in the State directory. No CLI runs in
  // this process (each runs in its Workspace's Container), so the reference keeps its own default: no records, no other
  // owner. `make` still looks for `systemd-run` and `systemctl` to stop a crashed server's leftovers; workerd has neither,
  // so it does nothing.
  const layerAgentScope = Layer.effect(AgentScope, AgentScopeLive.make).pipe(
    Layer.provide(ProcessRunner.layer),
    Layer.provideMerge(Layer.succeed(ProviderProcesses.ProviderProcesses, { hasOtherLiveOwner: false })),
  );

  const layerMakeServer = Layer.unwrap(
    Effect.gen(function* () {
      // t3flare: no server ownership lock, PATH fixing, runtime-state file, Tailscale
      // Serve, and no T3 Connect link at startup: one DO is the only server, and it has no host. The
      // publish-only link is made once, from an admin route (step 3+, ADR-0025).
      const activation = yield* Deferred.make<void>();
      const layerActivation = Layer.succeed(ServerActivation.ServerActivation, Deferred.await(activation));
      const routesReady = yield* Deferred.make<void>();
      // t3flare (ADR-0037, plan D3): no launcher; its `prepareTrial` reports a landed server Update committed.
      const layerLauncher = CloudSelfUpdate.layerLauncherClient;

      const layerHttpListening = Layer.effectDiscard(
        Effect.gen(function* () {
          yield* HttpServer.HttpServer;
          const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
          yield* startup.markHttpListening;
        }),
      );

      const layerRuntimeServices = ServerRuntimeStartup.layerWithOptions({
        activate: Deferred.succeed(activation, undefined).pipe(Effect.asVoid),
        abort: (error) => Deferred.die(activation, error).pipe(Effect.asVoid),
        awaitAuxiliaryParked: Deferred.await(routesReady),
      }).pipe(Layer.provideMerge(layerRuntimeDependencies), Layer.provide(layerLauncher));

      const layerRoutes = HttpRouter.serve(layerMakeRoutes.pipe(Layer.provide(layerLauncher)), {
        disableLogger: true,
        disableListenLog: true,
        routerConfig: HTTP_ROUTER_CONFIG,
      }).pipe(
        ServerHttp.withUntracedRequests,
        Layer.tap(() => Deferred.succeed(routesReady, undefined).pipe(Effect.orDie)),
      );

      // t3flare: one CloudLink (step 3+, review finding 1). The Connect service, which links outward from the admin
      // routes, gets it whole; t3's HTTP routes get it with the four relay-initiated calls refused.
      const layerCloudLink = CloudLink.layer.pipe(Layer.provideMerge(ConnectReachability.layer));
      const layerConnect = ConnectService.layer(options.connect, publishRecorder).pipe(Layer.provide(layerCloudLink));
      const layerRouteCloudLink = Layer.merge(
        ConnectService.layerRefusingCloudLink.pipe(Layer.provide(layerCloudLink)),
        ConnectReachability.layer,
      );

      return Layer.mergeAll(layerRoutes, layerHttpListening, layerConnect).pipe(
        Layer.provide(layerRouteCloudLink),
        Layer.provideMerge(layerRuntimeServices),
        // t3flare (ADR-0028): `McpGateway`, `McpClientOAuth`, and `McpServerIcons` run with `gatewayFetch` so every
        // outbound MCP, OAuth discovery/token, and icon fetch executes inside the bindings-free `t3flare-mcp` Worker.
        Layer.provideMerge(
          layerCloudMcpGatewayPrewarmer(gatewayFetch).pipe(
            Layer.provide(ProjectionStoreV2.layer),
            Layer.provide(layerServerSettings),
          ),
        ),
        Layer.provideMerge(
          layerCloudMcpGateway.pipe(
            Layer.provideMerge(layerCloudMcpClientOAuth(gatewayFetch).pipe(Layer.provide(layerSecretStore))),
          ),
        ),
        Layer.provideMerge(AgentMcpServers.layer.pipe(Layer.provide(layerServerSettings))),
        Layer.provideMerge(layerCloudMcpServerIcons(gatewayFetch)),
        Layer.provideMerge(McpSessionRegistry.layer.pipe(Layer.provide(layerServerEnvironment))),
        Layer.provide(layerActivation),
        Layer.provideMerge(
          RelayTracing.layerServerRelayBroker.pipe(
            Layer.provide(layerManagedPolicy),
            Layer.provide(layerServerSettings),
          ),
        ),
        Layer.provideMerge(DoHttpServer.layer(httpServer)),
        // t3flare: t3's loggers, and the publish recorder beside them (step 3+).
        Layer.provide(
          Logger.layer([publishRecorder.logger], { mergeWithExisting: true }).pipe(
            Layer.provideMerge(layerApplicationObservability),
          ),
        ),
        Layer.provideMerge(FetchHttpClient.layer),
        // As t3's `server.ts` (since v0.1.13).
        Layer.provideMerge(FeatureFlags.layer),
        Layer.provide(VcsProcess.layer),
        Layer.provideMerge(layerAgentScope),
        Layer.provideMerge(layerPlatformServices),
      );
    }),
  ).pipe(Layer.provide(ProcessRunner.layer));

  // t3flare: t3's Console (and the loggers writing through it) drops the boot pairing URL and redacts
  // credentials, so no token reaches Workers Logs (ADR-0010).
  const layer = layerMakeServer.pipe(
    // t3flare: the automatic fetch interval from t3's settings, as stock t3 reads it; each fetch starts the Workspace's
    // Container, so the managed policy starts it off (SPI-1367, `managedPolicy.ts`). Both the status broadcaster and
    // GitVcsDriver's status reads take the interval, and GitVcsDriver is built in several places, so it goes in context
    // here, above every build (a Context.Reference: a missing one is t3's non-zero default, not the setting).
    Layer.provide(VcsAutomaticFetchInterval.layer.pipe(Layer.provide(layerServerSettings))),
    Layer.provide(layerConfig),
    Layer.provide(layerPlatformServices),
    Layer.provide(RedactingConsole.layer),
  );

  return { layer, http: httpServer.http };
};
