// The Change page (ADR-0035, plan D10), M4 (SPI-1199): one Open change, server-rendered from its `shown` (render.ts), at
// `/_t3flare/settings/changes/<id>` under the Settings page's Access check, hash-only CSP and security headers. Every string that
// is not a literal here is made visible (control and bidi characters shown as `\u{…}`) and then HTML-escaped, so a
// hostile setting, server name, URL or SKILL.md is inert. No script computes a diff: the line diff is rendered here.
//
// It is the only place a header value is typed for an agent's change, and the only place a sign-in's authorization URL
// goes (in the POST's own answer, to this page's script): ADR-0035, O8.
import type { StoredEnvironment, StoredHarness } from "@t3flare/harness-registry";

import { type ChangeRecord, type ClosedBy, durationText } from "../settings/changes.ts";
import {
  askedByText,
  changeHead,
  keptOf,
  keptText,
  lineDiff,
  purgeDueText,
  shownCallArgs,
  sizeText,
  skillScopeText,
} from "../settings/render.ts";
import type { ChangeItem, ShownSkill, ShownVariableValue } from "../settings/types.ts";
import { fileUrl } from "../skills/api.ts";
import { CHANGE_SCRIPT } from "./changePageScript.ts";
import { escapeHtml, time, visibleHtml } from "./page.ts";
import { brand, FAVICON } from "./pageBrand.ts";
import { SETTINGS_PAGE_PATH, OPEN_CHANGES_PATH } from "./paths.ts";
import { STYLE } from "./pageStyle.ts";

/** A value as JSON text, safe. */
const value = (raw: unknown): string =>
  raw === undefined
    ? '<span class="desc">unset</span>'
    : `<code>${visibleHtml(typeof raw === "string" ? raw : JSON.stringify(raw))}</code>`;

/** A Variable's value on the page: a plain one's text; a secret one only as set, or as changed after a secret (ADR-0046). */
const variableValue = (shown: ShownVariableValue, replacesSecret = false): string =>
  typeof shown === "string"
    ? value(shown)
    : `<span class="desc">${replacesSecret ? "secret, changed" : "secret, set"}</span>`;

/** A URL with its host set apart (plan D10: an MCP `add` shows where it goes). */
const urlWithHost = (url: string, host: string): string => {
  const at = host === "" ? -1 : url.indexOf(host);
  if (at < 0) return `<code>${visibleHtml(url)}</code>`;
  return `<code>${visibleHtml(url.slice(0, at))}<span class="url-host">${visibleHtml(host)}</span>${visibleHtml(url.slice(at + host.length))}</code>`;
};

const diffBlock = (before: string, after: string): string =>
  `<pre class="diff">${lineDiff(before, after)
    .map(
      (line) =>
        `<span class="${line.op === "+" ? "add" : line.op === "-" ? "del" : "ctx"}">${line.op} ${visibleHtml(line.text)}</span>`,
    )
    .join("")}</pre>`;

const skillBlock = (repo: string, commit: string, skill: ShownSkill): string => {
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
<details open><summary>SKILL.md${skill.skillMdCut === true ? " (cut: open it on GitHub for the rest)" : ""}</summary><pre class="text">${visibleHtml(skill.skillMd)}</pre></details>
<details><summary>Files at the commit</summary><ul>${files}</ul>${skill.morePaths === undefined ? "" : `<p class="desc">and ${skill.morePaths} more</p>`}</details></div>`;
};

/** One item of the change, by kind (plan D10's table). */
const itemBlock = (item: ChangeItem, needsSecret: boolean): string => {
  switch (item.kind) {
    case "scalar":
      return `<div class="change-block"><h3>${visibleHtml(item.name)}</h3><dl class="kv"><div><dt>Before</dt><dd>${value(item.before)}</dd></div><div><dt>After</dt><dd>${value(item.after)}</dd></div></dl></div>`;
    case "variables": {
      const rows = [
        ...item.added.map(
          ([name, after]) =>
            `<tr><td data-label="Change"><div>added</div></td><td data-label="Name"><div><code>${visibleHtml(name)}</code></div></td><td data-label="Before"><div>—</div></td><td data-label="After"><div>${variableValue(after)}</div></td></tr>`,
        ),
        ...item.changed.map(
          ([name, before, after]) =>
            `<tr><td data-label="Change"><div>changed</div></td><td data-label="Name"><div><code>${visibleHtml(name)}</code></div></td><td data-label="Before"><div>${variableValue(before)}</div></td><td data-label="After"><div>${variableValue(after, typeof before !== "string")}</div></td></tr>`,
        ),
        ...item.removed.map(
          ([name, before]) =>
            `<tr><td data-label="Change"><div>removed</div></td><td data-label="Name"><div><code>${visibleHtml(name)}</code></div></td><td data-label="Before"><div>${variableValue(before)}</div></td><td data-label="After"><div>—</div></td></tr>`,
        ),
      ];
      return `<div class="change-block"><h3>${visibleHtml(item.name)}</h3><div class="table-wrap"><table class="stacked"><thead><tr><th scope="col">Change</th><th scope="col">Name</th><th scope="col">Before</th><th scope="col">After</th></tr></thead><tbody>${rows.join("")}</tbody></table></div></div>`;
    }
    case "text":
      return `<div class="change-block"><h3>${visibleHtml(item.name)}</h3>${diffBlock(item.before, item.after)}</div>`;
    case "mcp-add":
      return `<div class="change-block"><h3>Add the MCP server ${visibleHtml(item.server)}</h3><dl class="kv"><div><dt>URL</dt><dd>${urlWithHost(item.url, item.host)}</dd></div><div><dt>Host</dt><dd><strong>${visibleHtml(item.host)}</strong></dd></div><div><dt>Sign-in</dt><dd>${
        item.auth === "header"
          ? `a header, <code>${visibleHtml(item.header ?? "")}</code>`
          : item.auth === "oauth"
            ? "OAuth, started later"
            : "none"
      }</dd></div></dl>${needsSecret ? secretField(item.header ?? "header") : ""}</div>`;
    case "mcp-remove":
      return `<div class="change-block"><h3>Remove the MCP server ${visibleHtml(item.server)}</h3>${item.url === undefined ? "" : `<p><code>${visibleHtml(item.url)}</code></p>`}<p class="desc">Its stored header value and OAuth sign-in are deleted at once.</p></div>`;
    case "header-value":
      return `<div class="change-block"><h3>Set ${visibleHtml(item.server)}'s header value</h3><dl class="kv"><div><dt>Header</dt><dd><code>${visibleHtml(item.header)}</code></dd></div><div><dt>A value is set now</dt><dd>${item.set ? "yes" : "no"}</dd></div></dl>${needsSecret ? secretField(item.header) : ""}</div>`;
    case "sign-in":
      return `<div class="change-block"><h3>Sign in to ${visibleHtml(item.server)} with OAuth</h3>${item.url === "" ? "" : `<p><code>${visibleHtml(item.url)}</code></p>`}<p class="desc">Approve starts the sign-in and sends this browser to the server's authorization page.</p></div>`;
    case "skills":
      return `<div class="change-block"><h3>${item.op === "install" ? "Install Environment skills" : "Update an Environment skill"}</h3><dl class="kv"><div><dt>Source</dt><dd><code>${visibleHtml(item.source)}</code></dd></div><div><dt>Repository</dt><dd><code>${visibleHtml(item.repo)}</code></dd></div>${
        item.ref === null ? "" : `<div><dt>Ref</dt><dd><code>${visibleHtml(item.ref)}</code></dd></div>`
      }${item.from === undefined ? "" : `<div><dt>Kept at</dt><dd><code>${visibleHtml(item.from)}</code></dd></div>`}${
        item.op === "install" && item.agents !== undefined
          ? `<div><dt>Agents</dt><dd>${value(skillScopeText(item.agents))}</dd></div>`
          : ""
      }<div><dt>Commit</dt><dd><a href="${escapeHtml(`https://github.com/${item.repo}/tree/${item.commit}`)}" rel="noopener noreferrer" target="_blank"><code>${visibleHtml(item.commit)}</code></a></dd></div></dl></div>${item.skills
        .map((skill) => skillBlock(item.repo, item.commit, skill))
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
      }<dl class="kv"><div><dt>Before</dt><dd>${value(skillScopeText(item.before))}</dd></div><div><dt>After</dt><dd>${value(skillScopeText(item.after))}</dd></div></dl></div>`;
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

/** The header value's field: a password field, never filled, never echoed. */
const secretField = (header: string): string =>
  `<div class="field"><label for="change-value">Value of the header <code>${visibleHtml(header)}</code></label><input id="change-value" name="value" form="change-answer" type="password" autocomplete="off" spellcheck="false" autocapitalize="none" aria-describedby="change-value-hint"><p class="hint" id="change-value-hint">Stored write-only in the Environment's secret store. It never reaches the agent.</p></div>`;

/** What closed a change, as the page names it. */
const CLOSED_BY_TEXT: Readonly<Record<ClosedBy, string>> = {
  card: "the card",
  page: "the Change page",
  client: "the client's answer",
  agent: "the client's agent (resume)",
  stop: "the caller stopping",
};

const STATE_TEXT: Readonly<Record<ChangeRecord["state"], string>> = {
  open: "Waiting for your answer",
  applying: "Being applied",
  applied: "Applied",
  declined: "Declined",
  withdrawn: "Withdrawn",
  expired: "Expired",
  moved: "Not applied: the settings moved",
  failed: "Not applied: it failed",
};

const head = (title: string, csrf: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<meta name="t3flare-csrf" content="${escapeHtml(csrf)}">
<title>${visibleHtml(title)} · t3flare</title>${FAVICON}<style>${STYLE}</style></head>`;

/** The brand above each page, a link back to the Settings page. */
const brandLink = brand(SETTINGS_PAGE_PATH);

const foot = `<div id="result" class="notice" role="status" aria-live="polite" hidden></div></main>
<script>${CHANGE_SCRIPT}</script>
</body></html>`;

/** The page for an unknown id, or one pruned `keptMs` after it closed (`SettingsChanges.keptMs`, SPI-1316). */
export const renderGonePage = (csrf: string, keptMs: number): string =>
  `${head("Change", csrf)}<body><main class="change-main" id="main">${brandLink}<header class="page-head"><div><h1>This change is gone</h1><p>No change has this id: it closed over ${durationText(keptMs)} ago, or never was. Nothing waits here.</p></div></header><p><a href="${OPEN_CHANGES_PATH}">The Settings page's Open changes</a></p>${foot}`;

/**
 * The Change page for `record` (plan D10). `now` decides the time left. `environment` is the Environment settings as
 * stored now: the call's secret Variables show as set or changed against it (`shownCallArgs`), never their sealed values.
 */
export const renderChangePage = (
  record: ChangeRecord,
  input: {
    readonly csrf: string;
    readonly now: number;
    readonly environment?: StoredEnvironment;
    readonly harness?: StoredHarness;
  },
): string => {
  const view = record.shown;
  const open = record.state === "open";
  const left = Math.max(0, Math.ceil(((record.expiresAt ?? record.createdAt) - input.now) / 60_000));
  const needsSecret = record.needsPage === "secret";
  const title =
    view === undefined ? "A change" : view.entity === "workspaces" ? changeHead(view) : `A change to ${view.subject}`;
  const facts = [
    ["State", `<strong>${STATE_TEXT[record.state]}</strong>`],
    ["Asked by", visibleHtml(askedByText(record.caller))],
    [
      "Answered",
      record.mode === "card"
        ? "on its card on the thread, or here"
        : `in the client's ${visibleHtml(record.mode ?? "")} mode, or here`,
    ],
    // A Purge names no revision (ADR-0044 §5): its references are read again when it is approved.
    view?.entity === "workspaces"
      ? ["Bound to", "nothing referencing it when it is approved: read again then"]
      : [
          "Revision",
          `${view?.entity === "skills" ? "Environment skills" : view?.entity === "environment" ? "Environment settings" : "Harness settings"} at ${record.expectedRevision ?? "?"}`,
        ],
    ["Asked at", time(record.createdAt)],
    ...(open
      ? [
          [
            "Time left",
            `${left} ${left === 1 ? "minute" : "minutes"} (until ${time(record.expiresAt ?? record.createdAt)})`,
          ],
        ]
      : []),
    ...(record.closed === undefined
      ? []
      : [
          [
            "Closed",
            `${time(record.closed.at)}${record.closed.by === undefined ? "" : ` by ${CLOSED_BY_TEXT[record.closed.by]}`}${record.closed.revision === undefined ? "" : `, revision ${record.closed.revision}`}`,
          ],
        ]),
    ...(record.closed?.error === undefined ? [] : [["Why", visibleHtml(record.closed.error)]]),
    ["Change", `<code>${visibleHtml(record.id)}</code>`],
  ]
    .map(([term, detail]) => `<div><dt>${term}</dt><dd>${detail}</dd></div>`)
    .join("");
  const reasons = (view?.reasons ?? []).map((reason) => `<li>${visibleHtml(reason)}</li>`).join("");
  const lines = (view?.lines ?? [])
    .map((line) => `<div class="callout callout-warn" role="note"><div><p>${visibleHtml(line)}</p></div></div>`)
    .join("");
  const items = (view?.items ?? []).map((item) => itemBlock(item, open && needsSecret)).join("");
  const answer = open
    ? `<form class="group change-answer" id="change-answer" data-change="${escapeHtml(record.id)}" autocomplete="off" novalidate><button type="button" class="btn btn-primary" data-action="approve">${
        view?.entity === "workspaces" ? "Approve and purge" : "Approve"
      }</button><button type="button" class="btn" data-action="decline">Decline</button><p class="desc">The first answer wins.</p></form>`
    : "";
  return `${head(title, input.csrf)}<body><main class="change-main" id="main">${brandLink}
<header class="page-head"><div><h1>${visibleHtml(title)}</h1><p>${visibleHtml(view?.appliesAt ?? "")}</p></div><a class="chip" href="${OPEN_CHANGES_PATH}">Open changes</a></header>
<dl class="group kv">${facts}</dl>
${lines}
<section class="group" aria-label="What changes">${items === "" ? '<div class="change-block"><p class="desc">Nothing to show.</p></div>' : items}</section>
<section class="group" aria-label="Why it waits"><div class="change-block"><h3>Why it waits for you</h3><ul>${reasons}</ul></div></section>
<section class="group" aria-label="The agent's call"><div class="change-block"><h3>The call</h3><pre class="text">${visibleHtml(`settings: ${record.tool}\n${JSON.stringify(shownCallArgs(record.tool, record.args, input.environment, input.harness), null, 2)}`)}</pre></div></section>
${answer}
${foot}`;
};
