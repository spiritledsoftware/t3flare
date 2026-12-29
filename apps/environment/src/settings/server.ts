// @effect-diagnostics globalDate:off globalTimers:off
// The Settings server (ADR-0035, plan D2, D3, D7, D8, D9, D14, D16, D17), pure over its deps: t3flare's own agents'
// door, M3 (SPI-1198) and M4 (SPI-1199). The MCP host calls it for the `settings` entry of the MCP server set, before
// any inventory or pausing logic, with the caller the Environment derived (never one the agent states) and the call's
// asker.
//
// - Reads run for every caller and never carry a secret value, a fingerprint, a URL's query or an authorization URL
//   (D14). Linked work reads and writes as the owner's own thread does (ADR-0035's SPI-1356 refinement).
// - A write is judged here, once (D7), in this order: the access switch; plan mode (and no mode record); validation by the registry; the expected revision (D15); the Change tier (D5); the caps (D16); then
//   run, or ask the owner on one owner-only approval card on the calling thread. The Session's `mcp` extension and the
//   relay keep only the plan refusal for this server and raise no card of their own.
// - An asked change (D8, D9) always asks, in every mode: it becomes an Open change (openChanges.ts), shown on an
//   owner-only approval card written here (never by the agent) and on the Change page, and the first answer wins. A
//   change that needs the page (a secret, a sign-in, a skills install or update, or text too long for a card,
//   `oversize`; D6) is approved on the page alone.
// - Every change goes through `ops.ts`, as the panel's do.
// - The Owner-client door (M5a, SPI-1200; `settingsOwnerCall`, at the end) shares the reads and the planned writes. An
//   Owner client has no thread or mode: a free change runs, and an asked change becomes an Open change in its
//   Elicitation mode, which the endpoint (endpoint.ts) delivers and the Change page answers.
import {
  type BaseBuildRecord,
  imageSetupTooLong,
  applyChange,
  applyToolsChange,
  BUILTIN_TOOLS,
  OFFERED_PRESETS,
  applyEnvironmentChange,
  CARD_TEXT_MAX,
  cardText,
  ENVIRONMENT_SETTINGS,
  EXTENSIONS,
  fieldProblem,
  fitStoredVariables,
  fitVariables,
  type HarnessChange,
  isRecord,
  isSealedValue,
  isSecretField,
  mcpServersOf,
  ownEntry,
  PLAN_REFUSAL,
  resolveEnvironment,
  resolveHarness,
  type SealedValue,
  secretTextProblem,
  SETTINGS_SERVER,
  type SettingsServerLimits,
  settingsServerElicitationModeOf,
  settingsServerLimitsOf,
  NEXT_USE_SETTING_KEYS,
  SWEEP_SETTING_KEYS,
  t3AsksForDirect,
  type TierVerdict,
  tierOf,
  type ToolClass,
  variableEntries,
  variableNameProblem,
  variableValueProblem,
  visible,
  withheldFromCommands,
  disclosureReport,
  type EnvironmentKey,
  limitHit,
  SETTINGS_SERVER_LIMIT_KEYS,
  SETTINGS_SERVER_LIMITS,
} from "@t3flare/harness-registry";
import type { CliOverridesView } from "../updates/cliOverrides.ts";
import type { CliUpdateView } from "../updates/inPlaceCliUpdate.ts";

import { planPurge, purgeNow, type WorkspaceActionsDeps } from "../agents/workspaceActions.ts";
import { workspacesView } from "../agents/workspaceView.ts";
import type { ParkedChangeAnswer } from "../provider/cli/parked.ts";

import { decodeToolsChange, withoutNulls } from "../harness/changeBodies.ts";
import { containerCostTable } from "../harness/containerCost.ts";
import { changePagePath, OPEN_CHANGES_PATH } from "../harness/paths.ts";
import {
  changeEnvironment,
  changeExtension,
  changeTools,
  changeSkills,
  type OpOptions,
  type OpsDeps,
  readAudit,
} from "../harness/ops.ts";
import type { AuditActor } from "../harness/store.ts";
import {
  extensionSecretLabelOf,
  resolvedForRead,
  sealVariablesIn,
  variableSecretLabelOf,
} from "../harness/variableSeal.ts";
import { isSecretRefObject, parseSecretRefInput, type SecretRefConsumer, type SecretRefInput } from "./secretRefs.ts";
import { canonicalJson } from "../mcp/canonical.ts";
import {
  normalizeSkillAgentScope,
  sha256Hex,
  SKILL_AGENTS,
  type SkillAgentScope,
  skillAgentScopeProblem,
} from "@t3flare/skills";
import { previewAtCommit, viewSkill } from "../skills/api.ts";
import { parseSkillSource } from "../skills/source.ts";
import { type EndpointCaller, OFF_MESSAGE, type OwnCaller, type ThreadModes } from "./caller.ts";
import {
  type AnsweredBy,
  APPLIED_WINDOW_MS,
  capKeyOf,
  changeArgsProblem,
  type ChangeCaller,
  changeHash,
  type ChangeMode,
  type ChangeRecord,
  durationText,
  isChangeId,
  isOpen,
  NETWORK_READS,
  newChangeId,
  type OwnerMode,
  READ_WINDOW_MS,
  scrubUrls,
  type SettingsChanges,
} from "./changes.ts";
import {
  type AnswerDeps,
  answerOpenChange,
  type ApplyResult,
  capRefusal,
  type CapRefusal,
  type ChangeOutcome,
  type ChangesApi,
  closeOpenChange,
  closeOrSettle,
  openChangeSummary,
  outcomeOf,
} from "./openChanges.ts";
import {
  type ChangeScope,
  inspectRecordConflicts,
  type LiveState,
  type OutOfBandConflict,
  overlappingKeysOf,
  pendingChangeSummary,
  type PendingOverlap,
  rebaseArgsForTool,
  scopeForEnvironment,
  scopeForExtension,
  scopeForNamedSkill,
  scopeForNamedSkills,
  scopeForPurge,
  scopeForSkillsItem,
  scopeForTools,
} from "./scope.ts";
import { askedByText, changeText, environmentItems, extensionItems, shownSkills, toolsItems } from "./render.ts";
import { settingsToolOf } from "./tools.ts";
import type { ChangeEntity, ChangeItem, ChangeView, PageReason, SettingsCallAnswer } from "./types.ts";

export interface SettingsServerDeps {
  readonly ops: OpsDeps;
  /** The thread's modes: the adapter's record for a Durable agent, `cliThreadState` for a CLI agent. */
  readonly modes: (caller: OwnCaller) => ThreadModes | undefined;
  readonly changes: SettingsChanges;
  /** The configured host's origin (`https://<host>`), when known: the Change page's and the panel's links start there. */
  readonly origin: () => string | undefined;
  /** The panel's Status. */
  readonly status?: () => Readonly<Record<string, unknown>>;
  /** The Base snapshot's record as the Builder last reported it (SPI-1332): `get_status` shows it, a failure's output included. */
  readonly baseBuild?: () => BaseBuildRecord | undefined;
  /** Read-only CLI floor vs. active override summary (ADR-0054, #384): `get_status` exposes it without any MCP write tool. */
  readonly cliOverrides?: () => CliOverridesView;
  /** Live or last staged in-place CLI update status (refreshed from Builder while building). */
  readonly stagedCliUpdate?: () => CliUpdateView | null | Promise<CliUpdateView | null>;
  /** Asks the Builder to build the saved settings again (`rebuild_base`, ADR-0047 §5). Without it the tool is refused. */
  readonly rebuildBase?: (reason: string) => Promise<BaseBuildRecord>;
  /** The last Test base build's record as the test Builder reported it (SPI-1334): `get_status` shows it beside the Base snapshot's. */
  readonly testBaseBuild?: () => BaseBuildRecord | undefined | Promise<BaseBuildRecord | undefined>;
  /** Asks the test Builder to test a proposed Image setup (`test_base_build`, ADR-0047 §8). Without it the tool is refused. */
  readonly testBase?: (imageSetup: string, reason: string) => Promise<BaseBuildRecord>;
  /** The Containers running now. */
  readonly running?: () => Promise<{ readonly count: number; readonly holders: ReadonlyArray<string> } | null>;
  readonly log?: (event: Record<string, unknown>) => void;
  /**
   * An Open change closed, by any answer or without one (SPI-1404): the Environment DO brings a CLI turn's park question
   * on it in line (`parkedChanges.ts`). Fire-and-forget: it never changes or delays the close.
   */
  readonly changeClosed?: AnswerDeps["changeClosed"];
  /**
   * The Workspaces (ADR-0044 §5): `list_workspaces` reads them and `purge_workspace` purges one through
   * `workspaceActions.ts`, as the Settings page does. Without it both answer that they are not available here.
   */
  readonly workspaces?: WorkspaceActionsDeps;
  /**
   * Consumes a one-use T3 Code `secretRef` from the Environment DO's secret-request store (`secretRefs.ts`, #363).
   * Required for `{ secretRef, prefix? }` inputs on secret Variables and secret Extension settings.
   */
  readonly consumeSecretRef?: SecretRefConsumer;
  /**
   * Resolves an own agent's calling thread id to its T3 `projectId` so `secretRef` consumption stays project-scoped
   * and fails closed when the project cannot be established.
   */
  readonly threadProjectId?: (threadId: string) => string | undefined;
}

/** The status every write's result carries (plan D11's `structuredContent`; `waiting` is an Owner client's, M5). */
export type WriteStatus =
  | "applied"
  | "unchanged"
  | "waiting"
  | "declined"
  | "withdrawn"
  | "expired"
  | "moved"
  | "conflict"
  | "refused";

export const NO_MODES_REFUSAL =
  "t3flare has no record of this thread's modes (the Environment restarted during the turn), so it changes no settings now. Try again in the thread's next turn.";
export const READ_ONLY_REFUSAL =
  "The owner made the Settings server read-only; its write tools are refused. Only the Settings page changes that.";

/** When a change applies, by what it changed (plan D17). */
export const APPLIES_AT = {
  harness:
    "Applies at each thread's next turn, this one included. A CLI agent's server list changes at its next process.",
  environment:
    "Applies when each Workspace's Container next starts. Not in a Container that is running now, this one included; do not retry to see it.",
  /** The Grace (ADR-0043): read by the Sweep, which a change to it brings forward, never by a Container. */
  sweep: "Applies at the next Sweep, within minutes: every purge date moves with it.",
  /** How long usage records are kept (SPI-1323): read at each record and its prune, never by a Container. */
  usageRetention:
    "Applies at the next prune of the usage records (at most once an hour, as usage is recorded) and to usage recorded from then on.",
  /** How long pi's and Claude Code's sessions are kept (SPI-1323, SPI-1367): read at each spawn, never by a Container. */
  piSessionRetention: "Applies at each Pi or Claude Code start.",
  /**
   * The settings read at their own next use (SPI-1366, and SPI-1365's outside requests): never a Container start. Each
   * setting's description says which use.
   */
  nextUse: "Applies at each one's next use, as its description says; no Container start is needed.",
  skills: "Files at each thread's next turn; the listing at the next context window; the composer at once.",
  /** A Purge (ADR-0044 §5). */
  purge: "Applies at once; it cannot be undone.",
  /** The Base snapshot's Rebuild (SPI-1332). */
  base: "The Builder builds the saved settings again (a build under way goes on); get_status shows the Base snapshot's state. New Containers start from it once it is ready.",
  /** A Test base build (SPI-1334). */
  test: "The test Builder runs the proposed Image setup with the saved Global mise config, Variables and limits, as a Base build would; nothing is saved. get_status shows its result as testBaseBuild; its snapshot is never used, and a new test cancels one under way.",
} as const;

const json = (value: unknown) => JSON.stringify(value, null, 2);

/**
 * A read's answer, as the page shows it (plan D14): Variables' values, the Global mise config and a SKILL.md appear as
 * they are, so a read-then-write of them round-trips unchanged (SPI-1198 review).
 */
const read = (value: Readonly<Record<string, unknown>>): SettingsCallAnswer => ({
  kind: "result",
  isError: false,
  text: json(value),
  structured: value,
});

const readError = (text: string): SettingsCallAnswer => ({ kind: "result", isError: true, text: scrubUrls(text) });

const written = (
  status: WriteStatus,
  text: string,
  extra: Readonly<Record<string, unknown>> = {},
): SettingsCallAnswer => ({
  kind: "result",
  isError: status !== "applied" && status !== "unchanged" && status !== "waiting",
  text,
  structured: { status, ...extra },
});

/** The Settings server's access switch (plan D2): what its stored entry says now. */
export type AccessSwitch = "off" | "read-only" | "on";

export const accessSwitchOf = (deps: Pick<SettingsServerDeps, "ops">): AccessSwitch => {
  const access = mcpServersOf(deps.ops.store.load())[SETTINGS_SERVER];
  if (access === undefined || !access.enabled) return "off";
  return access.writes === false ? "read-only" : "on";
};

/**
 * Whether the owner hid a tool on the Settings server's entry: its own `toolExposure`, else the server's `exposure`, as
 * the own door's listing (McpHost.tools) and call (McpHost.call) read it.
 */
export const hiddenTools = (deps: Pick<SettingsServerDeps, "ops">): ((tool: string) => boolean) => {
  const entry = mcpServersOf(deps.ops.store.load())[SETTINGS_SERVER];
  return (tool) => (ownEntry(entry?.toolExposure, tool) ?? entry?.exposure) === "hidden";
};

/** Why an Open change is not applied when the owner hid its tool after it opened (SPI-1195 review): it names the panel. */
export const HIDDEN_SINCE_REFUSAL = (tool: string): string =>
  `the owner hid ${tool} on the Settings server after this change was asked; only the Settings page shows it again.`;

/** Why the access switch refuses a write now (off or read-only), or undefined when it is on. */
const accessBar = (
  deps: Pick<SettingsServerDeps, "ops">,
): { readonly reason: string; readonly text: string } | undefined => {
  const access = accessSwitchOf(deps);
  return access === "off"
    ? { reason: "off", text: OFF_MESSAGE }
    : access === "read-only"
      ? { reason: "read-only", text: READ_ONLY_REFUSAL }
      : undefined;
};

/** A cap's refusal as a write's result (plan D16): its text, its reason, and the open change it names. */
const refusal = (capped: CapRefusal, extra: Readonly<Record<string, unknown>> = {}): SettingsCallAnswer =>
  written("refused", capped.text, {
    tier: "asked",
    reason: capped.reason,
    ...(capped.changeId === undefined ? {} : { changeId: capped.changeId }),
    ...extra,
  });

const stringArg = (args: Readonly<Record<string, unknown>>, key: string): string | undefined =>
  typeof args[key] === "string" ? (args[key] as string) : undefined;

const objectArg = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

// ── Reads ─────────────────────────────────────────────────────────────────────────────────────────────────────────

const getSettings = async (
  deps: SettingsServerDeps,
  args: Readonly<Record<string, unknown>>,
): Promise<SettingsCallAnswer> => {
  if (args.entity === "harness") {
    const stored = deps.ops.store.load();
    const extensions = deps.ops.extensions ?? EXTENSIONS;
    const resolved = resolveHarness(stored, {}, extensions);
    const settingsEntry = mcpServersOf(stored)[SETTINGS_SERVER];
    return read({
      entity: "harness",
      revision: stored.revision,
      tools: BUILTIN_TOOLS.map((tool) => ({
        name: tool.name,
        extension: tool.extension,
        exposure: resolved.tools[tool.name],
        exposures: tool.exposures,
      })),
      t3: { exposure: resolved.t3.exposure, tools: resolved.t3.tools, listed: deps.ops.store.lastT3Tools() ?? null },
      presets: OFFERED_PRESETS,
      extensions: extensions.map((entry) => ({
        id: entry.id,
        title: entry.title,
        description: entry.description,
        enabled: resolved.extensions[entry.id]?.enabled ?? false,
        switch:
          entry.tools !== undefined
            ? `none: on while any of its tools (${entry.tools.join(", ")}) is not hidden; change_tools sets them`
            : entry.locked !== undefined
              ? `locked: ${entry.locked}`
              : entry.default === "always"
                ? "always on"
                : entry.guard === true
                  ? "a Guard: turning it on or off is asked"
                  : "off to on is asked; on to off is free",
        settings: Object.entries(entry.settings).map(([key, setting]) => {
          const rawStored = stored.global.extensions?.[entry.id]?.settings?.[key];
          const secretSet = isSecretField(setting.schema) && isSealedValue(rawStored);
          return {
            key,
            title: setting.title,
            description: setting.description,
            value: resolved.extensions[entry.id]?.settings[key],
            ...(isSecretField(setting.schema) ? { secret: true, ...(secretSet ? { valueRedacted: true } : {}) } : {}),
            schema: setting.schema,
            tier: entry.guard === true ? "asked" : (setting.tier ?? "asked"),
            // Where the Settings page shows it (ADR-0049 §6), so an agent can point the Owner to it.
            ...(extensions === EXTENSIONS ? disclosureReport({ extension: entry.id, key }) : {}),
          };
        }),
      })),
      settingsServer: {
        enabled: settingsEntry?.enabled ?? true,
        writes: settingsEntry?.writes ?? true,
        elicitationMode: settingsServerElicitationModeOf(stored),
      },
      // The Settings server's own limits (SPI-1322): its entry's settings, judged by direction (#364: tightening one
      // free, loosening one asked), each with where the page shows it.
      settingsServerLimits: SETTINGS_SERVER_LIMIT_KEYS.map((key) => ({
        key,
        title: SETTINGS_SERVER_LIMITS[key].title,
        description: SETTINGS_SERVER_LIMITS[key].description,
        value: settingsServerLimitsOf(stored)[key],
        schema: SETTINGS_SERVER_LIMITS[key].schema,
        tier: SETTINGS_SERVER_LIMITS[key].tier ?? "asked",
        ...disclosureReport({ settingsServer: key }),
      })),
    });
  }
  if (args.entity === "environment") {
    const stored = deps.ops.store.loadEnvironment();
    // A secret Variable as set, or as unreadable when this credentials key does not open it (ADR-0046).
    const resolved: Readonly<Record<string, unknown>> = await resolvedForRead(stored, deps.ops.variableSealer);
    return read({
      entity: "environment",
      revision: stored.revision,
      settings: Object.entries(ENVIRONMENT_SETTINGS).map(([key, setting]) => ({
        key,
        title: setting.title,
        description: setting.description,
        value: resolved[key],
        schema: setting.schema,
        tier: (setting as { readonly tier?: string }).tier ?? "asked",
        ...disclosureReport({ environment: key as EnvironmentKey }),
      })),
      running: (await deps.running?.()) ?? null,
      costs: containerCostTable(resolveEnvironment(stored)),
    });
  }
  return readError("entity is harness or environment");
};

const listSkills = (deps: SettingsServerDeps, args: Readonly<Record<string, unknown>>): SettingsCallAnswer => {
  if (deps.ops.skills === undefined) return readError("The Environment skills are not available here.");
  const revision = deps.ops.skills.store.revision();
  const name = stringArg(args, "name");
  if (name === undefined) return read({ revision, skills: deps.ops.skills.store.list() });
  const viewed = viewSkill(deps.ops.skills, name);
  return "json" in viewed ? read({ revision, ...(viewed.json as Record<string, unknown>) }) : readError(viewed.text);
};

const skillsRead = async (
  deps: SettingsServerDeps,
  route: "/preview" | "/check",
  body: Record<string, unknown>,
  actor: AuditActor,
): Promise<SettingsCallAnswer> => {
  const answer = await changeSkills(deps.ops, route, body, { actor });
  return "json" in answer && answer.status === 200
    ? read(answer.json as Record<string, unknown>)
    : readError("text" in answer ? answer.text : json(answer.json));
};

// ── Writes ────────────────────────────────────────────────────────────────────────────────────────────────────────

/** What running a planned write answered. `authorizationUrl` is a sign-in's, for the Change page's own response only. */
type RunResult =
  | { readonly ok: true; readonly unchanged?: boolean; readonly authorizationUrl?: string }
  | { readonly ok: false; readonly error: string; readonly moved?: number };

/** What an asked change shows (its items and fixed lines), or why it cannot be asked (a skill's preview failed). */
type Described =
  | { readonly items: ReadonlyArray<ChangeItem>; readonly lines: ReadonlyArray<string> }
  | { readonly refused: string };

/** What a write changes, in the words its card and page use, and when it applies (plan D17). */
interface Target {
  readonly entity: ChangeEntity;
  readonly subject: string;
  readonly appliesAt: string;
}

const TARGET = {
  extension: { entity: "harness", subject: "the Harness settings", appliesAt: APPLIES_AT.harness },
  tools: { entity: "harness", subject: "the tools' Exposures (Harness settings)", appliesAt: APPLIES_AT.harness },
  environment: { entity: "environment", subject: "the Environment settings", appliesAt: APPLIES_AT.environment },
  skills: { entity: "skills", subject: "the Environment skills", appliesAt: APPLIES_AT.skills },
} as const satisfies Readonly<Record<string, Target>>;

/** A write made ready: its entity, tier, touched scope, what it shows when asked, and how it runs through the ops. */
interface Planned extends Target {
  readonly verdict: TierVerdict;
  /** Exact touched keys and secret-safe before/proposed snapshots (#366); undefined for `change_skills` install until `describe()` resolves skill names. */
  readonly scope?: ChangeScope;
  /** The free card's first line, for a write that is no change of settings (a Test base build); a Rebuild's or a change's otherwise. */
  readonly asks?: string;
  /** What its change row keeps of the call, when not the call's own arguments (a Test base build's script, by its size and digest). */
  readonly recorded?: () => Promise<Readonly<Record<string, unknown>>>;
  /**
   * The change as validated, without anything the call carried that the change ignores (plan D16, SPI-1199 review): the
   * declined-repeat hash is of this, so junk keys in the arguments cannot dodge it.
   */
  readonly normalized: Readonly<Record<string, unknown>>;
  /** Its `describe` reads GitHub (a skill's preview at a commit): it counts toward the network read cap. */
  readonly network?: true;
  /** Its items for the card and the page; may read GitHub (a skill's preview), so only an asked change calls it. */
  readonly describe: () => Promise<Described>;
  /** Runs it. `secret` is a header value typed on the Change page; `shown` the Open change's view (a skill's digests). */
  readonly run: (
    options: OpOptions,
    extra?: { readonly secret?: string; readonly shown?: ChangeView },
  ) => Promise<RunResult>;
}

type PlanOrRefusal = Planned | { readonly refused: string };

const fromOutcome = (outcome: {
  readonly ok: boolean;
  readonly error?: string;
  readonly status?: number;
  readonly revision?: number;
  readonly unchanged?: true;
}): RunResult =>
  outcome.ok
    ? { ok: true as const, ...(outcome.unchanged === true ? { unchanged: true } : {}) }
    : {
        ok: false as const,
        error: outcome.error ?? "refused",
        ...(outcome.status === 409 && outcome.revision !== undefined ? { moved: outcome.revision } : {}),
      };

const planExtension = (deps: SettingsServerDeps, rawArgs: Readonly<Record<string, unknown>>): PlanOrRefusal => {
  const args = withoutNulls(rawArgs);
  const extension = stringArg(args, "extension");
  if (extension === undefined) return { refused: "extension names one extension" };
  if (args.enabled !== undefined && typeof args.enabled !== "boolean") return { refused: "enabled is true or false" };
  const rawSettings = args.settings === undefined ? undefined : objectArg(args.settings);
  if (args.settings !== undefined && rawSettings === undefined)
    return { refused: "settings is an object of setting names and values" };
  const settings = rawSettings === undefined ? undefined : withoutNulls(rawSettings);
  const change: HarnessChange = {
    extension,
    ...(args.enabled === undefined ? {} : { enabled: args.enabled as boolean }),
    ...(settings === undefined ? {} : { settings }),
  };
  const extensions = deps.ops.extensions ?? EXTENSIONS;
  const stored = deps.ops.store.load();
  const applied = applyChange(stored, change, extensions);
  if (!applied.ok) return { refused: applied.error };
  // Secret extension settings hash by fingerprint (not IV/ciphertext), matching secret Variables in `planEnvironment`.
  const normalizedSettings =
    settings === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(settings).map(([key, value]) => [
            key,
            isSealedValue(value) ? { secret: true, fingerprint: value.fingerprint } : value,
          ]),
        );
  return {
    ...TARGET.extension,
    verdict: tierOf({ entity: "extension", stored, change, extensions }),
    scope: scopeForExtension(stored, change, extensions),
    normalized: {
      ...change,
      ...(normalizedSettings === undefined ? {} : { settings: normalizedSettings }),
    },
    describe: async () => extensionItems(stored, change, extensions),
    run: async (options) => fromOutcome(await changeExtension(deps.ops, change, options, { sealedAtDoor: true })),
  };
};

const planTools = (deps: SettingsServerDeps, args: Readonly<Record<string, unknown>>): PlanOrRefusal => {
  const decoded = decodeToolsChange(args);
  if (!decoded.ok) return { refused: decoded.error };
  const { change } = decoded;
  const stored = deps.ops.store.load();
  const applied = applyToolsChange(stored, change);
  if (!applied.ok) return { refused: applied.error };
  const asksForDirect = t3AsksForDirect(deps.ops.store.lastT3Tools());
  return {
    ...TARGET.tools,
    verdict: tierOf({ entity: "tools", stored, change, asksForDirect }),
    scope: scopeForTools(stored, change),
    normalized: { ...change },
    describe: async () => toolsItems(stored, change, asksForDirect),
    run: async (options) => fromOutcome(changeTools(deps.ops, change, options)),
  };
};

/** When an Environment change applies (ADR-0043 §2): the Grace at the next Sweep, the rest at a Container start; both when it moves both. */
const environmentAppliesAt = (keys: ReadonlyArray<string>): string => {
  const among = (group: ReadonlyArray<string>) => keys.filter((key) => group.includes(key));
  const own = [
    { keys: among(SWEEP_SETTING_KEYS), text: APPLIES_AT.sweep },
    { keys: among(["usageRetentionDays"]), text: APPLIES_AT.usageRetention },
    { keys: among(["piSessionRetentionDays"]), text: APPLIES_AT.piSessionRetention },
    { keys: among(NEXT_USE_SETTING_KEYS), text: APPLIES_AT.nextUse },
  ].filter((group) => group.keys.length > 0);
  const rest = keys.length - own.reduce((sum, group) => sum + group.keys.length, 0);
  if (own.length === 0) return APPLIES_AT.environment;
  if (own.length === 1 && rest === 0) return own[0]!.text;
  return [
    ...(rest > 0 ? [APPLIES_AT.environment] : []),
    ...own.map((group) => `${group.keys.join(" and ")}: ${group.text}`),
  ].join(" ");
};

/**
 * What an answer adds for a change whose Variables name ones that reach no command (ADR-0046 §3): t3flare's own
 * (T3FLARE_, T3CODE_) and the Container's shell's. Empty when there are none.
 */
const withheldText = (variables: unknown): string => {
  const names = fitVariables(variables)
    .map((variable) => variable.name)
    .filter(withheldFromCommands);
  return names.length === 0
    ? ""
    : ` ${names.join(", ")} ${names.length === 1 ? "is a name" : "are names"} t3flare or the Container's shell keeps for itself: stored, but ${names.length === 1 ? "it reaches" : "they reach"} no command.`;
};

const planEnvironment = (deps: SettingsServerDeps, args: Readonly<Record<string, unknown>>): PlanOrRefusal => {
  const rawSettings = objectArg(args.settings);
  if (rawSettings === undefined) return { refused: "settings is an object of Environment settings" };
  const settings = withoutNulls(rawSettings);
  const stored = deps.ops.store.loadEnvironment();
  const applied = applyEnvironmentChange(stored, { settings });
  if (!applied.ok) return { refused: applied.error };
  return {
    ...TARGET.environment,
    appliesAt:
      environmentAppliesAt(applied.changed.length > 0 ? applied.changed : Object.keys(settings)) +
      withheldText(settings.variables),
    verdict: tierOf({ entity: "environment", stored, change: { settings } }),
    scope: scopeForEnvironment(stored, settings),
    // Hashed as read (ADR-0046): a secret Variable by its fingerprint, a keyed HMAC of its value, not its sealed value,
    // whose IV differs each time: the same secret change hashes the same for the declined-repeat refusal and reuse.
    normalized: {
      settings:
        settings.variables === undefined ? settings : { ...settings, variables: fitVariables(settings.variables) },
    },
    describe: async () => ({ items: environmentItems(stored, settings), lines: [] }),
    // The door sealed these arguments (`sealedArgs`), or an Open change kept them so.
    run: async (options) => fromOutcome(await changeEnvironment(deps.ops, settings, options, { sealedAtDoor: true })),
  };
};

/**
 * An install's source as the hash covers it (SPI-1200 and SPI-1201 reviews): its repo alone (GitHub's names are
 * case-insensitive), however it was spelled (`owner/repo`, `owner/repo@skill`, a tree URL with or without a path). An
 * install fetches the repo at the commit and the named folders, which are repo-relative whatever the source said; the
 * source's ref, path and skill only narrow the preview, which must find every folder. A source that does not parse is
 * hashed as given (the preview refuses it).
 */
const canonicalSkillSource = (source: string): string => {
  const parsed = parseSkillSource(source);
  return parsed.ok ? parsed.source.repo.toLowerCase() : source;
};

/** The digests an Open change's skills were shown with, by folder (plan D8): the apply refuses others. */
const digestsOf = (shown: ChangeView | undefined): Readonly<Record<string, string>> | undefined => {
  const item = shown?.items.find((each) => each.kind === "skills");
  return item?.kind === "skills"
    ? Object.fromEntries(item.skills.map((skill) => [skill.path, skill.digest]))
    : undefined;
};

const parseSkillAgentsArg = (
  raw: unknown,
  required: boolean,
): { readonly ok: true; readonly agents: SkillAgentScope } | { readonly ok: false; readonly error: string } => {
  if (raw === undefined) {
    return required
      ? {
          ok: false,
          error: `set_agents requires agents: "all" or a non-empty array of ${SKILL_AGENTS.join(", ")}. To turn a skill off for every agent, use op "disable" instead.`,
        }
      : { ok: true, agents: "all" };
  }
  if (Array.isArray(raw) && raw.length === 0) {
    return {
      ok: false,
      error: `agents cannot be an empty array; use op "disable" to turn a skill off for every agent, or pass "all" or a non-empty array of ${SKILL_AGENTS.join(", ")}.`,
    };
  }
  const problem = skillAgentScopeProblem(raw);
  if (problem !== undefined) return { ok: false, error: `agents ${problem}` };
  return { ok: true, agents: normalizeSkillAgentScope(raw as SkillAgentScope) };
};

const parseTargetSkillNames = (
  args: Readonly<Record<string, unknown>>,
):
  | { readonly ok: true; readonly batch: boolean; readonly names: ReadonlyArray<string> }
  | { readonly ok: false; readonly error: string } => {
  if (args.name !== undefined && args.names !== undefined)
    return { ok: false, error: "provide either name or names, not both" };
  if (args.names !== undefined) {
    if (!Array.isArray(args.names) || args.names.length === 0)
      return { ok: false, error: "names must be a non-empty array of Environment skill names" };
    const seen = new Set<string>();
    const names: Array<string> = [];
    for (const entry of args.names) {
      if (typeof entry !== "string" || entry.trim() === "")
        return { ok: false, error: "names must contain non-empty skill names" };
      if (!seen.has(entry)) {
        seen.add(entry);
        names.push(entry);
      }
    }
    return { ok: true, batch: true, names };
  }
  const name = stringArg(args, "name");
  if (name === undefined) return { ok: false, error: "No Environment skill is named ." };
  return { ok: true, batch: false, names: [name] };
};

const planSkills = (deps: SettingsServerDeps, rawArgs: Readonly<Record<string, unknown>>): PlanOrRefusal => {
  const skills = deps.ops.skills;
  if (skills === undefined) return { refused: "The Environment skills are not available here." };
  const args = withoutNulls(rawArgs);
  const op = stringArg(args, "op");
  const name = stringArg(args, "name");
  const row = name === undefined ? undefined : skills.store.get(name);
  const skillsRun =
    (route: "/install" | "/update" | "/remove" | "/enable" | "/agents", body: Record<string, unknown>) =>
    async (options: OpOptions, extra?: { readonly shown?: ChangeView }): Promise<RunResult> => {
      const digests = digestsOf(extra?.shown);
      const answer = await changeSkills(
        deps.ops,
        route,
        { ...body, ...(digests === undefined ? {} : { digests }) },
        options,
      );
      if (answer.status === 200) {
        // An install answers each skill's own outcome: one kept is applied; none kept is a failure.
        const results =
          "json" in answer
            ? (answer.json as { readonly results?: ReadonlyArray<{ readonly name: string; readonly error?: string }> })
                .results
            : undefined;
        if (results !== undefined && results.length > 0 && results.every((result) => result.error !== undefined))
          return { ok: false, error: results.map((result) => `${result.name}: ${result.error}`).join("; ") };
        if ("json" in answer && (answer.json as { readonly action?: string }).action === "unchanged")
          return { ok: true, unchanged: true };
        return { ok: true };
      }
      const error = "text" in answer ? answer.text : json(answer.json);
      return answer.status === 409 ? { ok: false, error, moved: skills.store.revision() } : { ok: false, error };
    };
  const planned = (
    verdict: TierVerdict,
    normalized: Planned["normalized"],
    describe: Planned["describe"],
    run: Planned["run"],
    options: { readonly network?: true; readonly scope?: ChangeScope } = {},
  ): Planned => ({
    ...TARGET.skills,
    verdict,
    ...(options.scope === undefined ? {} : { scope: options.scope }),
    normalized,
    describe,
    run,
    ...(options.network === undefined ? {} : { network: options.network }),
  });
  const preview = async (
    input: { readonly source: string; readonly commit: string; readonly folders: ReadonlyArray<string> },
    op: "install" | "update",
    extra: { readonly from?: string; readonly agents?: SkillAgentScope } = {},
  ): Promise<Described> => {
    const found = await previewAtCommit({ reader: skills.reader, now: deps.ops.now }, input);
    if (!found.ok) return { refused: found.error };
    const missing = input.folders.filter((folder) => !found.preview.skills.some((skill) => skill.path === folder));
    if (missing.length > 0)
      return {
        refused: `no skill at ${missing.map((folder) => (folder === "" ? "the repo's root" : folder)).join(", ")} at ${input.commit.slice(0, 7)}; preview again`,
      };
    return {
      items: [
        {
          kind: "skills",
          op,
          source: input.source,
          repo: found.preview.repo,
          ref: found.preview.ref,
          commit: input.commit,
          ...(extra.from === undefined ? {} : { from: extra.from }),
          ...(extra.agents === undefined ? {} : { agents: extra.agents }),
          skills: shownSkills(found.preview.skills),
        },
      ],
      lines: [],
    };
  };
  switch (op) {
    case "install": {
      if (args.names !== undefined)
        return { refused: "names is only supported for op set_agents, enable, disable, or remove" };
      const source = stringArg(args, "source");
      const commit = stringArg(args, "commit");
      if (source === undefined || commit === undefined || !/^[0-9a-f]{40}$/.test(commit))
        return { refused: "install names the source and the previewed 40-hex commit" };
      if (
        !Array.isArray(args.folders) ||
        args.folders.length === 0 ||
        !args.folders.every((folder) => typeof folder === "string")
      )
        return { refused: "install names at least one folder from the preview" };
      const parsedAgents = parseSkillAgentsArg(args.agents, false);
      if (!parsedAgents.ok) return { refused: parsedAgents.error };
      const folders = args.folders as ReadonlyArray<string>;
      const agents = parsedAgents.agents;
      return planned(
        tierOf({ entity: "skills", change: { op: "install" } }),
        // The folders as a set and the normalized agent scope: order and repeats install nothing different.
        { op, source: canonicalSkillSource(source), commit, folders: [...new Set(folders)].sort(), agents },
        () => preview({ source, commit, folders }, "install", { agents }),
        skillsRun("/install", { source, commit, folders, agents }),
        { network: true },
      );
    }
    case "update": {
      if (args.names !== undefined)
        return { refused: "names is only supported for op set_agents, enable, disable, or remove" };
      const commit = stringArg(args, "commit");
      if (row === undefined) return { refused: `No Environment skill is named ${name ?? ""}.` };
      if (commit === undefined || !/^[0-9a-f]{40}$/.test(commit))
        return { refused: "update names the 40-hex commit check_skill_updates answered" };
      const source = `https://github.com/${row.repo}/tree/${commit}${row.path === "" ? "" : `/${row.path}`}`;
      return planned(
        tierOf({ entity: "skills", change: { op: "update", name: row.name } }),
        { op, name: row.name, commit },
        () => preview({ source, commit, folders: [row.path] }, "update", { from: row.commit }),
        skillsRun("/update", { name, commit }),
        { network: true, scope: scopeForNamedSkill(skills.store, { op: "update", name: row.name, commit }) },
      );
    }
    case "set_agents": {
      const target = parseTargetSkillNames(args);
      if (!target.ok) return { refused: target.error };
      const parsedAgents = parseSkillAgentsArg(args.agents, true);
      if (!parsedAgents.ok) return { refused: parsedAgents.error };
      const agents = parsedAgents.agents;
      const missing = target.names.filter((skillName) => skills.store.get(skillName) === undefined);
      if (missing.length > 0) {
        return {
          refused:
            missing.length === 1
              ? `No Environment skill is named ${missing[0]}.`
              : `No Environment skills are named ${missing.join(", ")}.`,
        };
      }
      const rows = target.names.map((skillName) => skills.store.get(skillName)!);
      const canonicalNames = [...target.names].sort();
      const verdict =
        rows.length === 1
          ? tierOf({
              entity: "skills",
              change: { op: "set_agents", name: rows[0]!.name, before: rows[0]!.agents, after: agents },
            })
          : tierOf({
              entity: "skills",
              change: {
                op: "batch",
                items: rows.map((entry) => ({
                  op: "set_agents" as const,
                  name: entry.name,
                  before: entry.agents,
                  after: agents,
                })),
              },
            });
      const normalized =
        canonicalNames.length === 1 ? { op, name: canonicalNames[0]!, agents } : { op, names: canonicalNames, agents };
      return planned(
        verdict,
        normalized,
        async (): Promise<Described> => ({
          items: rows
            .filter((entry) => rows.length === 1 || JSON.stringify(entry.agents) !== JSON.stringify(agents))
            .map((entry) => ({
              kind: "skill-agents" as const,
              name: entry.name,
              before: entry.agents,
              after: agents,
              repo: entry.repo,
              commit: entry.commit,
            })),
          lines: [],
        }),
        skillsRun("/agents", target.batch ? { names: target.names, agents } : { name: rows[0]!.name, agents }),
        { scope: scopeForNamedSkills(skills.store, { op: "set_agents", names: target.names, agents }) },
      );
    }
    case "remove":
    case "enable":
    case "disable": {
      const target = parseTargetSkillNames(args);
      if (!target.ok) return { refused: target.error };
      const missing = target.names.filter((skillName) => skills.store.get(skillName) === undefined);
      if (missing.length > 0) {
        return {
          refused:
            missing.length === 1
              ? `No Environment skill is named ${missing[0]}.`
              : `No Environment skills are named ${missing.join(", ")}.`,
        };
      }
      const rows = target.names.map((skillName) => skills.store.get(skillName)!);
      const canonicalNames = [...target.names].sort();
      const normalized = canonicalNames.length === 1 ? { op, name: canonicalNames[0]! } : { op, names: canonicalNames };
      const describe = async (): Promise<Described> => ({
        items: rows.map((entry) => ({
          kind: "skill" as const,
          op,
          name: entry.name,
          repo: entry.repo,
          commit: entry.commit,
        })),
        lines: [],
      });
      if (op === "remove") {
        const verdict =
          rows.length === 1
            ? tierOf({ entity: "skills", change: { op: "remove", name: rows[0]!.name } })
            : tierOf({
                entity: "skills",
                change: { op: "batch", items: rows.map((entry) => ({ op: "remove" as const, name: entry.name })) },
              });
        return planned(
          verdict,
          normalized,
          describe,
          skillsRun("/remove", target.batch ? { names: target.names } : { name: rows[0]!.name }),
          { scope: scopeForNamedSkills(skills.store, { op: "remove", names: target.names }) },
        );
      }
      const enabled = op === "enable";
      const verdict =
        rows.length === 1
          ? tierOf({ entity: "skills", change: { op: "enable", name: rows[0]!.name, enabled } })
          : tierOf({
              entity: "skills",
              change: {
                op: "batch",
                items: rows.map((entry) => ({ op: "enable" as const, name: entry.name, enabled })),
              },
            });
      return planned(
        verdict,
        normalized,
        describe,
        skillsRun("/enable", target.batch ? { names: target.names, enabled } : { name: rows[0]!.name, enabled }),
        { scope: scopeForNamedSkills(skills.store, { op, names: target.names }) },
      );
    }
    default:
      return { refused: "op is install, update, set_agents, enable, disable or remove" };
  }
};

/**
 * The Base snapshot's Rebuild (ADR-0047 §5, SPI-1332): free, applied at once in every mode outside plan (#364), with no
 * revision: it builds the settings already saved.
 */
const planRebuildBase = (deps: SettingsServerDeps): PlanOrRefusal => {
  const rebuild = deps.rebuildBase;
  if (rebuild === undefined) return { refused: "the Builder is not available here" };
  return {
    entity: "base",
    subject: "the Base snapshot",
    appliesAt: APPLIES_AT.base,
    verdict: { tier: "free", reasons: ["the Base snapshot: built again from the saved settings (free)"] },
    normalized: {},
    describe: async () => ({ items: [], lines: [APPLIES_AT.base] }),
    run: async () => {
      try {
        await rebuild("an agent's Rebuild (rebuild_base)");
        return { ok: true };
      } catch (error) {
        return { ok: false, error: `the Builder could not be reached: ${String(error)}` };
      }
    },
  };
};

/**
 * A Test base build (ADR-0047 §8, SPI-1334): free, as a Rebuild is, with no revision: it saves nothing. The proposed
 * Image setup is bounded as the setting is. The declined-repeat hash is of the text, so a declined test of it is not
 * asked again for a while.
 */
const planTestBaseBuild = (deps: SettingsServerDeps, args: Readonly<Record<string, unknown>>): PlanOrRefusal => {
  const test = deps.testBase;
  if (test === undefined) return { refused: "the test Builder is not available here" };
  const imageSetup = args.imageSetup;
  if (typeof imageSetup !== "string") return { refused: "imageSetup is the Image setup to test, as text" };
  const tooLong = imageSetupTooLong(imageSetup);
  if (tooLong !== undefined) return { refused: tooLong };
  const bytes = new TextEncoder().encode(imageSetup).length;
  return {
    entity: "base",
    subject: "a Test base build of a proposed Image setup",
    asks: "An agent asks for a Test base build of a proposed Image setup:",
    appliesAt: APPLIES_AT.test,
    verdict: {
      tier: "free",
      reasons: [`a proposed Image setup of ${bytes} bytes: tested in the test Builder, not saved (free)`],
    },
    normalized: { imageSetup },
    // The text stays in the test Builder's storage (ADR-0047's SPI-1334 refinement): its row keeps its size and SHA-256.
    recorded: async () => ({ imageSetup: { bytes, sha256: await sha256Hex(imageSetup) } }),
    describe: async () => ({ items: [], lines: [APPLIES_AT.test] }),
    run: async () => {
      try {
        await test(imageSetup, "an agent's test (test_base_build)");
        return { ok: true };
      } catch (error) {
        return { ok: false, error: `the test Builder could not be reached: ${String(error)}` };
      }
    },
  };
};

const WORKSPACES_UNAVAILABLE = "The Workspaces are not available here.";

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/**
 * A Purge asked through the Settings server (ADR-0044 §2, §5): an unknown Workspace, or a set something
 * references, is refused before anything opens; otherwise it is always asked, in every mode, and names no revision (its
 * entity's is a constant 0). It purges files only, never a t3 project, and never with force. Its hash is the tool and the
 * Workspace, so a declined Purge of it is not asked again for a while.
 */
const planPurgeWorkspace = async (
  deps: SettingsServerDeps,
  args: Readonly<Record<string, unknown>>,
): Promise<PlanOrRefusal> => {
  const workspaces = deps.workspaces;
  if (workspaces === undefined) return { refused: WORKSPACES_UNAVAILABLE };
  const id = stringArg(args, "workspace");
  if (id === undefined || id === "")
    return { refused: "workspace is the id of one Workspace, as list_workspaces names it" };
  let planned: Awaited<ReturnType<typeof planPurge>>;
  try {
    planned = await planPurge(workspaces, id, deps.ops.now());
  } catch (error) {
    return {
      refused: `the Workspace's references could not be read, so nothing was asked: ${String(error)}`,
    };
  }
  if (!planned.ok) return { refused: planned.error };
  const { plan } = planned;
  const reason = `${id}: purged, with its files, ${plural(plan.worktrees.length, "Worktree Workspace")} and ${plural(plan.sessions, "Session")}`;
  return {
    entity: "workspaces",
    subject: `the Workspace ${id}`,
    appliesAt: APPLIES_AT.purge,
    verdict: { tier: "asked", reasons: [reason] },
    scope: scopeForPurge(id),
    normalized: { workspace: id },
    describe: async () => ({
      items: [
        {
          kind: "purge",
          id,
          workspaceKind: plan.kind,
          title: plan.title,
          status: plan.status,
          worktrees: plan.worktrees,
          sessions: plan.sessions,
          purgeDue: plan.purgeDue,
        },
      ],
      lines: [PURGE_LINE],
    }),
    run: async (options) => {
      // The Purge reads the references again (ADR-0044 §5); a read that fails is its own refusal. What throws past it may
      // have come after some of the set was purged, so it says nothing about what was left.
      const purged = await purgeNow(workspaces, id, { force: false, actor: options.actor }).catch((error: unknown) => ({
        ok: false as const,
        error: `the Purge could not finish: ${String(error)}; list_workspaces shows what is left`,
      }));
      return purged.ok ? { ok: true } : { ok: false, error: purged.error };
    },
  };
};

/** A Purge's fixed line (ADR-0044 §2): what it removes, and what it leaves to t3. */
export const PURGE_LINE =
  "Its files go for good; t3's project and threads are not touched. Its references are read again when it is approved, and a new one refuses it.";

const planWrite = async (
  deps: SettingsServerDeps,
  tool: string,
  args: Readonly<Record<string, unknown>>,
): Promise<PlanOrRefusal> => {
  switch (tool) {
    case "purge_workspace":
      return planPurgeWorkspace(deps, args);
    case "rebuild_base":
      return planRebuildBase(deps);
    case "test_base_build":
      return planTestBaseBuild(deps, args);
    case "change_extension":
      return planExtension(deps, args);
    case "change_tools":
      return planTools(deps, args);
    case "change_environment":
      return planEnvironment(deps, args);
    case "change_skills":
      return planSkills(deps, args);
    default:
      return { refused: `${tool} is not a write tool of the Settings server` };
  }
};

/** An entity's revision; Workspaces and Base snapshot are constant 0, while Harness, Environment, and Skills each keep their own (#366). */
const revisionOf = (deps: SettingsServerDeps, entity: ChangeEntity): number =>
  entity === "workspaces" || entity === "base"
    ? 0
    : entity === "harness"
      ? deps.ops.store.load().revision
      : entity === "skills"
        ? (deps.ops.skills?.store.revision() ?? 0)
        : deps.ops.store.loadEnvironment().revision;

const liveStateOf = (deps: SettingsServerDeps): LiveState => ({
  harness: deps.ops.store.load(),
  environment: deps.ops.store.loadEnvironment(),
  ...(deps.ops.skills === undefined ? {} : { skills: deps.ops.skills.store }),
  ...(deps.ops.extensions === undefined ? {} : { extensions: deps.ops.extensions }),
});

/** The Change page's URL for `id` on the configured host, when known (plan D10). */
export const changeUrlOf = (deps: Pick<SettingsServerDeps, "origin">, id: string): string | undefined => {
  const origin = deps.origin();
  return origin === undefined ? undefined : `${origin}${changePagePath(id)}`;
};

/** The panel's Open changes list (plan D10, D16). */
const openListOf = (deps: Pick<SettingsServerDeps, "origin">): string | undefined => {
  const origin = deps.origin();
  return origin === undefined ? undefined : `${origin}${OPEN_CHANGES_PATH}`;
};

/** The deps `answerOpenChange` runs over: the table, key-scoped conflict inspection, and the apply through the ops. */
export const answerDepsOf = (deps: SettingsServerDeps): AnswerDeps => ({
  changes: deps.changes,
  now: deps.ops.now,
  revisionOf: (entity) => revisionOf(deps, entity),
  inspectConflicts: (record) => inspectRecordConflicts(record, liveStateOf(deps)),
  apply: (record, input) => applyOpenChange(deps, record, input),
  ...(deps.log === undefined ? {} : { log: deps.log }),
  ...(deps.changeClosed === undefined ? {} : { changeClosed: deps.changeClosed }),
});

/** The Change page's and the panel list's view of the Open changes (plan D10): answers there are by `page`. */
export const changesApiOf = (deps: SettingsServerDeps): ChangesApi => ({
  list: () => deps.changes.open(),
  get: (id) => deps.changes.get(id),
  answer: (id, input) => answerOpenChange(answerDepsOf(deps), id, { ...input, by: "page" }),
  conflictsOf: (record) =>
    record.state === "open" && revisionOf(deps, record.entity) !== record.expectedRevision
      ? inspectRecordConflicts(record, liveStateOf(deps))
      : undefined,
  keptMs: () => deps.changes.keptMs(),
});

/** Who asked, as an asked change's audit entry keeps it (plan D15). */
const actorOfChange = (
  record: ChangeRecord,
  by: AnsweredBy,
  extra: { readonly rebased?: true; readonly appliedOver?: true } = {},
): AuditActor => ({
  caller:
    record.caller.principal === "agent"
      ? `agent:${record.caller.key}`
      : record.caller.principal === "owner"
        ? `owner:${record.caller.key}`
        : "service-token",
  via: "mcp",
  ...(record.caller.thread === undefined ? {} : { thread: record.caller.thread }),
  ...(record.caller.agent === undefined ? {} : { agent: record.caller.agent }),
  ...(record.caller.client === undefined ? {} : { client: record.caller.client }),
  tier: "asked",
  ...(record.mode === undefined ? {} : { mode: record.mode }),
  answeredBy: by,
  change: record.id,
  ...(extra.rebased === true ? { rebased: true as const } : {}),
  ...(extra.appliedOver === true ? { appliedOver: true as const } : {}),
});

/**
 * Applies an answered Open change (plan D8, #366): planned again from its tool and arguments against the settings as
 * they are now (rebasing Environment variables onto live state when rebased so disjoint variable edits are never
 * clobbered), and run with its (possibly rebased) expected revision. A secret goes from the page to `run` alone.
 */
export const applyOpenChange = async (
  deps: SettingsServerDeps,
  record: ChangeRecord,
  input: {
    readonly by: AnsweredBy;
    readonly secret?: string;
    readonly rebased?: true;
    readonly appliedOver?: true;
  },
): Promise<ApplyResult> => {
  // The owner may have switched the server off or read-only while it waited (SPI-1198 review): nothing applies then.
  const barred = accessBar(deps);
  if (barred !== undefined) return { ok: false, error: barred.text };
  // So may he have hidden its tool (SPI-1195 review): a hidden tool applies nothing, on either door.
  if (hiddenTools(deps)(record.tool)) return { ok: false, error: HIDDEN_SINCE_REFUSAL(record.tool) };
  const rawArgs = (record.args ?? {}) as Readonly<Record<string, unknown>>;
  // Restrict replay to keys checked in `touchedKeys` (and merge touched `env:var:*` entries onto live Variables) so an
  // unchanged key passed alongside a changed one can never clobber an out-of-band edit or security narrowing (#366).
  const effectiveArgs = rebaseArgsForTool(record.tool, rawArgs, record.touchedKeys, liveStateOf(deps));
  // A Purge is planned again too: a reference that appeared since the ask refuses it, naming the reference (ADR-0044 §5).
  const planned = await planWrite(deps, record.tool, effectiveArgs);
  if ("refused" in planned) return { ok: false, error: planned.refused };
  const ran = await planned.run(
    {
      actor: actorOfChange(record, input.by, input),
      ...(record.expectedRevision === undefined ? {} : { expectedRevision: record.expectedRevision }),
    },
    {
      ...(input.secret === undefined ? {} : { secret: input.secret }),
      ...(record.shown === undefined ? {} : { shown: record.shown }),
    },
  );
  if (!ran.ok) return ran;
  return {
    ok: true,
    revision: revisionOf(deps, planned.entity),
    ...(ran.authorizationUrl === undefined ? {} : { authorizationUrl: ran.authorizationUrl }),
  };
};

/**
 * What a CLI agent's held call is told when its turn parks on an Open change's card (SPI-1389): the wrapper's parked text,
 * which names the limit and says the change stays open, and the change's page.
 */
export const parkedChangeText = (parked: string, url: string | undefined): string =>
  url === undefined ? parked : `${parked} Its Change page: ${url}`;

/**
 * Answers a parked Open change (SPI-1389) as the Owner did on its parked question, as the card would: approve or decline.
 * The outcome as the agent is told it; a change already closed (answered on its Change page first) tells that outcome.
 */
export const answerParkedChange = async (
  deps: SettingsServerDeps,
  changeId: string,
  approve: boolean,
): Promise<ParkedChangeAnswer> => {
  const answered = await answerOpenChange(answerDepsOf(deps), changeId, {
    by: "card",
    answerer: { kind: "card" },
    action: approve ? "approve" : "decline",
  });
  const record = deps.changes.get(changeId);
  const outcome = answered.ok ? answered.outcome : answered.closed;
  if (record === undefined || outcome === undefined)
    return { kind: "outcome", text: `it is no longer open (${answered.ok ? "" : answered.error})` };
  const result = resultOf(outcome, record, { appliesAt: "" });
  return { kind: "outcome", text: (result.kind === "result" ? result.text : result.message).trim() };
};

/** A closed change's answer to the caller (plan D11's statuses). */
const resultOf = (
  outcome: ChangeOutcome,
  record: Pick<ChangeRecord, "id" | "entity" | "shown" | "createdAt" | "expiresAt">,
  planned: Pick<Planned, "appliesAt">,
): SettingsCallAnswer => {
  const where =
    outcome.by === "page"
      ? " on the Change page"
      : outcome.by === "card"
        ? " on the card"
        : outcome.by === "client"
          ? " in the client's form"
          : outcome.by === "agent"
            ? " through resume"
            : "";
  // `native` and `model` prove no person answered (ADR-0035, plan §10): their texts name what answered, not the owner.
  const approved =
    outcome.by === "client" || outcome.by === "agent" ? `it was accepted${where}` : `the owner approved it${where}`;
  const declined =
    outcome.by === "client" || outcome.by === "agent" ? `it was declined${where}` : `the owner declined it${where}`;
  switch (outcome.state) {
    case "applied":
      // A Purge has no settings revision (ADR-0044 §5): its result says what went.
      if (record.entity === "workspaces")
        return written(
          "applied",
          `Purged: ${approved}. ${(record.shown?.reasons ?? []).join("; ")}. It cannot be undone.`,
          { changeId: record.id },
        );
      if (record.entity === "base")
        return written("applied", `Asked: ${approved}. ${planned.appliesAt}`, {
          appliesAt: planned.appliesAt,
          changeId: record.id,
        });
      return written(
        "applied",
        `Applied: ${approved}. The ${entitySettingsPhrase(record.entity)} are at revision ${outcome.revision ?? "?"}. ${planned.appliesAt}`,
        {
          ...(outcome.revision === undefined ? {} : { revision: outcome.revision }),
          ...(outcome.rebased === true ? { rebased: true } : {}),
          ...(outcome.appliedOver === true ? { appliedOver: true } : {}),
          appliesAt: planned.appliesAt,
          changeId: record.id,
        },
      );
    case "declined":
      return written("declined", `Not changed: ${declined}. Do not ask again for the same change.`, {
        changeId: record.id,
      });
    case "expired":
      return written(
        "expired",
        `Not changed: the owner did not answer within ${durationText((record.expiresAt ?? record.createdAt) - record.createdAt)}.`,
        {
          changeId: record.id,
        },
      );
    case "moved":
      return written(
        "moved",
        `Not changed: the ${entitySettingsPhrase(record.entity)} moved to revision ${outcome.revision ?? "?"} before it applied; read them again.`,
        {
          ...(outcome.revision === undefined ? {} : { revision: outcome.revision }),
          changeId: record.id,
        },
      );
    case "withdrawn":
      return written(
        "withdrawn",
        `Not changed: the change was withdrawn${where === "" ? "" : ` (${where.trim()})`} before an answer.`,
        { changeId: record.id },
      );
    case "open":
    case "applying":
      // A close gave up waiting for an answer that is applying it (`closeOrSettle`'s bound): not a failure, an outcome
      // not known yet (SPI-1201 review).
      return written(
        "waiting",
        `Not known yet: an answer is applying this change now. Do not repeat this call; read the settings to see whether it applied.`,
        { changeId: record.id },
      );
    default:
      return written("refused", `Not changed: ${scrubUrls(outcome.error ?? "the change failed")}`, {
        changeId: record.id,
      });
  }
};

// ── The write path both doors share (plan D7's order after who may write; D8; D16) ─────────────────────────────

/** A write's checks after who may write: its plan, or the result that ends the call (invalid, moved or unchanged). */
type Prepared =
  | { readonly kind: "planned"; readonly planned: Planned; readonly expected: number; readonly current: number }
  | { readonly kind: "result"; readonly answer: SettingsCallAnswer };

/** The log of one write: its outcome (`applied` and `unchanged` are `settings-change` lines, the rest `settings-refused`). */
type WriteLog = (outcome: string, extra?: Readonly<Record<string, unknown>>) => void;

/** Validation by the registry, the expected revision (D15), and whether the change moves anything. */
const prepareWrite = async (
  deps: SettingsServerDeps,
  tool: string,
  args: Readonly<Record<string, unknown>>,
  log: WriteLog,
): Promise<Prepared> => {
  const refused = (text: string): Prepared => {
    log("refused", { reason: "invalid" });
    return { kind: "result", answer: written("refused", text) };
  };
  const planned = await planWrite(deps, tool, args);
  if ("refused" in planned) return refused(`Not changed: ${scrubUrls(planned.refused)}`);
  // A Purge names no revision (ADR-0044 §5): what it is bound to is read again when it applies.
  // Nor a Rebuild (SPI-1332): it builds whatever is saved when it runs.
  if (planned.entity === "workspaces" || planned.entity === "base")
    return { kind: "planned", planned, expected: 0, current: 0 };
  const expected = args.expectedRevision;
  if (typeof expected !== "number" || !Number.isSafeInteger(expected) || expected < 0)
    return refused("Not changed: expectedRevision is the revision you read, a whole number.");
  const current = revisionOf(deps, planned.entity);
  if (expected !== current) {
    log("moved", { revision: current });
    return {
      kind: "result",
      answer: written(
        "moved",
        `Not changed: the ${entitySettingsPhrase(planned.entity)} are at revision ${current}, not ${expected}; read them again.`,
        { revision: current },
      ),
    };
  }
  // Only `free` and `unchanged` are named; anything else is asked (SPI-1197 review: `tierOf` may answer `unchanged`).
  if (planned.verdict.tier === "unchanged") {
    log("unchanged");
    return {
      kind: "result",
      answer: written("unchanged", `Nothing to change: the settings already say so (revision ${current}).`, {
        revision: current,
      }),
    };
  }
  return { kind: "planned", planned, expected, current };
};

const entityName = (entity: ChangeEntity): string =>
  entity === "harness"
    ? "Harness"
    : entity === "environment"
      ? "Environment"
      : entity === "skills"
        ? "Environment skills"
        : entity === "base"
          ? "Base snapshot"
          : "Workspaces";

const entitySettingsPhrase = (entity: ChangeEntity): string =>
  entity === "skills" ? "Environment skills" : `${entityName(entity)} settings`;

/** A free change, run (plan D7), and kept as an already-closed row for the applied cap (D16). */
const applyFree = async (
  deps: SettingsServerDeps,
  input: {
    readonly caller: ChangeCaller;
    readonly tool: string;
    readonly args: Readonly<Record<string, unknown>>;
    readonly planned: Planned;
    readonly expected: number;
    readonly actor: AuditActor;
    readonly log: WriteLog;
    /** More for the `applied` log line. */
    readonly applied?: Readonly<Record<string, unknown>>;
  },
): Promise<SettingsCallAnswer> => {
  const { planned, log } = input;
  const now = deps.ops.now();
  // Its record is one row (SPI-1365): a change too large to keep is refused before it applies, never after.
  const tooLarge = changeArgsProblem(input.args);
  if (tooLarge !== undefined) {
    log("refused", { reason: "too-large" });
    return written("refused", `Not changed: ${tooLarge}`);
  }
  const ran = await planned.run({ actor: input.actor, expectedRevision: input.expected });
  const revision = revisionOf(deps, planned.entity);
  if (!ran.ok) {
    if (ran.moved !== undefined) {
      log("moved", { revision: ran.moved });
      return written("moved", `Not changed: ${scrubUrls(ran.error)}`, { revision: ran.moved });
    }
    log("refused", { reason: "invalid" });
    return written("refused", `Not changed: ${scrubUrls(ran.error)}`);
  }
  if (ran.unchanged === true) {
    log("unchanged");
    return written("unchanged", `Nothing to change: the settings already say so (revision ${revision}).`, { revision });
  }
  deps.changes.recordApplied({
    id: newChangeId(),
    entity: planned.entity,
    expectedRevision: input.expected,
    tool: input.tool,
    args: JSON.parse(canonicalJson(planned.recorded === undefined ? input.args : await planned.recorded())) as unknown,
    hash: await changeHash(input.tool, planned.normalized),
    tier: "free",
    caller: input.caller,
    createdAt: now,
    expiresAt: now,
    state: "applied",
    closed: { at: deps.ops.now(), revision },
  });
  log("applied", { tier: "free", entity: planned.entity, revision, ...input.applied });
  if (planned.entity === "base")
    return written("applied", `Asked: ${planned.appliesAt}`, { appliesAt: planned.appliesAt });
  return written(
    "applied",
    `Applied: the ${entitySettingsPhrase(planned.entity)} are at revision ${revision}. ${planned.appliesAt}`,
    { revision, appliesAt: planned.appliesAt },
  );
};

/**
 * A write's answer that may leave a change open: an Open change (for the own agents' card, or for the endpoint to deliver
 * in its mode), or a result that ends the call now (a cap, the network read cap, a failed description, a free change).
 */
export type OpenOrResult =
  | { readonly kind: "open"; readonly record: ChangeRecord }
  | { readonly kind: "result"; readonly answer: SettingsCallAnswer };

interface AskedInput {
  readonly caller: ChangeCaller;
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly planned: Planned;
  readonly expected: number;
  readonly reader: Reader;
  /** The change's elicitation mode. */
  readonly mode: ChangeMode;
  /** Validated open change IDs of this caller to atomically withdraw when this new change opens (#366). */
  readonly replacePendingIds?: ReadonlyArray<string>;
  /** The text a question would show whole, whose length decides `oversize` display metadata. */
  readonly fullText: (view: ChangeView, url: string | undefined) => string;
  /** The caller's own open change this call stands for (a repeat), checked before and at the insert. */
  readonly reuse?: (hash: string) => ChangeRecord | undefined;
  /** A cap's refusal; `refusal` by default. */
  readonly capped?: (capped: CapRefusal) => SettingsCallAnswer;
  /** What every log line of it names besides the tool. */
  readonly log: Readonly<Record<string, unknown>>;
}

const findPendingOverlaps = (
  deps: SettingsServerDeps,
  caller: Pick<ChangeCaller, "door" | "key">,
  touchedKeys: ReadonlyArray<string>,
  excludingIds?: ReadonlySet<string>,
): ReadonlyArray<PendingOverlap> => {
  if (touchedKeys.length === 0) return [];
  const capKey = capKeyOf(caller.door, caller.key);
  const overlaps: Array<PendingOverlap> = [];
  for (const record of deps.changes.openBy(capKey)) {
    if (excludingIds?.has(record.id)) continue;
    const keys = overlappingKeysOf(touchedKeys, record.touchedKeys ?? []);
    if (keys.length === 0) continue;
    overlaps.push({
      id: record.id,
      tool: record.tool,
      summary: pendingChangeSummary(record),
      overlappingKeys: keys,
      createdAt: new Date(record.createdAt).toISOString(),
    });
  }
  return overlaps;
};

const overlapConflictAnswer = (
  overlaps: ReadonlyArray<PendingOverlap>,
  touchedKeys: ReadonlyArray<string>,
): SettingsCallAnswer => {
  const ids = overlaps.map((entry) => entry.id);
  const lines = overlaps.map(
    (entry) => `- ${entry.id}: ${entry.summary} (overlapping keys: ${entry.overlappingKeys.join(", ")})`,
  );
  return written(
    "conflict",
    `Not changed: this write overlaps ${overlaps.length === 1 ? "an already-open pending change" : `${overlaps.length} already-open pending changes`}:\n${lines.join("\n")}\nOffer the owner the choice to cancel the pending change with cancel_change (requestId: ${JSON.stringify(ids[0])}) or replace it by retrying this write with replacePending: ${JSON.stringify(ids)}.`,
    {
      reason: "overlap",
      conflicts: overlaps,
      touchedKeys,
    },
  );
};

const outOfBandConflictAnswer = (conflict: OutOfBandConflict, error: string): SettingsCallAnswer => {
  const lines = conflict.conflicts.map(
    (entry) =>
      `- ${entry.key}: expected ${JSON.stringify(entry.expectedBefore)}, now ${JSON.stringify(entry.currentValue)}, proposed ${JSON.stringify(entry.proposedValue)}`,
  );
  return written(
    "conflict",
    `Not applied (change ${conflict.changeId} stays open): ${error}.\n${lines.join("\n")}\nAsk the owner whether to dismiss it (decline or cancel) or apply over the current value (resume with response: { action: "accept", content: { applyOver: true } }, or approve on the Change page with applyOver: true).`,
    {
      reason: conflict.kind,
      changeId: conflict.changeId,
      requestId: conflict.changeId,
      entity: conflict.entity,
      expectedRevision: conflict.expectedRevision,
      currentRevision: conflict.currentRevision,
      conflicts: conflict.conflicts,
    },
  );
};

/** Validates that every ID in `replaceIds` is currently an `open` asked change owned by `caller`. */
const replacePendingProblem = (
  deps: SettingsServerDeps,
  caller: Pick<ChangeCaller, "door" | "key">,
  replaceIds: ReadonlyArray<string>,
): string | undefined => {
  for (const id of replaceIds) {
    const record = isChangeId(id) ? deps.changes.get(id) : undefined;
    if (
      record === undefined ||
      record.tier !== "asked" ||
      record.caller.door !== caller.door ||
      record.caller.key !== caller.key
    ) {
      return `Not changed: no open change of yours has id ${id}.`;
    }
    if (record.state === "applying") {
      return `Not changed: cannot replace ${id} because it is currently being applied.`;
    }
    if (record.state !== "open") {
      return `Not changed: cannot replace ${id} because it is already ${record.state}.`;
    }
  }
  return undefined;
};

/**
 * Opens an asked change (plan D8, D16, #366) for either door: reuse check, pending-overlap check, caps, the network
 * read cap of a skill's preview, its description, final scope & overlap re-check, atomic withdrawal of `replacePending`,
 * and insert.
 */
const openAskedChange = async (deps: SettingsServerDeps, input: AskedInput): Promise<OpenOrResult> => {
  const { caller, tool, planned, expected } = input;
  const replaceIds = input.replacePendingIds ?? [];
  const replaceSet = replaceIds.length === 0 ? undefined : new Set(replaceIds);
  const hash = await changeHash(tool, planned.normalized);
  const log = (event: string, extra: Readonly<Record<string, unknown>>) =>
    deps.log?.({ t3flare: event, via: "mcp", ...input.log, tool, ...extra });
  const refused = (reason: string, answer: SettingsCallAnswer): OpenOrResult => {
    log("settings-refused", { outcome: "refused", reason });
    return { kind: "result", answer };
  };
  const capAnswer = (capped: CapRefusal): OpenOrResult =>
    refused(capped.reason, input.capped?.(capped) ?? refusal(capped));
  const reused = (): OpenOrResult | undefined => {
    if (replaceIds.length > 0) return undefined;
    const same = input.reuse?.(hash);
    return same === undefined ? undefined : { kind: "open", record: same };
  };
  const first = reused();
  if (first !== undefined) return first;
  if (planned.scope !== undefined) {
    const overlaps = findPendingOverlaps(deps, caller, planned.scope.touchedKeys, replaceSet);
    if (overlaps.length > 0) return refused("overlap", overlapConflictAnswer(overlaps, planned.scope.touchedKeys));
  }
  // The Settings server's limits as stored now (SPI-1322, the changes table's `limits`), read once for this call: both
  // checks below judge by the same.
  const limits = deps.changes.limits();
  const capped = capRefusal(
    deps.changes,
    caller,
    hash,
    deps.ops.now(),
    openListOf(deps),
    limits,
    (entity) => revisionOf(deps, entity),
    replaceSet,
  );
  if (capped !== undefined) return capAnswer(capped);
  // Its record is one row (SPI-1365): a change too large to keep is refused before it opens.
  const tooLarge = changeArgsProblem(input.args);
  if (tooLarge !== undefined) return refused("too-large", written("refused", `Not changed: ${tooLarge}`));
  const spent = planned.network === true ? networkSpent(deps, input.reader, limits) : undefined;
  if (spent !== undefined) return refused("network-read-cap", written("refused", spent));
  const described = await planned.describe();
  if ("refused" in described)
    return refused("invalid", written("refused", `Not changed: ${scrubUrls(described.refused)}`));
  // Resolve exact touched keys & snapshots for `change_skills` install/update from the previewed skills.
  const skillsItem = described.items.find((item) => item.kind === "skills");
  const finalScope: ChangeScope | undefined =
    skillsItem?.kind === "skills" && deps.ops.skills !== undefined
      ? scopeForSkillsItem(deps.ops.skills.store, skillsItem)
      : planned.scope;
  const view: ChangeView = {
    entity: planned.entity,
    subject: planned.subject,
    revision: expected,
    appliesAt: planned.appliesAt,
    reasons: planned.verdict.reasons,
    items: described.items,
    lines: described.lines,
  };
  const id = newChangeId();
  const needsPage =
    planned.verdict.needsPage ??
    (visible(input.fullText(view, changeUrlOf(deps, id))).length > CARD_TEXT_MAX ? "oversize" : undefined);
  const mode = input.mode;
  const now = deps.ops.now();
  const record: ChangeRecord = {
    id,
    entity: planned.entity,
    expectedRevision: expected,
    tool,
    args: JSON.parse(canonicalJson(input.args)) as unknown,
    hash,
    tier: "asked",
    shown: view,
    ...(needsPage === undefined ? {} : { needsPage }),
    mode,
    caller,
    createdAt: now,
    // SPI-1389: an asked change waits until it is answered; its page token and its row take the off deadline.
    expiresAt: now + deps.changes.cardWaitMs(),
    ...(finalScope === undefined
      ? {}
      : {
          touchedKeys: finalScope.touchedKeys,
          beforeSnapshots: finalScope.beforeSnapshots,
          proposedSnapshots: finalScope.proposedSnapshots,
        }),
    state: "open",
  };
  // Synchronous commit block (no awaits): re-check reuse, replacePending validity, overlaps, and caps before mutating.
  const again = reused();
  if (again !== undefined) return again;
  if (replaceIds.length > 0) {
    const problem = replacePendingProblem(deps, caller, replaceIds);
    if (problem !== undefined) return refused("replace-pending", written("refused", problem));
  }
  if (finalScope !== undefined) {
    const overlaps = findPendingOverlaps(deps, caller, finalScope.touchedKeys, replaceSet);
    if (overlaps.length > 0) return refused("overlap", overlapConflictAnswer(overlaps, finalScope.touchedKeys));
  }
  const raced = capRefusal(
    deps.changes,
    caller,
    hash,
    now,
    openListOf(deps),
    limits,
    (entity) => revisionOf(deps, entity),
    replaceSet,
  );
  if (raced !== undefined) return capAnswer(raced);
  for (const oldId of replaceIds) {
    closeOpenChange(answerDepsOf(deps), oldId, "withdrawn", "agent");
  }
  deps.changes.insert(record);
  log("settings-change", {
    outcome: "open",
    change: id,
    tier: "asked",
    mode,
    needsPage: needsPage ?? null,
    ...(replaceIds.length === 0 ? {} : { replacedPending: replaceIds }),
  });
  return { kind: "open", record };
};

/** Why an own-agent caller may not write now (plan D2, D3, D7), or undefined. */
const mayNotWrite = (
  deps: SettingsServerDeps,
  caller: OwnCaller,
): { readonly reason: string; readonly text: string } | undefined => {
  const barred = accessBar(deps);
  if (barred !== undefined) return barred;
  const modes = deps.modes(caller);
  if (modes === undefined) return { reason: "no-modes", text: NO_MODES_REFUSAL };
  if (modes.interactionMode === "plan") return { reason: "plan", text: PLAN_REFUSAL };
  return undefined;
};

/** Who reads, for the read caps: the caps' key (a thread, or an Owner client's `sub`), what the log names, and whether it may write. */
interface Reader {
  readonly key: string;
  /** "this thread" or "you", as a refusal names the reader. */
  readonly who: string;
  readonly log: Readonly<Record<string, unknown>>;
  readonly mayNotWrite: () => { readonly reason: string; readonly text: string } | undefined;
}

/**
 * An asked change whose description reads GitHub (a skill's preview at a commit) spends a network read as
 * `preview_skills` does (SPI-1199 review): why not, past the cap, else undefined, and the read is counted. With the cap
 * off (0, SPI-1386) nothing is read or counted.
 */
const networkSpent = (deps: SettingsServerDeps, reader: Reader, limits: SettingsServerLimits): string | undefined => {
  const cap = limits.networkReadsPerHour;
  if (cap === 0) return undefined;
  const now = deps.ops.now();
  if (deps.changes.readsSince(reader.key, "network", now - READ_WINDOW_MS) >= cap) {
    return `${limitHit(`Not changed: ${reader.who} made ${cap} reads that reach GitHub in the last hour, the limit of ${cap} an hour, and this change must preview its skills on GitHub`, { settingsServer: "networkReadsPerHour" })} Try again later.`;
  }
  deps.changes.noteRead(reader.key, "network", now);
  return undefined;
};

/**
 * The read caps (SPI-1198 review, D16-style): every read counts toward `readsPerHour` per caller (`capKeyOf`) per hour,
 * and a read that reaches GitHub (`NETWORK_READS`) toward `networkReadsPerHour` as well.
 */
const readLimit = (deps: SettingsServerDeps, reader: Reader, tool: string): SettingsCallAnswer | undefined => {
  const refused = (reason: string, text: string) => {
    deps.log?.({ t3flare: "settings-refused", via: "mcp", ...reader.log, tool, outcome: "refused", reason });
    return readError(text);
  };
  if (tool === "preview_skills") {
    const why = reader.mayNotWrite();
    if (why !== undefined)
      return refused(why.reason, `Not previewed: only a caller that may change the skills previews them. ${why.text}`);
  }
  const key = reader.key;
  const now = deps.ops.now();
  const network = NETWORK_READS.has(tool);
  const limits = deps.changes.limits();
  if (limits.readsPerHour === 0 && limits.networkReadsPerHour === 0) return undefined;
  if (limits.readsPerHour !== 0 && deps.changes.readsSince(key, "read", now - READ_WINDOW_MS) >= limits.readsPerHour)
    return refused(
      "read-cap",
      `${limitHit(`Not read: ${reader.who} made ${limits.readsPerHour} settings reads in the last hour, the limit of ${limits.readsPerHour} an hour`, { settingsServer: "readsPerHour" })} Try again later.`,
    );
  if (
    network &&
    limits.networkReadsPerHour !== 0 &&
    deps.changes.readsSince(key, "network", now - READ_WINDOW_MS) >= limits.networkReadsPerHour
  ) {
    return refused(
      "network-read-cap",
      `${limitHit(`Not read: ${reader.who} made ${limits.networkReadsPerHour} reads that reach GitHub in the last hour, the limit of ${limits.networkReadsPerHour} an hour`, { settingsServer: "networkReadsPerHour" })} Try again later.`,
    );
  }
  deps.changes.noteRead(key, network ? "network" : "read", now);
  return undefined;
};

/** One read tool's answer, for either door: `openKey` is the caller's cap key (`capKeyOf`), whose Open changes `get_status` lists: its own door's alone. */
const runRead = async (
  deps: SettingsServerDeps,
  name: string,
  args: Readonly<Record<string, unknown>>,
  actor: AuditActor,
  openKey: string | undefined,
): Promise<SettingsCallAnswer> => {
  switch (name) {
    case "get_settings":
      return getSettings(deps, args);
    case "list_skills":
      return listSkills(deps, args);
    case "list_workspaces": {
      // The Settings page's view (ADR-0044 §1, §5), without each Workspace's size and Container state.
      if (deps.workspaces === undefined) return readError(WORKSPACES_UNAVAILABLE);
      try {
        return read({ ...(await workspacesView(deps.workspaces, deps.ops.now())) });
      } catch (error) {
        return readError(`The Workspaces could not be read: ${String(error)}`);
      }
    }
    case "get_status": {
      const access = accessSwitchOf(deps);
      const stagedCliUpdate = (await deps.stagedCliUpdate?.()) ?? null;
      const cliOverrides = deps.cliOverrides?.();
      return read({
        status: deps.status?.() ?? {},
        // The Base snapshot's record (SPI-1332): its state, the last good one, a failure's output with secret values blanked.
        baseSnapshot: deps.baseBuild?.() ?? null,
        // The last Test base build (SPI-1334): its state, a pass's size and time, a failure's output with secret values blanked.
        testBaseBuild: (await deps.testBaseBuild?.()) ?? null,
        // Read-only CLI floor vs. active CLI override visibility (ADR-0054, #384).
        cliOverrides:
          cliOverrides === undefined
            ? null
            : cliOverrides.stagedCliUpdate !== undefined
              ? cliOverrides
              : { ...cliOverrides, stagedCliUpdate },
        // Active or most recent staged in-place CLI update (live Builder phase or persisted outcome/failure).
        stagedCliUpdate,
        access: { enabled: access !== "off", writes: access === "on" },
        // This caller's Open changes (plan D8): its thread's, or its Access identity's.
        openChanges:
          openKey === undefined
            ? []
            : deps.changes.openBy(openKey).map((record) => openChangeSummary(record, changeUrlOf(deps, record.id))),
      });
    }
    case "read_audit": {
      const limit = typeof args.limit === "number" ? args.limit : undefined;
      const before = typeof args.before === "number" ? args.before : undefined;
      return read(
        readAudit(deps.ops, { ...(limit === undefined ? {} : { limit }), ...(before === undefined ? {} : { before }) }),
      );
    }
    case "preview_skills":
      return skillsRead(deps, "/preview", { source: stringArg(args, "source") ?? "" }, actor);
    case "check_skill_updates":
      return skillsRead(deps, "/check", Array.isArray(args.names) ? { names: args.names } : {}, actor);
    default:
      return readError(`${name} is not a read tool of the Settings server`);
  }
};

type SealedWriteResult =
  | { readonly ok: true; readonly args: Readonly<Record<string, unknown>> }
  | { readonly ok: false; readonly status: "refused"; readonly error: string }
  | { readonly ok: false; readonly status: "moved"; readonly error: string; readonly revision: number };

const checkExpectedRevisionBeforeConsume = (
  deps: SettingsServerDeps,
  entity: "environment" | "harness",
  args: Readonly<Record<string, unknown>>,
): Extract<SealedWriteResult, { readonly ok: false }> | undefined => {
  const expected = args.expectedRevision;
  if (typeof expected !== "number" || !Number.isSafeInteger(expected) || expected < 0) {
    return { ok: false, status: "refused", error: "expectedRevision is the revision you read, a whole number." };
  }
  const current = revisionOf(deps, entity);
  if (expected !== current) {
    return {
      ok: false,
      status: "moved",
      revision: current,
      error: `the ${entityName(entity)} settings are at revision ${current}, not ${expected}; read them again.`,
    };
  }
  return undefined;
};

const resolveCallerProjectId = (
  deps: SettingsServerDeps,
  caller: EndpointCaller,
  prefix: string,
): { readonly ok: true; readonly projectId: string | undefined } | { readonly ok: false; readonly error: string } => {
  if (deps.consumeSecretRef === undefined) return { ok: false, error: `${prefix}: secretRef is not available here` };
  if (caller.door === "owner") return { ok: true, projectId: undefined };
  const projectId = deps.threadProjectId?.(caller.thread);
  if (projectId === undefined) {
    return {
      ok: false,
      error: `${prefix}: A secretRef can only be used from a thread whose project is known.`,
    };
  }
  return { ok: true, projectId };
};

const resolveAndSealEnvironment = async (
  deps: SettingsServerDeps,
  args: Readonly<Record<string, unknown>>,
  caller: EndpointCaller,
): Promise<SealedWriteResult> => {
  const rawSettings = objectArg(args.settings);
  if (rawSettings === undefined) return { ok: true, args };
  const settings = withoutNulls(rawSettings);
  if (!Object.hasOwn(settings, "variables")) return { ok: true, args: { ...args, settings } };
  const entries = variableEntries(settings.variables);
  if (entries === undefined) return { ok: true, args: { ...args, settings } };

  const stored = deps.ops.store.loadEnvironment();
  const hasSecretRef = entries.some((entry) => isRecord(entry) && isSecretRefObject(entry.value));
  if (!hasSecretRef) {
    const sealed = await sealVariablesIn(settings, stored, deps.ops.variableSealer);
    return sealed.ok
      ? { ok: true, args: { ...args, settings: sealed.settings } }
      : { ok: false, status: "refused", error: sealed.error };
  }

  // Pre-validate every non-`variables` setting BEFORE consuming any one-use `secretRef`.
  const nonVarEntries = Object.entries(settings).filter(([key]) => key !== "variables");
  if (nonVarEntries.length > 0) {
    const nonVarCheck = applyEnvironmentChange(stored, { settings: Object.fromEntries(nonVarEntries) });
    if (!nonVarCheck.ok) return { ok: false, status: "refused", error: nonVarCheck.error };
  }

  const kept = new Map<string, SealedValue>();
  for (const variable of fitStoredVariables(stored.settings.variables))
    if (variable.sealed !== undefined) kept.set(variable.name, variable.sealed);

  // Pre-validate every Variable entry and `secretRef` shape/eligibility BEFORE consuming any one-use ref.
  const seenNames = new Set<string>();
  const seenRefs = new Set<string>();
  const refEntries = new Map<number, SecretRefInput>();
  const problems: Array<string> = [];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (!isRecord(entry) || typeof entry.name !== "string") {
      problems.push('a Variable is { "name": "NAME", "value": "value", "secret": false }');
      continue;
    }
    const { name } = entry;
    const quoted = JSON.stringify(name);
    if (entry.sealed !== undefined) {
      problems.push(`${quoted} gives a sealed value: give its value, or valueRedacted to keep the one stored`);
      continue;
    }
    const nameProblem = variableNameProblem(name);
    if (nameProblem !== undefined) {
      problems.push(nameProblem);
      continue;
    }
    if (seenNames.has(name)) {
      problems.push(`${quoted} is listed twice`);
      continue;
    }
    seenNames.add(name);
    if (entry.secret !== undefined && typeof entry.secret !== "boolean") {
      problems.push(`${quoted}'s secret is true or false`);
      continue;
    }
    if (isSecretRefObject(entry.value)) {
      if (entry.secret !== true) {
        problems.push(`${quoted} is not secret: secretRef is only allowed on secret variables (set secret: true)`);
        continue;
      }
      if (entry.valueRedacted === true) {
        problems.push(`${quoted} cannot combine valueRedacted with secretRef`);
        continue;
      }
      const parsed = parseSecretRefInput(entry.value);
      if (!parsed.ok) {
        problems.push(`${quoted}: ${parsed.error}`);
        continue;
      }
      if (seenRefs.has(parsed.input.secretRef)) {
        problems.push(`${quoted}: secretRef may only be used once`);
        continue;
      }
      seenRefs.add(parsed.input.secretRef);
      refEntries.set(index, parsed.input);
      continue;
    }
    if (entry.secret === true) {
      if (entry.valueRedacted === true) {
        if (!kept.has(name))
          problems.push(`${quoted} keeps a secret value, and none is stored under that name: give its value`);
      } else if (typeof entry.value !== "string") {
        problems.push(`${quoted}'s value must be text or { secretRef, prefix? }`);
      } else {
        const why =
          variableValueProblem(name, entry.value) ??
          (entry.value === "" ? `${quoted} is secret and has no value: give its value` : undefined);
        if (why !== undefined) problems.push(why);
      }
      continue;
    }
    if (entry.valueRedacted === true) {
      problems.push(`${quoted} is not secret: give its value`);
    } else if (typeof entry.value !== "string") {
      problems.push(`${quoted}'s value is not text`);
    } else {
      const why = variableValueProblem(name, entry.value);
      if (why !== undefined) problems.push(why);
    }
  }
  if (problems.length > 0) return { ok: false, status: "refused", error: `variables: ${problems.join("; ")}` };

  const sealer = deps.ops.variableSealer;
  if (sealer === undefined || !sealer.available) {
    return {
      ok: false,
      status: "refused",
      error:
        "variables: this Environment has no credentials key (T3FLARE_CREDENTIALS_KEY), so it stores no secret Variable",
    };
  }
  const project = resolveCallerProjectId(deps, caller, "variables");
  if (!project.ok) return { ok: false, status: "refused", error: project.error };

  const revisionProblem = checkExpectedRevisionBeforeConsume(deps, "environment", args);
  if (revisionProblem !== undefined) return revisionProblem;

  // All pre-checks passed: consume each one-use secretRef and seal immediately so plaintext never leaves this scope.
  const out: Array<unknown> = [];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index] as Readonly<Record<string, unknown>> & { readonly name: string };
    const refInput = refEntries.get(index);
    if (refInput !== undefined) {
      const consumed = await deps.consumeSecretRef!({
        ref: refInput.secretRef,
        ...(project.projectId === undefined ? {} : { projectId: project.projectId }),
      });
      if (!consumed.ok) {
        return { ok: false, status: "refused", error: `variables: ${JSON.stringify(entry.name)}: ${consumed.error}` };
      }
      const resolved = (refInput.prefix ?? "") + consumed.value;
      const why =
        variableValueProblem(entry.name, resolved) ??
        (resolved === "" ? `${JSON.stringify(entry.name)} is secret and has no value: give its value` : undefined);
      if (why !== undefined) return { ok: false, status: "refused", error: `variables: ${why}` };
      out.push({
        name: entry.name,
        value: "",
        secret: true,
        sealed: await sealer.seal(variableSecretLabelOf(entry.name), resolved),
      });
      continue;
    }
    if (entry.secret === true) {
      if (entry.valueRedacted === true) {
        out.push({ name: entry.name, value: "", secret: true, sealed: kept.get(entry.name)! });
      } else {
        out.push({
          name: entry.name,
          value: "",
          secret: true,
          sealed: await sealer.seal(variableSecretLabelOf(entry.name), entry.value as string),
        });
      }
      continue;
    }
    out.push(entry);
  }
  return { ok: true, args: { ...args, settings: { ...settings, variables: out } } };
};

const resolveAndSealExtension = async (
  deps: SettingsServerDeps,
  rawArgs: Readonly<Record<string, unknown>>,
  caller: EndpointCaller,
): Promise<SealedWriteResult> => {
  const args = withoutNulls(rawArgs);
  const extension = stringArg(args, "extension");
  if (extension === undefined) return { ok: true, args };
  const rawSettings = args.settings === undefined ? undefined : objectArg(args.settings);
  if (rawSettings === undefined) return { ok: true, args };
  const settings = withoutNulls(rawSettings);
  const extensions = deps.ops.extensions ?? EXTENSIONS;
  const entry = extensions.find((candidate) => candidate.id === extension);
  if (entry === undefined) return { ok: true, args };

  // Pre-validate extension-level rules so bad enabled/locked inputs never burn a one-use secretRef.
  if (entry.locked !== undefined)
    return { ok: false, status: "refused", error: `${entry.id}: locked (${entry.locked})` };
  if (args.enabled !== undefined && typeof args.enabled !== "boolean")
    return { ok: false, status: "refused", error: "enabled is true or false" };
  if (args.enabled !== undefined && entry.default === "always")
    return { ok: false, status: "refused", error: `${entry.id}: cannot be turned off` };
  if (args.enabled !== undefined && entry.tools !== undefined) {
    return {
      ok: false,
      status: "refused",
      error: `${entry.id}: on while any of its tools is not hidden; set its tools' Exposure instead`,
    };
  }

  const seenRefs = new Set<string>();
  const refFields = new Map<string, SecretRefInput>();
  const problems: Array<string> = [];
  let needsSealer = false;
  for (const [key, rawValue] of Object.entries(settings)) {
    const setting = Object.hasOwn(entry.settings, key) ? entry.settings[key] : undefined;
    if (setting === undefined) {
      problems.push(`${entry.id}.${key}: no such setting`);
      continue;
    }
    if (!isSecretField(setting.schema)) {
      if (isSecretRefObject(rawValue)) {
        problems.push(`${entry.id}.${key} is not secret: secretRef is only allowed on secret settings`);
        continue;
      }
      if (isSealedValue(rawValue)) {
        problems.push(`${entry.id}.${key} is not secret: a sealed value is a secret's only`);
        continue;
      }
      const why = fieldProblem(setting.schema, rawValue);
      if (why !== undefined) problems.push(`${entry.id}.${key}: ${why}`);
      continue;
    }
    if (isSealedValue(rawValue)) {
      problems.push(`${entry.id}.${key} gives a sealed value: give its value instead`);
      continue;
    }
    if (isSecretRefObject(rawValue)) {
      const parsed = parseSecretRefInput(rawValue);
      if (!parsed.ok) {
        problems.push(`${entry.id}.${key}: ${parsed.error}`);
        continue;
      }
      if (seenRefs.has(parsed.input.secretRef)) {
        problems.push(`${entry.id}.${key}: secretRef may only be used once`);
        continue;
      }
      seenRefs.add(parsed.input.secretRef);
      refFields.set(key, parsed.input);
      needsSealer = true;
      continue;
    }
    if (typeof rawValue !== "string") {
      problems.push(`${entry.id}.${key}: text or { secretRef, prefix? }`);
      continue;
    }
    if (rawValue !== "") {
      const why = secretTextProblem(setting.schema as { readonly maxLength?: number }, rawValue);
      if (why !== undefined) problems.push(`${entry.id}.${key}: ${why}`);
      else needsSealer = true;
    }
  }
  if (problems.length > 0) return { ok: false, status: "refused", error: problems.join("; ") };

  if (!needsSealer) return { ok: true, args };
  const sealer = deps.ops.variableSealer;
  if (sealer === undefined || !sealer.available) {
    return {
      ok: false,
      status: "refused",
      error: `${entry.id}: this Environment has no credentials key (T3FLARE_CREDENTIALS_KEY), so it stores no secret setting`,
    };
  }

  let projectId: string | undefined;
  if (refFields.size > 0) {
    const project = resolveCallerProjectId(deps, caller, entry.id);
    if (!project.ok) return { ok: false, status: "refused", error: project.error };
    projectId = project.projectId;
    const revisionProblem = checkExpectedRevisionBeforeConsume(deps, "harness", args);
    if (revisionProblem !== undefined) return revisionProblem;
  }

  const out: Record<string, unknown> = {};
  for (const [key, rawValue] of Object.entries(settings)) {
    const setting = entry.settings[key]!;
    const refInput = refFields.get(key);
    if (refInput !== undefined) {
      const consumed = await deps.consumeSecretRef!({
        ref: refInput.secretRef,
        ...(projectId === undefined ? {} : { projectId }),
      });
      if (!consumed.ok) return { ok: false, status: "refused", error: `${entry.id}.${key}: ${consumed.error}` };
      const resolved = (refInput.prefix ?? "") + consumed.value;
      const why =
        resolved === ""
          ? "secret value may not be empty"
          : secretTextProblem(setting.schema as { readonly maxLength?: number }, resolved);
      if (why !== undefined) return { ok: false, status: "refused", error: `${entry.id}.${key}: ${why}` };
      out[key] = await sealer.seal(extensionSecretLabelOf(entry.id, key), resolved);
      continue;
    }
    if (isSecretField(setting.schema) && typeof rawValue === "string" && rawValue !== "") {
      out[key] = await sealer.seal(extensionSecretLabelOf(entry.id, key), rawValue);
      continue;
    }
    out[key] = rawValue;
  }
  return { ok: true, args: { ...args, settings: out } };
};

/**
 * Resolves `{ secretRef, prefix? }` inputs and seals secret Variables (`change_environment`) and secret Extension
 * settings (`change_extension`) at the door, before anything logs, shows, hashes, keeps or plans them (ADR-0046 §4,
 * issue #363). Every validation and revision check runs before any one-use `secretRef` is consumed.
 */
const resolveAndSealArgs = async (
  deps: SettingsServerDeps,
  tool: string,
  args: Readonly<Record<string, unknown>>,
  caller: EndpointCaller,
): Promise<SealedWriteResult> => {
  if (tool === "change_environment") return resolveAndSealEnvironment(deps, args, caller);
  if (tool === "change_extension") return resolveAndSealExtension(deps, args, caller);
  return { ok: true, args };
};

// ── Streamable HTTP MCP doors (`/_t3flare/mcp` for Owner clients and `/mcp/up/settings` for own agents) ───────────

export interface OwnerCallInput {
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly caller: EndpointCaller;
  /** The Open change's mode: the request's Elicitation mode, after D12's fallbacks. */
  readonly mode: OwnerMode;
}

const callerLog = (caller: EndpointCaller): Readonly<Record<string, unknown>> =>
  caller.door === "own"
    ? { door: "own", principal: "agent", agent: caller.agent, thread: caller.thread }
    : { door: "owner", principal: caller.kind };

export const callerWriteBar = (
  deps: SettingsServerDeps,
  caller: EndpointCaller,
): { readonly reason: string; readonly text: string } | undefined =>
  caller.door === "own"
    ? mayNotWrite(deps, { door: "own", thread: caller.thread, agent: caller.agent })
    : accessBar(deps);

const ownerReader = (deps: SettingsServerDeps, caller: EndpointCaller): Reader => ({
  key: capKeyOf(caller.door, caller.key),
  who: caller.door === "own" ? "this thread" : "you",
  log: callerLog(caller),
  mayNotWrite: () => callerWriteBar(deps, caller),
});

const ownerChangeCaller = (caller: EndpointCaller): ChangeCaller =>
  caller.door === "own"
    ? {
        door: "own",
        key: caller.key,
        principal: "agent",
        thread: caller.thread,
        agent: caller.agent,
        ...(caller.client === undefined ? {} : { client: caller.client }),
      }
    : {
        door: "owner",
        key: caller.key,
        principal: caller.kind === "owner" ? "owner" : "service-token",
        ...(caller.client === undefined ? {} : { client: caller.client }),
      };

/** The audit's caller for either HTTP door: `agent:<thread>`, `owner:<sub>`, or `service-token`. */
const ownerAuditCaller = (caller: EndpointCaller): string =>
  caller.door === "own" ? `agent:${caller.thread}` : caller.kind === "owner" ? `owner:${caller.key}` : "service-token";

/** How an Open change is answered, by its mode: the last line of its message `M`. */
const ANSWERED_HOW: Readonly<Record<OwnerMode, (url: string | undefined) => string>> = {
  browser: () => "Approve or decline it on the Change page.",
  native: (url) =>
    `Accept applies it; Decline refuses it. It can also be answered on its Change page${url === undefined ? "" : `: ${url}`}.`,
  model: (url) =>
    `resume with accept applies it; decline refuses it; cancel withdraws it. It can also be answered on its Change page${url === undefined ? "" : `: ${url}`}.`,
};

/** Optional inspection link line for skills or large diffs in `model`/`native` mode (never blocking). */
const inspectLine = (
  needsPage: PageReason | undefined,
  mode: OwnerMode,
  url: string | undefined,
): string | undefined => {
  if (mode === "browser" || url === undefined) return undefined;
  if (needsPage === "skills") return `Inspect the full SKILL.md and files on the Change page (optional): ${url}`;
  if (needsPage === "oversize") return `Inspect the full diff on the Change page (optional): ${url}`;
  return undefined;
};

const ownerFooterText = (
  caller: EndpointCaller,
  mode: OwnerMode,
  url: string | undefined,
  needsPage: PageReason | undefined,
): string => {
  const inspect = inspectLine(needsPage, mode, url);
  return [
    ...(inspect === undefined ? [] : [inspect]),
    `Asked by ${askedByText(ownerChangeCaller(caller))}.`,
    ANSWERED_HOW[mode](url),
  ].join("\n");
};

/** Overhead reserved for `cardText`'s `[TRUNCATED: ...]` notice so the combined message stays within `CARD_TEXT_MAX`. */
const TRUNCATION_NOTICE_RESERVE = 200;

/** Shared message composition before truncation so measured length and delivered prompt cannot drift. */
const ownerMessageText = (
  view: ChangeView,
  caller: EndpointCaller,
  mode: OwnerMode,
  url: string | undefined,
  needsPage?: PageReason,
): string => `${changeText(view)}\n\n${ownerFooterText(caller, mode, url, needsPage)}`;

/**
 * An Open change's message `M` (plan D12): the change as the server wrote it, who asked, and how it is answered in its
 * mode (`url`, the Change page's, is named in `native` and `model`, where the question itself carries no link).
 * When the diff/body is oversize, the body is truncated safely via `cardText` while always preserving the footer and
 * optional Change page link.
 */
export const ownerMessage = (
  view: ChangeView,
  caller: EndpointCaller,
  mode: OwnerMode = "browser",
  url?: string,
  needsPage?: PageReason,
): string => {
  const shownFull = visible(ownerMessageText(view, caller, mode, url, needsPage));
  if (shownFull.length <= CARD_TEXT_MAX) return shownFull;
  const footer = visible(ownerFooterText(caller, mode, url, needsPage ?? "oversize"));
  const bodyBudget = Math.max(256, CARD_TEXT_MAX - footer.length - 2 - TRUNCATION_NOTICE_RESERVE);
  return `${cardText(changeText(view), bodyBudget)}\n\n${footer}`;
};

/** The schema of D12's `native` form and `model` Pause: none, so the answer is the action alone (M0: shown as Accept / Decline). */
export const EMPTY_SCHEMA = { type: "object", properties: {} } as const;

/** What `model`'s Pause tells the agent to do (plan D12, Executor's words). */
export const PAUSE_LINE =
  "This change waits for approval. Show it to the user, then call resume with requestId and their answer.";

/**
 * `model`'s Pause (plan D12): Executor's shape, with optional Change page URL when available.
 */
export const ownerPause = (
  record: Pick<ChangeRecord, "id" | "expiresAt" | "createdAt">,
  message: string,
  url?: string,
): SettingsCallAnswer => ({
  kind: "result",
  isError: false,
  text: `${message}\n\nrequestId: ${record.id}\n${PAUSE_LINE}`,
  structured: {
    status: "approval-required",
    requestId: record.id,
    ...(url === undefined ? {} : { url }),
    elicitation: { mode: "form", message, requestedSchema: EMPTY_SCHEMA },
    expiresAt: new Date(record.expiresAt ?? record.createdAt).toISOString(),
  },
});

/** The "waiting" result `W` (plan D12): the change waits for the owner at its page. `note` adds a fallback's reason. */
export const ownerWaiting = (
  record: Pick<ChangeRecord, "id">,
  url: string | undefined,
  note?: string,
): SettingsCallAnswer => {
  const where = url ?? "the Change page (its link is on the Settings page's Open changes list)";
  return written(
    "waiting",
    `Waiting for the owner at ${where}. It applies when he approves it there. Do not repeat this call; read the settings to check.${note === undefined ? "" : ` ${note}`}`,
    { changeId: record.id, ...(url === undefined ? {} : { url }) },
  );
};

/** A closed Open change's result (plan D11's statuses). */
export const ownerOutcome = (outcome: ChangeOutcome, record: ChangeRecord): SettingsCallAnswer =>
  resultOf(outcome, record, { appliesAt: record.shown?.appliesAt ?? "" });

/**
 * Withdraws an Open change: answers the change's outcome, which is the earlier one when something answered it first.
 */
export const withdrawOwnerChange = (
  deps: SettingsServerDeps,
  id: string,
  by: "client" | "agent" | "stop" = "client",
  cut?: true,
): Promise<ChangeOutcome | undefined> =>
  closeOrSettle(answerDepsOf(deps), id, "withdrawn", by, cut === undefined ? {} : { cut });

/**
 * Answers an Open change `record` from the client (`native` form) or agent (`model` `resume`).
 */
export const answerOwnerChange = async (
  deps: SettingsServerDeps,
  record: ChangeRecord,
  caller: EndpointCaller,
  by: "client" | "agent",
  action: "accept" | "decline",
  options: { readonly applyOver?: boolean } = {},
): Promise<SettingsCallAnswer> => {
  if (caller.door === "own" && action === "accept") {
    const barred = callerWriteBar(deps, caller);
    if (barred !== undefined) {
      deps.log?.({
        t3flare: "settings-refused",
        via: "mcp",
        ...callerLog(caller),
        tool: record.tool,
        change: record.id,
        by,
        outcome: "refused",
        reason: barred.reason,
      });
      return written("refused", barred.text, { changeId: record.id });
    }
  }
  const answered = await answerOpenChange(answerDepsOf(deps), record.id, {
    by,
    answerer:
      caller.door === "own"
        ? { kind: "agent", thread: caller.thread }
        : caller.kind === "owner"
          ? { kind: "owner", subject: caller.key }
          : { kind: "service-token" },
    action: action === "accept" ? "approve" : "decline",
    ...(options.applyOver === true && action === "accept" ? { applyOver: true } : {}),
  });
  if (answered.ok) return ownerOutcome(answered.outcome, record);
  if (answered.conflict !== undefined) {
    deps.log?.({
      t3flare: "settings-refused",
      via: "mcp",
      ...callerLog(caller),
      tool: record.tool,
      change: record.id,
      by,
      outcome: "conflict",
      reason: answered.conflict.kind,
    });
    return outOfBandConflictAnswer(answered.conflict, answered.error);
  }
  // Another answer is applying it (the page's): wait for that outcome rather than report this one refused.
  const settled =
    deps.changes.get(record.id)?.state === "applying"
      ? await closeOrSettle(answerDepsOf(deps), record.id, "withdrawn", by)
      : undefined;
  const closed = settled ?? answered.closed;
  if (closed !== undefined) return ownerOutcome(closed, record);
  deps.log?.({
    t3flare: "settings-refused",
    via: "mcp",
    ...callerLog(caller),
    tool: record.tool,
    change: record.id,
    by,
    outcome: "refused",
    reason: "answer",
  });
  return written("refused", `Not changed: ${answered.error}.`, { changeId: record.id });
};

/** An asked change (plan D8, D16): opened in `mode`, or the caller's same change already open. */
const ownerAsk = async (
  deps: SettingsServerDeps,
  input: OwnerCallInput,
  planned: Planned,
  expected: number,
  replacePendingIds: ReadonlyArray<string>,
): Promise<OpenOrResult> => {
  const { caller, tool, args } = input;
  const capKey = capKeyOf(caller.door, caller.key);
  return openAskedChange(deps, {
    caller: ownerChangeCaller(caller),
    tool,
    args,
    planned,
    expected,
    reader: ownerReader(deps, caller),
    // Always honor the caller's configured elicitation mode.
    mode: input.mode,
    replacePendingIds,
    // Measure the full inline text so oversize diffs get display metadata and safe truncation + optional Change link.
    fullText: (view, url) => ownerMessageText(view, caller, input.mode, url, planned.verdict.needsPage),
    // A repeated call finds its own open change (adopting the caller's current mode if it changed since the first ask).
    reuse: (hash) => {
      const existing = deps.changes
        .openBy(capKey)
        .find((record) => record.state === "open" && record.hash === hash && record.expectedRevision === expected);
      if (existing === undefined) return undefined;
      if (existing.mode === input.mode) return existing;
      const updated: ChangeRecord = { ...existing, mode: input.mode };
      return deps.changes.replace(existing.id, ["open"], updated) ? updated : undefined;
    },
    // In `model` a refusal for "already open" names the `requestId` of a model-mode change to resume (plan D16).
    capped: (capped) => {
      const open =
        input.mode === "model" && (capped.reason === "open-owner" || capped.reason === "open-thread")
          ? deps.changes.openBy(capKey).filter((record) => record.mode === "model" && record.state === "open")
          : [];
      const resumable = open.find((record) => record.id === capped.changeId) ?? open[0];
      return resumable === undefined
        ? refusal(capped)
        : refusal(
            {
              ...capped,
              text: `${capped.text} To answer or cancel ${resumable.id}, call resume with it as requestId.`,
            },
            { requestId: resumable.id },
          );
    },
    log: callerLog(caller),
  });
};

const REPLACE_PENDING_TOOLS: ReadonlySet<string> = new Set([
  "change_environment",
  "change_extension",
  "change_tools",
  "change_skills",
]);

/** Extracts and validates `replacePending` from a write call's arguments without mutating any open change. */
const extractReplacePending = (
  tool: string,
  args: Readonly<Record<string, unknown>>,
):
  | { readonly ok: true; readonly cleanArgs: Readonly<Record<string, unknown>>; readonly ids: ReadonlyArray<string> }
  | { readonly ok: false; readonly error: string } => {
  const raw = args.replacePending;
  if (raw === undefined || raw === null) {
    const { replacePending: _omitted, ...cleanArgs } = args;
    return { ok: true, cleanArgs, ids: [] };
  }
  if (!REPLACE_PENDING_TOOLS.has(tool)) {
    return { ok: false, error: `Not changed: ${tool} does not accept replacePending.` };
  }
  if (!Array.isArray(raw) || !raw.every((entry): entry is string => typeof entry === "string" && isChangeId(entry))) {
    return { ok: false, error: "Not changed: replacePending is an array of open change ids (chg_…)." };
  }
  const { replacePending: _omitted, ...cleanArgs } = args;
  return { ok: true, cleanArgs, ids: [...new Set(raw)] };
};

/** A write from either Streamable HTTP door: access switch, modes (own agents), validation, revision, tier, caps, overlap. */
const ownerWrite = async (deps: SettingsServerDeps, input: OwnerCallInput): Promise<OpenOrResult> => {
  const { caller, tool, args } = input;
  const result = (answer: SettingsCallAnswer): OpenOrResult => ({ kind: "result", answer });
  const log: WriteLog = (outcome, extra = {}) =>
    deps.log?.({
      t3flare: outcome === "applied" || outcome === "unchanged" ? "settings-change" : "settings-refused",
      via: "mcp",
      ...callerLog(caller),
      tool,
      outcome,
      ...extra,
    });
  const refuse = (reason: string, why: string) => {
    log("refused", { reason });
    return result(written("refused", why));
  };
  const barred = callerWriteBar(deps, caller);
  if (barred !== undefined) return refuse(barred.reason, barred.text);
  const parsedReplace = extractReplacePending(tool, args);
  if (!parsedReplace.ok) return refuse("invalid", parsedReplace.error);
  const { cleanArgs, ids: replaceIds } = parsedReplace;
  const changeCaller = ownerChangeCaller(caller);
  if (replaceIds.length > 0) {
    const problem = replacePendingProblem(deps, changeCaller, replaceIds);
    if (problem !== undefined) return refuse("replace-pending", problem);
  }
  const sealed = await resolveAndSealArgs(deps, tool, cleanArgs, caller);
  if (!sealed.ok) {
    if (sealed.status === "moved") {
      log("moved", { revision: sealed.revision });
      return result(written("moved", `Not changed: ${sealed.error}`, { revision: sealed.revision }));
    }
    return refuse("invalid", `Not changed: ${scrubUrls(sealed.error)}`);
  }
  const sealedInput: OwnerCallInput = { ...input, args: sealed.args };
  const prepared = await prepareWrite(deps, tool, sealed.args, log);
  if (prepared.kind === "result") return result(prepared.answer);
  const { planned, expected } = prepared;
  // Only an `asked` change waits for the owner (#364): a `free` narrowing change applies at once for t3flare's own
  // agents in every runtime mode outside plan (which `callerWriteBar` above already refused, with the modes the
  // Environment's own record tells), as it always has for an Owner client.
  if (planned.verdict.tier !== "free") return ownerAsk(deps, sealedInput, planned, expected, replaceIds);
  // Check pending overlaps for free writes too before applying or withdrawing anything (#366).
  const replaceSet = replaceIds.length === 0 ? undefined : new Set(replaceIds);
  if (planned.scope !== undefined) {
    const overlaps = findPendingOverlaps(deps, changeCaller, planned.scope.touchedKeys, replaceSet);
    if (overlaps.length > 0) {
      log("refused", { reason: "overlap" });
      return result(overlapConflictAnswer(overlaps, planned.scope.touchedKeys));
    }
  }
  // Off (0, the default, SPI-1386): never hit, and not counted.
  const applied = deps.changes.limits().appliedPerHour;
  const capKey = capKeyOf(caller.door, caller.key);
  if (applied !== 0 && deps.changes.appliedSince(capKey, deps.ops.now() - APPLIED_WINDOW_MS) >= applied)
    return refuse(
      "applied-cap",
      `Not changed: ${caller.door === "own" ? "this thread" : "you"} made ${applied} settings changes in the last hour, the most t3flare allows. Try again later.`,
    );
  const freeAnswer = await applyFree(deps, {
    caller: changeCaller,
    tool,
    args: sealed.args,
    planned,
    expected,
    actor: {
      caller: ownerAuditCaller(caller),
      via: "mcp",
      ...(caller.door === "own" ? { thread: caller.thread, agent: caller.agent } : {}),
      ...(caller.client === undefined ? {} : { client: caller.client }),
      tier: "free",
    },
    log,
    ...(replaceIds.length === 0 ? {} : { applied: { replacedPending: replaceIds } }),
  });
  if (
    replaceIds.length > 0 &&
    freeAnswer.kind === "result" &&
    !freeAnswer.isError &&
    freeAnswer.structured?.status === "applied"
  ) {
    const withdrawn: Array<string> = [];
    for (const oldId of replaceIds) {
      if (closeOpenChange(answerDepsOf(deps), oldId, "withdrawn", "agent")?.state === "withdrawn") {
        withdrawn.push(oldId);
      }
    }
    return result({
      ...freeAnswer,
      ...(withdrawn.length === 0 ? {} : { structured: { ...freeAnswer.structured, replacedPending: withdrawn } }),
    });
  }
  return result(freeAnswer);
};

/**
 * `cancel_change` (#366): withdraws an open pending change owned by this caller (enforcing strict caller/owner
 * authorization and write bars).
 */
export const ownerCancelChange = async (
  deps: SettingsServerDeps,
  input: { readonly args: Readonly<Record<string, unknown>>; readonly caller: EndpointCaller },
): Promise<SettingsCallAnswer> => {
  const { args, caller } = input;
  const refuse = (reason: string, text: string) => {
    deps.log?.({
      t3flare: "settings-refused",
      via: "mcp",
      ...callerLog(caller),
      tool: "cancel_change",
      outcome: "refused",
      reason,
    });
    return written("refused", text);
  };
  const barred = callerWriteBar(deps, caller);
  if (barred !== undefined) return refuse(barred.reason, barred.text);
  const reqId = stringArg(args, "requestId");
  const chgId = stringArg(args, "changeId");
  if ((reqId !== undefined && chgId !== undefined && reqId !== chgId) || (reqId === undefined && chgId === undefined)) {
    return refuse("invalid", "Not cancelled: cancel_change takes requestId (or changeId): a chg_… id.");
  }
  const id = reqId ?? chgId!;
  const record = isChangeId(id) ? deps.changes.get(id) : undefined;
  // Another caller's change is treated as unknown so nothing leaks across threads or doors.
  if (
    record === undefined ||
    record.tier !== "asked" ||
    record.caller.door !== caller.door ||
    record.caller.key !== caller.key
  ) {
    return refuse("unknown", "Not cancelled: no open change of yours has that id.");
  }
  if (!isOpen(record)) {
    const outcome = outcomeOf(record);
    return {
      kind: "result",
      isError: false,
      text: `Already closed: change ${record.id} is ${record.state}.`,
      structured: {
        status: record.state,
        alreadyClosed: true,
        state: record.state,
        changeId: record.id,
        requestId: record.id,
        ...(outcome.revision === undefined ? {} : { revision: outcome.revision }),
      },
    };
  }
  const outcome =
    record.state === "applying"
      ? ((await closeOrSettle(answerDepsOf(deps), record.id, "withdrawn", "agent")) ?? outcomeOf(record))
      : (closeOpenChange(answerDepsOf(deps), record.id, "withdrawn", "agent") ?? outcomeOf(record));
  if (outcome.state !== "withdrawn") return ownerOutcome(outcome, record);
  return {
    kind: "result",
    isError: false,
    text: `Withdrawn: pending change ${record.id} has been cancelled.`,
    structured: { status: "withdrawn", changeId: record.id, requestId: record.id },
  };
};

/**
 * One call of the Settings server over Streamable HTTP (`/_t3flare/mcp` or `/mcp/up/settings`).
 */
export const settingsOwnerCall = async (deps: SettingsServerDeps, input: OwnerCallInput): Promise<OpenOrResult> => {
  if (accessSwitchOf(deps) === "off") {
    deps.log?.({
      t3flare: "settings-refused",
      via: "mcp",
      ...callerLog(input.caller),
      tool: input.tool,
      outcome: "refused",
      reason: "off",
    });
    return { kind: "result", answer: written("refused", OFF_MESSAGE) };
  }
  const tool = settingsToolOf(input.tool);
  if (tool === undefined)
    return { kind: "result", answer: readError(`The Settings server has no tool ${input.tool}.`) };
  // A tool the owner hid on the Settings server's entry is hidden from both doors.
  if (hiddenTools(deps)(tool.name)) {
    deps.log?.({
      t3flare: "settings-refused",
      via: "mcp",
      ...callerLog(input.caller),
      tool: input.tool,
      outcome: "refused",
      reason: "hidden",
    });
    return { kind: "result", answer: readError(`${tool.name} is hidden by the owner.`) };
  }
  if (tool.name === "cancel_change") {
    return { kind: "result", answer: await ownerCancelChange(deps, { args: input.args, caller: input.caller }) };
  }
  if (tool.class === "write") {
    return ownerWrite(deps, input);
  }
  const limited = readLimit(deps, ownerReader(deps, input.caller), tool.name);
  if (limited !== undefined) return { kind: "result", answer: limited };
  const actor: AuditActor = {
    caller: ownerAuditCaller(input.caller),
    via: "mcp",
    ...(input.caller.door === "own" ? { thread: input.caller.thread, agent: input.caller.agent } : {}),
    ...(input.caller.client === undefined ? {} : { client: input.caller.client }),
  };
  return {
    kind: "result",
    answer: await runRead(deps, tool.name, input.args, actor, capKeyOf(input.caller.door, input.caller.key)),
  };
};

/**
 * `resume` (plan D12's `model`): the agent answers its own Open change after asking the user in chat.
 * Returns the settled outcome cleanly (non-error) if the change is already closed, and tolerates elicitation mode
 * switches between ask and resume.
 */
export const ownerResume = async (
  deps: SettingsServerDeps,
  input: {
    readonly args: Readonly<Record<string, unknown>>;
    readonly caller: EndpointCaller;
    /** Caller's current configured elicitation mode, used for graceful mode-switch handling. */
    readonly mode?: OwnerMode;
  },
): Promise<SettingsCallAnswer> => {
  const { args, caller } = input;
  const log = (outcome: string, extra: Record<string, unknown> = {}) =>
    deps.log?.({
      t3flare: "settings-refused",
      via: "mcp",
      ...callerLog(caller),
      tool: "resume",
      outcome,
      ...extra,
    });
  const refuse = (reason: string, text: string, extra: Readonly<Record<string, unknown>> = {}) => {
    log("refused", { reason });
    return written("refused", text, extra);
  };
  const settledResult = (record: ChangeRecord): SettingsCallAnswer => {
    const closed = ownerOutcome(outcomeOf(record), record);
    deps.log?.({
      t3flare: "settings-change",
      via: "mcp",
      ...callerLog(caller),
      tool: "resume",
      outcome: "settled",
      state: record.state,
      change: record.id,
    });
    if (closed.kind !== "result") return closed;
    return {
      ...closed,
      isError: false,
      structured: {
        ...closed.structured,
        alreadyClosed: true,
        state: record.state,
      },
    };
  };
  const barred = callerWriteBar(deps, caller);
  if (barred !== undefined) return refuse(barred.reason, barred.text);
  if (hiddenTools(deps)("resume")) return refuse("hidden", HIDDEN_SINCE_REFUSAL("resume"));
  const requestId = args.requestId;
  const action = objectArg(args.response)?.action;
  if (typeof requestId !== "string" || (action !== "accept" && action !== "decline" && action !== "cancel")) {
    return refuse(
      "invalid",
      "Not changed: resume takes requestId (from the write's result) and response { action: accept, decline or cancel }.",
    );
  }
  const record = isChangeId(requestId) ? deps.changes.get(requestId) : undefined;
  // Another identity's change is as unknown as a made-up one: nothing says it exists.
  if (
    record === undefined ||
    record.tier !== "asked" ||
    record.caller.door !== caller.door ||
    record.caller.key !== caller.key
  ) {
    return refuse(
      "unknown",
      "Not changed: no change of yours has that requestId (it may have closed long ago). To ask again, read the settings and call the original tool again.",
    );
  }
  if (!isOpen(record)) return settledResult(record);
  const effectiveMode =
    input.mode ?? (caller.door === "own" ? settingsServerElicitationModeOf(deps.ops.store.load()) : undefined);
  let target = record;
  if (target.mode !== "model") {
    if (effectiveMode !== "model") {
      return refuse(
        "other-mode",
        `Not changed: ${target.id} was asked in the ${target.mode ?? "card"} Elicitation mode, and resume answers only model-mode changes. Answer it the way it was asked, or switch to model mode.`,
        { changeId: target.id },
      );
    }
    // Owner switched to `model` mode since the change opened: adopt `model` mode atomically so `resume` can settle it.
    const adopted: ChangeRecord = { ...target, mode: "model" };
    if (deps.changes.replace(target.id, ["open"], adopted)) {
      target = adopted;
    } else {
      const latest = deps.changes.get(target.id);
      if (latest !== undefined && !isOpen(latest)) return settledResult(latest);
    }
  }
  if (action === "cancel")
    return ownerOutcome((await withdrawOwnerChange(deps, target.id, "agent")) ?? outcomeOf(target), target);
  const responseObj = objectArg(args.response);
  const contentObj = objectArg(responseObj?.content);
  const applyOver = contentObj?.applyOver === true || responseObj?.applyOver === true;
  return answerOwnerChange(deps, target, caller, "agent", action, applyOver ? { applyOver: true } : {});
};

/**
 * Whether the Settings server lists `tool` to an Owner client now: plan D2's access switch (off lists none, read-only no
 * write), and not a tool the owner hid on the server's entry, by the tool's exposure or the server's (as the own door's
 * listing omits it).
 */
export const ownerListed = (
  deps: Pick<SettingsServerDeps, "ops">,
): ((tool: { readonly name: string; readonly class: ToolClass }) => boolean) => {
  const access = accessSwitchOf(deps);
  const hidden = hiddenTools(deps);
  return (tool) => (access === "on" || (access === "read-only" && tool.class === "read")) && !hidden(tool.name);
};
