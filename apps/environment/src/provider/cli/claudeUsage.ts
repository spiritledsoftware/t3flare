// Claude Code direct CLI sign-in usage extraction (ADR-0051, SPI-1466):
// converts `claude-agent-acp` per-turn usage reports into `@t3flare/models/usage` entries for `t3flare_usage`, ONLY
// for direct CLI sign-in turns (relayed API-key turns are recorded solely by the Model relay in `relayUsage.ts`, so
// they are never passed here and never double-counted). Pure.
import { hasTokens, tokensOf, type UsageEntry } from "@t3flare/models/usage";
import type * as EffectAcpSchema from "effect-acp/compat";

/**
 * Reserved usage endpoint id for Claude Code direct CLI sign-in turns (`t3flare_usage.endpoint`), distinguishing
 * them from Model endpoint relay rows while keeping `rateModel` as the bare Claude model id so t3's rate table prices
 * them automatically.
 */
export const CLAUDE_CLI_SIGN_IN_ENDPOINT = "cli-sign-in";

/** Linear suffix strip matching t3's non-exported `stripClaudeContextWindowSuffix` (`ClaudeModelCatalog.ts`, U116). */
const stripContextWindowSuffix = (model: string): string => {
  const trimmed = model.trim();
  if (!trimmed.endsWith("]")) return trimmed;
  const open = trimmed.lastIndexOf("[");
  return open > 0 ? trimmed.slice(0, open).trim() : trimmed;
};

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

export interface ClaudeUsageContext {
  readonly session: string;
  readonly fallbackModel?: string | undefined;
  readonly now: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const buildClaudeUsageEntry = (
  modelId: string,
  tokens: ReturnType<typeof tokensOf>,
  context: ClaudeUsageContext,
): UsageEntry | undefined => {
  const cleanModel = stripContextWindowSuffix(modelId);
  if (cleanModel === "" || cleanModel === "default" || !hasTokens(tokens)) return undefined;
  return {
    agent: "claude",
    endpointId: CLAUDE_CLI_SIGN_IN_ENDPOINT,
    modelId: cleanModel,
    at: context.now,
    session: context.session,
    ...tokens,
    costUsd: null,
  };
};

const entryFromQuotaCount = (
  modelId: string,
  count: QuotaTokenCount,
  context: ClaudeUsageContext,
): UsageEntry | undefined =>
  buildClaudeUsageEntry(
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

const entryFromAcpUsage = (
  modelId: string,
  usage: AcpUsagePayload,
  context: ClaudeUsageContext,
): UsageEntry | undefined =>
  buildClaudeUsageEntry(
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
  context: ClaudeUsageContext,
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
  const fallback = context.fallbackModel?.trim();
  if (fallback === undefined || fallback === "" || fallback === "default") return [];
  if (isRecord(quota?.token_count)) {
    const entry = entryFromQuotaCount(fallback, quota.token_count as QuotaTokenCount, context);
    return entry === undefined ? [] : [entry];
  }
  if (isRecord(usage)) {
    const entry = entryFromAcpUsage(fallback, usage as AcpUsagePayload, context);
    return entry === undefined ? [] : [entry];
  }
  return [];
};

/**
 * Extracts per-turn `UsageEntry` rows from a `claude-agent-acp` v2 `state_update` (`state === "idle"`) notification.
 * Returns `[]` for any other notification or zero-token turn.
 */
export const extractClaudeAcpNotificationUsage = (
  notification: EffectAcpSchema.SessionNotification,
  context: ClaudeUsageContext,
): ReadonlyArray<UsageEntry> => {
  const update = notification.update as unknown as Record<string, unknown>;
  if (update.sessionUpdate !== "state_update" || update.state !== "idle") return [];
  return extractFromMetaAndUsage(update._meta, update.usage, context);
};

/**
 * Extracts per-turn `UsageEntry` rows from a `claude-agent-acp` v1 `PromptResponse` (used only when no v2
 * `state_update` already recorded usage for the turn).
 */
export const extractClaudePromptResponseUsage = (
  response: EffectAcpSchema.PromptResponse,
  context: ClaudeUsageContext,
): ReadonlyArray<UsageEntry> => {
  const raw = response as unknown as Record<string, unknown>;
  return extractFromMetaAndUsage(raw._meta, raw.usage, context);
};
