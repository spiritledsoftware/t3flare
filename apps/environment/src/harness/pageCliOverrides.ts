// Client script for the CLI agents card on `/_t3flare/settings/status` (ADR-0054, #384).
// Concatenated into `SCRIPT` in `pageScript.ts` (shares `post`, `busy`, `el`, `notify`).
// Writes server answers via `textContent` only (CSP- and XSS-safe).

export const CLI_OVERRIDES_SCRIPT = `
for (const card of document.querySelectorAll("[data-cli-overrides]")) {
  const pill = card.querySelector("[data-cli-overrides-pill]");
  const result = card.querySelector("[data-cli-overrides-result]");
  const resetAllBtn = card.querySelector("[data-cli-overrides-reset-all]");
  const rowsBody = card.querySelector("[data-cli-overrides-rows]");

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
  };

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
