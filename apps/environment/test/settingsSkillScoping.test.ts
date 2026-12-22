// #368: per-agent Environment skill scoping in Settings MCP tools (`list_skills`, `change_skills`) and panel API
// (`POST /_t3flare/settings/api/skills/agents`): `agents` on list/view, `install` with optional `agents`, `set_agents`
// narrowing (`free`) vs widening (`asked`), empty array refusal, canonical hashing, Change page / diff rendering, and
// `touchedKeys` overlap & out-of-band conflict detection on `agents` changes.
import { EMPTY_HARNESS } from "@t3flare/harness-registry";
import { afterEach, describe, expect, it } from "vitest";

import { renderChangePage } from "../src/harness/changePage.ts";
import { csrfToken } from "../src/harness/csrf.ts";
import { handleHarness } from "../src/harness/panel.ts";
import { changeText } from "../src/settings/render.ts";
import { HOST, settingsFixture, type SettingsFixture, structured, textOf } from "./settingsFixture.ts";
import { skillMd } from "./skillRepo.fixture.ts";

let fixture: SettingsFixture | undefined;
afterEach(() => {
  fixture?.dispose();
  fixture = undefined;
});

const world = () => {
  fixture = settingsFixture({ harness: EMPTY_HARNESS });
  return fixture;
};

const panelPost = async (f: SettingsFixture, path: string, body: unknown) =>
  handleHarness(
    new Request(`https://${HOST}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: `https://${HOST}`,
        "sec-fetch-site": "same-origin",
        "x-t3flare-csrf": await csrfToken(f.store.csrfKey(), "owner-sub", f.now()),
      },
      body: JSON.stringify(body),
    }),
    f.panel(),
  );

describe("#368: Settings MCP per-agent skill scoping", () => {
  it("installs skills with default or explicit normalized agents and returns agents on list_skills summary and view", async () => {
    const f = world();
    const agent = f.durable("thread-install-scope");
    const commit = f.github.push("o/r", {
      "skills/alpha/SKILL.md": skillMd("alpha", "Alpha skill."),
      "skills/beta/SKILL.md": skillMd("beta", "Beta skill."),
    });

    // Install alpha with default scope ("all").
    const alphaPaused = await f.call(agent, "change_skills", {
      expectedRevision: 0,
      op: "install",
      source: "o/r",
      commit,
      folders: ["skills/alpha"],
    });
    const alphaReq = structured(alphaPaused)?.requestId as string;
    const alphaRecord = f.deps.changes.get(alphaReq)!;
    expect(changeText(alphaRecord.shown!)).toContain("(agents: all agents)");
    expect(structured(await f.resume(agent, alphaReq, { action: "accept" }))).toMatchObject({
      status: "applied",
      revision: 1,
    });

    // Install beta with explicit unordered/duplicate agents -> normalized to canonical SKILL_AGENTS order.
    const betaPaused = await f.call(agent, "change_skills", {
      expectedRevision: 1,
      op: "install",
      source: "o/r",
      commit,
      folders: ["skills/beta"],
      agents: ["claude", "durable", "claude"],
    });
    const betaReq = structured(betaPaused)?.requestId as string;
    const betaRecord = f.deps.changes.get(betaReq)!;
    // Canonical hashing: repeating with canonical order reuses the same open change (same hash).
    const betaRepeat = await f.call(agent, "change_skills", {
      expectedRevision: 1,
      op: "install",
      source: "o/r",
      commit,
      folders: ["skills/beta"],
      agents: ["durable", "claude"],
    });
    expect(structured(betaRepeat)?.requestId).toBe(betaReq);
    // Changing agents produces a distinct hash (does not reuse betaReq; overlaps on skill:beta instead).
    const betaDifferentScope = await f.call(agent, "change_skills", {
      expectedRevision: 1,
      op: "install",
      source: "o/r",
      commit,
      folders: ["skills/beta"],
      agents: ["codex"],
    });
    expect(structured(betaDifferentScope)).toMatchObject({ status: "conflict", reason: "overlap" });
    expect(changeText(betaRecord.shown!)).toContain("(agents: durable, claude)");
    const betaHtml = renderChangePage(betaRecord, { csrf: "tok", now: f.now() });
    expect(betaHtml).toContain("durable, claude");
    expect(betaRecord.proposedSnapshots?.["skill:beta"]).toMatchObject({ agents: ["durable", "claude"] });

    expect(structured(await f.resume(agent, betaReq, { action: "accept" }))).toMatchObject({
      status: "applied",
      revision: 2,
    });

    // list_skills returns agents on both summary list and single-skill view alongside skills revision.
    const listed = structured(await f.call(agent, "list_skills")) as {
      revision: number;
      skills: ReadonlyArray<{ name: string; agents: unknown }>;
    };
    expect(listed.revision).toBe(2);
    expect(listed.skills.map((s) => ({ name: s.name, agents: s.agents }))).toEqual([
      { name: "alpha", agents: "all" },
      { name: "beta", agents: ["durable", "claude"] },
    ]);

    const viewed = structured(await f.call(agent, "list_skills", { name: "beta" })) as {
      revision: number;
      skill: { name: string; agents: unknown };
      skillMd: string;
    };
    expect(viewed.revision).toBe(2);
    expect(viewed.skill.agents).toEqual(["durable", "claude"]);
    expect(viewed.skillMd).toContain("Beta skill.");
  });

  it("tiers set_agents by direction: narrowing is free, widening/sideways is asked, identical is unchanged", async () => {
    const f = world();
    const agent = f.durable("thread-scope-tiers");
    const commit = f.github.push("o/r", { "skills/alpha/SKILL.md": skillMd("alpha", "Alpha skill.") });
    expect(
      (
        await panelPost(f, "/_t3flare/settings/api/skills/install", {
          source: "o/r",
          commit,
          folders: ["skills/alpha"],
        })
      ).status,
    ).toBe(200);
    expect(f.skills.store.revision()).toBe(1);

    // Narrow from "all" -> ["durable", "codex", "claude"]: free, applies immediately without pausing!
    const narrowed1 = await f.call(agent, "change_skills", {
      expectedRevision: 1,
      op: "set_agents",
      name: "alpha",
      agents: ["claude", "durable", "codex"],
    });
    expect(structured(narrowed1)).toMatchObject({ status: "applied", revision: 2 });
    expect(f.skills.store.get("alpha")?.agents).toEqual(["durable", "codex", "claude"]);

    // Identical set in different order -> unchanged.
    const same = await f.call(agent, "change_skills", {
      expectedRevision: 2,
      op: "set_agents",
      name: "alpha",
      agents: ["codex", "claude", "durable"],
    });
    expect(structured(same)).toMatchObject({ status: "unchanged", revision: 2 });

    // Narrow subset further -> ["durable"]: free.
    const narrowed2 = await f.call(agent, "change_skills", {
      expectedRevision: 2,
      op: "set_agents",
      name: "alpha",
      agents: ["durable"],
    });
    expect(structured(narrowed2)).toMatchObject({ status: "applied", revision: 3 });
    expect(f.skills.store.get("alpha")?.agents).toEqual(["durable"]);

    // Widen ["durable"] -> ["durable", "claude"]: asked (pauses for approval), renders diff on card and Change page.
    const widened = await f.call(agent, "change_skills", {
      expectedRevision: 3,
      op: "set_agents",
      name: "alpha",
      agents: ["durable", "claude"],
    });
    const reqId = structured(widened)?.requestId as string;
    expect(reqId).toMatch(/^chg_/);
    const rec = f.deps.changes.get(reqId)!;
    expect(changeText(rec.shown!)).toContain("durable to durable, claude");
    const html = renderChangePage(rec, { csrf: "tok", now: f.now() });
    expect(html).toContain("Change agent scope of the Environment skill alpha");
    expect(html).toContain("durable, claude");

    // Accept applies the widened scope.
    expect(structured(await f.resume(agent, reqId, { action: "accept" }))).toMatchObject({
      status: "applied",
      revision: 4,
    });
    expect(f.skills.store.get("alpha")?.agents).toEqual(["durable", "claude"]);

    // Widen subset -> "all": asked.
    const toAll = await f.call(agent, "change_skills", {
      expectedRevision: 4,
      op: "set_agents",
      name: "alpha",
      agents: "all",
    });
    const toAllId = structured(toAll)?.requestId as string;
    expect(toAllId).toMatch(/^chg_/);
    expect(structured(await f.resume(agent, toAllId, { action: "accept" }))).toMatchObject({
      status: "applied",
      revision: 5,
    });
    expect(f.skills.store.get("alpha")?.agents).toBe("all");
  });

  it("refuses empty agents arrays with guidance to disable instead, and rejects unknown agent IDs", async () => {
    const f = world();
    const agent = f.durable("thread-scope-invalid");
    const commit = f.github.push("o/r", { "skills/alpha/SKILL.md": skillMd("alpha", "Alpha skill.") });
    expect(
      (
        await panelPost(f, "/_t3flare/settings/api/skills/install", {
          source: "o/r",
          commit,
          folders: ["skills/alpha"],
        })
      ).status,
    ).toBe(200);

    // Empty array on install -> refused with disable guidance.
    const emptyInstall = await f.call(agent, "change_skills", {
      expectedRevision: 1,
      op: "install",
      source: "o/r",
      commit,
      folders: ["skills/alpha"],
      agents: [],
    });
    expect(structured(emptyInstall)).toMatchObject({ status: "refused" });
    expect(textOf(emptyInstall)).toContain("disable");

    // Empty array on set_agents -> refused with disable guidance.
    const emptySet = await f.call(agent, "change_skills", {
      expectedRevision: 1,
      op: "set_agents",
      name: "alpha",
      agents: [],
    });
    expect(structured(emptySet)).toMatchObject({ status: "refused" });
    expect(textOf(emptySet)).toContain("disable");

    // Missing agents on set_agents -> refused.
    const missingSet = await f.call(agent, "change_skills", {
      expectedRevision: 1,
      op: "set_agents",
      name: "alpha",
    });
    expect(structured(missingSet)).toMatchObject({ status: "refused" });
    expect(textOf(missingSet)).toContain("disable");

    // Unknown agent ID -> refused.
    const unknownAgent = await f.call(agent, "change_skills", {
      expectedRevision: 1,
      op: "set_agents",
      name: "alpha",
      agents: ["durable", "bogus"],
    });
    expect(structured(unknownAgent)).toMatchObject({ status: "refused" });
    expect(textOf(unknownAgent)).toContain("bogus");
  });

  it("includes agents in canonical hashing, overlap detection, silent rebase, and out-of-band conflict diffs", async () => {
    const f = world();
    const agent = f.durable("thread-scope-conflicts");
    const commit = f.github.push("o/r", {
      "skills/alpha/SKILL.md": skillMd("alpha", "Alpha skill."),
      "skills/beta/SKILL.md": skillMd("beta", "Beta skill."),
    });
    expect(
      (
        await panelPost(f, "/_t3flare/settings/api/skills/install", {
          source: "o/r",
          commit,
          folders: ["skills/alpha", "skills/beta"],
          agents: ["durable"],
        })
      ).status,
    ).toBe(200);
    expect(f.skills.store.revision()).toBe(2);

    // Open a widening set_agents on alpha: ["durable"] -> ["durable", "claude"].
    const openAlpha = await f.call(agent, "change_skills", {
      expectedRevision: 2,
      op: "set_agents",
      name: "alpha",
      agents: ["durable", "claude"],
    });
    const alphaReq = structured(openAlpha)?.requestId as string;
    expect(alphaReq).toMatch(/^chg_/);

    // Another pending change on alpha overlaps on `skill:alpha`!
    const overlap = await f.call(agent, "change_skills", {
      expectedRevision: 2,
      op: "set_agents",
      name: "alpha",
      agents: "all",
    });
    expect(structured(overlap)).toMatchObject({
      status: "conflict",
      reason: "overlap",
      touchedKeys: ["skill:alpha"],
    });

    // Disjoint edit to beta via panel bumps skills revision 2 -> 3 without touching alpha.
    expect(
      (
        await panelPost(f, "/_t3flare/settings/api/skills/agents", {
          name: "beta",
          agents: ["durable", "codex"],
        })
      ).status,
    ).toBe(200);
    expect(f.skills.store.revision()).toBe(3);

    // Approving alpha's pending change silently rebases over beta's edit!
    expect(structured(await f.resume(agent, alphaReq, { action: "accept" }))).toMatchObject({
      status: "applied",
      revision: 4,
      rebased: true,
    });
    expect(f.skills.store.get("alpha")?.agents).toEqual(["durable", "claude"]);
    expect(f.skills.store.get("beta")?.agents).toEqual(["durable", "codex"]);

    // Now open a widening change on beta (["durable", "codex"] -> "all"), then edit beta out-of-band on the panel.
    const openBeta = await f.call(agent, "change_skills", {
      expectedRevision: 4,
      op: "set_agents",
      name: "beta",
      agents: "all",
    });
    const betaReq = structured(openBeta)?.requestId as string;
    expect(
      (
        await panelPost(f, "/_t3flare/settings/api/skills/agents", {
          name: "beta",
          agents: ["durable", "pi"],
        })
      ).status,
    ).toBe(200);
    expect(f.skills.store.revision()).toBe(5);

    // Approving beta's pending change detects the out-of-band agents change and stays open with a conflict diff.
    const conflict = await f.resume(agent, betaReq, { action: "accept" });
    expect(structured(conflict)).toMatchObject({
      status: "conflict",
      reason: "out-of-band",
      changeId: betaReq,
    });
    const conflicts = structured(conflict)?.conflicts as ReadonlyArray<{
      key: string;
      expectedBefore: { agents: unknown };
      currentValue: { agents: unknown };
      proposedValue: { agents: unknown };
    }>;
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({
      key: "skill:beta",
      expectedBefore: { agents: ["durable", "codex"] },
      currentValue: { agents: ["durable", "pi"] },
      proposedValue: { agents: "all" },
    });

    // Applying over resolves the out-of-band conflict cleanly.
    const appliedOver = await f.resume(agent, betaReq, { action: "accept", content: { applyOver: true } });
    expect(structured(appliedOver)).toMatchObject({ status: "applied", revision: 6, appliedOver: true });
    expect(f.skills.store.get("beta")?.agents).toBe("all");
  });

  it("round-trips POST /_t3flare/settings/api/skills/agents and rejects empty selection with HTTP 400", async () => {
    const f = world();
    const commit = f.github.push("o/r", { "skills/alpha/SKILL.md": skillMd("alpha", "Alpha skill.") });
    expect(
      (
        await panelPost(f, "/_t3flare/settings/api/skills/install", {
          source: "o/r",
          commit,
          folders: ["skills/alpha"],
        })
      ).status,
    ).toBe(200);

    // Update to a subset.
    const setSubset = await panelPost(f, "/_t3flare/settings/api/skills/agents", {
      name: "alpha",
      agents: ["opencode", "durable"],
    });
    expect(setSubset.status).toBe(200);
    expect(f.skills.store.get("alpha")?.agents).toEqual(["durable", "opencode"]);

    // Reject empty array with 400.
    const emptyRes = await panelPost(f, "/_t3flare/settings/api/skills/agents", {
      name: "alpha",
      agents: [],
    });
    expect(emptyRes.status).toBe(400);
    expect(f.skills.store.get("alpha")?.agents).toEqual(["durable", "opencode"]);

    // Restore to "all".
    const setAll = await panelPost(f, "/_t3flare/settings/api/skills/agents", {
      name: "alpha",
      agents: "all",
    });
    expect(setAll.status).toBe(200);
    expect(f.skills.store.get("alpha")?.agents).toBe("all");
  });
});
