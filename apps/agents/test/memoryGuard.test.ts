// Proves `t3flare-memory-guard` and `command.bash` on Ubuntu 26.04 bash:
// - Passes `--ignore` (not `--avoid`) to earlyoom so critical processes are excluded completely.
// - Parses both earlyoom v1.9+ (`oom_score/oom_score_adj/VmRSS/cmdline`) and legacy (`badness/VmRSS`) stop lines,
//   without leaking `cmdline` arguments into note files.
// - Deduplicates SIGTERM+SIGKILL on the same PID and ignores earlyoom's startup banner.
// - `command.bash` prints up to 20 notes per command and summarizes any burst overflow on one line.
// @effect-diagnostics nodeBuiltinImport:off
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import { beforeAll, describe, expect, it, type TestContext } from "vitest";

const IMAGE = "ubuntu:26.04@sha256:6a06111c3b0a8600feadb270aec771dc239bf407b25625f93f44ab00e11f4d3c";
const docker = spawnSync("docker", ["info"], { encoding: "utf8", timeout: 20_000 }).status === 0;
const imageDir = path.resolve(import.meta.dirname, "../../sandbox-image/image");
const guardScript = fs.readFileSync(path.join(imageDir, "t3flare-memory-guard"), "utf8");
const commandBash = fs.readFileSync(path.join(imageDir, "command.bash"), "utf8");
let pulled = false;

const withImage = (name: string, fn: () => void) =>
  it(name, (context: TestContext) => {
    if (!pulled) context.skip();
    fn();
  });

describe.skipIf(!docker)("t3flare-memory-guard and command.bash", { timeout: 120_000 }, () => {
  beforeAll(() => {
    pulled =
      spawnSync("docker", ["image", "inspect", IMAGE], { encoding: "utf8" }).status === 0 ||
      spawnSync("docker", ["pull", "-q", IMAGE], { encoding: "utf8", timeout: 300_000 }).status === 0;
    if (!pulled && process.env.CI !== undefined) throw new Error(`could not pull ${IMAGE}`);
  }, 320_000);

  withImage(
    "passes --ignore, parses earlyoom v1.9+ & legacy lines with PID dedup, and caps command.bash bursts",
    () => {
      const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
      const script = `set -euo pipefail
mkdir -p /t/notes /t/burst
printf %s '${b64(guardScript)}' | base64 -d > /t/guard
chmod 755 /t/guard
printf %s '${b64(commandBash)}' | base64 -d > /t/command.bash

cat > /t/fake-earlyoom <<'EOF'
#!/bin/bash
printf '%s\\n' "$*" > /t/earlyoom-args
echo 'sending SIGTERM when mem <= 15.00% and swap <= 10.00%,'
echo 'sending SIGKILL when mem <= 8.00% and swap <= 5.00%,'
echo 'sending SIGTERM to process 157 uid 0 "git": oom_score 687, oom_score_adj 0, VmRSS 268 MiB, cmdline "git ls-remote https://secret-token@example.com"'
sleep 0.01
echo 'sending SIGKILL to process 157 uid 0 "git": oom_score 687, oom_score_adj 0, VmRSS 268 MiB, cmdline "git ls-remote https://secret-token@example.com"'
sleep 0.01
echo 'sending SIGTERM to process 204 uid 0 "node": badness 412, VmRSS 512 MiB'
sleep 0.01
echo 'sending SIGTERM to process unknown format'
EOF
chmod 755 /t/fake-earlyoom

T3FLARE_EARLYOOM=/t/fake-earlyoom T3FLARE_MEMORY_NOTES=/t/notes /t/guard > /t/guard.out

echo "ARGS $(cat /t/earlyoom-args)"
echo "COUNT $(ls /t/notes | wc -l)"
i=0
for f in /t/notes/*; do
  echo "NOTE_$i $(cat "$f")"
  i=$((i + 1))
done

# Run a command with BASH_ENV=/t/command.bash while 25 notes arrive -> prints 20 individual notes + 1 summary line.
BASH_ENV=/t/command.bash T3FLARE_MEMORY_NOTES=/t/burst bash -c '
  base=\${EPOCHREALTIME/[.,]/}
  for k in $(seq 1 25); do
    printf "t3flare: note %d\\n" "$k" > "/t/burst/$((base + k))"
  done
' 2> /t/burst.err
echo "BURST_LINES $(wc -l < /t/burst.err)"
echo "BURST_LAST $(tail -n 1 /t/burst.err)"
`;

      const result = spawnSync("docker", ["run", "--rm", "-i", IMAGE, "bash", "-s"], {
        input: script,
        encoding: "utf8",
        timeout: 120_000,
      });
      expect(result.status, result.stderr).toBe(0);
      const lines = result.stdout.split("\n");
      const field = (name: string) => lines.find((l) => l.startsWith(`${name} `))?.slice(name.length + 1) ?? "";

      const args = field("ARGS");
      expect(args).toContain("--ignore ^(computerd|t3flare-supervi|t3flare-memory-|t3flare-docker-)$");
      expect(args).not.toContain("--avoid");

      // 3 notes: pid 157 (deduped across SIGTERM+SIGKILL), pid 204 (legacy badness), and 1 fallback unknown-format line.
      expect(field("COUNT")).toBe("3");
      const note0 = field("NOTE_0");
      expect(note0).toContain("stopped `git` (pid 157, 268 MiB)");
      expect(note0).not.toContain("secret-token");
      expect(field("NOTE_1")).toContain("stopped `node` (pid 204, 512 MiB)");
      expect(field("NOTE_2")).toContain("stopped a process at ");

      // Burst cap: 20 individual notes + 1 summary line = 21 lines.
      expect(field("BURST_LINES")).toBe("21");
      expect(field("BURST_LAST")).toBe("t3flare: the memory guard stopped 5 more processes while this command ran.");
    },
  );
});
