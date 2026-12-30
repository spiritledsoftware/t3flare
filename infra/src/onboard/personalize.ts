// @effect-diagnostics nodeBuiltinImport:off globalFetch:off -- local CLI personalization & MCP snippet helper, not a Worker.
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import {
  buildMcpSnippets,
  type McpSnippets,
  type OnboardIO,
  prodAdminRequest,
  readProdCredentials,
  REPO_ROOT,
} from "./shared.ts";

export interface ExtensionToggle {
  readonly extension: string;
  readonly enabled: boolean;
}

export const parseExtensionToggle = (raw: string): ExtensionToggle => {
  const idx = raw.indexOf("=");
  if (idx <= 0) {
    throw new Error(`Invalid --extension "${raw}": expected "<id>=on" or "<id>=off".`);
  }
  const extension = raw.slice(0, idx).trim();
  const state = raw
    .slice(idx + 1)
    .trim()
    .toLowerCase();
  if (state === "on" || state === "true" || state === "1" || state === "enable") {
    return { extension, enabled: true };
  }
  if (state === "off" || state === "false" || state === "0" || state === "disable") {
    return { extension, enabled: false };
  }
  throw new Error(`Invalid --extension state "${state}" for "${extension}": expected on/off.`);
};

export interface PersonalizeResult {
  readonly ok: true;
  readonly host: string;
  readonly applied: {
    readonly environmentKeys: ReadonlyArray<string>;
    readonly extensions: ReadonlyArray<ExtensionToggle>;
    readonly skills: ReadonlyArray<{ readonly source: string; readonly installed: ReadonlyArray<string> }>;
    readonly rebuildTriggered: boolean;
  };
  readonly mcp: McpSnippets;
}

export interface RunPersonalizeOptions {
  readonly globalMiseConfig?: string | undefined;
  readonly imageSetup?: string | undefined;
  readonly extensions?: ReadonlyArray<ExtensionToggle> | undefined;
  readonly skills?: ReadonlyArray<string> | undefined;
  readonly rebuild?: boolean | undefined;
  readonly noRebuild?: boolean | undefined;
  readonly snippetsOnly?: boolean | undefined;
  readonly host?: string | undefined;
  readonly repoRoot?: string | undefined;
  readonly fetch?: typeof globalThis.fetch | undefined;
}

export const printMcpSnippets = (io: OnboardIO, mcp: McpSnippets): void => {
  if (io.json) return;
  io.info("");
  io.info(`t3flare-settings MCP URL: ${mcp.url}`);
  io.info("");
  io.info("Claude Code:");
  io.info(`  ${mcp.claudeCode}`);
  io.info("");
  io.info("Codex (~/.codex/config.toml):");
  for (const line of mcp.codexToml.split("\n")) io.info(`  ${line}`);
  io.info("");
  io.info("Cursor (mcp.json):");
  for (const line of mcp.cursorJson.split("\n")) io.info(`  ${line}`);
  io.info("");
  io.info("T3 Code (t3_mcp_server_update):");
  for (const line of mcp.t3Code.split("\n")) io.info(`  ${line}`);
};

export const runPersonalize = async (
  io: OnboardIO,
  options: RunPersonalizeOptions = {},
): Promise<PersonalizeResult> => {
  const fetchImpl = options.fetch ?? fetch;
  const hasMutations =
    options.globalMiseConfig !== undefined ||
    options.imageSetup !== undefined ||
    (options.extensions !== undefined && options.extensions.length > 0) ||
    (options.skills !== undefined && options.skills.length > 0) ||
    options.rebuild === true;

  if (options.snippetsOnly || !hasMutations) {
    let host = options.host;
    if (!host) {
      const creds = await readProdCredentials({ repoRoot: options.repoRoot ?? REPO_ROOT });
      host = creds.host;
    }
    const mcp = buildMcpSnippets(host);
    printMcpSnippets(io, mcp);
    return {
      ok: true,
      host,
      applied: { environmentKeys: [], extensions: [], skills: [], rebuildTriggered: false },
      mcp,
    };
  }

  const creds = await readProdCredentials({ repoRoot: options.repoRoot ?? REPO_ROOT });
  const appliedEnvKeys: string[] = [];
  const appliedExtensions: ExtensionToggle[] = [];
  const appliedSkills: Array<{ readonly source: string; readonly installed: ReadonlyArray<string> }> = [];

  // 1. Environment settings (`globalMiseConfig`, `imageSetup`)
  const envPatch: Record<string, string> = {};
  if (options.globalMiseConfig !== undefined) envPatch.globalMiseConfig = options.globalMiseConfig;
  if (options.imageSetup !== undefined) envPatch.imageSetup = options.imageSetup;

  if (Object.keys(envPatch).length > 0) {
    const res = await prodAdminRequest(
      creds,
      "POST",
      "/_t3flare/settings/api/environment",
      { settings: envPatch },
      fetchImpl,
    );
    if (res.status !== 200) {
      throw new Error(`POST /_t3flare/settings/api/environment failed (HTTP ${res.status}): ${res.text.slice(0, 300)}`);
    }
    appliedEnvKeys.push(...Object.keys(envPatch));
    io.warn(`[ok] Applied Environment settings: ${appliedEnvKeys.join(", ")}`);
  }

  // 2. Harness extensions
  for (const toggle of options.extensions ?? []) {
    const res = await prodAdminRequest(
      creds,
      "POST",
      "/_t3flare/settings/api/extensions",
      { extension: toggle.extension, enabled: toggle.enabled },
      fetchImpl,
    );
    if (res.status !== 200) {
      throw new Error(
        `POST /_t3flare/settings/api/extensions (${toggle.extension}) failed (HTTP ${res.status}): ${res.text.slice(0, 300)}`,
      );
    }
    appliedExtensions.push(toggle);
    io.warn(`[ok] Extension "${toggle.extension}" ${toggle.enabled ? "enabled" : "disabled"}`);
  }

  // 3. Environment skills (preview -> install)
  for (const source of options.skills ?? []) {
    const previewRes = await prodAdminRequest(
      creds,
      "POST",
      "/_t3flare/settings/api/skills/preview",
      { source },
      fetchImpl,
    );
    const preview = previewRes.json as
      | { readonly commit?: string; readonly skills?: ReadonlyArray<{ readonly name: string; readonly path: string }> }
      | undefined;
    if (previewRes.status !== 200 || !preview?.commit || !Array.isArray(preview.skills)) {
      throw new Error(
        `POST /_t3flare/settings/api/skills/preview (${source}) failed (HTTP ${previewRes.status}): ${previewRes.text.slice(0, 300)}`,
      );
    }
    const folders = preview.skills.map((s) => s.path);
    if (folders.length === 0) {
      io.warn(`[warn] No skills found in source "${source}".`);
      continue;
    }
    const installRes = await prodAdminRequest(
      creds,
      "POST",
      "/_t3flare/settings/api/skills/install",
      { source, commit: preview.commit, folders },
      fetchImpl,
    );
    if (installRes.status !== 200) {
      throw new Error(
        `POST /_t3flare/settings/api/skills/install (${source}) failed (HTTP ${installRes.status}): ${installRes.text.slice(0, 300)}`,
      );
    }
    const installPayload = installRes.json as
      | {
          readonly results?: ReadonlyArray<{
            readonly name?: string;
            readonly path?: string;
            readonly action?: string;
            readonly error?: string;
          }>;
        }
      | undefined;
    if (!Array.isArray(installPayload?.results)) {
      throw new Error(
        `POST /_t3flare/settings/api/skills/install (${source}) returned an invalid response: ${installRes.text.slice(0, 300)}`,
      );
    }
    const installedNames: string[] = [];
    const refusedEntries: string[] = [];
    for (const entry of installPayload.results) {
      const label = entry.name || entry.path || "(unknown)";
      if (entry.error !== undefined && entry.error !== "") {
        refusedEntries.push(`${label}: ${entry.error}`);
      } else {
        installedNames.push(label);
      }
    }
    if (installedNames.length > 0) {
      appliedSkills.push({ source, installed: installedNames });
      io.warn(`[ok] Installed skills from ${source}: ${installedNames.join(", ")}`);
    }
    if (refusedEntries.length > 0) {
      throw new Error(
        `POST /_t3flare/settings/api/skills/install (${source}) refused ${refusedEntries.length} skill(s): ${refusedEntries.join("; ")}`,
      );
    }
  }

  // 4. Trigger Base snapshot rebuild when requested or when Base inputs changed (unless --no-rebuild).
  let rebuildTriggered = false;
  if (!options.noRebuild && (options.rebuild === true || appliedEnvKeys.length > 0)) {
    const rebuildRes = await prodAdminRequest(creds, "POST", "/_t3flare/settings/api/base/rebuild", {}, fetchImpl);
    if (rebuildRes.status !== 200) {
      throw new Error(
        `POST /_t3flare/settings/api/base/rebuild failed (HTTP ${rebuildRes.status}): ${rebuildRes.text.slice(0, 300)}`,
      );
    }
    rebuildTriggered = true;
    io.warn("[ok] Triggered Base snapshot rebuild in the cloud.");
  }

  const mcp = buildMcpSnippets(creds.host);
  printMcpSnippets(io, mcp);

  return {
    ok: true,
    host: creds.host,
    applied: {
      environmentKeys: appliedEnvKeys,
      extensions: appliedExtensions,
      skills: appliedSkills,
      rebuildTriggered,
    },
    mcp,
  };
};

export const runPersonalizeCommand = async (args: ReadonlyArray<string>, io: OnboardIO): Promise<number> => {
  const { values } = parseArgs({
    args: [...args],
    options: {
      "global-mise": { type: "string" },
      "global-mise-file": { type: "string" },
      "image-setup": { type: "string" },
      "image-setup-file": { type: "string" },
      extension: { type: "string", multiple: true },
      skill: { type: "string", multiple: true },
      rebuild: { type: "boolean", default: false },
      "no-rebuild": { type: "boolean", default: false },
      "snippets-only": { type: "boolean", default: false },
      host: { type: "string" },
    },
  });

  const globalMiseConfig =
    values["global-mise-file"] !== undefined
      ? await readFile(values["global-mise-file"], "utf8")
      : values["global-mise"];
  const imageSetup =
    values["image-setup-file"] !== undefined
      ? await readFile(values["image-setup-file"], "utf8")
      : values["image-setup"];
  const extensions = (values.extension ?? []).map(parseExtensionToggle);

  const result = await runPersonalize(io, {
    globalMiseConfig,
    imageSetup,
    extensions,
    skills: values.skill,
    rebuild: values.rebuild,
    noRebuild: values["no-rebuild"],
    snippetsOnly: values["snippets-only"],
    host: values.host,
  });

  if (io.json) io.writeJson(result);
  return 0;
};
