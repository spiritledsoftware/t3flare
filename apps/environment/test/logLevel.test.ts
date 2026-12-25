// t3 server log-level resolution (`T3FLARE_LOG_LEVEL`) and the `ServerLogger` + `RedactingConsole` seam (T3F-16).
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as OtelEnvironment from "@t3tools/shared/otelEnvironment";
import { DEFAULT_SIGNAL_EXPORT } from "@t3tools/shared/observability";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as LogLevel from "effect/LogLevel";
import * as References from "effect/References";
import { FetchHttpClient } from "effect/http";
import { describe, expect, it } from "vitest";

import * as ServerConfig from "t3/src/config.ts";
import * as ServerLogger from "t3/src/serverLogger.ts";

import { makePublishRecorder } from "../src/connect/recorder.ts";
import { redactingConsole } from "../src/host/redactingConsole.ts";
import { DEFAULT_LOG_LEVEL, resolveLogLevel } from "../src/t3/logLevel.ts";

const makeConfigLayer = (logLevel: LogLevel.LogLevel) =>
  ServerConfig.layer({
    logLevel,
    traceMinLevel: "Info",
    traceTimingEnabled: false,
    traceBatchWindowMs: 200,
    traceMaxBytes: 1024,
    traceMaxFiles: 1,
    otlpTracesUrl: undefined,
    otlpMetricsUrl: undefined,
    otlpLogsUrl: undefined,
    otlpTracesExport: DEFAULT_SIGNAL_EXPORT,
    otlpMetricsExport: DEFAULT_SIGNAL_EXPORT,
    otlpLogsExport: DEFAULT_SIGNAL_EXPORT,
    otelEnvironment: OtelEnvironment.none,
    cwd: "/t3",
    baseDir: "/t3",
    stateDir: "/t3/userdata",
    dbPath: "/t3/userdata/statev2.sqlite",
    keybindingsConfigPath: "/t3/userdata/keybindings.json",
    settingsPath: "/t3/userdata/settings.json",
    environmentThemesDir: "/t3/userdata/themes",
    providerStatusCacheDir: "/t3/userdata/caches",
    worktreesDir: "/w/.wt",
    workflowsDir: "/t3/userdata/workflows",
    worktreeCheckoutCacheDir: "/t3/userdata/caches/worktree-checkouts",
    attachmentsDir: "/t3/userdata/attachments",
    browserArtifactsDir: "/t3/userdata/browser-artifacts",
    logsDir: "/t3/userdata/logs",
    serverTracePath: "/t3/userdata/logs/server.trace.ndjson",
    providerLogsDir: "/t3/userdata/logs/provider",
    providerEventLogPath: "/t3/userdata/logs/provider/events.log",
    terminalLogsDir: "/t3/userdata/logs/terminals",
    anonymousIdPath: "/t3/userdata/anonymous-id",
    environmentIdPath: "/t3/userdata/environment-id",
    serverRuntimeStatePath: "/t3/userdata/server-runtime.json",
    secretsDir: "/t3/userdata/secrets",
    mode: "web",
    port: 443,
    host: "t3flare.example",
    staticDir: undefined,
    devUrl: undefined,
    devAllowedOrigins: [],
    noBrowser: true,
    startupPresentation: "browser",
    desktopBootstrapToken: undefined,
    autoBootstrapProjectFromCwd: false,
    logWebSocketEvents: false,
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
  });

const runWithServerLogger = async (
  rawLevel: string | undefined,
  program: Effect.Effect<void>,
  extraLoggers: ReadonlyArray<Logger.Logger<unknown, void>> = [],
) => {
  const lines: Array<string> = [];
  const capture = (...args: Array<unknown>) => {
    lines.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
  };
  const target = {
    log: capture,
    info: capture,
    warn: capture,
    error: capture,
    debug: capture,
    group: capture,
    groupCollapsed: capture,
    groupEnd: () => undefined,
  } as unknown as globalThis.Console;

  const logLevel = resolveLogLevel(rawLevel);
  const baseLoggerLayer = ServerLogger.layer.pipe(
    Layer.provide(makeConfigLayer(logLevel)),
    Layer.provide(Layer.succeed(HostProcess.Hostname, "test-env")),
    Layer.provide(FetchHttpClient.layer),
  );
  const loggerLayer =
    extraLoggers.length === 0
      ? baseLoggerLayer
      : Logger.layer(extraLoggers, { mergeWithExisting: true }).pipe(Layer.provideMerge(baseLoggerLayer));

  await Effect.runPromise(
    program.pipe(Effect.provide(loggerLayer), Effect.provide(Layer.succeed(Console.Console, redactingConsole(target)))),
  );
  return { lines, target };
};

describe("T3FLARE_LOG_LEVEL resolution and ServerLogger seam", () => {
  it("resolves valid levels case-insensitively and falls back safely to Warn", () => {
    expect(DEFAULT_LOG_LEVEL).toBe("Warn");
    expect(resolveLogLevel(undefined)).toBe("Warn");
    expect(resolveLogLevel("")).toBe("Warn");
    expect(resolveLogLevel("verbose")).toBe("Warn");
    expect(resolveLogLevel("123")).toBe("Warn");
    expect(resolveLogLevel("Info")).toBe("Info");
    expect(resolveLogLevel(" debug ")).toBe("Debug");
    expect(resolveLogLevel("ERROR")).toBe("Error");
    expect(resolveLogLevel("All")).toBe("All");
    expect(resolveLogLevel("None")).toBe("None");
  });

  it("defaults to Warn (suppressing Info while keeping Warn/Error + redaction) and honors Info override", async () => {
    const emitBatch = Effect.gen(function* () {
      yield* Effect.logDebug("debug noise");
      yield* Effect.logInfo("routine t3 info");
      yield* Effect.logWarning("real warning with Bearer secret_token_123456");
      yield* Effect.logError("real error");
    });

    const defaultRun = await runWithServerLogger(undefined, emitBatch);
    const defaultJoined = defaultRun.lines.join("\n");
    expect(defaultJoined).not.toContain("debug noise");
    expect(defaultJoined).not.toContain("routine t3 info");
    expect(defaultJoined).toContain("real warning");
    expect(defaultJoined).not.toContain("secret_token_123456");
    expect(defaultJoined).toContain("real error");

    // Direct structured lifecycle logs bypass Effect's MinimumLogLevel.
    defaultRun.target.log(JSON.stringify({ t3flare: "booted", trigger: "request" }));
    expect(defaultRun.lines.at(-1)).toContain('"t3flare":"booted"');

    // Invalid override falls back to Warn.
    const invalidRun = await runWithServerLogger("not-a-level", emitBatch);
    const invalidJoined = invalidRun.lines.join("\n");
    expect(invalidJoined).not.toContain("routine t3 info");
    expect(invalidJoined).toContain("real warning");

    // Explicit Info override restores Effect.logInfo.
    const infoRun = await runWithServerLogger("Info", emitBatch);
    const infoJoined = infoRun.lines.join("\n");
    expect(infoJoined).not.toContain("debug noise");
    expect(infoJoined).toContain("routine t3 info");
    expect(infoJoined).toContain("real warning");
  });

  it("preserves publishRecorder Info events when scoped MinimumLogLevel is Info under a Warn default", async () => {
    const recorder = makePublishRecorder({ read: () => [], write: () => undefined });
    const scopedRelayLog = Effect.logInfo("publishing agent activity for thread", {
      threadId: "thread-1",
      statePhase: "running",
    }).pipe(
      Effect.provideService(
        References.MinimumLogLevel,
        LogLevel.isGreaterThan(DEFAULT_LOG_LEVEL, "Info") ? "Info" : DEFAULT_LOG_LEVEL,
      ),
    );

    await runWithServerLogger(
      undefined,
      Effect.gen(function* () {
        yield* Effect.logInfo("suppressed server info");
        yield* scopedRelayLog;
      }),
      [recorder.logger],
    );

    expect(recorder.entries()).toHaveLength(1);
    expect(recorder.entries()[0]?.event).toBe("publishing");
    expect(recorder.entries()[0]?.threadId).toBe("thread-1");
  });
});
