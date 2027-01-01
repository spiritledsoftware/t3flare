// OpenCode direct Console/Go usage extraction (ADR-0051):
// converts `opencode acp` per-turn `PromptResponse.usage` and `usage_update` notifications into `@t3flare/models/usage`
// entries for `t3flare_usage` (`agent: "opencode"`, `endpointId: "cli-sign-in"`), ONLY when `directCliSignIn === true`.
// Relayed Model-endpoint turns are recorded solely by the Model relay (`relayUsage.ts`) and never passed here.
// Always sets `costUsd: null` so `usage/records.ts` prices each turn from per-turn tokens instead of summing
// `opencode acp`'s cumulative session `usage_update.cost.amount`. Pure.
import { hasTokens, tokensOf, type UsageEntry } from "@t3flare/models/usage";
import type * as EffectAcpSchema from "effect-acp/compat";

/** Reserved usage endpoint id for OpenCode direct Console/Go sign-in turns (`t3flare_usage.endpoint`). */
export const OPENCODE_CLI_SIGN_IN_ENDPOINT = "cli-sign-in";

export interface OpenCodeUsageContext {
  readonly session: string;
  readonly fallbackModel?: string | undefined;
  readonly now: number;
}

interface AcpUsagePayload {
  readonly inputTokens?: unknown;
  readonly outputTokens?: unknown;
  readonly cachedReadTokens?: unknown;
  readonly cachedWriteTokens?: unknown;
  readonly thoughtTokens?: unknown;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Strips `opencode/` or `opencode-go/` provider prefixes so `rateModel` matches t3's pricing table cleanly.
 * Returns undefined for empty or `"default"` models.
 */
export const normalizeOpenCodeUsageModel = (model: string | undefined): string | undefined => {
  if (model === undefined) return undefined;
  const trimmed = model.trim();
  if (trimmed === "" || trimmed === "default") return undefined;
  if (trimmed.startsWith("opencode/")) return trimmed.slice("opencode/".length) || undefined;
  if (trimmed.startsWith("opencode-go/")) return trimmed.slice("opencode-go/".length) || undefined;
  return trimmed;
};

const entryFromAcpUsage = (usage: AcpUsagePayload, context: OpenCodeUsageContext): UsageEntry | undefined => {
  const modelId = normalizeOpenCodeUsageModel(context.fallbackModel);
  if (modelId === undefined) return undefined;
  const tokens = tokensOf({
    input: usage.inputTokens,
    cacheRead: usage.cachedReadTokens,
    cacheWrite: usage.cachedWriteTokens,
    output: usage.outputTokens,
    reasoning: usage.thoughtTokens,
  });
  if (!hasTokens(tokens)) return undefined;
  return {
    agent: "opencode",
    endpointId: OPENCODE_CLI_SIGN_IN_ENDPOINT,
    modelId,
    at: context.now,
    session: context.session,
    ...tokens,
    costUsd: null,
  };
};

/**
 * Extracts per-turn `UsageEntry` rows from an `opencode acp` notification (`state_update` idle or `usage_update`
 * carrying token breakdown). A `usage_update` that reports only context window `used`/`size`/`cost` (the `v2.6.7`
 * shape) returns `[]` so `extractOpenCodePromptResponseUsage` records the full per-turn token breakdown once per turn.
 */
export const extractOpenCodeAcpNotificationUsage = (
  notification: EffectAcpSchema.SessionNotification,
  context: OpenCodeUsageContext,
): ReadonlyArray<UsageEntry> => {
  const update = notification.update as unknown as Record<string, unknown>;
  if (update.sessionUpdate === "state_update" && update.state === "idle" && isRecord(update.usage)) {
    const entry = entryFromAcpUsage(update.usage as AcpUsagePayload, context);
    return entry === undefined ? [] : [entry];
  }
  if (update.sessionUpdate === "usage_update" && isRecord(update.usage)) {
    const entry = entryFromAcpUsage(update.usage as AcpUsagePayload, context);
    return entry === undefined ? [] : [entry];
  }
  return [];
};

/** Extracts per-turn `UsageEntry` rows from an `opencode acp` `PromptResponse.usage` payload. */
export const extractOpenCodePromptResponseUsage = (
  response: EffectAcpSchema.PromptResponse,
  context: OpenCodeUsageContext,
): ReadonlyArray<UsageEntry> => {
  const raw = response as unknown as Record<string, unknown>;
  if (!isRecord(raw.usage)) return [];
  const entry = entryFromAcpUsage(raw.usage as AcpUsagePayload, context);
  return entry === undefined ? [] : [entry];
};
