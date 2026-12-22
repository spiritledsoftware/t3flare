// The Change page's one script (plan D10, #367), allowed by its SHA-256 hash in the page's CSP, so it is a constant. It
// sends the Owner's Approve, Decline, Dismiss, or Apply over new value (with a typed header value, for a change that
// takes one) to the page's JSON API with the CSRF token from the meta tag, renders out-of-band moved-key conflict diffs
// using safe DOM (`textContent` / `createElement`, never HTML sinks), and redirects to an https OAuth sign-in URL when
// returned.
import { CONFLICT_DOM_HELPER } from "./changeRender.ts";
import { CHANGES_API_PATH } from "./paths.ts";
import { TOKEN_PATH } from "./pageScript.ts";

export const CHANGE_SCRIPT = `"use strict";
let csrf = document.querySelector('meta[name="t3flare-csrf"]').getAttribute("content");
// A token that ran out (the Settings page token setting, SPI-1366) is replaced once, and the answer sent again.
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
${CONFLICT_DOM_HELPER}
const form = document.querySelector("form[data-change]");
const out = document.getElementById("result");
const say = (tone, text) => { out.dataset.tone = tone; out.textContent = text; out.hidden = false; };
const outcomes = {
  applied: "Applied.",
  declined: "Declined: nothing changed.",
  moved: "Not applied: the settings moved since the change was asked. Nothing changed.",
  expired: "Expired: nothing changed.",
  withdrawn: "Withdrawn: nothing changed.",
  failed: "Not applied: ",
};
if (form !== null) {
  const secret = document.querySelector("input[name=value]");
  const buttons = [...form.querySelectorAll("button[data-action]")];
  const conflictPanel = document.querySelector("[data-change-conflict]");
  const conflictBody = document.querySelector("[data-change-conflict-body]");
  const normalActions = form.querySelector("[data-change-actions-normal]");
  const conflictActions = form.querySelector("[data-change-actions-conflict]");
  form.addEventListener("submit", (event) => event.preventDefault());
  for (const button of buttons) {
    button.addEventListener("click", async () => {
      const kind = button.dataset.action;
      const isApprove = kind === "approve" || kind === "apply-over";
      const body = isApprove
        ? { action: "approve", ...(kind === "apply-over" ? { applyOver: true } : {}) }
        : { action: "decline" };
      if (isApprove && secret !== null) {
        if (secret.value === "") { say("err", "Type the header value first."); secret.focus(); return; }
        body.value = secret.value;
      }
      for (const each of buttons) each.disabled = true;
      let response;
      try {
        const send = () =>
          fetch(${JSON.stringify(`${CHANGES_API_PATH}/`)} + encodeURIComponent(form.dataset.change), {
            method: "POST",
            headers: { "content-type": "application/json", "x-t3flare-csrf": csrf },
            body: JSON.stringify(body),
            credentials: "same-origin",
          });
        response = await send();
        if (response.status === 403 && (await response.clone().text()).includes("bad CSRF token") && (await freshToken()))
          response = await send();
      } catch (error) {
        say("err", "Could not reach the Settings page: " + (error && error.message ? error.message : String(error)));
        for (const each of buttons) each.disabled = false;
        return;
      }
      if (secret !== null) secret.value = "";
      if (!response.ok) {
        const rawText = await response.text();
        let parsed;
        try { parsed = rawText === "" ? undefined : JSON.parse(rawText); } catch {}
        if (response.status === 409 && parsed && parsed.status === "conflict" && Array.isArray(parsed.conflicts)) {
          if (conflictBody !== null) conflictBody.replaceChildren(buildConflictTable(parsed.conflicts));
          if (conflictPanel !== null) conflictPanel.hidden = false;
          if (normalActions !== null) normalActions.hidden = true;
          if (conflictActions !== null) conflictActions.hidden = false;
          for (const each of buttons) each.disabled = false;
          say("err", typeof parsed.error === "string" && parsed.error !== "" ? parsed.error : "Settings moved since this change was asked.");
          return;
        }
        say("err", "Refused (" + response.status + "): " + rawText.trim());
        const terminalClosed =
          response.status === 404 ||
          (response.status === 409 && !rawText.includes("approve again") && !rawText.includes("being applied"));
        if (terminalClosed) {
          if (conflictPanel !== null) conflictPanel.hidden = true;
          form.hidden = true;
        } else {
          for (const each of buttons) each.disabled = false;
        }
        return;
      }
      const answer = await response.json();
      if (typeof answer.authorizationUrl === "string") {
        const target = new URL(answer.authorizationUrl);
        if (target.protocol !== "https:") { say("err", "The sign-in URL is not https; not opened."); return; }
        say("ok", "Sending you to the sign-in…");
        location.assign(target.toString());
        return;
      }
      const baseText =
        answer.status === "applied" && answer.appliedOver === true
          ? "Applied over new value."
          : answer.status === "applied" && answer.rebased === true
            ? "Applied (rebased)."
            : outcomes[answer.status] || answer.status;
      const text = baseText + (answer.status === "failed" ? String(answer.error || "") : "") + (answer.revision === undefined ? "" : " Revision " + answer.revision + ".");
      say(answer.status === "applied" || answer.status === "declined" ? "ok" : "err", text);
      if (conflictPanel !== null) conflictPanel.hidden = true;
      form.hidden = true;
    });
  }
}
const format = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
for (const time of document.querySelectorAll("time[data-local]")) {
  const at = new Date(time.getAttribute("datetime"));
  if (!Number.isNaN(at.getTime())) { time.title = time.textContent; time.textContent = format.format(at); }
}`;
