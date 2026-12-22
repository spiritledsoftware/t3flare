// The MCP rules every caller shares (ADR-0028): the Durable agent's `mcp` extension and the Settings server
// judge a call with the same function, and a tool's class is resolved the same way everywhere.
import { MAX_TIMED_MINUTES } from "./environment.ts";
import type { SettingEntry } from "./fields.ts";

export type ToolClass = "read" | "write";
export type RuntimeModeName = "approval-required" | "auto-accept-edits" | "full-access" | (string & {});

/**
 * A call's verdict (plan §3.3): `run`, `refuse`, or `ask` the owner. A linked thread follows its own mode, as in stock t3
 * (owner, 2026-11-12, back to stock: the per-call rule for linked writes is removed).
 */
export type CallVerdict =
  | { readonly kind: "run" }
  | { readonly kind: "ask" }
  | { readonly kind: "refuse"; readonly reason: string };

/**
 * `record[key]` when `key` is the record's own key, else undefined: a user-supplied key (a tool's or server's name)
 * never reads `Object.prototype` (`toString`, `constructor`, `__proto__`) (SPI-1198 review).
 */
export const ownEntry = <T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined =>
  record !== undefined && record !== null && Object.hasOwn(record, key) ? record[key] : undefined;

export const PLAN_REFUSAL =
  "Refused: this thread is in plan mode, which is read-only; this tool may change things outside it.";

export const decideCall = (input: {
  readonly class: ToolClass;
  readonly mode: RuntimeModeName;
  readonly interaction: string;
  /** The owner accepted this tool for the rest of the Session. */
  readonly accepted: boolean;
}): CallVerdict => {
  if (input.class === "read") return { kind: "run" };
  if (input.interaction === "plan") return { kind: "refuse", reason: PLAN_REFUSAL };
  if (input.mode === "full-access" || input.accepted) return { kind: "run" };
  return { kind: "ask" };
};

/**
 * Where a server in the Harness settings comes from: only the built-in Settings server (ADR-0035, plan D2) remains
 * here; third-party MCP servers live in stock t3's Settings → Tools (`mcpServers`) and route through `/mcp/up/<name>`
 * (ADR-0028). Any legacy `direct` or `commissary` entry stored before retirement is ignored on load (`mcpServersOf`).
 */
export type ServerKind = "settings";

/**
 * A tool's class: the owner's choice in the panel, else the tool's own `readOnlyHint` (true: read; anything else: write),
 * as t3 does. Owner, 2026-11-12, back to stock: no definition-hash pins, and a direct server's tools are not write
 * until the owner marks them read.
 */
export const classOf = (
  tool: { readonly annotations?: { readonly readOnlyHint?: unknown } },
  owner: ToolClass | undefined,
): ToolClass => owner ?? (tool.annotations?.readOnlyHint === true ? "read" : "write");

/** pi's limit on a tool name. */
export const MAX_TOOL_NAME = 64;

/** `mcp__<server>__<tool>`, with every character outside `[A-Za-z0-9_-]` of the tool's name as `_`. */
export const mcpToolName = (server: string, tool: string): string =>
  `mcp__${server}__${tool.replace(/[^A-Za-z0-9_-]/g, "_").replace(/-/g, "_")}`;

/**
 * The tool names of a server's tools by upstream name, and the tools refused: names that collide once sanitised
 * (review H3: both are refused, so a lookalike cannot take a reviewed tool's name) or that are too long.
 */
export const toolNamesOf = (
  server: string,
  tools: ReadonlyArray<string>,
): {
  readonly names: Readonly<Record<string, string>>;
  readonly refused: ReadonlyArray<{ readonly tool: string; readonly reason: string }>;
} => {
  const byName = new Map<string, Array<string>>();
  for (const tool of tools) {
    const name = mcpToolName(server, tool);
    byName.set(name, [...(byName.get(name) ?? []), tool]);
  }
  const names: Record<string, string> = {};
  const refused: Array<{ tool: string; reason: string }> = [];
  for (const [name, upstream] of byName) {
    if (upstream.length > 1)
      for (const tool of upstream)
        refused.push({
          tool,
          reason: `its name collides with ${upstream.filter((other) => other !== tool).join(", ")} as ${name}`,
        });
    else if (name.length > MAX_TOOL_NAME)
      refused.push({ tool: upstream[0]!, reason: `${name} is longer than ${MAX_TOOL_NAME} characters` });
    else names[upstream[0]!] = name;
  }
  return { names, refused };
};

/** How a server's tools reach the Durable agent. */
export type Exposure = "direct" | "deferred" | "codemode" | "hidden";

/**
 * Elicitation modes for the Settings MCP server (ADR-0035, Executor-style):
 * - `model` (default for own agents): structured Pause + `resume` tool — the agent asks the user in chat.
 * - `browser`: URL elicitation / Change page link (`/_t3flare/settings/changes/<id>`).
 * - `native`: native MCP form elicitation, falling back to `browser` when the client does not declare form elicitation.
 */
export const ELICITATION_MODES = ["model", "browser", "native"] as const;
export type ElicitationMode = (typeof ELICITATION_MODES)[number];
export const DEFAULT_AGENT_ELICITATION_MODE: ElicitationMode = "model";

/** One MCP server as the harness settings keep it (only the built-in Settings server remains here). */
export interface McpServerSetting {
  /** `settings` for the Settings server's own entry; any other stored kind is dropped on load (`mcpServersOf`). */
  readonly kind: ServerKind;
  readonly enabled: boolean;
  readonly exposure: Exposure;
  readonly toolExposure?: Readonly<Record<string, Exposure>>;
  /**
   * Kind `settings` only (plan D2): whether its write tools are offered. Absent reads as true. With `enabled` it is the
   * panel's three-way access switch: off, read-only, read-write.
   */
  readonly writes?: boolean;
  /**
   * Kind `settings` only: how asked changes from t3flare's own agents are elicited (`model`, `browser`, or `native`).
   * Absent reads as `DEFAULT_AGENT_ELICITATION_MODE` (`model`, chat-based Pause + `resume`).
   */
  readonly elicitationMode?: ElicitationMode;
  /**
   * Kind `settings` only (SPI-1322): its limits on asking, changing and reading (`SETTINGS_SERVER_LIMITS`), as set.
   * A key not set, or one that no longer fits, reads as its default (`settingsServerLimitsOf`).
   */
  readonly limits?: Readonly<Record<string, number>>;
}

/** The Settings server's name in stock t3's Settings → Tools (`mcpServers`) and Durable's `mcp__settings__<tool>`. */
export const SETTINGS_SERVER = "settings";

/**
 * Virtual HTTPS URL seeded once into stock t3's `settings.mcpServers.settings` and intercepted in-process by
 * `layerCloudMcpGateway` / `layerCloudMcpGatewayHttp` (never dialed on the public Internet or sent to `MCP_GATEWAY`).
 */
export const SETTINGS_MCP_INTERNAL_URL = "https://settings.t3flare.internal/mcp";

/** Built-in T3 Code server names that user-configured `Settings → Tools` entries may never shadow. */
export const RESERVED_SERVER_NAMES: ReadonlySet<string> = new Set(["t3", "t3-code", "t3-code-direct"]);

/** The Settings server's implied entry (plan D2): on, deferred, read-write, model elicitation until stored. */
export const defaultSettingsServer = (): McpServerSetting => ({
  kind: "settings",
  enabled: true,
  exposure: "deferred",
  writes: true,
  elicitationMode: DEFAULT_AGENT_ELICITATION_MODE,
});

/**
 * The most Open changes per caller may be set to: a sanity bound (ADR-0048 §1). Two of the changes table's reads still
 * take open rows whole: `openBy`, a caller's own (its open-change cap, `get_status`, a repeated call's reuse), and
 * `open`, every one (the Change page's and the panel's Open changes list). Nothing measured sets this bound: `openBy`
 * reads up to this many rows whole, and `open` up to this many for each caller, each row up to `CHANGE_RECORD_BYTES`.
 */
export const MAX_OPEN_PER_CALLER = 1000;

/** The most a per-hour cap may be set to: a sanity bound (ADR-0048 §1). */
const MAX_PER_HOUR = 100_000;
/** The most strikes a run may need: a sanity bound (ADR-0048 §1), far past any run an Owner would wait for. */
const MAX_STRIKES = 1000;
/**
 * The most minutes a strike window, lock or declined repeat may span: a sanity bound (ADR-0048 §1). These are look-back
 * windows over kept rows, not timers t3flare runs, so ADR-0048 §2's timer limit does not bind them; the shared week is
 * borrowed only as a familiar bound.
 */
const MAX_LOOKBACK_MINUTES = MAX_TIMED_MINUTES;

/**
 * A limit of the Settings server that is off (0, no limit) by default (SPI-1386), at most `maximum` when set; `off` says
 * what off does where "no limit" does not say it all. Tightening a limit (lowering counts, or lengthening the strike
 * window, lock or repeat) narrows what callers may do and is free; loosening it widens and is asked (#364, superseding
 * plan D5's asked-in-either-direction for them).
 */
const offLimit = (
  title: string,
  description: string,
  maximum: number,
  options?: {
    readonly off?: string;
    readonly tier?: "down-free" | "up-free";
    readonly offRank?: "high" | "low";
  },
) =>
  ({
    title,
    description: `${description} Empty or 0 is off${options?.off === undefined ? "" : `: ${options.off}`}.`,
    schema: {
      type: "integer",
      minimum: 0,
      maximum,
      default: 0,
      off: true,
      ...(options?.offRank === undefined ? {} : { offRank: options.offRank }),
    },
    tier: options?.tier ?? "down-free",
    disclosure: "advanced",
  }) as const;

/**
 * The Settings server's limits (SPI-1322, plan D16): how often a caller (an own agent's thread, or an Owner client's
 * Access identity) may ask, change and read through it. Options on its own entry: tightening one (lowering counts, or
 * lengthening the strike window, lock or repeat) narrows what callers may do and is free; loosening it widens and is
 * asked (#364, superseding plan D5's asked-in-either-direction for them). Each applies at the caller's next request;
 * what is already recorded is judged by the new values. The per-hour windows themselves are fixed: they are the unit
 * the keys name. Each is off by default (SPI-1386: a cloud-only guardrail is opt-in), so an agent asks and changes as
 * often as the Owner allows by answering; an off limit's count is never read.
 */
export const SETTINGS_SERVER_LIMITS = {
  strikes: offLimit(
    "Strikes",
    "This many asked changes in a row that you decline (or, from an agent's thread, leave unanswered) lock the caller out of asking for the Strike lock.",
    MAX_STRIKES,
    { off: "nothing locks a caller out, as with the Strike lock off" },
  ),
  strikeWindowMinutes: offLimit(
    "Strike window (minutes)",
    "The strikes count as a run when they fall within this long of each other.",
    MAX_LOOKBACK_MINUTES,
    // 0 means strikes within a week (MAX_LOOKBACK_MINUTES) make a run: the widest/tightest window, so default offRank ("high") ranks 0 above finite values.
    { off: "strikes within a week of each other make a run", tier: "up-free" },
  ),
  strikeLockMinutes: offLimit(
    "Strike lock (minutes)",
    "How long a run of strikes refuses the caller's asked changes, from the last of them.",
    MAX_LOOKBACK_MINUTES,
    // 0 means no lockout (0 minutes, loosest): raising from 0 tightens (free) and lowering back to 0 loosens (asked).
    { tier: "up-free", offRank: "low" },
  ),
  declinedRepeatMinutes: offLimit(
    "Declined repeat (minutes)",
    "How long the same change, once you decline it, is refused when the same caller asks it again.",
    MAX_LOOKBACK_MINUTES,
    // 0 means no repeat cooldown (0 minutes, loosest): raising from 0 tightens (free) and lowering back to 0 loosens (asked).
    { off: "it may be asked again at once", tier: "up-free", offRank: "low" },
  ),
  appliedPerHour: offLimit(
    "Changes an hour",
    "Settings changes applied per caller per hour, whether they ran on their own or you approved them.",
    MAX_PER_HOUR,
  ),
  askedPerHour: offLimit(
    "Asked changes an hour",
    "Changes a caller may ask you for per hour, answered or not.",
    MAX_PER_HOUR,
  ),
  readsPerHour: offLimit("Reads an hour", "Settings reads per caller per hour.", MAX_PER_HOUR),
  networkReadsPerHour: offLimit(
    "Network reads an hour",
    "Reads per caller per hour that reach GitHub (previewing or checking skills): they use up GitHub's own rate limits.",
    MAX_PER_HOUR,
  ),
  openPerThread: offLimit(
    "Open changes per thread",
    "Asked changes one agent thread may have waiting for you at once.",
    MAX_OPEN_PER_CALLER,
  ),
  openPerOwner: offLimit(
    "Open changes per Owner client",
    "Asked changes one Owner client's identity may have waiting for an answer at once.",
    MAX_OPEN_PER_CALLER,
  ),
} as const satisfies Readonly<Record<string, SettingEntry>>;

export type SettingsServerLimitKey = keyof typeof SETTINGS_SERVER_LIMITS;

/** Every limit resolved: what the caps check. */
export type SettingsServerLimits = Readonly<Record<SettingsServerLimitKey, number>>;

export const SETTINGS_SERVER_LIMIT_KEYS = Object.keys(SETTINGS_SERVER_LIMITS) as ReadonlyArray<SettingsServerLimitKey>;

/** What the consequence of loosening them is, said once where they are set. */
export const SETTINGS_SERVER_LIMITS_NOTE =
  "Looser limits (higher counts, or a shorter strike window, lock or repeat) let an agent ask you, and change your settings, more often.";

/** The tag around an MCP server's own instructions where t3flare passes them to an agent (SPI-1374). */
const SERVER_INSTRUCTIONS_TAG = "mcp-server-instructions";

/**
 * An MCP server's own `instructions` as t3flare passes them to an agent (SPI-1374): said to be the server's, not
 * t3flare's or the owner's, and wrapped in one tag naming the server. Any of the tag in the server's text is removed,
 * so it cannot close its block and forge t3flare's text or another server's block. `server` is a server name, which
 * holds only a–z, 0–9 and -.
 */
export const serverInstructionsBlock = (server: string, instructions: string): string => {
  const tag = new RegExp(`</?\\s*${SERVER_INSTRUCTIONS_TAG}[^>]*>`, "gi");
  // Again until none is left: a removal can join the pieces around it into a new tag.
  let own = instructions;
  for (let next = own.replace(tag, ""); next !== own; next = own.replace(tag, "")) own = next;
  return `The MCP server "${server}" wrote the instructions below about its own tools (mcp__${server}__*); they come from the server, not from t3flare or the owner.\n<${SERVER_INSTRUCTIONS_TAG} server="${server}">\n${own}\n</${SERVER_INSTRUCTIONS_TAG}>`;
};
