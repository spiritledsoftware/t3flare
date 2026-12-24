// @effect-diagnostics globalDate:off
// The Settings page's fixture state (SPI-1086): what the page snapshot test renders and `scripts/panel-preview.ts` writes
// or serves for a local look. Includes the built-in Settings server (with one tool hidden and one Owner client) and
// fixed times so the render is stable.
import {
  applyChange,
  applyToolsChange,
  DEFAULT_AGENT_ELICITATION_MODE,
  EMPTY_HARNESS,
  resolveHarness,
  SETTINGS_SERVER,
  type T3ToolListing,
} from "@t3flare/harness-registry";

import { CLIS } from "@t3flare/sandbox-image/clis";

import type { WorkspaceRow, WorkspacesView } from "../../src/agents/workspaceView.ts";
import type { McpRow, OwnerClientsView, PageInput } from "../../src/harness/page.ts";
import type { AuditEntry } from "../../src/harness/store.ts";
import { SETTINGS_TOOLS } from "../../src/settings/tools.ts";
import { CLI_OVERRIDE_LABELS, CLI_OVERRIDE_ORDER, type CliOverridesView } from "../../src/updates/cliOverrides.ts";

export const FIXTURE_NOW = Date.UTC(2026, 10, 13, 9, 41);
const minutes = (count: number) => FIXTURE_NOW - count * 60_000;

const budget = applyChange({ ...EMPTY_HARNESS, revision: 4 }, { extension: "codemode", settings: { inlineBudget: 3000 } });
if (!budget.ok) throw new Error(budget.error);
// ask_user hidden (an MCP server asks instead), grep for scripts only, the terminals deferred; one of t3's tools set.
const changed = applyToolsChange(budget.harness, {
  tools: { ask_user: "hidden", grep: "codemode", terminal_start: "deferred", terminal_send: "deferred", terminal_stop: "deferred", terminal_list: "deferred", terminal_wait: "deferred" },
  t3: { tools: { t3_preview_open: "deferred" } },
});
if (!changed.ok) throw new Error(changed.error);

/** The Harness settings the page renders, as stored (`panel-preview.ts serve` starts from them). */
export const FIXTURE_HARNESS = changed.harness;

/** t3's tools as a Session listed them: two it asks for in every request, a wait, and a denied one left out. */
export const FIXTURE_T3_TOOLS: T3ToolListing = {
  listedAt: minutes(9),
  tools: [
    { name: "request_secret", description: "Request a secret from the user", readOnly: false, asksForDirect: true },
    { name: "send_to_user", description: "Send a message to the user", readOnly: true, asksForDirect: true },
    { name: "t3_preview_open", description: "Open a preview tab", readOnly: false, asksForDirect: false },
    { name: "t3_thread_read", description: "Read a thread", readOnly: true, asksForDirect: false },
    { name: "t3_thread_wait", description: "Wait for a thread", readOnly: true, asksForDirect: false },
  ],
  left: ["t3_attachment_upload"],
};

export const FIXTURE_MCP: ReadonlyArray<McpRow> = [
  {
    name: SETTINGS_SERVER,
    setting: {
      kind: "settings",
      enabled: true,
      writes: true,
      exposure: "deferred",
      elicitationMode: DEFAULT_AGENT_ELICITATION_MODE,
    },
    status: "ok",
    listedAt: FIXTURE_NOW,
    error: null,
    tools: SETTINGS_TOOLS.map((entry) => ({
      name: `mcp__settings__${entry.name}`,
      upstream: entry.name,
      class: entry.class,
      hinted: entry.class,
      exposure: entry.name === "purge_workspace" ? "hidden" : "deferred",
    })),
    overrides: {},
    toolExposure: { purge_workspace: "hidden" },
    refused: [],
  },
];

export const FIXTURE_OWNER_CLIENTS: OwnerClientsView = {
  endpoint: "https://t3.example.dev/_t3flare/mcp",
  viewer: "7f3c9a",
  clients: [{ key: "7f3c9a", clientName: "claude-code", mode: "browser", firstSeen: minutes(30), lastSeen: minutes(4) }],
};

export const FIXTURE_AUDIT: ReadonlyArray<AuditEntry> = [
  {
    at: minutes(3),
    entity: "harness",
    caller: "owner:7f3c9a",
    action: "mcp.change",
    target: "settings",
    after: { elicitationMode: "model" },
  },
  {
    at: minutes(9),
    entity: "harness",
    caller: "owner:7f3c9a",
    action: "extension.change",
    target: "codemode",
    after: { settings: { inlineBudget: 3000 } },
  },
];

const DAY = 24 * 60 * 60_000;

const workspace = (overrides: Partial<WorkspaceRow> & Pick<WorkspaceRow, "id" | "title" | "status">): WorkspaceRow => ({
  kind: "project",
  parent: null,
  branch: null,
  repo: "acme/app",
  createdAt: FIXTURE_NOW - 40 * DAY,
  confirmName: overrides.id.split("/").at(-1)!,
  references: [],
  unreferencedSince: null,
  deletedAt: null,
  lastError: null,
  purgeDue: null,
  planned: { action: "skip", why: "" },
  sessions: 0,
  worktrees: [],
  can: { purge: false, restore: false, stop: true },
  ...overrides,
});

/**
 * The Workspaces section (ADR-0044 §1): a deleted project with a worktree waiting out its Grace and a Tombstone, a project
 * in use, and a Tombstone kept because a removal step could not run.
 */
export const FIXTURE_WORKSPACES: WorkspacesView = {
  purging: true,
  graceDays: 7,
  graceMs: 7 * DAY,
  overridden: false,
  purgingSince: FIXTURE_NOW - 20 * DAY,
  rows: [
    workspace({
      id: "acme",
      title: "Acme",
      status: "unreferenced",
      unreferencedSince: FIXTURE_NOW - 2 * DAY,
      purgeDue: FIXTURE_NOW + 5 * DAY,
      planned: { action: "skip", why: "unreferenced since 2026-11-11T09:41:00.000Z, in its Grace until 2026-11-18T09:41:00.000Z" },
      sessions: 3,
      can: { purge: true, restore: false, stop: true },
      worktrees: [
        workspace({
          id: ".wt/acme/feat-a",
          kind: "worktree",
          parent: "acme",
          branch: "feat-a",
          title: "feat-a",
          status: "unreferenced",
          unreferencedSince: FIXTURE_NOW - 2 * DAY,
          purgeDue: FIXTURE_NOW + 5 * DAY,
          sessions: 1,
          can: { purge: true, restore: false, stop: true },
        }),
        workspace({
          id: ".wt/acme/feat-b",
          kind: "worktree",
          parent: "acme",
          branch: "t3/feat-b",
          title: "t3/feat-b",
          status: "tombstone",
          deletedAt: FIXTURE_NOW - 3 * DAY,
          purgeDue: FIXTURE_NOW + 4 * DAY,
          lastError: "uncommitted work (--force)",
          can: { purge: true, restore: true, stop: false },
        }),
      ],
    }),
    workspace({ id: "live", title: "Live app", repo: "acme/live", status: "in use", references: ["project “Live app”", "thread “Fix the bug”", "2 open terminals"], planned: { action: "skip", why: "project p-live" } }),
    workspace({
      id: ".wt/old/kept",
      kind: "worktree",
      parent: "old",
      branch: "kept",
      title: "kept",
      status: "tombstone (kept)",
      deletedAt: FIXTURE_NOW - 9 * DAY,
      lastError: "the removal could not check the worktree: no Container",
      planned: { action: "skip", why: "tombstone kept (a removal step could not run)" },
      can: { purge: true, restore: true, stop: false },
    }),
  ],
};

export const FIXTURE_CLI_OVERRIDES: CliOverridesView = {
  clis: CLI_OVERRIDE_ORDER.map((cli) =>
    cli === "claude"
      ? {
          cli,
          label: CLI_OVERRIDE_LABELS[cli],
          floor: CLIS.claude.version,
          override: null,
          effective: CLIS.claude.version,
          updatedAt: null,
          floorPackageVersion: CLIS.claude.packageVersion,
          floorSdkVersion: CLIS.claude.sdkVersion,
          overridePackageVersion: null,
          overrideSdkVersion: null,
          effectivePackageVersion: CLIS.claude.packageVersion,
          effectiveSdkVersion: CLIS.claude.sdkVersion,
        }
      : {
          cli,
          label: CLI_OVERRIDE_LABELS[cli],
          floor: CLIS[cli].version,
          override: null,
          effective: CLIS[cli].version,
          updatedAt: null,
        },
  ),
  activeCount: 0,
};

export const fixturePage = (overrides: Partial<PageInput> = {}): PageInput => ({
  resolved: resolveHarness(changed.harness),
  csrf: "fixture-csrf-token",
  mcp: FIXTURE_MCP,
  ownerClients: FIXTURE_OWNER_CLIENTS,
  t3Tools: FIXTURE_T3_TOOLS,
  audit: FIXTURE_AUDIT,
  cliOverrides: FIXTURE_CLI_OVERRIDES,
  status: {
    "settings revision": changed.harness.revision,
    "last taken by a Session (revision)": 5,
    "last taken by a Session (at)": new Date(minutes(7)).toISOString(),
    Skills: "Repo skills on; 2 Environment skills, 1 enabled, set 3f1c0a9b2e44",
  },
  skills: {
    skills: [
      {
        name: "grill-me",
        description: "Grill the user about a plan until each branch of its design tree is settled.",
        agents: "all",
        repo: "mattpocock/skills",
        path: "skills/grill-me",
        ref: null,
        commit: "5863806dd4e15c63174bee4e7515a4256792ecfa",
        enabled: true,
        savedAt: minutes(30),
        files: 1,
        bytes: 2_310,
      },
      {
        name: "tdd",
        description: "Test-driven development: red, green, then refactor at agreed seams.",
        agents: ["durable", "codex", "claude"],
        repo: "mattpocock/skills",
        path: "skills/tdd",
        ref: "main",
        commit: "5863806dd4e15c63174bee4e7515a4256792ecfa",
        enabled: false,
        savedAt: minutes(12),
        files: 3,
        bytes: 9_840,
      },
    ],
    totals: { count: 2, enabled: 1, disabled: 1, bytes: 12_150, disabledBytes: 9_840, maxBytes: 8_388_608 },
    unauthenticated: false,
  },
  workspaces: FIXTURE_WORKSPACES,
  ...overrides,
});
