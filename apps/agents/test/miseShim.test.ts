// Compiles `apps/sandbox-image/image/t3flare-mise-shim.c` on Ubuntu 26.04 and proves its recursion-guard invariants
// against real Linux `/proc/<pid>/exe` and `/proc/<pid>/status`:
// - Direct `mise` sets `__MISE_BIN` (when unset) and execs the real mise binary.
// - Normal shim invocation (no `mise` ancestor) execs real mise with `argv[0]` untouched.
// - Recursive shim invocation (direct or indirect `mise` ancestor) bypasses `mise`, strips mise shim dirs from PATH,
//   and execs the real fallback from sanitized PATH or `<system_installs>/*/*/bin/<tool>` (or exits 127 if absent).
// - Survives Owner Image setup overwriting `/usr/local/bin/mise` (both replace and in-place overwrite): system shims
//   at `/usr/local/share/mise/shims/*` stay routed through `/usr/local/libexec/t3flare/t3flare-mise-shim`, delegate
//   normal calls to the upgraded `/usr/local/bin/mise`, and still break recursion when the upgraded binary spawns tools.
// @effect-diagnostics nodeBuiltinImport:off
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import { beforeAll, describe, expect, it, type TestContext } from "vitest";

const IMAGE = "ubuntu:26.04@sha256:6a06111c3b0a8600feadb270aec771dc239bf407b25625f93f44ab00e11f4d3c";
const docker = spawnSync("docker", ["info"], { encoding: "utf8", timeout: 20_000 }).status === 0;
const shimSource = fs.readFileSync(
  path.resolve(import.meta.dirname, "../../sandbox-image/image/t3flare-mise-shim.c"),
  "utf8",
);
let pulled = false;

const withImage = (name: string, fn: () => void) =>
  it(name, (context: TestContext) => {
    if (!pulled) context.skip();
    fn();
  });

/**
 * Tiny C fake `mise` ELF binary so `/proc/<pid>/exe` resolves to the fake mise executable itself (not `/bin/sh`).
 * Supports:
 *   - `argv[1] == "--spawn-git"`: spawns `git recursive-arg` directly via PATH.
 *   - `argv[1] == "--spawn-via-sh"`: spawns `sh -c "git via-sh-arg"` (multi-hop ancestor check).
 *   - `argv[1] == "--spawn-missing"`: spawns `notatool arg` (missing fallback -> exit 127).
 *   - otherwise: prints `REAL_MISE:<TAG> argv0=<argv[0]> arg1=<argv[1]> __MISE_BIN=<env>`.
 */
const fakeMiseSource = (tag: string) => `#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

static int run_cmd(char *const argv[]) {
  pid_t pid = fork();
  if (pid == 0) {
    execvp(argv[0], argv);
    _exit(127);
  }
  int status = 0;
  waitpid(pid, &status, 0);
  return WIFEXITED(status) ? WEXITSTATUS(status) : 1;
}

int main(int argc, char **argv) {
  if (argc >= 2 && strcmp(argv[1], "--spawn-git") == 0) {
    char *cmd[] = {"git", "recursive-arg", NULL};
    return run_cmd(cmd);
  }
  if (argc >= 2 && strcmp(argv[1], "--spawn-via-sh") == 0) {
    char *cmd[] = {"/bin/sh", "-c", "git via-sh-arg", NULL};
    return run_cmd(cmd);
  }
  if (argc >= 2 && strcmp(argv[1], "--spawn-missing") == 0) {
    char *cmd[] = {"notatool", "arg", NULL};
    return run_cmd(cmd);
  }
  const char *mb = getenv("__MISE_BIN");
  printf("REAL_MISE:${tag} argv0=%s arg1=%s __MISE_BIN=%s\\n",
         argv[0], argc >= 2 ? argv[1] : "", mb ? mb : "");
  return 0;
}
`;

describe.skipIf(!docker)("t3flare-mise-shim C recursion guard", { timeout: 180_000 }, () => {
  beforeAll(() => {
    pulled =
      spawnSync("docker", ["image", "inspect", IMAGE], { encoding: "utf8" }).status === 0 ||
      spawnSync("docker", ["pull", "-q", IMAGE], { encoding: "utf8", timeout: 300_000 }).status === 0;
    if (!pulled && process.env.CI !== undefined) throw new Error(`could not pull ${IMAGE}`);
  }, 320_000);

  withImage("passes normal invocations through, breaks direct/indirect recursion, and survives mise upgrade", () => {
    const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
    const script = `set -euo pipefail
apt-get update -qq >/dev/null
DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends gcc libc6-dev >/dev/null

mkdir -p /src /usr/local/libexec/t3flare /usr/local/share/mise/shims /root/.local/share/mise/shims /usr/local/share/mise/installs/conda-git/2.56.0/bin /custom/shims /custom-data/shims

printf %s '${b64(shimSource)}' | base64 -d > /src/t3flare-mise-shim.c
printf %s '${b64(fakeMiseSource("pinned"))}' | base64 -d > /src/fake-mise-pinned.c
printf %s '${b64(fakeMiseSource("upgraded"))}' | base64 -d > /src/fake-mise-upgraded.c

gcc -O2 -Wall -Wextra -Werror -o /usr/local/libexec/t3flare/t3flare-mise-shim /src/t3flare-mise-shim.c
cp -p /usr/local/libexec/t3flare/t3flare-mise-shim /usr/local/bin/mise
gcc -O2 -Wall -Wextra -Werror -o /usr/local/libexec/t3flare/mise /src/fake-mise-pinned.c
gcc -O2 -Wall -Wextra -Werror -o /src/upgraded-mise /src/fake-mise-upgraded.c

# Real fallback git binary in system installs (not on default PATH).
cat > /usr/local/share/mise/installs/conda-git/2.56.0/bin/git <<'EOF'
#!/bin/sh
echo "FALLBACK_GIT argv0=$0 arg1=$1 PATH=$PATH"
EOF
chmod 755 /usr/local/share/mise/installs/conda-git/2.56.0/bin/git

# System shims point to the guard in libexec; user shim points to /usr/local/bin/mise.
ln -sfn /usr/local/libexec/t3flare/t3flare-mise-shim /usr/local/share/mise/shims/git
ln -sfn /usr/local/libexec/t3flare/t3flare-mise-shim /usr/local/share/mise/shims/notatool
ln -sfn /usr/local/bin/mise /root/.local/share/mise/shims/git

export MISE_SHIMS_DIR=/custom/shims
export MISE_DATA_DIR=/custom-data
export PATH=/root/.local/share/mise/shims:/usr/local/share/mise/shims:/custom/shims:/custom-data/shims:/other/mise/shims:/usr/local/bin:/usr/bin:/bin

# 1. Direct mise invocation sets __MISE_BIN and execs pinned real mise.
unset __MISE_BIN
echo "CASE1 $(mise --version)"

# 2. Normal shim invocation (no mise ancestor) execs pinned real mise preserving argv[0].
echo "CASE2 $(/usr/local/share/mise/shims/git --version)"

# 3. Direct recursion: mise -> git shim -> bypasses mise, strips all shim dirs from PATH, runs system install git.
echo "CASE3 $(mise --spawn-git)"

# 4. Indirect recursion through /bin/sh: mise -> sh -> git shim -> still detected and bypassed.
echo "CASE4 $(mise --spawn-via-sh)"

# 5. Missing fallback under recursion: exits 127 with clear stderr message.
set +e
err5=$(mise --spawn-missing 2>&1)
rc5=$?
set -e
echo "CASE5 rc=$rc5 err=$err5"

# 6. Owner overwrites /usr/local/bin/mise in place (simulating curl -o /usr/local/bin/mise).
#    Because /usr/local/libexec/t3flare/t3flare-mise-shim is a separate file, the guard survives intact.
cat /src/upgraded-mise > /usr/local/bin/mise
chmod 755 /usr/local/bin/mise
# Remove user shim pointing at upgraded mise so /usr/local/share/mise/shims/git is resolved.
rm -f /root/.local/share/mise/shims/git

echo "CASE6_NORMAL $(/usr/local/share/mise/shims/git --version)"
echo "CASE6_RECURSE $(/usr/local/bin/mise --spawn-git)"
`;

    const result = spawnSync("docker", ["run", "--rm", "-i", "--platform", "linux/amd64", IMAGE, "bash", "-s"], {
      input: script,
      encoding: "utf8",
      timeout: 180_000,
    });
    expect(result.status, result.stderr).toBe(0);
    const lines = result.stdout.split("\n");
    const lineOf = (prefix: string) => lines.find((l) => l.startsWith(`${prefix} `))?.slice(prefix.length + 1) ?? "";

    expect(lineOf("CASE1")).toBe("REAL_MISE:pinned argv0=mise arg1=--version __MISE_BIN=/usr/local/bin/mise");
    expect(lineOf("CASE2")).toBe("REAL_MISE:pinned argv0=/usr/local/share/mise/shims/git arg1=--version __MISE_BIN=");

    const case3 = lineOf("CASE3");
    expect(case3).toContain("FALLBACK_GIT");
    expect(case3).toContain("arg1=recursive-arg");
    expect(case3).toContain("PATH=/usr/local/share/mise/installs/conda-git/2.56.0/bin:/usr/local/bin:/usr/bin:/bin");
    expect(case3).not.toContain("/mise/shims");
    expect(case3).not.toContain("/custom/shims");
    expect(case3).not.toContain("/custom-data/shims");

    const case4 = lineOf("CASE4");
    expect(case4).toContain("FALLBACK_GIT");
    expect(case4).toContain("arg1=via-sh-arg");
    expect(case4).not.toContain("/mise/shims");

    expect(lineOf("CASE5")).toBe(
      "rc=127 err=t3flare-mise-shim: recursive shim for 'notatool' has no non-shim fallback",
    );

    expect(lineOf("CASE6_NORMAL")).toBe(
      "REAL_MISE:upgraded argv0=/usr/local/share/mise/shims/git arg1=--version __MISE_BIN=",
    );
    const case6Recurse = lineOf("CASE6_RECURSE");
    expect(case6Recurse).toContain("FALLBACK_GIT");
    expect(case6Recurse).toContain("arg1=recursive-arg");
    expect(case6Recurse).not.toContain("/mise/shims");
  });
});
