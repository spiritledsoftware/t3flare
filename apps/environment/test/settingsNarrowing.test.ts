// #364's relaxations, end to end through the own agents' door and the panel: a `free` narrowing change applies at once
// in every non-plan runtime mode (plan mode still refuses it), widening and `previewPorts` still ask, a declined repeat
// clears once the settings it refused have moved, and a change body's explicit null is its absence. Every boundary the
// change keeps (plan refusal, owner-only answers, the revision CAS) is pinned here beside what it relaxed.
import { afterEach, describe, expect, it } from "vitest";

import { decodeHarnessChange, decodeMcpChange } from "../src/harness/changeBodies.ts";
import { csrfToken } from "../src/harness/csrf.ts";
import { handleHarness } from "../src/harness/panel.ts";
import { DURABLE_AGENT, forgetDurableModes, noteDurableModes } from "../src/provider/threadCaller.ts";
import { HOST, settingsFixture, structured, type SettingsFixture } from "./settingsFixture.ts";

let fixture: SettingsFixture | undefined;
const unregisters: Array<() => void> = [];
afterEach(() => {
  fixture?.dispose();
  fixture = undefined;
  for (const unregister of unregisters.splice(0)) unregister();
});
const world = () => {
  fixture = settingsFixture();
  return fixture;
};

/** The panel's write headers for the owner (Origin, Sec-Fetch-Site, the CSRF token). */
const panelHeaders = async (f: SettingsFixture) => ({
  "content-type": "application/json",
  origin: `https://${HOST}`,
  "sec-fetch-site": "same-origin",
  "x-t3flare-csrf": await csrfToken(f.store.csrfKey(), "owner-sub", f.now()),
});
const panelPost = async (f: SettingsFixture, path: string, body: unknown) =>
  handleHarness(
    new Request(`https://${HOST}/_t3flare/settings${path}`, {
      method: "POST",
      headers: await panelHeaders(f),
      body: JSON.stringify(body),
    }),
    f.panel(),
  );

describe("#364: a free narrowing change applies at once outside plan, whatever the runtime mode", () => {
  it.each(["approval-required", "auto-accept-edits", "auto"] as const)(
    "applies a narrowing change in %s, while a widening one still asks",
    async (runtimeMode) => {
      const f = world();
      const agent = f.durable(`thread-${runtimeMode}`, runtimeMode);

      // Narrowing: the Container budget lowered (the stored Environment has it at 3).
      const lowered = await f.call(agent, "change_environment", {
        expectedRevision: 0,
        settings: { containerBudget: 2 },
      });
      expect(structured(lowered)).toMatchObject({ status: "applied", revision: 1 });
      expect(f.store.loadEnvironment().revision).toBe(1);

      // Also free: a shrunk Container size, and the same settings cleared (the whole Variables set, at once).
      const shrunk = await f.call(agent, "change_environment", {
        expectedRevision: 1,
        settings: { containerSize: "standard-1" },
      });
      expect(structured(shrunk)).toMatchObject({ status: "applied", revision: 2 });

      // Widening still waits for the owner: the budget raised back asks in the thread's elicitation mode.
      const widened = await f.call(agent, "change_environment", {
        expectedRevision: 2,
        settings: { containerBudget: 4 },
      });
      expect(structured(widened)).toMatchObject({ status: "paused" });
      expect(f.store.loadEnvironment().settings.containerBudget).toBe(2);
    },
  );

  it("plan mode refuses even a narrowing change, across every runtime mode", async () => {
    for (const runtimeMode of ["approval-required", "auto-accept-edits", "full-access"] as const) {
      const f = world();
      const thread = `thread-plan-${runtimeMode}`;
      noteDurableModes(thread, { runtimeMode, interactionMode: "plan" }, {});
      unregisters.push(() => forgetDurableModes(thread, {}));
      const answer = await f.call({ door: "own", thread, agent: DURABLE_AGENT }, "change_environment", {
        expectedRevision: 0,
        settings: { containerBudget: 2 },
      });
      expect(structured(answer)).toMatchObject({ status: "refused" });
      expect(f.store.loadEnvironment().revision).toBe(0);
    }
  });

  it("previewPorts asks whichever way it moves, narrowing included", async () => {
    const f = world();
    const agent = f.durable("thread-ports", "approval-required");
    expect((await panelPost(f, "/api/environment", { settings: { previewPorts: [3000] } })).status).toBe(200);
    expect(f.store.loadEnvironment().revision).toBe(1);

    const narrowed = await f.call(agent, "change_environment", {
      expectedRevision: 1,
      settings: { previewPorts: [] },
    });
    expect(structured(narrowed)).toMatchObject({ status: "paused" });
    expect(f.store.loadEnvironment().settings.previewPorts).toEqual([3000]);
  });
});

describe("#364: a declined repeat clears once the settings it refused have moved", () => {
  it("the same change is refused while the revision stands, and asks again after it moves", async () => {
    const f = world();
    const agent = f.durable("thread-repeat");

    const opened = await f.call(agent, "change_environment", {
      expectedRevision: 0,
      settings: { containerBudget: 4 },
    });
    const requestId = structured(opened)?.requestId as string;
    expect(await f.resume(agent, requestId, { action: "decline" })).toMatchObject({
      kind: "result",
      structured: { status: "declined" },
    });

    // While the settings stand as they were declined against, the same change is refused.
    expect(
      structured(await f.call(agent, "change_environment", { expectedRevision: 0, settings: { containerBudget: 4 } })),
    ).toMatchObject({ status: "refused", reason: "declined-repeat" });

    // The settings move — here by the owner's own panel — and the same change may ask again.
    expect((await panelPost(f, "/api/environment", { settings: { containerBudget: 2 } })).status).toBe(200);
    const again = await f.call(agent, "change_environment", {
      expectedRevision: 1,
      settings: { containerBudget: 4 },
    });
    expect(structured(again)?.status).toBe("paused");
    expect(structured(again)?.requestId).toMatch(/^chg_/);
  });
});

describe("#364: a change body's explicit null is its absence", () => {
  it("decodes a body whose optional fields are null as omitted, and keeps refusing values that do not fit", () => {
    expect(decodeMcpChange({ op: "server", server: "settings", enabled: null, writes: false })).toEqual({
      ok: true,
      change: { op: "server", server: "settings", writes: false },
    });
    expect(decodeMcpChange({ op: "server", server: "settings", toolExposure: null, limits: null })).toEqual({
      ok: true,
      change: { op: "server", server: "settings" },
    });
    // A tool's own Exposure null keeps its meaning (back to the server's), and survives the strip.
    expect(decodeMcpChange({ op: "server", server: "settings", toolExposure: { get_settings: null } })).toEqual({
      ok: true,
      change: { op: "server", server: "settings", toolExposure: { get_settings: null } },
    });
    expect(decodeHarnessChange({ extension: "advisor", enabled: null, settings: null })).toEqual({
      ok: true,
      change: { extension: "advisor" },
    });

    // Strict validation stands for anything that is not a null: a bad shape is still refused.
    for (const body of [
      { op: "server", server: "settings", enabled: "yes" },
      { op: "server", server: "settings", exposure: "loud" },
      { op: "server", server: "settings", elicitationMode: "shout" },
      { op: "server", server: "settings", writes: 1 },
      { op: "server" },
      { extension: "advisor", enabled: 1 },
    ]) {
      expect((("op" in body ? decodeMcpChange : decodeHarnessChange)(body) as { ok: boolean }).ok).toBe(false);
    }
  });

  it("the panel takes a null field as omitted and still applies the change it leaves", async () => {
    const f = world();
    const before = f.store.load().revision;
    const response = await panelPost(f, "/api/mcp", {
      op: "server",
      server: "settings",
      elicitationMode: null,
      exposure: "codemode",
      enabled: null,
    });
    expect(response.status).toBe(200);
    expect(f.store.load().revision).toBe(before + 1);
  });
});
