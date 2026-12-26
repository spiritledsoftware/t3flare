// @effect-diagnostics globalConsole:off nodeBuiltinImport:off globalDate:off
// The environment Worker's build (ADR-0020): the only way it is bundled. alchemy uploads `dist/worker/`
// with `bundle: false` (alchemy.run.ts), because alchemy 2.0.0-beta.85 drops `build.input.plugins` on every
// update after the first deploy.
//
//   node build.ts            bundle to dist/worker/ (and dist/build-report.json)
//   node build.ts --check    only check that every Patch applies to the pinned t3code (`git apply --check`)
//   node build.ts --check-fs only check, on a bundle kept in memory, that every node:fs member t3's bundled modules
//                            read is one the State directory's shims implement (SPI-1301; `FS_ALLOWANCES`)
//
// Rolldown runs with the options alchemy's own Worker bundling uses (its Cloudflare plugin, minify,
// strictExecutionOrder, lazyBarrel, inlineConst), plus t3flare's changes to t3 (ADR-0001):
//
// - Patches (`patches/*.patch`, git diffs against the submodule), applied in memory: the submodule's
//   working tree stays untouched.
// - Build shims: the import-scoped `node:fs`/`node:module` alias of t3's own modules (ADR-0007), the
//   `node:sea` stub, generated stubs for dependencies that do forbidden work at module load, and
//   `import.meta` defines.
// - The module-state probe: registrations of t3's module-level mutable bindings, read by the twice-boot
//   check (src/host/moduleState.ts). Diagnostic only; it changes no behaviour.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import type { Plugin } from "rolldown";

import {
  type FsAllowances,
  type FsCoverage,
  type FsModuleUsage,
  type FsUsage,
  FS_MODULE_OF,
  fsCoverage,
  fsCoverageFailure,
  fsUsageOf,
  shimSurfaceOf,
} from "./scripts/lib/fsCoverage.ts";
import { stampedManifest, t3ServerVersion, t3TrackSetting } from "./serverVersion.ts";
import type { T3Track } from "./src/updates/pins.ts";
import { T3_CONNECT_DEFINES } from "./src/t3/connectPublicConfig.ts";

const here = import.meta.dirname;
const shim = (name: string) => path.join(here, "src/shims", name);
const T3_ROOT = path.join(here, "../../t3code");
const PATCHES_DIR = path.join(here, "../../patches");

export const COMPATIBILITY = {
  date: "2026-11-01",
  flags: ["nodejs_compat", "nodejs_compat_do_not_populate_process_env"],
};

/** t3's own modules: its server and workspace packages, by real path. */
const T3_MODULE = /\/t3code\/(?:apps\/server|packages\/[^/]+)\/src\//;
const relativeToT3 = (id: string) => id.slice(id.indexOf("/t3code/") + "/t3code/".length);

/**
 * t3 modules whose `node:fs` imports are text, not imports: pi's extension source is a template literal of a program
 * pi runs in the Container (step 4a). Aliasing those lines would ship an extension that imports this repo's shim.
 */
const FS_ALIAS_SKIP = new Set(["packages/provider-pi/src/server/mcpExtensionSource.ts"]);

const FS_ALIASES: Record<string, string> = {
  "node:fs": shim("node-fs.ts"),
  fs: shim("node-fs.ts"),
  "node:fs/promises": shim("node-fs-promises.ts"),
  "fs/promises": shim("node-fs-promises.ts"),
  // t3's module-scope createRequire of native packages (see the shim).
  "node:module": shim("node-module.ts"),
  module: shim("node-module.ts"),
};

/**
 * Shadows (ADR-0001): whole t3 modules replaced by ours. Keyed by the t3 module's path from the submodule's root; any
 * import that resolves to it gets ours instead. A Shadow may import other t3 modules, never the one it replaces.
 */
export const SHADOWS: Record<string, string> = {
  // Step 2a: the Cloud Environment's provider drivers are the Durable agent driver alone.
  "apps/server/src/provider/builtInDrivers.ts": path.join(here, "src/shadows/builtInDrivers.ts"),
  // Step 4a: t3's CLI adapters signal process groups with `process.kill`, which cannot reach a Container; the process
  // channel's pids are signalled through it instead. Imported by package subpath, so the redirect resolves bare
  // `@t3tools/*` specifiers too.
  "packages/provider-core/src/server/processGroup.ts": path.join(here, "src/shadows/processGroup.ts"),
  // G11 (ADR-0031): the HTML-render Chrome is Browser Run, whose egress stands in for stock's SOCKS guard; workerd has no
  // `node:net` server to run it on.
  "apps/server/src/htmlRender/publicProxy.ts": path.join(here, "src/shadows/publicProxy.ts"),
  // G11 (ADR-0031): t3's server browser is Browser Run, one browser per Workspace with its Container preview routes.
  "apps/server/src/preview/ServerBrowserContexts.ts": path.join(here, "src/shadows/serverBrowserContexts.ts"),
  // DO hibernation & idle SQLite hygiene: no external process replaces `/t3` symlinks, Cloudflare WebSockets use edge
  // auto-pong instead of a 20 s server-side Pong fiber, and workerd lacks `node:v8` heap statistics.
  "apps/server/src/watchDirectoryReplacements.ts": path.join(here, "src/shadows/watchDirectoryReplacements.ts"),
  "apps/server/src/socketHeartbeat.ts": path.join(here, "src/shadows/socketHeartbeat.ts"),
  "apps/server/src/observability/HeapAttribution.ts": path.join(here, "src/shadows/heapAttribution.ts"),
  // Stock `PeerNameLookup` spawns a Node DNS lookup child process and loads `undici` via `createRequire`; workerd has
  // neither and resolves DNS asynchronously in its native `fetch`.
  "apps/server/src/peer/PeerNameLookup.ts": path.join(here, "src/shadows/peerNameLookup.ts"),
};

/** Node builtins workerd lacks, replaced for every importer. */
const BUILTIN_STUBS: Record<string, string> = {
  "node:sea": shim("node-sea.ts"),
};

/** Third-party packages replaced with functional in-isolate shims for every importer. */
const PACKAGE_SHIMS: Record<string, string> = {
  // `proper-lockfile` uses `graceful-fs` inside node_modules (bypassing `FS_ALIASES`) and fails with ENOENT on
  // workerd's empty virtual fs (e.g. `environmentTheme.ts`'s publish lock). One DO is the only process on `/t3`.
  "proper-lockfile": shim("proper-lockfile.ts"),
};

/**
 * Dependencies replaced by generated stubs: packages that do work the runtime forbids while their module
 * initializes, and that the DO never calls. Each stub exports the real package's names, as functions that
 * throw when called.
 */
const DEPENDENCY_STUBS: Record<string, string> = {
  // Generates a session id with randomUUID() at module scope; Claude runs in a Container (step 4).
  "@anthropic-ai/claude-agent-sdk": "Claude Code SDK: module-scope randomUUID()",
};

export interface BuildReport {
  readonly t3: string;
  /** The Server version stamped into t3's server manifest (`serverVersion.ts`). */
  readonly serverVersion: string;
  /** It came from an exact tag (else it is the manifest's own). */
  readonly serverVersionExact: boolean;
  readonly commit: string;
  readonly builtAt: string;
  readonly patches: ReadonlyArray<string>;
  readonly shadows: ReadonlyArray<string>;
  readonly buildShims: {
    readonly fsAlias: {
      readonly rewritten: number;
      readonly importers: number;
      readonly skippedDependencyImports: number;
      /** The node:fs members t3's modules read that no shim implements (SPI-1301): `uncovered` and `opaque` are empty, or the build fails. */
      readonly coverage: FsCoverage;
    };
    readonly builtinStubs: ReadonlyArray<string>;
    readonly packageShims: ReadonlyArray<string>;
    readonly dependencyStubs: ReadonlyArray<string>;
    readonly defines: ReadonlyArray<string>;
    /** The Server version stamp: the manifests served with the pin's version, and how many modules import them. */
    readonly manifestStamps: { readonly files: ReadonlyArray<string>; readonly importers: number };
  };
  readonly moduleStateProbe: { readonly modules: number; readonly bindings: number };
  readonly bytes: number;
}

const git = (args: Array<string>, cwd: string) => {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  return { ok: result.status === 0, out: `${result.stdout}${result.stderr}`.trim() };
};

export const patchFiles = () =>
  fs.existsSync(PATCHES_DIR)
    ? fs
        .readdirSync(PATCHES_DIR)
        .filter((f) => f.endsWith(".patch"))
        .sort()
    : [];

/** `git apply --check` of every Patch against the submodule's pinned tree: what a bump validates first. */
export const checkPatches = (): Array<{ readonly patch: string; readonly ok: boolean; readonly detail: string }> =>
  patchFiles().map((file) => {
    const result = git(["apply", "--check", "--whitespace=nowarn", path.join(PATCHES_DIR, file)], T3_ROOT);
    return { patch: file, ok: result.ok, detail: result.out };
  });

/** The pin as the build report names it: its tag on the t3 track (ADR-0041), else what git describes. */
const t3Version = (track: T3Track) =>
  t3ServerVersion(track).tag ?? git(["describe", "--tags", "--always"], T3_ROOT).out;
const ourCommit = () => git(["rev-parse", "--short=12", "HEAD"], here).out;

/** Patches applied in memory: `load` returns the patched text of each file a Patch touches. */
const patchedT3Modules = (applied: Array<string>): Plugin => {
  const patched = new Map<string, string>();
  return {
    name: "t3flare:t3-patches",
    buildStart() {
      patched.clear();
      applied.length = 0;
      const files = patchFiles();
      if (files.length === 0) return;
      for (const result of checkPatches()) {
        if (!result.ok)
          throw new Error(`t3flare: patch ${result.patch} does not apply to the pinned t3code:\n${result.detail}`);
      }
      const work = fs.mkdtempSync(path.join(os.tmpdir(), "t3flare-patches-"));
      const touched = new Set<string>();
      for (const file of files) {
        const text = fs.readFileSync(path.join(PATCHES_DIR, file), "utf8");
        for (const match of text.matchAll(/^\+\+\+ b\/(.+)$/gm)) touched.add(match[1]!);
      }
      for (const relative of touched) {
        fs.mkdirSync(path.dirname(path.join(work, relative)), { recursive: true });
        fs.copyFileSync(path.join(T3_ROOT, relative), path.join(work, relative));
      }
      for (const file of files) {
        const result = git(["apply", "--whitespace=nowarn", path.join(PATCHES_DIR, file)], work);
        if (!result.ok) throw new Error(`t3flare: patch ${file} does not apply: ${result.out}`);
        applied.push(file);
      }
      for (const relative of touched) {
        patched.set(fs.realpathSync(path.join(T3_ROOT, relative)), fs.readFileSync(path.join(work, relative), "utf8"));
      }
      fs.rmSync(work, { recursive: true, force: true });
    },
    load(id) {
      return patched.get(id) ?? null;
    },
  };
};

// Static imports and re-exports (`import … from`, `} from` closing a multi-line import, `export … from`) and
// dynamic `import()`; anchored to line starts so that module source t3 embeds in strings (scripts it runs
// over SSH or in workers) is left alone.
const IMPORT_SPECIFIER = /(^\s*(?:import|export|\})[^\n]*?\bfrom\s*|\bawait import\s*\(\s*)(["'])([^"']+)\2/gm;

/**
 * The import-scoped builtin alias (ADR-0007), as a `transform` of t3's own modules: Cloudflare's Rolldown
 * plugin claims `node:*` builtins in a "pre" resolveId hook, so a resolveId alias never sees them.
 */
type FsAliasReport = {
  rewritten: number;
  importers: Set<string>;
  skippedDependencyImports: number;
  /** Each aliased module's node:fs reads, for the coverage check (SPI-1301). */
  usages: Array<FsModuleUsage>;
};

const t3NodeFsAlias = (report: FsAliasReport): Plugin => {
  let parseAst: typeof import("rolldown/parseAst").parseAst | undefined;
  return {
    name: "t3flare:t3-node-fs",
    async buildStart() {
      report.rewritten = 0;
      report.skippedDependencyImports = 0;
      report.importers.clear();
      report.usages.length = 0;
      parseAst = (await import("rolldown/parseAst")).parseAst;
    },
    transform(code, id) {
      if (T3_MODULE.test(id) && FS_ALIAS_SKIP.has(relativeToT3(id))) return null;
      if (!T3_MODULE.test(id)) {
        if (/["']node:fs["']/.test(code)) report.skippedDependencyImports++;
        return null;
      }
      let count = 0;
      let readsFs = false;
      const next = code.replace(IMPORT_SPECIFIER, (match, lead: string, quote: string, specifier: string) => {
        const target = FS_ALIASES[specifier];
        if (target === undefined) return match;
        count++;
        if (FS_MODULE_OF[specifier] !== undefined) readsFs = true;
        return `${lead}${quote}${target}${quote}`;
      });
      if (count === 0) return null;
      report.rewritten += count;
      report.importers.add(relativeToT3(id));
      if (readsFs) {
        let usage: FsUsage;
        try {
          usage = fsUsageOf(
            parseAst!(code, { lang: id.endsWith(".tsx") ? "tsx" : id.endsWith(".ts") ? "ts" : "js" }, id),
          );
        } catch (error) {
          usage = { uses: [], opaque: [`not parsed: ${(error as Error).message.split("\n")[0]}`] };
        }
        report.usages.push({ importer: relativeToT3(id), usage });
      }
      return { code: next, map: null };
    },
  };
};

/**
 * The node:fs members t3's bundled modules may read from workerd's own module rather than a shim's (SPI-1301), each
 * with the reason that is safe. Any other member a shim does not implement fails the build: implement it in the shim,
 * or allow it here with its reason. An allowance no module reads any more is listed in the report, to delete.
 */
const FS_ALLOWANCES: FsAllowances = {
  fs: {
    createReadStream:
      "bootstrap.ts's makeBootstrapInputStream reads the desktop app's bootstrap IPC file descriptor (`readBootstrapEnvelope`), which the Cloud Environment never calls: composition.ts builds ServerConfig directly instead of running t3's CLI entrypoint",
    write:
      "resourceTelemetry/DesktopTelemetryReceiver.ts's writeAllToFileDescriptor writes to the desktop app's control descriptors, which the Cloud Environment never has: composition.ts sets desktopTelemetryControlFd and desktopBrowserControlFd undefined, so DesktopTelemetryReceiver's sendControlMessage and preview/DesktopBrowserChannel.ts's make return before either writes",
  },
  "fs/promises": {},
};

/** The coverage of the State directory's shims over `usages`, as the report keeps it. */
const checkFsCoverage = async (usages: ReadonlyArray<FsModuleUsage>): Promise<FsCoverage> => {
  const { parseAst } = await import("rolldown/parseAst");
  const surface = (name: string) =>
    shimSurfaceOf(parseAst(fs.readFileSync(shim(name), "utf8"), { lang: "ts" }, shim(name)));
  return fsCoverage(
    usages,
    { fs: surface("node-fs.ts"), "fs/promises": surface("node-fs-promises.ts") },
    FS_ALLOWANCES,
  );
};

/** Redirects every import that resolves to a shadowed t3 module to its Shadow. */
const shadows = (applied: Set<string>): Plugin => {
  const byRealPath = new Map(
    Object.entries(SHADOWS).map(([relative, ours]) => [
      fs.realpathSync(path.join(T3_ROOT, relative)),
      { relative, ours },
    ]),
  );
  return {
    name: "t3flare:shadows",
    buildStart() {
      applied.clear();
    },
    async resolveId(source, importer, extra) {
      if (importer === undefined || !T3_MODULE.test(importer)) return null;
      if (!source.startsWith(".") && !source.startsWith("/") && !source.startsWith("@t3tools/")) return null;
      const resolved = await this.resolve(source, importer, { ...extra, skipSelf: true });
      if (resolved === null) return null;
      const shadow = byRealPath.get(resolved.id);
      if (shadow === undefined) return null;
      applied.add(shadow.relative);
      return shadow.ours;
    },
  };
};

const STUB_PREFIX = "\0t3flare-stub:";
const T3_SERVER_PACKAGE = path.join(T3_ROOT, "apps/server/package.json");

/**
 * A Build shim (ADR-0001), the Server version stamp (in-app updates plan D1): t3's server manifest, served with the
 * pin's version, so every reader of `packageJson.version` (the descriptor's `serverVersion`, the runtime state, the
 * update target's check) sees the tag, as a t3 release build's manifest does. Counted in the build report: the stamped
 * files and how many modules import them.
 */
const serverVersionStamp = (version: string, report: { importers: number }): Plugin => {
  const manifest = fs.realpathSync(T3_SERVER_PACKAGE);
  return {
    name: "t3flare:server-version",
    buildStart() {
      report.importers = 0;
    },
    load(id) {
      return id === manifest ? stampedManifest(fs.readFileSync(manifest, "utf8"), version) : null;
    },
    buildEnd() {
      report.importers = this.getModuleInfo(manifest)?.importers.length ?? 0;
    },
  };
};

/** The manifests the Server version stamp serves, from the submodule's root. */
const STAMPED_MANIFESTS = ["apps/server/package.json"];

const dependencyStubs = (): Plugin => ({
  name: "t3flare:dependency-stubs",
  resolveId(source) {
    const name = Object.keys(DEPENDENCY_STUBS).find((pkg) => source === pkg || source.startsWith(`${pkg}/`));
    return name === undefined ? null : { id: `${STUB_PREFIX}${source}`, moduleSideEffects: false };
  },
  async load(id) {
    if (!id.startsWith(STUB_PREFIX)) return null;
    const source = id.slice(STUB_PREFIX.length);
    let names: Array<string> = [];
    try {
      const resolved = createRequire(T3_SERVER_PACKAGE).resolve(source);
      names = Object.keys(await import(resolved)).filter(
        (name) => name !== "default" && /^[A-Za-z_$][\w$]*$/.test(name),
      );
    } catch {
      names = [];
    }
    return [
      `const stub = (name) => function () { throw new Error("t3flare: " + name + " is not available in the Environment DO"); };`,
      ...names.map((name) => `export const ${name} = stub(${JSON.stringify(`${source}.${name}`)});`),
      `export default {};`,
    ].join("\n");
  },
});

type AstNode = { type: string; [key: string]: unknown };

/** Whether a top-level `const` initializer is a mutable container. */
const isMutableContainer = (init: AstNode | null | undefined): boolean => {
  if (init == null) return false;
  if (init.type === "NewExpression") {
    const callee = init.callee as AstNode;
    return (
      callee.type === "Identifier" && ["Map", "Set", "WeakMap", "WeakSet", "Array"].includes(callee.name as string)
    );
  }
  if (init.type === "ArrayExpression") return (init.elements as Array<unknown>).length === 0;
  if (init.type === "ObjectExpression") return (init.properties as Array<unknown>).length === 0;
  return false;
};

/** The module-state probe: appends a registration of t3's module-level mutable bindings to each t3 module. */
const moduleStateProbe = (report: { modules: number; bindings: number }): Plugin => {
  let parseAst:
    | ((code: string, options: { lang: "ts" | "tsx" | "js" }, filename: string) => { body: Array<AstNode> })
    | undefined;
  return {
    name: "t3flare:module-state-probe",
    async buildStart() {
      report.modules = 0;
      report.bindings = 0;
      parseAst = ((await import("rolldown/parseAst")) as unknown as { parseAst: typeof parseAst }).parseAst;
    },
    transform(code, id) {
      if (!T3_MODULE.test(id) || !/\.(?:ts|tsx|js|mjs)$/.test(id) || parseAst === undefined) return null;
      let body: Array<AstNode>;
      try {
        body = parseAst(code, { lang: id.endsWith(".tsx") ? "tsx" : id.endsWith(".ts") ? "ts" : "js" }, id).body;
      } catch {
        return null;
      }
      const names: Array<string> = [];
      for (const statement of body) {
        const declaration = (
          statement.type === "ExportNamedDeclaration" ? statement.declaration : statement
        ) as AstNode | null;
        if (declaration?.type !== "VariableDeclaration" || declaration.declare === true) continue;
        for (const declarator of declaration.declarations as Array<AstNode>) {
          const binding = declarator.id as AstNode;
          if (binding.type !== "Identifier") continue;
          if (
            declaration.kind === "let" ||
            declaration.kind === "var" ||
            isMutableContainer(declarator.init as AstNode | null)
          ) {
            names.push(binding.name as string);
          }
        }
      }
      if (names.length === 0) return null;
      report.modules++;
      report.bindings += names.length;
      const getters = names.map((name) => `${JSON.stringify(name)}: () => ${name}`).join(", ");
      return {
        code: `${code}\n;globalThis.__t3flareModuleState?.register(${JSON.stringify(relativeToT3(id))}, { ${getters} });\n`,
        map: null,
      };
    },
  };
};

const DEFINES = {
  // workerd leaves `import.meta.url` undefined, and Node-style packages call createRequire(import.meta.url)
  // at module scope.
  "import.meta.url": JSON.stringify("file:///bundle/worker.js"),
  "import.meta.dirname": JSON.stringify("/bundle"),
  "import.meta.filename": JSON.stringify("/bundle/worker.js"),
  // Step 3+: T3 Connect's public values, as t3's own builds define them.
  ...T3_CONNECT_DEFINES,
};

/**
 * Embedded source assets t3's own server bundle (`t3code/apps/server/vite.config.ts`) injects at build time:
 * - `__T3CODE_SERVER_ASSETS__`: `rawAsset()` reads from this map instead of `fs.readFileSync(new URL(path, import.meta.url))`
 *   (which fails in workerd because `/bundle/...` does not exist).
 * - `__T3CODE_PI_MCP_EXTENSION__`: `mcpExtensionSource.ts` reads this string instead of `fs.readFileSync("./mcpExtension.ts")`.
 */
export const t3EmbeddedAssetDefines = (t3Root: string = T3_ROOT): Record<string, string> => {
  const serverSrc = path.join(t3Root, "apps/server/src");
  const assetFiles = fs.globSync("**/*.raw.{html,js,mjs,cjs}", { cwd: serverSrc }).sort();
  if (assetFiles.length === 0) {
    throw new Error(`t3flare: found no *.raw.{html,js,mjs,cjs} server assets under ${serverSrc}`);
  }
  const serverAssets = Object.fromEntries(
    assetFiles.map((file) => [file.replaceAll("\\", "/"), fs.readFileSync(path.join(serverSrc, file), "utf8")]),
  );
  const piMcpExtension = fs.readFileSync(path.join(t3Root, "packages/provider-pi/src/server/mcpExtension.ts"), "utf8");
  return {
    __T3CODE_SERVER_ASSETS__: JSON.stringify(serverAssets),
    __T3CODE_PI_MCP_EXTENSION__: JSON.stringify(piMcpExtension),
  };
};

/**
 * Bundles the Worker to `dist/worker/`, as alchemy would, and writes `dist/build-report.json`. The Deployment's t3
 * `track` (ADR-0041) names the pin's Server version, and the bundle's server Update policy takes only its releases.
 */
export const buildWorker = async (options: {
  readonly track: T3Track;
  readonly quiet?: boolean;
  /** Keep the bundle in memory and write nothing (`--check-fs`). Default true. */
  readonly write?: boolean;
  /** Where to emit the worker bundle when `write` is true. Defaults to `dist/worker`. */
  readonly outDir?: string;
}): Promise<BuildReport> => {
  const write = options.write ?? true;
  const outDir = options.outDir ?? path.join(here, "dist/worker");
  const { rolldown } = await import("rolldown");
  const { default: cloudflare } = await import("@alchemy.run/cloudflare-runtime/rolldown");
  const fsAlias: FsAliasReport = {
    rewritten: 0,
    importers: new Set<string>(),
    skippedDependencyImports: 0,
    usages: [],
  };
  const probe = { modules: 0, bindings: 0 };
  const stamp = { importers: 0 };
  const applied: Array<string> = [];
  const shadowed = new Set<string>();
  const serverVersion = t3ServerVersion(options.track);
  const identity = {
    t3: t3Version(options.track),
    serverVersion: serverVersion.version,
    t3Track: options.track,
    commit: ourCommit(),
    builtAt: new Date().toISOString(),
  };
  const defines = { ...DEFINES, ...t3EmbeddedAssetDefines() };
  const bundle = await rolldown({
    input: path.join(here, "src/worker.ts"),
    cwd: here,
    external: ["lightningcss", "fsevents", "cloudflare:workers"],
    plugins: [
      patchedT3Modules(applied),
      serverVersionStamp(serverVersion.version, stamp),
      shadows(shadowed),
      t3NodeFsAlias(fsAlias),
      dependencyStubs(),
      moduleStateProbe(probe),
      cloudflare({ compatibilityDate: COMPATIBILITY.date, compatibilityFlags: COMPATIBILITY.flags }),
    ],
    resolve: { alias: { ...BUILTIN_STUBS, ...PACKAGE_SHIMS } },
    transform: { define: { ...defines, __T3FLARE_BUILD__: JSON.stringify(identity) } },
    checks: { unresolvedImport: false, ineffectiveDynamicImport: false },
    experimental: { lazyBarrel: true },
    optimization: { inlineConst: { mode: "smart", pass: 3 } },
  });
  const outputOptions = {
    dir: outDir,
    format: "esm",
    sourcemap: "hidden",
    minify: true,
    keepNames: true,
    strictExecutionOrder: true,
  } as const;
  if (write) fs.rmSync(outDir, { recursive: true, force: true });
  const out = write ? await bundle.write(outputOptions) : await bundle.generate(outputOptions);
  await bundle.close();
  const coverage = await checkFsCoverage(fsAlias.usages);
  let bytes = 0;
  for (const chunk of out.output) {
    if (chunk.fileName.endsWith(".map")) continue;
    bytes += chunk.type === "chunk" ? Buffer.byteLength(chunk.code) : Buffer.byteLength(chunk.source);
  }
  const report: BuildReport = {
    ...identity,
    serverVersionExact: serverVersion.exact,
    patches: applied,
    shadows: [...shadowed].sort(),
    buildShims: {
      fsAlias: {
        rewritten: fsAlias.rewritten,
        importers: fsAlias.importers.size,
        skippedDependencyImports: fsAlias.skippedDependencyImports,
        coverage,
      },
      builtinStubs: Object.keys(BUILTIN_STUBS),
      packageShims: Object.keys(PACKAGE_SHIMS),
      dependencyStubs: Object.keys(DEPENDENCY_STUBS),
      defines: Object.keys(defines),
      manifestStamps: { files: STAMPED_MANIFESTS, importers: stamp.importers },
    },
    moduleStateProbe: probe,
    bytes,
  };
  if (write && options.outDir === undefined) {
    fs.writeFileSync(path.join(here, "dist/build-report.json"), `${JSON.stringify(report, null, 2)}\n`);
  }
  // After the report, so it shows what failed; a bundle that would reach workerd's file system never ships.
  const failure = fsCoverageFailure(coverage);
  if (failure !== undefined) throw new Error(failure);
  if (!options.quiet) {
    console.log(
      `t3flare: built ${(bytes / 1024 / 1024).toFixed(2)} MiB for t3 ${report.t3} (Server version ${serverVersion.version}${serverVersion.exact ? "" : ", not an exact tag"}); ${applied.length} patches, ${shadowed.size} shadows, ` +
        `${fsAlias.rewritten} node:fs imports aliased in ${fsAlias.importers.size} t3 modules, ` +
        `manifest stamped for ${stamp.importers} importers, module-state probe in ${probe.modules} modules (${probe.bindings} bindings)`,
    );
  }
  return report;
};

if (import.meta.main) {
  if (process.argv.includes("--check")) {
    const results = checkPatches();
    for (const result of results)
      console.log(`${result.ok ? "ok  " : "FAIL"} ${result.patch}${result.ok ? "" : `\n${result.detail}`}`);
    process.exit(results.every((r) => r.ok) ? 0 : 1);
  }
  if (process.argv.includes("--check-fs")) {
    // The track names only the Server version stamped into the bundle, not which modules it holds, so the check needs
    // no Deployment setting (CI has none).
    const report = await buildWorker({ track: "stable", quiet: true, write: false }).catch((error: Error) => {
      console.error(error.message);
      process.exit(1);
    });
    const { coverage } = report.buildShims.fsAlias;
    console.log(
      `t3flare: node:fs coverage: every member t3 reads is implemented by a shim or allowed (${coverage.allowed.length} allowed: ${coverage.allowed.join(", ") || "none"})` +
        (coverage.unusedAllowances.length === 0
          ? ""
          : `; allowances no module reads any more, to delete from FS_ALLOWANCES: ${coverage.unusedAllowances.join(", ")}`),
    );
    process.exit(0);
  }
  const started = performance.now();
  await buildWorker({ track: t3TrackSetting() });
  console.log(`t3flare: build took ${((performance.now() - started) / 1000).toFixed(1)} s`);
}
