// SPI-1168: preloaded into claude-agent-acp (t3flare-claude-agent-acp): the model handle leaves its environment before it
// runs, so the claude it starts, and claude's Bash, hooks and helpers, never inherit it. The process's own start
// environment (/proc/<pid>/environ) keeps it for the handle helper (t3flare-claude-handle).
// SPI-1466: redirects `/etc/claude-code/managed-settings.json` reads inside claude-agent-acp's own Node process to this
// process's `/var/lib/t3flare/cli/${T3FLARE_EXEC}/managed-settings.json` because `@anthropic-ai/claude-agent-sdk`'s
// `resolveSettings()` does not execute `policyHelper` (unlike the native `claude` binary, which runs
// `t3flare-claude-policy`). Concurrent direct CLI sign-in and Model-relay sessions in one Container therefore each see
// their own managed settings without clobbering `/etc/claude-code/managed-settings.json`.
delete process.env.T3FLARE_MODEL_HANDLE;

const fs = require("node:fs");
const fsPromises = require("node:fs/promises");
const mod = require("node:module");
const path = require("node:path");
const { fileURLToPath } = require("node:url");
const util = require("node:util");

const execId = process.env.T3FLARE_EXEC;
if (typeof execId === "string" && /^[A-Za-z0-9_-]+$/.test(execId)) {
  const TARGET = "/etc/claude-code/managed-settings.json";
  const LOCAL = `/var/lib/t3flare/cli/${execId}/managed-settings.json`;
  const mapPath = (value) => {
    let resolved;
    if (typeof value === "string") {
      resolved = value;
    } else if (Buffer.isBuffer(value)) {
      resolved = value.toString("utf8");
    } else if (value instanceof URL && value.protocol === "file:") {
      try {
        resolved = fileURLToPath(value);
      } catch {
        return value;
      }
    } else {
      return value;
    }
    return path.posix.normalize(resolved) === TARGET ? LOCAL : value;
  };
  const wrapFs = (original) => {
    const wrapped = function redirectedFs(target, ...rest) {
      return original.call(this, mapPath(target), ...rest);
    };
    if (typeof original.native === "function") {
      wrapped.native = wrapFs(original.native);
    }
    const customPromisify = original[util.promisify.custom];
    if (typeof customPromisify === "function") {
      wrapped[util.promisify.custom] = function redirectedFsPromisify(target, ...rest) {
        return customPromisify.call(this, mapPath(target), ...rest);
      };
    }
    return wrapped;
  };
  for (const name of [
    "readFileSync",
    "readFile",
    "statSync",
    "stat",
    "lstatSync",
    "lstat",
    "realpathSync",
    "realpath",
    "existsSync",
    "accessSync",
    "access",
    "openSync",
    "open",
  ]) {
    if (typeof fs[name] === "function") {
      fs[name] = wrapFs(fs[name]);
    }
  }
  for (const name of ["readFile", "stat", "lstat", "realpath", "access", "open"]) {
    if (typeof fsPromises[name] === "function") {
      fsPromises[name] = wrapFs(fsPromises[name]);
    }
    if (fs.promises && fs.promises !== fsPromises && typeof fs.promises[name] === "function") {
      fs.promises[name] = wrapFs(fs.promises[name]);
    }
  }
  mod.syncBuiltinESMExports();
}
