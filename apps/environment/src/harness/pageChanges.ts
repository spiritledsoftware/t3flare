// The Open changes inline queue on `/_t3flare/settings/changes` (#367): server-rendered inline diff cards with per-card
// Approve / Decline actions, bulk Approve all for non-conflicting changes, and live out-of-band conflict resolution
// (Dismiss / Apply over new value) updating cards, sidebar counts, and revisions in place without full-page reload.
import { type AskedBy, askedByText, changeHead } from "../settings/render.ts";
import type { MovedKeyConflict } from "../settings/scope.ts";
import type { ChangeEntity, ChangeView, PageReason } from "../settings/types.ts";
import {
  CONFLICT_DOM_HELPER,
  escapeHtml,
  renderChangeItems,
  renderConflictPanel,
  visibleHtml,
} from "./changeRender.ts";
import { icon } from "./pageIcons.ts";
import { CHANGES_API_PATH, changePagePath } from "./paths.ts";

/** One Open change rendered in the inline queue on `/_t3flare/settings/changes`. */
export interface OpenChangeRow {
  readonly changeId: string;
  readonly entity?: ChangeEntity;
  readonly expectedRevision?: number;
  readonly subject: string;
  readonly tool: string;
  readonly reasons: ReadonlyArray<string>;
  readonly touchedKeys?: ReadonlyArray<string>;
  readonly shown?: ChangeView;
  readonly conflicts?: ReadonlyArray<MovedKeyConflict>;
  readonly door: AskedBy["door"];
  readonly principal?: AskedBy["principal"];
  readonly thread?: string;
  readonly agent?: string;
  readonly client?: { readonly name: string; readonly source: string };
  readonly needsPage?: PageReason;
  readonly createdAt: string;
  readonly expiresAt: string;
}

const excludesFromBulkApprove = (row: OpenChangeRow): boolean => {
  const entity = row.entity ?? row.shown?.entity ?? "harness";
  const hasSignIn = row.shown?.items.some((item) => item.kind === "sign-in") === true;
  return row.needsPage === "secret" || entity === "workspaces" || row.tool === "purge_workspace" || hasSignIn;
};

const isBulkApprovable = (row: OpenChangeRow): boolean =>
  (row.conflicts === undefined || row.conflicts.length === 0) && !excludesFromBulkApprove(row);

const changeCard = (row: OpenChangeRow, time: (at: number) => string): string => {
  const entity = row.entity ?? row.shown?.entity ?? "harness";
  const hasConflicts = row.conflicts !== undefined && row.conflicts.length > 0;
  const title =
    row.shown === undefined
      ? `A change to ${row.subject}`
      : row.shown.entity === "workspaces"
        ? changeHead(row.shown)
        : `A change to ${row.shown.subject}`;
  const facts: Array<readonly [string, string]> = [
    ["Asked by", visibleHtml(askedByText(row))],
    ["Asked", time(Date.parse(row.createdAt))],
    ["Expires", time(Date.parse(row.expiresAt))],
    ...(entity !== "workspaces" && row.expectedRevision !== undefined
      ? [["Base revision", String(row.expectedRevision)] as const]
      : []),
  ];
  const factsHtml = facts.map(([term, detail]) => `<div><dt>${term}</dt><dd>${detail}</dd></div>`).join("");
  const warningLines = (row.shown?.lines ?? [])
    .map((line) => `<div class="callout callout-warn" role="note"><div><p>${visibleHtml(line)}</p></div></div>`)
    .join("");
  const reasonsHtml =
    row.reasons.length === 0
      ? ""
      : `<div class="change-reasons"><span class="change-reasons-label">Why it waits</span><ul>${row.reasons.map((reason) => `<li>${visibleHtml(reason)}</li>`).join("")}</ul></div>`;
  const itemsHtml =
    row.shown === undefined || row.shown.items.length === 0
      ? ""
      : `<div class="change-card-items">${renderChangeItems(row.shown.items, {
          needsSecret: row.needsPage === "secret",
          compact: true,
          secretFieldId: `change-value-${row.changeId}`,
        })}</div>`;
  const appliesHtml =
    row.shown?.appliesAt === undefined || row.shown.appliesAt === ""
      ? ""
      : `<p class="desc change-applies">${visibleHtml(row.shown.appliesAt)}</p>`;
  const noBulk = excludesFromBulkApprove(row);
  const approveLabel = entity === "workspaces" ? "Approve and purge" : "Approve";
  return `<article class="group change-card${hasConflicts ? " has-conflict" : ""}" data-change-card="${escapeHtml(row.changeId)}" data-change-entity="${escapeHtml(entity)}"${hasConflicts ? ' data-change-conflicted="1"' : ""}${noBulk ? ' data-change-no-bulk="1"' : ""}${row.needsPage === undefined ? "" : ` data-change-needs-page="${escapeHtml(row.needsPage)}"`} aria-labelledby="chg-title-${escapeHtml(row.changeId)}">
<div class="change-card-head">
  <div>
    <div class="row-title"><h2 id="chg-title-${escapeHtml(row.changeId)}">${visibleHtml(title)}</h2><code class="ident">${visibleHtml(row.tool)}</code><span class="pill${hasConflicts ? " pill-warn" : ""}" data-change-pill>${hasConflicts ? "Conflict" : "Waiting"}</span></div>
  </div>
  <a class="btn btn-ghost btn-sm" href="${changePagePath(row.changeId)}">Change page</a>
  <dl class="facts">${factsHtml}</dl>
</div>
${warningLines}${reasonsHtml}${itemsHtml}${appliesHtml}${renderConflictPanel(row.conflicts, "card")}
<div class="change-card-foot">
  <span class="save-note" data-change-status aria-live="polite"></span>
  <div class="change-actions" data-change-actions-normal${hasConflicts ? " hidden" : ""}>
    <button type="button" class="btn btn-sm" data-change-action="decline">Decline</button>
    <button type="button" class="btn btn-sm btn-primary" data-change-action="approve">${approveLabel}</button>
  </div>
  <div class="change-actions" data-change-actions-conflict${hasConflicts ? "" : " hidden"}>
    <button type="button" class="btn btn-sm" data-change-action="dismiss">Dismiss</button>
    <button type="button" class="btn btn-sm btn-primary" data-change-action="apply-over">Apply over new value</button>
  </div>
</div>
</article>`;
};

/** The Open changes inline queue section on `/_t3flare/settings/changes`. */
export const openChangesSection = (rows: ReadonlyArray<OpenChangeRow>, time: (at: number) => string): string => {
  const approvableCount = rows.filter(isBulkApprovable).length;
  const approveAllButton =
    rows.length === 0
      ? ""
      : `<div class="head-actions"><button type="button" class="btn btn-sm btn-primary" data-approve-all${approvableCount === 0 ? " hidden" : ""}>Approve all</button></div>`;
  const body =
    rows.length === 0
      ? `<div class="group"><div class="empty"><span class="empty-icon">${icon("alert")}</span><h3>No open changes</h3><p>When an agent asks for wider access, the request waits here and on its card until you answer it, for at most a week.</p></div></div>`
      : `<div class="stack change-queue" data-change-queue>${rows.map((row) => changeCard(row, time)).join("\n")}</div>`;
  return `<section id="changes" aria-labelledby="changes-title">
<div class="section-head"><h1 id="changes-title">${icon("alert")}Open changes</h1>${approveAllButton}</div>
<p class="section-desc">Changes agents asked for that wait for your answer, here or on their card. The first answer wins.</p>
${body}
</section>`;
};

/**
 * Inline Open changes queue interactivity appended to `pageScript.ts`: per-card Approve/Decline, Approve all for
 * non-conflicting changes, live out-of-band conflict rendering with Dismiss / Apply over new value, and live sidebar
 * badge/revision updates. Writes server answers with `textContent` and `createElement` alone, never HTML sinks.
 */
export const CHANGES_SCRIPT = `
// Inline Open changes queue (#367): per-card Approve / Decline, Approve all, and out-of-band conflict resolution.
{
  const queue = document.querySelector("[data-change-queue]");
  const approveAllBtn = document.querySelector("button[data-approve-all]");
  if (queue !== null) {
    ${CONFLICT_DOM_HELPER}
    const postChangeJson = async (path, body) => {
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
        const rawText = await response.text();
        let parsed;
        try { parsed = rawText === "" ? undefined : JSON.parse(rawText); } catch {}
        return { ok: response.ok, status: response.status, json: parsed, text: rawText.trim() };
      } catch (error) {
        return { ok: false, status: 0, json: undefined, text: "Could not reach the Settings page: " + (error && error.message ? error.message : String(error)) };
      }
    };
    const openCardsOf = () => [...queue.querySelectorAll("[data-change-card]:not([data-change-resolved])")];
    const approvableCards = () =>
      openCardsOf().filter((card) => card.dataset.changeConflicted !== "1" && card.dataset.changeNoBulk !== "1");
    const syncQueueUi = () => {
      const openCount = openCardsOf().length;
      for (const badge of document.querySelectorAll("[data-open-changes-count]")) {
        badge.textContent = String(openCount);
        badge.classList.toggle("count-alert", openCount > 0);
      }
      if (approveAllBtn !== null) approveAllBtn.hidden = approvableCards().length === 0;
    };
    const setCardBusy = (card, on, activeButton) => {
      for (const btn of card.querySelectorAll("button[data-change-action]")) {
        btn.disabled = on;
        btn.setAttribute("aria-busy", on && btn === activeButton ? "true" : "false");
      }
    };
    const showCardConflict = (card, conflicts, message) => {
      card.dataset.changeConflicted = "1";
      card.classList.add("has-conflict");
      const panel = card.querySelector("[data-change-conflict]");
      const body = card.querySelector("[data-change-conflict-body]");
      if (body !== null) body.replaceChildren(buildConflictTable(conflicts));
      if (panel !== null) panel.hidden = false;
      const pill = card.querySelector("[data-change-pill]");
      if (pill !== null) {
        pill.className = "pill pill-warn";
        pill.textContent = "Conflict";
      }
      const normal = card.querySelector("[data-change-actions-normal]");
      const conflictActions = card.querySelector("[data-change-actions-conflict]");
      if (normal !== null) normal.hidden = true;
      if (conflictActions !== null) conflictActions.hidden = false;
      setCardBusy(card, false, null);
      const status = card.querySelector("[data-change-status]");
      if (status !== null) status.textContent = message || "Settings moved since this change was asked.";
      syncQueueUi();
    };
    const TERMINAL_STATES = new Set(["applied", "declined", "withdrawn", "expired", "moved", "failed"]);
    const closedStateFrom = (status, text) => {
      if (status === 404) return "gone";
      if (status !== 409) return null;
      const body = typeof text === "string" ? text : "";
      if (body.includes("approve again") || body.includes("being applied")) return null;
      const match = body.match(/this change is already (applied|declined|withdrawn|expired|moved|failed)/i);
      if (match !== null) return match[1].toLowerCase();
      return "closed";
    };
    const resolvedMeta = {
      applied: { label: "Applied", cls: "pill pill-ok", text: "Applied." },
      declined: { label: "Declined", cls: "pill", text: "Declined: nothing changed." },
      withdrawn: { label: "Withdrawn", cls: "pill", text: "Withdrawn: nothing changed." },
      expired: { label: "Expired", cls: "pill", text: "Expired: nothing changed." },
      moved: { label: "Moved", cls: "pill pill-warn", text: "Not applied: the settings moved." },
      failed: { label: "Failed", cls: "pill pill-err", text: "Not applied: " },
      gone: { label: "Closed", cls: "pill", text: "This change is no longer open." },
      closed: { label: "Closed", cls: "pill", text: "Already answered elsewhere." },
    };
    const resolveCard = (card, answer) => {
      const state = typeof answer?.status === "string" ? answer.status : "applied";
      const meta = resolvedMeta[state] ?? { label: state, cls: "pill", text: state };
      card.dataset.changeResolved = "1";
      delete card.dataset.changeConflicted;
      card.classList.remove("has-conflict");
      card.classList.add("is-resolved");
      const panel = card.querySelector("[data-change-conflict]");
      if (panel !== null) panel.hidden = true;
      const normal = card.querySelector("[data-change-actions-normal]");
      const conflictActions = card.querySelector("[data-change-actions-conflict]");
      if (normal !== null) normal.hidden = true;
      if (conflictActions !== null) conflictActions.hidden = true;
      const pill = card.querySelector("[data-change-pill]");
      if (pill !== null) {
        pill.className = meta.cls;
        pill.textContent = meta.label;
      }
      let note = state === "applied" && answer?.appliedOver === true
        ? "Applied over new value."
        : state === "applied" && answer?.rebased === true
          ? "Applied (rebased)."
          : meta.text;
      if (state === "failed" && answer?.error) note += String(answer.error);
      if (typeof answer?.revision === "number") {
        note += " Revision " + answer.revision + ".";
        const entity = card.dataset.changeEntity;
        if (entity === "harness" || entity === "environment") setRevision(entity, answer.revision);
      }
      const status = card.querySelector("[data-change-status]");
      if (status !== null) status.textContent = note;
      syncQueueUi();
    };
    for (const card of queue.querySelectorAll("[data-change-card]")) {
      const changeId = card.dataset.changeCard;
      const secret = card.querySelector("input[data-change-secret]");
      for (const button of card.querySelectorAll("button[data-change-action]")) {
        button.addEventListener("click", async () => {
          const kind = button.dataset.changeAction;
          const isApprove = kind === "approve" || kind === "apply-over";
          const body = isApprove
            ? { action: "approve", ...(kind === "apply-over" ? { applyOver: true } : {}) }
            : { action: "decline" };
          if (isApprove && secret !== null) {
            if (secret.value === "") {
              const status = card.querySelector("[data-change-status]");
              if (status !== null) status.textContent = "Type the header value first.";
              secret.focus();
              return;
            }
            body.value = secret.value;
          }
          setCardBusy(card, true, button);
          const answer = await postChangeJson(${JSON.stringify(`${CHANGES_API_PATH}/`)} + encodeURIComponent(changeId), body);
          if (secret !== null) secret.value = "";
          if (answer.status === 409 && answer.json && answer.json.status === "conflict" && Array.isArray(answer.json.conflicts)) {
            showCardConflict(card, answer.json.conflicts, answer.json.error);
            return;
          }
          if (!answer.ok) {
            const msg = answer.status === 0 ? answer.text : "Refused (" + answer.status + "): " + answer.text;
            const closedState = closedStateFrom(answer.status, answer.text);
            if (closedState !== null) {
              resolveCard(card, { status: closedState, error: answer.text });
              notify("err", msg);
              return;
            }
            const status = card.querySelector("[data-change-status]");
            if (status !== null) status.textContent = msg;
            notify("err", msg);
            setCardBusy(card, false, null);
            return;
          }
          if (answer.json && typeof answer.json.authorizationUrl === "string") {
            let target;
            try {
              target = new URL(answer.json.authorizationUrl);
            } catch {
              notify("err", "The sign-in URL is invalid; not opened.");
              setCardBusy(card, false, null);
              return;
            }
            if (target.protocol !== "https:") {
              notify("err", "The sign-in URL is not https; not opened.");
              setCardBusy(card, false, null);
              return;
            }
            notify("ok", "Sending you to the sign-in…");
            location.assign(target.toString());
            return;
          }
          resolveCard(card, answer.json ?? { status: isApprove ? "applied" : "declined" });
        });
      }
    }
    if (approveAllBtn !== null) {
      approveAllBtn.addEventListener("click", async () => {
        const targets = approvableCards();
        if (targets.length === 0) { syncQueueUi(); return; }
        const ids = targets.map((card) => card.dataset.changeCard);
        busy(approveAllBtn, true);
        for (const card of targets) setCardBusy(card, true, null);
        const answer = await postChangeJson(${JSON.stringify(`${CHANGES_API_PATH}/approve-all`)}, { ids });
        busy(approveAllBtn, false);
        if (!answer.ok || !answer.json) {
          for (const card of targets) setCardBusy(card, false, null);
          notify("err", answer.status === 0 ? answer.text : "Refused (" + answer.status + "): " + answer.text);
          syncQueueUi();
          return;
        }
        const byCard = new Map(targets.map((card) => [card.dataset.changeCard, card]));
        const byResult = new Map((Array.isArray(answer.json.results) ? answer.json.results : []).map((entry) => [entry.changeId, entry]));
        const applied = Array.isArray(answer.json.applied) ? answer.json.applied : [];
        const conflicts = Array.isArray(answer.json.conflicts) ? answer.json.conflicts : [];
        const failed = Array.isArray(answer.json.failed) ? answer.json.failed : [];
        const handled = new Set();
        for (const id of applied) {
          handled.add(id);
          const card = byCard.get(id);
          if (card !== undefined) resolveCard(card, byResult.get(id) ?? { status: "applied" });
        }
        for (const entry of conflicts) {
          handled.add(entry.changeId);
          const card = byCard.get(entry.changeId);
          if (card !== undefined && Array.isArray(entry.conflicts)) showCardConflict(card, entry.conflicts, entry.error);
        }
        for (const entry of failed) {
          handled.add(entry.changeId);
          const card = byCard.get(entry.changeId);
          if (card === undefined) continue;
          if (typeof entry.status === "string" && TERMINAL_STATES.has(entry.status)) {
            resolveCard(card, entry);
            continue;
          }
          const closedState = closedStateFrom(entry.httpStatus, entry.error);
          if (closedState !== null) {
            resolveCard(card, { status: closedState, error: entry.error });
            continue;
          }
          setCardBusy(card, false, null);
          const status = card.querySelector("[data-change-status]");
          if (status !== null) status.textContent = String(entry.error || entry.status || "Failed");
        }
        for (const card of targets) {
          if (!handled.has(card.dataset.changeCard)) setCardBusy(card, false, null);
        }
        syncQueueUi();
        const parts = [];
        if (applied.length > 0) parts.push("Approved " + applied.length + (applied.length === 1 ? " open change" : " open changes"));
        if (conflicts.length > 0) parts.push(conflicts.length + (conflicts.length === 1 ? " has an out-of-band conflict" : " have out-of-band conflicts"));
        if (failed.length > 0) parts.push(failed.length + " could not be applied");
        if (parts.length > 0) notify(conflicts.length === 0 && failed.length === 0 ? "ok" : "err", parts.join("; ") + ".");
      });
    }
    syncQueueUi();
  }
}`;
