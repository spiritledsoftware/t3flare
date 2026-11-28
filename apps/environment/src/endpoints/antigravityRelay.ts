// Antigravity provider-instance API-key Model relay resolution (SPI-1462; ADR-0051 §4).
//
// Stock t3 stores Antigravity provider instances in `/t3/userdata/settings.json` (`providerInstances`) and persists the
// `apiKey` field in `ServerSecretStore` (`t3flare/secret/provider-config-<b64url(instanceId)>-<b64url("antigravity")>-<b64url("apiKey")>`),
// leaving `SECRET_REDACTED` in `settings.json`. Reading both directly from the Environment DO's storage lets
// `EnvironmentDO.modelRelayTarget` resolve `ag-<hash>` targets without booting t3 or letting real API keys enter a Container.
import {
  type AntigravityRelayAuthMethod,
  antigravityRelayTargetId,
  antigravityRelayTargetOf,
  isAntigravityRelayTargetId,
  type ModelRelayTarget,
} from "@t3flare/models/relay";

/** Stock t3's persisted server settings path under `BASE_DIR` (`/t3`, `ServerConfig.deriveServerPaths`). */
export const ANTIGRAVITY_SETTINGS_PATH = "/t3/userdata/settings.json";

/** Stock t3's redaction marker for fields moved into `ServerSecretStore` (`t3/src/settingsSecrets.ts`). */
const SECRET_REDACTED = "\u2022\u2022\u2022\u2022\u2022\u2022";

const VALID_AUTH_METHODS = new Set<AntigravityRelayAuthMethod>([
  "oauth-personal",
  "oauth-business",
  "gemini-api-key",
  "agent-platform",
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isSecretReferenceValue = (value: unknown): boolean =>
  isRecord(value) && typeof value.provider === "string" && typeof value.reference === "string";

const base64UrlUtf8 = (value: string): string => {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
};

/** The `ServerSecretStore` secret name stock t3 uses for an Antigravity provider instance's `apiKey` field. */
export const antigravityApiKeySecretName = (instanceId: string): string =>
  `provider-config-${base64UrlUtf8(instanceId)}-${base64UrlUtf8("antigravity")}-${base64UrlUtf8("apiKey")}`;

export interface ParsedAntigravityInstance {
  readonly instanceId: string;
  readonly enabled: boolean;
  readonly authMethod: AntigravityRelayAuthMethod | null;
  readonly rawAuthMethod: unknown;
  readonly rawApiKey: unknown;
  readonly gcpProject: string;
  readonly gcpLocation: string;
}

/** Parses every `driver: "antigravity"` provider instance from raw `settings.json` text (never throws). */
export const readAntigravityInstances = (
  rawSettingsJson: string | undefined,
): ReadonlyArray<ParsedAntigravityInstance> => {
  if (rawSettingsJson === undefined || rawSettingsJson.trim() === "") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawSettingsJson);
  } catch {
    return [];
  }
  if (!isRecord(parsed) || !isRecord(parsed.providerInstances)) return [];
  const instances: Array<ParsedAntigravityInstance> = [];
  for (const [instanceId, entry] of Object.entries(parsed.providerInstances)) {
    if (!isRecord(entry) || entry.driver !== "antigravity") continue;
    const config = isRecord(entry.config) ? entry.config : {};
    // Match t3's `resolveProviderInstanceEnabled`: `antigravity` defaults to disabled unless enabled.
    const configEnabled = typeof config.enabled === "boolean" ? config.enabled : undefined;
    const entryEnabled = typeof entry.enabled === "boolean" ? entry.enabled : undefined;
    const enabled =
      entryEnabled === false || configEnabled === false ? false : (entryEnabled ?? configEnabled ?? false);
    const rawAuth = config.authMethod === undefined ? "oauth-personal" : config.authMethod;
    const authMethod =
      typeof rawAuth === "string" && VALID_AUTH_METHODS.has(rawAuth as AntigravityRelayAuthMethod)
        ? (rawAuth as AntigravityRelayAuthMethod)
        : null;
    instances.push({
      instanceId,
      enabled,
      authMethod,
      rawAuthMethod: rawAuth,
      rawApiKey: config.apiKey,
      gcpProject: typeof config.gcpProject === "string" ? config.gcpProject.trim() : "",
      gcpLocation: typeof config.gcpLocation === "string" ? config.gcpLocation.trim() : "",
    });
  }
  return instances;
};

export interface AntigravityRelayStoreDeps {
  readonly readSettings: () => string | undefined;
  readonly readSecret: (secretName: string) => Promise<string | undefined>;
}

/** Resolves an `ag-<32hex>` provider-instance relay target id into its upstream Gemini / Vertex AI target. */
export const resolveAntigravityRelayTarget = async (
  targetId: string,
  deps: AntigravityRelayStoreDeps,
): Promise<ModelRelayTarget> => {
  if (!isAntigravityRelayTargetId(targetId)) {
    return { ok: false, status: 404, message: `not an Antigravity provider relay target: ${targetId}` };
  }
  const instances = readAntigravityInstances(deps.readSettings());
  let match: ParsedAntigravityInstance | undefined;
  for (const candidate of instances) {
    if ((await antigravityRelayTargetId(candidate.instanceId)) === targetId) {
      match = candidate;
      break;
    }
  }
  if (match === undefined) return antigravityRelayTargetOf(undefined, targetId);
  if (match.authMethod === null) {
    return {
      ok: false,
      status: 400,
      message: `Antigravity provider instance ${match.instanceId} has an unsupported sign-in method (${String(match.rawAuthMethod)})`,
    };
  }
  let apiKey: string | undefined;
  let unreadable = false;
  let secretReference = false;
  if (isSecretReferenceValue(match.rawApiKey)) {
    secretReference = true;
  } else if (match.rawApiKey === SECRET_REDACTED) {
    const stored = await deps.readSecret(antigravityApiKeySecretName(match.instanceId));
    const trimmed = stored?.trim();
    if (trimmed !== undefined && trimmed !== "") apiKey = trimmed;
    else unreadable = true;
  } else if (typeof match.rawApiKey === "string" && match.rawApiKey.trim() !== "") {
    apiKey = match.rawApiKey.trim();
  }
  return antigravityRelayTargetOf(
    {
      instanceId: match.instanceId,
      enabled: match.enabled,
      authMethod: match.authMethod,
      apiKey,
      gcpProject: match.gcpProject,
      gcpLocation: match.gcpLocation,
      unreadable,
      secretReference,
    },
    targetId,
  );
};

/** Every configured Antigravity provider instance's `ag-<32hex>` relay target id (for admin leak checks). */
export const antigravityRelayTargetIds = async (
  readSettings: () => string | undefined,
): Promise<ReadonlyArray<string>> => {
  const instances = readAntigravityInstances(readSettings());
  return Promise.all(instances.map((instance) => antigravityRelayTargetId(instance.instanceId)));
};
