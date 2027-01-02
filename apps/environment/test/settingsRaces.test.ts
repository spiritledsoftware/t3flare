// Races around an Open change (ADR-0035, plan D8, D9, D12):
// - closeOrSettle waits for an in-flight apply rather than falsely reporting failure;
// - a tool hidden by the owner after its change opened applies nothing on either door.
import { applyMcpChange, EXTENSIONS, type ExtensionEntry, fitStoredVariables } from "@t3flare/harness-registry";
import { afterEach, describe, expect, it, vi } from "vitest";

import { valueSealer, type ValueSealer } from "../src/credentials/sealed.ts";
import { changeEnvironment, changeExtension, changeTools, type OpsDeps } from "../src/harness/ops.ts";
import { answerOpenChange, closeOrSettle, waitingOn } from "../src/settings/openChanges.ts";
import { answerDepsOf, ownerOutcome } from "../src/settings/server.ts";
import { ASKED, bodyOf, endpointOf, modern, structuredOf, SUB } from "./settingsEndpointFixture.ts";
import {
  CREDENTIALS_KEY,
  settingsFixture,
  type SettingsFixture,
  structured,
  textOf,
  until,
} from "./settingsFixture.ts";

let fixture: SettingsFixture | undefined;
const world = (options: Parameters<typeof settingsFixture>[0] = {}) => (fixture = settingsFixture(options));
afterEach(() => {
  fixture?.dispose();
  fixture = undefined;
  vi.useRealTimers();
});

const approveOnPage = (f: SettingsFixture, id: string) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const deps = { ...answerDepsOf(f.deps), apply: async () => (await gate, { ok: true as const, revision: 7 }) };
  const pending = answerOpenChange(deps, id, {
    by: "page",
    answerer: { kind: "owner", subject: "owner-sub" },
    action: "approve",
  });
  expect(f.deps.changes.get(id)?.state).toBe("applying");
  return { pending, release };
};

const releasedAfter = async <T>(call: Promise<T>, release: () => void, id: string, waiters = 1): Promise<T> => {
  await until(() => waitingOn(id) >= waiters);
  release();
  return call;
};

describe("an answer applying meanwhile is waited for", () => {
  it("closeOrSettle waits for the applying answer's outcome, and gives up boundedly as waiting (never failed)", async () => {
    const f = world();
    await f.call(f.durable(), "change_environment", ASKED);
    const [record] = f.deps.changes.open();
    const { pending: applying, release } = approveOnPage(f, record!.id);
    expect(
      await releasedAfter(closeOrSettle(answerDepsOf(f.deps), record!.id, "withdrawn", "stop"), release, record!.id),
    ).toMatchObject({ state: "applied", by: "page", revision: 7 });
    await applying;

    const other = { ...record!, id: `${record!.id.slice(0, -1)}X`, hash: "other", state: "applying" as const };
    f.deps.changes.insert(other);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const giving = closeOrSettle(answerDepsOf(f.deps), other.id, "withdrawn", "stop", { waitMs: 20 });
    await vi.advanceTimersByTimeAsync(20);
    const gaveUp = await giving;
    vi.useRealTimers();
    expect(gaveUp).toMatchObject({ state: "applying" });
    const answer = ownerOutcome(gaveUp!, other);
    expect(answer).toMatchObject({
      kind: "result",
      isError: false,
      structured: { status: "waiting", changeId: other.id },
    });
  });

  it("an Owner client's 2026 decline retry while the page's approval applies answers applied", async () => {
    const f = world();
    const endpoint = endpointOf(f);
    const first = await bodyOf(
      await endpoint(
        modern("tools/call", { name: "change_environment", arguments: ASKED }, { query: "?elicitation_mode=browser" }),
      ),
    );
    const [record] = f.deps.changes.open();
    const { pending: applying, release } = approveOnPage(f, record!.id);
    const retry = modern(
      "tools/call",
      {
        name: "change_environment",
        arguments: ASKED,
        requestState: first.result?.requestState,
        inputResponses: { change: { action: "decline" } },
      },
      { id: 2, query: "?elicitation_mode=browser" },
    );
    expect(await structuredOf(await releasedAfter(endpoint(retry), release, record!.id))).toMatchObject({
      status: "applied",
      revision: 7,
    });
    await applying;
  });
});

describe("a tool the owner hid after its change opened (SPI-1195 review)", () => {
  const hide = (
    f: SettingsFixture,
    change: { readonly exposure?: "hidden"; readonly toolExposure?: Readonly<Record<string, "hidden">> },
  ) => {
    const applied = applyMcpChange(f.store.load(), { op: "server", server: "settings", ...change });
    if (!applied.ok) throw new Error(applied.error);
    f.store.save(applied.harness);
  };
  const BY_TOOL = { toolExposure: { change_environment: "hidden" } } as const;
  const BY_SERVER = { exposure: "hidden" } as const;

  it.each([
    ["its own exposure", BY_TOOL],
    ["the server's exposure", BY_SERVER],
  ] as const)(
    "hidden by %s: the page's approval of an Owner client's change applies nothing, naming the panel",
    async (_name, change) => {
      const f = world();
      await endpointOf(f)(modern("tools/call", { name: "change_environment", arguments: ASKED }));
      const [record] = f.deps.changes.open();
      hide(f, change);
      const outcome = await answerOpenChange(answerDepsOf(f.deps), record!.id, {
        by: "page",
        answerer: { kind: "owner", subject: SUB },
        action: "approve",
      });
      expect(outcome).toMatchObject({ ok: true, outcome: { state: "failed", by: "page" } });
      expect(outcome.ok ? outcome.outcome.error : "").toContain("Settings page");
      expect(f.store.loadEnvironment().revision).toBe(0);
    },
  );

  it.each([
    ["its own exposure", BY_TOOL],
    ["the server's exposure", BY_SERVER],
  ] as const)(
    "hidden by %s: an own agent's change resumed afterwards applies nothing, naming the panel",
    async (_name, change) => {
      const f = world();
      const agent = f.durable();
      const paused = await f.call(agent, "change_environment", ASKED);
      const requestId = structured(paused)?.requestId as string;
      hide(f, change);
      const answer = await f.resume(agent, requestId, { action: "accept" });
      expect(structured(answer)).toMatchObject({ status: "refused" });
      expect(textOf(answer)).toContain("Settings page");
      expect(f.store.loadEnvironment().revision).toBe(0);
    },
  );
});

describe("concurrent changeExtension and changeEnvironment across async sealing (#447)", () => {
  const SECRET_EXTENSION: ExtensionEntry = {
    id: "vault-ext",
    title: "Vault Extension",
    description: "Test extension with a secret setting.",
    default: "off",
    settings: {
      apiKey: {
        title: "API key",
        description: "Secret API key.",
        schema: { type: "text", default: "", secret: true, maxLength: 128 },
        disclosure: "visible",
      },
    },
  };

  it("refuses stale expectedRevision after async sealing and preserves concurrent writes + rotated secrets on unversioned retries", async () => {
    const f = world();
    const realSealer = valueSealer(CREDENTIALS_KEY);
    let pauseNextSeal: { entered: () => void; release: Promise<void> } | undefined;
    const gatedSealer: ValueSealer = {
      available: true,
      seal: async (label, value) => {
        const gate = pauseNextSeal;
        pauseNextSeal = undefined;
        if (gate !== undefined) {
          gate.entered();
          await gate.release;
        }
        return realSealer.seal(label, value);
      },
      open: (label, sealed) => realSealer.open(label, sealed),
    };
    const armGate = () => {
      let entered!: () => void;
      let release!: () => void;
      const enteredPromise = new Promise<void>((resolve) => (entered = resolve));
      const releasePromise = new Promise<void>((resolve) => (release = resolve));
      pauseNextSeal = { entered, release: releasePromise };
      return { entered: enteredPromise, release };
    };
    const deps: OpsDeps = {
      store: f.store,
      variableSealer: gatedSealer,
      extensions: [...EXTENSIONS, SECRET_EXTENSION],
      now: f.now,
    };
    const actor = { caller: "owner:sub", via: "panel" as const };

    // 1. changeExtension with expectedRevision: concurrent write during async sealing returns 409 and is not clobbered.
    const extGate1 = armGate();
    const staleExt = changeExtension(
      deps,
      { extension: "vault-ext", settings: { apiKey: "ext-secret-1" } },
      { actor, expectedRevision: 0 },
    );
    await extGate1.entered;
    expect(changeTools(deps, { tools: { web_search: "direct" } }, { actor })).toMatchObject({ ok: true, revision: 1 });
    extGate1.release();
    expect(await staleExt).toMatchObject({ ok: false, status: 409, revision: 1 });
    expect(f.store.load().revision).toBe(1);
    expect(f.store.load().global.tools?.web_search).toBe("direct");
    expect(f.store.load().global.extensions?.["vault-ext"]).toBeUndefined();

    // 2. Unversioned changeExtension: re-reads fresh state after sealing so concurrent writes are preserved.
    const extGate2 = armGate();
    const unversionedExt = changeExtension(
      deps,
      { extension: "vault-ext", settings: { apiKey: "ext-secret-2" } },
      { actor },
    );
    await extGate2.entered;
    expect(changeTools(deps, { tools: { web_search: "hidden" } }, { actor })).toMatchObject({ ok: true, revision: 2 });
    extGate2.release();
    expect(await unversionedExt).toMatchObject({ ok: true, revision: 3 });
    expect(f.store.load().global.tools?.web_search).toBe("hidden");
    expect(f.store.load().global.extensions?.["vault-ext"]?.settings?.apiKey).toBeDefined();

    // 3. changeEnvironment with expectedRevision: concurrent write during async sealing returns 409 without clobbering.
    expect(
      await changeEnvironment(
        deps,
        { variables: [{ name: "KEEP_SECRET", value: "keep-v1", secret: true }] },
        { actor },
      ),
    ).toMatchObject({ ok: true, revision: 1 });
    const envGate1 = armGate();
    const staleEnv = changeEnvironment(
      deps,
      {
        variables: [
          { name: "KEEP_SECRET", value: "", secret: true, valueRedacted: true },
          { name: "NEW_SECRET", value: "new-v1", secret: true },
        ],
      },
      { actor, expectedRevision: 1 },
    );
    await envGate1.entered;
    expect(
      await changeEnvironment(
        deps,
        {
          containerBudget: 5,
          variables: [{ name: "KEEP_SECRET", value: "keep-v2", secret: true }],
        },
        { actor },
      ),
    ).toMatchObject({ ok: true, revision: 2 });
    envGate1.release();
    expect(await staleEnv).toMatchObject({ ok: false, status: 409, revision: 2 });
    expect(f.store.loadEnvironment().revision).toBe(2);
    expect(f.store.loadEnvironment().settings.containerBudget).toBe(5);

    // 4. Unversioned changeEnvironment: retries against latest revision so concurrent edits & rotated valueRedacted secrets survive.
    const envGate2 = armGate();
    const unversionedEnv = changeEnvironment(
      deps,
      {
        variables: [
          { name: "KEEP_SECRET", value: "", secret: true, valueRedacted: true },
          { name: "NEW_SECRET", value: "new-v2", secret: true },
        ],
      },
      { actor },
    );
    await envGate2.entered;
    expect(
      await changeEnvironment(
        deps,
        {
          containerSize: "standard-4",
          variables: [{ name: "KEEP_SECRET", value: "keep-v3", secret: true }],
        },
        { actor },
      ),
    ).toMatchObject({ ok: true, revision: 3 });
    const rotatedFp = fitStoredVariables(f.store.loadEnvironment().settings.variables)[0]?.sealed?.fingerprint;
    envGate2.release();
    expect(await unversionedEnv).toMatchObject({ ok: true, revision: 4 });
    const finalEnv = f.store.loadEnvironment();
    expect(finalEnv.settings.containerSize).toBe("standard-4");
    const vars = new Map(fitStoredVariables(finalEnv.settings.variables).map((entry) => [entry.name, entry]));
    expect(vars.get("KEEP_SECRET")?.sealed?.fingerprint).toBe(rotatedFp);
    expect(vars.get("NEW_SECRET")?.sealed?.fingerprint).toBeTruthy();
  });
});
