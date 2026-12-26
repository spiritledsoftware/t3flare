// The pnpm lock (v9) as a graph: dependency-free, so the trusted update jobs (ADR-0037) read it with plain Node.
// `lock.ts` re-exports it beside `readLock`, which parses the file with `yaml`.

export type Json = Record<string, any>;

export const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "optionalDependencies"] as const;

/** `name@1.2.3(peer@4)(patch_hash=…)` → `name@1.2.3`. */
export const bareKey = (key: string) => key.replace(/^(@?[^@]+@[^(]+).*$/, "$1");

export interface ClosureOptions {
  /**
   * When set, an optional peer edge (`peerDependenciesMeta[dep].optional === true`) is followed only if the dependency's
   * package name is in this set. Omit to follow every edge in the lockfile as recorded.
   */
  readonly optionalPeerNames?: ReadonlySet<string> | undefined;
}

const walkReachable = (
  lock: Json,
  importers: Iterable<string>,
  optionalPeerNames: ReadonlySet<string> | undefined,
  onEdge?: (edgeName: string, key: string) => void,
): Set<string> => {
  const reachable = new Set<string>();
  const visit = (deps: Json | undefined, parentKey: string | undefined) => {
    const peerMeta =
      parentKey !== undefined && optionalPeerNames !== undefined
        ? (lock.packages?.[bareKey(parentKey)]?.peerDependenciesMeta as
            | Record<string, { optional?: boolean }>
            | undefined)
        : undefined;
    for (const [name, entry] of Object.entries(deps ?? {})) {
      const version: string = parentKey === undefined ? entry.version : entry;
      if (version.startsWith("link:")) continue;
      if (optionalPeerNames !== undefined && peerMeta?.[name]?.optional === true && !optionalPeerNames.has(name))
        continue;
      // An alias (`vite: npm:@voidzero-dev/vite-plus-core@…`) records the real package's own key.
      const key = /^\d/.test(version) ? `${name}@${version}` : version;
      onEdge?.(name, key);
      if (reachable.has(key)) continue;
      reachable.add(key);
      const snapshot = lock.snapshots?.[key] as Json | undefined;
      visit(snapshot?.dependencies, key);
      visit(snapshot?.optionalDependencies, key);
    }
  };
  for (const dir of importers) {
    const importer = lock.importers?.[dir] as Json | undefined;
    if (importer === undefined) throw new Error(`the lock has no importer ${dir}`);
    for (const field of DEPENDENCY_FIELDS) visit(importer[field], undefined);
  }
  return reachable;
};

/**
 * The snapshot keys (`name@version(peers…)`) reachable from the given importers: everything those importers install.
 * Workspace links are not followed; list every importer you want.
 */
export const closure = (lock: Json, importers: Iterable<string>, options: ClosureOptions = {}): Set<string> =>
  walkReachable(lock, importers, options.optionalPeerNames);

const NO_OPTIONAL_PEERS: ReadonlySet<string> = new Set();

/**
 * Package names (both alias edge names like `vite` and resolved names like `@voidzero-dev/vite-plus-core`) provided by
 * non-optional-peer dependencies of `importers` in each `(lock, importers)` pair. Used to decide which optional peer
 * edges survive pnpm 12.26+'s pruning of unprovided optional peers.
 */
export const providedPackageNames = (
  sources: ReadonlyArray<{ readonly lock: Json; readonly importers: Iterable<string> }>,
): Set<string> => {
  const names = new Set<string>();
  for (const { lock, importers } of sources) {
    walkReachable(lock, importers, NO_OPTIONAL_PEERS, (edgeName, key) => {
      names.add(edgeName);
      names.add(nameOfKey(key));
    });
  }
  return names;
};

/** Package keys (`name@version`) grouped by name: the versions of each name a lock holds. */
export const versionsByName = (keys: Iterable<string>): Map<string, Set<string>> => {
  const map = new Map<string, Set<string>>();
  for (const key of keys) {
    const [, name, version] = /^(@?[^@]+)@(.+)$/.exec(key) ?? [];
    if (name !== undefined) map.set(name, (map.get(name) ?? new Set()).add(version!));
  }
  return map;
};

/** The `patchedDependencies` key of a `patches/deps` file: `@scope__name@1.2.3.patch` → `@scope/name@1.2.3`. */
export const depPatchKey = (file: string) => file.slice(0, -".patch".length).replace(/^@([^_]+)__/, "@$1/");

/** A package key's name: `@scope/name@1.2.3(peer@4)` → `@scope/name`. */
export const nameOfKey = (key: string) => /^(@?[^@]+)@/.exec(key)?.[1] ?? key;

/** An importer dependency's snapshot key (`version` as the importer records it), or undefined for a link. */
export const importerKey = (name: string, version: string): string | undefined =>
  version.startsWith("link:") ? undefined : /^\d/.test(version) ? `${name}@${version}` : version;

export interface SecurityOverride {
  readonly name: string;
  readonly from: ReadonlyArray<string>;
  readonly to: string;
  readonly why: string;
}

/**
 * Audited security overrides for packages inside t3code's dependency graph (ADR-0030's 2026-12-26 refinement).
 * Each entry activates ONLY when t3code's reachable closure contains at least one declared `from` version, so a future
 * upstream bump past `from` automatically stops emitting the override and never downgrades t3code.
 */
export const SECURITY_OVERRIDES: ReadonlyArray<SecurityOverride> = [
  {
    name: "cross-spawn",
    from: ["7.0.6"],
    to: "7.1.2",
    why: "Dependabot #28 (critical CVE-2026-137199), #43 (high CVE-2026-137198), #44 (high CVE-2026-137197); semver-compatible (7.1.2 already in t3code's lock for pi)",
  },
  {
    name: "dompurify",
    from: ["3.4.17"],
    to: "3.5.2",
    why: "Dependabot #42 (high CVE-2026-144292), #37 (medium); semver-compatible within t3code/apps/web's ^3.4.17",
  },
];

/**
 * Returns the entries in `overrides` that are active for `t3Reachable` (snapshot keys or bare `name@version` keys):
 * an entry is active only when `t3Reachable` contains at least one of its declared `from` versions.
 */
export const activeSecurityOverrides = (
  t3Reachable: Iterable<string>,
  overrides: ReadonlyArray<SecurityOverride> = SECURITY_OVERRIDES,
): Array<SecurityOverride> => {
  const bare = new Set<string>();
  for (const key of t3Reachable) bare.add(bareKey(key));
  return overrides.filter((entry) => entry.from.some((ver) => bare.has(`${entry.name}@${ver}`)));
};

/**
 * Filters `T3_EDGE_PINS` (`parent@ver>target: ver`) for `gen-workspace.ts`: drops pins already defined in t3's own
 * `wsOverrides`, and drops pins whose target package name has an active security override so edge pins never re-pin a
 * vulnerable version.
 */
export const filterT3EdgePins = (
  pins: Readonly<Record<string, string>>,
  wsOverrides: Readonly<Record<string, string>>,
  active: ReadonlyArray<SecurityOverride>,
): Record<string, string> => {
  const overriddenNames = new Set(active.map((entry) => entry.name));
  return Object.fromEntries(
    Object.entries(pins)
      .filter(([pin]) => {
        if (wsOverrides[pin] !== undefined) return false;
        const target = pin.split(">").at(-1)!;
        return !overriddenNames.has(target);
      })
      .sort(([a], [b]) => a.localeCompare(b)),
  );
};

export interface SecurityOverrideAllowance {
  readonly allowedMissing: ReadonlySet<string>;
  readonly allowedExtra: ReadonlySet<string>;
  /** Declared `name@fromVer` keys from active entries that still remain in `mine`. */
  readonly remainingVulnerable: ReadonlyArray<string>;
}

/**
 * Computes which `name@version` keys may be missing from `mine` (`name@fromVer`) and extra in `mine` (`name@toVer`)
 * for a single t3 importer in `verify-lock.ts`. An entry applies only when `theirsRequired` contains at least one
 * declared `from` version, `mine` actually resolved to `name@toVer`, and NO declared `from` version of that entry
 * remains in `mine`.
 */
export const securityOverrideAllowance = (
  theirsRequired: ReadonlySet<string>,
  mine: ReadonlySet<string>,
  overrides: ReadonlyArray<SecurityOverride> = SECURITY_OVERRIDES,
): SecurityOverrideAllowance => {
  const allowedMissing = new Set<string>();
  const allowedExtra = new Set<string>();
  const remainingVulnerable: Array<string> = [];
  for (const entry of activeSecurityOverrides(theirsRequired, overrides)) {
    const surviving = entry.from.map((fromVer) => `${entry.name}@${fromVer}`).filter((fromKey) => mine.has(fromKey));
    if (surviving.length > 0) {
      remainingVulnerable.push(...surviving);
      continue;
    }
    const targetKey = `${entry.name}@${entry.to}`;
    if (!mine.has(targetKey)) continue;
    for (const fromVer of entry.from) {
      const fromKey = `${entry.name}@${fromVer}`;
      if (theirsRequired.has(fromKey)) allowedMissing.add(fromKey);
    }
    allowedExtra.add(targetKey);
  }
  return { allowedMissing, allowedExtra, remainingVulnerable };
};
