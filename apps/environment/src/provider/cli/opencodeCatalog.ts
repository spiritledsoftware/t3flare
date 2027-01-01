// @effect-diagnostics globalDate:off cryptoRandomUUID:off
// OpenCode direct Console & Go model catalog cache + Auth-runner probe (ADR-0051):
// - Persists secret-free `ServerProviderModel[]` in Environment DO KV (`t3flare:opencode:catalog:<instanceId>`) so
//   `snapshotOf` never boots a Container on page load.
// - Probes the live account's enabled `opencode/*` and `opencode-go/*` models and exact per-model reasoning `variants`
//   in a short-lived Auth-runner Container using `opencode`'s private server (`GET /api/model`, `GET /api/provider`,
//   `GET /api/model/default`), with `expires: 0` and `refresh: ""` so zero refresh tokens ever enter the Container.
import { IMAGE_NODE } from "@t3flare/sandbox-image/leakscan";
import { CLI_HOMES } from "@t3flare/sandbox-image/process";
import { OPENCODE_CONSOLE_ORIGIN } from "@t3flare/models/relay";
import { ServerProviderModel } from "@t3tools/contracts/server";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import { type AuthRunnerHandle, type AuthRunnerRunInput, startAuthRunnerSession } from "../../agents/authRunner.ts";
import { environmentServices } from "../../agents/bindings.ts";
import {
  buildOpenCodeAuthImportJson,
  encodeUtf8Base64,
  openCodeCatalogCacheKey,
} from "../../credentials/opencodeBroker.ts";
import type { KvStorage } from "../../harness/keys.ts";

/** Caps the short-lived Auth-runner catalog probe (90 s; matches Antigravity's `MODEL_REFRESH_TIMEOUT_MS`). */
export const OPENCODE_CATALOG_PROBE_TIMEOUT_MS = 90_000;
/** Absolute pinned OpenCode binary in the Workspace image. */
const IMAGE_OPENCODE = "/opt/t3flare/opencode/opencode";

const CachedOpenCodeCatalogSchema = Schema.Struct({
  v: Schema.Literal(1),
  source: Schema.Literal("auth-runner"),
  models: Schema.Array(ServerProviderModel),
  updatedAt: Schema.Number,
});
export type CachedOpenCodeCatalog = Schema.Schema.Type<typeof CachedOpenCodeCatalogSchema>;
const decodeCachedOpenCodeCatalog = Schema.decodeUnknownOption(CachedOpenCodeCatalogSchema);

/** Reads the cached secret-free OpenCode catalog from DO KV; never throws. */
export const readCachedOpenCodeCatalog = (
  kv: KvStorage | undefined,
  instanceId: string,
): CachedOpenCodeCatalog | undefined => {
  if (kv === undefined) return undefined;
  try {
    const raw = kv.get<unknown>(openCodeCatalogCacheKey(instanceId));
    if (raw === undefined) return undefined;
    const decoded = decodeCachedOpenCodeCatalog(raw);
    return Option.isSome(decoded) ? decoded.value : undefined;
  } catch {
    return undefined;
  }
};

/** Writes a secret-free OpenCode catalog to DO KV; never throws. */
export const writeCachedOpenCodeCatalog = (
  kv: KvStorage | undefined,
  instanceId: string,
  models: ReadonlyArray<ServerProviderModel>,
  now: number = Date.now(),
): void => {
  if (kv === undefined) return;
  try {
    kv.put<CachedOpenCodeCatalog>(openCodeCatalogCacheKey(instanceId), {
      v: 1,
      source: "auth-runner",
      models: [...models],
      updatedAt: now,
    });
  } catch {
    // Cache persistence is best-effort.
  }
};

/** Removes the cached OpenCode catalog from DO KV; never throws. */
export const clearCachedOpenCodeCatalog = (
  kv: (KvStorage & { delete(key: string): unknown }) | undefined,
  instanceId: string,
): void => {
  if (kv === undefined) return;
  try {
    kv.delete(openCodeCatalogCacheKey(instanceId));
  } catch {
    // Best-effort cache invalidation.
  }
};

const DIRECT_PROVIDER_LABELS: Readonly<Record<string, string>> = {
  opencode: "OpenCode",
  "opencode-go": "OpenCode Go",
};

const titleCaseVariant = (id: string): string => {
  const lower = id.toLowerCase();
  if (lower === "xhigh") return "Extra high";
  return id
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1))
    .join(" ");
};

export interface RawOpenCodeCatalogProvider {
  readonly id: string;
  readonly name?: string;
}

export interface RawOpenCodeCatalogModel {
  readonly id: string;
  readonly providerID: string;
  readonly name?: string;
  readonly enabled?: boolean;
  readonly variants?: ReadonlyArray<{ readonly id: string } | string>;
}

export interface RawOpenCodeCatalogPayload {
  readonly providers?: ReadonlyArray<RawOpenCodeCatalogProvider>;
  readonly models?: ReadonlyArray<RawOpenCodeCatalogModel>;
  readonly defaultModel?: { readonly providerID?: string; readonly id?: string } | null;
}

/**
 * Maps `opencode`'s private server `/api/model`, `/api/provider`, and `/api/model/default` response into t3
 * `ServerProviderModel[]` for direct `opencode/*` and `opencode-go/*` models, including exact per-model `effort`
 * option descriptors.
 */
export const mapOpenCodeCatalogResponse = (payload: RawOpenCodeCatalogPayload): ReadonlyArray<ServerProviderModel> => {
  const providerNames = new Map<string, string>();
  for (const provider of payload.providers ?? []) {
    if (typeof provider.id === "string" && typeof provider.name === "string" && provider.name.trim() !== "") {
      providerNames.set(provider.id, provider.name.trim());
    }
  }
  const defaultProviderId = payload.defaultModel?.providerID;
  const defaultModelId = payload.defaultModel?.id;
  const seen = new Set<string>();
  const models: Array<ServerProviderModel> = [];

  for (const item of payload.models ?? []) {
    if (item.enabled === false) continue;
    if (item.providerID !== "opencode" && item.providerID !== "opencode-go") continue;
    if (typeof item.id !== "string" || item.id.trim() === "") continue;
    const slug = `${item.providerID}/${item.id}`;
    if (seen.has(slug)) continue;
    seen.add(slug);

    const variantIds: Array<string> = [];
    for (const rawVariant of item.variants ?? []) {
      const id = typeof rawVariant === "string" ? rawVariant.trim() : rawVariant?.id?.trim();
      if (id && id !== "default" && !variantIds.includes(id)) variantIds.push(id);
    }

    const capabilities = createModelCapabilities({
      optionDescriptors:
        variantIds.length > 0
          ? [
              {
                id: "effort",
                label: "Effort",
                type: "select",
                options: [
                  { id: "default", label: "Default", isDefault: true },
                  ...variantIds.map((id) => ({ id, label: titleCaseVariant(id) })),
                ],
              },
            ]
          : [],
    });

    const subProvider =
      DIRECT_PROVIDER_LABELS[item.providerID] ?? providerNames.get(item.providerID) ?? item.providerID;
    const isDefault = item.providerID === defaultProviderId && item.id === defaultModelId;
    models.push({
      slug,
      name: typeof item.name === "string" && item.name.trim() !== "" ? item.name.trim() : item.id,
      subProvider,
      isCustom: false,
      capabilities,
      ...(isDefault ? { isDefault: true } : {}),
    });
  }

  if (models.length > 0 && !models.some((model) => model.isDefault === true)) {
    models[0] = { ...models[0]!, isDefault: true };
  }
  return models;
};

/**
 * Inline Node probe run inside the disposable Auth-runner Container:
 * 1. Writes static `/etc/opencode/opencode.json` allowing `opencode`, `opencode-go`, and `integration.connect: opencode`.
 * 2. Imports `$home/opencode-auth.json` (`expires: 0`, `refresh: ""`) and immediately deletes the JSON file.
 * 3. Starts a private `opencode serve` on loopback with a random password, polls `/api/provider` + `/api/model` until
 *    Console models load, fetches `/api/model/default`, stops `opencode serve`, and prints a single secret-free JSON
 *    object to stdout.
 */
const CATALOG_PROBE_SCRIPT = `
const fs = require("node:fs");
const crypto = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");

async function main() {
  const home = process.env.HOME;
  const authPath = home + "/opencode-auth.json";
  fs.mkdirSync("/etc/opencode", { recursive: true });
  fs.mkdirSync(process.env.XDG_DATA_HOME + "/opencode", { recursive: true });
  fs.mkdirSync(process.env.XDG_CONFIG_HOME + "/opencode", { recursive: true });
  fs.mkdirSync(process.env.XDG_CACHE_HOME + "/opencode", { recursive: true });
  fs.mkdirSync(process.env.XDG_STATE_HOME + "/opencode", { recursive: true });
  fs.writeFileSync("/etc/opencode/opencode.json", JSON.stringify({
    $schema: "https://opencode.ai/config.json",
    policies: [
      { action: "provider.use", resource: "*", effect: "deny" },
      { action: "provider.use", resource: "opencode", effect: "allow" },
      { action: "provider.use", resource: "opencode-go", effect: "allow" },
      { action: "integration.connect", resource: "*", effect: "deny" },
      { action: "integration.connect", resource: "opencode", effect: "allow" },
    ],
  }));
  const imp = spawnSync("${IMAGE_OPENCODE}", ["--standalone", "auth", "import", authPath], {
    env: process.env,
    encoding: "utf8",
  });
  try { fs.unlinkSync(authPath); } catch {}
  if (imp.status !== 0) {
    process.stderr.write("opencode auth import failed\\n");
    process.exit(1);
  }
  const password = crypto.randomBytes(24).toString("hex");
  const authHeader = "Basic " + Buffer.from("opencode:" + password).toString("base64");
  const port = 35000 + crypto.randomInt(20000);
  const srv = spawn("${IMAGE_OPENCODE}", ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: home,
    env: { ...process.env, OPENCODE_SERVER_PASSWORD: password },
    stdio: "ignore",
  });
  const stop = () => { try { srv.kill("SIGTERM"); } catch {} };
  try {
    let ready = false;
    for (let i = 0; i < 80; i++) {
      try {
        const res = await fetch("http://127.0.0.1:" + port + "/api/provider", { headers: { authorization: authHeader } });
        if (res.ok) { ready = true; break; }
      } catch {}
      await new Promise((r) => setTimeout(r, 250));
    }
    if (!ready) {
      process.stderr.write("opencode serve did not become ready\\n");
      process.exit(1);
    }
    const q = "?location[directory]=" + encodeURIComponent(home);
    const headers = { authorization: authHeader };
    let models = [];
    for (let i = 0; i < 60; i++) {
      const mRes = await fetch("http://127.0.0.1:" + port + "/api/model" + q, { headers });
      if (mRes.ok) {
        const body = await mRes.json();
        const data = Array.isArray(body?.data) ? body.data : [];
        const direct = data.filter((m) => m && m.enabled !== false && (m.providerID === "opencode" || m.providerID === "opencode-go"));
        if (direct.length > 0) {
          models = direct;
          if (direct.some((m) => m.providerID === "opencode-go") || i >= 24) break;
        }
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    const [pRes, dRes] = await Promise.all([
      fetch("http://127.0.0.1:" + port + "/api/provider" + q, { headers }).then((r) => r.ok ? r.json() : null).catch(() => null),
      fetch("http://127.0.0.1:" + port + "/api/model/default" + q, { headers }).then((r) => r.ok ? r.json() : null).catch(() => null),
    ]);
    const providers = (Array.isArray(pRes?.data) ? pRes.data : []).map((p) => ({ id: p.id, name: p.name }));
    const slimModels = models.map((m) => ({
      id: m.id,
      providerID: m.providerID,
      name: m.name,
      enabled: m.enabled !== false,
      variants: Array.isArray(m.variants) ? m.variants.map((v) => ({ id: typeof v === "string" ? v : v.id })).filter((v) => typeof v.id === "string") : [],
    }));
    const defaultData = dRes && typeof dRes.data === "object" && dRes.data !== null
      ? { providerID: dRes.data.providerID, id: dRes.data.id }
      : null;
    process.stdout.write(JSON.stringify({ providers, models: slimModels, defaultModel: defaultData }) + "\\n", () => {
      stop();
      process.exit(0);
    });
  } finally {
    stop();
  }
}
main().catch(() => { process.exit(1); });
`.trim();

export interface OpenCodeCatalogProbeInput {
  readonly access: string;
  readonly accountId?: string | null;
  readonly email?: string | null;
  readonly orgId?: string | null;
  readonly orgName?: string | null;
  /** Console server URL for the probe; defaults to `OPENCODE_CONSOLE_ORIGIN`. */
  readonly server?: string;
  readonly key?: string;
  readonly timeoutMs?: number;
}

/** Builds the `AuthRunnerRunInput` for a disposable OpenCode model catalog probe. */
export const opencodeCatalogProbeRunnerInput = (input: OpenCodeCatalogProbeInput): AuthRunnerRunInput => {
  const key = input.key ?? `proc-${crypto.randomUUID()}`;
  const home = `${CLI_HOMES}/${key}`;
  const authJson = buildOpenCodeAuthImportJson({
    access: input.access,
    expires: 0,
    server: input.server ?? OPENCODE_CONSOLE_ORIGIN,
    accountId: input.accountId ?? null,
    email: input.email ?? null,
    orgId: input.orgId ?? null,
    orgName: input.orgName ?? null,
  });
  return {
    key,
    argv: [IMAGE_NODE, "-e", CATALOG_PROBE_SCRIPT],
    env: {
      HOME: home,
      LANG: "C.UTF-8",
      XDG_CONFIG_HOME: `${home}/config`,
      XDG_DATA_HOME: `${home}/data`,
      XDG_CACHE_HOME: `${home}/cache`,
      XDG_STATE_HOME: `${home}/state`,
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      OPENCODE_DISABLE_CLAUDE_CODE: "1",
      OPENCODE_DISABLE_LSP_DOWNLOAD: "1",
    },
    authFiles: {
      "opencode-auth.json": encodeUtf8Base64(authJson),
    },
    timeoutMs: input.timeoutMs ?? OPENCODE_CATALOG_PROBE_TIMEOUT_MS,
  };
};

const defaultStartAuthSession = (input: AuthRunnerRunInput): Promise<AuthRunnerHandle> => {
  const runner = environmentServices().authRunner;
  if (runner === undefined) {
    return Promise.reject(new Error("the Auth runner is not available in this Environment"));
  }
  return startAuthRunnerSession({ remote: runner.remote, environmentEpoch: runner.environmentEpoch }, input);
};

const collectCatalogFromHandle = async (handle: AuthRunnerHandle): Promise<ReadonlyArray<ServerProviderModel>> => {
  let stdoutText = "";
  const readStdout = (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of handle.stdout) {
      stdoutText += decoder.decode(chunk, { stream: true });
    }
    stdoutText += decoder.decode();
  })();
  const drainStderr = (async () => {
    for await (const _chunk of handle.stderr) {
      // Drain stderr so the pipe cannot block.
    }
  })();
  const result = await handle.complete();
  await Promise.all([readStdout, drainStderr]);
  if (result.exitCode !== 0) {
    throw new Error(`OpenCode model catalog probe exited with code ${result.exitCode}`);
  }
  const line = stdoutText
    .split("\n")
    .map((entry) => entry.trim())
    .filter((entry) => entry.startsWith("{"))
    .at(-1);
  if (line === undefined) {
    throw new Error("OpenCode model catalog probe returned no JSON catalog");
  }
  const parsed = JSON.parse(line) as RawOpenCodeCatalogPayload;
  const models = mapOpenCodeCatalogResponse(parsed);
  if (models.length === 0) {
    throw new Error("OpenCode model catalog probe returned zero opencode or opencode-go models");
  }
  return models;
};

/**
 * Probes the signed-in account's enabled `opencode/*` and `opencode-go/*` models and variants in a disposable
 * Auth-runner Container and returns the mapped `ServerProviderModel[]`. Fails when zero models are returned so
 * callers preserve any warm cached catalog in DO KV.
 */
export const probeOpenCodeCatalog = async (
  input: OpenCodeCatalogProbeInput,
  options: { readonly startSession?: (runnerInput: AuthRunnerRunInput) => Promise<AuthRunnerHandle> } = {},
): Promise<ReadonlyArray<ServerProviderModel>> => {
  const startSession = options.startSession ?? defaultStartAuthSession;
  const runnerInput = opencodeCatalogProbeRunnerInput(input);
  const handle = await startSession(runnerInput);
  try {
    return await collectCatalogFromHandle(handle);
  } finally {
    await handle.stop().catch(() => undefined);
  }
};

/**
 * Scoped Effect wrapper around the Auth-runner catalog probe: binds `AuthRunnerHandle` via `Effect.acquireRelease`
 * so interruption, `Effect.timeoutOrElse`, or instance scope close always stops the disposable Auth-runner Container.
 */
export const probeOpenCodeCatalogEffect = (
  input: OpenCodeCatalogProbeInput,
  options: { readonly startSession?: (runnerInput: AuthRunnerRunInput) => Promise<AuthRunnerHandle> } = {},
): Effect.Effect<ReadonlyArray<ServerProviderModel>, Error, Scope.Scope> =>
  Effect.gen(function* () {
    const startSession = options.startSession ?? defaultStartAuthSession;
    const runnerInput = opencodeCatalogProbeRunnerInput(input);
    const handle = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () => startSession(runnerInput),
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),
      (acquired) => Effect.promise(() => acquired.stop().catch(() => undefined)),
    );
    return yield* Effect.tryPromise({
      try: () => collectCatalogFromHandle(handle),
      catch: (error) => (error instanceof Error ? error : new Error(String(error))),
    });
  });
