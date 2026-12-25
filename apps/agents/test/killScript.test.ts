// The Container kill script's choice of processes (step 2a part 2; apps/sandbox-image/src/kill.ts), on real processes:
// each case runs in an Ubuntu container (the image's base) with Docker, and is skipped without Docker. The script runs as
// `killArgv(...)` would, as one `/bin/sh -c` command line (`killCommand(...)`).
// @effect-diagnostics nodeBuiltinImport:off
import { spawnSync } from "node:child_process";

import { inBash } from "@t3flare/computer-env/shell";
import { killCommand } from "@t3flare/sandbox-image/kill";
import { describe, expect, it } from "vitest";

const IMAGE = "ubuntu:26.04";
const docker = spawnSync("docker", ["image", "inspect", IMAGE], { encoding: "utf8" }).status === 0;

interface Proc {
  readonly pid: number;
  readonly pgid: number;
  readonly mark: string;
  readonly args: string;
}

/** Runs `setup` (bash, starting processes), then the kill for `ids`: its answer, the time it took, what is left. */
const run = (setup: string, ids: ReadonlyArray<string>, graceMs?: number) => {
  // The case goes in on stdin (a bind mount of a host directory is not there on every Docker host).
  const script = `mkdir -p /t && cat > /t/kill.sh <<'T3FLARE_KILL_EOF'
${killCommand(ids, graceMs)}
T3FLARE_KILL_EOF
${setup}
sleep 0.5
start=\${EPOCHREALTIME/[.,]/}
answer=$(sh /t/kill.sh)
end=\${EPOCHREALTIME/[.,]/}
echo "ANSWER $answer"
echo "MS $(( (end - start) / 1000 ))"
for dir in /proc/[0-9]*; do
  pid=\${dir#/proc/}
  [ "$pid" = "$$" ] && continue
  read -r stat < "$dir/stat" 2>/dev/null || continue
  rest=\${stat##*) }; set -- $rest
  [ "$1" = Z ] && continue
  mark=$(tr '\\0' '\\n' < "$dir/environ" 2>/dev/null | sed -n 's/^T3FLARE_EXEC=//p')
  echo "PROC $pid $3 \${mark:--} $(tr '\\0' ' ' < "$dir/cmdline")"
done
`;
  const result = spawnSync("docker", ["run", "--rm", "-i", IMAGE, "bash", "-s"], {
    input: script,
    encoding: "utf8",
    timeout: 60_000,
  });
  const lines = result.stdout.split("\n");
  const answer = JSON.parse(lines.find((line) => line.startsWith("ANSWER "))?.slice(7) ?? "null") as {
    signalled: number;
    survivors: number;
    signal: "TERM" | "KILL" | null;
  } | null;
  const ms = Number(lines.find((line) => line.startsWith("MS "))?.slice(3));
  const left: Array<Proc> = lines
    .filter((line) => line.startsWith("PROC "))
    .map((line) => {
      const [, pid, pgid, mark, ...args] = line.split(" ");
      return { pid: Number(pid), pgid: Number(pgid), mark: mark!, args: args.join(" ").trim() };
    });
  const info = lines.filter((line) => line.startsWith("INFO ")).map((line) => line.slice(5));
  return { answer, ms, left, info, stderr: result.stderr };
};

const sleeps = (left: ReadonlyArray<Proc>) =>
  left
    .filter((proc) => proc.args.startsWith("sleep"))
    .map((proc) => proc.args)
    .toSorted();

// Each case starts a Docker container, which takes seconds under the full parallel check.
describe.skipIf(!docker)("the kill script", { timeout: 60_000 }, () => {
  it("kills targeted groups, sub-groups, inBash wrappers, and marked shared-group members while sparing siblings and unmarked processes", () => {
    const quoted = (script: string) => `'${inBash(script).replaceAll("'", "'\\''")}'`;
    const probe = quoted(
      'read -r stat < /proc/$$/stat; rest=${stat##*) }; set -- $rest; echo "INFO group $(( $3 == $$ ))"; exit 3',
    );
    const setup = [
      // Container command (computer-env's wrapper under /bin/sh -c) leads its own group and keeps its exit status.
      `T3FLARE_EXEC=probe sh -c ${probe}; echo "INFO exit $?"`,
      `T3FLARE_EXEC=inbash sh -c ${quoted("sleep 609 & sleep 610")} &`,
      // Command's group: its shell, its child, and its background grandchild.
      `T3FLARE_EXEC=group setsid bash -c 'sleep 601 & sleep 602' &`,
      // Marked process that started its own group.
      `T3FLARE_EXEC=subgrp setsid bash -c 'setsid sleep 603 & sleep 604' &`,
      // Marked process alone in a group whose leader is unmarked: the leader and the rest live.
      `setsid bash -c 'T3FLARE_EXEC=shared sleep 605 & sleep 606; :' &`,
      // Another command's processes and every unmarked process are left alone.
      `T3FLARE_EXEC=other setsid sleep 607 &`,
      `sleep 608 &`,
    ].join("\n");
    const killedMarks = new Set(["group", "subgrp", "shared", "inbash"]);

    const result = run(setup, [...killedMarks]);

    expect(result.info).toEqual(["group 1", "exit 3"]);
    expect(result.answer).toMatchObject({ survivors: 0, signal: "TERM" });
    expect(result.left.filter((proc) => killedMarks.has(proc.mark))).toEqual([]);
    expect(sleeps(result.left)).toEqual(["sleep 606", "sleep 607", "sleep 608"]);
    expect(result.left.some((proc) => proc.args.startsWith("bash -c T3FLARE_EXEC=shared"))).toBe(true);
    expect(result.left.some((proc) => proc.mark === "other" && proc.args === "sleep 607")).toBe(true);
    expect(result.ms).toBeLessThan(3000);
  });

  it("kills a group that ignores TERM with KILL after the stop grace (STOP_GRACE_SECONDS, SPI-1387)", () => {
    const result = run(`T3FLARE_EXEC=a setsid bash -c 'trap "" TERM; sleep 600 & wait' &`, ["a"], 200);
    expect(result.answer).toMatchObject({ survivors: 0, signal: "KILL" });
    expect(sleeps(result.left)).toEqual([]);
    expect(result.ms).toBeGreaterThanOrEqual(200);
  });
});
