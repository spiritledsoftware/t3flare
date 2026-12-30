// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalTimers:off globalDate:off -- local CLI one-time pairing helper, not a Worker.
import { parseArgs } from "node:util";
import {
  type AdminResponse,
  isCiEnvironment,
  type OnboardIO,
  openUrlInBrowser,
  prodAdminRequest,
  readProdCredentials,
  REPO_ROOT,
} from "./shared.ts";

const DEFAULT_PAIR_RETRY_INTERVAL_MS = 3_000;
const DEFAULT_PAIR_RETRY_TIMEOUT_MS = 90_000;

const isRetryablePairStatus = (status: number): boolean =>
  status === 302 || status === 401 || status === 404 || status === 429 || (status >= 500 && status <= 599);

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export interface PairRequestBody {
  readonly label?: string | undefined;
  readonly access?: string | undefined;
  readonly scopes?: ReadonlyArray<string> | undefined;
  readonly purpose?: "peer-link" | undefined;
}

export interface PairResult {
  readonly ok: true;
  readonly host: string;
  readonly id: string;
  readonly credential: string;
  readonly expiresAt: string;
  readonly scopes: ReadonlyArray<string>;
  readonly label?: string | undefined;
  readonly access?: string | undefined;
  readonly purpose?: "peer-link" | undefined;
  readonly pairUrl?: string | undefined;
  readonly mobileHint: string;
}

export const MOBILE_PAIRING_HINT =
  "For mobile or additional devices, scan the QR code under Settings -> Sharing & access in T3 Code, or run `pnpm onboard pair` again.";

/** Strictly refuses minting pairing credentials when `CI` is set in the environment. */
export const assertPairAllowedInEnv = (env: Readonly<Record<string, string | undefined>> = process.env): void => {
  if (isCiEnvironment(env)) {
    throw new Error(
      "Refusing to mint a pairing link while CI is set. Pairing links grant administrative access and must only be minted interactively on a trusted local workstation.",
    );
  }
};

/** Builds the JSON body for `POST /_t3flare/pairing-token`. */
export const buildPairRequestBody = (options: {
  readonly label?: string | undefined;
  readonly peerLink?: boolean | undefined;
  readonly access?: string | undefined;
  readonly scopes?: ReadonlyArray<string> | undefined;
}): PairRequestBody => {
  const label = options.label?.trim() || undefined;
  if (options.peerLink) {
    return {
      ...(label !== undefined ? { label } : {}),
      purpose: "peer-link",
      access: options.access?.trim() || "full-access",
    };
  }
  if (options.access !== undefined && options.access.trim() !== "") {
    return {
      ...(label !== undefined ? { label } : {}),
      access: options.access.trim(),
    };
  }
  if (options.scopes !== undefined && options.scopes.length > 0) {
    return {
      ...(label !== undefined ? { label } : {}),
      scopes: options.scopes,
    };
  }
  return label !== undefined ? { label } : {};
};

export interface RunPairOptions {
  readonly label?: string | undefined;
  readonly peerLink?: boolean | undefined;
  readonly access?: string | undefined;
  readonly scopes?: ReadonlyArray<string> | undefined;
  readonly noBrowser?: boolean | undefined;
  readonly repoRoot?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly fetch?: typeof globalThis.fetch | undefined;
  readonly retryIntervalMs?: number | undefined;
  readonly retryTimeoutMs?: number | undefined;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  readonly now?: (() => number) | undefined;
}

export const runPair = async (io: OnboardIO, options: RunPairOptions = {}): Promise<PairResult> => {
  const env = options.env ?? process.env;
  assertPairAllowedInEnv(env);

  const creds = await readProdCredentials({ repoRoot: options.repoRoot ?? REPO_ROOT, env });
  const body = buildPairRequestBody({
    label: options.label,
    peerLink: options.peerLink,
    access: options.access,
    scopes: options.scopes,
  });

  const fetchImpl = options.fetch ?? fetch;
  const retryIntervalMs = options.retryIntervalMs ?? DEFAULT_PAIR_RETRY_INTERVAL_MS;
  const retryTimeoutMs = options.retryTimeoutMs ?? DEFAULT_PAIR_RETRY_TIMEOUT_MS;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const deadline = now() + retryTimeoutMs;

  let response: AdminResponse | undefined;
  let lastError: unknown;
  for (;;) {
    try {
      response = await prodAdminRequest(creds, "POST", "/_t3flare/pairing-token", body, fetchImpl);
      if (response.status === 200 || !isRetryablePairStatus(response.status)) {
        break;
      }
      if (now() >= deadline) {
        break;
      }
      io.warn(
        `Waiting for Cloudflare Access propagation on ${creds.host} (HTTP ${response.status}); retrying in ${Math.max(1, Math.round(retryIntervalMs / 1000))}s...`,
      );
    } catch (error) {
      lastError = error;
      if (now() >= deadline) {
        throw new Error(
          `POST /_t3flare/pairing-token failed after network retries: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      io.warn(
        `Waiting for Cloudflare Access propagation on ${creds.host} (${error instanceof Error ? error.message : String(error)}); retrying in ${Math.max(1, Math.round(retryIntervalMs / 1000))}s...`,
      );
    }
    await sleep(retryIntervalMs);
  }

  if (!response) {
    throw new Error(
      `POST /_t3flare/pairing-token failed: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
    );
  }
  const payload = response.json as
    | {
        readonly id?: string;
        readonly credential?: string;
        readonly expiresAt?: string;
        readonly scopes?: ReadonlyArray<string>;
        readonly label?: string;
        readonly access?: string;
        readonly purpose?: "peer-link";
        readonly pairUrl?: string;
        readonly error?: string;
      }
    | undefined;

  if (response.status !== 200 || !payload?.credential || !payload.id || !payload.expiresAt) {
    const detail = payload?.error ?? response.text.slice(0, 300);
    throw new Error(`POST /_t3flare/pairing-token failed (HTTP ${response.status}): ${detail}`);
  }

  const pairUrl = payload.pairUrl;
  if (pairUrl && !options.noBrowser && io.isInteractive) {
    openUrlInBrowser(pairUrl);
  }

  const result: PairResult = {
    ok: true,
    host: creds.host,
    id: payload.id,
    credential: payload.credential,
    expiresAt: payload.expiresAt,
    scopes: payload.scopes ?? [],
    ...(payload.label !== undefined ? { label: payload.label } : {}),
    ...(payload.access !== undefined ? { access: payload.access } : {}),
    ...(payload.purpose !== undefined ? { purpose: payload.purpose } : {}),
    ...(pairUrl !== undefined ? { pairUrl } : {}),
    mobileHint: MOBILE_PAIRING_HINT,
  };

  if (!io.json) {
    if (pairUrl) {
      io.info("");
      io.info("One-time pairing URL (opens in your browser to pair this device):");
      io.info(`  ${pairUrl}`);
      io.info("");
      io.info(`Expires at: ${result.expiresAt}`);
      io.info(MOBILE_PAIRING_HINT);
    } else {
      io.info("");
      io.info(`One-time ${result.purpose === "peer-link" ? "peer-link" : "pairing"} credential:`);
      io.info(`  ${result.credential}`);
      io.info(`Host:       https://${result.host}`);
      io.info(`Expires at: ${result.expiresAt}`);
    }
  }

  return result;
};

export const runPairCommand = async (args: ReadonlyArray<string>, io: OnboardIO): Promise<number> => {
  const { values } = parseArgs({
    args: [...args],
    options: {
      label: { type: "string" },
      "peer-link": { type: "boolean", default: false },
      access: { type: "string" },
      scopes: { type: "string" },
      "no-browser": { type: "boolean", default: false },
    },
  });

  const scopes = values.scopes
    ? values.scopes
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;

  const result = await runPair(io, {
    label: values.label,
    peerLink: values["peer-link"],
    access: values.access,
    scopes,
    noBrowser: values["no-browser"],
  });

  if (io.json) io.writeJson(result);
  return 0;
};
