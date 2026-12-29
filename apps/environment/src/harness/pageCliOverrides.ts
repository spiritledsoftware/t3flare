// Client script for the CLI agents card on `/_t3flare/settings/status` (ADR-0054, #384).
// Concatenated into `SCRIPT` in `pageScript.ts` (shares `post`, `busy`, `el`, `notify`, `formatBytes`).
// Writes server answers via `textContent` only (CSP- and XSS-safe).

/** How often the CLI agents card polls `/api/cli-overrides` while a staged CLI update runs (matches `TEST_POLL_MS`). */
export const CLI_UPDATE_POLL_MS = 5_000;
/** Backoff after a failed status poll before retrying (matches `TEST_POLL_RETRY_MS`). */
export const CLI_UPDATE_POLL_RETRY_MS = 15_000;
/** Consecutive failed polls after which polling pauses with a Follow again button (matches `TEST_POLL_FAILURES`). */
export const CLI_UPDATE_POLL_FAILURES = 3;

export const CLI_OVERRIDES_SCRIPT = `
for (const card of document.querySelectorAll("[data-cli-overrides]")) {
  const pill = card.querySelector("[data-cli-overrides-pill]");
  const result = card.querySelector("[data-cli-overrides-result]");
  const resetAllBtn = card.querySelector("[data-cli-overrides-reset-all]");
  const rowsBody = card.querySelector("[data-cli-overrides-rows]");
  const updateBlock = card.querySelector("[data-cli-update-block]");
  const updatePill = card.querySelector("[data-cli-update-pill]");
  const updateLine = card.querySelector("[data-cli-update-line]");
  const updateFollow = card.querySelector("[data-cli-update-follow]");
  const updateOutput = card.querySelector("[data-cli-update-output]");
  const updateOutputSummary = card.querySelector("[data-cli-update-output-summary]");
  const updateOutputText = card.querySelector("[data-cli-update-output-text]");
  const cliWhen = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  const fmtTime = (ms) => {
    const dt = new Date(ms);
    return Number.isNaN(dt.getTime()) ? "" : cliWhen.format(dt);
  };
  const isActiveUpdate = (u) => Boolean(u && (u.state === "building" || (u.state === "ready" && u.awaitingCommit !== true)));
  const pillSpec = (u) => {
    const state = u ? u.state : "";
    if (state === "building") return { label: "Updating", tone: "warn" };
    if (state === "ready") return u.awaitingCommit === true ? { label: "Ready to commit", tone: "warn" } : { label: "Committing", tone: "warn" };
    if (state === "committed") return { label: "Updated", tone: "ok" };
    if (state === "superseded") return { label: "Up to date", tone: "ok" };
    if (state === "failed") return { label: "Update failed", tone: "err" };
    return { label: "", tone: "" };
  };
  const describeUpdate = (u) => {
    const subject = u.from && u.to && u.from !== u.to ? u.label + " " + u.from + " -> " + u.to : u.to ? u.label + " " + u.to : u.label;
    if (u.state === "building") {
      const step = u.waitingForBudget === true ? "waiting for room under the Container budget" : (u.phase || "starting");
      const mode = u.mode ? ", " + u.mode : "";
      return "updating " + subject + " since " + fmtTime(u.startedAt) + " (" + step + mode + ")";
    }
    if (u.state === "ready") {
      return u.awaitingCommit === true
        ? "proved " + subject + " at " + fmtTime(u.updatedAt) + "; press Update again to commit"
        : "proved " + subject + " at " + fmtTime(u.updatedAt) + "; committing override";
    }
    if (u.state === "committed") return "updated " + subject + " at " + fmtTime(u.updatedAt);
    if (u.state === "superseded") return subject + " already at or above the deployed Workspace image floor (" + fmtTime(u.updatedAt) + ")";
    const phase = u.phase ? " during " + u.phase : "";
    const exit = typeof u.exitCode === "number" ? " (exit " + u.exitCode + ")" : "";
    const detail = u.message ? ": " + u.message : "";
    return subject + " failed " + fmtTime(u.updatedAt) + phase + exit + detail;
  };
  let polling;
  let pollFailures = 0;

  const renderRow = (entry) => {
    const tr = el("tr");
    tr.dataset.cliRow = entry.cli;

    const tdCli = el("td");
    tdCli.dataset.label = "CLI";
    const cliDiv = el("div");
    cliDiv.append(el("strong", entry.label));
    const cliSrc = el("span", undefined, "src");
    cliSrc.append(el("code", entry.cli));
    cliDiv.append(cliSrc);
    tdCli.append(cliDiv);

    const tdFloor = el("td");
    tdFloor.dataset.label = "Image floor";
    const floorDiv = el("div");
    floorDiv.append(el("code", entry.floor));
    if (entry.floorPackageVersion && entry.floorSdkVersion) {
      floorDiv.append(el("span", "ACP " + entry.floorPackageVersion + " \\u00b7 SDK " + entry.floorSdkVersion, "src"));
    }
    tdFloor.append(floorDiv);

    const tdOverride = el("td");
    tdOverride.dataset.label = "Active override";
    const overrideDiv = el("div");
    if (entry.override !== null) {
      const badge = el("span", undefined, "pill pill-warn");
      badge.append(el("code", entry.override));
      overrideDiv.append(badge);
      if (entry.overridePackageVersion && entry.overrideSdkVersion) {
        overrideDiv.append(el("span", "ACP " + entry.overridePackageVersion + " \\u00b7 SDK " + entry.overrideSdkVersion, "src"));
      }
    } else {
      overrideDiv.append(el("span", "Image floor", "muted"));
    }
    tdOverride.append(overrideDiv);

    const tdEffective = el("td");
    tdEffective.dataset.label = "Effective";
    const effDiv = el("div");
    effDiv.append(el("code", entry.effective));
    tdEffective.append(effDiv);

    const tdAct = el("td", undefined, "actions");
    tdAct.dataset.label = "Actions";
    const actDiv = el("div");
    const btn = el("button", "Reset to image floor", "btn btn-sm");
    btn.type = "button";
    btn.dataset.cliOverrideReset = entry.cli;
    if (entry.override === null) btn.disabled = true;
    actDiv.append(btn);
    tdAct.append(actDiv);

    tr.append(tdCli, tdFloor, tdOverride, tdEffective, tdAct);
    return tr;
  };

  const applyUpdateStatus = (staged) => {
    const nextState = staged && typeof staged.state === "string" ? staged.state : "idle";
    const wasActive = card.dataset.cliUpdateActive === "true";
    const isActive = isActiveUpdate(staged);
    const output = staged && typeof staged.output === "string" ? staged.output : "";
    card.dataset.cliUpdateState = nextState;
    if (isActive) card.dataset.cliUpdateActive = "true";
    else delete card.dataset.cliUpdateActive;
    if (wasActive && !isActive && result) {
      result.textContent =
        nextState === "committed"
          ? "CLI update completed."
          : nextState === "failed"
            ? output !== ""
              ? "CLI update failed; output is below."
              : "CLI update failed."
            : nextState === "superseded"
              ? "CLI is already at or above the deployed Workspace image floor."
              : nextState === "ready"
                ? "CLI update was proved in the Builder; press Update again to commit it."
                : "";
    }
    if (updateBlock) {
      updateBlock.hidden = staged === null || staged === undefined;
      if (staged !== null && staged !== undefined) {
        const spec = pillSpec(staged);
        if (updatePill) {
          updatePill.className = "pill" + (spec.tone === "" ? "" : " pill-" + spec.tone);
          updatePill.textContent = spec.label;
        }
        if (updateLine) updateLine.textContent = describeUpdate(staged);
        if (updateOutput) {
          updateOutput.hidden = output === "";
          updateOutput.open = nextState === "failed" && output !== "";
        }
        if (updateOutputSummary) {
          updateOutputSummary.textContent =
            output === ""
              ? "none"
              : "the last " + formatBytes(new TextEncoder().encode(output).length) + ", secret values blanked";
        }
        if (updateOutputText) {
          updateOutputText.textContent = output;
          updateOutputText.hidden = output === "";
        }
      }
    }
    clearTimeout(polling);
    if (isActive) polling = setTimeout(followUpdate, ${CLI_UPDATE_POLL_MS});
  };

  const applyView = (data) => {
    const active = typeof data.activeCount === "number" ? data.activeCount : 0;
    if (pill) {
      pill.textContent = active === 0 ? "All at image floor" : active + (active === 1 ? " override active" : " overrides active");
      pill.className = active === 0 ? "pill pill-ok" : "pill pill-warn";
    }
    if (resetAllBtn) resetAllBtn.disabled = active === 0;
    if (rowsBody && Array.isArray(data.clis)) {
      rowsBody.replaceChildren(...data.clis.map(renderRow));
    }
    if (Object.prototype.hasOwnProperty.call(data, "stagedCliUpdate")) {
      applyUpdateStatus(data.stagedCliUpdate);
    }
  };

  const followUpdate = async () => {
    let why;
    try {
      const response = await fetch("/_t3flare/settings/api/cli-overrides", { credentials: "same-origin" });
      if (response.ok) {
        pollFailures = 0;
        if (updateFollow) updateFollow.hidden = true;
        applyView(await response.json());
        return;
      }
      why = "the panel answered " + response.status + (response.status === 401 || response.status === 403 ? "; the sign-in may have expired" : "");
    } catch {
      why = "the panel could not be reached";
    }
    pollFailures += 1;
    if (pollFailures < ${CLI_UPDATE_POLL_FAILURES}) {
      polling = setTimeout(followUpdate, ${CLI_UPDATE_POLL_RETRY_MS});
      return;
    }
    if (result) result.textContent = "Stopped following the CLI update (" + why + "). It goes on in the Builder; Follow again reads it.";
    if (updateFollow) updateFollow.hidden = false;
  };

  if (updateFollow) {
    updateFollow.addEventListener("click", () => {
      updateFollow.hidden = true;
      pollFailures = 0;
      if (result) result.textContent = "Following the CLI update again\\u2026";
      void followUpdate();
    });
  }
  if (card.dataset.cliUpdateActive === "true") {
    polling = setTimeout(followUpdate, ${CLI_UPDATE_POLL_MS});
  }

  const resetOverrides = async (cli, control) => {
    if (result) result.textContent = cli === undefined ? "Resetting all CLI overrides\\u2026" : "Resetting " + cli + " to image floor\\u2026";
    const response = await post(
      "/_t3flare/settings/api/cli-overrides/reset",
      cli === undefined ? {} : { cli },
      control,
    );
    if (response === undefined) {
      if (result) result.textContent = "";
      return;
    }
    busy(control, false);
    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    if (data === null || typeof data !== "object") {
      if (result) result.textContent = "";
      notify("err", "Unexpected response from panel.");
      return;
    }
    applyView(data);
    const msg =
      data.changed === true
        ? cli === undefined
          ? "Reset " + (data.removed?.length ?? 0) + " CLI override" + (data.removed?.length === 1 ? "" : "s") + " to the Workspace image floor."
          : "Reset " + cli + " to the Workspace image floor."
        : "Already at the Workspace image floor.";
    if (result) result.textContent = msg;
    notify("ok", msg);
  };

  if (resetAllBtn) {
    resetAllBtn.addEventListener("click", () => void resetOverrides(undefined, resetAllBtn));
  }
  card.addEventListener("click", (event) => {
    const btn = event.target instanceof Element ? event.target.closest("button[data-cli-override-reset]") : null;
    if (btn === null || btn.disabled) return;
    const cli = btn.dataset.cliOverrideReset;
    if (cli) void resetOverrides(cli, btn);
  });
}
`;
