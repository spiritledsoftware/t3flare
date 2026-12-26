// Claude Code's Model endpoints (SPI-1168) and direct CLI sign-in models (ADR-0051, SPI-1466):
// - On Model endpoints: the endpoints that speak Anthropic Messages, reached through the model relay (its one base URL
//   is the relay's model-routed URL, its models are the endpoints' slugs, and its background model is the text model
//   when one of these endpoints serves it).
// - On a Claude Code CLI sign-in: stock Claude Code's native models (resolved from t3's bundled catalog for the pinned
//   `claude` version), talking directly to Anthropic without the model relay.
// Both can coexist: when signed in directly, native Claude models appear first (with the default) and any Anthropic
// Messages Model endpoints remain selectable beside them. Pure.
import type { ServerProviderModel } from "@t3tools/contracts/server";
import {
  endpointSlug,
  isRetiredSlug,
  type ModelEndpoint,
  type ModelEndpoints,
  parseEndpointSlug,
  selectionSlug,
} from "@t3flare/models/endpoints";
import { endpointsOfApi } from "@t3flare/models/relay";
import { BUNDLED_CLAUDE_MODEL_CATALOG, resolveClaudeModelsForVersion } from "t3/src/provider/ClaudeModelCatalog.ts";

import { type ClaudeRelay, isClaudeRelayEndpointSlug } from "../../agents/acpProfiles.ts";
import { effectiveCliVersionNow } from "../../agents/bindings.ts";
import { relayPickerModels, relayTextModel } from "./relayModels.ts";

/** Label grouping Claude Code CLI sign-in models when Model endpoint models are also offered in the picker. */
export const CLAUDE_DIRECT_SUBPROVIDER = "Claude CLI sign-in";

export interface ClaudeModelOptions {
  readonly directSignedIn?: boolean;
  readonly version?: string;
}

/**
 * The endpoints Claude Code reaches through the model relay: those that speak Anthropic Messages and list a model
 * (its `availableModels` come from them; an endpoint with none adds nothing, and none with a model leaves Claude Code
 * with no endpoint, refused at its spawn).
 */
export const claudeEndpoints = (endpoints: ModelEndpoints | undefined): ReadonlyArray<ModelEndpoint> =>
  endpointsOfApi(endpoints, "anthropic-messages", "claude").filter((endpoint) => endpoint.models.length > 0);

/**
 * A model id's version within `family`: the numbers right after the family's word (`claude-opus-4-1-20250805` is 4.1,
 * `claude-opus-5-5` 5.5), else right before it (`claude-3-7-sonnet-20250219` is 3.7). A date (more than three digits)
 * is no part of it. Undefined: the id does not name the family.
 */
export const familyVersion = (id: string, family: string): ReadonlyArray<number> | undefined => {
  const words = id.toLowerCase().split(/[-_./:]/);
  const at = words.indexOf(family);
  if (at < 0) return undefined;
  const numbers = (from: ReadonlyArray<string>) => {
    const version: Array<number> = [];
    for (const word of from) {
      if (!/^\d{1,3}$/.test(word)) break;
      version.push(Number(word));
    }
    return version;
  };
  const after = numbers(words.slice(at + 1));
  return after.length > 0 ? after : numbers(words.slice(0, at).toReversed()).toReversed();
};

/** Positive when version `a` is newer than `b` (a missing part counts as 0: 4 is 4.0). */
const newer = (a: ReadonlyArray<number>, b: ReadonlyArray<number>): number => {
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const step = (a[index] ?? 0) - (b[index] ?? 0);
    if (step !== 0) return step;
  }
  return 0;
};

/**
 * The slug Claude Code's `opus` or `sonnet` alias resolves to: the family's newest model, as stock Claude Code's alias
 * is (ADR-0049's local parity). Among models of one version, the one pi-ai's catalog knows, then the owner's order.
 * Never the family's first listed: Commissary lists dated models first (`claude-opus-4-1-20250805`), which its
 * credentials refuse. A session opens on this alias's model (`claudeManagedSettings`'s `model`). No model of the family:
 * the first model listed (so the alias still names a slug the relay routes, never Claude Code's own id).
 */
const familyModelOf = (own: ReadonlyArray<ModelEndpoint>, family: "opus" | "sonnet"): string | undefined => {
  const slugs = own.flatMap((endpoint) =>
    endpoint.models.map((model) => ({ slug: endpointSlug(endpoint.id, model.id), id: model.id, known: model.known })),
  );
  let best: { readonly slug: string; readonly known: boolean; readonly version: ReadonlyArray<number> } | undefined;
  for (const entry of slugs) {
    const version = familyVersion(entry.id, family);
    if (version === undefined) continue;
    const step = best === undefined ? 1 : newer(version, best.version);
    if (step > 0 || (step === 0 && entry.known && best?.known !== true)) best = { ...entry, version };
  }
  return (best ?? slugs[0])?.slug;
};

/** Claude Code's relay configuration for the endpoints as stored now, or undefined when there is no such endpoint. */
export const claudeRelayOf = (
  endpoints: ModelEndpoints | undefined,
  textModel: string | undefined,
): ClaudeRelay | undefined => {
  const own = claudeEndpoints(endpoints);
  if (own.length === 0) return undefined;
  return {
    endpoints: own.map((endpoint) => endpoint.id),
    models: own.flatMap((endpoint) => endpoint.models.map((model) => endpointSlug(endpoint.id, model.id))),
    backgroundModel: relayTextModel(own, textModel),
    opusModel: familyModelOf(own, "opus"),
    sonnetModel: familyModelOf(own, "sonnet"),
  };
};

/**
 * Whether `slug` selects a model on one of the configured Anthropic Messages Model endpoints (as opposed to a direct
 * Claude Code CLI sign-in model).
 */
export const isClaudeRelayModel = (slug: string, endpoints: ModelEndpoints | undefined): boolean =>
  isClaudeRelayEndpointSlug(
    slug,
    claudeEndpoints(endpoints).map((endpoint) => endpoint.id),
  );

/**
 * Stock Claude Code's native models for a direct CLI sign-in (resolved from t3's bundled Claude model catalog for the
 * effective `claude` binary version). When `subProvider` is provided, groups them beside Model endpoint models.
 */
export const claudeDirectModels = (
  version: string = effectiveCliVersionNow("claude"),
  subProvider?: string,
): ReadonlyArray<ServerProviderModel> => {
  const models = resolveClaudeModelsForVersion(BUNDLED_CLAUDE_MODEL_CATALOG, version);
  const hasDefault = models.some((model) => model.isDefault === true);
  return models.map((model, index) => ({
    ...model,
    ...(subProvider === undefined ? {} : { subProvider }),
    ...(!hasDefault && index === 0 ? { isDefault: true } : {}),
  }));
};

export const isClaudeVersionedModel = (slug: string, version: string = effectiveCliVersionNow("claude")): boolean =>
  slug.startsWith("claude-") &&
  resolveClaudeModelsForVersion(BUNDLED_CLAUDE_MODEL_CATALOG, version).some((model) => model.slug === slug);

/**
 * Claude Code's model list:
 * - with a direct CLI sign-in: native Claude models first (defaulting to stock Claude's default), followed by any
 *   Anthropic Messages Model endpoints' models (grouped by endpoint);
 * - without a CLI sign-in: the Anthropic Messages endpoints' models by slug (empty without one: needs setup).
 */
export const claudeModelsOf = (
  endpoints: ModelEndpoints | undefined,
  options: ClaudeModelOptions = {},
): ReadonlyArray<ServerProviderModel> => {
  const relay = relayPickerModels(claudeEndpoints(endpoints));
  if (options.directSignedIn !== true) return relay;
  const direct = claudeDirectModels(options.version, relay.length > 0 ? CLAUDE_DIRECT_SUBPROVIDER : undefined);
  return [...direct, ...relay.map(({ isDefault: _drop, ...model }) => model)];
};

/**
 * The model as Claude Code names it:
 * - an Anthropic Messages Model endpoint model stays its `<endpointId>/<modelId>` slug (routed via Model relay);
 * - with a direct CLI sign-in: bare native slugs (`claude-opus-5-5`, `default`, `opus`, …) pass directly to Claude
 *   Code, and retired `anthropic/<id>` slugs fall back to the default direct model;
 * - without a CLI sign-in: retired slugs (`isRetiredSlug`) fall back to the first relay endpoint model.
 * Any unknown endpoint slug (a deleted endpoint) stays as-is so t3's adapter refuses it before any request.
 */
export const claudeModelId = (
  slug: string,
  endpoints: ModelEndpoints | undefined,
  options: ClaudeModelOptions = {},
): string => {
  if (isClaudeRelayModel(slug, endpoints)) return slug;
  if (options.directSignedIn === true) {
    if (slug === "default" || parseEndpointSlug(slug) === undefined) return slug;
    if (isRetiredSlug(slug)) {
      const direct = claudeDirectModels(options.version);
      return direct.find((model) => model.isDefault)?.slug ?? direct[0]?.slug ?? "default";
    }
    return slug;
  }
  return selectionSlug(slug, relayPickerModels(claudeEndpoints(endpoints))[0]?.slug);
};
