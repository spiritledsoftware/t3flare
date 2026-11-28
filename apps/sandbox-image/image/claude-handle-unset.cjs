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

const execId = process.env.T3FLARE_EXEC;
if (typeof execId === "string" && /^[A-Za-z0-9._-]+$/.test(execId) && !execId.includes("..")) {
  const TARGET = "/etc/claude-code/managed-settings.json";
  const LOCAL = `/var/lib/t3flare/cli/${execId}/managed-settings.json`;
  const mapPath = (value) => (value === TARGET ? LOCAL : value);
  for (const name of [
    "readFileSync",
    "readFile",
    "statSync",
    "stat",
    "lstatSync",
    "lstat",
    "existsSync",
    "accessSync",
    "access",
    "openSync",
    "open",
  ]) {
    if (typeof fs[name] === "function") {
      const original = fs[name];
      fs[name] = function redirectedFs(target, ...rest) {
        return original.call(this, mapPath(target), ...rest);
      };
    }
  }
  for (const name of ["readFile", "stat", "lstat", "access", "open"]) {
    if (typeof fsPromises[name] === "function") {
      const original = fsPromises[name];
      fsPromises[name] = function redirectedFsPromise(target, ...rest) {
        return original.call(this, mapPath(target), ...rest);
      };
    }
    if (fs.promises && fs.promises !== fsPromises && typeof fs.promises[name] === "function") {
      const original = fs.promises[name];
      fs.promises[name] = function redirectedFsPromise(target, ...rest) {
        return original.call(this, mapPath(target), ...rest);
      };
    }
  }
  mod.syncBuiltinESMExports();
}
