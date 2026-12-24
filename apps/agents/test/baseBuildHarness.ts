// Shared in-memory `BaseBuild` test harness for Builder CLI override tests (binary & npm).
import { type BuilderCliOverride, resolveEnvironment } from "@t3flare/harness-registry";

import { BaseBuild, type BuilderContainer } from "../src/workspace/baseBuild.ts";

export const TEST_WORKSPACE_IMAGE = "registry/workspace@sha256:1111";

export const makeBuilderHarness = (initialSettings: {
  imageSetup?: string;
  globalMiseConfig?: string;
  cliOverrides?: ReadonlyArray<BuilderCliOverride>;
  variables?: ReadonlyArray<{ name: string; value: string; secret: boolean }>;
}) => {
  const kv = new Map<string, unknown>();
  let nowMs = 1_000_000;
  let running = false;
  let nextSnap = 1;
  let runExitCode: number | null = 0;
  let runStage = "image-setup";
  let logTail = "";
  let proofPasses = true;
  const writtenFiles = new Map<string, string>();
  const proofCommands: Array<string> = [];
  const pendingWaitUntil: Array<Promise<unknown>> = [];
  const reports: Array<unknown> = [];
  let settings = resolveEnvironment({
    revision: 1,
    settings: {
      imageSetup: initialSettings.imageSetup ?? "",
      globalMiseConfig: initialSettings.globalMiseConfig ?? "",
      ...(initialSettings.cliOverrides ? { cliOverrides: initialSettings.cliOverrides } : {}),
      ...(initialSettings.variables ? { variables: initialSettings.variables } : {}),
    },
  });

  const container: BuilderContainer = {
    running: () => running,
    start: () => void (running = true),
    exec: async (argv, opts) => {
      if (argv[0] === "true") return { exitCode: 0, stdout: "" };
      const script = argv[2] ?? "";
      if (script.includes("cat >")) {
        writtenFiles.set(argv[4]!, opts.stdin ?? "");
        return { exitCode: 0, stdout: "" };
      }
      if (script.includes("setsid")) return { exitCode: 0, stdout: "launched\n" };
      if (script.includes("/exit")) return { exitCode: 0, stdout: runExitCode === null ? "" : `${runExitCode}\n` };
      if (script.includes("/stage")) return { exitCode: 0, stdout: `${runStage}\n` };
      if (script.includes("tail -c")) return { exitCode: 0, stdout: logTail };
      if (script.includes("computerd")) {
        proofCommands.push(script);
        return { exitCode: proofPasses ? 0 : 1, stdout: "" };
      }
      return { exitCode: 0, stdout: "" };
    },
    snapshot: async () => ({ id: `snap-${nextSnap++}`, size: 42_000 }),
    monitor: () => new Promise(() => {}),
    destroy: async () => void (running = false),
  };

  let randCounter = 1;
  const builder = new BaseBuild(
    {
      container,
      storage: {
        get: <T>(key: string) => kv.get(key) as T | undefined,
        put: <T>(key: string, value: T) => void kv.set(key, structuredClone(value)),
        delete: (key: string) => void kv.delete(key),
      },
      inputs: async () => ({ settings, image: TEST_WORKSPACE_IMAGE }),
      image: () => TEST_WORKSPACE_IMAGE,
      setAlarm: async () => undefined,
      waitUntil: (p) => void pendingWaitUntil.push(p),
      report: (rec) => void reports.push(rec),
      lease: { acquire: async () => ({ ok: true }), release: async () => undefined },
      now: () => nowMs,
      random: (n) => new Uint8Array(n).fill(randCounter++),
    },
    { commandEnv: {} },
  );

  const driveToEnd = async (maxSteps = 10, stepMs = 5_000) => {
    for (let i = 0; i < maxSteps; i++) {
      await Promise.all(pendingWaitUntil.splice(0));
      nowMs += stepMs;
      await builder.alarm();
      await Promise.all(pendingWaitUntil.splice(0));
    }
  };

  return {
    builder,
    writtenFiles,
    proofCommands,
    reports,
    setSettings: (next: typeof settings) => void (settings = next),
    setOutcome: (opts: { exitCode?: number | null; stage?: string; logTail?: string; proofPasses?: boolean }) => {
      if ("exitCode" in opts && opts.exitCode !== undefined) runExitCode = opts.exitCode;
      if (opts.stage !== undefined) runStage = opts.stage;
      if (opts.logTail !== undefined) logTail = opts.logTail;
      if (opts.proofPasses !== undefined) proofPasses = opts.proofPasses;
    },
    driveToEnd,
  };
};
