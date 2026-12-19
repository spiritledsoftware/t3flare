// t3's TerminalManager in the Cloud Environment (step 2b, ADR-0021): a Layer of ours that restates `Manager.make` and
// calls t3's exported `makeWithOptions`, so all of t3's terminal behaviour (sessions, viewers, scrollback, history
// files, resume, setup scripts) stays stock above the PTY seam. `TerminalManager.layer` is not used.
//
// The options that differ from `make`:
// - `env`: a fixed base, never `process.env` (review F0's second layer; the PTY adapter's allowlist is the third);
// - `ptyAdapter`: ours (`ptyAdapter.ts`), shells in the Workspace's Container;
// - `shellResolver`: bash;
// - `subprocessInspector`: the rc file's markers (review F1), so t3 never spawns `ps` and `closeIdle` keeps a terminal
//   that runs `npm run dev`;
// - `historyByteLimit` and `maxRetainedInactiveSessions` from t3flare's `TERMINAL_HISTORY_KIB` and `EXITED_TERMINALS_KEPT`
//   (SPI-1364, SPI-1387, SPI-1391): stock t3's 8 MiB and 128, which fit because Patch 0009 keeps each Terminal's
//   history in its log file, in the DO's storage, rather than in the isolate's memory;
// - `registerTerminalProcesses` and `unregisterTerminal` name each shell's thread and terminal for our port discovery
//   (G11, `preview/portDiscovery.ts`), which attributes a listener by its shell's key: the inspector reports the shell's
//   own (synthetic) pid for that, and nothing else reads it;
// - t3's shell lookup (`SpawnExecutableResolution`, since v0.1.11-nightly.20261117.4825) checks this process's disk, where
//   no shell exists: a shell the Container has (`SHELLS`) resolves to itself, any other to none, so t3 tries its next;
// - no `resolveProviderInstanceEnvironment` (a provider instance's env can carry credentials, ADR-0016; review F10);
// - no `browserCommand` (stock writes a host helper script under `/t3` invoking `t3 browser open`, unreachable inside a
//   Workspace's Container).
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import { EXITED_TERMINALS_KEPT, TERMINAL_HISTORY_KIB } from "@t3flare/harness-registry";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ServerConfig from "t3/src/config.ts";
import * as ProcessRunner from "t3/src/processRunner.ts";
import * as TerminalManager from "t3/src/terminal/Manager.ts";

import { locate } from "../agents/workspaceClient.ts";
import { setCurrentTerminals } from "./current.ts";
import { SHELLS, TerminalProcesses } from "./ptyAdapter.ts";

/** The shell's base env: t3 adds its own runtime keys (`T3CODE_*`, `NO_COLOR`, …) on top. */
export const TERMINAL_BASE_ENV: Readonly<Record<string, string>> = {
  TERM: "xterm-256color",
  LANG: "C.UTF-8",
  SHELL: "/bin/bash",
};

const newKey = (): string => {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return `term-${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
};

export const makeTerminalProcesses = (): TerminalProcesses =>
  new TerminalProcesses({
    newKey,
    place: (cwd) => {
      const located = locate(cwd);
      if (located === undefined) return undefined;
      const parent = located.record.kind === "worktree" ? located.record.parent : null;
      return {
        workspace: located.id,
        t3Path: `/w/${located.id}`,
        remote: located.rpc,
        ...(parent === null ? {} : { projectRoot: `/w/${parent}` }),
      };
    },
  });

/** `makeWithOptions`' options for this Environment's terminals (shared with the Node test of the real stack). */
export const terminalManagerOptions = (processes: TerminalProcesses, logsDir: string) => ({
  logsDir,
  env: { ...TERMINAL_BASE_ENV },
  shellResolver: () => "/bin/bash",
  // SPI-1364, SPI-1387, SPI-1391: stock t3's values, as named constants.
  historyByteLimit: TERMINAL_HISTORY_KIB * 1024,
  maxRetainedInactiveSessions: EXITED_TERMINALS_KEPT,
  ptyAdapter: {
    spawn: (input: PtyAdapter.PtySpawnInput) =>
      Effect.try({
        try: (): PtyAdapter.PtyProcess => processes.spawn(input),
        catch: (cause) => new PtyAdapter.PtySpawnError({ adapter: "t3flare", shell: input.shell, cause }),
      }),
  },
  subprocessInspector: (pid: number) =>
    Effect.succeed({ hasRunningSubprocess: processes.busy(pid), childCommand: null, processIds: [pid] }),
  registerTerminalProcesses: (input: {
    readonly threadId: string;
    readonly terminalId: string;
    readonly processIds: ReadonlyArray<number>;
  }) => Effect.sync(() => processes.registerOwner(input)),
  unregisterTerminal: (input: { readonly threadId: string; readonly terminalId: string }) =>
    Effect.sync(() => processes.unregisterOwner(input)),
});

/** A shell as the Container resolves it: one of `SHELLS` is itself (the PTY adapter runs it there), any other none. */
export const containerShell = (command: string): string | undefined => (SHELLS.has(command) ? command : undefined);

export const layer = Layer.effect(
  TerminalManager.TerminalManager,
  Effect.gen(function* () {
    const { terminalLogsDir } = yield* ServerConfig.ServerConfig;
    const processes = makeTerminalProcesses();
    setCurrentTerminals(processes);
    return yield* TerminalManager.makeWithOptions(terminalManagerOptions(processes, terminalLogsDir)).pipe(
      Effect.provideService(SpawnExecutableResolution, containerShell),
    );
  }),
).pipe(Layer.provide(ProcessRunner.layer));
