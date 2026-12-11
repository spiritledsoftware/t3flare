// @effect-diagnostics nodeBuiltinImport:off globalFetch:off
// The CLI pins a CLI bump edits (ADR-0037; in-app updates plan D22; SPI-1465), and the edit itself, dependency-free:
// the untrusted bump job (`scripts/cli-bump.ts`) applies it to the checkout, and the trusted land job
// (`scripts/land-check.ts`, plain Node, no install) applies it again to main's own files and requires the proposed
// files to be byte for byte what it made, after checking field by field that only the bumped CLI's pin moved.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { CLIS } from "../../../sandbox-image/src/clis.ts";
import { CLI_PIN_FILES, EXACT_VERSION, type UpdatableCli } from "../../src/updates/pins.ts";

export { CLI_PIN_FILES };

const DOCKERFILE = "apps/sandbox-image/image/Dockerfile";
const CLIS_FILE = "apps/sandbox-image/src/clis.ts";
const SHA256 = /^[0-9a-f]{64}$/;
const SHA512 = /^[0-9a-f]{128}$/;
const BUILD_ID = /^\d+$/;

/** Google's official Antigravity CLI manifest base (`t3code`'s `ANTIGRAVITY_CLI_MANIFEST_BASE`, verified in cliPins.test.ts). */
export const ANTIGRAVITY_MANIFEST_BASE =
  "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";
/** Google's official Antigravity CLI release bucket prefix. */
export const ANTIGRAVITY_RELEASE_BUCKET = "https://storage.googleapis.com/antigravity-public/antigravity-cli/";

/** The manifest URLs of Google's Antigravity CLI releases (amd64 for the Workspace image, arm64 for test:docker on arm64). */
export const antigravityManifestUrls = () => ({
  amd64: `${ANTIGRAVITY_MANIFEST_BASE}/linux_amd64.json`,
  arm64: `${ANTIGRAVITY_MANIFEST_BASE}/linux_arm64.json`,
});

export interface AntigravityManifestRelease {
  readonly version: string;
  readonly build: string;
  readonly url: string;
  readonly sha512: string;
}

/**
 * Validates one Google Antigravity CLI manifest JSON (`manifests/linux_amd64.json` or `manifests/linux_arm64.json`),
 * matching `t3code`'s `parseAntigravityCliRelease` while remaining dependency-free for `scripts/land-check.ts`.
 * Note M0: arm64 lives under `linux-arm/cli_linux_arm64.tar.gz`, while x64 lives under `linux-x64/cli_linux_x64.tar.gz`.
 */
export const parseAntigravityManifest = (value: unknown, arch: "x64" | "arm64"): AntigravityManifestRelease | null => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const { version, url, sha512 } = record;
  if (typeof version !== "string" || !EXACT_VERSION.test(version)) return null;
  if (typeof sha512 !== "string") return null;
  const normalizedSha512 = sha512.toLowerCase();
  if (!SHA512.test(normalizedSha512)) return null;
  if (typeof url !== "string") return null;
  const prefix = `${ANTIGRAVITY_RELEASE_BUCKET}${version}-`;
  const suffix = arch === "arm64" ? "/linux-arm/cli_linux_arm64.tar.gz" : "/linux-x64/cli_linux_x64.tar.gz";
  if (!url.startsWith(prefix) || !url.endsWith(suffix)) return null;
  const build = url.slice(prefix.length, url.length - suffix.length);
  if (!BUILD_ID.test(build)) return null;
  return { version, build, url, sha512: normalizedSha512 };
};

/** The npm package and image folder of a CLI installed from npm. */
const NPM: Partial<Record<UpdatableCli, { readonly dir: string; readonly pkg: string }>> = {
  pi: { dir: "apps/sandbox-image/image/cli", pkg: CLIS.pi.package },
  claude: { dir: "apps/sandbox-image/image/claude", pkg: CLIS.claude.package },
};

/** The Dockerfile ARGs a CLI's bump sets (Codex, OpenCode and Antigravity are installed from release tarballs). */
const DOCKERFILE_ARGS: Record<UpdatableCli, ReadonlyArray<string>> = {
  codex: ["CODEX_VERSION", "CODEX_SHA256"],
  pi: [],
  claude: [],
  opencode: ["OPENCODE_VERSION", "OPENCODE_SHA256"],
  antigravity: ["ANTIGRAVITY_VERSION", "ANTIGRAVITY_BUILD", "ANTIGRAVITY_SHA512"],
};
/** The fields of a CLI's entry in clis.ts its bump sets. */
const CLIS_FIELDS: Record<UpdatableCli, ReadonlyArray<string>> = {
  codex: ["version", "sha256", "sha256Arm64"],
  pi: ["version"],
  claude: ["version", "packageVersion", "sdkVersion"],
  opencode: ["version", "sha256", "sha256Arm64"],
  antigravity: ["version", "build", "sha512", "sha512Arm64"],
};

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** `text` with `ARG <name>=<value>`; throws when the Dockerfile has no such default. */
export const withDockerfileArg = (text: string, name: string, value: string): string => {
  const pattern = new RegExp(`^ARG ${escapeRegExp(name)}=.*$`, "m");
  if (!pattern.test(text)) throw new Error(`the Dockerfile has no ARG ${name}=…`);
  return text.replace(pattern, () => `ARG ${name}=${value}`);
};

export const dockerfileArg = (text: string, name: string): string | undefined =>
  new RegExp(`^ARG ${escapeRegExp(name)}=(.*)$`, "m").exec(text)?.[1];

const entryBounds = (source: string, cli: string) => {
  const start = source.indexOf(`\n  ${cli}: {`);
  if (start === -1) throw new Error(`clis.ts has no ${cli} entry`);
  return { start, end: source.indexOf("\n  },", start) };
};

/** `clis.ts`'s source with `fields` of `cli`'s entry set; throws on a field the entry lacks. */
export const withClisFields = (source: string, cli: string, fields: Readonly<Record<string, string>>): string => {
  const { start, end } = entryBounds(source, cli);
  let entry = source.slice(start, end);
  for (const [field, value] of Object.entries(fields)) {
    const pattern = new RegExp(`(\\n[ \\t]+${escapeRegExp(field)}:(?: |\\n[ \\t]+))"[^"]*"`);
    if (!pattern.test(entry)) throw new Error(`clis.ts's ${cli} entry has no ${field}`);
    entry = entry.replace(pattern, (_match, prefix: string) => `${prefix}${JSON.stringify(value)}`);
  }
  return `${source.slice(0, start)}${entry}${source.slice(end)}`;
};

/** A field of `cli`'s entry in clis.ts. */
export const clisField = (source: string, cli: string, field: string): string | undefined => {
  const { start, end } = entryBounds(source, cli);
  return new RegExp(`\\n[ \\t]+${escapeRegExp(field)}:(?: |\\n[ \\t]+)"([^"]*)"`).exec(source.slice(start, end))?.[1];
};

/** A `package.json`'s text with its one dependency `name` at exactly `version`. */
export const withDependency = (text: string, name: string, version: string): string => {
  const json = JSON.parse(text) as { dependencies?: Record<string, string> };
  if (json.dependencies?.[name] === undefined) throw new Error(`package.json does not depend on ${name}`);
  json.dependencies[name] = version;
  return `${JSON.stringify(json, null, 2)}\n`;
};

/** The version a lock installs for `name`. */
export const lockedVersion = (lockText: string, name: string): string | undefined =>
  (JSON.parse(lockText) as { packages?: Record<string, { version?: string }> }).packages?.[`node_modules/${name}`]
    ?.version;

/** The release tarballs of Codex `version` (amd64 for the Workspace image, arm64 for test:docker on an arm64 host). */
export const codexTarballs = (version: string) => ({
  amd64: `https://github.com/openai/codex/releases/download/rust-v${version}/codex-x86_64-unknown-linux-musl.tar.gz`,
  arm64: `https://github.com/openai/codex/releases/download/rust-v${version}/codex-aarch64-unknown-linux-musl.tar.gz`,
});

/** The release tarballs of OpenCode `version` (amd64 for the Workspace image, arm64 for test:docker on an arm64 host). */
export const opencodeTarballs = (version: string) => ({
  amd64: `https://github.com/anomalyco/opencode/releases/download/v${version}/opencode-linux-x64.tar.gz`,
  arm64: `https://github.com/anomalyco/opencode/releases/download/v${version}/opencode-linux-arm64.tar.gz`,
});

/** The six pinned files, by their path from the repo's root. */
export type PinFiles = Readonly<Record<(typeof CLI_PIN_FILES)[number], string>>;

const dockerfileArgPattern = (name: string): RegExp =>
  name.endsWith("_SHA256")
    ? SHA256
    : name.endsWith("_SHA512")
      ? SHA512
      : name.endsWith("_BUILD")
        ? BUILD_ID
        : EXACT_VERSION;

const clisFieldPattern = (field: string): RegExp =>
  field.startsWith("sha256")
    ? SHA256
    : field.startsWith("sha512")
      ? SHA512
      : field === "build"
        ? BUILD_ID
        : EXACT_VERSION;

/**
 * Why `after` is not `before` with only `cli`'s pin moved to `version`, or undefined (F3's field-level check): the
 * Dockerfile's ARG defaults of that CLI, that CLI's fields in clis.ts, and its own package.json dependency; everything
 * else byte for byte. Its npm lock is checked by regenerating it (`applyCliPin`).
 */
export const cliPinRefusal = (
  cli: UpdatableCli,
  version: string,
  before: PinFiles,
  after: PinFiles,
): string | undefined => {
  if (!EXACT_VERSION.test(version)) return `not an exact version: ${version}`;
  // The Dockerfile: only this CLI's ARG defaults, with values of their shape.
  const args = Object.fromEntries(
    DOCKERFILE_ARGS[cli].map((name) => [name, dockerfileArg(after[DOCKERFILE], name) ?? ""]),
  );
  for (const [name, value] of Object.entries(args)) {
    if (!dockerfileArgPattern(name).test(value)) return `the Dockerfile's ${name} is ${JSON.stringify(value)}`;
  }
  if (
    Object.entries(args).reduce((text, [name, value]) => withDockerfileArg(text, name, value), before[DOCKERFILE]) !==
    after[DOCKERFILE]
  ) {
    return `the Dockerfile changes more than ${DOCKERFILE_ARGS[cli].join(", ") || "nothing"}`;
  }
  // clis.ts: only this CLI's fields, with values of their shape.
  const fields = Object.fromEntries(
    CLIS_FIELDS[cli].map((field) => [field, clisField(after[CLIS_FILE], cli, field) ?? ""]),
  );
  for (const [field, value] of Object.entries(fields)) {
    if (!clisFieldPattern(field).test(value)) return `clis.ts's ${cli}.${field} is ${JSON.stringify(value)}`;
  }
  if (withClisFields(before[CLIS_FILE], cli, fields) !== after[CLIS_FILE])
    return `clis.ts changes more than ${cli}'s ${CLIS_FIELDS[cli].join(", ")}`;
  const pinned = cli === "claude" ? fields.packageVersion : fields.version;
  if (pinned !== version) return `clis.ts pins ${cli} at ${pinned}, not ${version}`;
  if (cli === "codex" && args.CODEX_VERSION !== version)
    return `the Dockerfile's CODEX_VERSION is ${args.CODEX_VERSION}, not ${version}`;
  if (cli === "codex" && args.CODEX_SHA256 !== fields.sha256) return "the Dockerfile's CODEX_SHA256 is not clis.ts's";
  if (cli === "opencode" && args.OPENCODE_VERSION !== version)
    return `the Dockerfile's OPENCODE_VERSION is ${args.OPENCODE_VERSION}, not ${version}`;
  if (cli === "opencode" && args.OPENCODE_SHA256 !== fields.sha256)
    return "the Dockerfile's OPENCODE_SHA256 is not clis.ts's";
  if (cli === "antigravity" && args.ANTIGRAVITY_VERSION !== version)
    return `the Dockerfile's ANTIGRAVITY_VERSION is ${args.ANTIGRAVITY_VERSION}, not ${version}`;
  if (cli === "antigravity" && args.ANTIGRAVITY_BUILD !== fields.build)
    return "the Dockerfile's ANTIGRAVITY_BUILD is not clis.ts's";
  if (cli === "antigravity" && args.ANTIGRAVITY_SHA512 !== fields.sha512)
    return "the Dockerfile's ANTIGRAVITY_SHA512 is not clis.ts's";
  // package.json and the lock: only this CLI's, its one dependency at exactly `version`.
  for (const [other, npm] of Object.entries(NPM)) {
    const manifest = `${npm.dir}/package.json` as const;
    const lock = `${npm.dir}/package-lock.json` as const;
    if (other !== cli) {
      if (
        before[manifest as keyof PinFiles] !== after[manifest as keyof PinFiles] ||
        before[lock as keyof PinFiles] !== after[lock as keyof PinFiles]
      )
        return `a ${cli} bump changes ${npm.dir}`;
      continue;
    }
    if (withDependency(before[manifest as keyof PinFiles], npm.pkg, version) !== after[manifest as keyof PinFiles])
      return `${manifest} changes more than ${npm.pkg}`;
    if (lockedVersion(after[lock as keyof PinFiles], npm.pkg) !== version)
      return `${lock} does not install ${npm.pkg}@${version}`;
  }
  return undefined;
};

export interface PinIo {
  /** The sha256 of the file at `url`. */
  readonly sha256Of: (url: string) => Promise<string>;
  /** The sha512 of the file at `url`. */
  readonly sha512Of: (url: string) => Promise<string>;
  /** Fetches and parses a JSON document from `url`. */
  readonly fetchJson: (url: string) => Promise<unknown>;
  /** Rewrites the npm lock in `dir` from its package.json, resolving only (no install, no scripts). */
  readonly relock: (dir: string) => { readonly ok: boolean; readonly output: string };
  /** `npm view <spec> <field>`, or "". */
  readonly npmView: (spec: string, field: string) => string;
}

const hashUrl = async (algorithm: "sha256" | "sha512", url: string): Promise<string> => {
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok || response.body === null) throw new Error(`${url} answered ${response.status}`);
  const hash = createHash(algorithm);
  for await (const chunk of response.body) hash.update(chunk);
  return hash.digest("hex");
};

export const defaultPinIo: PinIo = {
  sha256Of: (url) => hashUrl("sha256", url),
  sha512Of: (url) => hashUrl("sha512", url),
  fetchJson: async (url) => {
    const response = await fetch(url, { headers: { accept: "application/json" }, redirect: "follow" });
    if (!response.ok) throw new Error(`${url} answered ${response.status}`);
    return response.json();
  },
  relock: (dir) => {
    const result = spawnSync("npm", ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"], {
      cwd: dir,
      encoding: "utf8",
    });
    return { ok: result.status === 0, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
  },
  // From outside any workspace: npm warns about workspaces there.
  npmView: (spec, field) =>
    (spawnSync("npm", ["view", spec, field], { cwd: os.tmpdir(), encoding: "utf8" }).stdout ?? "").trim(),
};

/**
 * Moves `cli`'s pin to `version` in the pinned files under `root`: Codex's or OpenCode's ARGs and both tarballs'
 * hashes; Antigravity's ARGs and both platform manifests + verified SHA-512 tarball hashes; pi's or Claude's
 * package.json and npm lock (Claude's SDK follows the adapter, and Claude Code's version is the SDK's npm
 * `claudeCodeVersion`); and clis.ts. Returns the clis.ts fields it set.
 */
export const applyCliPin = async (
  root: string,
  cli: UpdatableCli,
  version: string,
  io: PinIo = defaultPinIo,
): Promise<Record<string, string>> => {
  const file = (relative: string) => path.join(root, relative);
  const edit = (relative: string, change: (text: string) => string) =>
    fs.writeFileSync(file(relative), change(fs.readFileSync(file(relative), "utf8")));
  let fields: Record<string, string>;
  if (cli === "codex") {
    const tarballs = codexTarballs(version);
    const [amd64, arm64] = await Promise.all([io.sha256Of(tarballs.amd64), io.sha256Of(tarballs.arm64)]);
    edit(DOCKERFILE, (text) =>
      withDockerfileArg(withDockerfileArg(text, "CODEX_VERSION", version), "CODEX_SHA256", amd64),
    );
    fields = { version, sha256: amd64, sha256Arm64: arm64 };
  } else if (cli === "opencode") {
    const tarballs = opencodeTarballs(version);
    const [amd64, arm64] = await Promise.all([io.sha256Of(tarballs.amd64), io.sha256Of(tarballs.arm64)]);
    edit(DOCKERFILE, (text) =>
      withDockerfileArg(withDockerfileArg(text, "OPENCODE_VERSION", version), "OPENCODE_SHA256", amd64),
    );
    fields = { version, sha256: amd64, sha256Arm64: arm64 };
  } else if (cli === "antigravity") {
    const urls = antigravityManifestUrls();
    const [rawAmd64, rawArm64] = await Promise.all([io.fetchJson(urls.amd64), io.fetchJson(urls.arm64)]);
    const amd64 = parseAntigravityManifest(rawAmd64, "x64");
    const arm64 = parseAntigravityManifest(rawArm64, "arm64");
    if (amd64 === null) throw new Error(`invalid Antigravity linux_amd64 manifest at ${urls.amd64}`);
    if (arm64 === null) throw new Error(`invalid Antigravity linux_arm64 manifest at ${urls.arm64}`);
    if (amd64.version !== version)
      throw new Error(`Antigravity linux_amd64 manifest is at ${amd64.version}, not ${version}`);
    if (arm64.version !== version)
      throw new Error(`Antigravity linux_arm64 manifest is at ${arm64.version}, not ${version}`);
    if (amd64.build !== arm64.build)
      throw new Error(
        `Antigravity manifests disagree on build id: linux_amd64=${amd64.build}, linux_arm64=${arm64.build}`,
      );
    const [actualAmd64, actualArm64] = await Promise.all([io.sha512Of(amd64.url), io.sha512Of(arm64.url)]);
    if (actualAmd64.toLowerCase() !== amd64.sha512)
      throw new Error(`Antigravity linux_amd64 tarball sha512 mismatch (${amd64.url})`);
    if (actualArm64.toLowerCase() !== arm64.sha512)
      throw new Error(`Antigravity linux_arm64 tarball sha512 mismatch (${arm64.url})`);
    edit(DOCKERFILE, (text) =>
      withDockerfileArg(
        withDockerfileArg(withDockerfileArg(text, "ANTIGRAVITY_VERSION", version), "ANTIGRAVITY_BUILD", amd64.build),
        "ANTIGRAVITY_SHA512",
        amd64.sha512,
      ),
    );
    fields = { version, build: amd64.build, sha512: amd64.sha512, sha512Arm64: arm64.sha512 };
  } else {
    const npm = NPM[cli]!;
    edit(`${npm.dir}/package.json`, (text) => withDependency(text, npm.pkg, version));
    const relocked = io.relock(file(npm.dir));
    if (!relocked.ok) throw new Error(`npm could not lock ${npm.pkg}@${version}: ${relocked.output.slice(-1000)}`);
    const lock = fs.readFileSync(file(`${npm.dir}/package-lock.json`), "utf8");
    const locked = lockedVersion(lock, npm.pkg);
    if (locked !== version) throw new Error(`the lock installs ${npm.pkg}@${String(locked)}, not ${version}`);
    if (cli === "pi") {
      fields = { version };
    } else {
      const sdkVersion = lockedVersion(lock, "@anthropic-ai/claude-agent-sdk");
      if (sdkVersion === undefined) throw new Error("the lock installs no @anthropic-ai/claude-agent-sdk");
      const claudeCode = io.npmView(`@anthropic-ai/claude-agent-sdk@${sdkVersion}`, "claudeCodeVersion");
      if (claudeCode === "")
        throw new Error(`npm names no claudeCodeVersion for @anthropic-ai/claude-agent-sdk@${sdkVersion}`);
      fields = { version: claudeCode, packageVersion: version, sdkVersion };
    }
  }
  edit(CLIS_FILE, (text) => withClisFields(text, cli, fields));
  return fields;
};

/** The npm package whose newest version an npm-distributed CLI bump pins. */
export const latestPackageOf = (cli: Exclude<UpdatableCli, "antigravity">): string =>
  cli === "codex" ? "@openai/codex" : cli === "opencode" ? "@opencode/cli" : NPM[cli]!.pkg;

/** Resolves the newest version of `cli`: Google's manifest for Antigravity, npm `@latest` for Codex/OpenCode/pi/Claude. */
export const resolveLatestCliVersion = async (
  cli: UpdatableCli,
  io: Pick<PinIo, "fetchJson" | "npmView"> = defaultPinIo,
): Promise<string | undefined> => {
  if (cli === "antigravity") {
    const manifest = parseAntigravityManifest(await io.fetchJson(antigravityManifestUrls().amd64), "x64");
    return manifest?.version;
  }
  const pkg = latestPackageOf(cli);
  return io.npmView(`${pkg}@latest`, "version") || undefined;
};
