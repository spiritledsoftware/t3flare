// The Change page (ADR-0035, plan D10), M4 (SPI-1199): one Open change, server-rendered from its `shown` (render.ts), at
// `/_t3flare/settings/changes/<id>` under the Settings page's Access check, hash-only CSP and security headers. Every string that
// is not a literal here is made visible (control and bidi characters shown as `\u{…}`) and then HTML-escaped, so a
// hostile setting, server name, URL or SKILL.md is inert. No script computes a diff: the line diff is rendered here.
//
// It is the only place a header value is typed for an agent's change, and the only place a sign-in's authorization URL
// goes (in the POST's own answer, to this page's script): ADR-0035, O8.
import type { StoredEnvironment, StoredHarness } from "@t3flare/harness-registry";

import { type ChangeRecord, type ClosedBy, durationText } from "../settings/changes.ts";
import { askedByText, changeHead, shownCallArgs } from "../settings/render.ts";
import type { MovedKeyConflict } from "../settings/scope.ts";
import { CHANGE_SCRIPT } from "./changePageScript.ts";
import { escapeHtml, renderChangeItems, renderConflictPanel, visibleHtml } from "./changeRender.ts";
import { time } from "./page.ts";
import { brand, FAVICON } from "./pageBrand.ts";
import { OPEN_CHANGES_PATH, SETTINGS_PAGE_PATH } from "./paths.ts";
import { STYLE } from "./pageStyle.ts";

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
    readonly conflicts?: ReadonlyArray<MovedKeyConflict>;
  },
): string => {
  const view = record.shown;
  const open = record.state === "open";
  const hasConflicts = open && input.conflicts !== undefined && input.conflicts.length > 0;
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
  const items =
    view === undefined
      ? ""
      : renderChangeItems(view.items, {
          needsSecret: open && needsSecret,
          secretFieldId: "change-value",
          secretFormId: "change-answer",
        });
  const conflictPanel = open ? renderConflictPanel(input.conflicts, "page") : "";
  const answer = open
    ? `<form class="group change-answer" id="change-answer" data-change="${escapeHtml(record.id)}" autocomplete="off" novalidate><div class="change-actions" data-change-actions-normal${hasConflicts ? " hidden" : ""}><button type="button" class="btn btn-primary" data-action="approve">${
        view?.entity === "workspaces" ? "Approve and purge" : "Approve"
      }</button><button type="button" class="btn" data-action="decline">Decline</button></div><div class="change-actions" data-change-actions-conflict${hasConflicts ? "" : " hidden"}><button type="button" class="btn btn-primary" data-action="apply-over">Apply over new value</button><button type="button" class="btn" data-action="dismiss">Dismiss</button></div><p class="desc">The first answer wins.</p></form>`
    : "";
  return `${head(title, input.csrf)}<body><main class="change-main" id="main">${brandLink}
<header class="page-head"><div><h1>${visibleHtml(title)}</h1><p>${visibleHtml(view?.appliesAt ?? "")}</p></div><a class="chip" href="${OPEN_CHANGES_PATH}">Open changes</a></header>
<dl class="group kv">${facts}</dl>
${lines}
<section class="group" aria-label="What changes">${items === "" ? '<div class="change-block"><p class="desc">Nothing to show.</p></div>' : items}</section>
<section class="group" aria-label="Why it waits"><div class="change-block"><h3>Why it waits for you</h3><ul>${reasons}</ul></div></section>
<section class="group" aria-label="The agent's call"><div class="change-block"><h3>The call</h3><pre class="text">${visibleHtml(`settings: ${record.tool}\n${JSON.stringify(shownCallArgs(record.tool, record.args, input.environment, input.harness), null, 2)}`)}</pre></div></section>
${conflictPanel}
${answer}
${foot}`;
};
