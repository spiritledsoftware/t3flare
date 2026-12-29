// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off
// The Settings page served on localhost with its API (SPI-1337): the real `handleHarness` over in-memory deps (the
// stores, the Open changes and the Owner clients of test/settingsFixture.ts), seeded with the page's
// fixture state (test/fixtures/harnessPage.ts), so Save, Rebuild, Test and the page's other controls run the real route
// code. The live page sits behind Access: a stage's page asks for its Access sign-in first, and `wrangler dev` has no
// Access application to admit a browser. This needs neither, nor Cloudflare.
//
// What the preview stands in for, and what it cannot do:
// - The caller is an owner (`PREVIEW_SUBJECT`); the configured host is the preview's own, so the write guard (Origin and
//   CSRF token) passes for the page's own requests and refuses any other origin's, as on a stage. A request whose Host
//   is not the preview's (`127.0.0.1:<port>` or `localhost:<port>`) is refused, so a rebound DNS name reads nothing.
// - The Builder is simulated: a Rebuild is ready at once, a Test reports building, then ready `TEST_TAKES_MS` later.
// - The Container budget shows one Container running; no Container starts.
//   server the Owner adds lists nothing; no request leaves the machine, and no tool can be called.
// - Skills come from a fake GitHub holding one repo, `PREVIEW_SKILLS_REPO`.
// - The Model endpoints read no model list (no request leaves the machine): an add with a model typed works.
// - The Workspaces section reads fixed rows; the routes run as on a stage up to the agents Worker, so a Workspace's
//   usage, the Sweep and the Owner's acts answer 501 "not in the preview" (after the guard and the Purge's typed name).
// State lives in memory and is lost when the process ends.
import { createHash } from "node:crypto";
import http from "node:http";

import { type BaseBuildRecord, resolveEnvironment } from "@t3flare/harness-registry";
import { CLIS } from "@t3flare/sandbox-image/clis";

import type { WorkspacesApi } from "../../src/agents/workspaceActions.ts";
import { type SweepSettings, sweepSettingsOf } from "../../src/agents/deletionSettings.ts";
import type { WorkspaceRecord } from "../../src/agents/workspaces.ts";
import { credentialBroker, signInStatusKey } from "../../src/credentials/broker.ts";
import { chatgptSignIn } from "../../src/credentials/chatgpt.ts";
import { copilotSignIn } from "../../src/credentials/copilot.ts";
import { sealedStore } from "../../src/credentials/sealed.ts";
import { ENDPOINTS_KEY, endpointStore } from "../../src/endpoints/store.ts";
import { changeEnvironment, changeSkills } from "../../src/harness/ops.ts";
import { handleHarness, type HarnessDeps, WORKSPACES_API_PATH } from "../../src/harness/panel.ts";
import { SETTINGS_PAGE_PATH } from "../../src/harness/paths.ts";
import { AUDIT_KEY } from "../../src/harness/store.ts";
import { resolvedForRead } from "../../src/harness/variableSeal.ts";
import { SETTINGS_OAUTH_REDIRECT_URIS } from "../../src/settings/endpointLayout.ts";
import {
  REDIRECT_URIS_DEPLOY_KEY,
  REDIRECT_URIS_KEY,
  type RedirectUrisApi,
  redirectUrisDeployer,
  redirectUrisRunName,
  redirectUrisStore,
} from "../../src/settings/redirectUris.ts";
import type { WorkflowRun } from "../../src/updates/actions.ts";
import { CLI_OVERRIDES_KEY, cliOverridesStore } from "../../src/updates/cliOverrides.ts";
import {
  type CliUpdateView,
  IN_FLIGHT_CLI_UPDATE_KEY,
  LAST_CLI_UPDATE_KEY,
  readCliUpdateView,
} from "../../src/updates/inPlaceCliUpdate.ts";
import { FIXTURE_AUDIT, FIXTURE_HARNESS, FIXTURE_T3_TOOLS } from "../../test/fixtures/harnessPage.ts";
import { DAY, record, t3Tables, viewDeps } from "../../test/fixtures/workspaces.ts";
import { CREDENTIALS_KEY, settingsFixture } from "../../test/settingsFixture.ts";

/** `serve`'s port when `--port` is not given: Wrangler's dev port (8787) and its inspector's (9229) are left free. */
export const DEFAULT_PREVIEW_PORT = 8790;

/** The owner the preview admits, as Access would name them. */
export const PREVIEW_SUBJECT = "preview-owner";

/** How long a simulated Test base build reports building before it is ready. */
export const TEST_TAKES_MS = 3_000;

/** The fake GitHub's one repo, with the two skills the page fixture shows. */
export const PREVIEW_SKILLS_REPO = "mattpocock/skills";

const NOT_IN_PREVIEW = "not in the preview: ";
const NOT_IN_PREVIEW_WORKSPACES =
  "a Workspace's usage, the Sweep and the Owner's acts on the Workspaces need the agents Worker";

const text = (status: number, body: string) =>
  new Response(`${body}\n`, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

const skillMd = (name: string, description: string) =>
  `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n# ${name}\n\n${description}\n`;

/** Runs `work` with the console's log and warn lines dropped: the seeding's changes and listings are not news. */
const quietly = async <T>(work: () => Promise<T>): Promise<T> => {
  const { log, warn } = console;
  console.log = () => undefined;
  console.warn = () => undefined;
  try {
    return await work();
  } finally {
    console.log = log;
    console.warn = warn;
  }
};

/**
 * The Workspaces section's rows, after the page fixture's: a deleted project and its worktrees, and one in use. What a
 * stage asks the agents Worker for (usage, the Sweep, the acts) throws `NOT_IN_PREVIEW`, which the route answers.
 */
const seededWorkspaces = (now: number, sweep: () => SweepSettings): WorkspacesApi => {
  const sql = t3Tables();
  sql.exec(
    "INSERT INTO projection_projects VALUES ('p-live', 'Live app', '/w/live', ?, NULL, NULL)",
    new Date(now - 40 * DAY).toISOString(),
  );
  const rows: ReadonlyArray<WorkspaceRecord> = [
    record({ id: "acme", createdAt: now - 40 * DAY, unreferencedSince: now - 2 * DAY }),
    record({
      id: ".wt/acme/feat-a",
      kind: "worktree",
      parent: "acme",
      branch: "feat-a",
      createdAt: now - 10 * DAY,
      unreferencedSince: now - 2 * DAY,
    }),
    record({
      id: ".wt/acme/feat-b",
      kind: "worktree",
      parent: "acme",
      branch: "t3/feat-b",
      createdAt: now - 10 * DAY,
      state: "tombstoned",
      deletedAt: now - 3 * DAY,
      purgeAfter: now + 4 * DAY,
      lastError: "uncommitted work (--force)",
    }),
    record({ id: "live", owner: "acme", name: "live", createdAt: now - 40 * DAY }),
  ];
  const refuse = async (): Promise<never> => {
    throw new Error(`${NOT_IN_PREVIEW}${NOT_IN_PREVIEW_WORKSPACES}`);
  };
  const previewUsage: Readonly<
    Record<
      string,
      { readonly bytes: number; readonly containerRunning: boolean; readonly startedFrom?: "base" | "image" }
    >
  > = {
    live: { bytes: 44_564_480, containerRunning: true, startedFrom: "base" },
    acme: { bytes: 18_874_368, containerRunning: false },
    ".wt/acme/feat-a": { bytes: 4_194_304, containerRunning: false },
    ".wt/acme/feat-b": { bytes: 524_288, containerRunning: false },
  };
  return {
    deps: {
      ...viewDeps(rows, { sql, purgingSince: now - 20 * DAY }),
      // The Grace as stored now, as the Environment DO reads it (0 is never, SPI-1387).
      settings: sweep,
      purge: refuse,
      restore: refuse,
      stop: async () => undefined,
      audit: () => undefined,
      now: () => now,
    },
    usage: async (id) => previewUsage[id] ?? { bytes: 0, containerRunning: false },
    runSweep: refuse,
  };
};

export const PREVIEW_REDIRECT_URIS_STATES = ["editable", "laptop", "pending", "deploying", "failed"] as const;
export type PreviewRedirectUrisState = (typeof PREVIEW_REDIRECT_URIS_STATES)[number];
export const isPreviewRedirectUrisState = (value: string | undefined): value is PreviewRedirectUrisState =>
  value !== undefined && (PREVIEW_REDIRECT_URIS_STATES as ReadonlyArray<string>).includes(value);

export const PREVIEW_CLI_OVERRIDES_STATES = ["floor", "overridden", "updating", "failed"] as const;
export type PreviewCliOverridesState = (typeof PREVIEW_CLI_OVERRIDES_STATES)[number];
export const isPreviewCliOverridesState = (value: string | undefined): value is PreviewCliOverridesState =>
  value !== undefined && (PREVIEW_CLI_OVERRIDES_STATES as ReadonlyArray<string>).includes(value);

export interface PreviewOptions {
  /** The port the preview listens on: its own origins are `http://127.0.0.1:<port>` and `http://localhost:<port>`. */
  readonly port: number;
  readonly now?: () => number;
  /** Where the simulated Builder and the Environment's pokes are told (the console by default). */
  readonly log?: (line: string) => void;
  /** Initial state of the Owner-client redirect URIs card in preview mode (ADR-0053). */
  readonly redirectUrisState?: PreviewRedirectUrisState;
  /** Initial state of the CLI overrides card on Status in preview mode (ADR-0054, #384). */
  readonly cliOverridesState?: PreviewCliOverridesState;
}

/** The preview's request handler and its fixture, seeded. */
export const panelPreview = async (options: PreviewOptions) => {
  const clock = options.now ?? Date.now;
  const log = options.log ?? ((line: string) => console.log(line));
  const hosts = [`127.0.0.1:${options.port}`, `localhost:${options.port}`];
  const host = hosts[0]!;
  const fixture = settingsFixture({ harness: FIXTURE_HARNESS });
  // The fixture's own clock follows the real one, so CSRF tokens, audit entries and Open changes all read one time.
  const tick = () => fixture.advance(clock() - fixture.now());
  tick();
  const now = fixture.now;

  await quietly(async () => {
    fixture.kv.put(AUDIT_KEY, [...FIXTURE_AUDIT].reverse());
    fixture.store.noteT3Tools({ ...FIXTURE_T3_TOOLS, listedAt: now() - 9 * 60_000 });
    const commit = fixture.github.push(PREVIEW_SKILLS_REPO, {
      "skills/grill-me/SKILL.md": skillMd(
        "grill-me",
        "Grill the user about a plan until each branch of its design tree is settled.",
      ),
      "skills/tdd/SKILL.md": skillMd("tdd", "Test-driven development: red, green, then refactor at agreed seams."),
      "skills/tdd/reference.md": "Red, green, refactor.\n",
      "skills/code-review/SKILL.md": skillMd(
        "code-review",
        "Review branch changes against coding standards and originating spec.",
      ),
    });
    const actor = { caller: `owner:${PREVIEW_SUBJECT}` };
    const installed = await changeSkills(
      fixture.deps.ops,
      "/install",
      { source: PREVIEW_SKILLS_REPO, commit, folders: ["skills/grill-me", "skills/tdd"] },
      { actor },
    );
    const results =
      "json" in installed
        ? (installed.json as { readonly results?: ReadonlyArray<{ readonly error?: string }> }).results
        : undefined;
    if (results === undefined || results.length !== 2 || results.some((result) => result.error !== undefined))
      throw new Error(`the preview's skills could not be installed: ${JSON.stringify(installed)}`);
    const disabled = await changeSkills(fixture.deps.ops, "/enable", { name: "tdd", enabled: false }, { actor });
    if (disabled.status !== 200)
      throw new Error(`the preview's tdd skill could not be disabled: ${JSON.stringify(disabled)}`);
    const scoped = await changeSkills(
      fixture.deps.ops,
      "/agents",
      { name: "tdd", agents: ["durable", "codex", "claude"] },
      { actor },
    );
    if (scoped.status !== 200)
      throw new Error(`the preview's tdd skill could not be scoped: ${JSON.stringify(scoped)}`);

    // Seed baseline Environment settings + 3 Open changes (#367): two disjoint non-conflicting changes (one scalar +
    // plain Variable, one Container setup script diff) and one change whose touched keys (containerBudget + a secret
    // Variable) moved out-of-band, so inline cards, Approve all, conflict diffs, and the slim banner all work live.
    const seededEnv = await changeEnvironment(
      fixture.deps.ops,
      {
        containerBudget: 3,
        containerSetup: "#!/usr/bin/env bash\nset -euo pipefail\necho workspace-ready\n",
        variables: [{ name: "DEPLOY_TOKEN", value: "sk-preview-initial-token", secret: true }],
      },
      { actor },
    );
    if (!seededEnv.ok) throw new Error(`the preview's baseline environment failed: ${seededEnv.error}`);
    const baseRev = seededEnv.revision;
    const agent = fixture.durable("thread-preview");
    await fixture.call(
      agent,
      "change_environment",
      {
        expectedRevision: baseRev,
        settings: {
          containerSize: "standard-4",
          variables: [
            { name: "DEPLOY_TOKEN", value: "", secret: true, valueRedacted: true },
            { name: "PREVIEW_ENV", value: "staging", secret: false },
          ],
        },
      },
      { mode: "browser" },
    );
    await fixture.call(
      agent,
      "change_environment",
      {
        expectedRevision: baseRev,
        settings: {
          containerSetup:
            "#!/usr/bin/env bash\nset -euo pipefail\nexport CI=true\nmkdir -p ~/.cache/preview\necho workspace-ready\n",
        },
      },
      { mode: "browser" },
    );
    await fixture.call(
      agent,
      "change_environment",
      {
        expectedRevision: baseRev,
        settings: {
          containerBudget: 5,
          variables: [{ name: "DEPLOY_TOKEN", value: "sk-preview-agent-token", secret: true }],
        },
      },
      { mode: "browser" },
    );
    // Out-of-band Owner edit moves containerBudget (3 -> 8) and rotates DEPLOY_TOKEN, creating a live conflict on #3.
    const movedEnv = await changeEnvironment(
      fixture.deps.ops,
      {
        containerBudget: 8,
        variables: [{ name: "DEPLOY_TOKEN", value: "sk-preview-owner-token", secret: true }],
      },
      { actor },
    );
    if (!movedEnv.ok) throw new Error(`the preview's out-of-band edit failed: ${movedEnv.error}`);
  });

  // The simulated Builder (ADR-0047 §4–§8): its records are made here, the panel keeps them as it keeps the real one's.
  const snapshot = (key: string) => ({
    id: `preview-snapshot-${key.slice(0, 8)}`,
    size: 412_000_000,
    key,
    imageDigest: "sha256:preview",
    builtAt: now(),
    tookMs: 95_000,
  });
  let test: { readonly setup: string; readonly since: number } | undefined;
  const testRecord = (): BaseBuildRecord => {
    if (test === undefined) return { test: true, key: null, state: "none", good: null, at: now() };
    const key = test.setup;
    if (now() - test.since < TEST_TAKES_MS)
      return {
        test: true,
        setup: test.setup,
        key,
        state: "building",
        phase: "running",
        since: test.since,
        reason: "the Owner's Test",
        good: null,
        at: now(),
      };
    return {
      test: true,
      setup: test.setup,
      key,
      state: "ready",
      good: { ...snapshot(key), builtAt: test.since + TEST_TAKES_MS, tookMs: TEST_TAKES_MS },
      at: now(),
    };
  };

  const kv = fixture.kv;
  const sealed = sealedStore(kv, CREDENTIALS_KEY, now);
  const offlineFetch: typeof fetch = async () => {
    throw new Error(`${NOT_IN_PREVIEW}sign-ins do not contact vendors in the local preview`);
  };
  const signIns = credentialBroker({
    kv,
    sealed,
    vendors: {
      chatgpt: chatgptSignIn({ fetch: offlineFetch, now }),
      copilot: copilotSignIn({ fetch: offlineFetch, now }),
    },
    now,
  });
  // Seed one API-key endpoint and one retired legacy `auth: "claude"` endpoint (with a sealed legacy broker token) so
  // the local preview shows the migration notice + working Delete button alongside the ChatGPT/Copilot sign-in forms.
  await quietly(async () => {
    const seeder = endpointStore(kv, sealed, signIns);
    const saved = await seeder.save(
      {
        id: "anthropic-api",
        label: "Anthropic",
        api: "anthropic-messages",
        baseUrl: "https://api.anthropic.com",
        auth: "api-key",
        headers: {},
        models: [{ id: "claude-sonnet-4-6" }, { id: "claude-haiku-4-5" }],
      },
      { apiKey: "sk-ant-api03-preview-placeholder-key" },
    );
    if (!saved.ok) throw new Error(`the preview's API-key endpoint could not be seeded: ${saved.error}`);
    const current = seeder.load();
    kv.put(ENDPOINTS_KEY, {
      revision: current.revision + 1,
      endpoints: [
        ...current.endpoints,
        {
          id: "claude-sub",
          label: "Claude (legacy subscription)",
          api: "anthropic-messages",
          baseUrl: "https://api.anthropic.com",
          auth: "claude",
          headers: {},
          models: [
            {
              id: "claude-sonnet-4-6",
              name: "Claude Sonnet 4.6",
              reasoning: true,
              input: ["text", "image"],
              contextWindow: 200_000,
              maxTokens: 64_000,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              known: false,
            },
          ],
        },
      ],
    });
    await sealed.put(
      "endpoint/claude-sub/oauth",
      JSON.stringify({
        type: "oauth",
        signIn: "claude",
        access: "preview-legacy-access",
        refresh: "preview-legacy-refresh",
        expires: now() + 3_600_000,
      }),
    );
    kv.put(signInStatusKey("claude-sub"), {
      kind: "claude",
      signedIn: true,
      email: "owner@example.com",
      clientId: null,
      subject: null,
      signedInAt: now() - 3_600_000,
      expiresAt: now() + 3_600_000,
      refreshedAt: null,
      pendingSince: null,
      problem: null,
      problemAt: null,
      baseUrl: null,
    });
  });
  const endpoints = endpointStore(kv, sealed, signIns);
  const redirectStore = redirectUrisStore(fixture.kv);
  let redirectDeploySince:
    | {
        readonly id: string;
        readonly revision: number;
        readonly uris: ReadonlyArray<string>;
        readonly at: number;
      }
    | undefined;
  let redirectCanDispatch = options.redirectUrisState !== "laptop";
  const seedRedirectUrisState = (mode: PreviewRedirectUrisState) => {
    fixture.kv.delete(REDIRECT_URIS_KEY);
    fixture.kv.delete(REDIRECT_URIS_DEPLOY_KEY);
    redirectDeploySince = undefined;
    redirectCanDispatch = mode !== "laptop";
    if (mode === "pending") {
      redirectStore.save([...SETTINGS_OAUTH_REDIRECT_URIS, "https://app.example.com/oauth/callback"], 0);
    } else if (mode === "deploying") {
      const saved = redirectStore.save([...SETTINGS_OAUTH_REDIRECT_URIS, "https://app.example.com/oauth/callback"], 0);
      if (saved.ok) {
        redirectDeploySince = { id: "preview-run", revision: saved.state.revision, uris: saved.state.uris, at: now() };
        fixture.kv.put(REDIRECT_URIS_DEPLOY_KEY, {
          id: "preview-run",
          targetRevision: saved.state.revision,
          runName: redirectUrisRunName("preview-run"),
          dispatchedAt: now() - 2_000,
          run: { id: 4201, url: "https://github.com/spiritledsoftware/t3flare/actions/runs/4201" },
          startedAt: now() - 1_000,
          outcome: null,
        });
      }
    } else if (mode === "failed") {
      const saved = redirectStore.save([...SETTINGS_OAUTH_REDIRECT_URIS, "https://app.example.com/oauth/callback"], 0);
      if (saved.ok) {
        fixture.kv.put(REDIRECT_URIS_DEPLOY_KEY, {
          id: "preview-failed",
          targetRevision: saved.state.revision,
          runName: redirectUrisRunName("preview-failed"),
          dispatchedAt: now() - 60_000,
          run: { id: 4200, url: "https://github.com/spiritledsoftware/t3flare/actions/runs/4200" },
          startedAt: now() - 55_000,
          outcome: {
            status: "failed",
            reason: 'The prod deploy failed at "deploy / Run pnpm run check".',
            at: now() - 10_000,
          },
        });
      }
    }
  };
  if (options.redirectUrisState !== undefined) seedRedirectUrisState(options.redirectUrisState);
  const simulatedRun = (): WorkflowRun => {
    const active = redirectDeploySince;
    const elapsed = active === undefined ? TEST_TAKES_MS : now() - active.at;
    if (elapsed >= TEST_TAKES_MS) {
      if (active !== undefined) redirectStore.markApplied(active.revision, active.uris);
      return {
        id: 4201,
        url: "https://github.com/spiritledsoftware/t3flare/actions/runs/4201",
        status: "completed",
        conclusion: "success",
        started: true,
      };
    }
    return {
      id: 4201,
      url: "https://github.com/spiritledsoftware/t3flare/actions/runs/4201",
      status: elapsed >= 1_000 ? "in_progress" : "queued",
      conclusion: null,
      started: elapsed >= 1_000,
    };
  };
  const makeRedirectUrisApi = (): RedirectUrisApi => ({
    store: redirectStore,
    deployer: redirectUrisDeployer({
      kv: fixture.kv,
      actions: redirectCanDispatch
        ? {
            dispatch: async (_workflow, inputs) => {
              const current = redirectStore.load();
              redirectDeploySince = {
                id: inputs.deploy_id ?? "preview",
                revision: current.revision,
                uris: current.uris,
                at: now(),
              };
              log(
                `preview: dispatched deploy-prod.yml for redirect URIs revision ${current.revision} (completes in ${TEST_TAKES_MS / 1000}s)`,
              );
            },
            findRun: async () => simulatedRun(),
            getRun: async () => simulatedRun(),
            failedStep: async () => "deploy / Run pnpm run check",
          }
        : undefined,
      appliedRevision: () => redirectStore.load().appliedRevision,
      now,
      newId: () => `preview-${now()}`,
    }),
  });
  const cliOverrides = cliOverridesStore(fixture.kv, {
    now,
    onChanged: () => log("preview: CLI overrides changed (live drivers would refresh and Builder would rebuild)"),
  });
  const bumpPatch = (version: string, delta = 1): string => {
    const parts = version.split(".").map(Number);
    return `${parts[0] ?? 0}.${parts[1] ?? 0}.${(parts[2] ?? 0) + delta}`;
  };
  let previewCliUpdate:
    | { readonly from: string; readonly to: string; readonly since: number; committed: boolean }
    | undefined;
  const seedCliOverridesState = (mode: PreviewCliOverridesState) => {
    fixture.kv.delete(CLI_OVERRIDES_KEY);
    fixture.kv.delete(IN_FLIGHT_CLI_UPDATE_KEY);
    fixture.kv.delete(LAST_CLI_UPDATE_KEY);
    previewCliUpdate = undefined;
    if (mode === "overridden") {
      cliOverrides.set("codex", { version: bumpPatch(CLIS.codex.version, 2), updatedAt: now() - 15 * 60_000 });
      cliOverrides.set("claude", {
        version: bumpPatch(CLIS.claude.version, 4),
        packageVersion: bumpPatch(CLIS.claude.packageVersion, 1),
        sdkVersion: bumpPatch(CLIS.claude.sdkVersion, 4),
        updatedAt: now() - 5 * 60_000,
      });
    } else if (mode === "updating") {
      previewCliUpdate = {
        from: CLIS.codex.version,
        to: bumpPatch(CLIS.codex.version, 3),
        since: now(),
        committed: false,
      };
    } else if (mode === "failed") {
      const targetVersion = bumpPatch(CLIS.antigravity.version, 2);
      fixture.kv.put(LAST_CLI_UPDATE_KEY, {
        id: "preview-cli-fail",
        cli: "antigravity",
        from: CLIS.antigravity.version,
        to: targetVersion,
        status: "failed",
        startedAt: now() - 45_000,
        endedAt: now() - 12_000,
        phase: "running",
        exitCode: 1,
        message: "CLI override install exited 1",
        output: `t3flare: installing antigravity ${targetVersion}\ncurl: (28) Operation timed out after 300000 milliseconds\nt3flare: timed out downloading antigravity ${targetVersion} (curl connect-timeout 30s / max-time 300s)\n`,
      });
    }
  };
  const readPreviewStagedCliUpdate = (): CliUpdateView | null => {
    if (previewCliUpdate !== undefined) {
      const elapsed = now() - previewCliUpdate.since;
      if (elapsed >= TEST_TAKES_MS) {
        if (!previewCliUpdate.committed) {
          previewCliUpdate.committed = true;
          cliOverrides.set("codex", { version: previewCliUpdate.to, updatedAt: now() });
        }
        return {
          updateId: "preview-cli-update",
          cli: "codex",
          label: "Codex",
          from: previewCliUpdate.from,
          to: previewCliUpdate.to,
          state: "committed",
          startedAt: previewCliUpdate.since,
          updatedAt: previewCliUpdate.since + TEST_TAKES_MS,
          message: `Codex ${previewCliUpdate.from} -> ${previewCliUpdate.to}`,
        };
      }
      const phase =
        elapsed < TEST_TAKES_MS / 3 ? "running" : elapsed < (2 * TEST_TAKES_MS) / 3 ? "snapshotting" : "proving";
      return {
        updateId: "preview-cli-update",
        cli: "codex",
        label: "Codex",
        from: previewCliUpdate.from,
        to: previewCliUpdate.to,
        state: "building",
        phase,
        mode: "incremental",
        startedAt: previewCliUpdate.since,
        updatedAt: now(),
      };
    }
    return readCliUpdateView(fixture.kv, fixture.store.lastBaseBuild());
  };
  if (options.cliOverridesState !== undefined) seedCliOverridesState(options.cliOverridesState);
  const deps: HarnessDeps = {
    ...fixture.panel({ kind: "owner", subject: PREVIEW_SUBJECT }),
    host,
    now,
    ownerEndpoint: `http://${host}/_t3flare/mcp`,
    cliOverrides,
    stagedCliUpdate: () => readPreviewStagedCliUpdate(),
    get redirectUris() {
      return makeRedirectUrisApi();
    },
    budget: async () => ({
      max: (await resolvedForRead(fixture.store.loadEnvironment(), undefined)).containerBudget,
      leases: [{ holder: "preview-lease", workspace: "live" }],
    }),
    endpoints: {
      store: endpoints,
      signIns,
      discover: async () => ({ ok: false, error: `${NOT_IN_PREVIEW}no model list is read; type the model's id` }),
    },
    workspaces: seededWorkspaces(now(), () =>
      sweepSettingsOf(resolveEnvironment(fixture.store.loadEnvironment()), undefined),
    ),
    sweepSettingsChanged: () =>
      log("preview: the Sweep settings changed (the Environment would bring the Sweep forward)"),
    baseInputsChanged: (reason) =>
      log(`preview: the Base build's inputs changed (${reason}); the Builder would build again`),
    rebuildBase: async () => {
      const environment = fixture.store.loadEnvironment();
      const key = sha256(JSON.stringify(environment)).slice(0, 64);
      log("preview: Rebuild asked; the simulated Builder is ready at once");
      return {
        key,
        revision: environment.revision,
        imageDigest: "sha256:preview",
        state: "ready",
        good: snapshot(key),
        at: now(),
      };
    },
    testBase: async (imageSetup) => {
      test = { setup: sha256(imageSetup), since: now() };
      log(`preview: Test asked; the simulated test Builder is ready in ${TEST_TAKES_MS / 1000}s`);
      return testRecord();
    },
    readTestBase: async () => testRecord(),
  };

  const handle = async (request: Request): Promise<Response> => {
    tick();
    const url = new URL(request.url);
    const previewState = url.searchParams.get("preview_redirect_uris") ?? undefined;
    if (request.method === "GET" && isPreviewRedirectUrisState(previewState)) {
      seedRedirectUrisState(previewState);
    }
    const cliOverridesPreview = url.searchParams.get("preview_cli_overrides") ?? undefined;
    if (request.method === "GET" && isPreviewCliOverridesState(cliOverridesPreview)) {
      seedCliOverridesState(cliOverridesPreview);
    }
    // DNS rebinding: a page on another name that resolves here must not read the page (and its CSRF token).
    const requestHost = request.headers.get("host") ?? url.host;
    if (!hosts.includes(requestHost))
      return text(421, `not the preview's host: it answers ${hosts.join(" and ")} alone`);
    if (url.pathname === "/" && request.method === "GET")
      return Response.redirect(`http://${requestHost}${SETTINGS_PAGE_PATH}`, 302);
    // The guard compares `Origin` with `https://<host>`, as the Worker is served over TLS; the preview is plain HTTP on the
    // loopback, so either of its own origins stands in for that one. Any other Origin goes on as sent, and is refused.
    const origin = request.headers.get("origin");
    let forwarded = request;
    if (origin !== null && hosts.some((each) => origin === `http://${each}`)) {
      const headers = new Headers(request.headers);
      headers.set("origin", `https://${host}`);
      forwarded = new Request(request, { headers });
    }
    const response = await handleHarness(forwarded, deps);
    // A Workspaces route that reached the agents Worker's part answers so (the route's own words would be a 503).
    if (response.status === 503 && url.pathname.startsWith(`${WORKSPACES_API_PATH}/`)) {
      const body = await response.text();
      return body.includes(NOT_IN_PREVIEW)
        ? text(501, `${NOT_IN_PREVIEW}${NOT_IN_PREVIEW_WORKSPACES}`)
        : new Response(body, { status: response.status, headers: response.headers });
    }
    return response;
  };

  return { handle, fixture, deps };
};

export interface ServeOptions {
  readonly port?: number;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
  readonly redirectUrisState?: PreviewRedirectUrisState;
  readonly cliOverridesState?: PreviewCliOverridesState;
}

/** Serves the preview on 127.0.0.1 alone (`port: 0` takes a free port); resolves once it listens and is seeded. */
export const servePreview = async (options: ServeOptions = {}) => {
  let handle: ((request: Request) => Promise<Response>) | undefined;
  let port = 0;
  const server = http.createServer((incoming, outgoing) => {
    void (async () => {
      try {
        const chunks: Array<Buffer> = [];
        for await (const chunk of incoming) chunks.push(chunk as Buffer);
        // A request that lands while the fixture is seeded is told to come back, never answered from half-made state.
        const ready = handle;
        if (ready === undefined) {
          outgoing.writeHead(503, { "content-type": "text/plain; charset=utf-8", "retry-after": "1" });
          outgoing.end("the preview is starting; try again in a moment\n");
          return;
        }
        const headers = new Headers();
        for (const [name, value] of Object.entries(incoming.headers)) {
          if (value === undefined) continue;
          for (const each of Array.isArray(value) ? value : [value]) headers.append(name, each);
        }
        const method = incoming.method ?? "GET";
        const request = new Request(`http://127.0.0.1:${port}${incoming.url ?? "/"}`, {
          method,
          headers,
          ...(method === "GET" || method === "HEAD" ? {} : { body: Buffer.concat(chunks) }),
        });
        const response = await ready(request);
        outgoing.writeHead(response.status, Object.fromEntries(response.headers));
        outgoing.end(Buffer.from(await response.arrayBuffer()));
      } catch (error) {
        outgoing.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
        outgoing.end(`the preview failed: ${String(error)}\n`);
      }
    })();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? DEFAULT_PREVIEW_PORT, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("the preview has no TCP address");
  port = address.port;
  const origin = `http://127.0.0.1:${port}`;
  try {
    ({ handle } = await panelPreview({
      port,
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.log === undefined ? {} : { log: options.log }),
      ...(options.redirectUrisState === undefined ? {} : { redirectUrisState: options.redirectUrisState }),
      ...(options.cliOverridesState === undefined ? {} : { cliOverridesState: options.cliOverridesState }),
    }));
  } catch (error) {
    server.close();
    throw error;
  }
  return {
    origin,
    port,
    url: `${origin}${SETTINGS_PAGE_PATH}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
};
