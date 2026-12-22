// @effect-diagnostics nodeBuiltinImport:off
// T-page (plan §5; ADR-0035, plan D6, D10), M4 (SPI-1199): the Change page. Every kind renders escaped, and a hostile
// value (`<script>`, a bidi control) is inert; the POST's guards; the page's CSP is hash-only and its script hash matches.
import { createHash } from "node:crypto";

import { CARD_WAIT_MS } from "@t3flare/harness-registry";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AccessCaller } from "../src/access.ts";
import { renderChangePage } from "../src/harness/changePage.ts";
import { CHANGE_SCRIPT } from "../src/harness/changePageScript.ts";
import { csrfToken } from "../src/harness/csrf.ts";
import { handleHarness } from "../src/harness/panel.ts";
import { CHANGES_API_PATH, changePagePath } from "../src/harness/paths.ts";
import { type ChangeRecord, newChangeId } from "../src/settings/changes.ts";
import type { ChangeItem } from "../src/settings/types.ts";
import { HOST, NOW, settingsFixture, type SettingsFixture } from "./settingsFixture.ts";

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
    expect(CHANGE_SCRIPT).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  });
});
