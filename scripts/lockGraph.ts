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
