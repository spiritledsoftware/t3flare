// What the Durable agent provider really does (t3's capability system: docs/orchestration-v2/provider-capability-system.md),
// from the step 2a plan, section 3. Shape follows t3's Pi adapter (packages/provider-pi/src/server/adapter.ts).
import type { OrchestrationV2ProviderCapabilities } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";

export const PI_DURABLE_DRIVER = ProviderDriverKind.make("piDurable");

export const PiDurableCapabilities = {
  // The permission check runs in the agent harness (a tool wrapper in the Session), as Pi's extension does.
  runtimePolicy: { enforcement: "client-boundary" },
  sessions: {
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: true,
    supportsProviderSwitchingViaHandoff: true,
    // The mode rides on each turn the adapter submits.
    supportsRuntimeModeSwitchInSession: true,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: true,
    // G6: a rollback forks the Session's conversation before the first later turn; a fork seeds the new thread's Session
    // with the source's conversation through the fork's turn (`agents/src/session/branches.ts`).
    canRollbackThread: true,
    canForkThread: true,
    canForkFromTurn: true,
    canForkFromSubagentThread: false,
    exposesNativeThreadId: true,
  },
  turns: {
    exposesNativeTurnId: false,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsActiveSteering: true,
    supportsSteeringByInterruptRestart: false,
    supportsQueuedMessages: true,
    terminalStatusQuality: "strong",
  },
  streaming: {
    streamsAssistantText: true,
    streamsReasoning: true,
    // SPI-996: a running command's output, from `pi.live`, as t3's `command_output.delta`.
    streamsToolOutput: true,
    streamsPlanText: false,
    emitsMessageCompleted: true,
  },
  tools: {
    exposesToolItemIds: true,
    emitsToolStarted: true,
    emitsToolCompleted: true,
    emitsToolOutput: true,
    // Step 3: t3's own tools, through the Session's `t3-mcp` extension (ADR-0022).
    supportsMcpTools: true,
    supportsDynamicToolCallbacks: false,
  },
  approvals: {
    supportsCommandApproval: true,
    supportsFileReadApproval: false,
    supportsFileChangeApproval: true,
    supportsApplyPatchApproval: false,
    approvalsHaveNativeRequestIds: true,
    approvalCallbacksAreLiveOnly: true,
    approvalsCanOriginateFromSubagents: false,
  },
  planning: {
    // SPI-1055: the `todo` extension's list, as t3's todo list and its plan artifact (OpenCode's shape).
    emitsPlanUpdated: true,
    emitsTodoList: true,
    // SPI-996: plan mode's `propose_plan`, as t3's proposed plan (Claude's `ExitPlanMode` shape).
    emitsProposedPlan: true,
    // Step 3: the Session's `ask_user` (one question, optional choices), answered as t3's user_input request.
    supportsStructuredQuestions: true,
    planDeltasHaveItemIds: false,
  },
  subagents: {
    supportsSubagents: false,
    exposesSubagentThreadIds: false,
    emitsSubagentLifecycle: false,
    canWaitForSubagents: false,
    canCloseSubagents: false,
    canForkSubagentThread: false,
  },
  context: {
    acceptsSystemContext: false,
    acceptsDeveloperContext: false,
    acceptsSyntheticUserContext: true,
    canGenerateSummaries: false,
    canConsumeHandoffSummaries: true,
    supportsDeltaHandoff: true,
    supportsFullThreadHandoff: true,
    maxRecommendedHandoffChars: null,
  },
  checkpointing: {
    appCanCheckpointFilesystem: true,
    supportsNestedCheckpointScopes: false,
    providerCanRollbackConversation: true,
    // As t3's Pi adapter: the snapshot is the provider thread; t3 keeps its own transcript.
    providerRollbackReturnsSnapshot: true,
    providerCanReadConversationSnapshot: true,
  },
  identity: {
    nativeThreadIds: "strong",
    nativeTurnIds: "weak",
    nativeItemIds: "strong",
    nativeRequestIds: "strong",
  },
} satisfies OrchestrationV2ProviderCapabilities;
