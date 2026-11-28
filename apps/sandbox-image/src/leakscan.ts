// The Container's credential scanner (step 4a, plan §4.7 with review F3). No Node imports, so the agents Worker can
// import it and run it with the image's Node in the Container.
//
// No credential is sent in to be looked for: each is described by its first few characters (a public format prefix,
// `cms_`, `ghs_`), its length and its SHA-256. The scanner finds every occurrence of a prefix in the files it reads and
// hashes the `length` characters starting there, so a credential is found wherever it sits, whatever surrounds it.
//
// Two uses:
// - before a pull, on the files changed since the last scan (`since`): a hit is moved out of the synced tree into
//   `quarantine` (on the Container's own disk) before computer can pull it, and named in the answer;
// - the leak check (`full`): every file under the roots, and each process's environment and command line.

export interface CredentialPattern {
  /** A short name for the answer (never the value). */
  readonly name: string;
  readonly prefix: string;
  readonly length: number;
  readonly sha256: string;
}

export interface LeakScanInput {
  readonly patterns: ReadonlyArray<CredentialPattern>;
  readonly roots: ReadonlyArray<string>;
  /** Skip files whose mtime is not after this (ms); 0 scans everything. */
  readonly since: number;
  /** Where a file with a hit is moved; none: report only. */
  readonly quarantine?: string;
  /** Also scan /proc/<pid>/environ and cmdline. */
  readonly procs?: boolean;
  /** Path segments never descended into. */
  readonly skip?: ReadonlyArray<string>;
  /**
   * Basenames of known CLI auth files blocked from syncing into `/workspace` (ADR-0051, SPI-1461): matched files are
   * quarantined and reported even when `patterns` is empty.
   */
  readonly blockedFilenames?: ReadonlyArray<string>;
}

/**
 * Known CLI sign-in auth filenames blocked by the sync guard (ADR-0051, SPI-1461, SPI-1466) so accidental copies never
 * sync into `/workspace` or git checkpoints:
 * - Claude Code (Linux, confirmed by SPI-1466 M0 probe): `.credentials.json`, `.claude.json`
 * - Antigravity / Gemini CLI (confirmed by SPI-1460 M0 probe + Gemini CLI defaults): `antigravity-oauth-token`,
 *   `plugin-secrets.json`, `oauth_creds.json`, `google_accounts.json`, `mcp-oauth-tokens.json`,
 *   `mcp-oauth-tokens-v2.json`, `antigravity_oauth_creds.json`, `agy_oauth_creds.json`
 */
export const CLI_AUTH_BLOCKED_FILENAMES: ReadonlyArray<string> = [
  ".credentials.json",
  ".claude.json",
  "antigravity-oauth-token",
  "plugin-secrets.json",
  "oauth_creds.json",
  "google_accounts.json",
  "mcp-oauth-tokens.json",
  "mcp-oauth-tokens-v2.json",
  "antigravity_oauth_creds.json",
  "agy_oauth_creds.json",
];

export interface LeakScanAnswer {
  readonly hits: ReadonlyArray<{ readonly name: string; readonly path: string; readonly quarantined?: string }>;
  readonly files: number;
  readonly bytes: number;
  readonly ms: number;
  /** Files whose read failed part way: their hits found before the failure are in `hits`. */
  readonly errors?: ReadonlyArray<{ readonly path: string; readonly error: string }>;
}

/** The image's Node (the CLI layer's), by absolute path. */
export const IMAGE_NODE = "/usr/local/share/mise/installs/node/26.13.0/bin/node";

/** The scanner, run as `node -e <this> <input JSON>`; prints the answer as one JSON line. */
export const LEAKSCAN_JS = String.raw`
const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
const input = JSON.parse(process.argv[1] ?? process.argv[2]);
const started = Date.now();
const hits = []; let files = 0, bytes = 0;
// Every file is read in chunks (any size: a file too large to read whole is still scanned), each after the last
// overlap bytes of the one before, so a credential across two chunks is found. The chunk bounds the scanner's memory.
const CHUNK = 8 * 1024 * 1024;
const OVERLAP = Math.max(1, ...input.patterns.map((p) => p.length)) - 1;
let chunk;
// A read that fails part way keeps what was found before it, and names the file in "errors".
const errors = [];
const scanFile = (file) => {
  const fd = fs.openSync(file, "r");
  const found = new Set();
  try {
    chunk ??= Buffer.alloc(CHUNK + OVERLAP);
    let carry = 0, position = 0;
    for (;;) {
      const read = fs.readSync(fd, chunk, carry, CHUNK, position);
      if (read <= 0) break;
      position += read; bytes += read;
      const filled = carry + read;
      for (const name of scanBuffer(chunk.subarray(0, filled))) found.add(name);
      carry = Math.min(OVERLAP, filled);
      chunk.copy(chunk, 0, filled - carry, filled);
    }
  } catch (error) {
    errors.push({ path: file, error: String(error && error.message || error) });
  } finally { fs.closeSync(fd); }
  return [...found];
};
const skip = new Set(input.skip ?? []);
const blocked = new Set((input.blockedFilenames ?? []).map((n) => String(n)));
const scanBuffer = (buffer) => {
  const found = [];
  const text = buffer.toString("latin1");
  for (const p of input.patterns) {
    let at = text.indexOf(p.prefix);
    while (at !== -1) {
      const candidate = text.slice(at, at + p.length);
      if (candidate.length === p.length && crypto.createHash("sha256").update(candidate, "latin1").digest("hex") === p.sha256) { found.push(p.name); break; }
      at = text.indexOf(p.prefix, at + 1);
    }
  }
  return found;
};
const visit = (file) => {
  let stat; try { stat = fs.lstatSync(file); } catch { return; }
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    if (skip.has(path.basename(file))) return;
    let names = []; try { names = fs.readdirSync(file); } catch { return; }
    for (const name of names) visit(path.join(file, name));
    return;
  }
  if (!stat.isFile() || stat.mtimeMs <= input.since) return;
  const base = path.basename(file);
  const isBlocked = blocked.has(base);
  const names = [];
  if (isBlocked) names.push("cli-auth-file:" + base);
  if (input.patterns.length > 0) {
    try { names.push(...scanFile(file)); } catch { if (!isBlocked) return; }
    files++;
  } else if (isBlocked) {
    files++;
  }
  if (names.length === 0) return;
  let quarantined;
  if (input.quarantine) {
    try {
      fs.mkdirSync(input.quarantine, { recursive: true, mode: 0o700 });
      quarantined = path.join(input.quarantine, Date.now() + "-" + base);
      fs.copyFileSync(file, quarantined); fs.rmSync(file, { force: true });
    } catch { quarantined = undefined; }
  }
  for (const name of new Set(names)) hits.push({ name, path: file, ...(quarantined ? { quarantined } : {}) });
};
for (const root of input.roots) visit(root);
if (input.procs) {
  for (const pid of fs.readdirSync("/proc").filter((n) => /^\d+$/.test(n))) {
    for (const what of ["environ", "cmdline"]) {
      let buffer; try { buffer = fs.readFileSync("/proc/" + pid + "/" + what); } catch { continue; }
      for (const name of new Set(scanBuffer(buffer))) hits.push({ name, path: "/proc/" + pid + "/" + what });
    }
  }
}
process.stdout.write(JSON.stringify({ hits, files, bytes, ms: Date.now() - started, ...(errors.length > 0 ? { errors } : {}) }) + "\n");
`;

/** argv for the platform's exec: the image's Node running the scanner on `input`. */
export const leakScanArgv = (input: LeakScanInput): ReadonlyArray<string> => [
  IMAGE_NODE,
  "-e",
  LEAKSCAN_JS,
  JSON.stringify(input),
];

/**
 * The shortest credential scanned for by its pattern: a shorter one's unsalted hash, beside its prefix and length in the
 * scanner's argv, could be reversed by search from what any process in the Container may read.
 */
export const MIN_SCANNED_LENGTH = 20;

/** A credential's pattern: its first four characters, its length and its SHA-256 (hex), from Web Crypto. */
export const patternOf = async (name: string, value: string): Promise<CredentialPattern> => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  const sha256 = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return { name, prefix: value.slice(0, 4), length: value.length, sha256 };
};
