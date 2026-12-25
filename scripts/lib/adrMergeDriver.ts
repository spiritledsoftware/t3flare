// @effect-diagnostics nodeBuiltinImport:off
// Configures the ADR merge driver (SPI-1401; scripts/adr-merge.ts, scripts/lib/adrMerge.ts) that `.gitattributes`
// names for `docs/adr/*.md`. `node scripts/worktree-setup.ts` runs it, so every checkout that ran setup has it.
//
// Plain Node, no dependencies: it runs before anything is installed.
import * as fs from "node:fs";
import * as path from "node:path";

import { git, resolveGitDirsFast } from "./worktreeSetup.ts";

/**
 * The ADR merge driver (SPI-1401) that `.gitattributes` names for `docs/adr/*.md`. git runs a merge driver through the
 * shell from the worktree's top level, so the relative path is that worktree's own script, and every worktree shares
 * the one config. A checkout without the script (an older commit) gets git's own text merge, as with no driver.
 */
export const ADR_MERGE_DRIVER = {
  name: "ADR append: two appends at an ADR's end join, ours then theirs (scripts/adr-merge.ts)",
  driver:
    "if [ -f scripts/adr-merge.ts ]; then node scripts/adr-merge.ts %O %A %B %L %P %S %X %Y; else git merge-file --marker-size=%L -L %X -L %S -L %Y %A %O %B; fi",
} as const;

export type MergeDriverResult =
  | { readonly kind: "unchanged" }
  | { readonly kind: "configured"; readonly message: string }
  | { readonly kind: "failed"; readonly message: string };

/** Unescapes a single git-config value (plain or double-quoted) for the common fast path. */
const parseSimpleGitConfigValue = (raw: string): string | undefined => {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "";
  if (trimmed.endsWith("\\")) return undefined; // Line continuation: fall back to git config.
  if (trimmed.startsWith('"')) {
    if (!trimmed.endsWith('"') || trimmed.length < 2) return undefined;
    let out = "";
    for (let i = 1; i < trimmed.length - 1; i++) {
      const ch = trimmed[i]!;
      if (ch === "\\") {
        const next = trimmed[++i];
        if (next === '"' || next === "\\") out += next;
        else return undefined;
      } else if (ch === '"') {
        return undefined;
      } else {
        out += ch;
      }
    }
    return out;
  }
  if (/[#;"]/.test(trimmed)) return undefined;
  return trimmed;
};

/**
 * Fast zero-subprocess check of `<common-dir>/config` for `merge.adr-append.{name,driver}`.
 * Returns `true` only when both entries match `ADR_MERGE_DRIVER` unambiguously; returns `false` to fall back to `git`.
 */
const isAdrMergeDriverConfiguredFast = (root: string): boolean => {
  const dirs = resolveGitDirsFast(root);
  if (dirs === undefined) return false;
  let text: string;
  try {
    text = fs.readFileSync(path.join(dirs.commonDir, "config"), "utf8");
  } catch {
    return false;
  }
  // Bail out to `git config` when config includes or per-worktree config could override values.
  if (/^\s*\[include(?:If\b|])/im.test(text) || /^\s*worktreeConfig\s*=/im.test(text)) return false;

  let inSection = false;
  let name: string | undefined;
  let driver: string | undefined;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#") || line.startsWith(";")) continue;
    if (line.startsWith("[")) {
      const section = /^\[merge\s+"([^"]+)"\]$/i.exec(line);
      inSection = section?.[1] === "adr-append";
      continue;
    }
    if (!inSection) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim().toLowerCase();
    const val = parseSimpleGitConfigValue(line.slice(eq + 1));
    if (val === undefined) return false;
    if (key === "name") name = val;
    else if (key === "driver") driver = val;
  }
  return name === ADR_MERGE_DRIVER.name && driver === ADR_MERGE_DRIVER.driver;
};

/** Sets `merge.adr-append.*` in the repository config of the checkout at `root`. Already set: writes nothing. */
export const configureAdrMergeDriver = (root: string): MergeDriverResult => {
  if (isAdrMergeDriverConfiguredFast(root)) return { kind: "unchanged" };
  const wanted = Object.entries(ADR_MERGE_DRIVER).filter(
    ([key, value]) => git(["-C", root, "config", "--local", "--get", `merge.adr-append.${key}`]).out !== value,
  );
  if (wanted.length === 0) return { kind: "unchanged" };
  for (const [key, value] of wanted) {
    const set = git(["-C", root, "config", "--local", `merge.adr-append.${key}`, value]);
    if (!set.ok) return { kind: "failed", message: `could not set merge.adr-append.${key}: ${set.err}` };
  }
  return {
    kind: "configured",
    message: "set merge.adr-append for docs/adr/*.md: two appends at an ADR's end now join in a rebase",
  };
};
