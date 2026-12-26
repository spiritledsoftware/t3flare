// @effect-diagnostics globalConsole:off nodeBuiltinImport:off
// Checks the root pnpm-lock.yaml against t3code's (ADR-0030):
//
//  - every t3 importer installs exactly what it installs in t3's lock (the transitive closure, by name@version;
//    peer and patch suffixes aside);
//  - one copy of `effect`, which duplicate copies break (schema decoding);
//  - every version t3 patches that our install contains is patched, and so is every `patches/deps` key.
//
//   node scripts/verify-lock.ts [--list]     prints one JSON line; exit 1 on any failure
import * as fs from "node:fs";
import * as path from "node:path";
import { parse } from "yaml";
import {
  activeSecurityOverrides,
  bareKey,
  closure,
  depPatchKey,
  providedPackageNames,
  readLock,
  securityOverrideAllowance,
  versionsByName,
  type Json,
} from "./lock.ts";

const root = path.resolve(import.meta.dirname, "..");
const PREFIX = "t3code/";
const ours = readLock(path.join(root, "pnpm-lock.yaml")).main;
const t3 = readLock(path.join(root, "t3code/pnpm-lock.yaml")).main;
const failures: Array<string> = [];

// Peer choices that sharing one workspace with our packages moves, each explained. pnpm satisfies an unmet peer with
// the highest version already in the graph, and our packages bring newer ones; an override does not reach a peer.
// Anything not listed here fails.
const PEER_DRIFT: ReadonlyArray<{ readonly t3: ReadonlyArray<string>; readonly ours: RegExp; readonly why: string }> = [
  {
    t3: ["@anthropic-ai/sdk@0.93.0"],
    ours: /^(@anthropic-ai\/sdk@0\.129\.0|standardwebhooks@1\.1\.1|@stablelib\/base64@1\.0\.1|fast-sha256@1\.3\.0)$/,
    why: "the peer of @anthropic-ai/claude-agent-sdk (a stub in the Worker); pi-ai pins 0.129.0",
  },
  {
    t3: ["supports-color@8.1.1", "has-flag@4.0.0"],
    ours: /^supports-color@10\.2\.2$/,
    why: "debug's optional peer, which only colours its output",
  },
  {
    t3: ["typescript@6.0.3"],
    ours: /^(typescript|@typescript\/typescript-[\w-]+)@7\.0\.2$/,
    why: "build tools' peer, from our root's typescript (effect-tsgo); Bun resolved 7.0.2 too",
  },
];
const driftT3 = new Set(PEER_DRIFT.flatMap((drift) => drift.t3));
const driftOurs = (key: string) => PEER_DRIFT.some((drift) => drift.ours.test(key));

// A `file:` dependency (a tarball in t3's tree) is keyed by its path from the lock's root, which is `t3code/` in ours.
const fromOurRoot = (key: string) => (key.startsWith("file:") ? `file:${PREFIX}${key.slice("file:".length)}` : key);

// t3's importers: the same closure, modulo optional peers that only t3's excluded apps (mobile, desktop, docs) provide.
// pnpm 12.26+ drops optional peers when nothing in our workspace provides them; an optional peer whose package name IS
// provided by a non-optional-peer dependency in our workspace is still checked.
const providedNames = providedPackageNames([{ lock: ours, importers: Object.keys(ours.importers) }]);
const t3Importers = Object.keys(ours.importers).filter((dir) => dir.startsWith(PREFIX));
let compared = 0;
const t3RequiredAll = new Set<string>();
for (const dir of t3Importers) {
  const t3Dir = dir.slice(PREFIX.length);
  const theirsRequired = new Set(
    [...closure(t3, [t3Dir], { optionalPeerNames: providedNames })].map((key) => fromOurRoot(bareKey(key))),
  );
  for (const key of theirsRequired) t3RequiredAll.add(key);
  const theirsAll = new Set([...closure(t3, [t3Dir])].map((key) => fromOurRoot(bareKey(key))));
  const mine = new Set([...closure(ours, [dir])].map(bareKey));
  compared += theirsRequired.size;
  const { allowedMissing, allowedExtra, remainingVulnerable } = securityOverrideAllowance(theirsRequired, mine);
  if (remainingVulnerable.length > 0) {
    failures.push(`${dir}: security override left vulnerable version installed: ${remainingVulnerable.join(", ")}`);
  }
  const missing = [...theirsRequired].filter((key) => !mine.has(key) && !driftT3.has(key) && !allowedMissing.has(key));
  const extra = [...mine].filter((key) => !theirsAll.has(key) && !driftOurs(key) && !allowedExtra.has(key));
  if (missing.length > 0 || extra.length > 0) {
    failures.push(
      `${dir}: t3 installs but we do not: ${missing.join(", ") || "-"}; we install but t3 does not: ${extra.join(", ") || "-"}`,
    );
  }
}

// One effect.
const names = versionsByName(Object.keys(ours.packages ?? {}));
const effect = [...(names.get("effect") ?? [])];
if (effect.length !== 1) failures.push(`effect resolves to ${effect.length} versions: ${effect.join(", ")}`);

// Patches & active security overrides across the whole lock.
const installed = new Set([...closure(ours, Object.keys(ours.importers))].map(bareKey));
for (const entry of activeSecurityOverrides(t3RequiredAll)) {
  for (const fromVer of entry.from) {
    const fromKey = `${entry.name}@${fromVer}`;
    if (installed.has(fromKey)) {
      failures.push(`security override for ${entry.name} left ${fromKey} installed in the root lock`);
    }
  }
}
const patched = new Set(Object.keys(ours.patchedDependencies ?? {}));
const t3Patches = Object.keys(
  (parse(fs.readFileSync(path.join(root, "t3code/pnpm-workspace.yaml"), "utf8")) as Json).patchedDependencies ?? {},
);
for (const key of t3Patches)
  if (installed.has(key) && !patched.has(key)) failures.push(`t3 patches ${key}, which we install unpatched`);
for (const file of fs.readdirSync(path.join(root, "patches/deps")).filter((name) => name.endsWith(".patch"))) {
  const key = depPatchKey(file);
  if (!patched.has(key)) failures.push(`patches/deps/${file} is not in the lock's patchedDependencies`);
}

// For information: names both locks hold, at versions t3's lock does not have.
const t3Names = versionsByName(Object.keys(t3.packages ?? {}));
const differing: Array<string> = [];
for (const [name, versions] of names) {
  const theirs = t3Names.get(name);
  if (theirs !== undefined && [...versions].some((v) => !theirs.has(v))) {
    differing.push(`${name}: ours ${[...versions].join(", ")}; t3 ${[...theirs].join(", ")}`);
  }
}

console.log(
  JSON.stringify({
    t3Importers: t3Importers.length,
    t3ClosureEntries: compared,
    effectCopies: effect,
    patches: patched.size,
    sharedNamesAtOtherVersions: differing.length,
    failures: failures.length,
  }),
);
if (process.argv.includes("--list")) for (const line of differing) console.log(`  ${line}`);
for (const failure of failures) console.error(`FAIL ${failure}`);
process.exit(failures.length === 0 ? 0 : 1);
