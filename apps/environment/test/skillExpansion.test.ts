// @effect-diagnostics nodeBuiltinImport:off
// Skill mention / slash expansion boundary and upstream pins against t3's inlineSkills and ChatComposer (U64).
import * as NodeFs from "node:fs";

import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";
import { matchInlineSkills } from "@t3tools/shared/inlineSkills";
import { isMentionable, type PromptTemplate, SKILL_TOKEN_REGEX, type Skill } from "@t3flare/skills";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";

import { normalise } from "../scripts/lib/upstreamFingerprint.ts";
import { type AttachmentReader, PI_DURABLE_PROMPT_BYTES, turnPrompt } from "../src/provider/attachments.ts";
import { CLAUDE_SKILL_NOTE, claudeSkillText } from "../src/provider/cli/claudeSkills.ts";
import type { MessageSkills } from "../src/provider/skills.ts";

const SKILLS = "/workspace/repo/.agents/skills";
const skill = (name: string): Skill => ({
  name,
  description: `${name} things`,
  filePath: `${SKILLS}/${name}/SKILL.md`,
  disableModelInvocation: false,
});
const files: Record<string, string> = {
  [`${SKILLS}/fruit-code/SKILL.md`]:
    "---\nname: fruit-code\ndescription: The fruit code.\n---\n\nRead reference/code.md for the code.\n",
  [`${SKILLS}/veg/SKILL.md`]: "---\nname: veg\ndescription: Veg.\n---\nEat greens.",
  "/workspace/repo/.pi/prompts/echo.md": "---\ndescription: Echo\n---\nReply with exactly: ECHO $1 ${2:-none}",
};
const templates: ReadonlyArray<PromptTemplate> = [
  { name: "echo", description: "Echo", filePath: "/workspace/repo/.pi/prompts/echo.md" },
];
const fruitBlock = `<skill name="fruit-code" location="${SKILLS}/fruit-code/SKILL.md">\nReferences are relative to ${SKILLS}/fruit-code.\n\nRead reference/code.md for the code.\n</skill>`;
const vegBlock = `<skill name="veg" location="${SKILLS}/veg/SKILL.md">\nReferences are relative to ${SKILLS}/veg.\n\nEat greens.\n</skill>`;

const thread = (): MessageSkills => ({
  load: () =>
    Effect.succeed({
      skills: [skill("fruit-code"), skill("veg")],
      templates,
      read: (path: string) => Effect.succeed(files[path] ?? null),
    }),
});
const noFiles: AttachmentReader = { bytes: () => Effect.succeed(null), extractedText: () => Effect.succeed(null) };
const expand = (text: string) =>
  Effect.runPromise(
    turnPrompt(
      { text, attachments: [] },
      { acceptsImages: true, reader: noFiles, budgetBytes: PI_DURABLE_PROMPT_BYTES, skills: thread() },
    ),
  ).then((prompt) => prompt.text);

describe("Skill mentions and slash commands", () => {
  it("embeds unique $name mentions, expands leading /skill: and /template, and ignores URLs and inline code spans", async () => {
    expect(await expand("$fruit-code then $veg and $fruit-code again")).toBe(
      `$fruit-code then $veg and $fruit-code again\n\n${fruitBlock}\n\n${vegBlock}`,
    );
    for (const text of [
      "say $nope",
      "see https://example.com/?q=$fruit-code",
      "type `$fruit-code` to pick it",
      "type ` $fruit-code ` here",
      "run /echo a",
    ]) {
      expect(await expand(text)).toBe(text);
    }
    expect(await expand("/skill:fruit-code tell me the code")).toBe(`${fruitBlock}\n\ntell me the code`);
    expect(await expand(`/echo "a b" c`)).toBe("Reply with exactly: ECHO a b c");
    expect(
      claudeSkillText("$fruit-code, then $veg", [
        { name: "fruit-code", path: `${SKILLS}/fruit-code/SKILL.md` },
        { name: "veg", path: `${SKILLS}/veg/SKILL.md` },
      ]),
    ).toBe(`/fruit-code , then /veg ${CLAUDE_SKILL_NOTE}${SKILLS}/veg/SKILL.md]`);
  });
});

describe("upstream pins (U64)", () => {
  it("discovery's isMentionable agrees with matchInlineSkills on which names t3 can mention", () => {
    const names = [
      "_private",
      "-x",
      ":ns",
      "5k",
      "2e5",
      "123",
      "fruit-code",
      "ns:tool_1",
      "a",
      "x9",
      "A-b_c:d",
      "5kiwi",
      "e5",
      "ns:",
      "ns::bad",
      "a".repeat(64),
    ];
    for (const name of names) {
      expect(isMentionable(name), name).toBe([...matchInlineSkills(`$${name}`, [{ name }])].length === 1);
    }
  });

  it("discovery's copy of t3's mention token is still t3's (composerInlineTokens.ts / inlineSkills.ts)", () => {
    const source = NodeFs.readFileSync(
      new URL("../../../t3code/packages/shared/src/inlineSkills.ts", import.meta.url),
      "utf8",
    );
    expect(source, "t3's inlineSkills.ts stopped using SKILL_MENTION_PATTERN; re-read U64").toContain(
      "text.matchAll(SKILL_MENTION_PATTERN)",
    );
    expect({ source: SKILL_TOKEN_REGEX.source, flags: SKILL_TOKEN_REGEX.flags }).toEqual({
      source: SKILL_MENTION_PATTERN.source,
      flags: SKILL_MENTION_PATTERN.flags,
    });
  });

  it("t3's composer inserts `$<name> ` for a picked skill (ChatComposer.tsx)", () => {
    const source = NodeFs.readFileSync(
      new URL("../../../t3code/apps/web/src/components/chat/ChatComposer.tsx", import.meta.url),
      "utf8",
    );
    const normalised = normalise(source);
    const start = normalised.indexOf(normalise('if (item.type === "skill") {'));
    expect(start, "t3's composer dropped the skill pick branch; re-read U64").toBeGreaterThan(-1);
    const nextBranch = normalised.indexOf(normalise('if (item.type === "pull-request") {'), start);
    expect(nextBranch, "t3's composer moved the branch after skill pick; re-read U64").toBeGreaterThan(start);
    const skillBranch = normalised.slice(start, nextBranch);
    expect(skillBranch, "t3's composer changed what it inserts for a skill; re-read U64").toContain(
      normalise("const replacement = `$${item.skill.name} `;"),
    );
    expect(source).toContain("`$${item.skill.name} `");
  });
});
