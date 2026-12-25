// The kill script (apps/sandbox-image/src/kill.ts) run on the Workspace's Container only while it runs, never starting it.
//
// It runs straight on the platform's `ctx.container`, not through computer's Container backend: the backend starts a
// stopped Container to run a command, and the platform's `exec` never does (only `start()` starts one; `exec` needs a
// running Container, https://developers.cloudflare.com/containers/api/durable-object-container/). So a Container that
// stops between the `running` check and the exec makes the exec fail, and that failure is read as "not running": a
// stopped Container has no processes left to kill. No window remains in which a kill could start a Container.
import { type KillAnswer, killAnswer, killArgv } from "@t3flare/sandbox-image/kill";

/** What of the platform's Container a kill uses. */
export type RunningContainer = Pick<Container, "running" | "exec">;

export interface KillOutput {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type TerminalKillLogEvent =
  | {
      readonly t3flare: "terminal-kill";
      readonly markers: number;
      readonly killed: number;
      readonly survivors: number;
      readonly signal?: "TERM" | "KILL";
    }
  | {
      readonly t3flare: "terminal-kill";
      readonly markers: number;
      readonly parsed: false;
    };

/** Structured `terminal-kill` log summary from a parsed `KillAnswer` (never logs raw script stdout). */
export const terminalKillLog = (markers: number, answer: KillAnswer | undefined): TerminalKillLogEvent =>
  answer === undefined
    ? { t3flare: "terminal-kill", markers, parsed: false }
    : {
        t3flare: "terminal-kill",
        markers,
        killed: Math.max(0, answer.signalled - answer.survivors),
        survivors: answer.survivors,
        ...(answer.signal === null ? {} : { signal: answer.signal }),
      };

/** Runs the kill script on `markers` in `container`, logs the parsed summary, and returns the `KillAnswer`. */
export const killTerminalMarkers = async (
  container: RunningContainer | undefined,
  markers: ReadonlyArray<string>,
  graceMs: number,
  log: (event: TerminalKillLogEvent) => void,
): Promise<KillAnswer | undefined> => {
  const output = await killInRunningContainer(container, markers, graceMs);
  if (output === undefined) return undefined;
  const answer = killAnswer(output.stdout);
  log(terminalKillLog(markers.length, answer));
  return answer;
};

/** Runs the kill script on `markers` in `container` and gives its output; undefined when it is not running (or none). */
export const killInRunningContainer = async (
  container: RunningContainer | undefined,
  markers: ReadonlyArray<string>,
  /** TERM, then KILL after this (`STOP_GRACE_SECONDS`). */
  graceMs: number,
): Promise<KillOutput | undefined> => {
  const argv = killArgv(markers, graceMs);
  if (container === undefined || !container.running || argv.length === 0) return undefined;
  let output: ExecOutput;
  try {
    const child = await container.exec([...argv], {});
    output = await child.output();
  } catch (error) {
    // Stopped under the kill: its processes went with it.
    if (!container.running) return undefined;
    throw error;
  }
  const decoder = new TextDecoder();
  return { exitCode: output.exitCode, stdout: decoder.decode(output.stdout), stderr: decoder.decode(output.stderr) };
};
