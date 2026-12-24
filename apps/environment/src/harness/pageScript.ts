// The Settings page's one script (ADR-0026), allowed by its SHA-256 hash in the CSP, so it is a constant. It only turns
// the page's controls into calls to the panel's JSON API (with the CSRF token from the page's meta tag) and shows their
// progress and outcome. It writes server answers with `textContent`, never as HTML. Without it the page still reads.
import { SKILL_AGENTS, type SkillAgent } from "@t3flare/skills";

import { CHANGES_SCRIPT } from "./pageChanges.ts";
import { CLI_OVERRIDES_SCRIPT } from "./pageCliOverrides.ts";
import { ENDPOINTS_SCRIPT } from "./pageEndpoints.ts";
import { REDIRECT_URIS_SCRIPT } from "./pageRedirectUris.ts";
import { WORKSPACES_SCRIPT } from "./pageWorkspaces.ts";

/** Canonical human-readable labels for `SKILL_AGENTS` on the Skills page (#368). */
export const SKILL_AGENT_LABELS: Readonly<Record<SkillAgent, string>> = {
  durable: "Durable",
  codex: "Codex",
  pi: "Pi",
  claude: "Claude",
  opencode: "OpenCode",
  antigravity: "Antigravity",
};

/** Each entity's name in the audit log; one this page does not know shows as stored. page.ts renders it too. */
export const ENTITY_LABELS: Readonly<Record<string, string>> = {
  harness: "Harness",
  environment: "Environment",
  endpoints: "Model endpoints",
  "owner-clients": "Owner clients",
  workspaces: "Workspaces",
  "cli-overrides": "CLI overrides",
};

/** Where the page asks for a new token (SPI-1366); panel.ts answers it. */
export const TOKEN_PATH = "/_t3flare/settings/api/token";
/** Where the page reads an older page of the audit log (SPI-1366); panel.ts answers it. */
export const AUDIT_API_PATH = "/_t3flare/settings/api/audit";

/** A stored secret Variable's placeholder while its value is kept (an empty box keeps it); page.ts renders it too. */
export const KEPT_PLACEHOLDER = "Set, not shown. Type to replace it";
/** A stored secret Variable's placeholder once renamed or turned plain: its value must be typed again. */
export const RETYPE_PLACEHOLDER = "Type the value again";
/** A stored secret this credentials key does not open: its placeholder and inline note; page.ts renders them too. */
export const UNREADABLE_PLACEHOLDER = "Cannot be opened: type its value again";
export const UNREADABLE_NOTE =
  "This secret cannot be opened (the credentials key changed or is missing), so no Container gets it. Leave it untouched to keep it as stored, remove it, or type its value again.";

/**
 * How often the page reads a running Test base build (SPI-1334). Fixed: how fresh the page's view of a test is, not
 * anything an Owner tunes; the test's own time limits are the Owner's settings.
 */
export const TEST_POLL_MS = 5_000;
/** How long the page waits to read again after a read failed. Fixed: a retry's back-off, not a policy. */
export const TEST_POLL_RETRY_MS = 15_000;
/**
 * Failed reads in a row after which the page stops following a test and says why. Fixed: the bound on a retry loop (an
 * expired Access session fails every read); the Owner follows again with a click.
 */
export const TEST_POLL_FAILURES = 3;
/** An ISO time in a Builder's line (`describeBaseBuild`): page.ts shows it as a time, the script formats it as one. */
export const ISO_TIME_SOURCE = String.raw`\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z`;

/**
 * The Container budget's consequence, stated once under the budget field's description (ADR-0048): page.ts renders it, the script
 * rewrites it as the budget input changes. t3flare reads no account limit, so it names them rather than checking them.
 */
const BUDGET_NOTE = [
  "Each running Container is billed for its size; at this budget, up to ",
  " can run at once. Your Cloudflare account's own Container limits (concurrent memory, vCPU and disk) also apply; t3flare does not check them.",
] as const;
/** The budget's consequence while it is off (0, the default, SPI-1386): no cap but the account's own limits. */
const NO_BUDGET_NOTE =
  "Each running Container is billed for its size; with no budget, as many can run at once as your Cloudflare account's own Container limits (concurrent memory, vCPU and disk) allow. t3flare does not check them.";
export const budgetNote = (budget: number): string =>
  budget === 0 ? NO_BUDGET_NOTE : `${BUDGET_NOTE[0]}${budget}${BUDGET_NOTE[1]}`;

/** The cost table's budget column while the budget is off: its head and each size's cell. */
export const NO_BUDGET_HEAD = "No budget, an hour";
export const NO_BUDGET_CELL = "no cap";

/** The worst case while the budget is off, for one Container of `size` at `perHour` dollars. */
const NO_BUDGET_NOW = [
  "With these settings, ",
  " an hour for each Container of ",
  ", every vCPU busy; no budget caps how many run at once.",
] as const;
export const noBudgetNow = (perHour: string, size: string): string =>
  `${NO_BUDGET_NOW[0]}${perHour}${NO_BUDGET_NOW[1]}${size}${NO_BUDGET_NOW[2]}`;

export const SCRIPT =
  `"use strict";
let csrf = document.querySelector('meta[name="t3flare-csrf"]').getAttribute("content");
// The token lasts the Settings page token setting (SPI-1366): a change refused for it asks for a new one, and is sent
// again with it, once.
const freshToken = async () => {
  try {
    const response = await fetch(${JSON.stringify(TOKEN_PATH)}, { credentials: "same-origin" });
    const token = response.ok ? (await response.json()).token : "";
    if (typeof token !== "string" || token === "") return false;
    csrf = token;
    return true;
  } catch {
    return false;
  }
};
const notice = document.getElementById("result");
const noticeText = notice.querySelector(".msg");
const notify = (tone, text) => {
  notice.dataset.tone = tone;
  noticeText.textContent = text;
  notice.hidden = false;
  notice.setAttribute("role", tone === "err" ? "alert" : "status");
};
notice.querySelector("[data-dismiss]").addEventListener("click", () => { notice.hidden = true; });
const busy = (element, on) => {
  if (element === null || element === undefined) return;
  element.setAttribute("aria-busy", on ? "true" : "false");
  element.disabled = on;
};
const el = (tag, text, className) => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className !== undefined) node.className = className;
  return node;
};
// A POST's { response } when it is ok, else { error }: the refusal or the failure to reach the panel, as text.
const request = async (path, body) => {
  try {
    const send = () =>
      fetch(path, {
        method: "POST",
        headers: { "content-type": "application/json", "x-t3flare-csrf": csrf },
        body: JSON.stringify(body),
        credentials: "same-origin",
      });
    let response = await send();
    if (response.status === 403 && (await response.clone().text()).includes("bad CSRF token") && (await freshToken()))
      response = await send();
    if (response.ok) return { response };
    return { error: "Refused (" + response.status + "): " + (await response.text()).trim() };
  } catch (error) {
    return { error: "Could not reach the panel: " + (error && error.message ? error.message : String(error)) };
  }
};
const post = async (path, body, control) => {
  busy(control, true);
  const answer = await request(path, body);
  if (answer.response !== undefined) return answer.response;
  notify("err", answer.error);
  busy(control, false);
  return undefined;
};
const setRevision = (kind, value) => {
  if (typeof value !== "number") return;
  for (const node of document.querySelectorAll("[data-" + kind + "-revision]")) node.textContent = String(value);
};
const dirtyForms = new Set();
const formClean = new WeakMap();
const serializeForm = (form) => {
  const parts = [];
  if (form.hasAttribute("data-grace") || form.hasAttribute("data-endpoint-form")) {
    for (const field of form.querySelectorAll("input, select, textarea")) {
      if (field.type === "submit" || field.type === "button") continue;
      parts.push((field.name || field.id || "") + "=" + (field.type === "checkbox" || field.type === "radio" ? field.checked : field.value));
    }
    return parts.join("\\0");
  }
  const keepDisabled = form.hasAttribute("data-extension");
  for (const field of form.querySelectorAll("[data-setting]")) {
    if (field.dataset.kind === "variables") {
      for (const row of field.querySelectorAll("[data-variable]")) {
        const n = row.querySelector("[data-variable-name]").value;
        const v = row.querySelector("[data-variable-value]").value;
        const s = row.querySelector("[data-variable-secret]").checked;
        const st = row.dataset.variableStored ?? "";
        parts.push("var:" + n + "|" + v + "|" + s + "|" + st);
      }
    } else if (keepDisabled || !field.disabled) {
      const value = field.type === "checkbox" ? field.checked : field.validity && field.validity.badInput ? "\\x01bad" : field.value;
      parts.push(field.dataset.setting + "=" + value);
    }
  }
  return parts.join("\\0");
};
const updateFormDirty = (form) => {
  const hiddenExtra = form.hasAttribute("data-extension") && form.querySelector("[data-extension-extra]")?.hidden === true;
  const dirty = !hiddenExtra && serializeForm(form) !== formClean.get(form);
  if (dirty) dirtyForms.add(form);
  else dirtyForms.delete(form);
  const save = form.querySelector("[data-save]");
  const discard = form.querySelector("[data-discard]");
  const note = form.querySelector("[data-save-note]");
  if (save !== null) save.disabled = !dirty;
  if (discard !== null) discard.disabled = !dirty;
  if (note !== null) note.textContent = dirty ? "Unsaved changes" : "";
  return dirty;
};
const trackFormDirty = (form) => {
  formClean.set(form, serializeForm(form));
  const onEdit = (event) => {
    const target = event.target;
    if (target instanceof Element && (target.hasAttribute("data-enabled") || target.hasAttribute("data-tool-exposure"))) return;
    updateFormDirty(form);
  };
  form.addEventListener("input", onEdit);
  form.addEventListener("change", onEdit);
  return () => updateFormDirty(form);
};
const markFormClean = (form, savedText) => {
  formClean.set(form, serializeForm(form));
  dirtyForms.delete(form);
  const save = form.querySelector("[data-save]");
  const discard = form.querySelector("[data-discard]");
  const note = form.querySelector("[data-save-note]");
  if (save !== null) save.disabled = true;
  if (discard !== null) discard.disabled = true;
  if (note !== null) note.textContent = savedText ?? "";
};
window.addEventListener("beforeunload", (event) => {
  if (dirtyForms.size === 0) return;
  event.preventDefault();
  event.returnValue = "";
});
const initSelect = (select) => { select.dataset.savedValue = select.value; };
const commitSelect = (select) => { select.dataset.savedValue = select.value; };
const revertSelect = (select) => { select.value = select.dataset.savedValue ?? select.querySelector("option[selected]")?.value ?? ""; };
// A reload keeps each Advanced (ADR-0049 §6) open that was open, so a value saved there shows where it was typed.
const OPEN_ADVANCED = "t3flare-open-advanced";
const done = () => {
  dirtyForms.clear();
  try {
    sessionStorage.setItem(OPEN_ADVANCED, JSON.stringify([...document.querySelectorAll("details[data-advanced][open]")].map((details) => details.id)));
  } catch {}
  location.reload();
};
try {
  for (const id of JSON.parse(sessionStorage.getItem(OPEN_ADVANCED) ?? "[]")) {
    const details = document.getElementById(id);
    if (details instanceof HTMLDetailsElement) details.open = true;
  }
  sessionStorage.removeItem(OPEN_ADVANCED);
} catch {}
// A field under a collapsed Advanced (ADR-0049 §6) that a save finds invalid opens it, so the browser can show where.
document.addEventListener("invalid", (event) => {
  const advanced = event.target instanceof Element ? event.target.closest("details[data-advanced]") : null;
  if (advanced !== null) advanced.open = true;
}, true);
// The Base snapshot's Rebuild (SPI-1332): a reload shows the build it started; a refusal is said beside the button,
// which keeps the focus.
for (const button of document.querySelectorAll("button[data-base-rebuild]")) {
  button.addEventListener("click", async () => {
    const result = button.closest("[data-base-build]").querySelector("[data-base-result]");
    result.textContent = "Asking the Builder…";
    busy(button, true);
    const answer = await request("/_t3flare/settings/api/base/rebuild", {});
    if (answer.response !== undefined) return done();
    result.textContent = answer.error;
    busy(button, false);
    button.focus();
  });
}
// The Image setup's Test (SPI-1334): tests the text in the box, unsaved, so no reload (it would lose the text). The
// block follows the test's view from the panel, written with textContent, polling while it runs.
for (const block of document.querySelectorAll("[data-base-test-block]")) {
  const button = block.querySelector("button[data-base-test]");
  const box = document.getElementById("environment-imageSetup");
  const result = block.querySelector("[data-base-test-result]");
  const pill = block.querySelector("[data-test-pill]");
  const status = block.querySelector("[data-test-status]");
  const output = block.querySelector("[data-test-output]");
  const stale = block.querySelector("[data-test-stale]");
  const again = block.querySelector("button[data-test-follow]");
  // A result is the tested text's: once the box holds another text, it says so (the digest the test Builder kept).
  const checkStale = async () => {
    const tested = block.dataset.testSetup;
    const ended = block.dataset.testState === "ready" || block.dataset.testState === "failed";
    if (box === null || tested === undefined || !ended || !(window.crypto && crypto.subtle)) { stale.hidden = true; return; }
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(box.value));
    const hexed = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    stale.hidden = hexed === tested;
  };
  const when = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  const timed = (line) => line.replace(new RegExp(${JSON.stringify(ISO_TIME_SOURCE)}, "g"), (iso) => when.format(new Date(iso)));
  let polling;
  let failures = 0;
  const show = (view) => {
    // A test that ends while the page follows it is said in the live region, so its outcome is heard too.
    if (block.dataset.testState === "building" && view.state !== "building") {
      result.textContent = view.state === "ready" ? "The test passed." : view.state === "failed" ? "The test failed; its output is below." : "";
    }
    block.dataset.testState = view.state;
    if (view.setup === null) delete block.dataset.testSetup;
    else block.dataset.testSetup = view.setup;
    pill.className = "pill" + (view.pill.tone === "" ? "" : " pill-" + view.pill.tone);
    pill.textContent = view.pill.label;
    status.textContent = timed(view.line);
    output.hidden = view.output === null;
    output.open = view.state === "failed";
    output.querySelector("[data-test-output-summary]").textContent = view.outputSummary;
    const text = output.querySelector("[data-test-output-text]");
    text.textContent = view.output === null ? "" : view.output;
    text.hidden = view.output === null || view.output === "";
    checkStale();
    clearTimeout(polling);
    if (view.state === "building") polling = setTimeout(follow, ${TEST_POLL_MS});
  };
  // A read that fails is tried again, a few times in a row at most: then the page stops, says why, and offers to follow again.
  const follow = async () => {
    let why;
    try {
      const response = await fetch("/_t3flare/settings/api/base/test", { credentials: "same-origin" });
      if (response.ok) {
        failures = 0;
        return show((await response.json()).view);
      }
      why = "the panel answered " + response.status + (response.status === 401 || response.status === 403 ? "; the sign-in may have expired" : "");
    } catch {
      why = "the panel could not be reached";
    }
    failures += 1;
    if (failures < ${TEST_POLL_FAILURES}) {
      polling = setTimeout(follow, ${TEST_POLL_RETRY_MS});
      return;
    }
    result.textContent = "Stopped following the test (" + why + "). It goes on in its Builder; Follow again reads it.";
    again.hidden = false;
  };
  again.addEventListener("click", () => {
    again.hidden = true;
    failures = 0;
    result.textContent = "Following the test again…";
    follow();
  });
  if (block.dataset.testState === "building") polling = setTimeout(follow, ${TEST_POLL_MS});
  if (box !== null) box.addEventListener("input", checkStale);
  checkStale();
  if (button === null || box === null) continue;
  button.addEventListener("click", async () => {
    result.textContent = "Asking the test Builder…";
    busy(button, true);
    const answer = await request("/_t3flare/settings/api/base/test", { imageSetup: box.value });
    busy(button, false);
    if (answer.response === undefined) {
      result.textContent = answer.error;
      button.focus();
      return;
    }
    const view = (await answer.response.json()).view;
    again.hidden = true;
    failures = 0;
    show(view);
    // What the test Builder answered: a test under way, or why none ran (an empty proposal has nothing to build).
    const line = timed(view.line);
    result.textContent = view.state === "building" ? "Testing the Image setup above; this shows its result when it ends." : line.charAt(0).toUpperCase() + line.slice(1) + ".";
    // The button was disabled while it asked: focus goes back to it, not to the page's top.
    button.focus();
  });
}
for (const button of document.querySelectorAll("button[data-mcp]")) {
  button.addEventListener("click", async () => {
    const change = JSON.parse(button.dataset.mcp);
    const response = await post("/_t3flare/settings/api/mcp", change, button);
    if (response === undefined) return;
    busy(button, false);
    const answer = await response.json().catch(() => undefined);
    if (answer && typeof answer.revision === "number") setRevision("harness", answer.revision);
    const group = button.closest(".server-access");
    if (group !== null) {
      for (const sibling of group.querySelectorAll("button[data-mcp]")) {
        const active = sibling === button;
        sibling.classList.toggle("btn-primary", active);
        sibling.setAttribute("aria-pressed", active ? "true" : "false");
      }
    }
    const card = button.closest("article");
    const pill = card?.querySelector("[data-server-status-pill]");
    if (pill !== null && pill !== undefined) {
      const mode = button.dataset.accessValue;
      pill.className = mode === "off" ? "pill" : "pill pill-ok";
      pill.textContent = mode === "off" ? "Disabled" : mode === "read" ? "Read-only" : "Read-write";
    }
  });
}
for (const select of document.querySelectorAll("select[data-mcp-exposure]")) {
  initSelect(select);
  select.addEventListener("change", async () => {
    const server = select.dataset.mcpExposure;
    const change = select.dataset.tool === undefined
      ? { op: "server", server, exposure: select.value }
      : { op: "server", server, toolExposure: { [select.dataset.tool]: select.value === "" ? null : select.value } };
    const response = await post("/_t3flare/settings/api/mcp", change, select);
    if (response === undefined) { revertSelect(select); return; }
    busy(select, false);
    commitSelect(select);
    const answer = await response.json().catch(() => undefined);
    if (answer && typeof answer.revision === "number") setRevision("harness", answer.revision);
    if (select.dataset.tool === undefined) {
      for (const toolSel of document.querySelectorAll('select[data-mcp-exposure="' + CSS.escape(server) + '"][data-tool]')) {
        const inherit = toolSel.querySelector('option[value=""]');
        if (inherit !== null) inherit.textContent = "Server's (" + select.value + ")";
      }
    }
  });
}
const fallbackText = (exposure, codemodeOff, searchOff) => {
  if (exposure === "codemode" && codemodeOff) return "Code mode is hidden: offered " + (searchOff ? "direct" : "deferred") + ".";
  if (exposure === "deferred" && searchOff) return "Tool search is hidden: offered direct.";
  return "";
};
const syncExtensionSave = (form) => {
  const saveBar = form.querySelector("[data-conditional-save]");
  if (saveBar === null) return;
  const hasVisibleField = [...form.querySelectorAll(".fields > .field")].some((f) => !f.hidden && !f.closest("details:not([open])"));
  const advOpen = [...form.querySelectorAll("details[data-advanced]")].some((d) => !d.hidden && d.open);
  saveBar.hidden = !(hasVisibleField || advOpen);
};
const syncToolsUi = () => {
  const codemodeSel = document.querySelector('select[data-tool-exposure="codemode"]:not([data-t3])');
  const searchSel = document.querySelector('select[data-tool-exposure="tool_search"]:not([data-t3])');
  const codemodeOff = codemodeSel !== null && codemodeSel.value === "hidden";
  const searchOff = searchSel !== null && searchSel.value === "hidden";
  const t3DefaultSel = document.querySelector('select[data-tool-exposure=""][data-t3]');
  const t3Default = t3DefaultSel !== null ? t3DefaultSel.value : "direct";
  for (const form of document.querySelectorAll("form[data-extension]")) {
    const toolSelects = [...form.querySelectorAll("select[data-tool-exposure]:not([data-t3])")];
    if (toolSelects.length === 0) continue;
    const on = toolSelects.some((sel) => sel.value !== "hidden");
    const pill = form.querySelector("[data-extension-pill]");
    if (pill !== null) {
      pill.className = on ? "pill pill-ok" : "pill";
      pill.textContent = on ? "On" : "Off";
      if (on) pill.removeAttribute("title");
      else pill.setAttribute("title", "Every tool hidden");
    }
    const offNote = form.querySelector("[data-off-note]");
    if (offNote !== null) offNote.hidden = on;
    for (const adv of form.querySelectorAll("details[data-requires-on]")) {
      adv.hidden = !on;
      for (const input of adv.querySelectorAll("[data-setting]")) input.disabled = !on;
    }
    for (const wrap of form.querySelectorAll("[data-shown-tool]")) {
      const needed = form.querySelector('select[data-tool-exposure="' + CSS.escape(wrap.dataset.shownTool) + '"]:not([data-t3])');
      const holds = needed !== null && needed.value !== "hidden";
      wrap.hidden = !holds;
      for (const input of wrap.querySelectorAll("[data-setting]")) input.disabled = !holds;
    }
    for (const sel of toolSelects) {
      const fb = form.querySelector('[data-tool-fallback="' + CSS.escape(sel.dataset.toolExposure) + '"]');
      if (fb === null) continue;
      const note = fallbackText(sel.value, codemodeOff, searchOff);
      fb.textContent = note;
      fb.hidden = note === "";
    }
    syncExtensionSave(form);
  }
  for (const sel of document.querySelectorAll("select[data-tool-exposure][data-t3]")) {
    const name = sel.dataset.toolExposure;
    if (name === "") continue;
    const noteEl = document.querySelector('[data-t3-note="' + CSS.escape(name) + '"]');
    const asksDirect = noteEl !== null && noteEl.dataset.t3AsksDirect === "1";
    const inherit = sel.querySelector('option[value=""]');
    if (inherit !== null && !asksDirect) inherit.textContent = "Default (" + t3Default + ")";
    if (noteEl !== null) {
      const effective = sel.value === "" ? (asksDirect ? "direct" : t3Default) : sel.value;
      const parts = [];
      if (noteEl.dataset.t3DirectOnly === "1") parts.push("Waits: never code mode only.");
      const fb = fallbackText(effective, codemodeOff, searchOff);
      if (fb !== "") parts.push(fb);
      const text = parts.join(" ");
      noteEl.textContent = text;
      noteEl.hidden = text === "";
    }
  }
};
// A tool's Exposure (built-in, or t3's: a tool's, or "" for the card's default), saved at once; "" clears a tool's own.
for (const select of document.querySelectorAll("select[data-tool-exposure]")) {
  initSelect(select);
  select.addEventListener("change", async () => {
    const tool = select.dataset.toolExposure;
    const value = select.value === "" ? null : select.value;
    const change = select.dataset.t3 === undefined ? { tools: { [tool]: value } } : tool === "" ? { t3: { exposure: value } } : { t3: { tools: { [tool]: value } } };
    const response = await post("/_t3flare/settings/api/tools", change, select);
    if (response === undefined) { revertSelect(select); return; }
    busy(select, false);
    commitSelect(select);
    const answer = await response.json().catch(() => undefined);
    if (answer && typeof answer.revision === "number") setRevision("harness", answer.revision);
    syncToolsUi();
  });
}
for (const button of document.querySelectorAll("button[data-tools-preset]")) {
  button.addEventListener("click", async () => {
    const preset = button.dataset.toolsPreset;
    const response = await post("/_t3flare/settings/api/tools", { preset }, button);
    if (response === undefined) return;
    busy(button, false);
    const answer = await response.json().catch(() => undefined);
    if (answer && typeof answer.revision === "number") setRevision("harness", answer.revision);
    const resolved = answer?.resolved;
    if (resolved && resolved.tools) {
      for (const sel of document.querySelectorAll("select[data-tool-exposure]:not([data-t3])")) {
        const next = resolved.tools[sel.dataset.toolExposure];
        if (typeof next === "string") { sel.value = next; commitSelect(sel); }
      }
    }
    if (resolved && resolved.t3) {
      const def = document.querySelector('select[data-tool-exposure=""][data-t3]');
      if (def !== null && typeof resolved.t3.exposure === "string") { def.value = resolved.t3.exposure; commitSelect(def); }
      for (const sel of document.querySelectorAll("select[data-tool-exposure][data-t3]")) {
        const name = sel.dataset.toolExposure;
        if (name === "") continue;
        const own = resolved.t3.tools && Object.prototype.hasOwnProperty.call(resolved.t3.tools, name) ? resolved.t3.tools[name] : "";
        sel.value = typeof own === "string" ? own : "";
        commitSelect(sel);
      }
    }
    syncToolsUi();
    notify("ok", "Applied the " + preset + " preset.");
  });
}
// Agent elicitation mode for the built-in Settings server (model, browser, native).
for (const select of document.querySelectorAll("select[data-agent-elicitation-mode]")) {
  initSelect(select);
  select.addEventListener("change", async () => {
    const body = { op: "server", server: "settings", elicitationMode: select.value };
    const response = await post("/_t3flare/settings/api/mcp", body, select);
    if (response === undefined) { revertSelect(select); return; }
    busy(select, false);
    commitSelect(select);
    const answer = await response.json().catch(() => undefined);
    if (answer && typeof answer.revision === "number") setRevision("harness", answer.revision);
  });
}
// The Owner clients' modes (ADR-0035's 2026-11-15 refinement): set here alone, at the client's next request.
for (const select of document.querySelectorAll("select[data-client-mode]")) {
  initSelect(select);
  select.addEventListener("change", async () => {
    const body = { key: select.dataset.clientKey, clientName: select.dataset.clientName, mode: select.value };
    const response = await post("/_t3flare/settings/api/mcp/clients", body, select);
    if (response === undefined) { revertSelect(select); return; }
    busy(select, false);
    commitSelect(select);
  });
}
for (const button of document.querySelectorAll("button[data-client-remove]")) {
  button.addEventListener("click", async () => {
    const response = await post("/_t3flare/settings/api/mcp/clients", { key: button.dataset.clientKey, clientName: button.dataset.clientName, remove: true }, button);
    if (response === undefined) return;
    const details = button.closest("details[data-owner-clients]");
    const row = button.closest("tr");
    const tbody = row?.parentElement;
    if (row !== null) row.remove();
    const remaining = tbody ? tbody.querySelectorAll("tr").length : 0;
    const countSpan = details?.querySelector("summary > span");
    if (countSpan !== null && countSpan !== undefined) countSpan.textContent = remaining + (remaining === 1 ? " client" : " clients");
    if (remaining === 0 && details !== null) {
      const wrap = details.querySelector(".table-wrap");
      if (wrap !== null) wrap.replaceWith(el("p", "No Owner client has called yet.", "empty-tools"));
    }
  });
}
// A Variables list's rows as [{ name, value, secret }]; a row with neither a name nor a value is skipped. A stored
// secret's row (data-variable-stored, its stored name) keeps its stored value while it has that name and Secret on
// (keepsStored): with an empty box it posts valueRedacted (ADR-0046). A stored secret renamed or turned plain needs its value typed again, and a
// name listed twice is refused here, before the save.
const keepsStored = (row) =>
  row.dataset.variableStored !== undefined &&
  row.querySelector("[data-variable-secret]").checked &&
  row.querySelector("[data-variable-name]").value.trim() === row.dataset.variableStored;
const variablesOf = (list) => {
  const variables = [];
  const seen = new Set();
  for (const row of list.querySelectorAll("[data-variable]")) {
    const name = row.querySelector("[data-variable-name]").value.trim();
    const value = row.querySelector("[data-variable-value]").value;
    const secret = row.querySelector("[data-variable-secret]").checked;
    const kept = keepsStored(row) && value === "";
    if (name === "" && value === "" && !kept) continue;
    if (seen.has(name)) throw new Error("The Variable " + JSON.stringify(name) + " is listed twice; keep one.");
    seen.add(name);
    if (!kept && value === "" && (row.dataset.variableStored !== undefined || row.hasAttribute("data-variable-unreadable"))) throw new Error("Type the value of " + JSON.stringify(name) + " again, or remove it.");
    variables.push(kept ? { name, value: "", secret: true, valueRedacted: true } : { name, value, secret });
  }
  return variables;
};
const settingsOf = (form) => {
  const settings = {};
  for (const input of form.querySelectorAll("[data-setting]")) {
    // A disabled field is not in use (a custom size's resources while no size is custom): its stored value stays.
    if (input.disabled) continue;
    const kind = input.dataset.kind;
    settings[input.dataset.setting] = kind === "boolean" ? input.checked : kind === "integer" || kind === "number" ? Number(input.value) : kind === "variables" ? variablesOf(input) : input.value;
  }
  return settings;
};
const variableControllers = new WeakMap();
for (const list of document.querySelectorAll('[data-kind="variables"]')) {
  const rows = list.querySelector("[data-variable-rows]");
  const setByT3flare = new Set((list.dataset.setByT3flare ?? "").split(" "));
  const reserved = (list.dataset.reservedPrefixes ?? "").split(" ").filter((prefix) => prefix !== "");
  const noted = (name) => setByT3flare.has(name) || reserved.some((prefix) => name.startsWith(prefix));
  const changed = () => list.dispatchEvent(new Event("input", { bubbles: true }));
  // A stored secret's box (readable or unreadable): kept while the row has its stored name and Secret on, so an
  // untouched secret never blocks edits to other Variables. Renamed or turned plain, its value must be typed again.
  const sync = (row) => {
    const box = row.querySelector("[data-variable-value]");
    const stored = row.dataset.variableStored !== undefined;
    const unreadable = row.hasAttribute("data-variable-unreadable");
    const keeps = keepsStored(row);
    if (stored) box.placeholder = keeps ? (unreadable ? ${JSON.stringify(UNREADABLE_PLACEHOLDER)} : ${JSON.stringify(KEPT_PLACEHOLDER)}) : ${JSON.stringify(RETYPE_PLACEHOLDER)};
    else box.placeholder = "value";
    box.required = stored && !keeps;
  };
  const wire = (row) => {
    const name = row.querySelector("[data-variable-name]");
    const note = row.querySelector("[data-variable-note]");
    const secret = row.querySelector("[data-variable-secret]");
    row.querySelector("[data-variable-remove]").addEventListener("click", () => { row.remove(); changed(); });
    name.addEventListener("input", () => { note.hidden = !noted(name.value.trim()); sync(row); });
    secret.addEventListener("change", () => {
      row.classList.toggle("is-secret", secret.checked);
      sync(row);
    });
  };
  for (const row of rows.querySelectorAll("[data-variable]")) wire(row);
  list.querySelector("[data-variable-add]").addEventListener("click", () => {
    const row = list.querySelector("[data-variable-template]").content.firstElementChild.cloneNode(true);
    rows.append(row);
    wire(row);
    row.querySelector("[data-variable-name]").focus();
    changed();
  });
  variableControllers.set(list, {
    snapshot: () =>
      [...rows.querySelectorAll("[data-variable]")].map((row) => ({
        name: row.querySelector("[data-variable-name]").value,
        value: row.querySelector("[data-variable-value]").value,
        secret: row.querySelector("[data-variable-secret]").checked,
        stored: row.dataset.variableStored,
        unreadable: row.hasAttribute("data-variable-unreadable"),
      })),
    restore: (saved) => {
      rows.replaceChildren();
      for (const item of saved) {
        const row = list.querySelector("[data-variable-template]").content.firstElementChild.cloneNode(true);
        const nameInput = row.querySelector("[data-variable-name]");
        const valueBox = row.querySelector("[data-variable-value]");
        const secretBox = row.querySelector("[data-variable-secret]");
        const note = row.querySelector("[data-variable-note]");
        nameInput.value = item.name;
        valueBox.value = item.value;
        secretBox.checked = item.secret;
        row.classList.toggle("is-secret", item.secret);
        if (item.stored !== undefined) row.dataset.variableStored = item.stored;
        if (item.unreadable) {
          row.setAttribute("data-variable-unreadable", "");
          const warn = el("p", ${JSON.stringify(UNREADABLE_NOTE)}, "hint variable-note variable-unreadable");
          warn.setAttribute("role", "note");
          row.append(warn);
        }
        note.hidden = !noted(item.name.trim());
        rows.append(row);
        wire(row);
        sync(row);
      }
    },
  });
}
// A ports field (SPI-1364) is checked where it is typed, as the API checks it, so a bad list is shown at the field. An
// opt-in one (SPI-1390, \`data-off\`) may be empty: no list at all.
const portsProblem = (input) => {
  const words = input.value.split(/[\\s,]+/).filter((word) => word !== "");
  if (words.length === 0) return input.dataset.off === "1" ? "" : "List at least one port.";
  const reserved = JSON.parse(input.dataset.reserved ?? "{}");
  for (const word of words) {
    if (!/^\\d+$/.test(word) || Number(word) < 1 || Number(word) > 65535) return word + " is not a port from 1 to 65535.";
    const use = reserved[String(Number(word))];
    if (use !== undefined) return "Port " + Number(word) + " is reserved by t3flare for " + use + ".";
  }
  const count = new Set(words.map(Number)).size;
  const most = Number(input.dataset.maxCount);
  return count > most ? "At most " + most + " ports, not " + count + "." : "";
};
for (const input of document.querySelectorAll('[data-kind="ports"]')) {
  const check = () => input.setCustomValidity(portsProblem(input));
  input.addEventListener("input", check);
  check();
}
const watchUnsaved = (form) => trackFormDirty(form);
// A contextual setting (ADR-0049 §6) shows while its condition holds, as the inputs it names change: one of them
// holding a value (a custom size's resources while the Container size is custom), or one having
// text (a setup's time limit while it has a script). Hidden, it is disabled, so a save never sends it.
const showContextual = (form) => {
  const valueOf = (key) => form.querySelector('[data-setting="' + key + '"]')?.value ?? "";
  for (const wrap of form.querySelectorAll("[data-shown-when]")) {
    const keys = wrap.dataset.shownWhen.split(" ");
    const holds = wrap.hasAttribute("data-shown-filled")
      ? keys.some((key) => valueOf(key).trim() !== "")
      : keys.some((key) => valueOf(key) === wrap.dataset.shownEquals);
    wrap.hidden = !holds;
    for (const input of wrap.querySelectorAll("[data-setting]")) input.disabled = !holds;
  }
};
const snapshotEnvironmentForm = (form, previous) => {
  const fields = new Map();
  const variables = new Map();
  for (const input of form.querySelectorAll("[data-setting]")) {
    if (input.dataset.kind === "variables") {
      const ctrl = variableControllers.get(input);
      if (ctrl !== undefined) variables.set(input, ctrl.snapshot());
    } else if (input.disabled && previous !== undefined && previous.fields.has(input.dataset.setting)) {
      const prior = previous.fields.get(input.dataset.setting);
      fields.set(input.dataset.setting, prior);
      if (input.type === "checkbox") input.checked = Boolean(prior);
      else input.value = typeof prior === "string" ? prior : "";
    } else {
      fields.set(input.dataset.setting, input.type === "checkbox" ? input.checked : input.value);
    }
  }
  return { fields, variables };
};
for (const form of document.querySelectorAll("form[data-environment]")) {
  const save = form.querySelector("[data-save]");
  const discard = form.querySelector("[data-discard]");
  // The cost table follows the size and budget inputs before a save: the budget column, the current row, the summary.
  const size = form.querySelector('[data-setting="containerSize"]');
  const budget = form.querySelector('[data-setting="containerBudget"]');
  form.addEventListener("input", () => showContextual(form));
  form.addEventListener("change", () => showContextual(form));
  watchUnsaved(form);
  let savedBaseline = snapshotEnvironmentForm(form);
  const resource = (key) => Number(form.querySelector('[data-setting="' + key + '"]')?.value);
  // The custom row is priced from the resources as typed, before a save.
  const priceCustom = () => {
    const row = document.querySelector('tr[data-size="custom"]');
    if (row === null) return;
    const vcpu = resource("customVcpu"), mib = resource("customMemoryMib"), mb = resource("customDiskMb");
    if (![vcpu, mib, mb].every((value) => Number.isFinite(value) && value > 0)) return;
    const per = vcpu * Number(row.dataset.vcpuHour) + (mib / 1024) * Number(row.dataset.gibHour) + (mb / 1000) * Number(row.dataset.gbHour);
    row.dataset.perHour = String(per);
    row.querySelector("[data-resource=vcpu]").textContent = String(vcpu);
    row.querySelector("[data-resource=memory]").textContent = Number((mib / 1024).toFixed(2)) + " GiB";
    row.querySelector("[data-resource=disk]").textContent = mb / 1000 + " GB";
    row.querySelector("[data-container-hour]").textContent = "$" + per.toFixed(3);
  };
  const cost = () => {
    priceCustom();
    // An empty budget is off (0, SPI-1386): no cap, so the column says so and the summary prices one Container.
    // Input the browser refuses (a letter leaves the value empty, as off does) leaves the preview as it was.
    if (budget === null || !budget.validity.valid) return;
    const count = Number(budget.value);
    if (!Number.isInteger(count) || count < 0) return;
    const off = count === 0;
    const containers = count + (count === 1 ? " Container" : " Containers");
    const headText = off ? ${JSON.stringify(NO_BUDGET_HEAD)} : containers + ", an hour";
    const head = document.querySelector("[data-budget-head]");
    if (head !== null) head.textContent = headText;
    let current = null;
    for (const row of document.querySelectorAll("tr[data-per-hour]")) {
      const per = Number(row.dataset.perHour);
      row.querySelector("[data-budget-hour]").textContent = off ? ${JSON.stringify(NO_BUDGET_CELL)} : "$" + (per * count).toFixed(2);
      row.querySelector("[data-budget-cell]").dataset.label = headText;
      if (size !== null && row.dataset.size === size.value) { row.setAttribute("aria-current", "true"); current = row; }
      else row.removeAttribute("aria-current");
    }
    const budgetLine = document.querySelector("[data-budget-note]");
    if (budgetLine !== null) budgetLine.textContent = off ? ${JSON.stringify(NO_BUDGET_NOTE)} : ${JSON.stringify(BUDGET_NOTE[0])} + count + ${JSON.stringify(BUDGET_NOTE[1])};
    const now = document.querySelector("[data-cost-now]");
    if (now !== null && current !== null) now.textContent = off
      ? ${JSON.stringify(NO_BUDGET_NOW[0])} + "$" + Number(current.dataset.perHour).toFixed(3) + ${JSON.stringify(NO_BUDGET_NOW[1])} + current.dataset.size + ${JSON.stringify(NO_BUDGET_NOW[2])}
      : "With these settings, at most $" + (Number(current.dataset.perHour) * count).toFixed(2) + " an hour: " + containers + " of " + current.dataset.size + ", every vCPU busy.";
  };
  for (const input of [size, budget, ...form.querySelectorAll("[data-custom-resource] [data-setting]")]) if (input !== null) { input.addEventListener("input", cost); input.addEventListener("change", cost); }
  if (discard !== null) {
    discard.addEventListener("click", () => {
      if (save !== null && save.getAttribute("aria-busy") === "true") return;
      for (const input of form.querySelectorAll("[data-setting]")) {
        if (input.dataset.kind === "variables") {
          const ctrl = variableControllers.get(input);
          const savedRows = savedBaseline.variables.get(input);
          if (ctrl !== undefined && savedRows !== undefined) ctrl.restore(savedRows);
        } else {
          const value = savedBaseline.fields.get(input.dataset.setting);
          if (input.type === "checkbox") input.checked = Boolean(value);
          else input.value = typeof value === "string" ? value : "";
          if (input.dataset.kind === "ports") input.setCustomValidity(portsProblem(input));
        }
      }
      showContextual(form);
      if (size !== null || budget !== null) cost();
      const setupBox = form.querySelector("#environment-imageSetup");
      if (setupBox !== null) setupBox.dispatchEvent(new Event("input", { bubbles: false }));
      markFormClean(form, "");
    });
  }
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!form.reportValidity()) return;
    let settings;
    try {
      settings = settingsOf(form);
    } catch (error) {
      notify("err", error.message);
      return;
    }
    if (discard !== null) discard.disabled = true;
    const response = await post("/_t3flare/settings/api/environment", { settings }, save);
    if (response === undefined) {
      updateFormDirty(form);
      return;
    }
    busy(save, false);
    const answer = await response.json().catch(() => undefined);
    if (answer && typeof answer.revision === "number") setRevision("environment", answer.revision);
    if (Object.prototype.hasOwnProperty.call(settings, "containerBudget")) {
      const runningBudget = document.querySelector("[data-running-budget]");
      const resolvedBudget = answer && answer.resolved && typeof answer.resolved.containerBudget === "number" ? answer.resolved.containerBudget : settings.containerBudget;
      if (runningBudget !== null && typeof resolvedBudget === "number")
        runningBudget.textContent = resolvedBudget === 0 ? " running, no budget" : " of " + resolvedBudget;
    }
    for (const row of form.querySelectorAll("[data-variable]")) {
      const name = row.querySelector("[data-variable-name]").value.trim();
      const valueBox = row.querySelector("[data-variable-value]");
      const secret = row.querySelector("[data-variable-secret]").checked;
      if (name === "" && valueBox.value === "" && row.dataset.variableStored === undefined) { row.remove(); continue; }
      const keptUnreadable = row.hasAttribute("data-variable-unreadable") && keepsStored(row) && valueBox.value === "";
      if (keptUnreadable) {
        valueBox.placeholder = ${JSON.stringify(UNREADABLE_PLACEHOLDER)};
        valueBox.required = false;
      } else if (secret && name !== "") {
        row.dataset.variableStored = name;
        row.removeAttribute("data-variable-unreadable");
        row.querySelector(".variable-unreadable")?.remove();
        valueBox.value = "";
        valueBox.placeholder = ${JSON.stringify(KEPT_PLACEHOLDER)};
        valueBox.required = false;
      } else {
        delete row.dataset.variableStored;
        row.removeAttribute("data-variable-unreadable");
        row.querySelector(".variable-unreadable")?.remove();
        valueBox.placeholder = "value";
        valueBox.required = false;
      }
    }
    savedBaseline = snapshotEnvironmentForm(form, savedBaseline);
    if (size !== null || budget !== null) cost();
    markFormClean(form, answer && answer.unchanged ? "No changes" : "Saved");
  });
}
// The Settings server's limits (SPI-1322): every limit posted as one change to its entry; one at its value moves nothing.
// Only the limits typed over are posted, so one save never pins the rest: a limit left alone keeps following t3flare's
// default.
for (const form of document.querySelectorAll("form[data-mcp-limits]")) {
  const save = form.querySelector("[data-save]");
  const section = form.closest("details");
  if (section !== null && section.id !== "" && location.hash === "#" + section.id) { section.open = true; section.scrollIntoView({ block: "start" }); }
  watchUnsaved(form);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!form.reportValidity()) return;
    let limits;
    try {
      const typed = settingsOf(form);
      limits = {};
      for (const input of form.querySelectorAll("[data-setting]")) {
        if (Number(input.value) !== Number(input.defaultValue)) limits[input.dataset.setting] = typed[input.dataset.setting];
      }
    } catch (error) {
      notify("err", error.message);
      return;
    }
    if (Object.keys(limits).length === 0) { notify("ok", "Nothing to save: every limit is as it was."); markFormClean(form); return; }
    const response = await post("/_t3flare/settings/api/mcp", { op: "server", server: form.dataset.mcpLimits, limits }, save);
    if (response === undefined) return;
    busy(save, false);
    const answer = await response.json().catch(() => undefined);
    if (answer && typeof answer.revision === "number") setRevision("harness", answer.revision);
    for (const input of form.querySelectorAll("[data-setting]")) input.defaultValue = input.value;
    markFormClean(form, "Saved");
  });
}
for (const form of document.querySelectorAll("form[data-extension]")) {
  const save = form.querySelector("[data-save]");
  const extra = form.querySelector("[data-extension-extra]");
  const switched = form.querySelector("[data-enabled]");
  const syncExtensionExtra = (on) => {
    if (extra === null) return;
    extra.hidden = !on;
    for (const wrap of extra.querySelectorAll("[data-shown-extension]")) {
      wrap.hidden = !on;
      for (const input of wrap.querySelectorAll("[data-setting]")) input.disabled = !on;
    }
    for (const adv of extra.querySelectorAll("details[data-requires-on]")) {
      adv.hidden = !on;
      for (const input of adv.querySelectorAll("[data-setting]")) input.disabled = !on;
    }
    syncExtensionSave(form);
  };
  for (const adv of form.querySelectorAll("details[data-advanced]")) {
    adv.addEventListener("toggle", () => syncExtensionSave(form));
  }
  syncExtensionSave(form);
  if (switched !== null) {
    switched.addEventListener("change", async () => {
      const on = switched.checked;
      const response = await post("/_t3flare/settings/api/extensions", { extension: form.dataset.extension, enabled: on }, switched);
      if (response === undefined) { switched.checked = !on; return; }
      busy(switched, false);
      const answer = await response.json().catch(() => undefined);
      if (answer && typeof answer.revision === "number") setRevision("harness", answer.revision);
      syncExtensionExtra(on);
      updateFormDirty(form);
    });
  }
  watchUnsaved(form);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!form.reportValidity()) return;
    const change = { extension: form.dataset.extension };
    const settings = settingsOf(form);
    if (Object.keys(settings).length > 0) change.settings = settings;
    if (switched !== null) change.enabled = switched.checked;
    const response = await post("/_t3flare/settings/api/extensions", change, save);
    if (response === undefined) return;
    busy(save, false);
    const answer = await response.json().catch(() => undefined);
    if (answer && typeof answer.revision === "number") setRevision("harness", answer.revision);
    markFormClean(form, "Saved");
  });
}
// Environment skills (SPI-1148, #368): every answer is built with textContent and createElement, never as HTML.
const skillAgents = ${JSON.stringify(SKILL_AGENTS)};
const skillAgentLabels = ${JSON.stringify(SKILL_AGENT_LABELS)};
const formatScopeLabel = (scope) => (scope === "all" ? "All agents" : scope.map((id) => skillAgentLabels[id] ?? id).join(", "));
const parseStoredScope = (raw) => (raw === "all" || raw === "" ? "all" : raw.split(",").filter(Boolean));
const readScopePicker = (picker) => {
  const allBox = picker.querySelector("input[data-scope-all]");
  if (allBox !== null && allBox.checked) return "all";
  return skillAgents.filter((id) => picker.querySelector('input[data-scope-agent="' + id + '"]')?.checked === true);
};
const writeScopePicker = (picker, scope) => {
  const allBox = picker.querySelector("input[data-scope-all]");
  const isAll = scope === "all";
  const selected = new Set(isAll ? [] : scope);
  if (allBox !== null) allBox.checked = isAll;
  for (const box of picker.querySelectorAll("input[data-scope-agent]")) box.checked = !isAll && selected.has(box.dataset.scopeAgent);
};
const renderScopeBadges = (container, scope) => {
  if (scope === "all") {
    container.replaceChildren(el("span", "All agents", "tag tag-scope-all"));
    return;
  }
  container.replaceChildren(...scope.map((id) => el("span", skillAgentLabels[id] ?? id, "tag tag-scope")));
};
const wireScopePicker = (picker, emptyMessage) => {
  const allBox = picker.querySelector("input[data-scope-all]");
  const agentBoxes = [...picker.querySelectorAll("input[data-scope-agent]")];
  const errEl = picker.querySelector("[data-scope-error]");
  const syncError = () => {
    const scope = readScopePicker(picker);
    const empty = Array.isArray(scope) && scope.length === 0;
    if (errEl !== null) {
      errEl.textContent = empty ? emptyMessage : "";
      errEl.hidden = !empty;
    }
    return !empty;
  };
  if (allBox !== null) {
    allBox.addEventListener("change", () => {
      if (allBox.checked) {
        for (const box of agentBoxes) box.checked = false;
      }
      syncError();
    });
  }
  for (const box of agentBoxes) {
    box.addEventListener("change", () => {
      if (box.checked && allBox !== null) allBox.checked = false;
      syncError();
    });
  }
  return { syncError };
};
const formatBytes = (bytes, sep = " ") => (bytes < 1024 ? bytes + sep + "B" : bytes < 1048576 ? (bytes / 1024).toFixed(1) + sep + "KiB" : (bytes / 1048576).toFixed(1) + sep + "MiB");
const show = (out, ...nodes) => { out.replaceChildren(...nodes); };
const failed = (out, text) => show(out, el("p", text, "err"));
const getJson = async (path) => {
  const response = await fetch(path, { credentials: "same-origin" });
  if (!response.ok) throw new Error("Refused (" + response.status + "): " + (await response.text()).trim());
  return response.json();
};
const preview = document.querySelector("[data-skill-preview]");
const installing = document.querySelector("form[data-skill-install]");
if (installing !== null && preview !== null) {
  const installPicker = installing.querySelector("[data-scope-picker]");
  const installPickerCtrl = installPicker === null ? null : wireScopePicker(installPicker, "Select at least one agent, or leave All agents checked and disable the skill after installing.");
  installing.addEventListener("submit", async (event) => {
    event.preventDefault();
    const source = installing.querySelector("[name=source]").value.trim();
    show(preview, el("p", "Reading " + source + " from GitHub…"));
    const response = await post("/_t3flare/settings/api/skills/preview", { source }, installing.querySelector("[type=submit]"));
    busy(installing.querySelector("[type=submit]"), false);
    if (response === undefined) { show(preview); return; }
    const answer = await response.json();
    const nodes = [el("p", answer.repo + " at " + answer.commit.slice(0, 7) + (answer.ref === null ? " (the default branch)" : " (" + answer.ref + ")") + ". " + answer.note)];
    if (answer.how === "unauthenticated") nodes.push(el("p", "Read without a token, from GitHub's shared limit of 60 an hour.", "note"));
    const picks = [];
    for (const skill of answer.skills) {
      const row = el("label", undefined, "skill-pick");
      const box = el("input");
      box.type = "checkbox";
      box.value = skill.path;
      const blocked = skill.problems.length > 0 || skill.unchanged === true;
      box.disabled = blocked;
      box.checked = !blocked;
      const text = el("span");
      text.append(el("strong", skill.name), el("span", " " + skill.description));
      const notes = [skill.files + (skill.files === 1 ? " file, " : " files, ") + formatBytes(skill.bytes)];
      if (skill.unchanged === true) notes.push("unchanged: installed with these files from this source");
      if (skill.replaces !== undefined) notes.push("replaces " + skill.name + " from " + skill.replaces.repo + (skill.replaces.path === "" ? "" : "/" + skill.replaces.path) + " at " + skill.replaces.commit);
      for (const problem of skill.problems) notes.push("cannot be installed: " + problem);
      text.append(el("span", notes.join("; "), skill.problems.length > 0 ? "note err" : "note"));
      row.append(box, text);
      picks.push(box);
      nodes.push(row);
    }
    for (const skip of answer.unreadable) nodes.push(el("p", (skip.path || "SKILL.md") + ": " + skip.message, "note"));
    if (answer.internal > 0) nodes.push(el("p", answer.internal + " internal skills left out; name one with owner/repo@skill.", "note"));
    if (answer.omitted > 0) nodes.push(el("p", answer.omitted + " more SKILL.md files not read; name a folder with a tree URL.", "note"));
    const install = el("button", "Install selected", "btn btn-primary btn-sm");
    install.type = "button";
    install.addEventListener("click", async () => {
      const folders = picks.filter((box) => box.checked).map((box) => box.value);
      if (folders.length === 0) { notify("err", "Pick at least one skill."); return; }
      const agents = installPicker === null ? "all" : readScopePicker(installPicker);
      if (Array.isArray(agents) && agents.length === 0) {
        installPickerCtrl?.syncError();
        notify("err", "Select at least one agent before installing.");
        return;
      }
      const installed = await post("/_t3flare/settings/api/skills/install", { source, commit: answer.commit, folders, agents }, install);
      busy(install, false);
      if (installed === undefined) return;
      const result = await installed.json();
      const lines = result.results.map((entry) => entry.name + ": " + (entry.error === undefined ? entry.action : entry.error));
      notify(result.results.every((entry) => entry.error === undefined) ? "ok" : "err", lines.join(" · "));
      if (result.results.some((entry) => entry.error === undefined)) setTimeout(done, 1500);
    });
    nodes.push(install);
    show(preview, ...nodes);
  });
}
for (const editor of document.querySelectorAll("[data-skill-scope-editor]")) {
  const name = editor.dataset.skillScopeEditor;
  const toggle = document.querySelector('button[data-skill-scope-toggle="' + CSS.escape(name) + '"]');
  const badges = document.querySelector('[data-skill-scope-badges="' + CSS.escape(name) + '"]');
  const picker = editor.querySelector("[data-scope-picker]");
  const saveBtn = editor.querySelector("[data-scope-save]");
  const cancelBtn = editor.querySelector("[data-scope-cancel]");
  if (picker === null) continue;
  const ctrl = wireScopePicker(picker, "Select at least one agent, or use the enable/disable switch above to turn this skill off for every agent.");
  const closeEditor = () => {
    writeScopePicker(picker, parseStoredScope(editor.dataset.skillScope || "all"));
    ctrl.syncError();
    editor.hidden = true;
    toggle?.setAttribute("aria-expanded", "false");
  };
  toggle?.addEventListener("click", () => {
    if (editor.hidden) {
      writeScopePicker(picker, parseStoredScope(editor.dataset.skillScope || "all"));
      ctrl.syncError();
      editor.hidden = false;
      toggle.setAttribute("aria-expanded", "true");
    } else {
      closeEditor();
    }
  });
  cancelBtn?.addEventListener("click", closeEditor);
  saveBtn?.addEventListener("click", async () => {
    const agents = readScopePicker(picker);
    if (!ctrl.syncError() || (Array.isArray(agents) && agents.length === 0)) return;
    const response = await post("/_t3flare/settings/api/skills/agents", { name, agents }, saveBtn);
    busy(saveBtn, false);
    if (response === undefined) return;
    editor.dataset.skillScope = agents === "all" ? "all" : agents.join(",");
    if (badges !== null) renderScopeBadges(badges, agents);
    editor.hidden = true;
    toggle?.setAttribute("aria-expanded", "false");
    notify("ok", name + ": agent scope set to " + formatScopeLabel(agents) + ".");
  });
}
const outOf = (name) => document.querySelector('[data-skill-out="' + CSS.escape(name) + '"]');
// The updates the last checks found, by skill name. An update leaves the others' found updates in place, and the page
// reloads (for its totals) only once none is left. One check or update runs at a time: while one does, every check and
// update control is disabled, so a re-check never swaps a found update out from under its running update.
const foundUpdates = new Map();
const updateAll = document.querySelector("button[data-skill-update-all]");
let skillsLocked = false;
let updatedInPlace = false;
let reloading = false;
// Once a reload is due the lock stays held, so no check starts only to be cut off by it.
const lockSkills = (on) => {
  skillsLocked = on || reloading;
  for (const button of document.querySelectorAll("button[data-skill-check]")) button.disabled = skillsLocked;
  for (const entry of foundUpdates.values()) entry.button.disabled = skillsLocked;
  if (updateAll !== null) updateAll.disabled = skillsLocked;
};
const showFoundUpdates = () => {
  if (updateAll === null) return;
  updateAll.hidden = foundUpdates.size === 0;
  updateAll.textContent = "Update all (" + foundUpdates.size + ")";
};
const reloadWhenNoneLeft = () => {
  showFoundUpdates();
  if (!updatedInPlace || foundUpdates.size > 0) return;
  reloading = true;
  setTimeout(done, 1500);
};
// Runs one check or update under the lock; false when another holds it.
const withSkillsLock = async (work) => {
  if (skillsLocked) return false;
  lockSkills(true);
  try { await work(); } finally { lockSkills(false); }
  return true;
};
// A found update's row: its summary, and an error and its button while it is still to be applied.
const showFound = (entry, ...before) => show(entry.out, ...before, entry.summary, entry.button);
for (const button of document.querySelectorAll("button[data-skill-view]")) {
  button.addEventListener("click", async () => {
    const name = button.dataset.skillView;
    const out = outOf(name);
    try {
      const view = await getJson("/_t3flare/settings/api/skills/view?name=" + encodeURIComponent(name));
      const list = el("ul");
      for (const file of view.files) {
        const item = el("li");
        if (file.url.startsWith("https://github.com/")) {
          const link = el("a", file.path);
          link.href = file.url;
          link.rel = "noopener noreferrer";
          link.target = "_blank";
          item.append(link, el("span", " " + formatBytes(file.size)));
        } else item.textContent = file.path + " " + formatBytes(file.size);
        list.append(item);
      }
      // A found update stays under the view, still applicable.
      const kept = foundUpdates.get(name);
      if (kept === undefined) show(out, el("pre", view.skillMd), list);
      else showFound(kept, el("pre", view.skillMd), list);
    } catch (error) {
      const kept = foundUpdates.get(name);
      if (kept === undefined) failed(out, error.message);
      else showFound(kept, el("p", error.message, "err"));
    }
  });
}
// One found update, applied: { text } when it was, { error } when it was not.
const updateOne = async (name) => {
  const entry = foundUpdates.get(name);
  // aria-busy alone: the lock already holds the button disabled.
  entry.button.setAttribute("aria-busy", "true");
  const answer = await request("/_t3flare/settings/api/skills/update", { name, commit: entry.commit });
  entry.button.setAttribute("aria-busy", "false");
  const updated = answer.error === undefined ? await answer.response.json().catch(() => undefined) : undefined;
  if (updated === undefined) {
    const error = answer.error ?? "The panel's answer could not be read; reload to see whether it was updated.";
    showFound(entry, el("p", error, "err"));
    return { error: name + ": " + error };
  }
  foundUpdates.delete(name);
  showFoundUpdates();
  updatedInPlace = true;
  const from = updated.from.slice(0, 7);
  const to = updated.to.slice(0, 7);
  const ident = document.querySelector('[data-skill-row="' + CSS.escape(name) + '"] .ident');
  if (ident !== null) ident.textContent = to;
  show(entry.out, el("p", "Updated from " + from + " to " + to + "."));
  return { text: name + " updated from " + from + " to " + to + "." };
};
const report = (outcomes) => {
  if (outcomes.length > 0) notify(outcomes.every((outcome) => outcome.error === undefined) ? "ok" : "err", outcomes.map((outcome) => outcome.error ?? outcome.text).join(" · "));
  reloadWhenNoneLeft();
};
if (updateAll !== null) {
  updateAll.addEventListener("click", () => withSkillsLock(async () => {
    const outcomes = [];
    for (const name of [...foundUpdates.keys()]) outcomes.push(await updateOne(name));
    report(outcomes);
  }));
}
for (const button of document.querySelectorAll("button[data-skill-check]")) {
  button.addEventListener("click", () => withSkillsLock(async () => {
    const name = button.dataset.skillCheck;
    const response = await post("/_t3flare/settings/api/skills/check", name === "" ? {} : { names: [name] }, button);
    busy(button, false);
    if (response === undefined) return;
    const answer = await response.json();
    for (const result of answer.results) {
      const out = outOf(result.name);
      const kept = foundUpdates.get(result.name);
      // A failed re-check keeps the update an earlier check found.
      if (result.status !== "current" && result.status !== "update") {
        if (kept !== undefined) showFound(kept, el("p", result.message, "err"));
        else if (out !== null) failed(out, result.message);
        continue;
      }
      foundUpdates.delete(result.name);
      if (out === null) continue;
      if (result.status === "current") { show(out, el("p", "Up to date at " + result.from + ".")); continue; }
      const parts = [["added", result.added], ["changed", result.changed], ["removed", result.removed]].filter(([, paths]) => paths.length > 0).map(([what, paths]) => what + ": " + paths.join(", "));
      const update = el("button", "Update to " + result.to, "btn btn-primary btn-sm");
      update.type = "button";
      const summary = el("p", "An update: " + result.from + " → " + result.to + ". " + (parts.length === 0 ? "" : parts.join("; ") + "."));
      const entry = { commit: result.commit, out, button: update, summary };
      foundUpdates.set(result.name, entry);
      update.addEventListener("click", () => withSkillsLock(async () => report([await updateOne(result.name)])));
      showFound(entry);
    }
    reloadWhenNoneLeft();
    if (answer.how === "unauthenticated") notify("ok", "Checked without a token, from GitHub's shared limit of 60 an hour." + (answer.note === undefined ? "" : " " + answer.note));
    else if (answer.note !== undefined) notify("ok", answer.note);
  }));
}
const syncSkillTotals = () => {
  const rows = [...document.querySelectorAll("[data-skill-row]")];
  const count = rows.length;
  let enabled = 0, bytes = 0, disabledBytes = 0;
  for (const row of rows) {
    const size = Number(row.dataset.skillBytes || 0);
    const on = row.querySelector("input[data-skill-enable]")?.checked === true;
    bytes += size;
    if (on) enabled += 1;
    else disabledBytes += size;
  }
  const disabled = count - enabled;
  const totals = document.querySelector("[data-skill-totals]");
  if (totals !== null) {
    const maxBytes = Number(totals.dataset.skillMaxBytes || 0);
    totals.textContent = count + (count === 1 ? " skill" : " skills") + " (" + enabled + " enabled, " + disabled + " disabled); " + formatBytes(bytes) + " of " + formatBytes(maxBytes) + (disabled === 0 ? "" : ", " + formatBytes(disabledBytes) + " of it disabled") + ". Disabled skills count toward the limit.";
  }
  const sideCount = document.querySelector("[data-skills-count]");
  if (sideCount !== null) sideCount.textContent = String(count);
};
for (const button of document.querySelectorAll("button[data-skill-remove]")) {
  button.addEventListener("click", async () => {
    const name = button.dataset.skillRemove;
    const response = await post("/_t3flare/settings/api/skills/remove", { name }, button);
    if (response === undefined) return;
    const answer = await response.json().catch(() => undefined);
    if (answer && typeof answer.revision === "number") setRevision("environment", answer.revision);
    foundUpdates.delete(name);
    showFoundUpdates();
    const row = button.closest("[data-skill-row]");
    if (row !== null) row.remove();
    syncSkillTotals();
    const list = document.querySelector("[data-skill-list]");
    if (list !== null && list.querySelectorAll("[data-skill-row]").length === 0) {
      const empty = el("div", undefined, "empty");
      empty.append(el("h3", "No Environment skills"), el("p", "Install one from GitHub below. Agents in its scope across every Project get it at their next turn."));
      list.replaceChildren(empty);
      document.querySelector(".head-actions")?.remove();
    }
  });
}
for (const input of document.querySelectorAll("input[data-skill-enable]")) {
  input.addEventListener("change", async () => {
    const enabled = input.checked;
    const response = await post("/_t3flare/settings/api/skills/enable", { name: input.dataset.skillEnable, enabled }, input);
    if (response === undefined) { input.checked = !enabled; return; }
    busy(input, false);
    const answer = await response.json().catch(() => undefined);
    if (answer && typeof answer.revision === "number") setRevision("environment", answer.revision);
    const pill = input.closest("[data-skill-row]")?.querySelector("[data-skill-disabled-pill]");
    if (pill !== null && pill !== undefined) pill.hidden = enabled;
    syncSkillTotals();
  });
}
const format = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
for (const time of document.querySelectorAll("time[data-local]")) {
  const at = new Date(time.getAttribute("datetime"));
  if (!Number.isNaN(at.getTime())) { time.title = time.textContent; time.textContent = format.format(at); }
}
// The audit log's older pages (SPI-1366): each Show older reads the next page and adds its rows, as page.ts renders them.
const older = document.querySelector("button[data-audit-older]");
const auditRows = document.querySelector("tbody[data-audit-rows]");
const auditNote = document.querySelector("[data-audit-note]");
const auditLabels = ${JSON.stringify(ENTITY_LABELS)};
const cell = (label, className, child) => {
  const td = el("td", undefined, className);
  td.dataset.label = label;
  const div = el("div");
  div.append(child);
  td.append(div);
  return td;
};
if (older !== null && auditRows !== null) {
  // Kept focusable while it reads (aria-disabled, not disabled), so keyboard focus stays on it; once the whole log is
  // shown, the button goes and focus moves to the note that says so.
  let reading = false;
  older.addEventListener("click", async () => {
    if (reading) return;
    reading = true;
    older.setAttribute("aria-disabled", "true");
    older.setAttribute("aria-busy", "true");
    auditNote.textContent = "Reading older changes…";
    try {
      const page = await getJson(${JSON.stringify(AUDIT_API_PATH)} + "?before=" + encodeURIComponent(older.dataset.before));
      for (const entry of page.entries) {
        const at = new Date(entry.at);
        const time = el("time", format.format(at));
        time.dateTime = at.toISOString();
        time.title = at.toISOString().slice(0, 16).replace("T", " ") + " UTC";
        const row = el("tr");
        row.append(
          cell("When", "when", time),
          cell("Who", "who", document.createTextNode(entry.caller)),
          cell("Settings", undefined, document.createTextNode(auditLabels[entry.entity] ?? String(entry.entity))),
          cell("Action", undefined, el("code", entry.action)),
          cell("Target", "target", document.createTextNode(entry.target)),
          cell("Change", "change-cell", el("code", JSON.stringify(entry.after ?? null), "change")),
        );
        auditRows.append(row);
      }
      const shown = auditRows.children.length;
      if (page.before === undefined) {
        older.remove();
        auditNote.textContent = "All " + shown + " changes kept are shown.";
        const desc = document.querySelector("[data-audit-desc]");
        if (desc !== null) desc.textContent = "Every change kept, newest first.";
        const count = document.querySelector("[data-audit-count]");
        if (count !== null) count.textContent = String(shown);
        auditNote.focus();
      } else {
        older.dataset.before = String(page.before);
        auditNote.textContent = shown + " changes shown; older ones remain.";
      }
    } catch (error) {
      auditNote.textContent = error && error.message ? error.message : String(error);
    } finally {
      reading = false;
      older.removeAttribute("aria-disabled");
      older.removeAttribute("aria-busy");
    }
  });
}
const activeNav = document.querySelector(".nav a[aria-current=page]");
if (activeNav !== null && activeNav.closest(".nav")?.scrollWidth > activeNav.closest(".nav")?.clientWidth) {
  activeNav.scrollIntoView({ inline: "center", block: "nearest" });
}` +
  CHANGES_SCRIPT +
  CLI_OVERRIDES_SCRIPT +
  ENDPOINTS_SCRIPT +
  WORKSPACES_SCRIPT +
  REDIRECT_URIS_SCRIPT;
