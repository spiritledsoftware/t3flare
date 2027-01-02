// @effect-diagnostics nodeBuiltinImport:off
import * as fs from "node:fs";
import * as path from "node:path";

import { versionAgreement, webScripts } from "./versionAgreement.ts";

/** Apply acceptance step 2c to the existing web build before deciding whether to reuse it. */
export const webBuildMatches = (directory: string, serverVersion: string): boolean => {
  try {
    const root = fs.realpathSync(directory);
    const read = (file: string) => {
      const resolved = fs.realpathSync(path.join(root, file));
      if (!resolved.startsWith(root + path.sep)) throw new Error("Outside the web build");
      return fs.readFileSync(resolved, "utf8");
    };
    const scripts = webScripts(read("index.html")).map(read);
    return versionAgreement({ tag: null, serverVersion, scripts }).webAppVersion;
  } catch {
    // A missing or incomplete build needs prepare:web too.
    return false;
  }
};
