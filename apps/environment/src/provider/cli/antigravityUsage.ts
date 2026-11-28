// Google Antigravity direct CLI sign-in usage extraction (ADR-0051 §5, SPI-1464):
// converts `agy acp` per-turn usage reports (`usage_update` token payloads or `PromptResponse.usage`) into
// `@t3flare/models/usage` entries for `t3flare_usage`, ONLY for `oauth-personal` and `oauth-business` direct CLI
// sign-in turns (relayed `gemini-api-key` turns are counted solely by the Model relay in `relayUsage.ts`, so they are
// never passed here and never double-counted). Never polls Google's internal quota API. Pure.
import { hasTokens, tokensOf, type UsageEntry } from "@t3flare/models/usage";
import { ANTIGRAVITY_DEFAULT_MODEL } from "@t3tools/contracts";
import type * as EffectAcpSchema from "effect-acp/compat";

/**
 * Reserved usage endpoint id for Antigravity direct CLI sign-in turns (`t3flare_usage.endpoint`), distinguishing them
 * from `ag-<32hex>` API-key Model relay rows while keeping `rateModel` as the bare model id for t3's rate table.
 */
export const ANTIGRAVITY_CLI_SIGN_IN_ENDPOINT = "cli-sign-in";

interface QuotaTokenCount {
  readonly inputTokens?: unknown;
  readonly cachedInputTokens?: unknown;
  readonly cachedWriteTokens?: unknown;
  readonly outputTokens?: unknown;
  readonly reasoningOutputTokens?: unknown;
}

interface QuotaModelUsageEntry {
  readonly model?: unknown;
  readonly token_count?: QuotaTokenCount;
}

interface QuotaMeta {
  readonly token_count?: QuotaTokenCount;
  readonly model_usage?: ReadonlyArray<QuotaModelUsageEntry>;
}

interface AcpUsagePayload {
  readonly inputTokens?: unknown;
  readonly outputTokens?: unknown;
  readonly cachedReadTokens?: unknown;
  readonly cachedWriteTokens?: unknown;
  readonly thoughtTokens?: unknown;
}

export interface AntigravityUsageContext {
  readonly session: string;
  readonly fallbackModel?: string | undefined;
  readonly now: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Normalizes an Antigravity model slug for usage recording; drops placeholder defaults. */
export const normalizeAntigravityUsageModel = (model: string | undefined): string | undefined => {
  if (typeof model !== "string") return undefined;
  const trimmed = model.trim();
  if (trimmed === "" || trimmed === "default" || trimmed === ANTIGRAVITY_DEFAULT_MODEL) return undefined;
  return trimmed;
};

const buildAntigravityUsageEntry = (
  modelId: string | undefined,
  tokens: ReturnType<typeof tokensOf>,
  context: AntigravityUsageContext,
): UsageEntry | undefined => {
  const cleanModel = normalizeAntigravityUsageModel(modelId);
  if (cleanModel === undefined || !hasTokens(tokens)) return undefined;
  return {
    agent: "antigravity",
    endpointId: ANTIGRAVITY_CLI_SIGN_IN_ENDPOINT,
    modelId: cleanModel,
    at: context.now,
    session: context.session,
    ...tokens,
    costUsd: null,
  };
};

const entryFromQuotaCount = (
  modelId: string | undefined,
  count: QuotaTokenCount,
  context: AntigravityUsageContext,
): UsageEntry | undefined =>
  buildAntigravityUsageEntry(
    modelId,
    tokensOf({
      input: count.inputTokens,
      cacheRead: count.cachedInputTokens,
      cacheWrite: count.cachedWriteTokens,
      output: count.outputTokens,
      reasoning: count.reasoningOutputTokens,
    }),
    context,
  );

// In `agy acp` (`geminiPromptUsage: true` in stock `AntigravityAdapterV2`), `usage.inputTokens` is already the uncached
// input token count, matching `UsageTokens.input` directly. `thoughtTokens` is clamped to `outputTokens` by `tokensOf`.
const entryFromAcpUsage = (
  modelId: string | undefined,
  usage: AcpUsagePayload,
  context: AntigravityUsageContext,
): UsageEntry | undefined =>
  buildAntigravityUsageEntry(
    modelId,
    tokensOf({
      input: usage.inputTokens,
      cacheRead: usage.cachedReadTokens,
      cacheWrite: usage.cachedWriteTokens,
      output: usage.outputTokens,
      reasoning: usage.thoughtTokens,
    }),
    context,
  );

const extractFromMetaAndUsage = (
  meta: unknown,
  usage: unknown,
  context: AntigravityUsageContext,
): ReadonlyArray<UsageEntry> => {
  const quota = isRecord(meta) && isRecord(meta.quota) ? (meta.quota as QuotaMeta) : undefined;
  if (Array.isArray(quota?.model_usage) && quota.model_usage.length > 0) {
    const entries: Array<UsageEntry> = [];
    for (const row of quota.model_usage) {
      if (!isRecord(row) || typeof row.model !== "string" || !isRecord(row.token_count)) continue;
      const entry = entryFromQuotaCount(row.model, row.token_count as QuotaTokenCount, context);
      if (entry !== undefined) entries.push(entry);
    }
    if (entries.length > 0) return entries;
  }
  const metaModel = isRecord(meta) && typeof meta.model === "string" ? meta.model : undefined;
  const fallback = normalizeAntigravityUsageModel(metaModel) ?? normalizeAntigravityUsageModel(context.fallbackModel);
  if (fallback === undefined) return [];
  if (isRecord(quota?.token_count)) {
    const entry = entryFromQuotaCount(fallback, quota.token_count as QuotaTokenCount, context);
    return entry === undefined ? [] : [entry];
  }
  const nestedUsage = isRecord(usage)
    ? usage
    : isRecord(meta) && isRecord(meta.usage)
      ? meta.usage
      : isRecord(meta) && isRecord(meta.tokenUsage)
        ? meta.tokenUsage
        : undefined;
  if (nestedUsage !== undefined) {
    const entry = entryFromAcpUsage(fallback, nestedUsage as AcpUsagePayload, context);
    return entry === undefined ? [] : [entry];
  }
  return [];
};

/**
 * Extracts per-turn `UsageEntry` rows from an Antigravity ACP `usage_update` notification when it carries a per-turn
 * token breakdown (`usage`, `_meta.usage`, `_meta.tokenUsage`, or `_meta.quota`). Pure context-window `usage_update`
 * payloads (`{ used, size }`) return `[]` so per-turn token counts come cleanly from `PromptResponse.usage`.
 */
export const extractAntigravityUsageUpdateNotification = (
  notification: EffectAcpSchema.SessionNotification,
  context: AntigravityUsageContext,
): ReadonlyArray<UsageEntry> => {
  const update = notification.update as unknown as Record<string, unknown>;
  if (update.sessionUpdate !== "usage_update") return [];
  return extractFromMetaAndUsage(update._meta, update.usage, context);
};

/**
 * Extracts per-turn `UsageEntry` rows from an Antigravity ACP `PromptResponse` (`session/prompt` response, used when no
 * `usage_update` notification already recorded per-turn usage for the turn).
 */
export const extractAntigravityPromptResponseUsage = (
  response: EffectAcpSchema.PromptResponse,
  context: AntigravityUsageContext,
): ReadonlyArray<UsageEntry> => {
  const raw = response as unknown as Record<string, unknown>;
  return extractFromMetaAndUsage(raw._meta, raw.usage, context);
};
