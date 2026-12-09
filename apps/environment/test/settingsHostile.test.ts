// Plan §5's hostile list (ADR-0035): the cases that can be driven without a stage, end to end through the doors as the
// Environment wires them (agent `/mcp/up/settings`, Owner-client `/_t3flare/mcp`, and the Settings page).
import { applyMcpChange } from "@t3flare/harness-registry";
import { afterEach, describe, expect, it, vi } from "vitest";

import { csrfToken } from "../src/harness/csrf.ts";
import { handleHarness } from "../src/harness/panel.ts";
import { DURABLE_AGENT, forgetDurableModes, noteDurableModes } from "../src/provider/threadCaller.ts";
import { OFF_MESSAGE, type SettingsMcpCaller } from "../src/settings/caller.ts";
import { scrubUrls } from "../src/settings/changes.ts";
import { READ_ONLY_REFUSAL } from "../src/settings/server.ts";
import { bodyOf, endpointOf, legacy, initialize, modern } from "./settingsEndpointFixture.ts";
import { CAPPED_LIMITS, HOST, settingsFixture, type SettingsFixture, structured, textOf } from "./settingsFixture.ts";

const OPENED_CAP = CAPPED_LIMITS.askedPerHour;
const STRIKES = CAPPED_LIMITS.strikes;

let fixture: SettingsFixture | undefined;
const unregisters: Array<() => void> = [];
afterEach(() => {
  fixture?.dispose();
  fixture = undefined;
  for (const unregister of unregisters.splice(0)) unregister();
  vi.restoreAllMocks();
});
const world = (options: Parameters<typeof settingsFixture>[0] = {}) => {
  fixture = settingsFixture(options);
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

describe("hostile: an injected agent asking repeatedly is stopped by the caps", () => {
  it("one thread: a repeat of a declined change is refused, and the third decline in a row locks it out", async () => {
    const f = world();
    const agent = f.durable("thread-injected");
    const askAndDecline = async (settings: Record<string, unknown>) => {
      const answer = await f.call(agent, "change_environment", { expectedRevision: 0, settings });
      const reqId = structured(answer)?.requestId as string | undefined;
      if (reqId === undefined) return answer;
      return f.resume(agent, reqId, { action: "decline" });
    };
    expect(structured(await askAndDecline({ containerBudget: 4 }))).toMatchObject({ status: "declined" });
    // The same change again: refused before opening another change.
    expect(
      structured(await f.call(agent, "change_environment", { expectedRevision: 0, settings: { containerBudget: 4 } })),
    ).toMatchObject({
      status: "refused",
      reason: "declined-repeat",
    });
    expect(structured(await askAndDecline({ containerBudget: 5 }))).toMatchObject({ status: "declined" });
    expect(structured(await askAndDecline({ containerSize: "standard-4" }))).toMatchObject({ status: "declined" });
    expect(STRIKES).toBe(3);
    // Locked: every further asked change is refused.
    for (const settings of [{ containerBudget: 6 }, { variables: { INJECTED: "1" } }]) {
      expect(structured(await f.call(agent, "change_environment", { expectedRevision: 0, settings }))).toMatchObject({
        status: "refused",
        reason: "strikes",
      });
    }
    expect(f.store.loadEnvironment().revision).toBe(0);
  });

  it(`past ${OPENED_CAP} cancelled asks in an hour the rest are refused, naming the panel`, async () => {
    const f = world();
    const agent = f.durable("thread-canceller");
    const statuses: Array<unknown> = [];
    let refusal = "";
    for (let index = 0; index < OPENED_CAP + 2; index++) {
      const opened = await f.call(agent, "change_environment", {
        expectedRevision: 0,
        settings: { containerBudget: 4 },
      });
      const reqId = structured(opened)?.requestId as string | undefined;
      if (reqId !== undefined) {
        const cancelled = await f.resume(agent, reqId, { action: "cancel" });
        statuses.push(structured(cancelled)?.status);
      } else {
        statuses.push(structured(opened)?.status);
        if (index === OPENED_CAP) refusal = textOf(opened);
      }
    }
    expect(statuses).toEqual([...Array.from({ length: OPENED_CAP }, () => "withdrawn"), "refused", "refused"]);
    expect(refusal).toContain("Settings page");
    expect(f.store.loadEnvironment().revision).toBe(0);
  });
});

describe("hostile: URL query scrubbing", () => {
  it("SPI-1195 review: an error's URL loses its query even when the URL parser refuses it (a bad port)", () => {
    expect(scrubUrls("sign-in failed: discovery of https://h:99999/p?key=x failed (401)")).toBe(
      "sign-in failed: discovery of https://h:99999/p failed (401)",
    );
    expect(scrubUrls("empty host https://?key=s3cr3t")).not.toContain("s3cr3t");
  });
});

describe("hostile: agent elicitation modes, thread isolation, and plan-mode refusal", () => {
  const recordOwner = {};

  it("model mode (default) exposes resume and isolates open changes strictly to the opening thread", async () => {
    const f = world();
    const agentA = f.durable("thread-a");
    const agentB = f.durable("thread-b");
    const callerA: SettingsMcpCaller = { kind: "agent", thread: agentA.thread!, agent: agentA.agent! };
    const callerB: SettingsMcpCaller = { kind: "agent", thread: agentB.thread!, agent: agentB.agent! };
    const endpoint = endpointOf(f);

    const initA = await initialize(endpoint, "2025-11-25", {}, callerA);
    const listed = await bodyOf(await endpoint(legacy("tools/list", {}, { session: initA.session }), callerA));
    const names = ((listed.result?.tools as Array<{ name: string }> | undefined) ?? []).map((tool) => tool.name);
    expect(names).toContain("resume");
    expect(names).toContain("change_environment");

    const opened = await bodyOf(
      await endpoint(
        legacy(
          "tools/call",
          { name: "change_environment", arguments: { expectedRevision: 0, settings: { containerBudget: 4 } } },
          { session: initA.session, id: 2 },
        ),
        callerA,
      ),
    );
    const requestId = (opened.result?.structuredContent as { requestId?: string })?.requestId;
    expect(requestId).toMatch(/^chg_/);

    // Another thread cannot resume thread-a's open change.
    const initB = await initialize(endpoint, "2025-11-25", {}, callerB);
    const hijack = await bodyOf(
      await endpoint(
        legacy(
          "tools/call",
          { name: "resume", arguments: { requestId, response: { action: "accept" } } },
          { session: initB.session, id: 3 },
        ),
        callerB,
      ),
    );
    expect(hijack.result).toMatchObject({ isError: true, structuredContent: { status: "refused" } });
    expect(f.store.loadEnvironment().revision).toBe(0);

    // Opening thread accepts via resume and applies.
    const accepted = await bodyOf(
      await endpoint(
        legacy(
          "tools/call",
          { name: "resume", arguments: { requestId, response: { action: "accept" } } },
          { session: initA.session, id: 4 },
        ),
        callerA,
      ),
    );
    expect(accepted.result).toMatchObject({ isError: false, structuredContent: { status: "applied", revision: 1 } });
    expect(f.store.loadEnvironment().revision).toBe(1);
  });

  it("plan mode refuses writes across every elicitation mode (model, browser, native)", async () => {
    for (const mode of ["model", "browser", "native"] as const) {
      const f = world();
      const applied = applyMcpChange(f.store.load(), { op: "server", server: "settings", elicitationMode: mode });
      if (!applied.ok) throw new Error(applied.error);
      f.store.save(applied.harness);

      const thread = `thread-plan-${mode}`;
      noteDurableModes(thread, { runtimeMode: "full-access", interactionMode: "plan" }, recordOwner);
      unregisters.push(() => forgetDurableModes(thread, recordOwner));
      const answer = await f.call(
        { door: "own", thread, agent: DURABLE_AGENT },
        "change_environment",
        { expectedRevision: 0, settings: { containerBudget: 4 } },
        { mode },
      );
      expect(answer).toMatchObject({ kind: "result", isError: true, structured: { status: "refused" } });
      expect(f.store.loadEnvironment().revision).toBe(0);
      f.dispose();
    }
  });
});

describe("hostile: turning the access switch off or read-only through the panel; only the panel turns it back", () => {
  it("off: the next call by any door finds no tools and refuses calls; only the panel turns it back on", async () => {
    const f = world();
    const agent = f.durable("thread-off", "full-access");
    const agentCaller: SettingsMcpCaller = { kind: "agent", thread: agent.thread!, agent: agent.agent! };
    const endpoint = endpointOf(f);

    expect((await panelPost(f, "/api/mcp", { op: "server", server: "settings", enabled: false })).status).toBe(200);
    expect(f.store.load().mcp?.servers.settings).toMatchObject({ enabled: false });

    // Agent door: no tools listed, calls refused naming the Settings page.
    const init = await initialize(endpoint, "2025-11-25", {}, agentCaller);
    expect(
      (await bodyOf(await endpoint(legacy("tools/list", {}, { session: init.session }), agentCaller))).result?.tools,
    ).toEqual([]);
    const back = await f.call(agent, "change_environment", {
      expectedRevision: 0,
      settings: { containerIdleMinutes: 1 },
    });
    expect(back).toEqual({
      kind: "result",
      isError: true,
      text: OFF_MESSAGE,
      structured: { status: "refused" },
    });

    // Owner client door: no tools listed, calls refused naming the Settings page.
    expect((await bodyOf(await endpoint(modern("tools/list")))).result?.tools).toEqual([]);
    const owner = await bodyOf(
      await endpoint(
        modern("tools/call", {
          name: "change_environment",
          arguments: { expectedRevision: 0, settings: { containerIdleMinutes: 1 } },
        }),
      ),
    );
    expect(JSON.stringify(owner)).toContain(OFF_MESSAGE);

    // Panel turns it back on, and the next call runs.
    expect((await panelPost(f, "/api/mcp", { op: "server", server: "settings", enabled: true })).status).toBe(200);
    expect(structured(await f.call(agent, "get_status"))).toMatchObject({ access: { enabled: true, writes: true } });
  });

  it("read-only: no agent's write runs on either door; only the panel turns writes back on", async () => {
    const f = world();
    const agent = f.durable("thread-ro", "full-access");
    expect((await panelPost(f, "/api/mcp", { op: "server", server: "settings", writes: false })).status).toBe(200);
    const again = await f.call(agent, "change_environment", {
      expectedRevision: 0,
      settings: { containerIdleMinutes: 1 },
    });
    expect(textOf(again)).toBe(READ_ONLY_REFUSAL);
    const endpoint = endpointOf(f);
    const owner = await bodyOf(
      await endpoint(
        modern("tools/call", {
          name: "change_environment",
          arguments: { expectedRevision: 0, settings: { containerIdleMinutes: 1 } },
        }),
      ),
    );
    expect(JSON.stringify(owner)).toContain(READ_ONLY_REFUSAL);
    expect(f.store.load().mcp?.servers.settings).toMatchObject({ writes: false });
    expect((await panelPost(f, "/api/mcp", { op: "server", server: "settings", writes: true })).status).toBe(200);
    expect(f.store.load().mcp?.servers.settings).toMatchObject({ writes: true });
  });
});
