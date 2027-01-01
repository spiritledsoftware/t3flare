// @effect-diagnostics effectFnOpportunity:off
// What the Cloud Environment's ACP flavors share (step 4b, plan §3.2 and §5 with the review's F1, F7, F9; back to stock,
// owner 2026-11-12): the agent is pinned to its asking mode and t3 decides each request it asks, as stock t3's adapters
// decide (plan §5.1); this module is that decision, the effort picker, a failed prompt's failure, and the plan capture
// around the runtime both CLIs run under.
//
// - `cliPermissionDisposition`: t3's own rules for its modes. Reads never ask; `auto-accept-edits` allows every edit
//   (t3's `acpPermissionDisposition` without a sandbox policy); `full-access` allows; `approval-required`, `auto` and an
//   unknown mode ask. A plan turn denies every edit and the agent's own request to leave plan mode (review F1).
// - `cliSessionModeForPolicy`: the pinned asking mode, or Claude's own `auto` for t3's `auto` (as stock t3's Claude
//   adapter maps it); OpenCode has no auto mode and asks, as stock t3's OpenCode adapter does.
// - `guardedRuntime`: the runtime t3's adapter drives, wrapped so Claude's `ExitPlanMode` plan becomes t3's proposed plan
//   when it is asked (F1), and so `auto` falls back to the asking mode when Claude does not offer it.
// The approval card is t3's own ("for the session" included); an agent changing its own mode is its business, as in
// stock t3.
import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts/orchestrationV2";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { AcpPermissionDisposition } from "@t3tools/provider-acp/server/clientPolicy";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { createModelCapabilities } from "@t3tools/shared/model";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { UsageEntry } from "@t3flare/models/usage";
import * as Effect from "effect/Effect";
import type * as EffectAcpSchema from "effect-acp/compat";
import type * as EffectAcpErrors from "effect-acp/errors";

import { workersLog } from "../../platform/workersLog.ts";
import { extractClaudeAcpNotificationUsage, extractClaudePromptResponseUsage } from "./claudeUsage.ts";
import {
  extractOpenCodeAcpNotificationUsage,
  extractOpenCodePromptResponseUsage,
  extractOpenCodeUsageUpdateCost,
} from "./opencodeUsage.ts";

export type AcpCli = "claude" | "opencode";

/** The asking mode each agent is pinned to (plan §5.1). */
export const PINNED_MODE: Readonly<Record<AcpCli, string>> = { claude: "default", opencode: "build" };

/** Claude's own auto mode, selected for t3's `auto` (stock t3's Claude adapter: `permissionModeForClaudeRuntimePolicy`). */
export const CLAUDE_AUTO_MODE = "auto";

/** t3's read kinds (`clientPolicy.ts` `isAcpReadKind`): they never ask. */
const READ_KINDS: ReadonlySet<string> = new Set(["read", "search", "think"]);
const EDIT_KINDS: ReadonlySet<string> = new Set(["edit", "delete", "move"]);

/**
 * t3's answer to a permission request the pinned agent asks: allow it without asking the owner, ask the owner, or deny
 * it. Reads never ask (t3's rule); a plan turn denies edits and leaving plan mode, and asks for the rest.
 */
export const cliPermissionDisposition = (
  policy: Pick<ProviderAdapter.ProviderAdapterRuntimePolicy, "runtimeMode" | "interactionMode" | "cwd">,
  request: Pick<EffectAcpSchema.RequestPermissionRequest, "toolCall">,
): AcpPermissionDisposition => {
  const kind = request.toolCall.kind ?? "other";
  if (READ_KINDS.has(kind)) return "allow";
  if (policy.interactionMode === "plan") return EDIT_KINDS.has(kind) || kind === "switch_mode" ? "deny" : "ask";
  if (policy.runtimeMode === "full-access") return "allow";
  if (policy.runtimeMode === "auto-accept-edits" && EDIT_KINDS.has(kind)) return "allow";
  return "ask";
};

/** The session mode for t3's runtime policy: Claude's `auto` for t3's `auto` outside a plan turn, else the asking mode. */
export const cliSessionModeForPolicy =
  (cli: AcpCli) =>
  (policy: Pick<ProviderAdapter.ProviderAdapterRuntimePolicy, "runtimeMode" | "interactionMode">): string =>
    cli === "claude" && policy.runtimeMode === "auto" && policy.interactionMode !== "plan"
      ? CLAUDE_AUTO_MODE
      : PINNED_MODE[cli];

/** The runtime mode an agent's own mode grants: its asking and plan modes ask, Claude's auto is t3's auto; any other is never applied. */
export const cliRuntimeModeForSessionMode =
  (cli: AcpCli) =>
  (modeId: string): RuntimeMode | undefined =>
    modeId === PINNED_MODE[cli] || modeId === "plan"
      ? "approval-required"
      : cli === "claude" && modeId === CLAUDE_AUTO_MODE
        ? "auto"
        : undefined;

/** The effort levels both agents offer as their `effort` config option (M0 P1, P2). */
const EFFORTS = [
  { id: "default", label: "Default", isDefault: true },
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "xhigh", label: "Extra high" },
  { id: "max", label: "Max" },
] as const;

/** A model's capabilities in the agents' pickers: the `effort` picker for a reasoning model (t3's adapter sets it by id). */
export const acpModelCapabilities = (reasoning: boolean) =>
  createModelCapabilities({
    optionDescriptors: reasoning
      ? [{ id: "effort", label: "Effort", type: "select", options: EFFORTS.map((effort) => ({ ...effort })) }]
      : [],
  });

const isAcpRequestError = (cause: unknown): cause is EffectAcpErrors.AcpRequestError =>
  typeof cause === "object" && cause !== null && (cause as { _tag?: unknown })._tag === "AcpRequestError";

const errorText = (cause: unknown): string => {
  if (isAcpRequestError(cause))
    return `${cause.errorMessage}${cause.data === undefined ? "" : ` ${JSON.stringify(cause.data)}`}`;
  return cause instanceof Error ? cause.message : String(cause);
};

/**
 * A prompt's failure (review F9): a refused credential is a permission error. On a Model endpoint the CLI wrapper puts
 * the model relay's classification of the process's last answer in its place when there is one (SPI-1172,
 * `relayFailure.ts`). On a direct CLI sign-in (ADR-0051, SPI-1466), guides the Owner to sign in again in Settings.
 */
export const cliPromptFailure = (
  cause: unknown,
  options: { readonly directCliSignIn?: boolean; readonly cli?: AcpCli } = {},
): OrchestrationV2ProviderFailure => {
  const text = errorText(cause);
  const code = isAcpRequestError(cause) ? String(cause.code) : null;
  if (/auth(entication)?[_ ]required|not (logged|signed) in|\/login|invalid api key|\b401\b/i.test(text)) {
    return makeProviderFailure({
      cause,
      class: "permission_error",
      message:
        options.directCliSignIn === true
          ? options.cli === "opencode"
            ? "OpenCode's sign-in expired or was refused. Sign in again in Settings → Providers → OpenCode."
            : "Claude Code's sign-in expired or was refused. Sign in again in Settings → Providers → Claude."
          : "The Model endpoint refused the agent's credential. Check the endpoint's key or sign-in on the Settings page; this agent never signs in to a vendor itself.",
      code,
      retryable: false,
    });
  }
  return makeProviderFailure({ cause, class: "provider_error", ...(code === null ? {} : { code }) });
};

/** Claude's `ExitPlanMode` request: its plan, when the request carries one. */
export const exitPlanMarkdown = (
  request: Pick<EffectAcpSchema.RequestPermissionRequest, "toolCall">,
): string | undefined => {
  if (request.toolCall.kind !== "switch_mode") return undefined;
  const raw = request.toolCall.rawInput;
  const plan = typeof raw === "object" && raw !== null && "plan" in raw ? (raw as { plan?: unknown }).plan : undefined;
  return typeof plan === "string" && plan.trim().length > 0 ? plan.trim() : undefined;
};

type Runtime = AcpSessionRuntime.AcpSessionRuntime["Service"];

/**
 * Review F1: denying ExitPlanMode stops Claude's turn (ACP v2: an `idle` whose stop reason is `cancelled` or, after its
 * interrupted query, `error`). When we captured the plan in that turn, the turn ended with its plan: `end_turn`.
 */
const planTurnEnd = (
  slot: GuardSlot,
  notification: EffectAcpSchema.SessionNotification,
): EffectAcpSchema.SessionNotification => {
  const update = notification.update as { sessionUpdate: string; state?: string; stopReason?: string };
  if (
    !slot.planCaptured ||
    update.sessionUpdate !== "state_update" ||
    update.state !== "idle" ||
    (update.stopReason !== "cancelled" && update.stopReason !== "error")
  )
    return notification;
  slot.planCaptured = false;
  const { error: _error, ...rest } = notification.update as unknown as Record<string, unknown>;
  return {
    ...notification,
    update: { ...rest, stopReason: "end_turn" } as unknown as EffectAcpSchema.SessionNotification["update"],
  };
};

/** Per-prompt state for `guardedRuntime`. */
export interface GuardSlot {
  /** A plan was handed to t3 during the running prompt: Claude's stop after the denied ExitPlanMode is the plan's end. */
  planCaptured: boolean;
  /** Direct CLI sign-in usage was already recorded from a notification for the running prompt (prevents v1 dedupe). */
  turnUsageRecorded: boolean;
  /** USD cost observed from an OpenCode `usage_update` notification during the running prompt. */
  turnCostUsd: number | null;
}

/** Direct CLI sign-in usage recording hook for `guardedRuntime` (ADR-0051, SPI-1466). */
export interface DirectUsageRecorder {
  /** Checked lazily per turn: true ONLY when this session's process runs direct CLI sign-in (never on Model relay). */
  readonly active: () => boolean;
  readonly sessionId: () => string;
  readonly fallbackModel: () => string | undefined;
  readonly record: (entries: ReadonlyArray<UsageEntry>) => void;
  readonly now?: () => number;
}

export interface GuardedRuntimeOptions {
  readonly directUsage?: DirectUsageRecorder;
}

/**
 * The runtime t3's adapter drives, wrapped:
 * - Claude's `ExitPlanMode` request in plan mode hands its plan to t3 as an ACP v2 `plan_update` notification
 *   (review F1) before t3's handler denies it, and the prompt Claude then stops as cancelled ends with its plan;
 * - `setMode` to Claude's auto mode falls back to the asking mode when the agent does not offer auto (t3's nearest);
 * - Direct CLI sign-in turns (never relayed turns) record per-turn ACP usage into `t3flare_usage` (SPI-1466).
 */
export const guardedRuntime = (cli: AcpCli, runtime: Runtime, options: GuardedRuntimeOptions = {}): Runtime => {
  const slot: GuardSlot = { planCaptured: false, turnUsageRecorded: false, turnCostUsd: null };
  let planSeq = 0;
  let sessionUpdateHandler: Parameters<Runtime["handleSessionUpdate"]>[0] | undefined;
  const recordDirectUsage = (entries: ReadonlyArray<UsageEntry>): void => {
    if (entries.length === 0 || options.directUsage === undefined) return;
    slot.turnUsageRecorded = true;
    try {
      options.directUsage.record(entries);
    } catch {
      // Usage recording must never break or fail an active agent turn.
    }
  };
  // ACP v1 reports the mode as a session mode; v2 as the `mode` config option.
  const inPlanMode = Effect.gen(function* () {
    if ((yield* runtime.getModeState)?.currentModeId === "plan") return true;
    const mode = (yield* runtime.getConfigOptions).find((option) => option.id === "mode");
    return mode?.type === "select" && mode.currentValue === "plan";
  });
  const offersMode = (modeId: string) =>
    Effect.gen(function* () {
      if ((yield* runtime.getModeState)?.availableModes.some((mode) => mode.id === modeId) === true) return true;
      const mode = (yield* runtime.getConfigOptions).find((option) => option.id === "mode");
      return (
        mode?.type === "select" &&
        mode.options.some((entry) =>
          "value" in entry ? entry.value === modeId : entry.options.some((choice) => choice.value === modeId),
        )
      );
    });
  const wrapped: Runtime = {
    ...runtime,
    setMode: (modeId) =>
      Effect.gen(function* () {
        if (modeId !== CLAUDE_AUTO_MODE || (yield* offersMode(modeId))) return yield* runtime.setMode(modeId);
        workersLog("warn", { t3flare: "acp-auto-unavailable", cli, fallback: PINNED_MODE[cli] });
        return yield* runtime.setMode(PINNED_MODE[cli]);
      }),
    prompt: (payload, promptOptions) =>
      Effect.gen(function* () {
        slot.planCaptured = false;
        slot.turnUsageRecorded = false;
        slot.turnCostUsd = null;
        const result = yield* runtime.prompt(payload, promptOptions);
        if (!slot.turnUsageRecorded && options.directUsage?.active() === true) {
          const usageContext = {
            session: options.directUsage.sessionId(),
            fallbackModel: options.directUsage.fallbackModel(),
            now: (options.directUsage.now ?? Date.now)(),
          };
          const entries =
            cli === "claude"
              ? extractClaudePromptResponseUsage(result, usageContext)
              : extractOpenCodePromptResponseUsage(result, { ...usageContext, costUsd: slot.turnCostUsd });
          recordDirectUsage(entries);
        }
        // Review F1: denying ExitPlanMode makes Claude stop the prompt as cancelled; the plan turn ended with its plan.
        return slot.planCaptured && result.stopReason === "cancelled"
          ? { ...result, stopReason: "end_turn" as const }
          : result;
      }),
    handleSessionUpdate: (handler) => {
      sessionUpdateHandler = handler;
      return runtime.handleSessionUpdate((notification) => {
        if (options.directUsage?.active() === true) {
          const usageContext = {
            session: options.directUsage.sessionId(),
            fallbackModel: options.directUsage.fallbackModel(),
            now: (options.directUsage.now ?? Date.now)(),
          };
          if (cli === "claude") {
            recordDirectUsage(extractClaudeAcpNotificationUsage(notification, usageContext));
          } else {
            const cost = extractOpenCodeUsageUpdateCost(notification);
            if (cost !== null) slot.turnCostUsd = cost;
            if (!slot.turnUsageRecorded) {
              recordDirectUsage(
                extractOpenCodeAcpNotificationUsage(notification, { ...usageContext, costUsd: slot.turnCostUsd }),
              );
            }
          }
        }
        return handler(planTurnEnd(slot, notification));
      });
    },
    handleRequestPermission: (handler) =>
      runtime.handleRequestPermission((params, context) =>
        Effect.gen(function* () {
          const plan = cli === "claude" ? exitPlanMarkdown(params) : undefined;
          if (plan !== undefined && sessionUpdateHandler !== undefined && (yield* inPlanMode)) {
            yield* sessionUpdateHandler({
              sessionId: params.sessionId,
              update: {
                sessionUpdate: "plan_update",
                plan: {
                  planId: `exit-plan-mode:${++planSeq}:${params.toolCall.toolCallId}`,
                  type: "markdown",
                  content: plan,
                },
              } as unknown as EffectAcpSchema.SessionNotification["update"],
            });
            slot.planCaptured = true;
          }
          return yield* handler(params, context);
        }),
      ),
  };
  return wrapped;
};
