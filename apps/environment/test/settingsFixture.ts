// @effect-diagnostics globalTimers:off
// One Environment's Settings server for tests (ADR-0035): the stores in memory and Node's SQLite, a fake GitHub for
// skills, the unified `settingsOwnerCall` / `ownerResume` entrypoints, and the Settings page's deps with the Change
// page's API, all over the same storage as the Environment DO wires them.
import {
  CARD_WAIT_MS,
  type ElicitationMode,
  EMPTY_HARNESS,
  type ExtensionEntry,
  type SettingsServerLimits,
  settingsServerElicitationModeOf,
  settingsServerLimitsOf,
  type StoredEnvironment,
  type StoredHarness,
} from "@t3flare/harness-registry";

import type { AccessCaller } from "../src/access.ts";
import { valueSealer } from "../src/credentials/sealed.ts";
import { csrfToken } from "../src/harness/csrf.ts";
import { type HarnessDeps, handleHarness, harnessStatus } from "../src/harness/panel.ts";
import { harnessStore } from "../src/harness/store.ts";
import { cliThreadState } from "../src/provider/cli/cliAsk.ts";
import { DURABLE_AGENT, durableModes, forgetDurableModes, noteDurableModes } from "../src/provider/threadCaller.ts";
import type { AgentEndpointCaller, OwnCaller } from "../src/settings/caller.ts";
import { settingsChanges } from "../src/settings/changes.ts";
import { ownerClients } from "../src/settings/clients.ts";
import { changesApiOf, ownerResume, type SettingsServerDeps, settingsOwnerCall } from "../src/settings/server.ts";
import type { SettingsCallAnswer } from "../src/settings/types.ts";
import { skillStore } from "../src/skills/store.ts";
import { memoryKv } from "./kv.fixture.ts";
import { nodeSqlStorage } from "./nodeSqlStorage.ts";
import { fakeGithub } from "./skillRepo.fixture.ts";

export const NOW = Date.UTC(2026, 10, 14, 12, 0);
export const HOST = "t3.example.dev";
export const PANEL = `https://${HOST}/_t3flare/settings`;
/** The Stage's credentials key a secret Variable is sealed with (ADR-0046). */
export const CREDENTIALS_KEY = "c".repeat(64);

/** Every key and value kept is in `entries` (the leak scan, settingsHostile.test.ts). */
export const memory = memoryKv;

/**
 * A Settings call's structured result, or `{ unavailable }` with the message when the call reached no tool (the server
 * off, a hidden tool, no caller).
 */
export const structured = (answer: SettingsCallAnswer): Record<string, any> =>
  answer.kind === "result" ? (answer.structured as Record<string, any>) : { unavailable: answer.message };

/** A Settings call's text: its result's, or the unavailability message. */
export const textOf = (answer: SettingsCallAnswer): string => (answer.kind === "result" ? answer.text : answer.message);

/**
 * The Settings server's limits an Owner set (SPI-1386 turned each off by default): the values they had before, which
 * the caps' tests are written against.
 */
export const CAPPED_LIMITS: SettingsServerLimits = {
  strikes: 3,
  strikeWindowMinutes: 60,
  strikeLockMinutes: 60,
  declinedRepeatMinutes: 10,
  appliedPerHour: 30,
  askedPerHour: 6,
  readsPerHour: 240,
  networkReadsPerHour: 20,
  openPerThread: 1,
  openPerOwner: 2,
};

/** The Harness settings with the Settings server's limits at `CAPPED_LIMITS`, still at revision 0. */
export const CAPPED_HARNESS: StoredHarness = {
  ...EMPTY_HARNESS,
  mcp: {
    servers: { settings: { kind: "settings", enabled: true, exposure: "deferred", limits: { ...CAPPED_LIMITS } } },
  },
};

/**
 * The Environment settings with a Container budget of 3, its default before SPI-1386, still at revision 0: an asked
 * change raises it (`ASKED`'s 4), and a free one lowers it.
 */
export const BUDGETED_ENVIRONMENT: StoredEnvironment = { revision: 0, settings: { containerBudget: 3 } };

export interface FixtureOptions {
  /** The Harness settings stored; `CAPPED_HARNESS` by default. */
  readonly harness?: StoredHarness;
  /** The Environment settings stored; `BUDGETED_ENVIRONMENT` by default. */
  readonly environment?: StoredEnvironment;
  /** How long an asked change waits, as the changes table reads it; `CARD_WAIT_MS` (SPI-1389) without it. */
  readonly changeWaitMs?: () => number;
  /** The Workspaces `list_workspaces` and `purge_workspace` act on (ADR-0044 §5). */
  readonly workspaces?: SettingsServerDeps["workspaces"];
  /** `get_status` reads the panel's Status, as the Environment DO wires it, rather than the revision alone. */
  readonly panelStatus?: boolean;
  /** Told each Open change's close, as the Environment DO is (SPI-1404). */
  readonly changeClosed?: SettingsServerDeps["changeClosed"];
  /** Override the extension registry (tests for secret extension settings). */
  readonly extensions?: ReadonlyArray<ExtensionEntry>;
  /** One-use `secretRef` consumer (issue #363). */
  readonly consumeSecretRef?: SettingsServerDeps["consumeSecretRef"];
  /** Resolves an own agent's calling thread id to its T3 `projectId` (issue #363). */
  readonly threadProjectId?: SettingsServerDeps["threadProjectId"];
}

export const agentEndpointCallerOf = (caller: OwnCaller): AgentEndpointCaller => {
  const thread = caller.thread ?? "";
  const agent = caller.agent ?? "";
  return {
    door: "own",
    kind: "agent",
    key: thread,
    thread,
    agent,
  };
};

type OwnerCallResult = Awaited<ReturnType<typeof settingsOwnerCall>>;

const answerOfOwnerCall = (result: OwnerCallResult): SettingsCallAnswer =>
  result.kind === "result"
    ? result.answer
    : {
        kind: "result",
        isError: false,
        text: `Paused for approval (${result.record.id}).`,
        structured: { status: "paused", requestId: result.record.id, changeId: result.record.id },
      };

export const settingsFixture = (options: FixtureOptions = {}) => {
  let now = NOW;
  const kv = memory();
  const sql = nodeSqlStorage();
  const store = harnessStore(kv);
  store.save(options.harness ?? CAPPED_HARNESS);
  store.saveEnvironment(options.environment ?? BUDGETED_ENVIRONMENT);
  const variableSealer = valueSealer(CREDENTIALS_KEY);
  const github = fakeGithub();
  const skills = {
    store: skillStore({ sql, transactionSync: (closure) => closure(), harness: store, kv }),
    reader: async () => ({ reader: github.reader, how: "installation" as const }),
    unauthenticated: () => false,
  };
  const logs: Array<Record<string, unknown>> = [];
  const modesOwner = {};
  const noted: Array<string> = [];
  /** A new table over the same SQLite: an Environment reset between the ask and the answer. */
  const changes = () =>
    settingsChanges(sql, {
      now: () => now,
      log: (event) => void logs.push(event),
      cardWaitMs: options.changeWaitMs ?? (() => CARD_WAIT_MS),
      // As the Environment DO wires it (SPI-1322): the Settings server's limits as stored now.
      limits: () => settingsServerLimitsOf(store.load()),
    });
  /** The Owner clients' modes, over the same SQLite (the panel sets them; the endpoint reads them). */
  const clients = ownerClients(
    sql,
    () => now,
    undefined,
    () => settingsServerElicitationModeOf(store.load()),
  );
  let deps: SettingsServerDeps = {
    ops: {
      store,
      variableSealer,
      skills,
      now: () => now,
      ...(options.extensions === undefined ? {} : { extensions: options.extensions }),
    },
    // As the Environment DO wires it: a Durable thread's modes are the adapter's record, a CLI's its live session's.
    modes: (caller) =>
      caller.thread === undefined ? undefined : (durableModes(caller.thread) ?? cliThreadState(caller.thread)),
    changes: changes(),
    origin: () => `https://${HOST}`,
    status: () =>
      options.panelStatus === true ? harnessStatus({ store }) : { "settings revision": store.load().revision },
    running: async () => ({ count: 0, holders: [] }),
    log: (event) => void logs.push(event),
    ...(options.workspaces === undefined ? {} : { workspaces: options.workspaces }),
    ...(options.changeClosed === undefined ? {} : { changeClosed: options.changeClosed }),
    ...(options.consumeSecretRef === undefined ? {} : { consumeSecretRef: options.consumeSecretRef }),
    ...(options.threadProjectId === undefined ? {} : { threadProjectId: options.threadProjectId }),
  };
  const durable = (thread = "thread-d", runtimeMode = "approval-required", interactionMode = "default"): OwnCaller => {
    noteDurableModes(thread, { runtimeMode, interactionMode }, modesOwner);
    if (!noted.includes(thread)) noted.push(thread);
    return { door: "own", thread, agent: DURABLE_AGENT };
  };
  const callRaw = (
    caller: OwnCaller,
    tool: string,
    args: Record<string, unknown> = {},
    extra: { readonly mode?: ElicitationMode } = {},
  ) =>
    settingsOwnerCall(deps, {
      caller: agentEndpointCallerOf(caller),
      tool,
      args,
      mode: extra.mode ?? settingsServerElicitationModeOf(store.load()),
    });
  const call = async (
    caller: OwnCaller,
    tool: string,
    args: Record<string, unknown> = {},
    extra: { readonly mode?: ElicitationMode } = {},
  ): Promise<SettingsCallAnswer> => answerOfOwnerCall(await callRaw(caller, tool, args, extra));
  const resume = (
    caller: OwnCaller,
    requestId: string,
    response: {
      readonly action: "accept" | "decline" | "cancel";
      readonly content?: Readonly<Record<string, unknown>>;
    },
  ) =>
    ownerResume(deps, {
      caller: agentEndpointCallerOf(caller),
      args: { requestId, response },
    });
  /** The panel's deps; `ownerEndpoint: false` is a stage without the Owner-client endpoint (no `ownerEndpoint`). */
  const panel = (
    caller: AccessCaller = { kind: "owner", subject: "owner-sub" },
    panelOptions: { readonly ownerEndpoint?: boolean } = {},
  ): HarnessDeps => ({
    caller,
    host: HOST,
    store,
    variableSealer,
    now: () => now,
    skills,
    changes: changesApiOf(deps),
    clients,
    ...(panelOptions.ownerEndpoint === false ? {} : { ownerEndpoint: `https://${HOST}/_t3flare/mcp` }),
  });
  return {
    kv,
    sql,
    store,
    github,
    skills,
    clients,
    get deps() {
      return deps;
    },
    /** Swaps in a new table instance over the same storage (the Environment reset). */
    reset: () => {
      deps = { ...deps, changes: changes() };
    },
    call,
    callRaw,
    resume,
    durable,
    panel,
    logs,
    now: () => now,
    advance: (ms: number) => (now += ms),
    dispose: () => {
      for (const thread of noted.splice(0)) forgetDurableModes(thread, modesOwner);
    },
  };
};

export type SettingsFixture = ReturnType<typeof settingsFixture>;

/** The Settings page's write headers for the owner (Origin, Sec-Fetch-Site, the CSRF token). */
export const panelHeaders = async (f: SettingsFixture) => ({
  "content-type": "application/json",
  origin: `https://${HOST}`,
  "sec-fetch-site": "same-origin",
  "x-t3flare-csrf": await csrfToken(f.store.csrfKey(), "owner-sub", f.now()),
});

/** POSTs to a Settings page route: a full path, or one relative to `/_t3flare/settings`. */
export const panelPost = async (f: SettingsFixture, path: string, body: unknown) =>
  handleHarness(
    new Request(`https://${HOST}${path.startsWith("/_t3flare/settings") ? path : `/_t3flare/settings${path}`}`, {
      method: "POST",
      headers: await panelHeaders(f),
      body: JSON.stringify(body),
    }),
    f.panel(),
  );

/** Lets pending promise chains run. */
export const flush = async (times = 20) => {
  for (let index = 0; index < times; index++) await Promise.resolve();
};

/**
 * Waits until `check` holds: first by draining the microtask queue, which is all most flows need, and only then by
 * yielding to timers (a held stream's or a real fetch's work), up to `tries` times.
 */
export const until = async (check: () => boolean, tries = 200) => {
  for (let index = 0; index < tries; index++) {
    if (check()) return;
    await flush();
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("never happened");
};
