// Container setup wrapper script on Ubuntu 26.04 (uutils coreutils + util-linux flock): execution in / with HOME=/root,
// TERM/KILL timeouts, killed-wrapper retry joining the running script once-only, output tail window, and mark splitting.
// @effect-diagnostics nodeBuiltinImport:off
import { spawnSync } from "node:child_process";

import {
  CONTAINER_SETUP_SCRIPT,
  containerSetupArgv,
  parseContainerSetupAnswer,
} from "@t3flare/sandbox-image/containerSetup";
import { beforeAll, describe, expect, it, type TestContext } from "vitest";

const IMAGE = "ubuntu:26.04@sha256:6a06111c3b0a8600feadb270aec771dc239bf407b25625f93f44ab00e11f4d3c";
const docker = spawnSync("docker", ["info"], { encoding: "utf8", timeout: 20_000 }).status === 0;
let pulled = false;

const withImage = (name: string, fn: () => void) =>
  it(name, (context: TestContext) => {
    if (!pulled) context.skip();
    fn();
  });

const run = (
  cases: ReadonlyArray<{
    readonly text: string;
    readonly seconds?: number;
    readonly window?: number;
    readonly env?: string;
  }>,
  extra = "",
) => {
  const steps = cases
    .map(({ text, seconds = 60, window = 48 * 1024, env = "" }, index) => {
      const argv = containerSetupArgv("x".repeat(64), seconds, window).slice(3);
      return `printf %s '${Buffer.from(text).toString("base64")}' | base64 -d > /t/in
sha=$(sha256sum /t/in | cut -c1-64)
echo "OUT ${index} $(cd /tmp && ${env} bash -c "$SCRIPT" ${argv[0]} "$sha" ${argv[2]} ${argv[3]} < /t/in 2>/dev/null | base64 -w0)"`;
    })
    .join("\n");
  const script = `mkdir -p /t
cat > /t/script.sh <<'T3FLARE_EOF'
${CONTAINER_SETUP_SCRIPT}
T3FLARE_EOF
SCRIPT=$(cat /t/script.sh)
${steps}
${extra}
`;
  const result = spawnSync("docker", ["run", "--rm", "-i", IMAGE, "bash", "-s"], {
    input: script,
    encoding: "utf8",
    timeout: 120_000,
  });
  const lines = result.stdout.split("\n");
  const field = (name: string) => lines.find((each) => each.startsWith(`${name} `))?.slice(name.length + 1) ?? "";
  const parseField = (name: string) => parseContainerSetupAnswer(Buffer.from(field(name), "base64").toString("utf8"));
  return {
    cases: cases.map((_, index) => parseField(`OUT ${index}`)),
    field,
    parseField,
  };
};

describe.skipIf(!docker)("the Container setup's wrapper script", { timeout: 120_000 }, () => {
  beforeAll(() => {
    pulled =
      spawnSync("docker", ["image", "inspect", IMAGE], { encoding: "utf8" }).status === 0 ||
      spawnSync("docker", ["pull", "-q", IMAGE], { encoding: "utf8", timeout: 300_000 }).status === 0;
    if (!pulled && process.env.CI !== undefined) throw new Error(`could not pull ${IMAGE}`);
  }, 320_000);

  withImage(
    "runs once per disk in / with HOME=/root, caps output window, enforces TERM/KILL timeouts, reaps process groups on any non-zero exit while keeping clean background children, and joins a live script after a killed wrapper",
    () => {
      const {
        cases: [ok, again, long, term, kill, innerTimeout, cleanBg],
        field,
        parseField,
      } = run(
        [
          { text: 'echo "pwd=$(pwd) home=$HOME" >> /root/log\ncat /root/log\n', env: "HOME=/elsewhere" },
          { text: 'echo "pwd=$(pwd) home=$HOME" >> /root/log\ncat /root/log\n', env: "HOME=/elsewhere" },
          { text: `head -c 20000 /dev/zero | tr '\\0' a\necho END\n`, window: 8192 },
          {
            text: "bash -c 'trap \"\" TERM; sleep 60' &\necho $! > /t/term-orphan.pid\necho started\nsleep 30\n",
            seconds: 1,
          },
          {
            text: "trap '' TERM\nbash -c 'trap \"\" TERM; sleep 60' &\necho $! > /t/kill-orphan.pid\necho stubborn\nsleep 30\n",
            seconds: 1,
          },
          {
            text: "bash -c 'trap \"\" TERM; sleep 60' &\necho $! > /t/fail-orphan.pid\ntimeout 1 sleep 10\n",
            seconds: 60,
          },
          { text: "sleep 60 </dev/null >/dev/null 2>&1 &\necho $! > /t/clean-bg.pid\necho bg-started\n", seconds: 60 },
        ],
        `echo "TERM_ORPHAN $(kill -0 "$(cat /t/term-orphan.pid)" 2>/dev/null && echo alive || echo dead)"
echo "KILL_ORPHAN $(kill -0 "$(cat /t/kill-orphan.pid)" 2>/dev/null && echo alive || echo dead)"
echo "FAIL_ORPHAN $(kill -0 "$(cat /t/fail-orphan.pid)" 2>/dev/null && echo alive || echo dead)"
echo "CLEAN_BG $(kill -0 "$(cat /t/clean-bg.pid)" 2>/dev/null && echo alive || echo dead)"
kill -9 "$(cat /t/clean-bg.pid)" 2>/dev/null || true
printf 'echo run >> /root/runs\ntouch /t/ready\ni=0; until [ -f /t/killed ] || [ "$i" -ge 100 ]; do sleep 0.05; i=$((i + 1)); done\nsleep 0.3\necho finished\nexit 4\n' > /t/in
sha=$(sha256sum /t/in | cut -c1-64)
bash -c "$SCRIPT" t3flare-container-setup "$sha" 60 65536 < /t/in > /t/first 2>/dev/null &
first=$!
i=0; until [ -f /t/ready ] || [ "$i" -ge 100 ]; do sleep 0.05; i=$((i + 1)); done
kill -9 "$first"
wait "$first" 2>/dev/null || true
touch /t/killed
echo "RETRY $(bash -c "$SCRIPT" t3flare-container-setup "$sha" 60 65536 < /t/in 2>/dev/null | base64 -w0)"
echo "RUNS $(wc -l < /root/runs)"`,
      );
      expect(ok).toMatchObject({ answer: { exitCode: 0, timedOut: false }, output: "pwd=/ home=/root\n" });
      expect(again).toEqual(ok);
      expect(long?.output.length).toBe(8192);
      expect(long?.output.endsWith("aaaaEND\n")).toBe(true);
      expect(term).toMatchObject({ answer: { exitCode: 124, timedOut: true }, output: "started\n" });
      expect(kill).toMatchObject({ answer: { exitCode: 137, timedOut: true } });
      expect(innerTimeout).toMatchObject({ answer: { exitCode: 124, timedOut: false } });
      expect(cleanBg).toMatchObject({ answer: { exitCode: 0, timedOut: false }, output: "bg-started\n" });
      expect(field("TERM_ORPHAN")).toBe("dead");
      expect(field("KILL_ORPHAN")).toBe("dead");
      expect(field("FAIL_ORPHAN")).toBe("dead");
      expect(field("CLEAN_BG")).toBe("alive");
      expect(field("RUNS")).toBe("1");
      expect(parseField("RETRY")).toMatchObject({
        answer: { exitCode: 4, timedOut: false },
        output: "finished\n",
      });
    },
  );
});

describe("parseContainerSetupAnswer", () => {
  it("splits at the last mark so user output containing the mark cannot spoof the answer", () => {
    const good = { sha256: "a".repeat(64), exitCode: 0, timedOut: false, ms: 3 };
    const text = `@@t3flare-container-setup@@{}\n\n@@t3flare-container-setup@@${JSON.stringify(good)}\n`;
    expect(parseContainerSetupAnswer(text)).toEqual({ output: "@@t3flare-container-setup@@{}\n", answer: good });
  });
});
