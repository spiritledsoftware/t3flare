// @effect-diagnostics nodeBuiltinImport:off
// T-page (plan §5; ADR-0035, plan D6, D10), M4 (SPI-1199): the Change page. Every kind renders escaped, and a hostile
// value (`<script>`, a bidi control) is inert; the POST's guards; the page's CSP is hash-only and its script hash matches.
import { createHash } from "node:crypto";
import { runInNewContext, Script } from "node:vm";

import { CARD_WAIT_MS, EMPTY_HARNESS } from "@t3flare/harness-registry";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AccessCaller } from "../src/access.ts";
import { renderChangePage } from "../src/harness/changePage.ts";
import { CHANGE_SCRIPT } from "../src/harness/changePageScript.ts";
import { CONFLICT_DOM_HELPER } from "../src/harness/changeRender.ts";
import { csrfToken } from "../src/harness/csrf.ts";
import { renderChangesPage } from "../src/harness/page.ts";
import { openChangesSection } from "../src/harness/pageChanges.ts";
import { handleHarness } from "../src/harness/panel.ts";
import { CHANGES_API_PATH, changePagePath, settingsPagePath } from "../src/harness/paths.ts";
import { type ChangeRecord, newChangeId } from "../src/settings/changes.ts";
import type { ChangeItem } from "../src/settings/types.ts";
import { HOST, NOW, settingsFixture, type SettingsFixture, structured } from "./settingsFixture.ts";

let fixture: SettingsFixture | undefined;
afterEach(() => {
  fixture?.dispose();
  vi.restoreAllMocks();
});

const HOSTILE = `<script>alert(1)</script>\u202Eevil'"&`;
const OWNER: AccessCaller = { kind: "owner", subject: "owner-sub" };

const record = (items: ReadonlyArray<ChangeItem>, extra: Partial<ChangeRecord> = {}): ChangeRecord => ({
  id: newChangeId(),
  entity: "harness",
  expectedRevision: 3,
  tool: "change_environment",
  args: { expectedRevision: 3, settings: { containerBudget: 4 } },
  hash: "h",
  tier: "asked",
  shown: {
    entity: "harness",
    subject: "the Environment settings",
    revision: 3,
    appliesAt: HOSTILE,
    reasons: [HOSTILE],
    items,
    lines: [HOSTILE],
  },
  mode: "browser",
  caller: { door: "own", key: "thread-1", principal: "agent", thread: HOSTILE, agent: HOSTILE },
  createdAt: NOW,
  expiresAt: NOW + CARD_WAIT_MS,
  state: "open",
  ...extra,
});

const EVERY_KIND: ReadonlyArray<ChangeItem> = [
  { kind: "scalar", name: HOSTILE, before: HOSTILE, after: { nested: HOSTILE } },
  {
    kind: "variables",
    name: "variables",
    added: [[HOSTILE, HOSTILE]],
    changed: [["B", HOSTILE, "x"]],
    removed: [["C", HOSTILE]],
  },
  {
    kind: "text",
    name: "globalMiseConfig",
    before: `[tools]\n${HOSTILE}\nnode = "22"`,
    after: `[tools]\nnode = "24"\n${HOSTILE}`,
  },
  {
    kind: "skills",
    op: "install",
    source: HOSTILE,
    repo: "o/r",
    ref: HOSTILE,
    commit: "a".repeat(40),
    agents: ["durable", "claude"],
    skills: [
      {
        name: HOSTILE,
        description: HOSTILE,
        path: "skills/a",
        files: 2,
        bytes: 10,
        digest: "d".repeat(64),
        skillMd: `---\nname: a\n---\n${HOSTILE}`,
        paths: ["SKILL.md", HOSTILE],
        problems: [HOSTILE],
      },
    ],
  },
  { kind: "skill", op: "remove", name: HOSTILE, repo: "o/r", commit: "b".repeat(40) },
  {
    kind: "skill-agents",
    name: HOSTILE,
    before: ["durable"],
    after: "all",
    repo: HOSTILE,
    commit: "b".repeat(40),
  },
];

/** Every `<script` in `html`: only the page's own, once. */
const scripts = (html: string) => html.match(/<script/gi) ?? [];

describe("the Change page renders every kind escaped, a hostile value inert", () => {
  it("each kind of D10's table", () => {
    const html = renderChangePage(record(EVERY_KIND, { needsPage: "secret" }), { csrf: "tok", now: NOW });
    expect(scripts(html)).toHaveLength(1);
    expect(html).not.toContain("<script>alert");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    // A bidi override is shown, never applied.
    expect(html).not.toContain("\u202E");
    expect(html).toContain("\\u{202e}");
    // No attribute is opened by a value.
    expect(html).not.toMatch(/<[^>]*\son[a-z]+=/i);
  });
});

describe("the Change page's POST", () => {
  const post = async (
    run: SettingsFixture,
    id: string,
    body: unknown,
    headers: Record<string, string>,
    caller: AccessCaller = OWNER,
  ) =>
    handleHarness(
      new Request(`https://${HOST}${CHANGES_API_PATH}/${id}`, {
        method: "POST",
        headers,
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
      run.panel(caller),
    );
  const good = async (run: SettingsFixture) => ({
    "content-type": "application/json",
    origin: `https://${HOST}`,
    "sec-fetch-site": "same-origin",
    "x-t3flare-csrf": await csrfToken(run.store.csrfKey(), "owner-sub", run.now()),
  });

  it("is refused without JSON, with a wrong Origin, without the CSRF token, and for a GET; then answers", async () => {
    fixture = settingsFixture();
    const run = fixture;
    await run.call(run.durable(), "change_environment", { expectedRevision: 0, settings: { containerBudget: 4 } });
    const [open] = run.deps.changes.open();
    const id = open!.id;
    const headers = await good(run);
    expect((await post(run, id, { action: "approve" }, { ...headers, "content-type": "text/plain" })).status).toBe(403);
    expect((await post(run, id, { action: "approve" }, { ...headers, origin: "https://evil.example" })).status).toBe(
      403,
    );
    expect((await post(run, id, { action: "approve" }, { ...headers, "sec-fetch-site": "cross-site" })).status).toBe(
      403,
    );
    const { "x-t3flare-csrf": _csrf, ...noCsrf } = headers;
    expect((await post(run, id, { action: "approve" }, noCsrf)).status).toBe(403);
    expect(
      (await handleHarness(new Request(`https://${HOST}${CHANGES_API_PATH}/${id}?action=approve`), run.panel())).status,
    ).toBe(404);
    expect((await post(run, id, { action: "maybe" }, headers)).status).toBe(400);
    // The service token answers its own changes only, never an agent's.
    expect(
      (await post(run, id, { action: "approve" }, { "content-type": "application/json" }, { kind: "service-token" }))
        .status,
    ).toBe(403);
    expect(run.store.loadEnvironment().revision).toBe(0);
    expect(run.deps.changes.get(id)?.state).toBe("open");
    const answered = await post(run, id, { action: "approve" }, headers);
    expect(answered.status).toBe(200);
    expect(await answered.json()).toEqual({ status: "applied", revision: 1 });
    expect((await post(run, id, { action: "decline" }, headers)).status).toBe(409);
  });
});

describe("the Change page's CSP", () => {
  it("is hash-only, and its script hash matches the script", async () => {
    fixture = settingsFixture();
    const run = fixture;
    await run.call(run.durable(), "change_environment", { expectedRevision: 0, settings: { containerBudget: 4 } });
    const [open] = run.deps.changes.open();
    const response = await handleHarness(new Request(`https://${HOST}${changePagePath(open!.id)}`), run.panel());
    expect(response.status).toBe(200);
    const csp = response.headers.get("content-security-policy") ?? "";
    const hash = createHash("sha256").update(CHANGE_SCRIPT).digest("base64");
    expect(csp).toContain(`script-src 'sha256-${hash}'`);
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("form-action 'none'");
    expect(csp).not.toContain("unsafe-inline");
    expect(csp).not.toMatch(/script-src[^;]*'self'/);
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("cache-control")).toBe("no-store");
    const html = await response.text();
    expect(html).toContain(`<script>${CHANGE_SCRIPT}</script>`);
    expect(() => new Script(CHANGE_SCRIPT)).not.toThrow();
    expect(CHANGE_SCRIPT).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  });
});

describe("#367: inline Open changes queue, conflict redaction, and pending-changes banner", () => {
  const postPanel = async (run: SettingsFixture, path: string, body: unknown) =>
    handleHarness(
      new Request(`https://${HOST}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: `https://${HOST}`,
          "sec-fetch-site": "same-origin",
          "x-t3flare-csrf": await csrfToken(run.store.csrfKey(), "owner-sub", run.now()),
        },
        body: JSON.stringify(body),
      }),
      run.panel(),
    );

  const getHtml = async (run: SettingsFixture, path: string) => {
    const res = await handleHarness(new Request(`https://${HOST}${path}`), run.panel());
    expect(res.status).toBe(200);
    return res.text();
  };

  it("renders inline diff cards with redacted out-of-band conflicts, gates the slim banner on open count & route, and supports selective approve-all", async () => {
    fixture = settingsFixture({ harness: EMPTY_HARNESS });
    const run = fixture;
    const secretBefore = "sk-initial-secret-367";
    const secretAgent = "sk-agent-secret-367";
    const secretOwner = "sk-owner-secret-367";

    // No open changes initially: banner is absent on non-changes routes.
    expect(await getHtml(run, settingsPagePath("status"))).not.toContain("data-pending-changes-banner");

    // Seed baseline secret Variable.
    expect(
      (
        await postPanel(run, "/_t3flare/settings/api/environment", {
          settings: { variables: [{ name: "API_KEY", value: secretBefore, secret: true }] },
        })
      ).status,
    ).toBe(200);

    const agent = run.durable("thread-367");
    const cleanId = structured(
      await run.call(agent, "change_environment", {
        expectedRevision: 1,
        settings: { containerSize: "standard-4" },
      }),
    ).requestId as string;
    const conflictId = structured(
      await run.call(agent, "change_environment", {
        expectedRevision: 1,
        settings: {
          containerBudget: 5,
          variables: [{ name: "API_KEY", value: secretAgent, secret: true }],
        },
      }),
    ).requestId as string;

    // Out-of-band edit moves containerBudget and rotates API_KEY.
    expect(
      (
        await postPanel(run, "/_t3flare/settings/api/environment", {
          settings: {
            containerBudget: 8,
            variables: [{ name: "API_KEY", value: secretOwner, secret: true }],
          },
        })
      ).status,
    ).toBe(200);

    // Non-changes routes show the slim pending-changes banner; /changes itself never does.
    const statusHtml = await getHtml(run, settingsPagePath("status"));
    expect(statusHtml).toContain("data-pending-changes-banner");
    expect(statusHtml).toContain(`href="${settingsPagePath("changes")}"`);
    const envHtml = await getHtml(run, settingsPagePath("environment"));
    expect(envHtml).toContain("data-pending-changes-banner");

    // /changes renders inline diff cards, Approve all, and redacted conflict table with zero secret leakage.
    const changesHtml = await getHtml(run, settingsPagePath("changes"));
    expect(changesHtml).not.toContain("data-pending-changes-banner");
    expect(changesHtml).toContain(`data-change-card="${cleanId}"`);
    expect(changesHtml).toContain(`data-change-card="${conflictId}"`);
    expect(changesHtml).toContain("data-approve-all");
    expect(changesHtml).toContain("[redacted]");
    expect(changesHtml).toContain('data-change-action="apply-over"');
    expect(changesHtml).toContain('data-change-action="dismiss"');
    for (const secret of [secretBefore, secretAgent, secretOwner]) expect(changesHtml).not.toContain(secret);

    // Standalone Change page for conflicted change also renders live conflict table without leaking secrets.
    const standaloneHtml = await getHtml(run, changePagePath(conflictId));
    expect(standaloneHtml).toContain("env:containerBudget");
    expect(standaloneHtml).toContain("env:var:API_KEY");
    expect(standaloneHtml).toContain("[redacted]");
    expect(standaloneHtml).toContain('data-action="apply-over"');
    expect(standaloneHtml).toContain('data-action="dismiss"');
    for (const secret of [secretBefore, secretAgent, secretOwner]) expect(standaloneHtml).not.toContain(secret);

    // GET /api/changes includes `shown` and redacted live `conflicts` without leaking secrets.
    const apiRes = await handleHarness(new Request(`https://${HOST}${CHANGES_API_PATH}`), run.panel());
    expect(apiRes.status).toBe(200);
    const apiText = await apiRes.text();
    for (const secret of [secretBefore, secretAgent, secretOwner]) expect(apiText).not.toContain(secret);
    const apiJson = JSON.parse(apiText) as {
      changes: ReadonlyArray<{ changeId: string; shown?: { items: unknown[] }; conflicts?: unknown[] }>;
    };
    expect(apiJson.changes.find((c) => c.changeId === cleanId)?.shown?.items.length).toBeGreaterThan(0);
    expect(apiJson.changes.find((c) => c.changeId === conflictId)?.conflicts?.length).toBe(2);

    // Approve all approves the clean change while leaving the conflicted one open, then apply-over clears the queue.
    const batch = await postPanel(run, `${CHANGES_API_PATH}/approve-all`, {});
    expect(batch.status).toBe(200);
    expect(await batch.json()).toMatchObject({ applied: [cleanId], conflicts: [{ changeId: conflictId }] });
    expect(await getHtml(run, settingsPagePath("status"))).toContain("data-pending-changes-banner");

    const appliedOver = await postPanel(run, `${CHANGES_API_PATH}/${conflictId}`, {
      action: "approve",
      applyOver: true,
    });
    expect(appliedOver.status).toBe(200);
    // Once count returns to 0, the pending-changes banner disappears.
    expect(await getHtml(run, settingsPagePath("status"))).not.toContain("data-pending-changes-banner");
  });

  it("escapes hostile values in out-of-band conflict diffs on Change page, inline queue, and client-side conflict helper", () => {
    const hostileConflict = [{ key: HOSTILE, expectedBefore: HOSTILE, currentValue: HOSTILE, proposedValue: HOSTILE }];
    const changeRec = record(EVERY_KIND);
    const pageHtml = renderChangePage(changeRec, { csrf: "tok", now: NOW, conflicts: hostileConflict });
    expect(scripts(pageHtml)).toHaveLength(1);
    expect(pageHtml).not.toContain("<script>alert");
    expect(pageHtml).not.toContain("\u202E");
    expect(pageHtml).toContain("\\u{202e}");
    expect(pageHtml).not.toMatch(/<[^>]*\son[a-z]+=/i);

    const queueHtml = renderChangesPage(
      { csrf: "tok", harnessRevision: 1, environmentRevision: 1, counts: { openChanges: 1 } },
      {
        openChanges: [
          {
            changeId: changeRec.id,
            entity: changeRec.entity,
            ...(changeRec.expectedRevision === undefined ? {} : { expectedRevision: changeRec.expectedRevision }),
            subject: HOSTILE,
            tool: HOSTILE,
            reasons: [HOSTILE],
            ...(changeRec.shown === undefined ? {} : { shown: changeRec.shown }),
            conflicts: hostileConflict,
            door: "own",
            principal: "agent",
            thread: HOSTILE,
            agent: HOSTILE,
            createdAt: new Date(NOW).toISOString(),
            expiresAt: new Date(NOW + CARD_WAIT_MS).toISOString(),
          },
        ],
      },
    );
    expect(scripts(queueHtml)).toHaveLength(1);
    expect(queueHtml).not.toContain("<script>alert");
    expect(queueHtml).not.toContain("\u202E");
    expect(queueHtml).toContain("\\u{202e}");
    expect(queueHtml).not.toMatch(/<[^>]*\son[a-z]+=/i);

    // Client-side CONFLICT_DOM_HELPER neutralizes bidi and control chars identically to server-side visibleHtml.
    const visibleClient = runInNewContext(`${CONFLICT_DOM_HELPER}; visibleText;`) as (value: string) => string;
    expect(visibleClient(HOSTILE)).not.toContain("\u202E");
    expect(visibleClient(HOSTILE)).toContain("\\u{202e}");
    expect(visibleClient("a\u0007b")).toBe("a\\u{7}b");
  });

  it("excludes destructive purge_workspace and interactive sign-in changes from Approve all", () => {
    const base = {
      door: "own" as const,
      principal: "agent" as const,
      reasons: ["requires owner approval"],
      createdAt: new Date(NOW).toISOString(),
      expiresAt: new Date(NOW + CARD_WAIT_MS).toISOString(),
    };
    const html = openChangesSection(
      [
        {
          ...base,
          changeId: newChangeId(),
          entity: "workspaces",
          subject: "acme",
          tool: "purge_workspace",
          shown: {
            entity: "workspaces",
            subject: "acme",
            revision: 0,
            appliesAt: "Now",
            reasons: ["destroys files"],
            items: [
              {
                kind: "purge",
                id: "acme",
                workspaceKind: "project",
                title: "Acme",
                status: "unreferenced",
                worktrees: [],
                sessions: 1,
                purgeDue: null,
              },
            ],
            lines: [],
          },
        },
        {
          ...base,
          changeId: newChangeId(),
          entity: "harness",
          subject: "MCP sign-in",
          tool: "sign_in",
          shown: {
            entity: "harness",
            subject: "MCP sign-in",
            revision: 1,
            appliesAt: "Now",
            reasons: ["interactive sign-in"],
            items: [{ kind: "sign-in", server: "srv", url: "https://example.com" }],
            lines: [],
          },
        },
      ],
      (at) => `<time>${at}</time>`,
    );
    expect(html).toContain("data-approve-all hidden");
    expect(html.match(/data-change-no-bulk="1"/g)).toHaveLength(2);
  });
});
