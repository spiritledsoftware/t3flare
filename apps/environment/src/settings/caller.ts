// Who calls the Settings server, as the Environment derives it (ADR-0035, plan D3): the types the MCP host, the relay
// and the provider share with the server, kept apart so none of them imports the server itself (SPI-1198 review).

import type { AccessCaller } from "../access.ts";

/** A calling thread's modes, from the Environment's own record. */
export interface ThreadModes {
  readonly runtimeMode: string | undefined;
  readonly interactionMode: string | undefined;
}

/**
 * t3flare's own agent calling, as the Environment derived it from the gateway's authenticated thread scope.
 */
export interface OwnCaller {
  readonly door: "own";
  readonly thread: string | undefined;
  readonly agent: string;
}

/**
 * An own agent calling `/mcp/up/settings` (via `layerCloudMcpGatewayHttp`), with its authenticated thread and provider.
 */
export interface AgentEndpointCaller {
  readonly door: "own";
  readonly kind: "agent";
  readonly key: string;
  readonly thread: string;
  readonly agent: string;
  readonly client?: { readonly name: string; readonly source: string };
}

/**
 * An Owner client calling the Owner-client endpoint (plan D11, M5a): who Access admitted, as the Worker verified it. `key`
 * is the caps' key: the Access `sub`, or `service-token`. `client` is the client's own label, display only and never
 * trusted.
 */
export interface OwnerCaller {
  readonly door: "owner";
  readonly kind: "owner" | "service-token";
  readonly key: string;
  readonly client?: { readonly name: string; readonly source: string };
}

/** Any caller reaching the Settings Streamable HTTP MCP handler (`/_t3flare/mcp` or `/mcp/up/settings`). */
export type EndpointCaller = OwnerCaller | AgentEndpointCaller;

/** Caller input passed to `handleSettingsMcp`: external Access caller or internal gateway thread caller. */
export type SettingsMcpCaller =
  | AccessCaller
  | { readonly kind: "agent"; readonly thread: string; readonly agent: string };

/** The answer to any call while the owner has the Settings server off (plan D2). */
export const OFF_MESSAGE = "The owner turned the Settings server off; only the Settings page turns it back on.";
