// Global mise config lay-down script on Ubuntu 26.04 (uutils coreutils + util-linux flock): timeout/KILL without
// leaking flock, git/gh safety guard, dotfiles fallback + if-changed + override, and pinned git system gitconfig.
// @effect-diagnostics nodeBuiltinImport:off
import { spawnSync } from "node:child_process";

import { ENVIRONMENT_SETTINGS } from "@t3flare/harness-registry";
import { DOTFILES_MISE_CONFIG, GLOBAL_MISE_CONFIG, GLOBAL_MISE_DIR } from "@t3flare/sandbox-image/env";
import {
  GLOBAL_MISE_BOUNDS,
  GLOBAL_MISE_SCRIPT,
  globalMiseArgs,
  globalMiseLockSeconds,
  parseGlobalMiseAnswer,
  SYSTEM_GITCONFIG,
} from "@t3flare/sandbox-image/globalMise";
import { beforeAll, describe, expect, it, type TestContext } from "vitest";

const DEFAULT_MINUTES = ENVIRONMENT_SETTINGS.globalMiseInstallMinutes.schema.default;
const IMAGE = "ubuntu:26.04@sha256:6a06111c3b0a8600feadb270aec771dc239bf407b25625f93f44ab00e11f4d3c";
const docker = spawnSync("docker", ["info"], { encoding: "utf8", timeout: 20_000 }).status === 0;
let pulled = false;

const withImage = (name: string, fn: () => void) =>
  it(name, (context: TestContext) => {
    if (!pulled) context.skip();
    fn();
  });

const STUBS = `mkdir -p /stub /t
cat > /stub/mise <<'EOF'
#!/bin/bash
echo "mise $* global=$(cat "$MISE_GLOBAL_CONFIG_FILE" | tr '\\n' ' ')" >> /t/calls
[ -n "\${STUB_IGNORE_TERM:-}" ] && trap '' TERM
[ -n "\${STUB_SLEEP:-}" ] && sleep "$STUB_SLEEP"
exit "\${STUB_INSTALL:-0}"
EOF
for tool in git gh; do cat > /stub/$tool <<EOF
#!/bin/bash
echo "$tool auto=\\$MISE_AUTO_INSTALL/\\$MISE_EXEC_AUTO_INSTALL/\\$MISE_NOT_FOUND_AUTO_INSTALL" >> /t/calls
grep -q "BREAK_\${tool^^}\\b" "\\$MISE_GLOBAL_CONFIG_FILE" && exit 1
exit 0
EOF
done
chmod +x /stub/*
export PATH=/stub:$PATH
mkdir -p $(dirname ${SYSTEM_GITCONFIG}) && printf '[credential]\\n\\thelper = "!t3flare/git-credential"\\n' > ${SYSTEM_GITCONFIG}
`;

const run = (
  cases: ReadonlyArray<{
    readonly text: string;
    readonly revision?: number;
    readonly env?: string;
    readonly before?: string;
    readonly after?: string;
    readonly reset?: boolean;
    readonly mode?: string;
    readonly args?: ReadonlyArray<string>;
  }>,
  options: { readonly shortBounds?: boolean } = {},
) => {
  const bounds =
    options.shortBounds === true ? "1 3" : `${DEFAULT_MINUTES * 60} ${globalMiseLockSeconds(DEFAULT_MINUTES)}`;
  const steps = cases
    .map(({ text, revision = 1, env = "", before = "", after = "", reset = false, mode = "lay-down", args }, index) => {
      const argv =
        args !== undefined
          ? args.join(" ")
          : `${revision} $(sha256sum /t/in | cut -c1-64) environment ${mode} ${bounds}`;
      const resetCmd = reset ? `rm -rf ${GLOBAL_MISE_DIR} ${DOTFILES_MISE_CONFIG}\n` : "";
      return `${resetCmd}: > /t/calls
${before}
printf %s '${Buffer.from(text).toString("base64")}' | base64 -d > /t/in
echo "ANSWER ${index} $(${env} bash -c "$SCRIPT" t3flare-global-mise ${argv} < /t/in 2>/dev/null | tail -n 1)"
echo "GLOBAL ${index} $([ -f ${GLOBAL_MISE_CONFIG} ] && base64 -w0 ${GLOBAL_MISE_CONFIG} || echo -)"
echo "LINK ${index} $(readlink ${GLOBAL_MISE_CONFIG} || echo -)"
echo "STAGED ${index} $(ls ${GLOBAL_MISE_DIR} | grep -c '^config\\..*\\.toml$')"
echo "CALLS ${index} $(base64 -w0 < /t/calls 2>/dev/null)"
${after}`;
    })
    .join("\n");
  const script = `${STUBS}
cat > /t/script.sh <<'T3FLARE_EOF'
${GLOBAL_MISE_SCRIPT}
T3FLARE_EOF
SCRIPT=$(${options.shortBounds === true ? `sed -e 's/timeout -k ${GLOBAL_MISE_BOUNDS.installKillAfter} /timeout -k 1 /' /t/script.sh` : "cat /t/script.sh"})
${steps}
`;
  const result = spawnSync("docker", ["run", "--rm", "-i", IMAGE, "bash", "-s"], {
    input: script,
    encoding: "utf8",
    timeout: 120_000,
  });
  const lines = result.stdout.split("\n");
  const field = (name: string, index: number) =>
    lines.find((line) => line.startsWith(`${name} ${index} `))?.slice(`${name} ${index} `.length) ?? "";
  const decode = (name: string) =>
    Buffer.from(lines.find((line) => line.startsWith(`${name} `))?.slice(name.length + 1) ?? "", "base64").toString(
      "utf8",
    );
  return {
    answers: cases.map((_, index) => parseGlobalMiseAnswer(field("ANSWER", index))),
    globals: cases.map((_, index) => {
      const value = field("GLOBAL", index);
      return value === "-" ? null : Buffer.from(value, "base64").toString("utf8");
    }),
    links: cases.map((_, index) => (field("LINK", index) === "-" ? null : field("LINK", index))),
    staged: cases.map((_, index) => Number(field("STAGED", index))),
    calls: cases.map((_, index) => {
      const raw = Buffer.from(field("CALLS", index), "base64").toString("utf8").trim();
      return raw === "" ? [] : raw.split("\n");
    }),
    decode,
  };
};

const NODE = '[tools]\nnode = "24.11.1"\n';
const dotfiles = (text: string) =>
  `mkdir -p ${DOTFILES_MISE_CONFIG.replace(/\/[^/]*$/, "")} && printf %s '${Buffer.from(text).toString("base64")}' | base64 -d > ${DOTFILES_MISE_CONFIG}`;

describe.skipIf(!docker)("the Global mise config's lay-down script", { timeout: 120_000 }, () => {
  beforeAll(() => {
    pulled =
      spawnSync("docker", ["image", "inspect", IMAGE], { encoding: "utf8" }).status === 0 ||
      spawnSync("docker", ["pull", "-q", IMAGE], { encoding: "utf8", timeout: 300_000 }).status === 0;
    if (!pulled && process.env.CI !== undefined) throw new Error(`could not pull ${IMAGE}`);
  }, 320_000);

  withImage("enforces TERM/KILL timeouts without leaking flock or orphaned process groups", () => {
    const result = run(
      [
        { text: NODE, env: "STUB_SLEEP=10" },
        {
          text: NODE,
          revision: 2,
          before: `cat > /stub/mise <<'EOF'
#!/bin/bash
trap '' TERM
bash -c 'trap "" TERM; sleep 60' &
echo $! > /t/orphan.pid
sleep 30
EOF
chmod +x /stub/mise`,
          after: `orphan=$(cat /t/orphan.pid 2>/dev/null || true)
echo "ORPHAN_ALIVE $(printf %s "$([ -n "$orphan" ] && kill -0 "$orphan" 2>/dev/null && echo yes || echo no)" | base64 -w0)"
echo "PGID_FILE $(printf %s "$([ -e ${GLOBAL_MISE_DIR}/install.pgid ] && echo yes || echo no)" | base64 -w0)"`,
        },
        {
          text: NODE,
          revision: 3,
          before: `cat > /stub/mise <<'EOF'
#!/bin/bash
exit 0
EOF
chmod +x /stub/mise`,
        },
      ],
      { shortBounds: true },
    );
    expect(result.answers.map((a) => [a?.install, a?.timedOut, a?.laid])).toEqual([
      [124, true, true],
      [137, true, true],
      [0, false, true],
    ]);
    expect(result.answers[2]?.locked).toBeUndefined();
    expect(result.decode("ORPHAN_ALIVE")).toBe("no");
    expect(result.decode("PGID_FILE")).toBe("no");
  });

  withImage(
    "guards git/gh with auto-install off, handles dotfiles fallback/if-changed/override, and propagates system gitconfig to pinned mise git",
    () => {
      const result = run([
        // Phase 1: valid config with auto-install off for git and gh
        { text: NODE },
        // Phase 2: reject configs that break git or gh
        { text: `# BREAK_GIT\n${NODE}`, reset: true },
        { text: `# BREAK_GH\n${NODE}`, revision: 2 },
        // Phase 3: dotfiles fallback, if-changed caching/re-check, and Global mise text overriding dotfiles
        { text: "", reset: true, before: dotfiles(NODE) },
        { text: "", mode: "if-changed" },
        { text: "", mode: "if-changed", before: dotfiles(`# BREAK_GH\n${NODE}`) },
        { text: NODE },
        // Phase 4: propagate system gitconfig to a pinned mise git without clobbering an existing one
        {
          text: NODE,
          reset: true,
          before: `mkdir -p /root/.local/share/mise/installs/conda-git/2.40.0/bin /root/.local/share/mise/installs/conda-git/2.56.0/etc
printf '#!/bin/sh\\n' > /root/.local/share/mise/installs/conda-git/2.40.0/bin/git; chmod +x /root/.local/share/mise/installs/conda-git/2.40.0/bin/git
cp -r /root/.local/share/mise/installs/conda-git/2.40.0/bin /root/.local/share/mise/installs/conda-git/2.56.0/
printf '[credential]\\n\\thelper = "!x t3flare/git-credential"\\n' > /root/.local/share/mise/installs/conda-git/2.56.0/etc/gitconfig`,
          args: globalMiseArgs({
            revision: 1,
            sha256: "a".repeat(64),
            source: "kept",
            mode: "lay-down",
            minutes: DEFAULT_MINUTES,
          }),
          after: `echo "PINNED $(base64 -w0 < /root/.local/share/mise/installs/conda-git/2.40.0/etc/gitconfig)"
echo "KEPT $(base64 -w0 < /root/.local/share/mise/installs/conda-git/2.56.0/etc/gitconfig)"`,
        },
      ]);

      // Phase 1
      expect(result.answers[0]).toMatchObject({ laid: true, install: 0, timedOut: false });
      expect(result.globals[0]).toBe(NODE);
      expect(result.staged[0]).toBe(0);
      expect(result.calls[0]).toEqual([
        `mise install global=[tools] node = "24.11.1" `,
        "git auto=false/false/false",
        "gh auto=false/false/false",
      ]);

      // Phase 2
      expect(result.answers.slice(1, 3).map((a) => a?.laid)).toEqual([false, false]);
      expect(result.globals.slice(1, 3)).toEqual([null, null]);
      expect(result.staged.slice(1, 3)).toEqual([0, 0]);

      // Phase 3
      expect(result.answers[3]).toMatchObject({ laid: true, dotfiles: true });
      expect(result.answers[4]).toMatchObject({ laid: true, dotfiles: true, unchanged: true });
      expect(result.answers[5]).toMatchObject({ laid: false, dotfiles: true });
      expect(result.answers[6]).toMatchObject({ laid: true, dotfiles: false });
      expect(result.links.slice(3, 7)).toEqual([DOTFILES_MISE_CONFIG, DOTFILES_MISE_CONFIG, null, null]);
      expect(result.globals[6]).toBe(NODE);

      // Phase 4
      expect(result.decode("PINNED")).toBe('[credential]\n\thelper = "!t3flare/git-credential"\n');
      expect(result.decode("KEPT")).toBe('[credential]\n\thelper = "!x t3flare/git-credential"\n');
    },
  );
});
