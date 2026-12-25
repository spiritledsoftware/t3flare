import * as LogLevel from "effect/LogLevel";

/** Default Effect log level for t3's server in the Environment DO (`T3F-16`). */
export const DEFAULT_LOG_LEVEL: LogLevel.LogLevel = "Warn";

const VALID_LOG_LEVELS = new Map<string, LogLevel.LogLevel>(
  LogLevel.values.map((level) => [level.toLowerCase(), level]),
);

/**
 * Resolves an optional `T3FLARE_LOG_LEVEL` override to an Effect `LogLevel`,
 * falling back to `"Warn"` when unset or invalid.
 */
export const resolveLogLevel = (raw: string | undefined): LogLevel.LogLevel => {
  if (raw === undefined) return DEFAULT_LOG_LEVEL;
  return VALID_LOG_LEVELS.get(raw.trim().toLowerCase()) ?? DEFAULT_LOG_LEVEL;
};
