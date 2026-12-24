// @effect-diagnostics globalFetch:off
// Fail-closed upstream release and cryptographic digest resolution for binary CLI agents (ADR-0054 #385):
// - OpenCode: latest version from npm `@opencode/cli/latest`, SHA-256 from GitHub release `SHA256SUMS` (zero API limit).
// - Antigravity: Google's `manifests/linux_amd64.json`, validated via t3's `parseAntigravityCliRelease` + strict checks.
// - Codex: latest version from npm `@openai/codex/latest`, SHA-256 from GitHub Releases API `assets[].digest`
//   (`GET /repos/openai/codex/releases/tags/rust-v<ver>`), authenticated with a read-only (`metadata: "read"`) GitHub
//   App installation token when configured and falling back cleanly to unauthenticated GET on 401/403/404 or no token.
// Every network request uses `OUTSIDE_REQUEST_MS` and reports timeouts with `outsideRequestTimedOut`.
import {
  binaryCliArtifactUrl,
  type BinaryUpdateCli,
  type BuilderCliOverride,
  builderCliOverride,
  isTimeout,
  OUTSIDE_REQUEST_MS,
  outsideRequestTimedOut,
} from "@t3flare/harness-registry";
import { ANTIGRAVITY_CLI_MANIFEST_BASE, parseAntigravityCliRelease } from "t3/src/provider/antigravityCliRelease.ts";

import { EXACT_VERSION } from "./pins.ts";

export type BinaryCliOverride = Extract<BuilderCliOverride, { readonly kind: "binary" }>;

export type BinaryReleaseResult =
  | { readonly ok: true; readonly release: BinaryCliOverride }
  | { readonly ok: false; readonly error: string };

export type ReleaseFetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface BinaryReleaseDeps {
  readonly fetch?: ReleaseFetch;
  /** Optional read-only (`metadata: "read"`) GitHub App token provider for Codex's GitHub Releases API lookup. */
  readonly githubToken?: () => Promise<string | undefined>;
  /** Timeout per upstream HTTP request in ms (defaults to `OUTSIDE_REQUEST_MS`). */
  readonly timeoutMs?: () => number;
}

const SHA256_HEX = /^[0-9a-f]{64}$/i;
const CODEX_ASSET_NAME = "codex-x86_64-unknown-linux-musl.tar.gz";
const OPENCODE_ASSET_NAME = "opencode-linux-x64.tar.gz";
const ANTIGRAVITY_RELEASE_BUCKET = "https://storage.googleapis.com/antigravity-public/antigravity-cli/";

/**
 * Extracts the SHA-256 hex digest for `opencode-linux-x64.tar.gz` from OpenCode's `SHA256SUMS` file.
 * Fails closed (returns null) if missing, malformed, or if conflicting duplicate entries exist.
 */
export const parseOpencodeSha256Sums = (text: string): string | null => {
  let found: string | null = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "") continue;
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
    if (match === null) continue;
    const digest = match[1]!.toLowerCase();
    const filename = match[2]!.trim().replace(/^\.\//, "");
    if (filename !== OPENCODE_ASSET_NAME) continue;
    if (found !== null && found !== digest) return null;
    found = digest;
  }
  return found;
};

/**
 * Extracts the SHA-256 hex digest for `codex-x86_64-unknown-linux-musl.tar.gz` from a GitHub Release JSON payload's
 * `assets[].digest` (`sha256:<64-hex>`). Fails closed (returns null) when missing or malformed.
 */
export const parseCodexReleaseDigest = (release: unknown): string | null => {
  if (typeof release !== "object" || release === null || Array.isArray(release)) return null;
  const assets = (release as { readonly assets?: unknown }).assets;
  if (!Array.isArray(assets)) return null;
  const asset = assets.find(
    (entry): entry is Record<string, unknown> =>
      typeof entry === "object" && entry !== null && (entry as { readonly name?: unknown }).name === CODEX_ASSET_NAME,
  );
  if (asset === undefined || typeof asset.digest !== "string") return null;
  const digest = asset.digest.trim();
  if (!digest.startsWith("sha256:")) return null;
  const hex = digest.slice("sha256:".length);
  return SHA256_HEX.test(hex) ? hex.toLowerCase() : null;
};

/**
 * Validates Google's Antigravity `manifests/linux_amd64.json` payload using `t3code`'s `parseAntigravityCliRelease`
 * and strict URL/build/SHA-512 invariants. Fails closed (returns null) on any malformed field.
 */
export const parseAntigravityReleaseManifest = (
  manifest: unknown,
): (BinaryCliOverride & { readonly cli: "antigravity" }) | null => {
  const parsed = parseAntigravityCliRelease(manifest, "linux", "x64");
  if (parsed === null || !EXACT_VERSION.test(parsed.version)) return null;
  const prefix = `${ANTIGRAVITY_RELEASE_BUCKET}${parsed.version}-`;
  const suffix = "/linux-x64/cli_linux_x64.tar.gz";
  if (!parsed.url.startsWith(prefix) || !parsed.url.endsWith(suffix)) return null;
  const build = parsed.url.slice(prefix.length, parsed.url.length - suffix.length);
  const validated = builderCliOverride({
    kind: "binary",
    cli: "antigravity",
    version: parsed.version,
    url: parsed.url,
    algorithm: "sha512",
    digest: parsed.sha512.toLowerCase(),
    build,
  });
  return validated !== undefined && validated.kind === "binary" && validated.cli === "antigravity"
    ? { ...validated, cli: "antigravity" }
    : null;
};

export const fetchBounded = async (
  fetchFn: ReleaseFetch,
  label: string,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<{ readonly ok: true; readonly response: Response } | { readonly ok: false; readonly error: string }> => {
  try {
    const response = await fetchFn(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    return { ok: true, response };
  } catch (error) {
    if (isTimeout(error)) return { ok: false, error: `${label} ${outsideRequestTimedOut(timeoutMs)}` };
    return { ok: false, error: `${label} failed: ${error instanceof Error ? error.message : String(error)}` };
  }
};

export const readJsonBounded = async (
  response: Response,
  label: string,
  timeoutMs: number,
): Promise<{ readonly ok: true; readonly json: unknown } | { readonly ok: false; readonly error: string }> => {
  try {
    return { ok: true, json: await response.json() };
  } catch (error) {
    if (isTimeout(error)) return { ok: false, error: `${label} ${outsideRequestTimedOut(timeoutMs)}` };
    return { ok: false, error: `${label} returned invalid JSON (fail-closed)` };
  }
};

const readTextBounded = async (
  response: Response,
  label: string,
  timeoutMs: number,
): Promise<{ readonly ok: true; readonly text: string } | { readonly ok: false; readonly error: string }> => {
  try {
    return { ok: true, text: await response.text() };
  } catch (error) {
    if (isTimeout(error)) return { ok: false, error: `${label} ${outsideRequestTimedOut(timeoutMs)}` };
    return {
      ok: false,
      error: `${label} failed while reading body: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
};

const resolveNpmLatestExactVersion = async (
  fetchFn: ReleaseFetch,
  pkgEncoded: string,
  label: string,
  timeoutMs: number,
): Promise<{ readonly ok: true; readonly version: string } | { readonly ok: false; readonly error: string }> => {
  const fetched = await fetchBounded(
    fetchFn,
    `${label} version lookup`,
    `https://registry.npmjs.org/${pkgEncoded}/latest`,
    { headers: { accept: "application/json" } },
    timeoutMs,
  );
  if (!fetched.ok) return fetched;
  if (!fetched.response.ok) {
    await fetched.response.body?.cancel().catch(() => undefined);
    return { ok: false, error: `${label} version lookup answered HTTP ${fetched.response.status}` };
  }
  const body = await readJsonBounded(fetched.response, `${label} version lookup`, timeoutMs);
  if (!body.ok) return body;
  const json = body.json;
  const version =
    typeof json === "object" && json !== null && typeof (json as { version?: unknown }).version === "string"
      ? (json as { version: string }).version.trim()
      : "";
  if (!EXACT_VERSION.test(version)) {
    return { ok: false, error: `${label} version lookup returned non-exact version ${JSON.stringify(version)}` };
  }
  return { ok: true, version };
};

const resolveOpenCodeRelease = async (fetchFn: ReleaseFetch, timeoutMs: number): Promise<BinaryReleaseResult> => {
  const latest = await resolveNpmLatestExactVersion(fetchFn, "@opencode%2Fcli", "OpenCode", timeoutMs);
  if (!latest.ok) return latest;
  const sumsUrl = `https://github.com/anomalyco/opencode/releases/download/v${latest.version}/SHA256SUMS`;
  const fetched = await fetchBounded(
    fetchFn,
    `OpenCode v${latest.version} SHA256SUMS`,
    sumsUrl,
    { redirect: "follow" },
    timeoutMs,
  );
  if (!fetched.ok) return fetched;
  if (!fetched.response.ok) {
    await fetched.response.body?.cancel().catch(() => undefined);
    return {
      ok: false,
      error: `OpenCode v${latest.version} SHA256SUMS answered HTTP ${fetched.response.status} (fail-closed: refusing update without verified digest)`,
    };
  }
  const body = await readTextBounded(fetched.response, `OpenCode v${latest.version} SHA256SUMS`, timeoutMs);
  if (!body.ok) return body;
  const digest = parseOpencodeSha256Sums(body.text);
  if (digest === null) {
    return {
      ok: false,
      error: `OpenCode v${latest.version} SHA256SUMS had no valid SHA-256 entry for ${OPENCODE_ASSET_NAME} (fail-closed)`,
    };
  }
  const validated = builderCliOverride({
    kind: "binary",
    cli: "opencode",
    version: latest.version,
    url: binaryCliArtifactUrl("opencode", latest.version),
    algorithm: "sha256",
    digest,
  });
  if (validated === undefined || validated.kind !== "binary") {
    return { ok: false, error: `OpenCode v${latest.version} release metadata failed validation` };
  }
  return { ok: true, release: validated };
};

const resolveAntigravityRelease = async (fetchFn: ReleaseFetch, timeoutMs: number): Promise<BinaryReleaseResult> => {
  const url = `${ANTIGRAVITY_CLI_MANIFEST_BASE}/linux_amd64.json`;
  const fetched = await fetchBounded(
    fetchFn,
    "Antigravity linux_amd64 manifest",
    url,
    { headers: { accept: "application/json" } },
    timeoutMs,
  );
  if (!fetched.ok) return fetched;
  if (!fetched.response.ok) {
    await fetched.response.body?.cancel().catch(() => undefined);
    return {
      ok: false,
      error: `Antigravity linux_amd64 manifest answered HTTP ${fetched.response.status} (fail-closed)`,
    };
  }
  const body = await readJsonBounded(fetched.response, "Antigravity linux_amd64 manifest", timeoutMs);
  if (!body.ok) return body;
  const parsed = parseAntigravityReleaseManifest(body.json);
  if (parsed === null) {
    return {
      ok: false,
      error:
        "Antigravity linux_amd64 manifest was missing a valid version, build, URL, or SHA-512 digest (fail-closed)",
    };
  }
  return { ok: true, release: parsed };
};

const resolveCodexRelease = async (
  fetchFn: ReleaseFetch,
  githubToken: (() => Promise<string | undefined>) | undefined,
  timeoutMs: number,
): Promise<BinaryReleaseResult> => {
  const latest = await resolveNpmLatestExactVersion(fetchFn, "@openai%2Fcodex", "Codex", timeoutMs);
  if (!latest.ok) return latest;
  const tag = `rust-v${latest.version}`;
  const releaseUrl = `https://api.github.com/repos/openai/codex/releases/tags/${encodeURIComponent(tag)}`;
  const baseHeaders: Record<string, string> = {
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "user-agent": "t3flare",
  };
  let token: string | undefined;
  if (githubToken !== undefined) {
    token = await githubToken().catch(() => undefined);
  }
  let fetched = await fetchBounded(
    fetchFn,
    `Codex ${tag} GitHub release`,
    releaseUrl,
    { headers: token === undefined ? baseHeaders : { ...baseHeaders, authorization: `Bearer ${token}` } },
    timeoutMs,
  );
  if (!fetched.ok) return fetched;
  // A repo-scoped installation token can receive 401/403/404 on a third-party public repo: cancel and fall back cleanly.
  if (
    token !== undefined &&
    (fetched.response.status === 401 || fetched.response.status === 403 || fetched.response.status === 404)
  ) {
    await fetched.response.body?.cancel().catch(() => undefined);
    fetched = await fetchBounded(
      fetchFn,
      `Codex ${tag} GitHub release`,
      releaseUrl,
      { headers: baseHeaders },
      timeoutMs,
    );
    if (!fetched.ok) return fetched;
  }
  if (!fetched.response.ok) {
    await fetched.response.body?.cancel().catch(() => undefined);
    return {
      ok: false,
      error: `Codex ${tag} GitHub release answered HTTP ${fetched.response.status} (fail-closed: refusing update without verified digest)`,
    };
  }
  const body = await readJsonBounded(fetched.response, `Codex ${tag} GitHub release`, timeoutMs);
  if (!body.ok) return body;
  const digest = parseCodexReleaseDigest(body.json);
  if (digest === null) {
    return {
      ok: false,
      error: `Codex ${tag} GitHub release had no valid sha256 digest for ${CODEX_ASSET_NAME} (fail-closed)`,
    };
  }
  const validated = builderCliOverride({
    kind: "binary",
    cli: "codex",
    version: latest.version,
    url: binaryCliArtifactUrl("codex", latest.version),
    algorithm: "sha256",
    digest,
  });
  if (validated === undefined || validated.kind !== "binary") {
    return { ok: false, error: `Codex ${tag} release metadata failed validation` };
  }
  return { ok: true, release: validated };
};

/** Resolves the latest release and verified cryptographic digest for a binary CLI agent, failing closed on any error. */
export const resolveBinaryCliRelease = async (
  cli: BinaryUpdateCli,
  deps: BinaryReleaseDeps = {},
): Promise<BinaryReleaseResult> => {
  const fetchFn: ReleaseFetch = deps.fetch ?? ((url, init) => fetch(url, init));
  const timeoutMs = deps.timeoutMs?.() ?? OUTSIDE_REQUEST_MS;
  switch (cli) {
    case "opencode":
      return resolveOpenCodeRelease(fetchFn, timeoutMs);
    case "antigravity":
      return resolveAntigravityRelease(fetchFn, timeoutMs);
    case "codex":
      return resolveCodexRelease(fetchFn, deps.githubToken, timeoutMs);
  }
};
