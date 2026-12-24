// Shared verified CLI override types & validators (ADR-0054 #385, #386).
// Kept as a leaf module with zero internal imports so both `environment.ts` and `baseBuild.ts` import it cleanly.

/** Binary CLI agents updated in place via verified release tarballs (ADR-0054, #385). */
export const BINARY_UPDATE_CLIS = ["codex", "opencode", "antigravity"] as const;
export type BinaryUpdateCli = (typeof BINARY_UPDATE_CLIS)[number];
export const isBinaryUpdateCli = (value: unknown): value is BinaryUpdateCli =>
  typeof value === "string" && (BINARY_UPDATE_CLIS as ReadonlyArray<string>).includes(value);

/** npm-installed CLI agents updated in place via staged `npm install --ignore-scripts` (ADR-0054, #386). */
export const NPM_UPDATE_CLIS = ["pi", "claude"] as const;
export type NpmUpdateCli = (typeof NPM_UPDATE_CLIS)[number];

/**
 * Verified CLI override passed to the Builder (ADR-0054, #385, #386).
 * Binary entries always carry an exact vendor release URL and verified cryptographic digest (fail-closed);
 * npm entries carry exact resolved SemVer 2.0.0 package/SDK/CLI versions.
 */
export type BuilderCliOverride =
  | {
      readonly kind: "binary";
      readonly cli: BinaryUpdateCli;
      readonly version: string;
      readonly url: string;
      readonly algorithm: "sha256" | "sha512";
      readonly digest: string;
      /** Google Antigravity build id (required for `antigravity`, absent for others). */
      readonly build?: string;
    }
  | {
      readonly kind: "npm";
      readonly cli: "pi";
      readonly version: string;
    }
  | {
      readonly kind: "npm";
      readonly cli: "claude";
      readonly version: string;
      readonly packageVersion: string;
      readonly sdkVersion: string;
    };

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const SEMVER_TEXT =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?$/;

/** Whether `value` is a strict SemVer 2.0.0 version string (exact version, no ranges or leading zeros). */
export const isSemverVersion = (value: unknown): value is string =>
  typeof value === "string" && SEMVER_TEXT.test(value);

const semverIdentifiers = (part: string) =>
  part.split(".").map((identifier) => (/^\d+$/.test(identifier) ? Number(identifier) : identifier));

const compareSemverIdentifiers = (
  left: ReadonlyArray<number | string>,
  right: ReadonlyArray<number | string>,
): number => {
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const [x, y] = [left[index], right[index]];
    if (x === y) continue;
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (typeof x === "number" && typeof y === "number") return x - y;
    if (typeof x === "number") return -1;
    if (typeof y === "number") return 1;
    return x < y ? -1 : 1;
  }
  return 0;
};

/** Orders two SemVer 2.0.0 version strings: by `x.y.z`, then release above prerelease (`1.0.0` > `1.0.0-alpha.1`). */
export const compareSemverVersions = (a: string, b: string): number => {
  const [coreA, ...preA] = a.split("-");
  const [coreB, ...preB] = b.split("-");
  const core = compareSemverIdentifiers(semverIdentifiers(coreA ?? ""), semverIdentifiers(coreB ?? ""));
  if (core !== 0) return core;
  if (preA.length === 0 || preB.length === 0) return preB.length - preA.length;
  return compareSemverIdentifiers(semverIdentifiers(preA.join("-")), semverIdentifiers(preB.join("-")));
};
const SHA256_HEX = /^[0-9a-f]{64}$/;
const SHA512_HEX = /^[0-9a-f]{128}$/;
const BUILD_ID_TEXT = /^\d+$/;

/** Canonical vendor release URL for a binary CLI version (and build id for Antigravity). */
export const binaryCliArtifactUrl = (cli: BinaryUpdateCli, version: string, build?: string): string => {
  switch (cli) {
    case "codex":
      return `https://github.com/openai/codex/releases/download/rust-v${version}/codex-x86_64-unknown-linux-musl.tar.gz`;
    case "opencode":
      return `https://github.com/anomalyco/opencode/releases/download/v${version}/opencode-linux-x64.tar.gz`;
    case "antigravity":
      return `https://storage.googleapis.com/antigravity-public/antigravity-cli/${version}-${build ?? ""}/linux-x64/cli_linux_x64.tar.gz`;
  }
};

/** Validates one `BuilderCliOverride` fail-closed (exact vendor URL, algorithm, digest format, and SemVer). */
export const builderCliOverride = (value: unknown): BuilderCliOverride | undefined => {
  if (!isObject(value)) return undefined;
  if (value.kind === "binary") {
    if (!isBinaryUpdateCli(value.cli)) return undefined;
    if (typeof value.version !== "string" || !SEMVER_TEXT.test(value.version)) return undefined;
    if (typeof value.digest !== "string") return undefined;
    const digest = value.digest.toLowerCase();
    if (value.cli === "antigravity") {
      if (value.algorithm !== "sha512" || !SHA512_HEX.test(digest)) return undefined;
      if (typeof value.build !== "string" || !BUILD_ID_TEXT.test(value.build)) return undefined;
      const expectedUrl = binaryCliArtifactUrl("antigravity", value.version, value.build);
      if (value.url !== expectedUrl) return undefined;
      return {
        kind: "binary",
        cli: "antigravity",
        version: value.version,
        url: expectedUrl,
        algorithm: "sha512",
        digest,
        build: value.build,
      };
    }
    if (value.algorithm !== "sha256" || !SHA256_HEX.test(digest)) return undefined;
    if (value.build !== undefined) return undefined;
    const expectedUrl = binaryCliArtifactUrl(value.cli, value.version);
    if (value.url !== expectedUrl) return undefined;
    return {
      kind: "binary",
      cli: value.cli,
      version: value.version,
      url: expectedUrl,
      algorithm: "sha256",
      digest,
    };
  }
  if (value.kind === "npm") {
    if (value.cli === "pi") {
      if (typeof value.version !== "string" || !SEMVER_TEXT.test(value.version)) return undefined;
      return { kind: "npm", cli: "pi", version: value.version };
    }
    if (value.cli === "claude") {
      if (
        typeof value.version !== "string" ||
        !SEMVER_TEXT.test(value.version) ||
        typeof value.packageVersion !== "string" ||
        !SEMVER_TEXT.test(value.packageVersion) ||
        typeof value.sdkVersion !== "string" ||
        !SEMVER_TEXT.test(value.sdkVersion)
      ) {
        return undefined;
      }
      return {
        kind: "npm",
        cli: "claude",
        version: value.version,
        packageVersion: value.packageVersion,
        sdkVersion: value.sdkVersion,
      };
    }
  }
  return undefined;
};

/** Validates and canonically sorts a list of `BuilderCliOverride` entries by `cli` (deduplicating last-wins). */
export const builderCliOverrides = (value: unknown): ReadonlyArray<BuilderCliOverride> => {
  if (!Array.isArray(value)) return [];
  const byCli = new Map<string, BuilderCliOverride>();
  for (const item of value) {
    const parsed = builderCliOverride(item);
    if (parsed !== undefined) byCli.set(parsed.cli, parsed);
  }
  return [...byCli.values()].sort((a, b) => (a.cli < b.cli ? -1 : a.cli > b.cli ? 1 : 0));
};

/**
 * Deterministic compact signature of active CLI overrides (empty string when none), carried on `BaseBuildRecord` so
 * Workspaces tell whether the Builder has read the current CLI overrides even when `settings.revision` has not moved.
 */
export const cliOverridesSignature = (overrides: ReadonlyArray<BuilderCliOverride> | undefined): string => {
  if (overrides === undefined || overrides.length === 0) return "";
  return builderCliOverrides(overrides)
    .map((entry) =>
      entry.kind === "binary"
        ? entry.build === undefined
          ? `${entry.cli}:${entry.version}:${entry.algorithm}:${entry.digest}`
          : `${entry.cli}:${entry.version}:${entry.build}:${entry.algorithm}:${entry.digest}`
        : entry.cli === "claude"
          ? `claude:${entry.version}:${entry.packageVersion}:${entry.sdkVersion}`
          : `pi:${entry.version}`,
    )
    .join(";");
};
