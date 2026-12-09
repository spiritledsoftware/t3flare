// The Settings page's security invariants: CSP compliance (no inline handlers, styles, or external embeds), XSS
// escaping of hostile strings in every server-supplied field, and script safety (no HTML sinks, valid syntax).
// @effect-diagnostics nodeBuiltinImport:off globalDate:off
import { Script } from "node:vm";

import { EMPTY_HARNESS, resolveHarness } from "@t3flare/harness-registry";
import { describe, expect, it } from "vitest";

import { escapeHtml, type McpRow, renderPage, type SkillsView } from "../src/harness/page.ts";
import { SCRIPT } from "../src/harness/pageScript.ts";
import { WORKSPACES_SCRIPT } from "../src/harness/pageWorkspaces.ts";
import { FIXTURE_NOW, FIXTURE_WORKSPACES, fixturePage } from "./fixtures/harnessPage.ts";

const NO_SKILLS: SkillsView = {
  skills: [],
  totals: { count: 0, enabled: 0, disabled: 0, bytes: 0, disabledBytes: 0, maxBytes: 8_388_608 },
  unauthenticated: false,
};
const SKILL: SkillsView["skills"][number] = {
  name: "grill-me",
  description: "Grill the plan.",
  repo: "mattpocock/skills",
  path: "skills/grill-me",
  ref: null,
  commit: "5863806dd4e15c63174bee4e7515a4256792ecfa",
  enabled: true,
  savedAt: Date.UTC(2026, 10, 14),
  files: 2,
  bytes: 1024,
};

interface Tag {
  readonly name: string;
  readonly attrs: Readonly<Record<string, string>>;
  readonly closing: boolean;
  readonly selfClosing: boolean;
  readonly index: number;
}

const VOID = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "source",
  "track",
  "wbr",
]);

const stripElementBody = (html: string, tag: "style" | "script"): string => {
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  const start = html.indexOf(open);
  if (start === -1) return html;
  const end = html.indexOf(close, start + open.length);
  return end === -1 ? html : `${html.slice(0, start + open.length)}${html.slice(end)}`;
};

const markup = (html: string) => stripElementBody(stripElementBody(html, "style"), "script");

const tagsOf = (html: string): Array<Tag> => {
  const tags: Array<Tag> = [];
  for (const match of markup(html).matchAll(
    /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:\s+[^\s=>/]+(?:="[^"]*")?)*)\s*(\/?)>/g,
  )) {
    const attrs: Record<string, string> = {};
    for (const attr of match[3]!.matchAll(/([^\s=>/]+)(?:="([^"]*)")?/g)) attrs[attr[1]!] = attr[2] ?? "";
    tags.push({
      name: match[2]!.toLowerCase(),
      attrs,
      closing: match[1] === "/",
      selfClosing: match[4] === "/",
      index: match.index,
    });
  }
  return tags;
};

const balance = (tags: ReadonlyArray<Tag>): string => {
  const stack: Array<string> = [];
  for (const tag of tags) {
    if (tag.name === "!doctype" || VOID.has(tag.name) || tag.selfClosing) continue;
    if (!tag.closing) stack.push(tag.name);
    else if (stack.pop() !== tag.name) return `mismatched </${tag.name}> at ${tag.index}`;
  }
  return stack.length === 0 ? "balanced" : `unclosed: ${stack.join(" > ")}`;
};

const HOSTILE = `"><img src=x onerror=alert(1)>'&<script>`;

describe("harness page security", () => {
  const html = renderPage(fixturePage());
  const tags = tagsOf(html);

  it("stays within its CSP: one script, one stylesheet, no style attribute, no inline handler, nothing fetched", () => {
    expect(balance(tags)).toBe("balanced");
    expect(html.match(/<script/g)).toHaveLength(1);
    expect(html.match(/<style/g)).toHaveLength(1);
    for (const tag of tags) {
      expect(
        Object.keys(tag.attrs).filter((name) => name === "style" || /^on/i.test(name)),
        tag.name,
      ).toEqual([]);
      if (tag.name === "use") expect(tag.attrs.href).toMatch(/^#i-/);
      expect(["img", "iframe", "object", "embed"]).not.toContain(tag.name);
    }
    expect(
      tags.filter((tag) => tag.name === "link").map((tag) => [tag.attrs.rel, tag.attrs.href?.slice(0, 19)]),
    ).toEqual([["icon", "data:image/svg+xml,"]]);
  });

  it("escapes hostile strings in every server-supplied Settings server, Owner client, audit, status, skill, and Workspace field", () => {
    const row: McpRow = {
      name: HOSTILE,
      setting: {
        kind: "settings",
        enabled: true,
        writes: true,
        exposure: HOSTILE,
      },
      status: "ok",
      listedAt: FIXTURE_NOW,
      error: HOSTILE,
      tools: [{ name: HOSTILE, upstream: HOSTILE, class: "write", hinted: HOSTILE, exposure: HOSTILE }],
      overrides: { [HOSTILE]: "write" },
      toolExposure: { [HOSTILE]: HOSTILE },
      refused: [{ tool: HOSTILE, reason: HOSTILE }],
    };
    const [acme] = FIXTURE_WORKSPACES.rows;
    const page = renderPage({
      resolved: resolveHarness(EMPTY_HARNESS),
      csrf: HOSTILE,
      mcp: [row],
      ownerClients: {
        endpoint: `https://t3.example.dev/_t3flare/mcp?x=${HOSTILE}`,
        viewer: HOSTILE,
        clients: [
          {
            key: `other-${HOSTILE}`,
            clientName: HOSTILE,
            mode: "browser",
            firstSeen: FIXTURE_NOW,
            lastSeen: FIXTURE_NOW,
          },
        ],
      },
      audit: [
        {
          at: FIXTURE_NOW,
          entity: "harness",
          caller: HOSTILE,
          action: HOSTILE,
          target: HOSTILE,
          after: { note: HOSTILE },
        },
      ],
      status: { [HOSTILE]: HOSTILE },
      skills: {
        ...NO_SKILLS,
        skills: [
          {
            ...SKILL,
            name: HOSTILE,
            description: HOSTILE,
            repo: HOSTILE,
            path: HOSTILE,
            ref: HOSTILE,
            commit: HOSTILE,
          },
        ],
      },
      workspaces: {
        ...FIXTURE_WORKSPACES,
        rows: [
          {
            ...acme!,
            id: HOSTILE,
            title: HOSTILE,
            repo: HOSTILE,
            branch: HOSTILE,
            confirmName: HOSTILE,
            references: [HOSTILE],
            lastError: HOSTILE,
            planned: { action: "skip", why: HOSTILE },
            worktrees: [],
          },
        ],
      },
    });
    expect(page).not.toContain("<img");
    expect(page.match(/<script/g)).toHaveLength(1);
    expect(page).toContain(escapeHtml(HOSTILE));
    expect(page).toContain('id="settings-server"');
    expect(page).toContain("data-agent-elicitation-mode");
    const parsed = tagsOf(page);
    expect(balance(parsed)).toBe("balanced");
    expect(parsed.some((tag) => Object.keys(tag.attrs).some((name) => /^on/i.test(name)))).toBe(false);

    // When no Settings server row or Owner clients view is given, omit both the section and its nav link.
    const withoutSettings = renderPage({
      resolved: resolveHarness(EMPTY_HARNESS),
      csrf: "ok",
      mcp: [],
      audit: [],
      status: {},
    });
    expect(withoutSettings).not.toContain('href="#settings-server"');
    expect(withoutSettings).not.toContain('id="settings-server"');
  });

  it("writes every answer in the page script as text (never HTML) and parses as valid JS", () => {
    expect(() => new Script(SCRIPT)).not.toThrow();
    expect(SCRIPT).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
    expect(WORKSPACES_SCRIPT).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  });
});
