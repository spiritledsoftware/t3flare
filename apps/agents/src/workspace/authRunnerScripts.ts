// Container-side scripts for the Auth runner and ephemeral 0600 CLI auth materialization (ADR-0051, SPI-1461).
// No Node imports: the agents Worker imports these and runs them inside the Container with `IMAGE_NODE`, passing all
// sensitive payloads (opaque auth file bytes, OAuth callback URLs) over stdin so nothing appears in `/proc/*/cmdline`
// or `/proc/*/environ`.
import {
  DEFAULT_CALLBACK_TIMEOUT_MS,
  MAX_CALLBACK_TIMEOUT_MS,
  MIN_CALLBACK_TIMEOUT_MS,
} from "@t3flare/harness-registry";
import { IMAGE_NODE } from "@t3flare/sandbox-image/leakscan";
import { CLI_HOMES, cliHomeOf, isProcessMarker } from "@t3flare/sandbox-image/process";

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/**
 * Node script run inside a Container to materialize opaque auth files at mode `0600` (with every created parent
 * directory at mode `0700`) strictly inside `input.root` (under `/var/lib/t3flare/cli/`). Refuses symlinks at every
 * path component and uses `O_NOFOLLOW` on file writes. Reads JSON `{ root, files }` from stdin.
 */
export const MATERIALIZE_AUTH_SCRIPT = String.raw`
const fs = require("node:fs"), path = require("node:path");
const raw = fs.readFileSync(0, "utf8");
const input = JSON.parse(raw);
const CLI_ROOT = "/var/lib/t3flare/cli";
const root = input.root;
if (typeof root !== "string" || !root.startsWith(CLI_ROOT + "/") || root.includes("\0") || root.includes("..")) {
  throw new Error("invalid ephemeral auth root");
}
const ensureDir0700 = (dir) => {
  try {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error("refusing non-directory or symlink: " + dir);
    fs.chmodSync(dir, 0o700);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      fs.mkdirSync(dir, { mode: 0o700 });
      fs.chmodSync(dir, 0o700);
    } else {
      throw err;
    }
  }
};
fs.mkdirSync(CLI_ROOT, { recursive: true, mode: 0o700 });
const rootSub = root.slice(CLI_ROOT.length + 1).split("/").filter(Boolean);
let curRoot = CLI_ROOT;
for (const seg of rootSub) {
  if (seg === "." || seg === "..") throw new Error("invalid root segment");
  curRoot = path.join(curRoot, seg);
  ensureDir0700(curRoot);
}
const rootReal = fs.realpathSync(root);
const files = input.files && typeof input.files === "object" ? input.files : {};
for (const [relPath, b64] of Object.entries(files)) {
  if (typeof relPath !== "string" || relPath.length === 0 || relPath.startsWith("/") || relPath.includes("\\") || relPath.includes("\0")) {
    throw new Error("invalid relative auth file path");
  }
  const parts = relPath.split("/").filter((s) => s !== "" && s !== ".");
  if (parts.length === 0 || parts.some((s) => s === ".." || s === "__proto__")) {
    throw new Error("path traversal or reserved segment in auth file path");
  }
  let dir = root;
  for (let i = 0; i < parts.length - 1; i++) {
    dir = path.join(dir, parts[i]);
    ensureDir0700(dir);
  }
  const target = path.join(dir, parts[parts.length - 1]);
  try {
    const st = fs.lstatSync(target);
    if (st.isSymbolicLink() || st.isDirectory()) throw new Error("refusing symlink or directory at auth file target");
  } catch (err) {
    if (!err || err.code !== "ENOENT") throw err;
  }
  const parentReal = fs.realpathSync(dir);
  if (parentReal !== rootReal && !parentReal.startsWith(rootReal + "/")) {
    throw new Error("resolved auth directory escaped ephemeral root");
  }
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(target, flags, 0o600);
  try {
    const buf = Buffer.from(String(b64), "base64");
    fs.writeSync(fd, buf, 0, buf.length, 0);
    fs.fchmodSync(fd, 0o600);
  } finally {
    fs.closeSync(fd);
  }
}
process.stdout.write(JSON.stringify({ ok: true }) + "\n");
`;

/**
 * Node script run inside the Auth runner Container on process exit to capture specified opaque auth files (or all
 * regular non-symlink files under a relative root directory inside `input.root`), enforcing `input.maxBytes`
 * (`MAX_CLI_SIGN_IN_BYTES`). Reads JSON `{ root, captureRoot, captureFiles, maxBytes }` from stdin.
 */
export const CAPTURE_AUTH_SCRIPT = String.raw`
const fs = require("node:fs"), path = require("node:path");
const raw = fs.readFileSync(0, "utf8");
const input = JSON.parse(raw);
const CLI_ROOT = "/var/lib/t3flare/cli";
const root = input.root;
const maxBytes = Number(input.maxBytes || 0);
const fail = (error) => {
  process.stdout.write(JSON.stringify({ ok: false, error: String(error) }) + "\n");
  process.exit(0);
};
if (typeof root !== "string" || !root.startsWith(CLI_ROOT + "/") || root.includes("\0") || root.includes("..")) {
  fail("invalid ephemeral auth root");
}
let rootStat;
try {
  rootStat = fs.lstatSync(root);
} catch {
  process.stdout.write(JSON.stringify({ ok: true, files: {}, totalBytes: 0 }) + "\n");
  process.exit(0);
}
if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
  fail("ephemeral auth root is not a regular directory");
}
const rootReal = fs.realpathSync(root);
const files = {};
let totalBytes = 0;

const readSafeFile = (relPath) => {
  if (typeof relPath !== "string" || relPath.length === 0 || relPath.startsWith("/") || relPath.includes("\\") || relPath.includes("\0")) {
    throw new Error("invalid capture path");
  }
  const parts = relPath.split("/").filter((s) => s !== "" && s !== ".");
  if (parts.length === 0 || parts.some((s) => s === ".." || s === "__proto__")) {
    throw new Error("path traversal or reserved segment in capture path");
  }
  const normalized = parts.join("/");
  if (Object.prototype.hasOwnProperty.call(files, normalized)) return;
  let cur = root;
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i]);
    let st;
    try { st = fs.lstatSync(cur); } catch (err) {
      if (err && err.code === "ENOENT") return;
      throw err;
    }
    if (st.isSymbolicLink()) return;
    if (i < parts.length - 1) {
      if (!st.isDirectory()) return;
    } else {
      if (!st.isFile()) return;
    }
  }
  const resolved = fs.realpathSync(cur);
  if (!resolved.startsWith(rootReal + "/")) {
    throw new Error("captured file escaped ephemeral root");
  }
  const buf = fs.readFileSync(cur);
  totalBytes += buf.length;
  if (maxBytes > 0 && totalBytes > maxBytes) {
    throw new Error("captured CLI sign-in files exceed MAX_CLI_SIGN_IN_BYTES (" + maxBytes + " bytes)");
  }
  Object.defineProperty(files, normalized, {
    value: buf.toString("base64"),
    enumerable: true,
    writable: true,
    configurable: true,
  });
};

const walkDir = (relDir) => {
  const full = relDir === "" ? root : path.join(root, relDir);
  let st;
  try { st = fs.lstatSync(full); } catch (err) {
    if (err && err.code === "ENOENT") return;
    throw err;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return;
  const entries = fs.readdirSync(full);
  entries.sort();
  for (const name of entries) {
    const childRel = relDir === "" ? name : relDir + "/" + name;
    const childFull = path.join(full, name);
    let childStat;
    try { childStat = fs.lstatSync(childFull); } catch { continue; }
    if (childStat.isSymbolicLink()) continue;
    if (childStat.isDirectory()) walkDir(childRel);
    else if (childStat.isFile()) readSafeFile(childRel);
  }
};

try {
  if (typeof input.captureRoot === "string") {
    let end = input.captureRoot.length;
    while (end > 0 && input.captureRoot.charCodeAt(end - 1) === 47) end -= 1;
    const trimmed = input.captureRoot.slice(0, end);
    if (trimmed === "" || trimmed === ".") {
      walkDir("");
    } else {
      if (trimmed.startsWith("/") || trimmed.includes("\\") || trimmed.includes("\0")) {
        throw new Error("invalid capture root");
      }
      const segs = trimmed.split("/").filter((s) => s !== "" && s !== ".");
      if (segs.some((s) => s === "..")) throw new Error("path traversal in capture root");
      walkDir(segs.join("/"));
    }
  }
  if (Array.isArray(input.captureFiles)) {
    for (const rel of input.captureFiles) readSafeFile(rel);
  }
  process.stdout.write(JSON.stringify({ ok: true, files, totalBytes }) + "\n");
} catch (err) {
  fail(err && err.message ? err.message : String(err));
}
`;

/**
 * Node script run inside the Auth runner Container to deliver a validated loopback OAuth callback URL via a
 * proxy-free local `GET` (`agent: false`, no redirect following, no query logging). Reads JSON `{ url, timeoutMs }`
 * from stdin.
 */
export const CALLBACK_FORWARD_SCRIPT = `
const fs = require("node:fs"), http = require("node:http");
const raw = fs.readFileSync(0, "utf8");
const input = JSON.parse(raw);
const rawUrl = String(input.url || "");
const rawTimeout = input.timeoutMs === undefined ? ${DEFAULT_CALLBACK_TIMEOUT_MS} : Number(input.timeoutMs);
const finish = (obj) => {
  process.stdout.write(JSON.stringify(obj) + "\\n");
  process.exit(0);
};
if (!Number.isFinite(rawTimeout) || rawTimeout < ${MIN_CALLBACK_TIMEOUT_MS} || rawTimeout > ${MAX_CALLBACK_TIMEOUT_MS}) {
  finish({ ok: false, error: "loopback callback timeoutMs must be between MIN_CALLBACK_TIMEOUT_MS (${MIN_CALLBACK_TIMEOUT_MS} ms) and MAX_CALLBACK_TIMEOUT_MS (${MAX_CALLBACK_TIMEOUT_MS} ms)" });
}
const timeoutMs = Math.floor(rawTimeout);
if (rawUrl.includes("#") || !/^http:\\/\\/127\\.0\\.0\\.1:(\\d+)(\\/|$|\\?)/i.test(rawUrl)) {
  finish({ ok: false, error: "invalid loopback callback URL" });
}
let parsed;
try { parsed = new URL(rawUrl); } catch {
  finish({ ok: false, error: "invalid loopback callback URL" });
}
const port = Number(parsed.port);
if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1" || !Number.isInteger(port) || port < 1024 || port > 65535 || parsed.username !== "" || parsed.password !== "" || parsed.hash !== "") {
  finish({ ok: false, error: "invalid loopback callback URL" });
}
let settled = false;
const done = (obj) => {
  if (settled) return;
  settled = true;
  clearTimeout(timer);
  finish(obj);
};
const req = http.request(
  {
    protocol: "http:",
    hostname: "127.0.0.1",
    port,
    path: parsed.pathname + parsed.search,
    method: "GET",
    agent: false,
  },
  (res) => {
    res.once("error", () => done({ ok: false, error: "loopback callback response stream failed" }));
    res.once("end", () => {
      const status = res.statusCode || 0;
      if (status >= 200 && status < 300) done({ ok: true, status });
      else done({ ok: false, status, error: "loopback callback returned HTTP " + status });
    });
    res.resume();
  },
);
const timer = setTimeout(() => {
  req.destroy();
  done({ ok: false, error: "loopback callback timed out" });
}, timeoutMs);
req.once("error", (err) => {
  const code = err && err.code ? String(err.code) : "EIO";
  done({ ok: false, error: "loopback callback request failed (" + code + ")" });
});
req.end();
`;

/** `argv` for running `MATERIALIZE_AUTH_SCRIPT` inside a Container with JSON on stdin. */
export const materializeAuthArgv = (): ReadonlyArray<string> => [IMAGE_NODE, "-e", MATERIALIZE_AUTH_SCRIPT];

/** `argv` for running `CAPTURE_AUTH_SCRIPT` inside the Auth runner Container with JSON on stdin. */
export const captureAuthArgv = (): ReadonlyArray<string> => [IMAGE_NODE, "-e", CAPTURE_AUTH_SCRIPT];

/** `argv` for running `CALLBACK_FORWARD_SCRIPT` inside the Auth runner Container with JSON on stdin. */
export const callbackForwardArgv = (): ReadonlyArray<string> => [IMAGE_NODE, "-e", CALLBACK_FORWARD_SCRIPT];

/** `argv` for removing a process's ephemeral Container-local home and any auth staging directory. */
export const cleanupHomeArgv = (marker: string): ReadonlyArray<string> => {
  if (!isProcessMarker(marker)) throw new Error(`t3flare: bad process marker ${marker}`);
  return ["/usr/bin/rm", "-rf", "--", cliHomeOf(marker), `${CLI_HOMES}/.auth-${marker}`];
};

/**
 * The bash wrapper for the Auth runner's one-shot interactive process: no `/workspace` setup, disables core dumps,
 * ensures `/var/lib/t3flare/cli/<marker>` exists at `0700`, `cd`s into it, and becomes `setsid --wait <argv…>` so
 * `KILL_SCRIPT` can signal the whole session tree by `T3FLARE_EXEC=<marker>`.
 */
export const authRunnerProcessCommand = (input: {
  readonly marker: string;
  readonly argv: ReadonlyArray<string>;
}): string => {
  if (!isProcessMarker(input.marker)) throw new Error(`t3flare: bad process marker ${input.marker}`);
  if (input.argv.length === 0 || !input.argv[0]!.startsWith("/")) {
    throw new Error("t3flare: an Auth runner process binary must be an absolute path");
  }
  const home = cliHomeOf(input.marker);
  return [
    "set -u",
    "exec 3>&1 1>&2",
    "ulimit -c 0",
    "unset BASH_ENV",
    `/usr/bin/mkdir -p -m 700 ${quote(CLI_HOMES)} ${quote(home)}`,
    `/usr/bin/chmod 700 ${quote(home)}`,
    `cd -- ${quote(home)}`,
    "exec 1>&3 3>&-",
    `exec -a setsid /usr/bin/setsid --wait ${input.argv.map(quote).join(" ")}`,
  ].join("\n");
};
