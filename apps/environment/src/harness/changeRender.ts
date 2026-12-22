// Shared server-rendered HTML fragments for Open changes (ADR-0035, #367): rendered on both the standalone Change page
// (`changePage.ts`) and the inline Open changes queue (`pageChanges.ts`). Every server-supplied string is passed
// through `visibleHtml` (control and bidi characters shown as `\u{…}`, then HTML-escaped) so hostile values are inert.
import { visible } from "@t3flare/harness-registry";

import { keptOf, keptText, lineDiff, purgeDueText, sizeText, skillScopeText } from "../settings/render.ts";
import type { MovedKeyConflict } from "../settings/scope.ts";
import type { ChangeItem, ShownSkill, ShownVariableValue } from "../settings/types.ts";
import { fileUrl } from "../skills/api.ts";

/** `text` safe in HTML text and in a double-quoted attribute. */
export const escapeHtml = (text: string): string =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

/** `text` safe in HTML, with every control and format character shown as `\u{…}` (a hostile value is inert). */
export const visibleHtml = (text: string): string => escapeHtml(visible(text));

const isPlainObject = (raw: unknown): raw is Readonly<Record<string, unknown>> =>
  raw !== null && typeof raw === "object" && !Array.isArray(raw);

/** A value as JSON text, safe. */
const valueHtml = (raw: unknown): string =>
  raw === undefined
    ? '<span class="desc">unset</span>'
    : `<code>${visibleHtml(typeof raw === "string" ? raw : JSON.stringify(raw))}</code>`;

/** A Variable's value on the page: a plain one's text; a secret one only as set, or as changed after a secret (ADR-0046). */
const variableValueHtml = (shown: ShownVariableValue, replacesSecret = false): string =>
  typeof shown === "string"
    ? valueHtml(shown)
    : `<span class="desc">${replacesSecret ? "secret, changed" : "secret, set"}</span>`;

/** A URL with its host set apart (plan D10: an MCP `add` shows where it goes). */
const urlWithHost = (url: string, host: string): string => {
  const at = host === "" ? -1 : url.indexOf(host);
  if (at < 0) return `<code>${visibleHtml(url)}</code>`;
  return `<code>${visibleHtml(url.slice(0, at))}<span class="url-host">${visibleHtml(host)}</span>${visibleHtml(url.slice(at + host.length))}</code>`;
};

const diffBlock = (before: string, after: string, compact: boolean): string =>
  `<pre class="diff${compact ? " diff-compact" : ""}">${lineDiff(before, after)
    .map(
      (line) =>
        `<span class="${line.op === "+" ? "add" : line.op === "-" ? "del" : "ctx"}">${line.op} ${visibleHtml(line.text)}</span>`,
    )
    .join("")}</pre>`;

const skillBlock = (repo: string, commit: string, skill: ShownSkill, compact: boolean): string => {
  const files = skill.paths
    .map((path) => {
      const href = fileUrl({ repo, path: skill.path, commit }, path);
      return `<li><a href="${escapeHtml(href)}" rel="noopener noreferrer" target="_blank">${visibleHtml(path)}</a></li>`;
    })
    .join("");
  return `<div class="change-block"><h3>${visibleHtml(skill.name)} <span class="ident">${visibleHtml(skill.path === "" ? "the repo's root" : skill.path)}</span></h3>
<p class="desc">${visibleHtml(skill.description)}</p>
<p class="desc">${skill.files} ${skill.files === 1 ? "file" : "files"}, ${sizeText(skill.bytes)}; digest <code>${visibleHtml(skill.digest.slice(0, 16))}</code></p>${
    skill.problems.length === 0
      ? ""
      : `<div class="callout" role="note"><div><strong>Cannot be installed</strong><ul>${skill.problems.map((problem) => `<li>${visibleHtml(problem)}</li>`).join("")}</ul></div></div>`
  }
<details${compact ? "" : " open"}><summary>SKILL.md${skill.skillMdCut === true ? " (cut: open it on GitHub for the rest)" : ""}</summary><pre class="text${compact ? " diff-compact" : ""}">${visibleHtml(skill.skillMd)}</pre></details>
<details><summary>Files at the commit</summary><ul>${files}</ul>${skill.morePaths === undefined ? "" : `<p class="desc">and ${skill.morePaths} more</p>`}</details></div>`;
};

/** The header value's field: a password field, never filled, never echoed. */
const secretField = (header: string, id: string, formId?: string): string =>
  `<div class="field"><label for="${escapeHtml(id)}">Value of the header <code>${visibleHtml(header)}</code></label><input id="${escapeHtml(id)}" name="value"${formId === undefined ? "" : ` form="${escapeHtml(formId)}"`} data-change-secret type="password" autocomplete="off" spellcheck="false" autocapitalize="none" aria-describedby="${escapeHtml(id)}-hint"><p class="hint" id="${escapeHtml(id)}-hint">Stored write-only in the Environment's secret store. It never reaches the agent.</p></div>`;

export interface RenderChangeItemsOptions {
  readonly needsSecret: boolean;
  readonly compact?: boolean;
  readonly secretFieldId?: string;
  readonly secretFormId?: string;
}

/** One item of a change, by kind (plan D10's table). */
const itemBlock = (item: ChangeItem, options: RenderChangeItemsOptions): string => {
  const compact = options.compact === true;
  const secretId = options.secretFieldId ?? "change-value";
  switch (item.kind) {
    case "scalar":
      return `<div class="change-block"><h3>${visibleHtml(item.name)}</h3><dl class="kv"><div><dt>Before</dt><dd>${valueHtml(item.before)}</dd></div><div><dt>After</dt><dd>${valueHtml(item.after)}</dd></div></dl></div>`;
    case "variables": {
      const rows = [
        ...item.added.map(
          ([name, after]) =>
            `<tr><td data-label="Change"><div>added</div></td><td data-label="Name"><div><code>${visibleHtml(name)}</code></div></td><td data-label="Before"><div>—</div></td><td data-label="After"><div>${variableValueHtml(after)}</div></td></tr>`,
        ),
        ...item.changed.map(
          ([name, before, after]) =>
            `<tr><td data-label="Change"><div>changed</div></td><td data-label="Name"><div><code>${visibleHtml(name)}</code></div></td><td data-label="Before"><div>${variableValueHtml(before)}</div></td><td data-label="After"><div>${variableValueHtml(after, typeof before !== "string")}</div></td></tr>`,
        ),
        ...item.removed.map(
          ([name, before]) =>
            `<tr><td data-label="Change"><div>removed</div></td><td data-label="Name"><div><code>${visibleHtml(name)}</code></div></td><td data-label="Before"><div>${variableValueHtml(before)}</div></td><td data-label="After"><div>—</div></td></tr>`,
        ),
      ];
      return `<div class="change-block"><h3>${visibleHtml(item.name)}</h3><div class="table-wrap"><table class="stacked"><thead><tr><th scope="col">Change</th><th scope="col">Name</th><th scope="col">Before</th><th scope="col">After</th></tr></thead><tbody>${rows.join("")}</tbody></table></div></div>`;
    }
    case "text":
      return `<div class="change-block"><h3>${visibleHtml(item.name)}</h3>${diffBlock(item.before, item.after, compact)}</div>`;
    case "mcp-add":
      return `<div class="change-block"><h3>Add the MCP server ${visibleHtml(item.server)}</h3><dl class="kv"><div><dt>URL</dt><dd>${urlWithHost(item.url, item.host)}</dd></div><div><dt>Host</dt><dd><strong>${visibleHtml(item.host)}</strong></dd></div><div><dt>Sign-in</dt><dd>${
        item.auth === "header"
          ? `a header, <code>${visibleHtml(item.header ?? "")}</code>`
          : item.auth === "oauth"
            ? "OAuth, started later"
            : "none"
      }</dd></div></dl>${options.needsSecret ? secretField(item.header ?? "header", secretId, options.secretFormId) : ""}</div>`;
    case "mcp-remove":
      return `<div class="change-block"><h3>Remove the MCP server ${visibleHtml(item.server)}</h3>${item.url === undefined ? "" : `<p><code>${visibleHtml(item.url)}</code></p>`}<p class="desc">Its stored header value and OAuth sign-in are deleted at once.</p></div>`;
    case "header-value":
      return `<div class="change-block"><h3>Set ${visibleHtml(item.server)}'s header value</h3><dl class="kv"><div><dt>Header</dt><dd><code>${visibleHtml(item.header)}</code></dd></div><div><dt>A value is set now</dt><dd>${item.set ? "yes" : "no"}</dd></div></dl>${options.needsSecret ? secretField(item.header, secretId, options.secretFormId) : ""}</div>`;
    case "sign-in":
      return `<div class="change-block"><h3>Sign in to ${visibleHtml(item.server)} with OAuth</h3>${item.url === "" ? "" : `<p><code>${visibleHtml(item.url)}</code></p>`}<p class="desc">Approve starts the sign-in and sends this browser to the server's authorization page.</p></div>`;
    case "skills":
      return `<div class="change-block"><h3>${item.op === "install" ? "Install Environment skills" : "Update an Environment skill"}</h3><dl class="kv"><div><dt>Source</dt><dd><code>${visibleHtml(item.source)}</code></dd></div><div><dt>Repository</dt><dd><code>${visibleHtml(item.repo)}</code></dd></div>${
        item.ref === null ? "" : `<div><dt>Ref</dt><dd><code>${visibleHtml(item.ref)}</code></dd></div>`
      }${item.from === undefined ? "" : `<div><dt>Kept at</dt><dd><code>${visibleHtml(item.from)}</code></dd></div>`}${
        item.op === "install" && item.agents !== undefined
          ? `<div><dt>Agents</dt><dd>${valueHtml(skillScopeText(item.agents))}</dd></div>`
          : ""
      }<div><dt>Commit</dt><dd><a href="${escapeHtml(`https://github.com/${item.repo}/tree/${item.commit}`)}" rel="noopener noreferrer" target="_blank"><code>${visibleHtml(item.commit)}</code></a></dd></div></dl></div>${item.skills
        .map((skill) => skillBlock(item.repo, item.commit, skill, compact))
        .join("")}`;
    case "skill":
      return `<div class="change-block"><h3>${item.op === "enable" ? "Enable" : item.op === "disable" ? "Disable" : "Remove"} the Environment skill ${visibleHtml(item.name)}</h3>${
        item.repo === undefined
          ? ""
          : `<p class="desc">From <code>${visibleHtml(item.repo)}</code>${item.commit === undefined ? "" : ` at <code>${visibleHtml(item.commit.slice(0, 7))}</code>`}</p>`
      }</div>`;
    case "skill-agents":
      return `<div class="change-block"><h3>Change agent scope of the Environment skill ${visibleHtml(item.name)}</h3>${
        item.repo === undefined
          ? ""
          : `<p class="desc">From <code>${visibleHtml(item.repo)}</code>${item.commit === undefined ? "" : ` at <code>${visibleHtml(item.commit.slice(0, 7))}</code>`}</p>`
      }<dl class="kv"><div><dt>Before</dt><dd>${valueHtml(skillScopeText(item.before))}</dd></div><div><dt>After</dt><dd>${valueHtml(skillScopeText(item.after))}</dd></div></dl></div>`;
    case "purge":
      return `<div class="change-block"><h3>Purge <code>${visibleHtml(item.id)}</code> now</h3><dl class="kv"><div><dt>Workspace</dt><dd>${item.workspaceKind === "project" ? "a project's" : "a Worktree Workspace"}, ${visibleHtml(item.title)}, ${visibleHtml(item.status)}</dd></div><div><dt>Worktree Workspaces with it</dt><dd>${
        item.worktrees.length === 0
          ? "none"
          : `<ul>${item.worktrees.map((worktree) => `<li><code>${visibleHtml(worktree.id)}</code> ${visibleHtml(worktree.status)}</li>`).join("")}</ul>`
      }</dd></div><div><dt>Sessions destroyed</dt><dd>${item.sessions}</dd></div><div><dt>Without this</dt><dd>${visibleHtml(purgeDueText(item.purgeDue))}</dd></div></dl>${keptOf(
        item,
      )
        .map((ids) => `<p class="desc"><strong>${visibleHtml(keptText(ids))}</strong></p>`)
        .join(
          "",
        )}<p class="desc">Its files go for good; it cannot be undone. t3's project and threads are not touched.</p></div>`;
  }
};

export const renderChangeItems = (items: ReadonlyArray<ChangeItem>, options: RenderChangeItemsOptions): string =>
  items.map((item) => itemBlock(item, options)).join("");

/** Formats one conflict diff value (redacted secrets show `[redacted]`, plain Variables show their value). */
export const renderConflictValue = (raw: unknown): string => {
  if (raw === null || raw === undefined) return '<span class="desc">unset</span>';
  if (isPlainObject(raw)) {
    if (raw.secret === true && raw.redacted === true) return '<code class="conflict-redacted">[redacted]</code>';
    if (raw.secret === false && typeof raw.value === "string") return `<code>${visibleHtml(raw.value)}</code>`;
  }
  return `<code>${visibleHtml(typeof raw === "string" ? raw : JSON.stringify(raw))}</code>`;
};

/** Exact moved-key diff table for an out-of-band conflict (#366/#367). */
export const renderConflictTable = (conflicts: ReadonlyArray<MovedKeyConflict>): string => {
  const rows = conflicts
    .map(
      (entry) =>
        `<tr><td data-label="Setting"><div><code>${visibleHtml(entry.key)}</code></div></td><td data-label="Expected before"><div>${renderConflictValue(entry.expectedBefore)}</div></td><td data-label="Current value"><div>${renderConflictValue(entry.currentValue)}</div></td><td data-label="Proposed value"><div>${renderConflictValue(entry.proposedValue)}</div></td></tr>`,
    )
    .join("");
  return `<div class="table-wrap"><table class="stacked conflict-table"><thead><tr><th scope="col">Setting</th><th scope="col">Expected before</th><th scope="col">Current value</th><th scope="col">Proposed value</th></tr></thead><tbody>${rows}</tbody></table></div>`;
};

/** Out-of-band conflict callout block shared by inline queue cards and the standalone Change page. */
export const renderConflictPanel = (
  conflicts: ReadonlyArray<MovedKeyConflict> | undefined,
  variant: "card" | "page",
): string => {
  const hasConflicts = conflicts !== undefined && conflicts.length > 0;
  const body = hasConflicts ? renderConflictTable(conflicts) : "";
  const inner = `<div class="change-conflict-head"><strong>Out-of-band change detected</strong><p class="desc">Settings touched by this change moved since it was asked. Review the moved values below, then dismiss this change or apply it over the current values.</p></div><div class="change-conflict-body" data-change-conflict-body>${body}</div>`;
  if (variant === "page") {
    return `<section class="group change-conflict" id="change-conflict" data-change-conflict${hasConflicts ? "" : " hidden"} aria-label="Out-of-band conflict">${inner}</section>`;
  }
  return `<div class="change-conflict" data-change-conflict${hasConflicts ? "" : " hidden"} role="region" aria-label="Out-of-band conflict">${inner}</div>`;
};

/**
 * Safe DOM snippet (shared by `pageScript.ts` and `changePageScript.ts`) that builds the moved-key conflict table using
 * `document.createElement` and `textContent` alone — never HTML sinks — and neutralizes control and bidi format
 * characters identically to server-side `visibleHtml`.
 */
export const CONFLICT_DOM_HELPER = `const HIDDEN_CHARS = /[\\u0000-\\u0008\\u000b-\\u001f\\u007f-\\u009f\\p{Cf}\\u2028\\u2029\\u2060-\\u206f]/gu;
const visibleText = (text) => String(text).replace(HIDDEN_CHARS, (char) => "\\\\u{" + char.codePointAt(0).toString(16) + "}");
const conflictValueNode = (raw) => {
  if (raw === null || raw === undefined) {
    const span = document.createElement("span");
    span.className = "desc";
    span.textContent = "unset";
    return span;
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    if (raw.secret === true && raw.redacted === true) {
      const code = document.createElement("code");
      code.className = "conflict-redacted";
      code.textContent = "[redacted]";
      return code;
    }
    if (raw.secret === false && typeof raw.value === "string") {
      const code = document.createElement("code");
      code.textContent = visibleText(raw.value);
      return code;
    }
  }
  const code = document.createElement("code");
  code.textContent = visibleText(typeof raw === "string" ? raw : JSON.stringify(raw));
  return code;
};
const buildConflictTable = (conflicts) => {
  const wrap = document.createElement("div");
  wrap.className = "table-wrap";
  const table = document.createElement("table");
  table.className = "stacked conflict-table";
  const thead = document.createElement("thead");
  const headRow = document.createElement("tr");
  for (const label of ["Setting", "Expected before", "Current value", "Proposed value"]) {
    const th = document.createElement("th");
    th.scope = "col";
    th.textContent = label;
    headRow.append(th);
  }
  thead.append(headRow);
  const tbody = document.createElement("tbody");
  const tdOf = (label, child) => {
    const td = document.createElement("td");
    td.dataset.label = label;
    const div = document.createElement("div");
    div.append(child);
    td.append(div);
    return td;
  };
  for (const entry of conflicts) {
    const tr = document.createElement("tr");
    const keyCode = document.createElement("code");
    keyCode.textContent = visibleText(entry.key ?? "");
    tr.append(
      tdOf("Setting", keyCode),
      tdOf("Expected before", conflictValueNode(entry.expectedBefore)),
      tdOf("Current value", conflictValueNode(entry.currentValue)),
      tdOf("Proposed value", conflictValueNode(entry.proposedValue)),
    );
    tbody.append(tr);
  }
  table.append(thead, tbody);
  wrap.append(table);
  return wrap;
};`;
