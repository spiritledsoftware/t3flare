// Loads a copy of t3's pinned `GitVcsDriverCore.ts` with the given patches applied and its relative imports rewritten
// to the pinned tree (as build.ts applies patches), inside the package so its dependencies resolve.
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

const SOURCE = "apps/server/src/vcs/GitVcsDriverCore.ts";

export const loadPatchedGitCore = async <Core>(options: {
  readonly here: string;
  readonly patches: ReadonlyArray<string>;
  readonly workPrefix: string;
  readonly expectText: string;
}): Promise<{ readonly work: string; readonly core: Core }> => {
  const t3 = path.resolve(options.here, "../../../t3code");
  const vcs = path.join(t3, "apps/server/src/vcs");
  fs.mkdirSync(path.resolve(options.here, "../dist"), { recursive: true });
  const work = fs.mkdtempSync(path.resolve(options.here, "../dist", options.workPrefix));
  try {
    fs.mkdirSync(path.join(work, path.dirname(SOURCE)), { recursive: true });
    fs.copyFileSync(path.join(t3, SOURCE), path.join(work, SOURCE));
    execFileSync("git", ["init", "-q", work]);
    for (const patch of options.patches) {
      const applied = spawnSync("git", ["apply", "--whitespace=nowarn", patch], { cwd: work, encoding: "utf8" });
      if (applied.stderr !== "") throw new Error(`git apply ${patch}: ${applied.stderr}`);
      if (applied.status !== 0) throw new Error(`git apply ${patch} exited ${String(applied.status)}`);
    }
    const file = path.join(work, SOURCE);
    const text = fs
      .readFileSync(file, "utf8")
      .replace(
        /from "(\.\.?\/[^"]+)"/g,
        (_, specifier: string) => `from ${JSON.stringify(path.resolve(vcs, specifier))}`,
      );
    fs.writeFileSync(file, text);
    if (!text.includes(options.expectText)) throw new Error(`patched core is missing ${options.expectText}`);
    const core = ((await import(/* @vite-ignore */ file)) as { makeGitVcsDriverCore: Core }).makeGitVcsDriverCore;
    return { work, core };
  } catch (error) {
    fs.rmSync(work, { recursive: true, force: true });
    throw error;
  }
};
