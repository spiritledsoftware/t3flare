// @effect-diagnostics globalDate:off
// The Settings page (ADR-0026): server-rendered HTML, no framework, no third-party script or font. Every string
// that is not a literal here is HTML-escaped (review H4: tool names, descriptions, errors and settings may be hostile).
// The one script (pageScript.ts) and the one stylesheet (pageStyle.ts) are constants, allowed by their SHA-256 hashes in
// the CSP, never by `'self'`; the icons are an inline SVG sprite (pageIcons.ts). The script only turns the controls into
// JSON API calls with the CSRF token from the page's meta tag.
//
// Layout (SPI-1086), after T3 Code's settings: a quiet sidebar of sections (a sticky row of tabs on a phone), then each
// section as a 16px title over grouped, divided rows.
//
// To see it, and use it, without a stage (the live page sits behind Access): `node apps/environment/scripts/panel-preview.ts
// serve [--port <n>]` serves it on 127.0.0.1 through the real routes (panel.ts) over in-memory fixture state, reset on
// restart; `panel-preview.ts <out.html>` writes it as a file.
import {
  BUILTIN_TOOLS,
  builtinTool,
  EMPTY_ENVIRONMENT,
  AGENT_SETTING_KEYS,
  COMMAND_SETTING_KEYS,
  DOTFILES_SETTING_KEYS,
  CONTAINER_PREVIEW_SETTING_KEYS,
  ENVIRONMENT_SETTINGS,
  type Exposure,
  EXPOSURES,
  OFFERED_PRESETS,
  type OfferedPreset,
  type ResolvedTools,
  resolvedToolsOf,
  T3_DIRECT_ONLY,
  T3_SERVER,
  t3Exposures,
  type T3ToolListing,
  CONTAINER_SETUP_OUTPUT_STATUS,
  CUSTOM_SIZE,
  type BaseBuildRecord,
  describeBaseBuild,
  describeTestBaseBuild,
  type EnvironmentKey,
  type EnvironmentSettingEntry,
  type ExtensionEntry,
  EXTENSIONS,
  type ResolvedEnvironment,
  RESERVED_PREFIXES,
  SET_BY_T3FLARE,
  setByT3flare,
  type Variable,
  type ResolvedHarness,
  ownEntry,
  resolveEnvironment,
  resolveSettingsServerLimits,
  SETTINGS_SERVER_LIMITS,
  type SettingsServerLimitKey,
  SETTINGS_SERVER_LIMITS_NOTE,
  LIFECYCLE_SETTING_KEYS,
  OUTSIDE_REQUEST_SETTING_KEYS,
  SKILLS_SETTING_KEYS,
  RETENTION_SETTING_KEYS,
  SWEEP_SETTING_KEYS,
  conditionHolds,
  DEFAULT_AGENT_ELICITATION_MODE,
  ELICITATION_MODES,
  type ElicitationMode,
} from "@t3flare/harness-registry";
import { SKILL_AGENTS, type SkillAgentScope } from "@t3flare/skills";

import { CONTAINER_PRICES, type ContainerCostTable, containerCostTable } from "./containerCost.ts";
import { OWNER_MODES, type OwnerMode } from "../settings/changes.ts";
import type { OwnerClientEntry } from "../settings/clients.ts";
import { REDIRECT_URIS_EMPTY_COPY, type RedirectUrisView } from "../settings/redirectUris.ts";
import type { CliOverridesView } from "../updates/cliOverrides.ts";
import { type CliUpdateView, describeCliUpdate } from "../updates/inPlaceCliUpdate.ts";
import { sizeText } from "../settings/render.ts";
import type { AuditEntry } from "./store.ts";

import { escapeHtml, visibleHtml } from "./changeRender.ts";
import { brand, FAVICON } from "./pageBrand.ts";
import { type OpenChangeRow, openChangesSection } from "./pageChanges.ts";
import { ICON_SPRITE, icon, type IconName } from "./pageIcons.ts";
import {
  OPEN_CHANGES_PATH,
  SETTINGS_PAGE_PATH,
  SETTINGS_ROUTE_BY_SLUG,
  SETTINGS_ROUTES,
  SETTINGS_SLUGS,
  type SettingsNavGroup,
  type SettingsSlug,
  settingsPagePath,
} from "./paths.ts";
import {
  budgetNote,
  ENTITY_LABELS,
  ISO_TIME_SOURCE,
  KEPT_PLACEHOLDER,
  NO_BUDGET_CELL,
  NO_BUDGET_HEAD,
  noBudgetNow,
  SCRIPT,
  SKILL_AGENT_LABELS,
  UNREADABLE_NOTE,
  UNREADABLE_PLACEHOLDER,
} from "./pageScript.ts";
import { endpointsSection, type EndpointsView } from "./pageEndpoints.ts";
import { workspacesSection, type WorkspacesSectionInput } from "./pageWorkspaces.ts";
import { STYLE } from "./pageStyle.ts";

const REDIRECT_ROUTES = Object.fromEntries(SETTINGS_ROUTES.map((route) => [route.slug, settingsPagePath(route.slug)]));
const REDIRECT_PREFIXES = SETTINGS_ROUTES.flatMap((route) =>
  "legacyPrefixes" in route
    ? route.legacyPrefixes.map((prefix) => [prefix, settingsPagePath(route.slug)] as const)
    : [],
);

/**
 * Legacy `#<section>` redirect shim script served on `GET /_t3flare/settings` (hash-pinned in CSP):
 * maps known `#hash` deep links to `/_t3flare/settings/<slug>` (preserving sub-anchors where relevant),
 * and falls back to the server-chosen default route (`/changes` when open changes exist, else `/status`).
 */
export const REDIRECT_SCRIPT = `"use strict";
const routes = ${JSON.stringify(REDIRECT_ROUTES)};
const prefixes = ${JSON.stringify(REDIRECT_PREFIXES)};
const raw = location.hash.slice(1);
let target = document.querySelector('meta[name="t3flare-default"]').getAttribute("content");
if (raw !== "") {
  if (Object.prototype.hasOwnProperty.call(routes, raw)) {
    target = routes[raw];
  } else {
    for (const [prefix, dest] of prefixes) {
      if (raw === prefix || raw.startsWith(prefix)) {
        target = dest + "#" + raw;
        break;
      }
    }
  }
}
location.replace(target);`;

/** Lightweight HTML redirect shim for `GET /_t3flare/settings`, honoring legacy `#hash` deep links. */
export const renderRedirectShim = (defaultPath: string): string => {
  const safe = escapeHtml(defaultPath);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="t3flare-default" content="${safe}">
<meta http-equiv="refresh" content="0;url=${safe}">
<title>Settings · t3flare</title>${FAVICON}<style>${STYLE}</style></head>
<body><main class="change-main" id="main"><p>Redirecting to <a href="${safe}">Settings</a>…</p></main>
<script>${REDIRECT_SCRIPT}</script>
</body></html>`;
};

export { escapeHtml, visibleHtml };
export type { OpenChangeRow };

const sha256 = async (text: string): Promise<string> =>
  btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))));

const hashes = new Map<string, Promise<{ readonly style: string; readonly script: string }>>();

/**
 * A page's Content-Security-Policy: nothing but the one constant stylesheet and its own constant script (the panel's,
 * or the Change page's), calls to its own origin, and `data:` images (the favicon, pageBrand.ts).
 */
export const pageCsp = async (pageScript: string = SCRIPT): Promise<string> => {
  let pending = hashes.get(pageScript);
  if (pending === undefined)
    hashes.set(
      pageScript,
      (pending = Promise.all([sha256(STYLE), sha256(pageScript)]).then(([style, script]) => ({ style, script }))),
    );
  const { style, script } = await pending;
  return [
    "default-src 'none'",
    `style-src 'sha256-${style}'`,
    `script-src 'sha256-${script}'`,
    "connect-src 'self'",
    "img-src data:",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
  ].join("; ");
};

/**
 * A UTC time the script rewrites into the reader's own zone; readable as is without it. The panel's and the Change
 * page's.
 */
export const time = (at: number): string => {
  const iso = new Date(at).toISOString();
  return `<time datetime="${iso}" data-local>${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC</time>`;
};

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

// ── Extensions ──────────────────────────────────────────────────────────────────────────────────────────────────

/** A field's second hint after its description (its `data-` attribute names it for the script): the budget's note. */
interface FieldNote {
  readonly text: string;
  readonly data: string;
}

const field = (
  extension: string,
  key: string,
  setting: EnvironmentSettingEntry,
  value: unknown,
  locked = false,
  note?: FieldNote,
): string => {
  const id = escapeHtml(`${extension}-${key}`);
  const hint = `<p class="hint" id="${id}-hint">${escapeHtml(setting.description)}</p>${note === undefined ? "" : `<p class="hint" id="${id}-note" data-${note.data}>${escapeHtml(note.text)}</p>`}`;
  const attrs = `id="${id}" data-setting="${escapeHtml(key)}" data-kind="${setting.schema.type}" aria-describedby="${id}-hint${note === undefined ? "" : ` ${id}-note`}"${locked ? " disabled" : ""}`;
  switch (setting.schema.type) {
    case "boolean":
      return `<div class="field"><div class="inline-field"><input type="checkbox" ${attrs}${value === true ? " checked" : ""}><label for="${id}">${escapeHtml(setting.title)}</label></div>${hint}</div>`;
    case "integer": {
      // An off setting (SPI-1386) shows its 0 as an empty field, its off word the placeholder, and takes one empty: the
      // script reads it as 0.
      const off = setting.schema.off === true;
      return `<div class="field"><label for="${id}">${escapeHtml(setting.title)}</label><input type="number" inputmode="numeric"${off ? ` placeholder="${escapeHtml(setting.schema.offLabel ?? "off")}"` : " required"} ${attrs} min="${setting.schema.minimum}"${
        setting.schema.maximum === undefined ? "" : ` max="${setting.schema.maximum}"`
      } step="1" value="${off && value === 0 ? "" : escapeHtml(String(value))}">${hint}</div>`;
    }
    case "number":
      return `<div class="field"><label for="${id}">${escapeHtml(setting.title)}</label><input type="number" inputmode="${setting.schema.whole === true ? "numeric" : "decimal"}" required ${attrs} min="${setting.schema.minimum}" step="${setting.schema.whole === true ? "1" : "any"}" value="${escapeHtml(String(value))}">${hint}</div>`;
    case "enum":
      // An enum that takes whole numbers too (the Advisor's cadence): a text box offering the named values.
      if (setting.schema.integers !== undefined)
        return `<div class="field"><label for="${id}">${escapeHtml(setting.title)}</label><input type="text" autocomplete="off" spellcheck="false" required list="${id}-values" pattern="${escapeHtml(`${setting.schema.values.join("|")}|[1-9][0-9]*`)}" title="${escapeHtml(`${setting.schema.values.join(", ")}, or a whole number of ${setting.schema.integers.minimum} or more`)}" ${attrs} value="${escapeHtml(typeof value === "string" ? value : setting.schema.default)}"><datalist id="${id}-values">${setting.schema.values.map((option) => `<option value="${escapeHtml(option)}"></option>`).join("")}</datalist>${hint}</div>`;
      return `<div class="field"><label for="${id}">${escapeHtml(setting.title)}</label><select ${attrs}>${setting.schema.values
        .map(
          (option) =>
            `<option value="${escapeHtml(option)}"${option === value ? " selected" : ""}>${escapeHtml(setting.schema.type === "enum" ? (setting.schema.labels?.[option] ?? option) : option)}</option>`,
        )
        .join("")}</select>${hint}</div>`;
    case "text":
      return setting.schema.multiline === true
        ? `<div class="field"><label for="${id}">${escapeHtml(setting.title)}</label><textarea rows="4" ${setting.schema.maxLength === undefined ? "" : `maxlength="${setting.schema.maxLength}" `}${attrs}>${escapeHtml(typeof value === "string" ? value : "")}</textarea>${hint}</div>`
        : `<div class="field"><label for="${id}">${escapeHtml(setting.title)}</label><input type="text" ${setting.schema.maxLength === undefined ? "" : `maxlength="${setting.schema.maxLength}" `}${attrs} value="${escapeHtml(typeof value === "string" ? value : "")}">${hint}</div>`;
    case "variables": {
      // One row per Variable; the script adds rows from the template, removes them, and posts `[{ name, value, secret }]`
      // (a secret left as it was posts `valueRedacted`, which keeps its stored value). The names t3flare sets itself are
      // on the list for the script's note.
      const rows = (Array.isArray(value) ? (value as ReadonlyArray<Variable>) : []).map((variable) =>
        variableRow(variable),
      );
      return `<fieldset class="field" ${attrs} data-set-by-t3flare="${escapeHtml(SET_BY_T3FLARE.join(" "))}" data-reserved-prefixes="${escapeHtml(RESERVED_PREFIXES.join(" "))}"><legend class="sr">${escapeHtml(setting.title)}</legend><div class="variables" data-variable-rows>${rows.join("")}</div><template data-variable-template>${variableRow(undefined)}</template><div><button type="button" class="btn btn-sm" data-variable-add>${icon("plus")}Add a Variable</button></div>${hint}</fieldset>`;
    }
    case "ports":
      // Typed as text (a keypad with a comma or a space, not `numeric`'s); the script checks it at the field before a save
      // as the API does (`normalizeField`), from its bounds here.
      // An opt-in list (SPI-1390) may be left empty, its off word the placeholder.
      return `<div class="field"><label for="${id}">${escapeHtml(setting.title)}</label><input type="text"${setting.schema.off === true ? ` data-off="1"` : " required"} autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="${escapeHtml(setting.schema.off === true ? (setting.schema.offLabel ?? "off") : "3000, 5173")}" ${attrs} data-max-count="${setting.schema.maxCount}" data-reserved="${escapeHtml(JSON.stringify(setting.schema.reserved))}" value="${escapeHtml(Array.isArray(value) ? value.join(", ") : "")}">${hint}</div>`;
    case "file":
      // No maxlength (it counts UTF-16 units; the API's byte limit refuses, whole). The newline after the tag is the one
      // an HTML parser drops, so a text that starts with one round-trips and an unrelated save changes nothing.
      return `<div class="field"><label for="${id}">${escapeHtml(setting.title)}</label><textarea class="file" rows="12" spellcheck="false" autocapitalize="none" autocomplete="off" ${attrs}>\n${escapeHtml(typeof value === "string" ? value : "")}</textarea>${hint}</div>`;
  }
};

/**
 * One Variable's row: its name, its value (a text area, so a value with a line break survives a save), its Secret toggle
 * and Remove, then the notes: a name t3flare sets or keeps itself (ADR-0046 §3), and a stored secret this credentials
 * key does not open. A secret's value is never on the page: its text area is empty, marked as set, and the row keeps the
 * name it is stored under (`data-variable-stored`), even when unreadable so leaving it untouched preserves the stored
 * sealed entry without blocking edits to other Variables. While the row has that name and Secret on, an empty box keeps
 * the stored value; typing replaces it, and a rename or Secret off asks for the value again (pageScript.ts).
 */
const variableRow = (variable: Variable | undefined): string => {
  const name = variable?.name ?? "";
  const secret = variable?.secret === true;
  const unreadable = variable?.unreadable === true;
  const stored = variable?.valueRedacted === true;
  const placeholder = unreadable ? UNREADABLE_PLACEHOLDER : stored ? KEPT_PLACEHOLDER : "value";
  return `<div class="variable${secret ? " is-secret" : ""}" data-variable${stored ? ` data-variable-stored="${escapeHtml(name)}"` : ""}${unreadable ? " data-variable-unreadable" : ""}><input type="text" data-variable-name aria-label="Name" value="${escapeHtml(name)}" placeholder="NAME" autocapitalize="none" spellcheck="false"><textarea rows="1" data-variable-value aria-label="Value" placeholder="${placeholder}" spellcheck="false" autocomplete="off">${secret ? "" : escapeHtml(variable?.value ?? "")}</textarea><label class="variable-secret"><input type="checkbox" data-variable-secret${secret ? " checked" : ""}>Secret</label><button type="button" class="btn btn-sm btn-danger" data-variable-remove aria-label="Remove this Variable">${icon("trash")}</button><p class="hint variable-note" data-variable-note${name !== "" && setByT3flare(name) ? "" : " hidden"}>t3flare sets or keeps this name itself: its own value wins over this one wherever it sets it, and a T3FLARE_ or T3CODE_ name reaches no command.</p>${
    unreadable ? `<p class="hint variable-note variable-unreadable" role="note">${escapeHtml(UNREADABLE_NOTE)}</p>` : ""
  }</div>`;
};

/** A locked extension's settings, shown and not editable. */
const lockedSettings = (entry: ExtensionEntry, current: ResolvedHarness["extensions"][string] | undefined): string => {
  const fields = Object.entries(entry.settings).map(([key, setting]) =>
    field(entry.id, key, setting, current?.settings[key], true),
  );
  return fields.length === 0 ? "" : `<div class="row-extra"><div class="fields">${fields.join("")}</div></div>`;
};

/**
 * An extension's settings by disclosure (ADR-0049 §6): visible ones, contextual ones (rendered with their condition so
 * in-place toggles reveal/hide them without a reload; hidden ones are disabled so saves never send them), and Advanced
 * ones.
 */
const extensionFields = (
  entry: ExtensionEntry,
  current: ResolvedHarness["extensions"][string] | undefined,
  state: { readonly enabled: boolean; readonly toolOn: (tool: string) => boolean },
): {
  readonly shown: ReadonlyArray<string>;
  readonly advanced: ReadonlyArray<string>;
  readonly hasVisible: boolean;
  readonly shownVisible: boolean;
} => {
  const shown: Array<string> = [];
  const advanced: Array<string> = [];
  let hasVisible = false;
  let shownVisible = false;
  for (const [key, setting] of Object.entries(entry.settings)) {
    if (setting.disclosure === "advanced") {
      advanced.push(field(entry.id, key, setting, current?.settings[key], !state.enabled));
    } else if (setting.disclosure === "visible") {
      hasVisible = true;
      shownVisible = true;
      shown.push(field(entry.id, key, setting, current?.settings[key], false));
    } else {
      const cond = setting.disclosure.contextual;
      const holds = conditionHolds(cond, {}, state);
      if (holds) shownVisible = true;
      const attr =
        "toolOn" in cond
          ? ` data-shown-tool="${escapeHtml(cond.toolOn)}"`
          : "extensionOn" in cond
            ? " data-shown-extension"
            : "";
      const drawn = field(entry.id, key, setting, current?.settings[key], !holds).replace(
        /^<(div|fieldset) class="field"/,
        (_, tag: string) => `<${tag} class="field"${attr}${holds ? "" : " hidden"}`,
      );
      shown.push(drawn);
    }
  }
  return { shown, advanced, hasVisible, shownVisible };
};

const SAVE = `<div class="save"><span class="save-note" data-save-note aria-live="polite"></span><button type="submit" class="btn btn-sm" data-save disabled>Save</button></div>`;

/**
 * An extension row's settings: those shown, its Advanced ones collapsed, and Save. With none shown, Save is under
 * Advanced; when all shown fields are hidden contextual fields, Save stays hidden until a contextual field appears or
 * Advanced is opened.
 */
const extensionSettings = (
  entry: ExtensionEntry,
  shown: ReadonlyArray<string>,
  advanced: ReadonlyArray<string>,
  advancedHidden = false,
  shownVisible = true,
): string => {
  const inside = shown.length === 0;
  const collapsed = advancedSettings(
    `ext-${entry.id}`,
    advanced.length,
    `<div class="fields">${advanced.join("")}</div>${inside ? SAVE : ""}`,
    entry.title,
    advancedHidden,
  );
  const outerSave = inside
    ? ""
    : `<div class="save" data-conditional-save${shownVisible ? "" : " hidden"}><span class="save-note" data-save-note aria-live="polite"></span><button type="submit" class="btn btn-sm" data-save disabled>Save</button></div>`;
  return `${shown.length === 0 ? "" : `<div class="fields">${shown.join("")}</div>`}${collapsed}${outerSave}`;
};

const extensionRow = (resolved: ResolvedHarness, entry: ExtensionEntry): string => {
  const current = resolved.extensions[entry.id];
  const titleId = escapeHtml(`ext-${entry.id}-title`);
  const head = `<div><div class="row-title"><h3 id="${titleId}">${escapeHtml(entry.title)}</h3><span class="ident">${escapeHtml(entry.id)}</span></div>
<p class="desc">${escapeHtml(entry.description)}</p></div>`;
  if (entry.locked !== undefined) {
    return `<div class="row"><div><div class="row-title"><h3>${escapeHtml(entry.title)}</h3><span class="ident">${escapeHtml(entry.id)}</span></div>
<p class="desc">${escapeHtml(entry.description)}</p></div><div class="row-control"><span class="state" title="Locked: ${escapeHtml(entry.locked)}">${icon("lock")}Always on<span class="sr">, locked: ${escapeHtml(entry.locked)}</span></span></div>${lockedSettings(entry, current)}</div>`;
  }
  const control =
    entry.default === "always"
      ? `<span class="state">${icon("check")}Always on</span>`
      : `<input type="checkbox" class="switch" role="switch" data-enabled aria-labelledby="${titleId}"${current?.enabled === true ? " checked" : ""}>`;
  const enabled = entry.default === "always" || current?.enabled === true;
  const fields = extensionFields(entry, current, { enabled, toolOn: () => false });
  const extra =
    fields.shown.length + fields.advanced.length === 0
      ? ""
      : `<div class="row-extra" data-extension-extra${enabled ? "" : " hidden"}>${extensionSettings(entry, fields.shown, fields.advanced, !enabled, fields.shownVisible)}</div>`;
  return `<form class="row" data-extension="${escapeHtml(entry.id)}" aria-labelledby="${titleId}" novalidate>${head}<div class="row-control">${control}</div>${extra}</form>`;
};

/** The extensions with no tools of their own: a switch each, or locked on. Those with tools are in the Tools section. */
const SWITCHED = EXTENSIONS.filter((entry) => entry.tools === undefined);
export const SWITCHED_EXTENSIONS_COUNT = SWITCHED.length;

const extensionsSection = (resolved: ResolvedHarness): string => {
  const adjustable = SWITCHED.filter((entry) => entry.locked === undefined);
  const core = SWITCHED.filter((entry) => entry.locked !== undefined);
  return `<section id="extensions" aria-labelledby="extensions-title">
<div class="section-head"><h1 id="extensions-title">${icon("extensions")}Extensions</h1></div>
<p class="section-desc">What Pi Durable's harness does beside offering tools. A switch saves at once; a setting saves with its Save button.</p>
<div class="group">${adjustable.map((entry) => extensionRow(resolved, entry)).join("\n")}</div>
<h3 class="sub-head">Core, always on</h3>
<div class="group core">${core.map((entry) => extensionRow(resolved, entry)).join("\n")}</div>
</section>`;
};

// ── Tools ───────────────────────────────────────────────────────────────────────────────────────────────────────

/** What each Exposure means, for a select's title and the section's description. */
const EXPOSURE_WORDS: Readonly<Record<Exposure, string>> = {
  direct: "in every request",
  deferred: "loaded by tool_search",
  codemode: "code mode's scripts only",
  hidden: "not offered",
};

/** Why a tool is offered other than as set: code mode or tool search hidden (the Session's fallbacks, codemode.ts). */
const fallbackNote = (exposure: Exposure, tools: ResolvedTools): string => {
  const codemodeOff = tools.tools.codemode === "hidden";
  const searchOff = tools.tools.tool_search === "hidden";
  if (exposure === "codemode" && codemodeOff)
    return `Code mode is hidden: offered ${searchOff ? "direct" : "deferred"}.`;
  if (exposure === "deferred" && searchOff) return "Tool search is hidden: offered direct.";
  return "";
};

/**
 * An Exposure select that saves at once (pageScript.ts): a built-in tool's (`tool`), or one of t3's (`t3`: a tool's
 * name, or "" for the card's default). `inherit` is the label of the empty option that clears the tool's own.
 */
const toolExposureSelect = (input: {
  readonly tool: string;
  readonly t3?: true;
  readonly current: string;
  readonly allowed: ReadonlyArray<Exposure>;
  readonly inherit?: string;
  readonly label: string;
}): string => {
  const options: Array<readonly [string, string]> = [
    ...(input.inherit === undefined ? [] : [["", input.inherit] as const]),
    ...input.allowed.map((value) => [value, value] as const),
  ];
  return `<select class="sel-sm" data-tool-exposure="${escapeHtml(input.tool)}"${input.t3 === true ? " data-t3" : ""} aria-label="${escapeHtml(input.label)}">${options
    .map(
      ([value, text]) =>
        `<option value="${escapeHtml(value)}"${value === input.current ? " selected" : ""}${value === "" ? "" : ` title="${escapeHtml(EXPOSURE_WORDS[value as Exposure])}"`}>${escapeHtml(text)}</option>`,
    )
    .join("")}</select>`;
};

const toolRow = (name: string, exposure: Exposure, allowed: ReadonlyArray<Exposure>, tools: ResolvedTools): string => {
  const note = fallbackNote(exposure, tools);
  return `<tr><td class="tool" data-label="Tool"><code>${escapeHtml(name)}</code></td><td class="exp" data-label="Exposure"><div>${toolExposureSelect({ tool: name, current: exposure, allowed, label: `${name} exposure` })}</div><span class="src" data-tool-fallback="${escapeHtml(name)}"${note === "" ? " hidden" : ""}>${escapeHtml(note)}</span></td></tr>`;
};

/** One extension with tools: its tools' Exposures (each saved at once), and its settings (saved with Save). */
const toolsRow = (resolved: ResolvedHarness, tools: ResolvedTools, entry: ExtensionEntry): string => {
  const current = resolved.extensions[entry.id];
  const titleId = escapeHtml(`ext-${entry.id}-title`);
  const on = (entry.tools ?? []).some((tool) => tools.tools[tool] !== "hidden");
  const rows = (entry.tools ?? [])
    .map((name) => toolRow(name, tools.tools[name] ?? "hidden", builtinTool(name)?.exposures ?? [], tools))
    .join("");
  const fields = extensionFields(entry, current, {
    enabled: on,
    toolOn: (tool) => (tools.tools[tool] ?? "hidden") !== "hidden",
  });
  const offText =
    fields.hasVisible && fields.advanced.length > 0
      ? "these settings do nothing, and its Advanced settings stay hidden, until a tool is offered."
      : fields.hasVisible
        ? "these settings do nothing until a tool is offered."
        : "its Advanced settings show once a tool is offered.";
  const offNote =
    fields.shown.length + fields.advanced.length === 0
      ? ""
      : `<p class="desc off-note" data-off-note${on ? " hidden" : ""}>Every tool is hidden, so the extension is off: ${offText}</p>`;
  const save = `${offNote}${fields.shown.length + fields.advanced.length === 0 ? "" : extensionSettings(entry, fields.shown, fields.advanced, !on, fields.shownVisible)}`;
  return `<form class="row" data-extension="${escapeHtml(entry.id)}" aria-labelledby="${titleId}" novalidate><div><div class="row-title"><h3 id="${titleId}">${escapeHtml(entry.title)}</h3><span class="ident">${escapeHtml(entry.id)}</span></div>
<p class="desc">${escapeHtml(entry.description)}</p></div><div class="row-control"><span class="pill${on ? " pill-ok" : ""}" data-extension-pill${on ? "" : ' title="Every tool hidden"'}>${on ? "On" : "Off"}</span></div>
<div class="row-extra"><div class="table-wrap tools-wide"><table class="stacked tools-table"><thead><tr><th scope="col">Tool</th><th scope="col">Exposure</th></tr></thead><tbody>${rows}</tbody></table></div>${save}</div></form>`;
};

const PRESET_WORDS: Readonly<Record<OfferedPreset, string>> = {
  core: "built-in and t3 tools direct, Settings server's tools deferred",
  "codemode-only":
    "every tool deferred, for code mode and tool search (t3's tools it asks for in every request stay direct unless you set them)",
  everything: "every tool direct, Settings server's included",
};

const toolsSection = (resolved: ResolvedHarness, t3: string): string => {
  const tools = resolvedToolsOf(resolved);
  const presets = (Object.keys(OFFERED_PRESETS) as Array<OfferedPreset>)
    .map(
      (preset) =>
        `<button type="button" class="btn btn-sm" data-tools-preset="${preset}" title="${escapeHtml(PRESET_WORDS[preset])}">${escapeHtml(preset)}</button>`,
    )
    .join("");
  return `<section id="tools" aria-labelledby="tools-title">
<div class="section-head"><h1 id="tools-title">${icon("extensions")}Tools</h1><div class="presets" role="group" aria-label="Presets"><span>Preset</span>${presets}</div></div>
<p class="section-desc">How each Pi Durable tool reaches the model: <strong>direct</strong> (in every request), <strong>deferred</strong> (loaded by tool_search; scripts call it any time), <strong>codemode</strong> (code mode's scripts only) or <strong>hidden</strong>. An extension runs while any of its tools is not hidden: hiding codemode turns code mode off, hiding web_search turns searching off. Third-party MCP servers are configured in T3 Code's <strong>Settings → Tools</strong>.</p>
<div class="stack"><div class="group">${EXTENSIONS.filter((entry) => entry.tools !== undefined)
    .map((entry) => toolsRow(resolved, tools, entry))
    .join("\n")}</div>
${t3}</div>
</section>`;
};

// ── t3's own tools ───────────────────────────────────────────────────────────────────────────────────────────────

/** The t3-code card: t3's tools as a Session last listed them, each with its Exposure; always on. */
const t3Card = (resolved: ResolvedHarness, listing: T3ToolListing | undefined): string => {
  const { t3 } = resolvedToolsOf(resolved);
  const rows = (listing?.tools ?? [])
    .map((tool) => {
      const own = ownEntry(t3.tools, tool.name);
      const inherited = tool.asksForDirect ? "direct" : t3.exposure;
      const inherit = tool.asksForDirect ? "t3 asks: direct" : `Default (${t3.exposure})`;
      const exposure = own ?? inherited;
      const note = [
        T3_DIRECT_ONLY.has(tool.name) ? "Waits: never code mode only." : "",
        fallbackNote(exposure, resolvedToolsOf(resolved)),
      ]
        .filter((text) => text !== "")
        .join(" ");
      return `<tr><td class="tool" data-label="Tool"><code>${escapeHtml(tool.name)}</code>${tool.description === undefined ? "" : `<span class="src">${escapeHtml(tool.description)}</span>`}</td><td class="cls" data-label="Class"><div><span class="tag tag-${tool.readOnly ? "read" : "write"}">${tool.readOnly ? "read" : "write"}</span></div></td><td class="exp" data-label="Exposure"><div>${toolExposureSelect(
        {
          tool: tool.name,
          t3: true,
          current: own ?? "",
          allowed: t3Exposures(tool.name),
          inherit,
          label: `${tool.name} exposure`,
        },
      )}</div><span class="src" data-t3-note="${escapeHtml(tool.name)}"${T3_DIRECT_ONLY.has(tool.name) ? ' data-t3-direct-only="1"' : ""}${tool.asksForDirect ? ' data-t3-asks-direct="1"' : ""}${note === "" ? " hidden" : ""}>${escapeHtml(note)}</span></td></tr>`;
    })
    .join("");
  const reads = (listing?.tools ?? []).filter((tool) => tool.readOnly).length;
  const table =
    listing === undefined
      ? `<p class="empty-tools">Not listed yet: t3 lists its tools for each thread, and a thread's next turn lists them here.</p>`
      : `<details class="tools"><summary>${icon("chevron")}Tools <span>${plural(listing.tools.length, "tool", "tools")}: ${reads} read, ${listing.tools.length - reads} write</span></summary>
<div class="table-wrap"><table class="stacked tools-table"><thead><tr><th scope="col">Tool</th><th scope="col">Class</th><th scope="col">Exposure</th></tr></thead><tbody>${rows}</tbody></table></div></details>${
          listing.left.length === 0
            ? ""
            : `<p class="empty-tools">Not offered to Durable agents (ADR-0022): ${listing.left.map((name) => `<code>${escapeHtml(name)}</code>`).join(", ")}.</p>`
        }`;
  const listed =
    listing === undefined
      ? "Not listed yet"
      : listing.listedAt === 0
        ? "From a thread, before this card existed"
        : `${time(listing.listedAt)}, from a thread`;
  return `<article class="group server" aria-labelledby="mcp-t3-code">
<div class="server-head"><div><div class="server-name"><h3 id="mcp-t3-code">${T3_SERVER}</h3><span class="tag">T3 Code</span></div><p class="desc">t3's own tools (ADR-0022). t3 decides which tools a thread has, and may ask for one in every request; the Exposures are yours.</p></div>
<span class="state" title="Always on">${icon("lock")}Always on</span>
<dl class="facts"><div><dt>Last listed</dt><dd>${listed}</dd></div></dl></div>
<div class="server-actions"><label class="exposure">Default exposure ${toolExposureSelect({ tool: "", t3: true, current: t3.exposure, allowed: EXPOSURES, label: "t3-code default exposure" })}</label></div>
${table}</article>`;
};

// ── Environment ──────────────────────────────────────────────────────────────────────────────────────────────────

const dollars = (amount: number, digits: number) => `$${amount.toFixed(digits)}`;

const gib = (mib: number) => `${Number((mib / 1024).toFixed(2))} GiB`;

/** The settings of a custom size's resources (SPI-1365): the script prices the custom row from them as they are typed. */
const CUSTOM_RESOURCE_KEYS: ReadonlyArray<string> = ["customVcpu", "customMemoryMib", "customDiskMb"];

/** A row of an Environment sub-card: its settings in order, under its title and description (trusted HTML). */
interface EnvironmentRow {
  readonly id: string;
  readonly title: string;
  readonly desc: string;
  readonly keys: ReadonlyArray<EnvironmentKey>;
}

/** One of the 4 independent Environment sub-cards (#365). */
export type EnvironmentCardId = "compute" | "variables" | "setup" | "lifecycle";

interface EnvironmentCardSpec {
  readonly id: EnvironmentCardId;
  readonly title: string;
  readonly desc: string;
  readonly rebuildNote?: true;
  readonly rows: ReadonlyArray<EnvironmentRow>;
  /** List or file settings rendered as full-width rows (each joined by any settings whose `row` names it). */
  readonly listKeys: ReadonlyArray<{
    readonly key: EnvironmentKey;
    readonly rebuildNote?: true;
    readonly omitTitle?: true;
  }>;
}

const ENVIRONMENT_CARD_SPECS: ReadonlyArray<EnvironmentCardSpec> = [
  {
    id: "compute",
    title: "Compute & Container",
    desc: "Container size, custom resources, concurrent budget, and Container preview ports.",
    rows: [
      {
        id: "compute-resources",
        title: "Size & budget",
        desc: "The vCPU, memory, and disk each Container starts with, and how many may run at once.",
        keys: ["containerSize", "customVcpu", "customMemoryMib", "customDiskMb", "containerBudget"],
      },
      {
        id: "previews",
        title: "Previews",
        desc: "Which Container ports a preview browser can open: by default, any but t3flare's own.",
        keys: CONTAINER_PREVIEW_SETTING_KEYS,
      },
    ],
    listKeys: [],
  },
  {
    id: "variables",
    title: "Variables & Secrets",
    desc: "Variables injected into every command, Terminal, CLI agent, and Base build. Secret values are stored sealed; untouched secrets stay preserved when editing other entries.",
    rebuildNote: true,
    rows: [],
    listKeys: [{ key: "variables", omitTitle: true }],
  },
  {
    id: "setup",
    title: "Image & Container Setup",
    desc: "Image setup, Global mise config, Container setup, and dotfiles.",
    rows: [
      {
        id: "dotfiles",
        title: "Dotfiles",
        desc: "Whether your own config in ~ (/root), from your Image setup or Container setup, reaches Terminals and CLI agents.",
        keys: DOTFILES_SETTING_KEYS,
      },
    ],
    listKeys: [
      { key: "imageSetup", rebuildNote: true },
      { key: "globalMiseConfig", rebuildNote: true },
      { key: "containerSetup" },
    ],
  },
  {
    id: "lifecycle",
    title: "Lifecycle & Limits",
    desc: "Idle timeouts, Terminal holds, Turn limit, Park after, Grace, history kept, and command time limits.",
    rows: [
      {
        id: "container-idle",
        title: "Container idle & Terminal holds",
        desc: "How long a Container stays up while idle or held open by Terminals and Container previews.",
        keys: ["containerIdleMinutes", "terminalBusyHoldMinutes", "terminalPromptHoldMinutes"],
      },
      {
        id: "agents",
        title: "Agents",
        desc: "How long an agent's turn may run, and how long a CLI agent's card waits before its turn parks.",
        keys: AGENT_SETTING_KEYS,
      },
      {
        id: "lifecycle",
        title: "Sleep and wake",
        desc: "How long the Environment waits idle before it sleeps, and what wakes it while it sleeps.",
        keys: LIFECYCLE_SETTING_KEYS,
      },
      {
        id: "history",
        title: "Grace & history",
        desc: "How long unreferenced Workspaces, Tombstones, usage records, and Pi and Claude Code sessions are kept.",
        keys: [...SWEEP_SETTING_KEYS, ...RETENTION_SETTING_KEYS],
      },
      {
        id: "commands",
        title: "Commands & git",
        desc: "How long a Container command, clone, checkpoint, or Container start wait may run.",
        keys: [...COMMAND_SETTING_KEYS, "cloneMinutes", "checkpointMinutes"],
      },
      {
        id: "text-generation",
        title: "Text generation",
        desc: "How long a model may take to write a title, a commit message, a pull request or a branch name.",
        keys: OUTSIDE_REQUEST_SETTING_KEYS,
      },
      {
        id: "skills",
        title: "Repo skills",
        desc: "How many of a repository's skills its agents are offered.",
        keys: SKILLS_SETTING_KEYS,
      },
    ],
    listKeys: [],
  },
];

const ENVIRONMENT_ENTRIES = Object.entries(
  ENVIRONMENT_SETTINGS as Readonly<Record<string, EnvironmentSettingEntry>>,
) as ReadonlyArray<readonly [EnvironmentKey, EnvironmentSettingEntry]>;

const joiningKeysOf = (rowKey: EnvironmentKey): ReadonlyArray<EnvironmentKey> =>
  ENVIRONMENT_ENTRIES.filter(([, setting]) => setting.row === rowKey).map(([key]) => key);

const keysOfCard = (card: EnvironmentCardSpec): ReadonlyArray<EnvironmentKey> => [
  ...card.listKeys.flatMap(({ key }) => [key, ...joiningKeysOf(key)]),
  ...card.rows.flatMap((row) => row.keys),
];

/** Every `ENVIRONMENT_SETTINGS` key owned by each of the 4 Environment sub-cards (disjoint, exhaustive). */
export const ENVIRONMENT_CARD_KEYS: Readonly<Record<EnvironmentCardId, ReadonlyArray<EnvironmentKey>>> =
  Object.fromEntries(ENVIRONMENT_CARD_SPECS.map((card) => [card.id, keysOfCard(card)])) as Readonly<
    Record<EnvironmentCardId, ReadonlyArray<EnvironmentKey>>
  >;

/**
 * An Environment setting's field. A contextual one (ADR-0049 §6) carries its condition for the script, which shows it
 * while the condition holds as the inputs change; while it does not, the field is hidden and disabled, so a save never
 * sends it and its stored value stays.
 */
const contextualField = (
  key: string,
  setting: EnvironmentSettingEntry,
  values: Readonly<Record<string, unknown>>,
  note?: FieldNote,
): string => {
  const disclosure = setting.disclosure;
  const resource = CUSTOM_RESOURCE_KEYS.includes(key) ? " data-custom-resource" : "";
  if (typeof disclosure === "string") {
    const drawn = field("environment", key, setting, values[key], false, note);
    return resource === "" ? drawn : drawn.replace('<div class="field">', `<div class="field"${resource}>`);
  }
  const condition = disclosure.contextual;
  const holds = conditionHolds(condition, values);
  const when =
    "equals" in condition
      ? ` data-shown-when="${escapeHtml(condition.settings.join(" "))}" data-shown-equals="${escapeHtml(condition.equals)}"`
      : "filled" in condition
        ? ` data-shown-when="${escapeHtml(condition.filled)}" data-shown-filled`
        : "";
  return field("environment", key, setting, values[key], !holds, note).replace(
    /^<(div|fieldset) class="field"/,
    (_, tag: string) => `<${tag} class="field"${resource}${when}${holds ? "" : " hidden"}`,
  );
};

/**
 * A section's Advanced settings (ADR-0049 §6), collapsed: `count` settings in `body`. The script opens it when a field
 * inside it is invalid at a save, so the browser can show where.
 */
const advancedSettings = (id: string, count: number, body: string, of: string, hidden = false): string =>
  count === 0
    ? ""
    : `<details class="advanced" data-advanced data-requires-on id="${escapeHtml(id)}-advanced"${hidden ? " hidden" : ""}><summary>${icon("chevron")}Advanced <span>· ${plural(count, "setting", "settings")}</span><span class="sr"> of ${escapeHtml(of)}</span></summary><div class="advanced-body">${body}</div></details>`;

const containers = (count: number) => `${count} ${count === 1 ? "Container" : "Containers"}`;

/** The budget column's head: its Containers', or no budget's while it is off (0, SPI-1386). */
const budgetHead = (budget: number) => (budget === 0 ? NO_BUDGET_HEAD : `${containers(budget)}, an hour`);

/** The worst case for the settings as they stand; the page's script rewrites it as the size or budget inputs change. */
const costNow = (costs: ContainerCostTable, size: string): string => {
  const row = costs.rows.find((entry) => entry.size === size);
  if (row === undefined) return "";
  return costs.budget === 0
    ? noBudgetNow(dollars(row.perContainerHour, 3), row.size)
    : `With these settings, at most ${dollars(row.budgetHour, 2)} an hour: ${containers(costs.budget)} of ${row.size}, every vCPU busy.`;
};

/**
 * Each size's resources and worst-case hour, one Container and the budget's. Each row carries its one-Container hour, so
 * the page's script recomputes the budget column, the current row and the summary as the inputs change.
 */
/** The custom row's unit prices an hour, so the script prices its unsaved vCPU, memory and disk as they are typed. */
const CUSTOM_PRICES = ` data-vcpu-hour="${CONTAINER_PRICES.vcpuSecond * 3600}" data-gib-hour="${CONTAINER_PRICES.memoryGibSecond * 3600}" data-gb-hour="${CONTAINER_PRICES.diskGbSecond * 3600}"`;

const costTable = (costs: ContainerCostTable, size: string): string => {
  const rows = costs.rows
    .map(
      (row) =>
        `<tr data-size="${escapeHtml(row.size)}" data-per-hour="${Number(row.perContainerHour.toFixed(6))}"${row.size === size ? ' aria-current="true"' : ""}${row.size === CUSTOM_SIZE ? CUSTOM_PRICES : ""}><td data-label="Size"><div><code>${escapeHtml(row.size)}</code>${row.default ? ' <span class="tag">default</span>' : ""}</div></td><td data-label="vCPU"><div data-resource="vcpu">${row.resources.vcpu}</div></td><td data-label="Memory"><div data-resource="memory">${gib(row.resources.memoryMib)}</div></td><td data-label="Disk"><div data-resource="disk">${row.resources.diskMb / 1000} GB</div></td><td data-label="One Container, an hour"><div data-container-hour>${dollars(row.perContainerHour, 3)}</div></td><td data-label="${budgetHead(costs.budget)}" data-budget-cell><div data-budget-hour>${costs.budget === 0 ? NO_BUDGET_CELL : dollars(row.budgetHour, 2)}</div></td></tr>`,
    )
    .join("");
  return `<div class="table-wrap"><table class="stacked"><thead><tr><th scope="col">Size</th><th scope="col">vCPU</th><th scope="col">Memory</th><th scope="col">Disk</th><th scope="col">One Container, an hour</th><th scope="col" data-budget-head>${budgetHead(costs.budget)}</th></tr></thead><tbody>${rows}</tbody></table></div>`;
};

const REBUILD_TAG = `<span class="tag">Triggers Base rebuild</span>`;

/**
 * The Environment settings (ADR-0032, #365): 4 independent sub-card forms rendered from `ENVIRONMENT_SETTINGS`, each
 * posting only its own keys with its own Save and Discard bar, plus running Containers and each size's cost.
 */
const environmentSection = (
  environment: ResolvedEnvironment,
  costs: ContainerCostTable,
  running: PageInput["running"],
  test: TestBlockInput,
): string => {
  const values: Readonly<Record<string, unknown>> = { ...environment };
  const entryOf: Readonly<Record<string, EnvironmentSettingEntry>> = ENVIRONMENT_SETTINGS;
  // The budget states its consequence once, under its own description, where the script rewrites it as the input changes.
  const noteFor = (key: string): FieldNote | undefined =>
    key === "containerBudget" ? { text: budgetNote(environment.containerBudget), data: "budget-note" } : undefined;
  // Disclosure (ADR-0049 §6): a visible setting in its row, a contextual one in its row while its condition holds (the
  // script follows the inputs it names; while it does not hold, the field is hidden and disabled, so it is never sent and
  // its stored value stays), an Advanced one in the same row under the card's Advanced.
  const advanced = (key: EnvironmentKey) => entryOf[key]!.disclosure === "advanced";
  const draw = (key: EnvironmentKey) => contextualField(key, entryOf[key]!, values, noteFor(key));

  const rowIn = (row: EnvironmentRow, inAdvanced: boolean): string => {
    const keys = row.keys.filter((key) => advanced(key) === inAdvanced);
    if (keys.length === 0) return "";
    const described = inAdvanced || keys.length === row.keys.length;
    const id = `environment-${inAdvanced ? "advanced-" : ""}${row.id}`;
    const desc = described ? `<p class="desc" id="${id}-desc">${row.desc}</p>` : "";
    return `<div class="row"><div><div class="row-title"><h3 id="${id}-title">${row.title}</h3></div>${desc}</div><div class="row-extra"><div class="fields" role="group" aria-labelledby="${id}-title"${described ? ` aria-describedby="${id}-desc"` : ""}>${keys.map(draw).join("")}</div></div></div>`;
  };

  const renderCard = (card: EnvironmentCardSpec): string => {
    const titleId = `environment-card-${card.id}-title`;
    const headTag = card.rebuildNote === true ? REBUILD_TAG : "";
    const head = `<div class="row card-head"><div><div class="row-title"><h2 id="${titleId}">${escapeHtml(card.title)}</h2>${headTag}</div><p class="desc">${escapeHtml(card.desc)}</p></div></div>`;

    const listRows = card.listKeys.map(({ key, rebuildNote, omitTitle }) => {
      const setting = entryOf[key]!;
      const joined = joiningKeysOf(key)
        .filter((joinedKey) => !advanced(joinedKey))
        .map(draw);
      // The Image setup's Test (SPI-1334) spans its row, under its text area: it tests the text in the box, unsaved.
      const beside = key === "imageSetup" ? testBuildBlock(test) : "";
      const rowHead =
        omitTitle === true
          ? ""
          : `<div class="row-title"><h3>${escapeHtml(setting.title)}</h3>${rebuildNote === true ? REBUILD_TAG : ""}</div>`;
      return `<div class="row">${rowHead}<div class="row-extra"><div class="fields list">${field("environment", key, setting, values[key])}</div>${joined.length === 0 ? "" : `<div class="fields joined">${joined.join("")}</div>`}${beside}</div></div>`;
    });

    const visibleRows = card.rows.map((row) => rowIn(row, false)).join("");
    const advancedListRows = card.listKeys.flatMap(({ key }) => {
      const setting = entryOf[key]!;
      const joined = joiningKeysOf(key)
        .filter((joinedKey) => advanced(joinedKey))
        .map(draw);
      return joined.length === 0
        ? []
        : [
            `<div class="row"><div><div class="row-title"><h3 id="environment-advanced-${key}-title">${escapeHtml(setting.title)}</h3></div></div><div class="row-extra"><div class="fields" role="group" aria-labelledby="environment-advanced-${key}-title">${joined.join("")}</div></div></div>`,
          ];
    });
    const advancedGroupRows = card.rows.map((row) => rowIn(row, true)).join("");
    const advancedCount = ENVIRONMENT_CARD_KEYS[card.id].filter(advanced).length;
    const advancedBlock = advancedSettings(
      `environment-${card.id}`,
      advancedCount,
      `${advancedListRows.join("")}${advancedGroupRows}`,
      card.title,
    );

    // Order within each card: list/file rows first on Image & Startup Setup (so Image setup comes right after its card
    // header, before Dotfiles), and regular rows on cards without list rows.
    const body =
      card.id === "setup"
        ? `${listRows.join("")}${visibleRows}${advancedBlock}`
        : `${visibleRows}${listRows.join("")}${advancedBlock}`;

    const foot = `<div class="card-foot"><span class="save-note" data-save-note aria-live="polite"></span><div class="card-foot-actions"><button type="button" class="btn btn-ghost btn-sm" data-discard disabled>Discard</button><button type="submit" class="btn btn-sm" data-save disabled>Save</button></div></div>`;
    return `<form class="group" data-environment data-environment-card="${card.id}" id="environment-card-${card.id}" aria-labelledby="${titleId}" novalidate>${head}${body}${foot}</form>`;
  };

  return `<section id="environment" aria-labelledby="environment-title">
<div class="section-head"><h1 id="environment-title">${icon("container")}Environment</h1><span class="chip">Revision <strong data-environment-revision>${environment.revision}</strong></span></div>
<p class="section-desc">What every Workspace's Container gets, how long its commands may run, its Terminals and previews, and what t3flare keeps and for how long. Each card saves independently; a change applies at each Workspace's next Container start unless its setting says otherwise, a running Container keeps what it started with, and a lower budget stops none.</p>
<div class="stack env-cards">${ENVIRONMENT_CARD_SPECS.map(renderCard).join("\n")}</div>
<dl class="group kv"><div><dt>Running now</dt><dd>${
    running === null || running === undefined
      ? "unknown"
      : `${running.count}<span data-running-budget>${environment.containerBudget === 0 ? " running, no budget" : ` of ${environment.containerBudget}`}</span>${running.holders.length === 0 ? "" : `: ${running.holders.map((holder) => `<code>${escapeHtml(holder)}</code>`).join(", ")}`}`
  }</dd></div></dl>
<h3 class="sub-head">Cost at worst</h3>
<p class="section-desc">Cloudflare's Workers Paid list prices, every vCPU busy the whole hour. Memory and disk are billed while a Container runs, CPU only while it works, so a real hour costs less.</p>
<p class="section-desc" data-cost-now aria-live="polite">${escapeHtml(costNow(costs, environment.containerSize))}</p>
<div class="group">${costTable(costs, environment.containerSize)}</div>
</section>`;
};

// ── MCP servers ─────────────────────────────────────────────────────────────────────────────────────────────────

/** One server of the panel's MCP section (panel.ts `mcpOverview`). */
export interface McpRow {
  readonly name: string;
  readonly setting: {
    readonly kind: string;
    readonly enabled: boolean;
    readonly exposure: string;
    readonly url?: string;
    readonly auth?: { readonly kind: string; readonly header?: string };
    /** The Settings server's writes switch (plan D2). */
    readonly writes?: boolean;
    /** The Settings server's agent elicitation mode (`model`, `browser`, `native`). */
    readonly elicitationMode?: ElicitationMode;
    /** The Settings server's limits as set (SPI-1322); the card shows each resolved. */
    readonly limits?: Readonly<Record<string, number>>;
  };
  readonly oauth?: { readonly signedIn: boolean };
  /** A header sign-in's value: whether it is set, when, and its fingerprint (never the value). */
  readonly secret?: { readonly set: boolean; readonly setAt: number | null; readonly fingerprint: string | null };
  readonly status: string;
  readonly listedAt: number | null;
  readonly error: string | null;
  readonly tools: ReadonlyArray<{
    readonly name: string;
    readonly upstream: string;
    readonly class: string;
    readonly hinted: string;
    readonly exposure: string;
  }>;
  /** The owner's overrides, by upstream name. */
  readonly overrides?: Readonly<Record<string, string>>;
  /** The owner's per-tool Exposure, by upstream name; a tool without one follows its server's. */
  readonly toolExposure?: Readonly<Record<string, string>>;
  /** A cut list ends with an entry whose `more` counts the tools past it. */
  readonly refused: ReadonlyArray<{ readonly tool: string; readonly reason: string; readonly more?: number }>;
}

/**
 * A select that saves an Exposure through the panel's JSON API (pageScript.ts).
 */
const exposureSelect = (row: McpRow, current: string, tool?: string): string => {
  const options: Array<readonly [string, string]> = [
    ...(tool === undefined ? [] : [["", `Server's (${row.setting.exposure})`] as const]),
    ...EXPOSURES.map((value) => [value, value] as const),
    ...(current === "" || (EXPOSURES as ReadonlyArray<string>).includes(current) ? [] : [[current, current] as const]),
  ];
  const label = tool === undefined ? `${row.name} exposure` : `${tool} exposure`;
  return `<select class="sel-sm" data-mcp-exposure="${escapeHtml(row.name)}"${tool === undefined ? "" : ` data-tool="${escapeHtml(tool)}"`} aria-label="${escapeHtml(label)}">${options
    .map(
      ([value, text]) =>
        `<option value="${escapeHtml(value)}"${value === current ? " selected" : ""}>${escapeHtml(text)}</option>`,
    )
    .join("")}</select>`;
};

/** The server's state as one pill: off, listed, failing, or not listed yet. */
const statusPill = (row: McpRow): string => {
  if (!row.setting.enabled) return '<span class="pill" data-server-status-pill>Disabled</span>';
  if (row.setting.kind === "settings")
    return row.setting.writes === false
      ? '<span class="pill pill-ok" data-server-status-pill>Read-only</span>'
      : '<span class="pill pill-ok" data-server-status-pill>Read-write</span>';
  if (row.status === "ok") return '<span class="pill pill-ok" data-server-status-pill>Connected</span>';
  if (row.status === "failed") return '<span class="pill pill-err" data-server-status-pill>Error</span>';
  if (row.status === "never") return '<span class="pill" data-server-status-pill>Not listed yet</span>';
  return `<span class="pill" data-server-status-pill>${escapeHtml(row.status)}</span>`;
};

const toolsTable = (row: McpRow): string => {
  if (row.tools.length === 0) return `<p class="empty-tools">This server offers no tools.</p>`;
  const reads = row.tools.filter((tool) => tool.class === "read").length;
  const rows = row.tools
    .map(
      (tool) =>
        `<tr><td class="tool" data-label="Tool"><code>${escapeHtml(tool.upstream)}</code></td><td class="cls" data-label="Class"><div><span class="tag tag-${tool.class === "read" ? "read" : "write"}">${escapeHtml(tool.class)}</span><span class="src">Fixed</span></div></td><td class="exp" data-label="Exposure"><div>${exposureSelect(row, ownEntry(row.toolExposure, tool.upstream) ?? "", tool.upstream)}</div></td></tr>`,
    )
    .join("");
  return `<details class="tools"><summary>${icon("chevron")}Tools <span>${plural(row.tools.length, "tool", "tools")}: ${reads} read, ${row.tools.length - reads} write</span></summary>
<div class="table-wrap"><table class="stacked tools-table"><thead><tr><th scope="col">Tool</th><th scope="col">Class</th><th scope="col">Exposure</th></tr></thead><tbody>${rows}</tbody></table></div></details>`;
};

/** The Settings server's tag on its card; a Direct server, the owner's own, has none (SPI-1160). */
const kindTag = (kind: string): string => (kind === "settings" ? `<span class="tag">Settings server</span>` : "");

/**
 * The Settings server's access switch (plan D2): one three-way control, off, read-only and read-write, for both doors.
 * Three buttons through the panel's JSON API, the current one pressed.
 */
const settingsAccess = (row: McpRow): string => {
  const current = !row.setting.enabled ? "off" : row.setting.writes === false ? "read" : "write";
  const choices = [
    ["off", "Off", { op: "server", server: row.name, enabled: false }],
    ["read", "Read-only", { op: "server", server: row.name, enabled: true, writes: false }],
    ["write", "Read-write", { op: "server", server: row.name, enabled: true, writes: true }],
  ] as const;
  return `<div class="server-access" role="group" aria-label="${escapeHtml(row.name)} access">${choices
    .map(
      ([value, label, change]) =>
        `<button type="button" class="btn btn-sm${value === current ? " btn-primary" : ""}" aria-pressed="${value === current}" data-access-value="${value}" data-mcp="${escapeHtml(JSON.stringify(change))}">${label}</button>`,
    )
    .join("")}</div>`;
};

/** The Settings server's limits in the groups the form shows them in: three mechanisms, each under its legend. */
export const LIMIT_GROUPS: ReadonlyArray<readonly [string, ReadonlyArray<SettingsServerLimitKey>]> = [
  ["Strikes and repeats", ["strikes", "strikeWindowMinutes", "strikeLockMinutes", "declinedRepeatMinutes"]],
  ["Per hour", ["appliedPerHour", "askedPerHour", "readsPerHour", "networkReadsPerHour"]],
  ["Waiting at once", ["openPerThread", "openPerOwner"]],
];

/** The Settings server's limits, every one Advanced (ADR-0049 §6): its card's Advanced holds them. */
const SETTINGS_SERVER_LIMIT_COUNT = LIMIT_GROUPS.reduce((count, [, keys]) => count + keys.length, 0);

/**
 * The Settings server's limits (SPI-1322): a form of its ten limits, each at its value now, saved as one change to its
 * entry through the panel's JSON API (pageScript.ts `form[data-mcp-limits]`). The consequence of raising them is said
 * once, in its description.
 */
const settingsLimits = (row: McpRow): string => {
  const limits = resolveSettingsServerLimits(row.setting.limits);
  const id = escapeHtml(`srv-${row.name}-limits`);
  const groups = LIMIT_GROUPS.map(([legend, keys]) => {
    const fields = keys.map((key) => {
      const setting = SETTINGS_SERVER_LIMITS[key];
      const { maximum } = setting.schema;
      // The range beside each description, from the schema the API checks against: 1 to its maximum, or off, which its
      // description says and its empty field shows (SPI-1386).
      const ranged = {
        ...setting,
        description: `${setting.description} 1 to ${maximum.toLocaleString("en-US")}.`,
      };
      return field(`${row.name}-limits`, key, ranged, limits[key]);
    });
    return `<fieldset class="limit-group"><legend>${escapeHtml(legend)}</legend><div class="fields">${fields.join("")}</div></fieldset>`;
  }).join("");
  return `<details class="tools" data-server-limits id="${id}"><summary>${icon("chevron")}Advanced <span>· ${plural(SETTINGS_SERVER_LIMIT_COUNT, "setting", "settings")}: how often a caller may ask, change and read</span></summary>
<form class="server-limits" data-mcp-limits="${escapeHtml(row.name)}" aria-label="Settings server limits" novalidate><p class="desc">Each caller, an agent's thread or an Owner client's identity, is held to these from its next request. An agent's change to them is asked, in either direction.</p><p class="desc limits-note">${escapeHtml(SETTINGS_SERVER_LIMITS_NOTE)}</p>${groups}<div class="save"><span class="save-note" data-save-note aria-live="polite"></span><button type="submit" class="btn btn-sm" data-save disabled>Save</button></div></form></details>`;
};

/** The Owner clients as the Settings server's card shows them (ADR-0035's 2026-11-15 refinement). */
export interface OwnerClientsView {
  /** The Owner-client endpoint's URL, when it is deployed. */
  readonly endpoint?: string;
  readonly clients: ReadonlyArray<OwnerClientEntry>;
  /** The panel's own Access `sub` (empty for the service token): its clients read as "you". */
  readonly viewer: string;
}

/** What each Elicitation mode means for the owner (plan D12), beside the mode select. */
const MODE_MEANINGS: Readonly<Record<OwnerMode, string>> = {
  browser:
    "the client sends you to the Change page (a link it opens, or one in its answer); you approve there. Works with every client.",
  native:
    "the client shows its own Accept / Decline form, and Accept applies the change. A client that declares no form gets the page instead.",
  model:
    "the client's agent gets a requestId, asks you in the chat and answers with resume. Only for a client whose agent you trust to relay your answer.",
};

/** Who a client's key names: you, the stage's service token, or another Access identity. */
const keyText = (key: string, viewer: string): string =>
  key === "service-token" ? "the service token" : key === viewer ? "you" : `Access identity ${key}`;

/**
 * The Owner clients on the Settings server's card: how to add one (the plain endpoint URL), and each client seen, with
 * its mode (set here alone; it applies at the client's next request) and Remove. Names are the clients' own labels.
 */
const ownerClientsBlock = (view: OwnerClientsView): string => {
  const add =
    view.endpoint === undefined
      ? `<p class="empty-tools">The Owner-client endpoint is not deployed on this Environment.</p>`
      : `<p class="desc">To add an Owner client (Claude Code, pi, Cursor, Codex, OpenCode), give it <code>${escapeHtml(view.endpoint)}</code> as a remote MCP server over streamable HTTP and sign in with Access when it asks. Use the URL as it is: no query. The client appears here at its first request, in browser; pick its mode below.</p>`;
  const meanings = `<ul class="desc">${OWNER_MODES.map((mode) => `<li><strong>${mode}</strong>: ${escapeHtml(MODE_MEANINGS[mode])}</li>`).join("")}</ul>
<p class="desc">A mode applies from the client's next request; a change it already asked keeps the mode it was asked in. The client must reconnect after a change to or from <strong>model</strong>: it learns of <code>resume</code> once, when it connects. A change that needs a secret or a skills install is approved on its page in every mode. <code>?elicitation_mode=</code> on the URL still overrides this, for clients that keep a query.</p>`;
  // No endpoint and no client kept: nothing to add and nothing to explain, so the "not deployed" line alone.
  if (view.endpoint === undefined && view.clients.length === 0)
    return `<details class="tools" open data-owner-clients><summary>${icon("chevron")}Owner clients <span>${plural(0, "client", "clients")}</span></summary>\n${add}</details>`;
  const rows = view.clients
    .map((client) => {
      const attrs = `data-client-key="${escapeHtml(client.key)}" data-client-name="${escapeHtml(client.clientName)}"`;
      const label = `${client.clientName} mode`;
      const select = `<select class="sel-sm" data-client-mode ${attrs} aria-label="${visibleHtml(label)}">${OWNER_MODES.map((mode) => `<option value="${mode}"${mode === client.mode ? " selected" : ""}>${mode}</option>`).join("")}</select>`;
      return `<tr><td class="tool" data-label="Client"><code>${visibleHtml(client.clientName)}</code> <span class="src">unverified label</span></td><td data-label="Who"><div>${escapeHtml(keyText(client.key, view.viewer))}</div></td><td data-label="Last seen"><div>${time(client.lastSeen)}</div></td><td class="exp" data-label="Mode"><div>${select}</div></td><td class="actions" data-label="Remove"><div><button type="button" class="btn btn-sm btn-danger" data-client-remove ${attrs} aria-label="${visibleHtml(`Remove ${client.clientName}`)}">${icon("trash")}Remove</button></div></td></tr>`;
    })
    .join("");
  const table =
    view.clients.length === 0
      ? `<p class="empty-tools">No Owner client has called yet.</p>`
      : `<div class="table-wrap"><table class="stacked tools-table"><thead><tr><th scope="col">Client</th><th scope="col">Who</th><th scope="col">Last seen</th><th scope="col">Mode</th><th scope="col"><span class="sr">Remove</span></th></tr></thead><tbody>${rows}</tbody></table></div>`;
  return `<details class="tools" open data-owner-clients><summary>${icon("chevron")}Owner clients <span>${plural(view.clients.length, "client", "clients")}</span></summary>
${add}${meanings}${table}</details>`;
};

const agentElicitationBlock = (row: McpRow): string => {
  const current: ElicitationMode = row.setting.elicitationMode ?? DEFAULT_AGENT_ELICITATION_MODE;
  const select = `<select class="sel-sm" id="agent-elicitation-mode" data-agent-elicitation-mode aria-label="Agent elicitation mode">${ELICITATION_MODES.map(
    (mode) => `<option value="${mode}"${mode === current ? " selected" : ""}>${mode}</option>`,
  ).join("")}</select>`;
  const meanings = `<ul class="desc">${ELICITATION_MODES.map((mode) => `<li><strong>${mode}</strong>: ${escapeHtml(MODE_MEANINGS[mode])}</li>`).join("")}</ul>`;
  return `<div class="row"><div><div class="row-title"><label for="agent-elicitation-mode">Agent elicitation mode</label></div><p class="desc">How asked settings changes from t3flare's agents request your approval. Applies on each agent's next request.</p>${meanings}</div><div>${select}</div></div>`;
};

const settingsServerCard = (row: McpRow, owner?: OwnerClientsView): string => {
  const id = escapeHtml(`srv-${row.name}`);
  const name = escapeHtml(row.name);
  const facts = [["Tools", String(row.tools.length)]]
    .map(([term, value]) => `<div><dt>${term}</dt><dd>${value}</dd></div>`)
    .join("");
  const defaultExposure = `<div class="row"><div><div class="row-title">Default exposure</div><p class="desc">How Pi Durable exposes tools of the Settings server that have no per-tool exposure below (<strong>hidden</strong> hides the server on both doors).</p></div><div>${exposureSelect(row, row.setting.exposure)}</div></div>`;
  return `<article class="group server" aria-labelledby="${id}">
<div class="server-head"><div><div class="server-name"><h3 id="${id}">${name}</h3>${kindTag(row.setting.kind)}${statusPill(row)}</div><p class="server-url">t3flare's built-in settings MCP server, seeded in T3 Code's Settings → Tools and served in-process at <code>/mcp/up/settings</code>.</p></div>
${settingsAccess(row)}
<dl class="facts">${facts}</dl></div>
${agentElicitationBlock(row)}
${defaultExposure}
${toolsTable(row)}${settingsLimits(row)}${owner !== undefined ? ownerClientsBlock(owner) : ""}</article>`;
};

const redirectUriRow = (value: string, index: number): string => {
  const removeLabel = value === "" ? `Remove redirect URI ${index}` : `Remove redirect URI ${value}`;
  return `<div class="redirect-uri-row" data-redirect-uri-row><textarea rows="1" data-redirect-uri-input aria-label="Redirect URI ${index}" aria-describedby="redirect-uris-policy" placeholder="https://example.com/oauth/callback" autocapitalize="none" spellcheck="false" autocomplete="off">${escapeHtml(value)}</textarea><button type="button" class="btn btn-sm btn-danger" data-redirect-uri-remove aria-label="${escapeHtml(removeLabel)}">${icon("trash")}</button></div>`;
};

const redirectUrisCard = (view: RedirectUrisView): string => {
  const deploying = view.deploy !== null && view.deploy.outcome === null;
  const failedPending = view.deploy?.outcome?.status === "failed" && view.pendingDeploy;
  const pill = deploying
    ? `<span class="pill pill-warn" data-redirect-uris-pill>${view.deploy!.startedAt === null ? "Deploy queued" : "Deploying"}</span>`
    : failedPending
      ? `<span class="pill pill-err" data-redirect-uris-pill>Deploy failed</span>`
      : view.pendingDeploy
        ? `<span class="pill pill-warn" data-redirect-uris-pill>Pending deploy</span>`
        : `<span class="pill pill-ok" data-redirect-uris-pill>Applied</span>`;
  const rows =
    view.uris.length === 0
      ? `<p class="empty-tools">${escapeHtml(REDIRECT_URIS_EMPTY_COPY)}</p>`
      : view.uris.map((uri, i) => redirectUriRow(uri, i + 1)).join("");
  const stateJson = escapeHtml(JSON.stringify(view));
  const defaultsJson = escapeHtml(JSON.stringify(view.defaults));
  const showDeploy = view.canDispatch && !deploying && view.pendingDeploy;
  const deployLabel = failedPending ? "Retry deploy" : "Deploy pending changes";
  const saveLabel = view.canDispatch ? "Save & Deploy" : "Save";
  return `<article class="group" aria-labelledby="redirect-uris-title" data-redirect-uris data-redirect-uri-can-dispatch="${view.canDispatch ? "true" : "false"}" data-redirect-uri-state="${stateJson}" data-redirect-uri-defaults="${defaultsJson}">
<div class="server-head"><div><div class="server-name"><h3 id="redirect-uris-title">Owner-client redirect URIs</h3>${pill}</div><p class="desc">Non-loopback OAuth 2.1 Dynamic Client Registration callbacks allowed by Cloudflare Access on <code>/_t3flare/mcp</code>. Loopback URIs (<code>localhost</code> and <code>127.0.0.1</code>) are always allowed automatically.</p></div></div>
<form data-redirect-uris-form novalidate>
<div class="row redirect-uris-body">
<div class="callout redirect-uris-callout" data-redirect-uris-callout hidden></div>
<p class="desc" id="redirect-uris-policy">Every URI listed here can receive OAuth authorization codes for your Settings server; an <code>https://…/*</code> entry matches every sub-path under that prefix. Custom schemes (such as <code>cursor://…</code>) match exactly.</p>
<div class="redirect-uris" data-redirect-uri-rows>${rows}</div>
<template data-redirect-uri-template>${redirectUriRow("", 0)}</template>
<div class="redirect-uri-actions"><button type="button" class="btn btn-sm" data-redirect-uri-add>${icon("plus")}Add redirect URI</button><button type="button" class="btn btn-ghost btn-sm" data-redirect-uri-reset>Reset to defaults</button></div>
</div>
<div class="card-foot"><span class="save-note" data-redirect-uris-note aria-live="polite"></span><div class="card-foot-actions"><button type="button" class="btn btn-ghost btn-sm" data-redirect-uri-discard disabled>Discard</button><button type="button" class="btn btn-sm${showDeploy ? " btn-primary" : ""}" data-redirect-uri-deploy${showDeploy ? "" : " hidden"}>${deployLabel}</button><button type="submit" class="btn btn-sm" data-redirect-uri-save disabled>${saveLabel}</button></div></div>
</form></article>`;
};

const settingsServerSection = (
  rows: ReadonlyArray<McpRow>,
  owner?: OwnerClientsView,
  redirectUris?: RedirectUrisView,
): string => {
  const settingsRow = rows.find((row) => row.setting.kind === "settings");
  if (settingsRow === undefined && owner === undefined && redirectUris === undefined) return "";
  return `<section id="settings-server" aria-labelledby="settings-server-title">
<div class="section-head"><h1 id="settings-server-title">${icon("server")}Settings server</h1></div>
<p class="section-desc">Controls t3flare's built-in <code>settings</code> MCP server (access, agent elicitation mode, rate limits, and external Owner clients). Manage third-party MCP servers in T3 Code's <strong>Settings → Tools</strong>.</p>
<div class="stack">${settingsRow !== undefined ? settingsServerCard(settingsRow, owner) : ""}${redirectUris !== undefined ? redirectUrisCard(redirectUris) : ""}</div>
</section>`;
};

// ── Skills, Status, Audit ───────────────────────────────────────────────────────────────────────────────────────

/** The Environment skills as the page shows them (panel.ts `skillsOverview`). */
export interface SkillsView {
  readonly skills: ReadonlyArray<{
    readonly name: string;
    readonly description: string;
    readonly agents: SkillAgentScope;
    readonly repo: string;
    readonly path: string;
    readonly ref: string | null;
    readonly commit: string;
    readonly enabled: boolean;
    readonly savedAt: number;
    readonly files: number;
    readonly bytes: number;
  }>;
  readonly totals: {
    readonly count: number;
    readonly enabled: number;
    readonly disabled: number;
    readonly bytes: number;
    readonly disabledBytes: number;
    readonly maxBytes: number;
  };
  readonly unauthenticated: boolean;
}

const skillScopeBadges = (agents: SkillAgentScope): string =>
  agents === "all"
    ? '<span class="tag tag-scope-all">All agents</span>'
    : agents
        .map((agent) => `<span class="tag tag-scope">${escapeHtml(SKILL_AGENT_LABELS[agent] ?? agent)}</span>`)
        .join("");

const scopePicker = (input: {
  readonly legend: string;
  readonly agents: SkillAgentScope;
  readonly hint: string;
  readonly hiddenLegend?: boolean;
}): string => {
  const isAll = input.agents === "all";
  const selected = new Set<string>(isAll ? [] : input.agents);
  const agentChips = SKILL_AGENTS.map(
    (agent) =>
      `<label class="scope-chip"><input type="checkbox" value="${agent}" data-scope-agent="${agent}"${selected.has(agent) ? " checked" : ""}><span>${SKILL_AGENT_LABELS[agent]}</span></label>`,
  ).join("");
  return `<fieldset class="scope-picker" data-scope-picker><legend${input.hiddenLegend === true ? ' class="sr"' : ""}>${escapeHtml(input.legend)}</legend><div class="scope-chips"><label class="scope-chip scope-chip-all"><input type="checkbox" data-scope-all${isAll ? " checked" : ""}><span>All agents</span></label><span class="scope-sep" aria-hidden="true"></span>${agentChips}</div><p class="hint">${escapeHtml(input.hint)}</p><p class="desc scope-err" data-scope-error role="alert" hidden></p></fieldset>`;
};

/** One kept skill: its source at its commit, its agent scope, its switch, and its actions; the script fills its output area. */
const skillRow = (skill: SkillsView["skills"][number]): string => {
  const id = escapeHtml(`skill-${skill.name}`);
  const scopeId = escapeHtml(`skill-scope-${skill.name}`);
  const name = escapeHtml(skill.name);
  const scopeValue = escapeHtml(skill.agents === "all" ? "all" : skill.agents.join(","));
  const where = `${skill.repo}${skill.path === "" ? "" : `/${skill.path}`}`;
  return `<div class="row" data-skill-row="${name}" data-skill-bytes="${skill.bytes}"><div><div class="row-title"><h3 id="${id}">${name}</h3><span class="ident">${escapeHtml(skill.commit.slice(0, 7))}</span><span class="pill" data-skill-disabled-pill${skill.enabled ? " hidden" : ""}>Disabled</span></div>
<p class="desc">${escapeHtml(skill.description)}</p>
<p class="desc">From <code>${escapeHtml(where)}</code>${skill.ref === null ? " on the default branch" : ` at <code>${escapeHtml(skill.ref)}</code>`}, ${plural(skill.files, "file", "files")}, ${sizeText(skill.bytes)}, saved ${time(skill.savedAt)}.</p>
<div class="skill-scope" aria-label="Agent scope"><span class="skill-scope-label">Agents</span><div class="skill-scope-badges" data-skill-scope-badges="${name}">${skillScopeBadges(skill.agents)}</div></div></div>
<div class="row-control"><input type="checkbox" class="switch" role="switch" data-skill-enable="${name}" aria-labelledby="${id}"${skill.enabled ? " checked" : ""}></div>
<div class="skill-extra"><div class="skill-actions"><button type="button" class="btn btn-sm" data-skill-scope-toggle="${name}" aria-expanded="false" aria-controls="${scopeId}">Edit scope</button><button type="button" class="btn btn-sm" data-skill-view="${name}">${icon("play")}View</button><button type="button" class="btn btn-sm" data-skill-check="${name}">Check for updates</button><span class="spacer"></span><button type="button" class="btn btn-sm btn-danger" data-skill-remove="${name}" aria-label="Remove ${name}">${icon("trash")}Remove</button></div><div class="skill-scope-editor" id="${scopeId}" data-skill-scope-editor="${name}" data-skill-scope="${scopeValue}" hidden>${scopePicker(
    {
      legend: `Agent scope for ${skill.name}`,
      agents: skill.agents,
      hint: "All agents includes future agents automatically; choosing specific agents limits this skill to only those checked.",
      hiddenLegend: true,
    },
  )}<div class="scope-editor-actions"><button type="button" class="btn btn-sm btn-primary" data-scope-save="${name}">Save scope</button><button type="button" class="btn btn-sm btn-ghost" data-scope-cancel="${name}">Cancel</button></div></div><div class="skill-out" data-skill-out="${name}" aria-live="polite"></div></div></div>`;
};

/**
 * The Environment skills (SPI-1148, ADR-0033, #362, #368): installed from GitHub for every Project, scoped to all
 * agents by default or a chosen subset, pinned to a commit. The install form's preview is the confirmation; the script
 * renders it, and every answer, as text.
 */
const skillsSection = (view: SkillsView | undefined): string => {
  if (view === undefined) return "";
  const { totals } = view;
  const list =
    view.skills.length === 0
      ? `<div class="empty"><span class="empty-icon">${icon("skills")}</span><h3>No Environment skills</h3><p>Install one from GitHub below. Agents in its scope across every Project get it at their next turn.</p></div>`
      : view.skills.map(skillRow).join("\n");
  return `<section id="skills" aria-labelledby="skills-title">
<div class="section-head"><h1 id="skills-title">${icon("skills")}Skills</h1>${view.skills.length === 0 ? "" : '<div class="head-actions"><button type="button" class="btn btn-sm btn-primary" data-skill-update-all hidden>Update all</button><button type="button" class="btn btn-sm" data-skill-check="">Check all for updates</button></div>'}</div>
<p class="section-desc">Environment skills, installed across every Project and scoped to all agents by default or a chosen subset (Durable and CLI agents alike). Each agent sees only the enabled skills in its scope, served read-only in every Workspace at <code>/workspace/.t3flare/skills/&lt;agent&gt;</code>. Each skill is pinned to the commit it was installed at and beats a Repo skill of the same name. A change applies at each thread's next turn; the composer shows it at once. Repo skills load from each Workspace's own files, switched in <a href="${settingsPagePath("extensions")}">Extensions</a>.</p>
<p class="section-desc" data-skill-totals data-skill-max-bytes="${totals.maxBytes}">${plural(totals.count, "skill", "skills")} (${totals.enabled} enabled, ${totals.disabled} disabled); ${sizeText(totals.bytes)} of ${sizeText(totals.maxBytes)}${totals.disabled === 0 ? "" : `, ${sizeText(totals.disabledBytes)} of it disabled`}. Disabled skills count toward the limit.</p>
${view.unauthenticated ? `<div class="callout callout-warn" role="note">${icon("warn")}<div><strong>Reads from GitHub are unauthenticated</strong><p>No repository with the GitHub App is a Project here, so public repos are read from GitHub's shared limit of 60 an hour for this Worker's address. Install the GitHub App on a repository and add it as a Project to read with its own limit.</p></div></div>` : ""}
<div class="group" data-skill-list>${list}</div>
<form class="group add" id="install-skill" data-skill-install autocomplete="off" aria-labelledby="install-title">
<div class="row"><div><div class="row-title"><h3 id="install-title">Install from GitHub</h3></div><p class="desc">Preview shows the skills the source holds at its latest commit; pick them, choose their agent scope, and install. Private repos need the GitHub App installed on them.</p></div></div>
<div class="form-body"><div class="field wide"><label for="install-source">Source</label><input id="install-source" name="source" type="text" required placeholder="owner/repo, owner/repo@skill, or https://github.com/owner/repo/tree/ref/path" autocapitalize="none" spellcheck="false"></div><div class="field wide">${scopePicker(
    {
      legend: "Agent scope",
      agents: "all",
      hint: "Applied to each skill installed from this preview. All agents includes future agents automatically.",
    },
  )}</div></div>
<div class="form-foot"><p></p><button type="submit" class="btn btn-primary">Preview</button></div>
<div class="skill-out" data-skill-preview aria-live="polite"></div>
</form>
</section>`;
};

/** A status value; an ISO time reads as a time. */
const statusValue = (value: string | number | null): string => {
  if (value === null) return "—";
  if (typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(value))
    return time(Date.parse(value));
  return escapeHtml(String(value));
};

/** Status rows that are blocks of lines (the Container setup's output): shown below their name, as written. */
const BLOCK_STATUS_KEYS: ReadonlySet<string> = new Set([CONTAINER_SETUP_OUTPUT_STATUS]);

/** A block row: a region named by its label, opening at the end of its text (column-reverse around one span). */
const blockRow = (key: string, value: string): string => {
  const id = `status-${key
    .replace(/^last /, "")
    .replace(/[^A-Za-z0-9]+/g, "-")
    .toLowerCase()}`;
  return `<div class="kv-block"><dt id="${id}">${escapeHtml(key)}</dt><dd><pre class="status-output" tabindex="0" role="region" aria-labelledby="${id}"><span>${escapeHtml(value === "" ? "(no output)" : value)}</span></pre></dd></div>`;
};

/** A Builder's line, escaped, its ISO times shown as the rest of the page shows a time. */
const timedLine = (text: string): string =>
  escapeHtml(text).replace(new RegExp(ISO_TIME_SOURCE, "g"), (iso) => time(Date.parse(iso)));

/** What a failed build's kept output is, in a few words. */
const outputSummary = (output: string): string =>
  output === "" ? "none" : `the last ${sizeText(new TextEncoder().encode(output).length)}, secret values blanked`;

/**
 * A Test base build's result as the page shows it (SPI-1334): its pill, its line and a failure's output. The page renders
 * it, and the panel answers it to the page's script, which writes it with `textContent` as a test runs.
 */
export interface TestBuildView {
  readonly state: BaseBuildRecord["state"];
  readonly pill: { readonly label: string; readonly tone: "" | "ok" | "warn" | "err" };
  /** Its ISO times as written: the page shows them as times, the script as it formats a time. */
  readonly line: string;
  /** A failed test's output, every secret value blanked; null when it did not fail. */
  readonly output: string | null;
  readonly outputSummary: string;
  /** The SHA-256 (hex) of the Image setup the test ran: the script marks the result stale when the box no longer holds it. */
  readonly setup: string | null;
}

export const testBuildView = (record: BaseBuildRecord | undefined): TestBuildView => {
  const state = record?.state ?? "none";
  const pill: TestBuildView["pill"] =
    state === "building"
      ? { label: "Testing", tone: "warn" }
      : state === "ready"
        ? { label: "Passed", tone: "ok" }
        : state === "failed"
          ? { label: "Failed", tone: "err" }
          : { label: "None", tone: "" };
  const output = record?.failure === undefined ? null : record.failure.output;
  return {
    state,
    pill,
    line: record === undefined ? "no test yet" : describeTestBaseBuild(record),
    output,
    outputSummary: outputSummary(output ?? ""),
    setup: record?.setup ?? null,
  };
};

interface TestBlockInput {
  readonly record?: BaseBuildRecord;
  readonly canTest: boolean;
}

/**
 * The Image setup's Test (SPI-1334, ADR-0047 §8): the button that tests the text in the box, unsaved, and the last test's
 * result, rendered as the Base snapshot's block renders its own. Left out where the test Builder cannot be reached and
 * no test has reported.
 */
const testBuildBlock = (input: TestBlockInput): string => {
  if (!input.canTest && input.record === undefined) return "";
  const view = testBuildView(input.record);
  const output = view.output ?? "";
  const button = input.canTest
    ? `<button type="button" class="btn btn-sm" data-base-test aria-describedby="base-test-hint">${icon("play")}Test</button>`
    : "";
  return `<div class="test-build" data-base-test-block data-test-state="${view.state}"${view.setup === null ? "" : ` data-test-setup="${view.setup}"`} role="group" aria-labelledby="base-test-title"><div class="test-build-head"><div><div class="row-title"><h4 id="base-test-title">Test base build</h4><span class="pill${view.pill.tone === "" ? "" : ` pill-${view.pill.tone}`}" data-test-pill>${escapeHtml(view.pill.label)}</span></div><p class="desc" data-test-status>${timedLine(view.line)}</p><p class="desc test-build-stale" data-test-stale hidden>This result is for an earlier text of the Image setup; Test again to check the text above.</p><p class="desc test-build-hint" id="base-test-hint">Test runs the Image setup above, unsaved, in a Builder of its own with the saved Global mise config, Variables and limits; its snapshot is never used. A new test cancels one under way.</p><p class="desc" data-base-test-result role="status" aria-live="polite"></p><button type="button" class="btn btn-sm test-build-follow" data-test-follow hidden>Follow again</button></div>${button}</div><details class="tools" data-test-output${view.output === null ? " hidden" : ""}${view.state === "failed" ? " open" : ""}><summary>${icon("chevron")}Output<span data-test-output-summary>${escapeHtml(view.outputSummary)}</span></summary><pre class="text" tabindex="0" role="region" aria-label="The Test base build's output" data-test-output-text${output === "" ? " hidden" : ""}>${escapeHtml(output)}</pre></details></div>`;
};

/** The Base snapshot's state as a pill (SPI-1332). */
const basePill = (record: BaseBuildRecord | undefined): string => {
  if (record === undefined || record.state === "none") return '<span class="pill">None</span>';
  if (record.state === "building") return '<span class="pill pill-warn">Building</span>';
  if (record.state === "ready")
    return record.failure === undefined
      ? '<span class="pill pill-ok">Ready</span>'
      : '<span class="pill pill-warn">Ready, rebuild failed</span>';
  return '<span class="pill pill-err">Failed</span>';
};

/**
 * The Base snapshot's block in Status (ADR-0047 §4, SPI-1332): its state, the Rebuild button, and a failed build's
 * output (every secret Variable's value blanked by the Builder).
 */
const baseBuildBlock = (record: BaseBuildRecord | undefined, canRebuild: boolean): string => {
  const line = timedLine(record === undefined ? "No Base build has reported yet." : describeBaseBuild(record));
  const output = record?.failure?.output ?? "";
  const shown =
    record?.failure === undefined
      ? ""
      : `<details class="tools"${record.state === "failed" ? " open" : ""}><summary>${icon("chevron")}Output<span>${escapeHtml(outputSummary(output))}</span></summary>${output === "" ? "" : `<pre class="text" tabindex="0" aria-label="The failed Base build's output">${escapeHtml(output)}</pre>`}</details>`;
  // Nothing to build (no Image setup, no Global mise config): no Rebuild. A build under way: Rebuild waits for it.
  const button =
    canRebuild && record?.nothingToBuild !== true
      ? `<button type="button" class="btn btn-sm" data-base-rebuild aria-describedby="base-rebuild-hint"${record?.state === "building" ? " disabled" : ""}>${icon("play")}Rebuild</button>`
      : "";
  // A failed build's fix is the script: link straight to the Image setup field on the Environment route.
  const edit =
    record?.failure === undefined
      ? ""
      : `<p class="desc"><a href="${settingsPagePath("environment")}#environment-imageSetup">Edit the Image setup</a>; saving it builds again.</p>`;
  const hint =
    button === ""
      ? ""
      : `<p class="desc" id="base-rebuild-hint">${record?.state === "building" ? "A build is under way; Rebuild waits for it to end." : "Rebuild builds the saved Environment settings again."}</p>`;
  return `<div class="group" data-base-build><div class="row"><div><div class="row-title"><h3>Base snapshot</h3>${basePill(record)}</div><p class="desc" data-base-status>${line}</p>${edit}${hint}<p class="desc" data-base-result role="status" aria-live="polite"></p></div>${button}</div>${shown}</div>`;
};

const isCliUpdateActive = (staged: CliUpdateView | null): boolean =>
  staged !== null && (staged.state === "building" || (staged.state === "ready" && staged.awaitingCommit !== true));

const cliUpdatePill = (
  staged: CliUpdateView | null,
): { readonly label: string; readonly tone: "" | "ok" | "warn" | "err" } => {
  if (staged === null) return { label: "", tone: "" };
  switch (staged.state) {
    case "building":
      return { label: "Updating", tone: "warn" };
    case "ready":
      return staged.awaitingCommit === true
        ? { label: "Ready to commit", tone: "warn" }
        : { label: "Committing", tone: "warn" };
    case "committed":
      return { label: "Updated", tone: "ok" };
    case "superseded":
      return { label: "Up to date", tone: "ok" };
    case "failed":
      return { label: "Update failed", tone: "err" };
  }
};

const cliOverridesBlock = (view: CliOverridesView | undefined): string => {
  if (view === undefined) return "";
  const staged = view.stagedCliUpdate ?? null;
  const updatePill = cliUpdatePill(staged);
  const updateOutput = staged?.output ?? "";
  const updateBlock = `<div class="cli-update-status" data-cli-update-block${staged === null ? " hidden" : ""}><div class="row-title"><h4>Latest CLI update</h4><span class="pill${updatePill.tone === "" ? "" : ` pill-${updatePill.tone}`}" data-cli-update-pill>${escapeHtml(updatePill.label)}</span></div><p class="desc" data-cli-update-line>${staged === null ? "" : timedLine(describeCliUpdate(staged))}</p><button type="button" class="btn btn-sm" data-cli-update-follow hidden>Follow again</button><details class="tools" data-cli-update-output${updateOutput === "" ? " hidden" : ""}${staged?.state === "failed" && updateOutput !== "" ? " open" : ""}><summary>${icon("chevron")}Output<span data-cli-update-output-summary>${escapeHtml(outputSummary(updateOutput))}</span></summary><pre class="text" tabindex="0" role="region" aria-label="The failed CLI update's output" data-cli-update-output-text${updateOutput === "" ? " hidden" : ""}>${escapeHtml(updateOutput)}</pre></details></div>`;
  const pill =
    view.activeCount === 0
      ? `<span class="pill pill-ok" data-cli-overrides-pill>All at image floor</span>`
      : `<span class="pill pill-warn" data-cli-overrides-pill>${view.activeCount} ${view.activeCount === 1 ? "override" : "overrides"} active</span>`;
  const rows = view.clis
    .map((entry) => {
      const floorDetail =
        entry.floorPackageVersion !== undefined && entry.floorSdkVersion !== undefined
          ? `<span class="src">ACP ${escapeHtml(entry.floorPackageVersion)} · SDK ${escapeHtml(entry.floorSdkVersion)}</span>`
          : "";
      const overrideDetail =
        entry.overridePackageVersion !== undefined &&
        entry.overridePackageVersion !== null &&
        entry.overrideSdkVersion !== undefined &&
        entry.overrideSdkVersion !== null
          ? `<span class="src">ACP ${escapeHtml(entry.overridePackageVersion)} · SDK ${escapeHtml(entry.overrideSdkVersion)}</span>`
          : "";
      const overrideCell =
        entry.override === null
          ? `<span class="muted">Image floor</span>`
          : `<span class="pill pill-warn"><code>${escapeHtml(entry.override)}</code></span>${overrideDetail}`;
      return `<tr data-cli-row="${escapeHtml(entry.cli)}"><td data-label="CLI"><div><strong>${escapeHtml(entry.label)}</strong><span class="src"><code>${escapeHtml(entry.cli)}</code></span></div></td><td data-label="Image floor"><div><code>${escapeHtml(entry.floor)}</code>${floorDetail}</div></td><td data-label="Active override"><div>${overrideCell}</div></td><td data-label="Effective"><div><code>${escapeHtml(entry.effective)}</code></div></td><td class="actions" data-label="Actions"><div><button type="button" class="btn btn-sm" data-cli-override-reset="${escapeHtml(entry.cli)}"${entry.override === null ? " disabled" : ""}>Reset to image floor</button></div></td></tr>`;
    })
    .join("");
  return `<div class="group" data-cli-overrides data-cli-update-state="${escapeHtml(staged?.state ?? "idle")}"${isCliUpdateActive(staged) ? ' data-cli-update-active="true"' : ""}><div class="row"><div><div class="row-title"><h3>CLI agents</h3>${pill}</div><p class="desc">Each CLI agent runs the newer of the Workspace image's baked-in floor and any active CLI override. Deploying a newer Workspace image automatically supersedes overrides at or below its floor.</p><p class="desc" data-cli-overrides-result role="status" aria-live="polite"></p></div><div class="row-control"><button type="button" class="btn btn-sm" data-cli-overrides-reset-all${view.activeCount === 0 ? " disabled" : ""}>Reset all to image floor</button></div></div>${updateBlock}<div class="table-wrap"><table class="stacked cli-overrides"><thead><tr><th scope="col">CLI</th><th scope="col">Image floor</th><th scope="col">Active override</th><th scope="col">Effective</th><th scope="col"><span class="sr">Actions</span></th></tr></thead><tbody data-cli-overrides-rows>${rows}</tbody></table></div></div>`;
};

const statusSection = (
  status: Readonly<Record<string, string | number | null>>,
  baseBuild: BaseBuildRecord | undefined,
  canRebuild: boolean,
  cliOverrides?: CliOverridesView,
): string => {
  const rows = Object.entries(status)
    // The Base snapshot and CLI agents cards have their own blocks above the list.
    .filter(
      ([key]) =>
        key !== "Base snapshot" && (cliOverrides === undefined || (key !== "CLI overrides" && key !== "CLI update")),
    )
    .map(([key, value]) =>
      BLOCK_STATUS_KEYS.has(key) && typeof value === "string"
        ? blockRow(key, value)
        : `<div><dt>${escapeHtml(key)}</dt><dd>${statusValue(value)}</dd></div>`,
    )
    .join("");
  return `<section id="status" aria-labelledby="status-title">
<div class="section-head"><h1 id="status-title">${icon("status")}Status</h1></div>
${baseBuildBlock(baseBuild, canRebuild)}
${cliOverridesBlock(cliOverrides)}
<dl class="group kv">${rows}</dl>
</section>`;
};

/** One audit entry's row; the page script builds the same cells for an older page (`pageScript.ts`, Show older). */
const auditRow = (entry: AuditEntry): string =>
  `<tr><td class="when" data-label="When"><div>${time(entry.at)}</div></td><td class="who" data-label="Who"><div>${escapeHtml(entry.caller)}</div></td><td data-label="Settings"><div>${escapeHtml(ENTITY_LABELS[entry.entity] ?? String(entry.entity))}</div></td><td data-label="Action"><div><code>${escapeHtml(entry.action)}</code></div></td><td class="target" data-label="Target"><div>${escapeHtml(entry.target)}</div></td><td class="change-cell" data-label="Change"><div><code class="change">${escapeHtml(JSON.stringify(entry.after ?? null))}</code></div></td></tr>`;

const auditSection = (audit: ReadonlyArray<AuditEntry>, before?: number): string => {
  const body =
    audit.length === 0
      ? `<div class="empty"><span class="empty-icon">${icon("audit")}</span><h3>No changes yet</h3><p>Every change, here or from a script, is logged with who made it. Secrets are never logged.</p></div>`
      : `<div class="table-wrap"><table class="stacked audit"><thead><tr><th scope="col">When</th><th scope="col">Who</th><th scope="col">Settings</th><th scope="col">Action</th><th scope="col">Target</th><th scope="col" class="sr">Change</th></tr></thead><tbody data-audit-rows>${audit
          .map(auditRow)
          .join("")}</tbody></table></div>${
          before === undefined
            ? ""
            : `<div class="audit-more"><button type="button" class="btn btn-sm" data-audit-older data-before="${before}">Show older changes</button><span class="save-note" data-audit-note tabindex="-1" aria-live="polite"></span></div>`
        }`;
  return `<section id="audit" aria-labelledby="audit-title">
<div class="section-head"><h1 id="audit-title">${icon("audit")}Audit log</h1></div>
<p class="section-desc" data-audit-desc>${before === undefined ? "Every change kept" : `The latest ${audit.length} changes`}, newest first${before === undefined ? "." : "; older ones load below."}</p>
<div class="group">${body}</div>
</section>`;
};

/** Slim top banner shown across non-`changes` Settings routes while one or more Open changes wait for approval (#367). */
const pendingChangesBanner = (activeSlug: SettingsSlug, openChangesCount: number | undefined): string => {
  if (activeSlug === "changes" || openChangesCount === undefined || openChangesCount <= 0) return "";
  return `<div class="pending-banner" role="region" aria-label="Pending open changes" data-pending-changes-banner><div class="pending-banner-msg">${icon("alert")}<span><strong>${openChangesCount} ${openChangesCount === 1 ? "open change" : "open changes"}</strong> waiting for approval</span></div><a class="btn btn-sm" href="${OPEN_CHANGES_PATH}">Review open changes</a></div>\n`;
};

/** Lightweight sidebar counts and metadata needed by every Settings route without loading other pages' full data. */
export interface SidebarCounts {
  readonly openChanges?: number;
  readonly skills?: number;
  readonly tools?: number;
  readonly extensions?: number;
  readonly endpoints?: number;
  readonly workspaces?: number;
  readonly audit?: string;
}

export interface ShellMeta {
  readonly csrf: string;
  readonly harnessRevision: number;
  readonly environmentRevision: number;
  readonly counts: SidebarCounts;
  readonly hasOpenChanges?: boolean;
  readonly hasSkills?: boolean;
  readonly hasEndpoints?: boolean;
  readonly hasWorkspaces?: boolean;
  readonly hasSettingsServer?: boolean;
}

const NAV_GROUPS: ReadonlyArray<readonly [SettingsNavGroup, string]> = [
  ["overview", "Overview"],
  ["agent", "Agent &amp; Runtime"],
  ["operations", "Operations"],
];

const navLink = (slug: SettingsSlug, activeSlug: SettingsSlug, label: string, name: IconName, after = "") =>
  `<a href="${settingsPagePath(slug)}"${slug === activeSlug ? ' aria-current="page"' : ""}>${icon(name)}${label}${after}</a>`;

const unavailableSection = (slug: SettingsSlug, iconName: IconName, heading: string, detail: string): string =>
  `<section id="${slug}" aria-labelledby="${slug}-title">
<div class="section-head"><h1 id="${slug}-title">${icon(iconName)}${heading}</h1></div>
<div class="group"><div class="empty"><span class="empty-icon">${icon(iconName)}</span><h3>Not configured</h3><p>${escapeHtml(detail)}</p></div></div>
</section>`;

const navCountBadge = (slug: SettingsSlug, counts: SidebarCounts): string => {
  switch (slug) {
    case "changes":
      return counts.openChanges === undefined
        ? ""
        : `<span class="count${counts.openChanges > 0 ? " count-alert" : ""}" data-open-changes-count>${counts.openChanges}</span>`;
    case "skills":
      return counts.skills === undefined ? "" : `<span class="count" data-skills-count>${counts.skills}</span>`;
    case "tools":
      return `<span class="count">${counts.tools ?? BUILTIN_TOOLS.length}</span>`;
    case "extensions":
      return `<span class="count">${counts.extensions ?? SWITCHED.length}</span>`;
    case "endpoints":
      return counts.endpoints === undefined
        ? ""
        : `<span class="count" data-endpoints-count>${counts.endpoints}</span>`;
    case "workspaces":
      return counts.workspaces === undefined
        ? ""
        : `<span class="count" data-workspaces-count>${counts.workspaces}</span>`;
    case "audit":
      return counts.audit === undefined
        ? ""
        : `<span class="count" data-audit-count>${escapeHtml(counts.audit)}</span>`;
    default:
      return "";
  }
};

const navVisible = (slug: SettingsSlug, activeSlug: SettingsSlug, meta: ShellMeta): boolean => {
  if (slug === activeSlug) return true;
  if (slug === "changes") return meta.hasOpenChanges !== false;
  if (slug === "skills") return meta.hasSkills !== false;
  if (slug === "endpoints") return meta.hasEndpoints !== false;
  if (slug === "workspaces") return meta.hasWorkspaces !== false;
  if (slug === "settings-server") return meta.hasSettingsServer !== false;
  return true;
};

/** The shared Settings shell around one active route's body HTML. */
export const renderShell = (activeSlug: SettingsSlug, meta: ShellMeta, bodyHtml: string): string => {
  const navGroups = NAV_GROUPS.map(([group, label]) => {
    const links = SETTINGS_ROUTES.filter((route) => route.group === group && navVisible(route.slug, activeSlug, meta))
      .map((route) => navLink(route.slug, activeSlug, route.title, route.icon, navCountBadge(route.slug, meta.counts)))
      .join("\n");
    return `<div class="nav-group"><div class="nav-group-label">${label}</div>${links}</div>`;
  }).join("\n");

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<meta name="t3flare-csrf" content="${escapeHtml(meta.csrf)}">
<title>${SETTINGS_ROUTE_BY_SLUG[activeSlug].title} · Settings · t3flare</title>${FAVICON}<style>${STYLE}</style></head>
<body>${ICON_SPRITE}
<a class="skip" href="#main">Skip to content</a>
<div class="shell">
<aside class="side">
${brand(SETTINGS_PAGE_PATH)}
<nav class="nav" aria-label="Sections">
${navGroups}
</nav>
<p class="side-foot">Harness revision <strong data-harness-revision>${meta.harnessRevision}</strong>, applied at each thread's next turn. Environment revision <strong data-environment-revision>${meta.environmentRevision}</strong>: each setting applies when it says, most at each Container's next start; Environment skills at each thread's next turn.</p>
</aside>
<main id="main" tabindex="-1"><div class="content">
${pendingChangesBanner(activeSlug, meta.counts.openChanges)}<div id="result" class="notice" role="status" aria-live="polite" hidden><span class="notice-ico-ok">${icon("check")}</span><span class="notice-ico-err">${icon("alert")}</span><p class="msg"></p><button type="button" class="btn btn-ghost btn-sm" data-dismiss aria-label="Dismiss">${icon("x")}</button></div>
${bodyHtml}
</div></main>
</div>
<script>${SCRIPT}</script>
</body></html>`;
};

export const renderStatusPage = (
  meta: ShellMeta,
  input: {
    readonly status: Readonly<Record<string, string | number | null>>;
    readonly baseBuild?: BaseBuildRecord;
    readonly canRebuild?: boolean;
    readonly cliOverrides?: CliOverridesView;
  },
): string =>
  renderShell(
    "status",
    meta,
    statusSection(input.status, input.baseBuild, input.canRebuild === true, input.cliOverrides),
  );

export const renderChangesPage = (
  meta: ShellMeta,
  input: { readonly openChanges?: ReadonlyArray<OpenChangeRow> },
): string =>
  renderShell(
    "changes",
    meta,
    input.openChanges === undefined
      ? unavailableSection("changes", "alert", "Open changes", "Open changes are not enabled on this Environment.")
      : openChangesSection(input.openChanges, time),
  );

export const renderEnvironmentPage = (
  meta: ShellMeta,
  input: {
    readonly environment: ResolvedEnvironment;
    readonly costs?: ContainerCostTable;
    readonly running?: { readonly count: number; readonly holders: ReadonlyArray<string> } | null;
    readonly testBuild?: BaseBuildRecord;
    readonly canTest?: boolean;
  },
): string =>
  renderShell(
    "environment",
    meta,
    environmentSection(input.environment, input.costs ?? containerCostTable(input.environment), input.running, {
      ...(input.testBuild === undefined ? {} : { record: input.testBuild }),
      canTest: input.canTest === true,
    }),
  );

export const renderSkillsPage = (meta: ShellMeta, input: { readonly skills?: SkillsView }): string =>
  renderShell(
    "skills",
    meta,
    input.skills === undefined
      ? unavailableSection("skills", "skills", "Skills", "Environment skills are not configured on this Environment.")
      : skillsSection(input.skills),
  );

export const renderToolsPage = (
  meta: ShellMeta,
  input: { readonly resolved: ResolvedHarness; readonly t3Tools?: T3ToolListing },
): string => renderShell("tools", meta, toolsSection(input.resolved, t3Card(input.resolved, input.t3Tools)));

export const renderExtensionsPage = (meta: ShellMeta, input: { readonly resolved: ResolvedHarness }): string =>
  renderShell("extensions", meta, extensionsSection(input.resolved));

export const renderEndpointsPage = (meta: ShellMeta, input: { readonly endpoints?: EndpointsView }): string =>
  renderShell(
    "endpoints",
    meta,
    input.endpoints === undefined
      ? unavailableSection(
          "endpoints",
          "key",
          "Model endpoints",
          "Model endpoints are not configured on this Environment.",
        )
      : endpointsSection(escapeHtml, input.endpoints),
  );

export const renderWorkspacesPage = (
  meta: ShellMeta,
  input: { readonly workspaces?: WorkspacesSectionInput },
): string =>
  renderShell(
    "workspaces",
    meta,
    input.workspaces === undefined
      ? unavailableSection("workspaces", "folder", "Workspaces", "Workspaces are not configured on this Environment.")
      : workspacesSection(escapeHtml, time, input.workspaces),
  );

export const renderSettingsServerPage = (
  meta: ShellMeta,
  input: {
    readonly mcp?: ReadonlyArray<McpRow>;
    readonly ownerClients?: OwnerClientsView;
    readonly redirectUris?: RedirectUrisView;
  },
): string => {
  const section = settingsServerSection(input.mcp ?? [], input.ownerClients, input.redirectUris);
  return renderShell(
    "settings-server",
    meta,
    section === ""
      ? unavailableSection(
          "settings-server",
          "server",
          "Settings server",
          "The Settings server is not configured on this Environment.",
        )
      : section,
  );
};

export const renderAuditPage = (
  meta: ShellMeta,
  input: { readonly audit: ReadonlyArray<AuditEntry>; readonly auditBefore?: number },
): string => renderShell("audit", meta, auditSection(input.audit, input.auditBefore));

export interface PageInput {
  readonly mcp?: ReadonlyArray<McpRow>;
  readonly resolved: ResolvedHarness;
  /** The Environment settings (ADR-0032); the defaults when not given. */
  readonly environment?: ResolvedEnvironment;
  readonly costs?: ContainerCostTable;
  /** The Containers running now (the budget's leases); null when the budget could not be read. */
  readonly running?: { readonly count: number; readonly holders: ReadonlyArray<string> } | null;
  readonly csrf: string;
  readonly audit: ReadonlyArray<AuditEntry>;
  /** Where the next page of the audit log starts, when more entries are kept than `audit` holds (SPI-1366). */
  readonly auditBefore?: number;
  readonly status: Readonly<Record<string, string | number | null>>;
  /** The Builder's last record of the Base build (SPI-1332); "none reported yet" without it. */
  readonly baseBuild?: BaseBuildRecord;
  /** The Rebuild button is shown (the Environment DO can reach the Builder). */
  readonly canRebuild?: boolean;
  /** Active CLI overrides vs. Workspace image floors (ADR-0054, #384). */
  readonly cliOverrides?: CliOverridesView;
  /** The test Builder's last record of a Test base build (SPI-1334), shown beside the Image setup. */
  readonly testBuild?: BaseBuildRecord;
  /** The Image setup's Test button is shown (the Environment DO can reach the test Builder). */
  readonly canTest?: boolean;
  /** The Environment skills (SPI-1148); the section is left out without them. */
  readonly skills?: SkillsView;
  /** The Model endpoints (SPI-1162); the section is left out without them. */
  readonly endpoints?: EndpointsView;
  /** The Open changes (plan D10); the section is left out without them. */
  readonly openChanges?: ReadonlyArray<OpenChangeRow>;
  /** The Owner clients and the endpoint's URL; shown on the Settings server's card when given. */
  readonly ownerClients?: OwnerClientsView;
  /** The Owner-client redirect URIs card (ADR-0053); shown below the Settings server card when given. */
  readonly redirectUris?: RedirectUrisView;
  /** t3's tools as a Session last listed them (the t3-code card); not listed yet when absent. */
  readonly t3Tools?: T3ToolListing;
  /** The Workspaces (ADR-0044 §1), or why they could not be read; the section is left out without them. */
  readonly workspaces?: WorkspacesSectionInput;
}

/** Renders one Settings route from a full `PageInput` (used by local file preview and tests). */
export const renderPage = (input: PageInput, activeSlug: SettingsSlug = "status"): string => {
  const rows = input.mcp ?? [];
  const environment = input.environment ?? resolveEnvironment(EMPTY_ENVIRONMENT);
  const hasSettingsServer =
    rows.some((row) => row.setting.kind === "settings") ||
    input.ownerClients !== undefined ||
    input.redirectUris !== undefined;
  const meta: ShellMeta = {
    csrf: input.csrf,
    harnessRevision: input.resolved.revision,
    environmentRevision: environment.revision,
    hasOpenChanges: input.openChanges !== undefined,
    hasSkills: input.skills !== undefined,
    hasEndpoints: input.endpoints !== undefined,
    hasWorkspaces: input.workspaces !== undefined,
    hasSettingsServer,
    counts: {
      ...(input.openChanges === undefined ? {} : { openChanges: input.openChanges.length }),
      ...(input.skills === undefined ? {} : { skills: input.skills.skills.length }),
      tools: BUILTIN_TOOLS.length,
      extensions: SWITCHED.length,
      ...(input.endpoints === undefined ? {} : { endpoints: input.endpoints.endpoints.length }),
      ...(input.workspaces === undefined || "error" in input.workspaces
        ? {}
        : { workspaces: input.workspaces.rows.reduce((sum, row) => sum + 1 + row.worktrees.length, 0) }),
      audit: `${input.audit.length}${input.auditBefore === undefined ? "" : "+"}`,
    },
  };
  switch (activeSlug) {
    case "status":
      return renderStatusPage(meta, {
        status: input.status,
        ...(input.baseBuild === undefined ? {} : { baseBuild: input.baseBuild }),
        ...(input.canRebuild === undefined ? {} : { canRebuild: input.canRebuild }),
        ...(input.cliOverrides === undefined ? {} : { cliOverrides: input.cliOverrides }),
      });
    case "changes":
      return renderChangesPage(meta, input.openChanges === undefined ? {} : { openChanges: input.openChanges });
    case "environment":
      return renderEnvironmentPage(meta, {
        environment,
        ...(input.costs === undefined ? {} : { costs: input.costs }),
        ...(input.running === undefined ? {} : { running: input.running }),
        ...(input.testBuild === undefined ? {} : { testBuild: input.testBuild }),
        ...(input.canTest === undefined ? {} : { canTest: input.canTest }),
      });
    case "skills":
      return renderSkillsPage(meta, input.skills === undefined ? {} : { skills: input.skills });
    case "tools":
      return renderToolsPage(meta, {
        resolved: input.resolved,
        ...(input.t3Tools === undefined ? {} : { t3Tools: input.t3Tools }),
      });
    case "extensions":
      return renderExtensionsPage(meta, { resolved: input.resolved });
    case "endpoints":
      return renderEndpointsPage(meta, input.endpoints === undefined ? {} : { endpoints: input.endpoints });
    case "workspaces":
      return renderWorkspacesPage(meta, input.workspaces === undefined ? {} : { workspaces: input.workspaces });
    case "settings-server":
      return renderSettingsServerPage(meta, {
        ...(input.mcp === undefined ? {} : { mcp: input.mcp }),
        ...(input.ownerClients === undefined ? {} : { ownerClients: input.ownerClients }),
        ...(input.redirectUris === undefined ? {} : { redirectUris: input.redirectUris }),
      });
    case "audit":
      return renderAuditPage(meta, {
        audit: input.audit,
        ...(input.auditBefore === undefined ? {} : { auditBefore: input.auditBefore }),
      });
  }
};

export { SETTINGS_SLUGS };
