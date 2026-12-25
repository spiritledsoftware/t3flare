// The Settings server's tools (ADR-0035, plan §3 "The tools"): static definitions, the same for every caller and both
// doors, so the list changes only with a deploy. Input schemas are generated from the registry (extension ids, setting
// names and their limits, sizes, Exposures); server and skill names are validated at call time. Every tool's class is
// fixed: reads are `read`, writes are `write` (plan D7), and `readOnlyHint` says so.
//
// `resume` (plan D12) is not among them: it is `RESUME_TOOL`, the Owner-client endpoint's alone in `model` (M5b,
// SPI-1201), never the in-process server's.
import {
  BUILTIN_TOOLS,
  ENVIRONMENT_SETTINGS,
  type EnvironmentFieldSchema,
  EXPOSURES,
  EXTENSIONS,
  MAX_ENV_STRING_BYTES,
  MAX_SETUP_BYTES,
  MAX_VARIABLES_BYTES,
  OFFERED_PRESETS,
  type ToolClass,
} from "@t3flare/harness-registry";
import { SKILL_AGENTS } from "@t3flare/skills";

export interface SettingsTool {
  readonly name: string;
  readonly class: ToolClass;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

/** What the server covers, said the same to both doors (plan D17). */
const SETTINGS_SCOPE =
  "t3flare's own settings: the Harness settings (Pi Durable's extensions and tools), the Environment settings (Container size, idle time, budget, how long open Terminals hold the Container and how many may run, the CLI agents' processes per Workspace, the Turn limit, Park after, the settings read wait, how long a clone or a checkpoint may run, Variables, Global mise config, whether Terminals and CLI agents read the Owner's dotfiles, how long usage records and pi sessions are kept, the Grace) and the Environment skills; and the Workspaces, which list_workspaces reads and purge_workspace asks to purge (their files only: a Workspace held by a live or archived project, an unsettled thread, an open run, or an open Terminal is refused — settled threads do not hold a Workspace — and deleting a project or thread stays t3's). These are not t3's preferences (t3_environment_preferences_update) or third-party MCP servers (t3_mcp_server_update). Read tools run.";

/** What both doors say of a Purge (ADR-0044 §5). */
const PURGE_NOTE =
  "A Purge (purge_workspace) names no revision and always waits for the owner's answer, in every mode.";

/** How agents should supply secret values on `change_environment` and `change_extension` (issue #363). */
const SECRET_REF_NOTE =
  "For secret Variables (secret: true) or secret Extension settings, collect the value from the owner with T3 Code's request_secret tool and pass { secretRef, prefix? } rather than asking for raw secrets in chat.";

/**
 * Instructions for callers of the Settings Streamable HTTP MCP endpoint (`/_t3flare/mcp` and `/mcp/up/settings`).
 */
export const settingsOwnerInstructions = (): string =>
  `${SETTINGS_SCOPE} Every settings write names the expectedRevision it read (Harness, Environment, and Environment skills each keep an independent revision). ${PURGE_NOTE} ${SECRET_REF_NOTE} A change that narrows what agents have or can do applies at once in every mode outside plan (and for Owner clients); one that widens it waits for the owner's approval in the configured elicitation mode. Disjoint pending changes can wait concurrently and rebase cleanly on approval. If a write overlaps one of your open pending changes, offer the owner to cancel the pending change with cancel_change or replace it by retrying with replacePending. Do not repeat a declined change against the same settings; once they have moved, it may be asked again.`;

/**
 * What a caller is told besides, by its Elicitation mode (plan D12): the mode the owner set on the
 * Settings page, or the URL's `?elicitation_mode=` override (so the text does not say which).
 */
export const OWNER_MODE_INSTRUCTIONS = {
  browser:
    " In browser elicitation mode, asked changes wait on the Change page: open the link the result or question gives, and do not repeat the call; read the settings to see whether it applied.",
  native: " In native elicitation mode, asked changes are requested as a form in your client, and Accept applies them.",
  model:
    " In model elicitation mode, asked changes answer approval-required with a requestId: ask the user in chat and show them the proposed change, then call resume with the requestId and their answer.",
} as const;

const ASKED_NOTE =
  "Changes that widen what agents have or can do (the Change tier `asked`) wait for the owner's approval before they apply; turning things down is `free`.";

const expectedRevision = (entity: string, reader = "get_settings") => ({
  type: "integer",
  minimum: 0,
  description: `The ${entity} revision you read (${reader} or a write's result); a moved one is refused with the current revision.`,
});

/** JSON Schema for a one-use T3 Code `secretRef` value (with optional `prefix` prepended server-side). */
const SECRET_REF_SCHEMA = {
  type: "object",
  required: ["secretRef"],
  properties: {
    secretRef: {
      type: "string",
      pattern: "^secret-ref:[0-9a-f]{32}$",
      description: "A one-use secretRef returned by T3 Code's request_secret tool.",
    },
    prefix: {
      type: "string",
      description: "Optional prefix prepended to the resolved secret value (for example, 'Bearer ').",
    },
  },
  additionalProperties: false,
} as const;

const replacePending = {
  type: "array",
  items: { type: "string" },
  description:
    "Optional open pending change id(s) of yours (chg_…) to atomically withdraw and replace when this write overlaps them.",
};

const SKILL_AGENTS_SCHEMA = {
  anyOf: [
    { type: "string", const: "all" },
    {
      type: "array",
      minItems: 1,
      uniqueItems: true,
      items: { type: "string", enum: [...SKILL_AGENTS] },
    },
  ],
  description: `Agent scope: "all" (every agent, including future ones) or a non-empty array of ${SKILL_AGENTS.join(", ")}. To turn a skill off for every agent, use op "disable" instead of an empty array.`,
} as const;

/** One setting's schema as JSON Schema. */
const fieldJson = (schema: EnvironmentFieldSchema): Record<string, unknown> => {
  switch (schema.type) {
    case "boolean":
      return { type: "boolean" };
    case "integer":
      return schema.maximum === undefined
        ? { type: "integer", minimum: schema.minimum }
        : { type: "integer", minimum: schema.minimum, maximum: schema.maximum };
    case "number":
      return { type: schema.whole === true ? "integer" : "number", minimum: schema.minimum };
    case "enum":
      return schema.integers === undefined
        ? { type: "string", enum: [...schema.values] }
        : {
            type: "string",
            pattern: `^(${schema.values.map((value) => value.replace(/[^A-Za-z0-9]/g, "\\$&")).join("|")}|[1-9][0-9]*)$`,
            description: `One of ${schema.values.join(", ")}, or a whole number of at least ${schema.integers.minimum}, in digits.`,
          };
    case "text": {
      const text =
        schema.maxLength === undefined ? { type: "string" } : { type: "string", maxLength: schema.maxLength };
      return schema.secret === true ? { anyOf: [text, SECRET_REF_SCHEMA] } : text;
    }
    case "file":
      return { type: "string", description: `At most ${schema.maxBytes} bytes of UTF-8.` };
    case "ports":
      return {
        type: "array",
        minItems: schema.off === true ? 0 : 1,
        maxItems: schema.maxCount,
        uniqueItems: true,
        items: {
          type: "integer",
          minimum: 1,
          maximum: 65_535,
          not: { enum: Object.keys(schema.reserved).map(Number) },
        },
        ...(schema.off === true ? { description: `None: ${schema.offLabel ?? "off"}.` } : {}),
      };
    case "variables":
      return {
        type: "array",
        items: {
          type: "object",
          properties: {
            name: { type: "string", description: "A name a shell can export." },
            value: {
              anyOf: [{ type: "string" }, SECRET_REF_SCHEMA],
              description:
                "The value: text, or for a secret variable (secret: true), { secretRef, prefix? } from request_secret. A secret's read back as empty, with valueRedacted.",
            },
            secret: { type: "boolean", description: "Whether the value is secret: stored sealed, never read back." },
            valueRedacted: {
              type: "boolean",
              description: "On a secret: true keeps the value stored under its name, as the read gave it.",
            },
          },
          required: ["name"],
        },
        description: `The whole set of Variables, each { name, value, secret }. For a secret variable (secret: true), pass { secretRef, prefix? } from request_secret (preferred for agents) or a direct string value. A secret read back has valueRedacted: true; send it so to keep its value, or a new value to replace it. Turning Secret off needs the value given again. Anything run in a Workspace can read every Variable, a secret's value included. Each NAME=value is at most ${MAX_ENV_STRING_BYTES} bytes of UTF-8, and all of them together at most ${MAX_VARIABLES_BYTES}.`,
      };
  }
};

/** The changeable extensions (a locked one, or one with no switch and no settings, cannot be changed by anyone). */
const CHANGEABLE = EXTENSIONS.filter(
  (entry) =>
    entry.locked === undefined &&
    ((entry.default !== "always" && entry.tools === undefined) || Object.keys(entry.settings).length > 0),
);

const extensionSettings = (): string =>
  CHANGEABLE.filter((entry) => Object.keys(entry.settings).length > 0)
    .map((entry) => `${entry.id}: ${Object.keys(entry.settings).join(", ")}`)
    .join("; ");

const settingNames = [...new Set(CHANGEABLE.flatMap((entry) => Object.keys(entry.settings)))].sort();

export const SETTINGS_TOOLS: ReadonlyArray<SettingsTool> = [
  {
    name: "get_settings",
    class: "read",
    description:
      "Reads the Harness settings (entity harness: each Pi Durable extension's switch and settings, plus the Settings server's elicitation mode and limits) or the Environment settings (entity environment: Container size, idle time, budget, the Terminals' holds terminalBusyHoldMinutes and terminalPromptHoldMinutes, the Turn limit turnLimitMinutes, Park after parkAfterMinutes (how long a CLI agent's card waits before its turn parks), the clone and checkpoint time limits cloneMinutes and checkpointMinutes, Variables, Global mise config, the dotfiles toggles terminalsReadBashrc and agentsReadDotfiles, how long history is kept usageRetentionDays and piSessionRetentionDays (Pi's and Claude Code's sessions), textGenerationSeconds, idleAfterSeconds, prWatchWakeMinutes, the Repo skills listed repoSkillsListed, the Grace graceDays (0 is never), with the running Containers and costs): the revision, every setting resolved, its limits, its Change tier rule, and its disclosure: where the Settings page shows it (visible, contextual with what shows it, or advanced) as the place to point the Owner to.",
    inputSchema: {
      type: "object",
      required: ["entity"],
      properties: { entity: { type: "string", enum: ["harness", "environment"] } },
      additionalProperties: false,
    },
  },
  {
    name: "list_skills",
    class: "read",
    description:
      "Lists the Environment skills (including each skill's agents scope) with the Environment skills revision (independent of Environment settings). Name a skill to read its SKILL.md, agents scope, and its files.",
    inputSchema: { type: "object", properties: { name: { type: "string" } }, additionalProperties: false },
  },
  {
    name: "list_workspaces",
    class: "read",
    description:
      "Lists every Workspace (a project's, with its Worktree Workspaces under it): its status, what in t3 references it, when the Sweep would purge it and what it would do, and the Grace (purging on or off, its days). Settled threads do not hold a Workspace reference (an open run or Terminal still does). Each id is what purge_workspace takes.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "get_status",
    class: "read",
    description:
      "The Settings page's Status (which revisions Sessions and Workspaces took, skills, the Base snapshot, CLI overrides), the Base snapshot's record (baseSnapshot: its state, a failed build's output), the last Test base build's (testBaseBuild), read-only CLI floor vs. active CLI overrides (cliOverrides), the Settings server's access switch, and this caller's open changes.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "read_audit",
    class: "read",
    description:
      "Reads the settings' audit log, newest first: 20 entries by default, as many as `limit` asks; pass the answer's `before` to page.",
    inputSchema: {
      type: "object",
      properties: { limit: { type: "integer", minimum: 1 }, before: { type: "integer", minimum: 0 } },
      additionalProperties: false,
    },
  },
  {
    name: "preview_skills",
    class: "read",
    description:
      "Previews the skills at a GitHub source (owner/repo, a tree URL, or owner/repo/path@ref): the candidates at the resolved commit, with digests. Installs nothing.",
    inputSchema: {
      type: "object",
      required: ["source"],
      properties: { source: { type: "string" } },
      additionalProperties: false,
    },
  },
  {
    name: "check_skill_updates",
    class: "read",
    description:
      "Checks the kept Environment skills (all, or those named) against their source: per skill, current or the commit to update to.",
    inputSchema: {
      type: "object",
      properties: { names: { type: "array", items: { type: "string" } } },
      additionalProperties: false,
    },
  },
  {
    name: "change_extension",
    class: "write",
    description: `Changes one Pi Durable extension's switch or some of its settings (the Harness settings); an extension with tools has no switch: change_tools hides or offers its tools. Secret extension settings accept { secretRef, prefix? } from request_secret (preferred for agents) or a direct string value. Settings by extension: ${extensionSettings()}. Applies at each thread's next turn. ${ASKED_NOTE}`,
    inputSchema: {
      type: "object",
      required: ["expectedRevision", "extension"],
      properties: {
        expectedRevision: expectedRevision("Harness"),
        extension: { type: "string", enum: CHANGEABLE.map((entry) => entry.id) },
        enabled: { type: "boolean" },
        settings: {
          type: "object",
          propertyNames: { enum: settingNames },
          description:
            "Some of the extension's settings, by name; get_settings lists each one's limits. Secret extension settings accept { secretRef, prefix? } from request_secret or a direct string value.",
        },
        replacePending,
      },
      additionalProperties: false,
    },
  },
  {
    name: "change_tools",
    class: "write",
    description: `Sets tools' Exposures (the Harness settings): direct (in every request), deferred (loaded by tool_search), codemode (code mode's scripts only) or hidden; null returns a tool to its default. tools: built-in tools by name (${BUILTIN_TOOLS.map((tool) => tool.name).join(", ")}; codemode and tool_search are direct or hidden). t3: t3's own tools, exposure for those without their own and tools by t3's name (t3_thread_wait and t3_background_wait are never codemode). preset (core, codemode-only, everything) sets every tool that is not hidden first, t3's and the Settings server's included (core defers the Settings server's; code-mode-only tools are left). An extension runs while any of its tools is not hidden. Applies at each thread's next turn. ${ASKED_NOTE}`,
    inputSchema: {
      type: "object",
      required: ["expectedRevision"],
      properties: {
        expectedRevision: expectedRevision("Harness"),
        preset: { type: "string", enum: Object.keys(OFFERED_PRESETS) },
        tools: {
          type: "object",
          additionalProperties: { anyOf: [{ type: "string", enum: [...EXPOSURES] }, { type: "null" }] },
        },
        t3: {
          type: "object",
          properties: {
            exposure: { type: "string", enum: [...EXPOSURES] },
            tools: {
              type: "object",
              additionalProperties: { anyOf: [{ type: "string", enum: [...EXPOSURES] }, { type: "null" }] },
            },
          },
          additionalProperties: false,
        },
        replacePending,
      },
      additionalProperties: false,
    },
  },
  {
    name: "change_environment",
    class: "write",
    description: `Changes some of the Environment settings. The Container settings apply when each Workspace's Container next starts, not in one running now (terminalsReadBashrc and the Terminals' holds too); agentsReadDotfiles applies at each CLI agent's next start; turnLimitMinutes at each thread's next turn (a running turn keeps the limit it started with); parkAfterMinutes at each CLI agent's next start (a running one keeps the value it started with); cloneMinutes at the next clone or worktree checkout and checkpointMinutes at the next checkpoint, worktree bundle or carry (one already running keeps its limit); usageRetentionDays at the next prune of the usage records (it runs as usage is recorded, at most once an hour) and to usage recorded from then on, piSessionRetentionDays at each Pi or Claude Code start; textGenerationSeconds at the next text generation; idleAfterSeconds at the next idle check, prWatchWakeMinutes at the next sleep; repoSkillsListed at each Workspace's next Container start; the Grace (graceDays, 0 is never) applies at the next Sweep. ${ASKED_NOTE}`,
    inputSchema: {
      type: "object",
      required: ["expectedRevision", "settings"],
      properties: {
        expectedRevision: expectedRevision("Environment"),
        settings: {
          type: "object",
          properties: Object.fromEntries(
            Object.entries(ENVIRONMENT_SETTINGS).map(([key, entry]) => [
              key,
              fieldJson(entry.schema as EnvironmentFieldSchema),
            ]),
          ),
          additionalProperties: false,
        },
        replacePending,
      },
      additionalProperties: false,
    },
  },
  {
    name: "change_skills",
    class: "write",
    description: `Changes the Environment skills (using their own revision from list_skills, independent of Environment settings): op install (source, the previewed 40-hex commit, folders, optional agents defaulting to "all"), update (name, commit from check_skill_updates), set_agents (name or names, agents: "all" or a non-empty array of ${SKILL_AGENTS.join(", ")}; narrowing is free, widening is asked), enable, disable or remove (name or names). Passing names (mutually exclusive with name) applies the operation to every named skill atomically under one expectedRevision and revision bump. ${ASKED_NOTE}`,
    inputSchema: {
      type: "object",
      required: ["expectedRevision", "op"],
      properties: {
        expectedRevision: expectedRevision("Environment skills", "list_skills"),
        op: { type: "string", enum: ["install", "update", "set_agents", "enable", "disable", "remove"] },
        source: { type: "string" },
        commit: { type: "string", pattern: "^[0-9a-f]{40}$" },
        folders: { type: "array", items: { type: "string" } },
        name: { type: "string" },
        names: {
          type: "array",
          minItems: 1,
          uniqueItems: true,
          items: { type: "string" },
          description:
            "Batch of Environment skill names for op set_agents, enable, disable, or remove (mutually exclusive with name; applied atomically under one expectedRevision).",
        },
        agents: SKILL_AGENTS_SCHEMA,
        replacePending,
      },
      additionalProperties: false,
    },
  },
  {
    name: "cancel_change",
    class: "write",
    description:
      "Withdraws an open pending settings change of yours (for example, to resolve an overlap conflict before submitting a new change). Pass requestId (or changeId).",
    inputSchema: {
      type: "object",
      properties: {
        requestId: { type: "string", description: "The pending change's id (chg_…)." },
        changeId: { type: "string", description: "Alias for requestId (chg_…)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "rebuild_base",
    class: "write",
    description:
      "Asks the Builder to build the Base snapshot again from the saved Environment settings (the Image setup, the Global mise config, the Variables), as the Settings page's Rebuild does. Free; a build under way goes on. get_status shows its state as baseSnapshot. A change to those settings, and each deploy, builds a new one on its own.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "test_base_build",
    class: "write",
    description:
      "Tests a proposed Image setup before you ask to save it: the test Builder runs this text in place of the saved one, with the saved Global mise config, Variables (secret ones included) and limits, exactly as a Base build would, and proves a start from its snapshot. Free; nothing is saved, its snapshot is never used, and a new test cancels one under way. It takes minutes: get_status shows its result as testBaseBuild (state, exit code, the end of its output with secret values blanked, size and time), kept until the next test.",
    inputSchema: {
      type: "object",
      required: ["imageSetup"],
      properties: {
        imageSetup: {
          type: "string",
          description: `The whole proposed Image setup: a bash script of at most ${MAX_SETUP_BYTES} bytes of UTF-8.`,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "purge_workspace",
    class: "write",
    description:
      "Asks the owner to purge one Workspace now: its files (including any unpushed commits), its Container, and its deleted threads' Sessions, for good; a project's Workspace takes its Worktree Workspaces with it. Refused when anything in t3 references it or one of its worktrees (a live or archived project, an unsettled thread, an open run, or an open Terminal): delete the project, or settle or delete the thread, in t3 first. It never deletes the t3 project. Always asked, in every mode, with no expectedRevision; the references are read again when the owner answers.",
    inputSchema: {
      type: "object",
      required: ["workspace"],
      properties: { workspace: { type: "string", description: "The Workspace's id, as list_workspaces names it." } },
      additionalProperties: false,
    },
  },
];

export const settingsToolOf = (name: string): SettingsTool | undefined =>
  SETTINGS_TOOLS.find((tool) => tool.name === name);

/**
 * `resume` (plan D12's `model`): Executor's shape, a `requestId` and a `response` with its `action`, so that
 * `isPausingServer` is true of a tool list that includes it. A write: it applies the change it accepts.
 */
export const RESUME_TOOL: SettingsTool = {
  name: "resume",
  class: "write",
  description:
    "Answers a change that waits for approval (a write's approval-required result): requestId from that result, and response.action accept (applies it; pass response.content.applyOver: true if the owner confirms applying over an out-of-band conflict), decline (refuses it; do not ask again) or cancel (withdraws it). Call it only with the owner's answer.",
  inputSchema: {
    type: "object",
    required: ["requestId", "response"],
    properties: {
      requestId: { type: "string" },
      response: {
        type: "object",
        required: ["action"],
        properties: {
          action: { enum: ["accept", "decline", "cancel"] },
          content: {
            type: "object",
            properties: {
              applyOver: { type: "boolean" },
            },
          },
        },
      },
    },
  },
};

/** A tool as an MCP definition: its name, description, input schema, and `readOnlyHint` from its class. */
export const toolDefinition = (tool: SettingsTool) => ({
  name: tool.name,
  description: tool.description,
  inputSchema: tool.inputSchema,
  annotations: { readOnlyHint: tool.class === "read" },
});
