// Client script for the Owner-client redirect URIs card on `/_t3flare/settings/settings-server` (ADR-0053).
// Concatenated into `PAGE_SCRIPT` (shares `csrf`, `freshToken`, `getJson`, `el`, `busy`, and `dirtyForms` in the enclosing IIFE).
// Writes server answers via `textContent` only.
import { REDIRECT_URIS_EMPTY_COPY } from "../settings/redirectUris.ts";

/** How often the card polls deploy status while a prod deploy is in flight. */
const POLL_MS = 5_000;
/** Backoff interval after a transient poll failure before retrying. */
const POLL_RETRY_MS = 15_000;
/** Consecutive poll failures before pausing polling and offering "Follow again". */
const POLL_FAILURES = 3;

export const REDIRECT_URIS_SCRIPT = `
for (const card of document.querySelectorAll("[data-redirect-uris]")) {
  const form = card.querySelector("form[data-redirect-uris-form]");
  const rowsEl = card.querySelector("[data-redirect-uri-rows]");
  const tpl = card.querySelector("template[data-redirect-uri-template]");
  const addBtn = card.querySelector("[data-redirect-uri-add]");
  const resetBtn = card.querySelector("[data-redirect-uri-reset]");
  const discardBtn = card.querySelector("[data-redirect-uri-discard]");
  const deployBtn = card.querySelector("[data-redirect-uri-deploy]");
  const saveBtn = card.querySelector("[data-redirect-uri-save]");
  const pill = card.querySelector("[data-redirect-uris-pill]");
  const callout = card.querySelector("[data-redirect-uris-callout]");
  const note = card.querySelector("[data-redirect-uris-note]");
  const defaults = JSON.parse(card.dataset.redirectUriDefaults ?? "[]");
  const canDispatch = card.dataset.redirectUriCanDispatch === "true";
  let state = JSON.parse(card.dataset.redirectUriState ?? "{}");
  let actionError = null;
  let submitting = false;
  let pollTimer = null;
  let pollFailures = 0;
  let pollGen = 0;

  const isInFlight = (deploy) => deploy !== null && deploy !== undefined && deploy.outcome === null;
  const sameList = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

  const autoSize = (field) => {
    field.style.height = "auto";
    const border = field.offsetHeight - field.clientHeight;
    field.style.height = (field.scrollHeight + border) + "px";
  };

  const syncRowLabels = () => {
    let i = 0;
    for (const row of rowsEl.querySelectorAll("[data-redirect-uri-row]")) {
      i++;
      const field = row.querySelector("[data-redirect-uri-input]");
      const remove = row.querySelector("[data-redirect-uri-remove]");
      if (field) {
        field.setAttribute("aria-label", "Redirect URI " + i);
        autoSize(field);
      }
      if (remove) {
        const val = field ? field.value.trim() : "";
        remove.setAttribute("aria-label", val === "" ? "Remove redirect URI " + i : "Remove redirect URI " + val);
      }
    }
  };

  const readInputs = () => {
    const out = [];
    for (const field of rowsEl.querySelectorAll("[data-redirect-uri-input]")) {
      const v = field.value.trim();
      if (v !== "") out.push(v);
    }
    return out;
  };

  const makeRow = (value) => {
    const frag = tpl.content.cloneNode(true);
    const field = frag.querySelector("[data-redirect-uri-input]");
    field.value = value;
    return frag;
  };

  const renderRows = (uris) => {
    rowsEl.replaceChildren();
    for (const uri of uris) rowsEl.append(makeRow(uri));
    if (uris.length === 0) rowsEl.append(el("p", ${JSON.stringify(REDIRECT_URIS_EMPTY_COPY)}, "empty-tools"));
    syncRowLabels();
  };

  const makeAlertIcon = () => {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("class", "i");
    svg.setAttribute("aria-hidden", "true");
    const use = document.createElementNS(ns, "use");
    use.setAttribute("href", "#i-alert");
    svg.append(use);
    return svg;
  };

  const postRedirectUris = async (body) => {
    try {
      const send = () =>
        fetch("/_t3flare/settings/api/mcp/redirect-uris", {
          method: "POST",
          headers: { "content-type": "application/json", "x-t3flare-csrf": csrf },
          body: JSON.stringify(body),
          credentials: "same-origin",
        });
      let response = await send();
      if (response.status === 403 && (await response.clone().text()).includes("bad CSRF token") && (await freshToken()))
        response = await send();
      const text = await response.text();
      let parsed = null;
      try {
        parsed = text === "" ? null : JSON.parse(text);
      } catch {
        parsed = null;
      }
      if (response.ok) {
        if (parsed !== null && typeof parsed === "object") return { ok: true, status: response.status, json: parsed };
        return { ok: false, status: response.status, json: null, error: "Unexpected response from panel." };
      }
      const message =
        parsed !== null && typeof parsed === "object" && typeof parsed.error === "string"
          ? parsed.error
          : text.trim() || "Refused (" + response.status + ")";
      return { ok: false, status: response.status, json: parsed, error: message };
    } catch (error) {
      return {
        ok: false,
        status: 0,
        json: null,
        error: "Could not reach the panel: " + (error && error.message ? error.message : String(error)),
      };
    }
  };

  const setCallout = (kind, title, text, opts) => {
    if (kind === null) {
      callout.hidden = true;
      callout.removeAttribute("role");
      callout.removeAttribute("aria-live");
      callout.replaceChildren();
      return;
    }
    callout.hidden = false;
    callout.className = kind === "err" ? "callout redirect-uris-callout" : "callout callout-warn redirect-uris-callout";
    callout.setAttribute("role", kind === "err" ? "alert" : "status");
    callout.setAttribute("aria-live", kind === "err" ? "assertive" : "polite");
    callout.replaceChildren();
    callout.append(makeAlertIcon());
    const body = el("div");
    body.append(el("strong", title));
    const p = el("p", text);
    const runUrl = opts && opts.runUrl;
    if (typeof runUrl === "string" && runUrl.startsWith("https://")) {
      p.append(document.createTextNode(" "));
      const link = el("a", "View workflow run");
      link.href = runUrl;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      p.append(link);
    }
    body.append(p);
    if (opts && opts.actionLabel && opts.onAction) {
      const actions = el("div", undefined, "callout-actions");
      const btn = el("button", opts.actionLabel, "btn btn-sm");
      btn.type = "button";
      btn.addEventListener("click", opts.onAction);
      actions.append(btn);
      body.append(actions);
    }
    callout.append(body);
  };

  const renderStatusCallout = () => {
    if (actionError !== null) {
      setCallout("err", actionError.title, actionError.text, actionError.opts);
      return;
    }
    const deploying = isInFlight(state.deploy);
    const failedPending = state.deploy?.outcome?.status === "failed" && state.pendingDeploy;
    const revInfo = "Saved revision " + state.revision + " · Applied revision " + state.appliedRevision + ".";
    if (deploying) {
      const phase = state.deploy.run === null
        ? "Waiting for GitHub Actions to list the prod deploy run…"
        : state.deploy.startedAt === null
          ? "Queued in GitHub Actions (prod concurrency group)…"
          : "Deploying updated SettingsAccess allowlist to prod…";
      const extra = state.deployError ? " (Could not refresh status: " + state.deployError + ")" : "";
      const stopped = pollFailures >= ${POLL_FAILURES};
      setCallout(
        "warn",
        stopped ? "Stopped following prod deploy" : "Prod deploy in progress",
        (stopped ? "Could not reach the panel to refresh status. " : "") + phase + extra,
        {
          runUrl: state.deploy.run?.url,
          ...(stopped
            ? {
                actionLabel: "Follow again",
                onAction: () => {
                  pollFailures = 0;
                  if (note) note.textContent = "Checking deploy status…";
                  renderStatusCallout();
                  schedulePoll(0);
                },
              }
            : {}),
        },
      );
    } else if (failedPending) {
      setCallout("err", "Last deploy failed", state.deploy.outcome.reason + " " + revInfo, {
        runUrl: state.deploy.run?.url,
      });
    } else if (state.pendingDeploy) {
      const msg = canDispatch
        ? revInfo + " Deploy to apply to Cloudflare Access."
        : revInfo + " Run node apps/environment/scripts/stage.ts deploy <stage> to apply to Cloudflare Access.";
      setCallout("warn", "Pending deploy", msg);
    } else {
      setCallout(null);
    }
  };

  const syncButtons = () => {
    const deploying = isInFlight(state.deploy);
    const locked = deploying || submitting;
    const failedPending = state.deploy?.outcome?.status === "failed" && state.pendingDeploy;
    const current = readInputs();
    const dirty = !sameList(current, state.uris ?? []);
    if (dirty) dirtyForms.add(form);
    else dirtyForms.delete(form);

    for (const field of rowsEl.querySelectorAll("[data-redirect-uri-input]")) field.disabled = locked;
    for (const btn of rowsEl.querySelectorAll("button[data-redirect-uri-remove]")) btn.disabled = locked;
    if (addBtn) addBtn.disabled = locked;
    if (resetBtn) resetBtn.disabled = locked || sameList(current, defaults);
    if (discardBtn) discardBtn.disabled = locked || !dirty;
    if (saveBtn) {
      saveBtn.disabled = locked || !dirty;
      saveBtn.textContent = canDispatch ? "Save & Deploy" : "Save";
    }
    if (deployBtn) {
      const showDeploy = canDispatch && !deploying && state.pendingDeploy;
      deployBtn.hidden = !showDeploy;
      deployBtn.disabled = !showDeploy || submitting || dirty;
      deployBtn.textContent = failedPending ? "Retry deploy" : "Deploy pending changes";
      deployBtn.classList.toggle("btn-primary", showDeploy && !submitting && !dirty);
    }
    if (note && !locked) {
      if (dirty) note.textContent = "Unsaved changes";
      else if (note.textContent === "Unsaved changes") note.textContent = "";
    }
  };

  const stopPoll = () => {
    if (pollTimer !== null) { clearTimeout(pollTimer); pollTimer = null; }
  };

  const applyView = (next, syncRows) => {
    state = next;
    const deploying = isInFlight(state.deploy);
    const failedPending = state.deploy?.outcome?.status === "failed" && state.pendingDeploy;
    if (syncRows) renderRows(state.uris ?? []);

    if (pill) {
      if (deploying) {
        pill.textContent = state.deploy.startedAt === null ? "Deploy queued" : "Deploying";
        pill.className = "pill pill-warn";
      } else if (failedPending) {
        pill.textContent = "Deploy failed";
        pill.className = "pill pill-err";
      } else if (state.pendingDeploy) {
        pill.textContent = "Pending deploy";
        pill.className = "pill pill-warn";
      } else {
        pill.textContent = "Applied";
        pill.className = "pill pill-ok";
      }
    }

    renderStatusCallout();
    syncButtons();
    if (deploying) schedulePoll(${POLL_MS});
    else stopPoll();
  };

  const schedulePoll = (delay) => {
    stopPoll();
    const gen = pollGen;
    pollTimer = setTimeout(async () => {
      pollTimer = null;
      try {
        const next = await getJson("/_t3flare/settings/api/mcp/redirect-uris");
        if (gen !== pollGen) return;
        pollFailures = 0;
        applyView(next, false);
        if (!isInFlight(next.deploy)) {
          if (next.deploy?.outcome?.status === "succeeded" && !next.pendingDeploy && note) {
            note.textContent = "Applied to Cloudflare Access (revision " + next.appliedRevision + ").";
          } else if (next.deploy?.outcome?.status === "failed" && note) {
            note.textContent = "Prod deploy failed. Review the error above and retry.";
          }
        }
      } catch (error) {
        if (gen !== pollGen) return;
        pollFailures++;
        if (pollFailures >= ${POLL_FAILURES}) {
          if (note) note.textContent = "Stopped polling deploy status (" + (error?.message ?? String(error)) + ").";
          renderStatusCallout();
        } else {
          schedulePoll(${POLL_RETRY_MS});
        }
      }
    }, delay);
  };

  const handleConflict = (answer, fallbackTitle) => {
    const fresh = answer.json && typeof answer.json === "object" ? answer.json.state : undefined;
    if (fresh && isInFlight(fresh.deploy)) {
      actionError = null;
      applyView(fresh, false);
      if (note) note.textContent = "A prod deploy is already in progress.";
      return;
    }
    if (fresh && typeof fresh.revision === "number") {
      actionError = {
        title: "Redirect URIs changed elsewhere",
        text: answer.error + " Your draft edits were kept below.",
        opts: {
          actionLabel: "Load latest revision (" + fresh.revision + ")",
          onAction: () => {
            actionError = null;
            applyView(fresh, true);
            if (note) note.textContent = "Loaded revision " + fresh.revision + ".";
          },
        },
      };
      renderStatusCallout();
      if (note) note.textContent = "";
      return;
    }
    actionError = { title: fallbackTitle, text: answer.error };
    renderStatusCallout();
    if (note) note.textContent = "";
  };

  rowsEl.addEventListener("input", (event) => {
    if (event.target instanceof HTMLTextAreaElement) autoSize(event.target);
    syncRowLabels();
    syncButtons();
  });
  rowsEl.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && event.target instanceof HTMLTextAreaElement) {
      event.preventDefault();
      if (saveBtn && !saveBtn.disabled) form.requestSubmit();
    }
  });
  rowsEl.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target.closest("button[data-redirect-uri-remove]") : null;
    if (target === null) return;
    const row = target.closest("[data-redirect-uri-row]");
    const sibling = row?.nextElementSibling?.matches("[data-redirect-uri-row]")
      ? row.nextElementSibling
      : row?.previousElementSibling?.matches("[data-redirect-uri-row]")
        ? row.previousElementSibling
        : null;
    row?.remove();
    const remaining = rowsEl.querySelectorAll("[data-redirect-uri-row]");
    if (remaining.length === 0) {
      rowsEl.append(el("p", ${JSON.stringify(REDIRECT_URIS_EMPTY_COPY)}, "empty-tools"));
      addBtn?.focus();
    } else {
      sibling?.querySelector("[data-redirect-uri-input]")?.focus();
    }
    syncRowLabels();
    syncButtons();
  });

  if (addBtn) {
    addBtn.addEventListener("click", () => {
      rowsEl.querySelector(".empty-tools")?.remove();
      rowsEl.append(makeRow(""));
      syncRowLabels();
      const fields = rowsEl.querySelectorAll("[data-redirect-uri-input]");
      fields[fields.length - 1]?.focus();
      syncButtons();
    });
  }

  if (resetBtn) {
    resetBtn.addEventListener("click", () => {
      actionError = null;
      renderRows(defaults);
      renderStatusCallout();
      syncButtons();
      if (note) note.textContent = "Defaults staged — save to apply.";
    });
  }

  if (discardBtn) {
    discardBtn.addEventListener("click", () => {
      actionError = null;
      renderRows(state.uris ?? []);
      renderStatusCallout();
      syncButtons();
      if (note) note.textContent = "Changes discarded.";
    });
  }

  if (deployBtn) {
    deployBtn.addEventListener("click", async () => {
      actionError = null;
      submitting = true;
      pollGen++;
      stopPoll();
      busy(deployBtn, true);
      syncButtons();
      if (note) note.textContent = "Dispatching prod deploy…";
      const answer = await postRedirectUris({
        action: "deploy",
        expectedRevision: state.revision,
      });
      submitting = false;
      busy(deployBtn, false);
      if (answer.ok) {
        applyView(answer.json, false);
        if (note) note.textContent = answer.json.dispatched ? "Prod deploy dispatched." : "Deploy dispatch failed.";
        return;
      }
      if (answer.status === 409) {
        handleConflict(answer, "Could not dispatch deploy");
        syncButtons();
        return;
      }
      actionError = { title: "Could not dispatch deploy", text: answer.error };
      renderStatusCallout();
      syncButtons();
      if (note) note.textContent = "";
    });
  }

  if (form) {
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      actionError = null;
      submitting = true;
      pollGen++;
      stopPoll();
      const uris = readInputs();
      busy(saveBtn, true);
      syncButtons();
      if (note) note.textContent = canDispatch ? "Saving and dispatching prod deploy…" : "Saving…";
      const answer = await postRedirectUris({
        uris,
        expectedRevision: state.revision,
      });
      submitting = false;
      busy(saveBtn, false);
      if (answer.ok) {
        applyView(answer.json, true);
        if (note) {
          note.textContent = !canDispatch
            ? "Saved (revision " + answer.json.revision + "). Deploy this stage to apply."
            : answer.json.dispatched
              ? "Saved (revision " + answer.json.revision + ") and dispatched prod deploy."
              : answer.json.pendingDeploy
                ? "Saved (revision " + answer.json.revision + "), but deploy dispatch failed."
                : "No changes to deploy (revision " + answer.json.revision + ").";
        }
        return;
      }
      if (answer.status === 409) {
        handleConflict(answer, "Could not save redirect URIs");
        syncButtons();
        return;
      }
      actionError = { title: "Could not save redirect URIs", text: answer.error };
      renderStatusCallout();
      syncButtons();
      if (note) note.textContent = "";
    });
  }

  const resizeAll = () => {
    for (const field of rowsEl.querySelectorAll("[data-redirect-uri-input]")) autoSize(field);
  };
  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(resizeAll).observe(rowsEl);
  } else {
    window.addEventListener("resize", resizeAll);
  }

  syncRowLabels();
  applyView(state, false);
}
`;
