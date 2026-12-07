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
`;
  const result = spawnSync("docker", ["run", "--rm", "-i", IMAGE, "bash", "-s"], {
    input: script,
    encoding: "utf8",
    timeout: 120_000,
  });
  const lines = result.stdout.split("\n");
  return cases.map((_, index) => {
    const line = lines.find((each) => each.startsWith(`OUT ${index} `))?.slice(`OUT ${index} `.length) ?? "";
    return parseContainerSetupAnswer(Buffer.from(line, "base64").toString("utf8"));
  });
};

describe.skipIf(!docker)("the Container setup's wrapper script", { timeout: 120_000 }, () => {
  beforeAll(() => {
    pulled =
      spawnSync("docker", ["image", "inspect", IMAGE], { encoding: "utf8" }).status === 0 ||
      spawnSync("docker", ["pull", "-q", IMAGE], { encoding: "utf8", timeout: 300_000 }).status === 0;
    if (!pulled && process.env.CI !== undefined) throw new Error(`could not pull ${IMAGE}`);
  }, 320_000);

  withImage("runs once per disk in / with HOME=/root, caps output window, and enforces TERM/KILL timeouts", () => {
    const [ok, again, long, term, kill] = run([
      { text: 'echo "pwd=$(pwd) home=$HOME" >> /root/log\ncat /root/log\n', env: "HOME=/elsewhere" },
      { text: 'echo "pwd=$(pwd) home=$HOME" >> /root/log\ncat /root/log\n', env: "HOME=/elsewhere" },
      { text: `head -c 20000 /dev/zero | tr '\\0' a\necho END\n`, window: 8192 },
      { text: "echo started\nsleep 30\n", seconds: 1 },
      { text: "trap '' TERM\necho stubborn\nsleep 30\n", seconds: 1 },
    ]);
    expect(ok).toMatchObject({ answer: { exitCode: 0, timedOut: false }, output: "pwd=/ home=/root\n" });
    expect(again).toEqual(ok);
    expect(long?.output.length).toBe(8192);
    expect(long?.output.endsWith("aaaaEND\n")).toBe(true);
    expect(term).toMatchObject({ answer: { exitCode: 124, timedOut: true }, output: "started\n" });
    expect(kill).toMatchObject({ answer: { exitCode: 137, timedOut: true } });
  });

  withImage("a retry after a killed wrapper waits for the live script without running it twice", () => {
    const script = `mkdir -p /t
cat > /t/script.sh <<'T3FLARE_EOF'
${CONTAINER_SETUP_SCRIPT}
T3FLARE_EOF
printf 'echo run >> /root/runs\nsleep 3\necho finished\nexit 4\n' > /t/in
sha=$(sha256sum /t/in | cut -c1-64)
bash -c "$(cat /t/script.sh)" t3flare-container-setup "$sha" 60 65536 < /t/in > /t/first 2>/dev/null &
first=$!
sleep 1
kill -9 $first
echo "RETRY $(bash -c "$(cat /t/script.sh)" t3flare-container-setup "$sha" 60 65536 < /t/in 2>/dev/null | base64 -w0)"
echo "RUNS $(wc -l < /root/runs)"
`;
    const result = spawnSync("docker", ["run", "--rm", "-i", IMAGE, "bash", "-s"], {
      input: script,
      encoding: "utf8",
      timeout: 120_000,
    });
    const field = (name: string) =>
      result.stdout
        .split("\n")
        .find((line) => line.startsWith(`${name} `))
        ?.slice(name.length + 1) ?? "";
    expect(field("RUNS")).toBe("1");
    expect(parseContainerSetupAnswer(Buffer.from(field("RETRY"), "base64").toString("utf8"))).toMatchObject({
      answer: { exitCode: 4, timedOut: false },
      output: "finished\n",
    });
  });
});

describe("parseContainerSetupAnswer", () => {
  it("splits at the last mark so user output containing the mark cannot spoof the answer", () => {
    const good = { sha256: "a".repeat(64), exitCode: 0, timedOut: false, ms: 3 };
    const text = `@@t3flare-container-setup@@{}\n\n@@t3flare-container-setup@@${JSON.stringify(good)}\n`;
    expect(parseContainerSetupAnswer(text)).toEqual({ output: "@@t3flare-container-setup@@{}\n", answer: good });
  });
});
