// OpenCode's Model endpoints (SPI-1169) and native OpenCode Console & Go sign-in models (Option B2b):
// - On Model endpoints: the endpoints whose API OpenCode speaks (Anthropic Messages, OpenAI Responses, OpenAI-compatible
//   Completions) and that list a model, reached through the model relay (one OpenCode provider per endpoint).
// - On OpenCode Console OAuth sign-in: enabled `opencode/*` and `opencode-go/*` models (probed via Auth runner and
//   cached secret-free in DO KV), running directly to OpenCode with the per-process Console refresh bridge.
// Both coexist: when signed in, direct OpenCode / OpenCode Go models appear first and any Model endpoints remain
// selectable after them. Pure.
import type { ServerProviderModel } from "@t3tools/contracts/server";
import {
  isRetiredSlug,
  type ModelEndpoint,
  type ModelEndpoints,
  parseEndpointSlug,
  selectionSlug,
} from "@t3flare/models/endpoints";
import { relayedEndpoints } from "@t3flare/models/relay";

import {
  isOpenCodeRelayEndpointSlug,
  opencodeEndpointModel,
  type OpenCodeRelay,
  opencodeServes,
} from "../../agents/acpProfiles.ts";
import { relayPickerModels, relayTextModel } from "./relayModels.ts";

export interface OpenCodeModelOptions {
  readonly directSignedIn?: boolean;
  readonly catalog?: ReadonlyArray<ServerProviderModel>;
}

/** The endpoints OpenCode reaches through the model relay: relayed, an API it has a provider package for, and a model. */
export const opencodeEndpoints = (endpoints: ModelEndpoints | undefined): ReadonlyArray<ModelEndpoint> =>
  relayedEndpoints(endpoints, "opencode").filter(opencodeServes);

/** OpenCode's relay configuration for the endpoints as stored now, or undefined when there is no such endpoint. */
export const opencodeRelayOf = (
  endpoints: ModelEndpoints | undefined,
  textModel: string | undefined,
): OpenCodeRelay | undefined => {
  const own = opencodeEndpoints(endpoints);
  if (own.length === 0) return undefined;
  const picker = relayPickerModels(own);
  return { endpoints: own, model: picker[0]?.slug, smallModel: relayTextModel(own, textModel) };
};

/** Whether `slug` targets one of the configured OpenCode Model relay endpoints (as opposed to direct Console/Go). */
export const isOpenCodeRelayModel = (slug: string, endpoints: ModelEndpoints | undefined): boolean =>
  isOpenCodeRelayEndpointSlug(slug, opencodeEndpoints(endpoints));

/** Whether `slug` is a native OpenCode Console (`opencode/*`) or OpenCode Go (`opencode-go/*`) model id. */
export const isOpenCodeDirectModel = (slug: string): boolean =>
  slug.startsWith("opencode/") || slug.startsWith("opencode-go/");

/**
 * OpenCode's model list:
 * - when signed in directly with a cached catalog: direct `opencode/*` and `opencode-go/*` models first (preserving
 *   `isDefault`), followed by any Model endpoints' models (with `isDefault` removed so only one model is default);
 * - otherwise: the Model endpoints' models by slug (empty without one: needs setup).
 */
export const opencodeModelsOf = (
  endpoints: ModelEndpoints | undefined,
  options: OpenCodeModelOptions = {},
): ReadonlyArray<ServerProviderModel> => {
  const relay = relayPickerModels(opencodeEndpoints(endpoints));
  if (options.directSignedIn !== true) return relay;
  const catalog = options.catalog ?? [];
  if (catalog.length === 0) return relay;
  const hasDefault = catalog.some((model) => model.isDefault === true);
  const direct = hasDefault
    ? catalog
    : catalog.map((model, index) => (index === 0 ? { ...model, isDefault: true } : model));
  return [...direct, ...relay.map(({ isDefault: _drop, ...model }) => model)];
};

/**
 * The model as OpenCode names it:
 * - a Model relay endpoint slug maps to `t3flare-endpoint-<id>/<model>`;
 * - when signed in directly: native `opencode/*` and `opencode-go/*` slugs pass through unchanged, and `"default"` or
 *   retired slugs (`isRetiredSlug`) resolve to the cached direct catalog's default (falling back to relay or `"default"`);
 * - without direct sign-in: retired slugs fall back to the first relay model; unknown endpoint slugs map to their
 *   `t3flare-endpoint-<id>/<model>` id so t3's adapter refuses them before any request.
 */
export const opencodeModelId = (
  slug: string,
  endpoints: ModelEndpoints | undefined,
  options: OpenCodeModelOptions = {},
): string => {
  if (isOpenCodeRelayModel(slug, endpoints)) {
    return opencodeEndpointModel(slug) ?? slug;
  }
  if (options.directSignedIn === true) {
    if (isOpenCodeDirectModel(slug)) return slug;
    if (slug === "default" || isRetiredSlug(slug)) {
      const catalog = options.catalog ?? [];
      const directDefault = catalog.find((model) => model.isDefault)?.slug ?? catalog[0]?.slug;
      if (directDefault !== undefined) return directDefault;
      const relayFirst = relayPickerModels(opencodeEndpoints(endpoints))[0]?.slug;
      return relayFirst === undefined ? "default" : (opencodeEndpointModel(relayFirst) ?? relayFirst);
    }
    return parseEndpointSlug(slug) !== undefined ? (opencodeEndpointModel(slug) ?? slug) : slug;
  }
  const chosen = selectionSlug(slug, relayPickerModels(opencodeEndpoints(endpoints))[0]?.slug);
  return opencodeEndpointModel(chosen) ?? chosen;
};
