// OpenCode direct Console/Go usage extraction (Option B2b):
// converts `opencode acp` per-turn `PromptResponse.usage` and `usage_update` notifications into `@t3flare/models/usage`
// entries for `t3flare_usage` (`agent: "opencode"`, `endpointId: "cli-sign-in"`), ONLY when `directCliSignIn === true`.
// Relayed Model-endpoint turns are recorded solely by the Model relay (`relayUsage.ts`) and never passed here. Pure.
import { hasTokens, tokensOf, type UsageEntry } from "@t3flare/models/usage";
import type * as EffectAcpSchema from "effect-acp/compat";

/** Reserved usage endpoint id for OpenCode direct Console/Go sign-in turns (`t3flare_usage.endpoint`). */
export const OPENCODE_CLI_SIGN_IN_ENDPOINT = "cli-sign-in";

export interface OpenCodeUsageContext {
  readonly session: string;
  readonly fallbackModel?: string | undefined;
  readonly now: number;
  /** Optional USD cost captured from `usage_update` during the same turn. */
  readonly costUsd?: number | null;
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

const finiteCostUsd = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

/** Extracts USD cost from an `opencode acp` `usage_update` notification (`cost: { amount, currency: "USD" }`). */
export const extractOpenCodeUsageUpdateCost = (notification: EffectAcpSchema.SessionNotification): number | null => {
  const update = notification.update as unknown as Record<string, unknown>;
  if (update.sessionUpdate !== "usage_update" || !isRecord(update.cost)) return null;
  if (update.cost.currency !== "USD") return null;
  return finiteCostUsd(update.cost.amount);
};

const entryFromAcpUsage = (
  usage: AcpUsagePayload,
  context: OpenCodeUsageContext,
  overrideCostUsd?: number | null,
): UsageEntry | undefined => {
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
  const costUsd = overrideCostUsd !== undefined ? overrideCostUsd : (context.costUsd ?? null);
  return {
    agent: "opencode",
    endpointId: OPENCODE_CLI_SIGN_IN_ENDPOINT,
    modelId,
    at: context.now,
    session: context.session,
    ...tokens,
    costUsd,
  };
};

/**
 * Extracts per-turn `UsageEntry` rows from an `opencode acp` notification (`state_update` idle or `usage_update`
 * carrying token breakdown). A `usage_update` that reports only context window `used`/`size`/`cost` (the `v2.6.7`
 * shape) returns `[]` so `extractOpenCodePromptResponseUsage` records the full token breakdown with that USD cost
 * once per turn.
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
    const cost = extractOpenCodeUsageUpdateCost(notification);
    const entry = entryFromAcpUsage(update.usage as AcpUsagePayload, context, cost ?? context.costUsd ?? null);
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
