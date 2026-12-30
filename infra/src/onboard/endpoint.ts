// @effect-diagnostics nodeBuiltinImport:off globalFetch:off -- local CLI Model endpoint seeder, not a Worker.
import { parseArgs } from "node:util";
import { scrubSecrets, SPEC_APIS, type SpecApi } from "../../../apps/environment/scripts/lib/modelEndpointSpec.ts";
import {
  type OnboardIO,
  prodAdminRequest,
  promptLine,
  promptSecret,
  readProdCredentials,
  readTrimmedSecretFile,
  REPO_ROOT,
} from "./shared.ts";

export const ENDPOINT_PRESET_NAMES = ["anthropic", "openai", "google", "openrouter", "custom"] as const;
export type OnboardEndpointPresetName = (typeof ENDPOINT_PRESET_NAMES)[number];

const ENDPOINT_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
const RESERVED_ENDPOINT_IDS = new Set(["anthropic", "default", "cli-sign-in"]);

export interface OnboardEndpointPreset {
  readonly preset: OnboardEndpointPresetName;
  readonly id: string;
  readonly label: string;
  readonly api: SpecApi;
  readonly baseUrl: string;
  readonly defaultMatch?: RegExp | undefined;
  readonly preferredModels?: ReadonlyArray<string> | undefined;
}

export const ONBOARD_ENDPOINT_PRESETS: Readonly<Record<OnboardEndpointPresetName, OnboardEndpointPreset>> = {
  anthropic: {
    preset: "anthropic",
    id: "anthropic-api",
    label: "Anthropic",
    api: "anthropic-messages",
    baseUrl: "https://api.anthropic.com",
    defaultMatch: /^claude-/i,
  },
  openai: {
    preset: "openai",
    id: "openai",
    label: "OpenAI",
    api: "openai-responses",
    baseUrl: "https://api.openai.com/v1",
    defaultMatch: /^(?:gpt-|o[134])/i,
  },
  google: {
    preset: "google",
    id: "google",
    label: "Google Gemini",
    api: "google-generative-ai",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    defaultMatch: /^gemini-/i,
  },
  openrouter: {
    preset: "openrouter",
    id: "openrouter",
    label: "OpenRouter",
    api: "openai-completions",
    baseUrl: "https://openrouter.ai/api/v1",
    preferredModels: [
      "anthropic/claude-sonnet-4",
      "anthropic/claude-haiku-4.5",
      "openai/gpt-5",
      "openai/gpt-5-mini",
      "google/gemini-2.5-pro",
      "google/gemini-2.5-flash",
    ],
  },
  custom: {
    preset: "custom",
    id: "",
    label: "",
    api: "openai-completions",
    baseUrl: "",
  },
};

export interface EndpointDraft {
  readonly preset: OnboardEndpointPresetName;
  readonly id: string;
  readonly label: string;
  readonly api: SpecApi;
  readonly baseUrl: string;
  readonly auth: "api-key";
  readonly headers: Readonly<Record<string, string>>;
}

export interface SaveEndpointPayload {
  readonly op: "save";
  readonly endpoint: EndpointDraft & { readonly models: ReadonlyArray<string> };
  readonly apiKey: string;
}

export interface BuildEndpointDraftInput {
  readonly preset: string;
  readonly id?: string | undefined;
  readonly label?: string | undefined;
  readonly api?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
}

/** Validates and constructs an API-key endpoint draft from a preset and optional overrides. */
export const buildEndpointDraft = (input: BuildEndpointDraftInput): EndpointDraft => {
  const presetKey = input.preset.trim().toLowerCase();
  if (!(presetKey in ONBOARD_ENDPOINT_PRESETS)) {
    throw new Error(`Unknown endpoint preset "${input.preset}". Expected one of: ${ENDPOINT_PRESET_NAMES.join(", ")}.`);
  }
  const preset = ONBOARD_ENDPOINT_PRESETS[presetKey as OnboardEndpointPresetName];
  const id = (input.id?.trim() || preset.id).toLowerCase();
  if (!id || !ENDPOINT_ID_PATTERN.test(id)) {
    throw new Error(
      `Invalid endpoint id "${id || "(empty)"}": expected 1-32 lowercase letters, digits, or inner hyphens.`,
    );
  }
  if (RESERVED_ENDPOINT_IDS.has(id)) {
    throw new Error(
      `Endpoint id "${id}" is reserved (${[...RESERVED_ENDPOINT_IDS].join(", ")}). Use e.g. "anthropic-api".`,
    );
  }

  const api = (input.api?.trim() || preset.api) as SpecApi;
  if (!SPEC_APIS.includes(api)) {
    throw new Error(`Invalid endpoint api "${api}". Expected one of: ${SPEC_APIS.join(", ")}.`);
  }

  const baseUrl = (input.baseUrl?.trim() || preset.baseUrl).replace(/\/+$/, "");
  if (!baseUrl) {
    throw new Error(`Endpoint baseUrl is required for preset "${preset.preset}". Pass --base-url <url>.`);
  }
  try {
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error("protocol");
    }
  } catch {
    throw new Error(`Invalid endpoint baseUrl "${baseUrl}": expected an https:// or http:// URL.`);
  }

  const label = input.label?.trim() || preset.label || id;
  return {
    preset: preset.preset,
    id,
    label,
    api,
    baseUrl,
    auth: "api-key",
    headers: { ...input.headers },
  };
};

const MAX_DEFAULT_DISCOVERED_MODELS = 25;

/** Picks sensible default models from a discovered catalog without overwhelming the model picker. */
export const selectEndpointModels = (
  discoveredIds: ReadonlyArray<string>,
  preset: OnboardEndpointPresetName,
  options?: {
    readonly explicitModels?: ReadonlyArray<string> | undefined;
    readonly match?: string | undefined;
    readonly allModels?: boolean | undefined;
  },
): ReadonlyArray<string> => {
  if (options?.explicitModels && options.explicitModels.length > 0) {
    return [...new Set(options.explicitModels.map((m) => m.trim()).filter(Boolean))];
  }

  const unique = [...new Set(discoveredIds.map((m) => m.trim()).filter(Boolean))];
  if (unique.length === 0) return [];

  if (options?.match) {
    const regex = new RegExp(options.match);
    return unique.filter((id) => regex.test(id));
  }

  if (options?.allModels) return unique;

  const presetDef = ONBOARD_ENDPOINT_PRESETS[preset];
  if (presetDef.preferredModels && presetDef.preferredModels.length > 0) {
    const available = new Set(unique);
    const preferred = presetDef.preferredModels.filter((id) => available.has(id));
    if (preferred.length > 0) return preferred;
  }

  if (presetDef.defaultMatch) {
    const matched = unique.filter((id) => presetDef.defaultMatch!.test(id));
    if (matched.length > 0) return matched.slice(0, MAX_DEFAULT_DISCOVERED_MODELS);
  }

  return unique.slice(0, MAX_DEFAULT_DISCOVERED_MODELS);
};

/** Constructs the `POST /_t3flare/settings/api/endpoints` request body (never touches `dev.env`). */
export const buildSaveEndpointPayload = (
  draft: EndpointDraft,
  models: ReadonlyArray<string>,
  apiKey: string,
): SaveEndpointPayload => {
  const trimmedKey = apiKey.trim();
  if (!trimmedKey) throw new Error("API key must not be empty.");
  if (models.length === 0) throw new Error(`No models selected for endpoint "${draft.id}".`);
  return {
    op: "save",
    endpoint: {
      ...draft,
      models: [...models],
    },
    apiKey: trimmedKey,
  };
};

export interface EndpointResult {
  readonly ok: true;
  readonly outcome: "created" | "updated" | "kept";
  readonly host: string;
  readonly id: string;
  readonly label: string;
  readonly api: SpecApi;
  readonly baseUrl: string;
  readonly models: ReadonlyArray<string>;
}

export interface RunEndpointOptions {
  readonly preset?: string | undefined;
  readonly id?: string | undefined;
  readonly label?: string | undefined;
  readonly api?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly apiKeyFile?: string | undefined;
  readonly models?: ReadonlyArray<string> | undefined;
  readonly match?: string | undefined;
  readonly allModels?: boolean | undefined;
  readonly overwrite?: boolean | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly repoRoot?: string | undefined;
  readonly fetch?: typeof globalThis.fetch | undefined;
}

/**
 * Seeds an API-key Model endpoint directly into live `prod` via `POST /_t3flare/settings/api/endpoints`.
 * Never writes the API key to `dev.env` or GitHub secrets, and never echoes the key in output or errors.
 */
export const runEndpoint = async (io: OnboardIO, options: RunEndpointOptions = {}): Promise<EndpointResult> => {
  let preset = options.preset;
  if (!preset) {
    if (!io.isInteractive) {
      throw new Error(
        `Missing --preset. Pass --preset <${ENDPOINT_PRESET_NAMES.join("|")}> and --api-key-file <path>.`,
      );
    }
    preset = await promptLine(`Model provider preset (${ENDPOINT_PRESET_NAMES.join(", ")})`, "anthropic");
  }

  let id = options.id;
  let baseUrl = options.baseUrl;
  let label = options.label;
  let api = options.api;
  if (preset.trim().toLowerCase() === "custom" && io.isInteractive) {
    if (!id) id = await promptLine("Endpoint ID (lowercase slug, e.g. my-gateway)");
    if (!baseUrl) baseUrl = await promptLine("Endpoint base URL (e.g. https://api.example.com/v1)");
    if (!label) label = await promptLine("Display label", id);
    if (!api) api = await promptLine(`API protocol (${SPEC_APIS.join(", ")})`, "openai-completions");
  }

  const draft = buildEndpointDraft({
    preset,
    id,
    label,
    api,
    baseUrl,
    headers: options.headers,
  });

  const apiKey = options.apiKeyFile
    ? await readTrimmedSecretFile(options.apiKeyFile, `${draft.label} API key`)
    : io.isInteractive
      ? await promptSecret(`${draft.label} API key (hidden)`)
      : (() => {
          throw new Error("Missing --api-key-file <path> in non-interactive mode.");
        })();

  if (!apiKey.trim()) {
    throw new Error(`${draft.label} API key must not be empty.`);
  }

  const secrets = [apiKey, ...Object.values(draft.headers)];
  const scrub = (text: string) => scrubSecrets(text, secrets).trim().slice(0, 500);

  const creds = await readProdCredentials({ repoRoot: options.repoRoot ?? REPO_ROOT });
  const fetchImpl = options.fetch ?? fetch;

  // Check existing endpoints first for idempotency.
  const listed = await prodAdminRequest(creds, "GET", "/_t3flare/settings/api/endpoints", undefined, fetchImpl);
  if (
    listed.status !== 200 ||
    !Array.isArray((listed.json as { readonly endpoints?: unknown } | undefined)?.endpoints)
  ) {
    throw new Error(`Could not read existing Model endpoints from prod (HTTP ${listed.status}): ${scrub(listed.text)}`);
  }
  const existingEndpoints = (
    listed.json as {
      readonly endpoints: ReadonlyArray<{
        readonly id: string;
        readonly models?: ReadonlyArray<{ readonly id: string }>;
      }>;
    }
  ).endpoints;
  const existing = existingEndpoints.find((entry) => entry.id === draft.id);
  if (existing && !options.overwrite) {
    const keptModels = (existing.models ?? []).map((m) => m.id);
    if (!io.json) {
      io.info(
        `[ok] Model endpoint "${draft.id}" already exists on ${creds.host} (${keptModels.length} models). Pass --overwrite to update it.`,
      );
    }
    return {
      ok: true,
      outcome: "kept",
      host: creds.host,
      id: draft.id,
      label: draft.label,
      api: draft.api,
      baseUrl: draft.baseUrl,
      models: keptModels,
    };
  }

  let selectedModels: ReadonlyArray<string>;
  if (options.models && options.models.length > 0) {
    selectedModels = selectEndpointModels([], draft.preset, { explicitModels: options.models });
  } else {
    io.warn(`Discovering models from ${draft.label} (${draft.baseUrl})...`);
    const discovered = await prodAdminRequest(
      creds,
      "POST",
      "/_t3flare/settings/api/endpoints/discover",
      {
        endpoint: {
          id: draft.id,
          label: draft.label,
          api: draft.api,
          baseUrl: draft.baseUrl,
          auth: draft.auth,
          headers: draft.headers,
          models: [],
        },
        apiKey,
      },
      fetchImpl,
    );
    const discoverJson = discovered.json as
      | { readonly ok?: boolean; readonly models?: ReadonlyArray<{ readonly id: string }>; readonly error?: string }
      | undefined;
    if (discovered.status !== 200 || discoverJson?.ok !== true || !Array.isArray(discoverJson.models)) {
      const detail = typeof discoverJson?.error === "string" ? discoverJson.error : discovered.text;
      throw new Error(`Could not discover models for "${draft.id}" (HTTP ${discovered.status}): ${scrub(detail)}`);
    }
    selectedModels = selectEndpointModels(
      discoverJson.models.map((m) => m.id),
      draft.preset,
      { match: options.match, allModels: options.allModels },
    );
    if (selectedModels.length === 0) {
      throw new Error(
        `No models matched for "${draft.id}" (${discoverJson.models.length} discovered). Pass --models or adjust --match.`,
      );
    }
  }

  const payload = buildSaveEndpointPayload(draft, selectedModels, apiKey);
  const saved = await prodAdminRequest(creds, "POST", "/_t3flare/settings/api/endpoints", payload, fetchImpl);
  const savedJson = saved.json as
    | {
        readonly ok?: boolean;
        readonly endpoint?: { readonly id: string; readonly models?: ReadonlyArray<{ readonly id: string }> };
      }
    | undefined;
  if (saved.status !== 200 || savedJson?.ok !== true) {
    throw new Error(`prod rejected saving Model endpoint "${draft.id}" (HTTP ${saved.status}): ${scrub(saved.text)}`);
  }

  const finalModels = (savedJson.endpoint?.models ?? []).map((m) => m.id);
  const outcome = existing ? "updated" : "created";
  if (!io.json) {
    io.info(
      `[ok] Model endpoint "${draft.id}" ${outcome} on ${creds.host} with ${finalModels.length || selectedModels.length} models (sealed in Environment DO; not written to dev.env).`,
    );
  }

  return {
    ok: true,
    outcome,
    host: creds.host,
    id: draft.id,
    label: draft.label,
    api: draft.api,
    baseUrl: draft.baseUrl,
    models: finalModels.length > 0 ? finalModels : selectedModels,
  };
};

const parseHeaderFlags = (rawHeaders: ReadonlyArray<string>): Record<string, string> => {
  const headers: Record<string, string> = {};
  for (const entry of rawHeaders) {
    const idx = entry.indexOf(":");
    if (idx <= 0) {
      throw new Error(`Invalid --header "${entry}": expected "Name: Value".`);
    }
    headers[entry.slice(0, idx).trim()] = entry.slice(idx + 1).trim();
  }
  return headers;
};

export const runEndpointCommand = async (args: ReadonlyArray<string>, io: OnboardIO): Promise<number> => {
  const { values } = parseArgs({
    args: [...args],
    options: {
      preset: { type: "string" },
      id: { type: "string" },
      label: { type: "string" },
      api: { type: "string" },
      "base-url": { type: "string" },
      "api-key-file": { type: "string" },
      models: { type: "string" },
      match: { type: "string" },
      "all-models": { type: "boolean", default: false },
      overwrite: { type: "boolean", default: false },
      header: { type: "string", multiple: true },
    },
  });

  const models = values.models
    ? values.models
        .split(",")
        .map((m) => m.trim())
        .filter(Boolean)
    : undefined;

  const result = await runEndpoint(io, {
    preset: values.preset,
    id: values.id,
    label: values.label,
    api: values.api,
    baseUrl: values["base-url"],
    apiKeyFile: values["api-key-file"],
    models,
    match: values.match,
    allModels: values["all-models"],
    overwrite: values.overwrite,
    headers: values.header ? parseHeaderFlags(values.header) : undefined,
  });

  if (io.json) io.writeJson(result);
  return 0;
};
