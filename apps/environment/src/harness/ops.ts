// Every Settings change, called by both doors (ADR-0035, plan D1): the Settings page's handlers, moved here as functions
// over the same dependencies, with no `Request` or `Response` in their signatures. The panel calls these and nothing
// else, and so do both doors of the Settings server, except `setMcpHeader` and `beginMcpSignIn`: a header value and an
// authorization URL never travel in a tool's arguments or result (ADR-0035), so those two run from the panel and the
// Change page only. Each takes the change, an optional `expectedRevision` (the
// revision of the entity it changes, plan D15: a moved one is refused with the current revision), and an actor (who
// asked, through which door, and what answered), and answers an outcome with the new revision, or a refusal with an
// HTTP-like status and the registry's words.
//
// Not here, and not offered through the Settings server: the per-Project `overrides` seam, every `/_t3flare` admin route
// outside the panel, and reading any secret.
import {
  applyChange,
  applyToolsChange,
  applyEnvironmentChange,
  applyMcpChange,
  digestOf,
  type EnvironmentKey,
  type ExtensionEntry,
  EXTENSIONS,
  type HarnessChange,
  isSealedValue,
  isSecretField,
  type McpChange,
  resolveEnvironment,
  resolveHarness,
  settingOf,
  type StoredHarness,
  BASE_BUILD_SETTING_KEYS,
  SWEEP_SETTING_KEYS,
  T3_SERVER,
  type ToolsChange,
  withoutQuery,
} from "@t3flare/harness-registry";

import type { ValueSealer } from "../credentials/sealed.ts";
import { SKILLS_WRITE_ROUTES, skillsChange, type SkillsAnswer, type SkillsApiDeps } from "../skills/api.ts";
import type { AuditActor, AuditEntry, HarnessStore } from "./store.ts";
import { sealExtensionSettingsIn, type Sealing, sealVariablesIn } from "./variableSeal.ts";

/** What every Settings change runs over. */
export interface OpsDeps {
  readonly store: HarnessStore;
  /**
   * Seals a secret Variable's value with the Stage's credentials key (ADR-0046). Without one (or without its key), a
   * change that sets a secret value is refused; one that keeps the stored values still applies.
   */
  readonly variableSealer?: ValueSealer;
  /** Override the extension registry (defaults to `EXTENSIONS`; used by tests for secret extension settings). */
  readonly extensions?: ReadonlyArray<ExtensionEntry>;
  /** The Environment skills (SPI-1148): their store and GitHub reads. */
  readonly skills?: Omit<SkillsApiDeps, "caller" | "now" | "expectedRevision">;
  /**
   * Called after a change that moved the Grace (`graceDays`, ADR-0043): every purge date moved, so the
   * Environment DO runs the Sweep again soon (ADR-0043 §5).
   */
  readonly sweepSettingsChanged?: () => void;
  /**
   * Called after a change that moved what a Base build is made from (the Image setup, the Global mise config, the
   * Variables; ADR-0047 §5), with what moved: the Environment DO pokes the Builder.
   */
  readonly baseInputsChanged?: (reason: string) => void;
  readonly now: () => number;
}

/**
 * What the Builder reads (ADR-0047 §5, §9), each with the words a poke gives it: what a Base build is made from, and
 * the Builder's own settings (its limits, size, budget and schedule), which a poke makes it read and arm again.
 */
const BASE_INPUTS: ReadonlyArray<readonly [EnvironmentKey, string]> = [
  ["imageSetup", "the Image setup changed"],
  ["globalMiseConfig", "the Global mise config changed"],
  ["variables", "the Variables changed"],
  ...BASE_BUILD_SETTING_KEYS.filter((key) => key !== "imageSetup").map(
    (key) => [key, `${settingOf(key).title} changed`] as const,
  ),
];

/** One change's who and against what. */
export interface OpOptions {
  readonly actor: AuditActor;
  /** The revision of the entity the change is to: optional for the panel, required from the Settings server (plan D15). */
  readonly expectedRevision?: number;
}

/** A refused change: nothing was stored. `revision` is the entity's current one when the refusal is for a moved revision. */
export interface Refusal {
  readonly ok: false;
  readonly status: 400 | 404 | 409 | 500 | 502;
  readonly error: string;
  readonly revision?: number;
}

export type Outcome<T> = ({ readonly ok: true } & T) | Refusal;

const refuse = (status: Refusal["status"], error: string): Refusal => ({ ok: false, status, error });

/** A moved revision's refusal, or undefined when none was expected or it has not moved. */
const moved = (
  entity: "Harness" | "Environment" | "skills",
  current: number,
  expected: number | undefined,
): Refusal | undefined =>
  expected === undefined || expected === current
    ? undefined
    : {
        ok: false,
        status: 409,
        error:
          entity === "skills"
            ? `the Environment skills are at revision ${current}, not ${expected}; read them again`
            : `the ${entity} settings are at revision ${current}, not ${expected}; read them again`,
        revision: current,
      };

const audit = (
  deps: OpsDeps,
  actor: AuditActor,
  entry: Omit<AuditEntry, keyof AuditActor | "at"> & { readonly at?: number },
) => deps.store.audit({ ...actor, ...entry, at: entry.at ?? deps.now() });

/** One extension's stored state as an audit entry keeps it: secret settings redacted to fingerprint only (never ciphertext or plaintext). */
const extensionAuditView = (
  extensionId: string,
  state: { readonly enabled?: boolean; readonly settings?: Readonly<Record<string, unknown>> } | undefined,
  extensionsList: ReadonlyArray<ExtensionEntry>,
): unknown => {
  if (state === undefined) return null;
  if (state.settings === undefined) return state;
  const entry = extensionsList.find((candidate) => candidate.id === extensionId);
  const settings = Object.fromEntries(
    Object.entries(state.settings).map(([key, value]) => {
      const setting = entry !== undefined && Object.hasOwn(entry.settings, key) ? entry.settings[key] : undefined;
      if (isSealedValue(value) || (setting !== undefined && isSecretField(setting.schema) && value !== "")) {
        return [
          key,
          {
            secret: true,
            valueRedacted: true,
            ...(isSealedValue(value) ? { fingerprint: value.fingerprint } : {}),
          },
        ];
      }
      return [key, value];
    }),
  );
  return { ...state, settings };
};

/** Retry cap when unversioned concurrent Environment writes interleave during async secret sealing. */
const MAX_ENVIRONMENT_SEAL_RETRIES = 8;

/** One extension's switch or settings (ADR-0026): validated against its registry entry, it bumps the Harness revision. */
export const changeExtension = async (
  deps: OpsDeps,
  change: HarnessChange,
  options: OpOptions,
  sealing: Sealing = {},
): Promise<Outcome<{ revision: number; resolved: ReturnType<typeof resolveHarness> }>> => {
  const extensions = deps.extensions ?? EXTENSIONS;
  // Seal async before the synchronous load -> apply -> revision check -> save critical section;
  // `sealExtensionSettingsIn` does not depend on stored harness state.
  const sealed = await sealExtensionSettingsIn(change, deps.store.load(), deps.variableSealer, sealing, extensions);
  if (!sealed.ok) return refuse(400, sealed.error);
  const before = deps.store.load();
  const applied = applyChange(before, sealed.change, extensions);
  if (!applied.ok) return refuse(400, applied.error);
  const stale = moved("Harness", before.revision, options.expectedRevision);
  if (stale !== undefined) return stale;
  deps.store.save(applied.harness);
  audit(deps, options.actor, {
    entity: "harness",
    action: "extension.change",
    target: change.extension,
    before: extensionAuditView(change.extension, before.global.extensions?.[change.extension], extensions),
    after: extensionAuditView(change.extension, applied.harness.global.extensions?.[change.extension], extensions),
  });
  return { ok: true, revision: applied.harness.revision, resolved: resolveHarness(applied.harness, {}, extensions) };
};

/**
 * Tools' Exposures (harness-registry's tools.ts): a preset applied first, then each tool named, built-in or t3's. It
 * bumps the Harness revision; the audit entry has the tools' stored Exposures before and after.
 */
export const changeTools = (
  deps: OpsDeps,
  change: ToolsChange,
  options: OpOptions,
): Outcome<{ revision: number; resolved: ReturnType<typeof resolveHarness> }> => {
  const before = deps.store.load();
  const applied = applyToolsChange(before, change);
  if (!applied.ok) return refuse(400, applied.error);
  const stale = moved("Harness", before.revision, options.expectedRevision);
  if (stale !== undefined) return stale;
  deps.store.save(applied.harness);
  const named = [
    ...(change.preset === undefined ? [] : [`preset ${change.preset}`]),
    ...Object.keys(change.tools ?? {}),
    ...Object.keys(change.t3?.tools ?? {}).map((tool) => `${T3_SERVER}/${tool}`),
    ...(change.t3?.exposure === undefined ? [] : [T3_SERVER]),
  ];
  const servers = (harness: StoredHarness) => (change.preset === undefined ? {} : { mcp: harness.mcp?.servers ?? {} });
  audit(deps, options.actor, {
    entity: "harness",
    action: "tools.change",
    target: named.join(", ") || "tools",
    before: { tools: before.global.tools ?? {}, t3: before.global.t3 ?? {}, ...servers(before) },
    after: {
      tools: applied.harness.global.tools ?? {},
      t3: applied.harness.global.t3 ?? {},
      ...servers(applied.harness),
    },
  });
  return { ok: true, revision: applied.harness.revision, resolved: resolveHarness(applied.harness) };
};

/**
 * Some of the Environment settings (ADR-0032): validated against their schema, it bumps only their revision, and the
 * audit entry has the changed settings as they resolved before and after, a secret Variable as its name and fingerprint
 * (ADR-0046). A change that moves nothing is stored, bumped and audited as nothing (`unchanged`). Applies at each
 * Workspace's next Container start; the Grace at the next Sweep, which a change to it brings forward (ADR-0043 §5).
 * `sealing.sealedAtDoor` is the Settings server's replay of an Open change, whose arguments its door sealed; every other
 * caller gives a secret's value or `valueRedacted`, never a sealed value.
 */
export const changeEnvironment = async (
  deps: OpsDeps,
  settings: Readonly<Record<string, unknown>>,
  options: OpOptions,
  sealing: Sealing = {},
): Promise<Outcome<{ unchanged?: true; revision: number; resolved: ReturnType<typeof resolveEnvironment> }>> => {
  for (let attempt = 0; attempt < MAX_ENVIRONMENT_SEAL_RETRIES; attempt++) {
    const before = deps.store.loadEnvironment();
    // A secret Variable's value is sealed before anything else sees it (ADR-0046 §1): the stored value, the resolved one
    // answered here and the audit entry hold its fingerprint only.
    const sealed = await sealVariablesIn(settings, before, deps.variableSealer, sealing);
    if (!sealed.ok) return refuse(400, sealed.error);
    // Re-read synchronously after async sealing so revision validation and commit cannot race concurrent writes.
    const current = deps.store.loadEnvironment();
    if (current.revision !== before.revision) {
      if (options.expectedRevision !== undefined) {
        const applied = applyEnvironmentChange(current, { settings: sealed.settings });
        if (!applied.ok) return refuse(400, applied.error);
        const stale = moved("Environment", current.revision, options.expectedRevision);
        if (stale !== undefined) return stale;
      }
      // Re-seal against `current` so any kept `valueRedacted` secrets and concurrent edits are preserved.
      continue;
    }
    const applied = applyEnvironmentChange(current, { settings: sealed.settings });
    if (!applied.ok) return refuse(400, applied.error);
    const stale = moved("Environment", current.revision, options.expectedRevision);
    if (stale !== undefined) return stale;
    const resolved = resolveEnvironment(applied.environment);
    if (applied.changed.length === 0)
      return { ok: true, unchanged: true, revision: applied.environment.revision, resolved };
    deps.store.saveEnvironment(applied.environment);
    const keys = applied.changed;
    // A `file` setting (the Global mise config) is audited as its size and SHA-256, not its text: the log is one stored
    // value of up to 1 000 entries (ADR-0032's Global mise config refinement, a departure from §3's values as resolved).
    const shown = async (key: EnvironmentKey, value: unknown) =>
      settingOf(key).schema.type === "file" ? digestOf(String(value)) : value;
    const pick = async (from: ReturnType<typeof resolveEnvironment>) =>
      Object.fromEntries(await Promise.all(keys.map(async (key) => [key, await shown(key, from[key])] as const)));
    audit(deps, options.actor, {
      entity: "environment",
      action: "environment.change",
      target: keys.join(", "),
      before: await pick(resolveEnvironment(current)),
      after: await pick(resolved),
    });
    if (keys.some((key) => (SWEEP_SETTING_KEYS as ReadonlyArray<string>).includes(key))) deps.sweepSettingsChanged?.();
    const movedInputs = BASE_INPUTS.filter(([key]) => keys.includes(key)).map(([, words]) => words);
    if (movedInputs.length > 0) deps.baseInputsChanged?.(movedInputs.join("; "));
    return { ok: true, revision: applied.environment.revision, resolved };
  }
  const current = deps.store.loadEnvironment();
  return {
    ok: false,
    status: 409,
    error: `the Environment settings kept changing while this change was made (exceeded ${MAX_ENVIRONMENT_SEAL_RETRIES} retries); try again`,
    revision: current.revision,
  };
};

/** A per-tool Exposure change is logged against its tool, anything else against the Settings server. */
const auditTarget = (change: McpChange): string => {
  const tools =
    change.toolExposure !== null && typeof change.toolExposure === "object" ? Object.keys(change.toolExposure) : [];
  return tools.length === 1 ? `${change.server}/${tools[0]}` : change.server;
};

/** One change to the Settings server's entry (access switch, agent elicitation mode, Exposure, limits). */
export const changeMcp = (deps: OpsDeps, change: McpChange, options: OpOptions): Outcome<{ revision: number }> => {
  const before = deps.store.load();
  const applied = applyMcpChange(before, change);
  if (!applied.ok) return refuse(400, applied.error);
  const stale = moved("Harness", before.revision, options.expectedRevision);
  if (stale !== undefined) return stale;
  deps.store.save(applied.harness);
  audit(deps, options.actor, {
    entity: "harness",
    action: `mcp.${change.op}`,
    target: auditTarget(change),
    before: before.mcp?.servers?.[change.server] ?? null,
    after: applied.harness.mcp?.servers?.[change.server] ?? null,
  });
  return { ok: true, revision: applied.harness.revision };
};

/** The skills routes that change the Environment skills (the others, preview and check, only read GitHub). */
const SKILLS_CHANGES: ReadonlySet<string> = new Set(["/install", "/update", "/remove", "/enable", "/agents"]);

/**
 * One of the Environment skills' routes (ADR-0033, #362, #366): preview and check read; install, update, remove, enable
 * and agents change the skills and bump the skills' own revision (independent of Environment settings). A moved
 * `expectedRevision` is refused before GitHub is read.
 */
export const changeSkills = async (
  deps: OpsDeps,
  route: (typeof SKILLS_WRITE_ROUTES)[number],
  body: Record<string, unknown>,
  options: OpOptions,
): Promise<SkillsAnswer> => {
  if (deps.skills === undefined) return { status: 404, text: "Not found" };
  if (SKILLS_CHANGES.has(route)) {
    const stale = moved("skills", deps.skills.store.revision(), options.expectedRevision);
    if (stale !== undefined) return { status: 409, text: stale.error };
  }
  return skillsChange(
    {
      ...deps.skills,
      caller: options.actor,
      now: deps.now,
      ...(options.expectedRevision === undefined || !SKILLS_CHANGES.has(route)
        ? {}
        : { expectedRevision: options.expectedRevision }),
    },
    route,
    body,
  );
};

/** `value` without any `fingerprint` property, at any depth (a secret's mark, whichever entity wrote it); with `urls`, every http(s) URL also loses its query. */
const redactDeep = (value: unknown, urls: boolean): unknown => {
  if (typeof value === "string") return urls && /^https?:\/\//i.test(value) ? withoutQuery(value) : value;
  if (Array.isArray(value)) return value.map((inner) => redactDeep(inner, urls));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).flatMap(([key, inner]) => (key === "fingerprint" ? [] : [[key, redactDeep(inner, urls)]])),
    );
  }
  return value;
};

/**
 * An audit entry as a reader other than the panel sees it (plan D14): the owner's Access subject dropped (`owner:<sub>`
 * reads `owner`), no secret's fingerprint in any entry (a Model endpoint's key mark included), and in a Harness entry
 * every URL without its query. The Environment settings' Variables keep their values, as on the page.
 */
export const redactAudit = (entry: AuditEntry): AuditEntry => {
  const redact = (value: unknown) => redactDeep(value, entry.entity === "harness");
  return {
    ...entry,
    caller: entry.caller.startsWith("owner:") ? "owner" : entry.caller,
    ...(entry.before === undefined ? {} : { before: redact(entry.before) }),
    ...(entry.after === undefined ? {} : { after: redact(entry.after) }),
  };
};

/**
 * A page of the audit log, newest first: `limit` entries (at least one, 20 by default; SPI-1366: no maximum, the log is
 * read whole anyway) older than the `before` index, and the `before` of the next page when one is left.
 */
export const auditPage = (
  store: Pick<OpsDeps["store"], "auditLog">,
  input: { readonly limit?: number; readonly before?: number } = {},
): { readonly entries: ReadonlyArray<AuditEntry>; readonly before?: number } => {
  const limit = Math.max(1, Math.floor(input.limit ?? 20));
  const all = store.auditLog(Number.MAX_SAFE_INTEGER);
  const start = input.before === undefined ? 0 : Math.max(0, all.length - Math.floor(input.before));
  const entries = all.slice(start, start + limit);
  const next = start + entries.length < all.length ? all.length - (start + entries.length) : undefined;
  return { entries, ...(next === undefined ? {} : { before: next }) };
};

/** The audit log redacted, newest first, a page at a time (`auditPage`). */
export const readAudit = (
  deps: Pick<OpsDeps, "store">,
  input: { readonly limit?: number; readonly before?: number } = {},
) => {
  const page = auditPage(deps.store, input);
  return { ...page, entries: page.entries.map(redactAudit) };
};
