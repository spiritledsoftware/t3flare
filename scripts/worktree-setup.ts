// @effect-diagnostics globalConsole:off nodeBuiltinImport:off
// Sets up or repairs this checkout's `t3code` submodule (ADR-0030's SPI-1335 refinement; scripts/lib/worktreeSetup.ts),
// then configures the ADR merge driver (ADR-0030's SPI-1401 refinement; scripts/lib/adrMergeDriver.ts). Run it first in
// a new git worktree; `pnpm run check` runs it first too. Plain node, no dependencies: nothing is installed yet.
//
//   node scripts/worktree-setup.ts [root]
//     silent when healthy and configured; one line when it populated, repaired, or configured;
//     exit 1 when setup, repair, or configuration failed
//
// Defaults to the checkout this script is in, not the working directory: inside a broken t3code, git cannot tell.
import * as path from "node:path";

import { configureAdrMergeDriver } from "./lib/adrMergeDriver.ts";
import { worktreeSetup } from "./lib/worktreeSetup.ts";

const PREFIX = "t3code setup:";
const root = process.argv[2] ? path.resolve(process.argv[2]) : path.resolve(import.meta.dirname, "..");
const result = worktreeSetup(root);
if (result.kind === "repaired" || result.kind === "populated") console.log(`${PREFIX} ${result.message}`);
if (result.kind === "failed") {
  console.error(`${PREFIX} ${result.message}`);
  process.exit(1);
}

const DRIVER_PREFIX = "ADR merge driver:";
const driver = configureAdrMergeDriver(root);
if (driver.kind === "configured") console.log(`${DRIVER_PREFIX} ${driver.message}`);
if (driver.kind === "failed") {
  console.error(`${DRIVER_PREFIX} ${driver.message}`);
  process.exit(1);
}
