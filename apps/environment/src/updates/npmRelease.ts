// @effect-diagnostics globalFetch:off
// Fail-closed upstream npm release resolution for npm-installed CLI agents (ADR-0054 #386):
// - Pi: newest exact `@earendil-works/pi-coding-agent` version from npm.
// - Claude Code: newest exact `@agentclientprotocol/claude-agent-acp` (`packageVersion`), its exact pinned
//   `@anthropic-ai/claude-agent-sdk` (`sdkVersion`), and the SDK's `claudeCodeVersion` (`version`).
// Every network request and body read uses `OUTSIDE_REQUEST_MS` and reports timeouts with `outsideRequestTimedOut`,
// cancelling response bodies on non-OK HTTP responses and failing closed on missing or non-SemVer 2.0.0 fields.
import {
  type BuilderCliOverride,
  builderCliOverride,
  type NpmUpdateCli,
  OUTSIDE_REQUEST_MS,
} from "@t3flare/harness-registry";
import { CLIS } from "@t3flare/sandbox-image/clis";

import { fetchBounded, readJsonBounded, type ReleaseFetch } from "./binaryRelease.ts";

export type NpmCliOverride = Extract<BuilderCliOverride, { readonly kind: "npm" }>;

export type NpmReleaseResult =
  | { readonly ok: true; readonly release: NpmCliOverride }
  | { readonly ok: false; readonly error: string };

export interface NpmReleaseDeps {
  readonly fetch?: ReleaseFetch;
  /** Timeout per upstream HTTP request in ms (defaults to `OUTSIDE_REQUEST_MS`). */
  readonly timeoutMs?: () => number;
}

const CLAUDE_SDK_PACKAGE = "@anthropic-ai/claude-agent-sdk";

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const registrySegment = (pkg: string): string => pkg.replaceAll("/", "%2F");

const fetchNpmJson = async (
  fetchFn: ReleaseFetch,
  path: string,
  label: string,
  timeoutMs: number,
): Promise<{ readonly ok: true; readonly json: unknown } | { readonly ok: false; readonly error: string }> => {
  const fetched = await fetchBounded(
    fetchFn,
    label,
    `https://registry.npmjs.org/${path}`,
    { headers: { accept: "application/json" } },
    timeoutMs,
  );
  if (!fetched.ok) return fetched;
  if (!fetched.response.ok) {
    await fetched.response.body?.cancel().catch(() => undefined);
    return { ok: false, error: `${label} answered HTTP ${fetched.response.status} (fail-closed)` };
  }
  return readJsonBounded(fetched.response, label, timeoutMs);
};

/** Validates a Pi npm `/latest` document fail-closed. */
export const parsePiReleaseDocument = (document: unknown): (NpmCliOverride & { readonly cli: "pi" }) | null => {
  if (!isRecord(document) || typeof document.version !== "string") return null;
  const validated = builderCliOverride({
    kind: "npm",
    cli: "pi",
    version: document.version.trim(),
  });
  return validated !== undefined && validated.kind === "npm" && validated.cli === "pi" ? validated : null;
};

/**
 * Extracts exact `packageVersion` and exact pinned `sdkVersion` from `@agentclientprotocol/claude-agent-acp/latest`.
 * Fails closed if either field is missing or not a valid exact SemVer 2.0.0 version (rejects ranges like `^0.3.331`).
 */
export const parseClaudeAcpReleaseDocument = (
  document: unknown,
): { readonly packageVersion: string; readonly sdkVersion: string } | null => {
  if (!isRecord(document) || typeof document.version !== "string") return null;
  if (!isRecord(document.dependencies)) return null;
  const rawSdk = document.dependencies[CLAUDE_SDK_PACKAGE];
  if (typeof rawSdk !== "string") return null;
  const packageVersion = document.version.trim();
  const sdkVersion = rawSdk.trim();
  // Validate both fields via the strict SemVer 2.0.0 validator (rejects ranges, tags, and leading zeros).
  const probe = builderCliOverride({
    kind: "npm",
    cli: "claude",
    version: "0.0.0",
    packageVersion,
    sdkVersion,
  });
  if (probe === undefined || probe.kind !== "npm" || probe.cli !== "claude") return null;
  return { packageVersion: probe.packageVersion, sdkVersion: probe.sdkVersion };
};

/**
 * Validates `@anthropic-ai/claude-agent-sdk/<sdkVersion>` and returns the coupled Claude Code override.
 * Fails closed if `version` disagrees with `expectedSdkVersion` or `claudeCodeVersion` is missing / invalid SemVer 2.0.0.
 */
export const parseClaudeSdkReleaseDocument = (
  document: unknown,
  packageVersion: string,
  expectedSdkVersion: string,
): (NpmCliOverride & { readonly cli: "claude" }) | null => {
  if (!isRecord(document)) return null;
  if (typeof document.version !== "string" || document.version.trim() !== expectedSdkVersion) return null;
  if (typeof document.claudeCodeVersion !== "string") return null;
  const validated = builderCliOverride({
    kind: "npm",
    cli: "claude",
    version: document.claudeCodeVersion.trim(),
    packageVersion,
    sdkVersion: expectedSdkVersion,
  });
  return validated !== undefined && validated.kind === "npm" && validated.cli === "claude" ? validated : null;
};

const resolvePiRelease = async (fetchFn: ReleaseFetch, timeoutMs: number): Promise<NpmReleaseResult> => {
  const doc = await fetchNpmJson(fetchFn, `${registrySegment(CLIS.pi.package)}/latest`, "Pi npm release", timeoutMs);
  if (!doc.ok) return doc;
  const parsed = parsePiReleaseDocument(doc.json);
  if (parsed === null) {
    return { ok: false, error: "Pi npm release metadata was missing a valid SemVer 2.0.0 version (fail-closed)" };
  }
  return { ok: true, release: parsed };
};

const resolveClaudeRelease = async (fetchFn: ReleaseFetch, timeoutMs: number): Promise<NpmReleaseResult> => {
  const acpDoc = await fetchNpmJson(
    fetchFn,
    `${registrySegment(CLIS.claude.package)}/latest`,
    "Claude Code ACP adapter npm release",
    timeoutMs,
  );
  if (!acpDoc.ok) return acpDoc;
  const acp = parseClaudeAcpReleaseDocument(acpDoc.json);
  if (acp === null) {
    return {
      ok: false,
      error: `Claude Code ACP adapter npm release was missing a valid SemVer 2.0.0 version or exact ${CLAUDE_SDK_PACKAGE} pin (fail-closed)`,
    };
  }
  const sdkDoc = await fetchNpmJson(
    fetchFn,
    `${registrySegment(CLAUDE_SDK_PACKAGE)}/${encodeURIComponent(acp.sdkVersion)}`,
    `Claude Agent SDK ${acp.sdkVersion} npm release`,
    timeoutMs,
  );
  if (!sdkDoc.ok) return sdkDoc;
  const parsed = parseClaudeSdkReleaseDocument(sdkDoc.json, acp.packageVersion, acp.sdkVersion);
  if (parsed === null) {
    return {
      ok: false,
      error: `Claude Agent SDK ${acp.sdkVersion} npm release was missing a matching version or valid SemVer 2.0.0 claudeCodeVersion (fail-closed)`,
    };
  }
  return { ok: true, release: parsed };
};

/** Resolves the latest exact npm release metadata for `pi` or `claude`, failing closed on any error. */
export const resolveNpmCliRelease = async (cli: NpmUpdateCli, deps: NpmReleaseDeps = {}): Promise<NpmReleaseResult> => {
  const fetchFn: ReleaseFetch = deps.fetch ?? ((url, init) => fetch(url, init));
  const timeoutMs = deps.timeoutMs?.() ?? OUTSIDE_REQUEST_MS;
  switch (cli) {
    case "pi":
      return resolvePiRelease(fetchFn, timeoutMs);
    case "claude":
      return resolveClaudeRelease(fetchFn, timeoutMs);
  }
};
