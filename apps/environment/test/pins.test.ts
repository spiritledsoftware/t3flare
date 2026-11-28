// @effect-diagnostics nodeBuiltinImport:off
// The pins an Update moves, named once (ADR-0037, ADR-0041; review A1, A5, A6): t3's release tags on each t3 track, branch
// names and what a land deletes, the proof a trusted job records, and the CLI list the workflow offers.
import * as fs from "node:fs";
import * as path from "node:path";

import { parse } from "yaml";
import { describe, expect, it } from "vitest";

import {
  branchOf,
  compareVersions,
  landedBranches,
  newestOnTrack,
  parsePin,
  pinOf,
  pinOfBranch,
  pinTagOf,
  pinText,
  proofRunRefusal,
  provenStatus,
  t3TrackOf,
  trackOfTag,
  trackOfVersion,
  UPDATABLE_CLIS,
} from "../src/updates/pins.ts";

describe("t3 tracks", () => {
  it("names a tag's and a version's track; anything else has none", () => {
    expect(trackOfTag("v0.1.11")).toBe("stable");
    expect(trackOfTag("v0.1.11-nightly.20261120.4979")).toBe("nightly");
    expect(trackOfTag("v0.1.10-preview.20261112.4593")).toBeUndefined();
    expect(trackOfTag("0.1.11")).toBeUndefined();
    expect(trackOfTag("v0.1.11\nsha=evil")).toBeUndefined();
    expect(trackOfVersion("0.1.11")).toBe("stable");
    expect(trackOfVersion("0.1.12-nightly.20261120.4994")).toBe("nightly");
    expect(trackOfVersion("v0.1.11")).toBeUndefined();
  });

  it("reads the setting's value: stable or nightly, nothing else", () => {
    expect(t3TrackOf("stable")).toBe("stable");
    expect(t3TrackOf("nightly")).toBe("nightly");
    expect(t3TrackOf("preview")).toBeUndefined();
    expect(t3TrackOf("Stable")).toBeUndefined();
    expect(t3TrackOf(undefined)).toBeUndefined();
  });

  it("finds the newest tag on a track by semver: a nightly by version, then date, then run", () => {
    const tags = [
      "v0.1.11-nightly.20261117.4851",
      "v0.1.11-nightly.20261117.999",
      "v0.1.10-nightly.20261118.1",
      "v0.1.9",
      "v0.1.11",
      "v0.1.10",
      "v0.1.10-preview.20261112.4593",
      "nightly",
    ];
    expect(newestOnTrack(tags, "nightly")).toBe("v0.1.11-nightly.20261117.4851");
    expect(newestOnTrack(["v0.1.11-nightly.20261117.4851", "v0.1.11-nightly.20261118.1"], "nightly")).toBe(
      "v0.1.11-nightly.20261118.1",
    );
    expect(newestOnTrack(tags, "stable")).toBe("v0.1.11");
    expect(newestOnTrack(["v0.2.0"], "nightly")).toBeUndefined();
    expect(newestOnTrack(["v0.1.11-nightly.20261117.4851"], "stable")).toBeUndefined();
  });

  it("names a pin by its track's tag when it carries one, else by the other track's (a stable is a promoted nightly)", () => {
    const both = ["v0.1.11-nightly.20261120.4979", "v0.1.11"];
    expect(pinTagOf(both, "stable")).toBe("v0.1.11");
    expect(pinTagOf(both, "nightly")).toBe("v0.1.11-nightly.20261120.4979");
    expect(pinTagOf(["v0.1.12-nightly.20261120.4994"], "stable")).toBe("v0.1.12-nightly.20261120.4994");
    expect(pinTagOf(["v0.1.12"], "nightly")).toBe("v0.1.12");
    expect(pinTagOf(["v0.1.10-preview.20261112.4593", "nightly-latest"], "stable")).toBeUndefined();
  });
});

describe("versions", () => {
  it("order as semver: a release above its own nightlies, below the next version's", () => {
    expect(compareVersions("0.1.12", "0.1.12-nightly.20261120.4994")).toBeGreaterThan(0);
    expect(compareVersions("0.1.11", "0.1.12-nightly.20261120.4994")).toBeLessThan(0);
    expect(compareVersions("0.1.11-nightly.20261117.999", "0.1.11-nightly.20261117.4851")).toBeLessThan(0);
    expect(compareVersions("0.1.11-nightly.20261118.1", "0.1.11-nightly.20261117.4851")).toBeGreaterThan(0);
    expect(compareVersions("0.10.0", "0.9.9")).toBeGreaterThan(0);
    expect(compareVersions("0.169.0", "0.169.0")).toBe(0);
  });
});

describe("bump branches", () => {
  it("are made and parsed in one place, and only valid pins make one", () => {
    expect(branchOf({ kind: "t3", tag: "v0.1.11-nightly.20261117.4851" })).toBe("bump/v0.1.11-nightly.20261117.4851");
    expect(branchOf({ kind: "cli", cli: "codex", version: "0.169.0" })).toBe("bump/cli-codex-0.169.0");
    expect(branchOf({ kind: "cli", cli: "antigravity", version: "1.6.0" })).toBe("bump/cli-antigravity-1.6.0");
    expect(pinOfBranch("bump/cli-codex-0.169.0")).toEqual({ kind: "cli", cli: "codex", version: "0.169.0" });
    expect(pinOfBranch("bump/cli-antigravity-1.6.0")).toEqual({ kind: "cli", cli: "antigravity", version: "1.6.0" });
    expect(pinOfBranch("bump/cli-codex-0.169.0-rc.1")).toBeUndefined();
    expect(pinOfBranch("main")).toBeUndefined();
    expect(pinOf({ kind: "cli", cli: "antigravity", version: "1.6.0" })).toEqual({
      kind: "cli",
      cli: "antigravity",
      version: "1.6.0",
    });
    expect(pinOf({ kind: "cli", cli: "opencode", version: "1.0.0" })).toMatch(/not an updatable CLI/);
    expect(pinOf({ kind: "cli", cli: "codex", version: "1.0.0; rm" })).toMatch(/not an exact version/);
    expect(pinOf({ kind: "t3", tag: "v0.1.11-nightly.20261117.4851" })).toEqual({
      kind: "t3",
      tag: "v0.1.11-nightly.20261117.4851",
    });
    expect(pinOf({ kind: "t3", tag: "v0.1.12" })).toEqual({ kind: "t3", tag: "v0.1.12" });
    expect(pinOf({ kind: "t3", tag: "v0.1.10-preview.20261112.4593" })).toMatch(/not a t3 release tag/);
    expect(branchOf({ kind: "t3", tag: "v0.1.12" })).toBe("bump/v0.1.12");
    expect(pinOfBranch("bump/v0.1.12")).toEqual({ kind: "t3", tag: "v0.1.12" });
  });

  it("a land deletes only its kind's and CLI's branches at or below its version (A5)", () => {
    const branches = [
      "bump/v0.1.11-nightly.20261117.4825",
      "bump/v0.1.11-nightly.20261117.4851",
      "bump/v0.1.11-nightly.20261118.1",
      "bump/cli-codex-0.167.2",
      "bump/cli-codex-0.169.0",
      "bump/cli-codex-0.170.0",
      "bump/cli-claude-0.100.0",
      "bump/cli-antigravity-1.5.19",
      "bump/cli-antigravity-1.6.0",
      "bump/cli-antigravity-1.7.0",
      "bump/cli-pi-0.0.1-beta",
      "feature/x",
    ];
    expect(landedBranches({ kind: "t3", tag: "v0.1.11-nightly.20261117.4851" }, branches)).toEqual([
      "bump/v0.1.11-nightly.20261117.4825",
      "bump/v0.1.11-nightly.20261117.4851",
    ]);
    // A stable lands above its own nightlies.
    expect(
      landedBranches({ kind: "t3", tag: "v0.1.11" }, [
        ...branches,
        "bump/v0.1.11",
        "bump/v0.1.12-nightly.20261120.4994",
      ]),
    ).toEqual([
      "bump/v0.1.11-nightly.20261117.4825",
      "bump/v0.1.11-nightly.20261117.4851",
      "bump/v0.1.11-nightly.20261118.1",
      "bump/v0.1.11",
    ]);
    expect(landedBranches({ kind: "cli", cli: "codex", version: "0.169.0" }, branches)).toEqual([
      "bump/cli-codex-0.167.2",
      "bump/cli-codex-0.169.0",
    ]);
    expect(landedBranches({ kind: "cli", cli: "antigravity", version: "1.6.0" }, branches)).toEqual([
      "bump/cli-antigravity-1.5.19",
      "bump/cli-antigravity-1.6.0",
    ]);
  });
});

describe("the proven status (A1, B1)", () => {
  const url = "https://github.com/ian-pascoe/t3flare/actions/runs/42";
  const status = (patch: Record<string, unknown>) => ({
    context: "t3flare/proven",
    state: "success",
    description: "gate=full",
    target_url: url,
    creator: { login: "github-actions[bot]" },
    ...patch,
  });

  it("reads the newest t3flare/proven success set by GitHub Actions, with the run it names", () => {
    expect(provenStatus([status({})])).toEqual({ gate: "full", runId: 42, repository: "ian-pascoe/t3flare" });
    expect(provenStatus([status({ description: "gate=update" }), status({})])?.gate).toBe("update");
    expect(provenStatus([{ context: "ci", state: "success" }, status({})])?.gate).toBe("full");
  });

  it("ignores a status anyone else set, a failure, a strange gate, or one naming no run", () => {
    expect(provenStatus([status({ creator: { login: "t3flare[bot]" } })])).toBeUndefined();
    expect(provenStatus([status({ state: "failure" })])).toBeUndefined();
    expect(provenStatus([status({ description: "gate=anything" })])).toBeUndefined();
    expect(provenStatus([status({ target_url: "https://evil.example/actions/runs/42" })])).toBeUndefined();
    expect(provenStatus([])).toBeUndefined();
  });

  it("counts only a run of a proving workflow, on main, from a schedule or a dispatch, in this repository", () => {
    const run = (patch: Record<string, unknown>) => ({
      path: ".github/workflows/bump.yml",
      head_branch: "main",
      event: "workflow_dispatch",
      repository: { full_name: "o/r" },
      head_repository: { full_name: "o/r" },
      ...patch,
    });
    expect(proofRunRefusal(run({}), "o/r")).toBeUndefined();
    expect(proofRunRefusal(run({ path: ".github/workflows/cli-bump.yml", event: "schedule" }), "o/r")).toBeUndefined();
    expect(proofRunRefusal(run({ path: ".github/workflows/forge.yml" }), "o/r")).toMatch(/not a proving workflow/);
    expect(proofRunRefusal(run({ head_branch: "agent/branch" }), "o/r")).toMatch(/not main/);
    expect(proofRunRefusal(run({ event: "push" }), "o/r")).toMatch(/started by push/);
    expect(proofRunRefusal(run({ head_repository: { full_name: "fork/r" } }), "o/r")).toMatch(/not this repository/);
  });
});

describe("a pin as one string (A12)", () => {
  it("round-trips, and refuses anything else", () => {
    for (const pin of [
      { kind: "t3", tag: "v0.1.11-nightly.20261117.4851" },
      { kind: "cli", cli: "claude", version: "0.108.0" },
      { kind: "cli", cli: "antigravity", version: "1.6.0" },
    ] as const)
      expect(parsePin(pinText(pin))).toEqual(pin);
    expect(parsePin("cli:codex:0.169.0:x")).toMatch(/not a pin/);
    expect(parsePin("cli:codex:main")).toMatch(/not an exact version/);
    expect(parsePin("t3:main")).toMatch(/not a t3 release tag/);
    expect(parsePin(undefined)).toMatch(/not a pin/);
  });
});

describe("the CLI list", () => {
  it("is cli-bump.yml's choice of CLIs", () => {
    const workflow = parse(
      fs.readFileSync(path.resolve(import.meta.dirname, "../../../.github/workflows/cli-bump.yml"), "utf8"),
    ) as { on: { workflow_dispatch: { inputs: { cli: { options: Array<string> } } } } };
    expect(workflow.on.workflow_dispatch.inputs.cli.options).toEqual([...UPDATABLE_CLIS]);
  });
});
