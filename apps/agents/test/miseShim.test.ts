// Compiles `apps/sandbox-image/image/t3flare-mise-shim.c` on Ubuntu 26.04 and proves its recursion-guard invariants
// against real Linux `/proc/<pid>/exe`, `/proc/<pid>/status`, and `AT_EXECFN`:
// - Real layout: guard at `/opt/t3flare/mise/bin/mise`, real `mise` at `/usr/local/bin/mise`.
// - Direct `mise` sets `__MISE_BIN=/opt/t3flare/mise/bin/mise` (when unset) and execs `/usr/local/bin/mise`
//   with `AT_EXECFN=/usr/local/bin/mise`.
// - Normal shim invocation (no `mise` ancestor) execs `/proc/self/fd/<N>` of `/usr/local/bin/mise` with `argv[0]`
//   untouched, so `AT_EXECFN` is not a mise binary name (mise v2026.12.21+ rewrites `argv[0]` to `mise` otherwise)
//   while `/proc/self/exe` remains `/usr/local/bin/mise`.
// - A real pinned `mise` binary dispatches `mytool` via its shim (bare, full path, and args) instead of acting as
//   direct `mise`, and a shim spawned by real `mise` breaks recursion.
// - Recursive shim invocation (direct or indirect `mise` ancestor) bypasses `mise`, strips mise shim dirs and
//   `/opt/t3flare/mise/bin` from PATH, ignores relative/workspace PATH hijack entries (`.`, `/workspace/...`, `/w/...`),
//   and execs the real fallback from trusted PATH or `/usr/local/share/mise/installs/<pkg>/<ver>/bin/<tool>` (or 127).
// - Survives Owner Image setup overwriting `/usr/local/bin/mise`: both system shims and user `mise reshim` shims
//   continue pointing to `/opt/t3flare/mise/bin/mise`, delegate to the upgraded binary, and break recursion.
// - Fails closed (exit 127, no loop) if `/usr/local/bin/mise` ever resolves to the guard itself.
// @effect-diagnostics nodeBuiltinImport:off
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import { beforeAll, describe, expect, it, type TestContext } from "vitest";

const IMAGE = "ubuntu:26.04@sha256:6a06111c3b0a8600feadb270aec771dc239bf407b25625f93f44ab00e11f4d3c";
const docker = spawnSync("docker", ["info"], { encoding: "utf8", timeout: 20_000 }).status === 0;
const imageDir = path.resolve(import.meta.dirname, "../../sandbox-image/image");
const shimSource = fs.readFileSync(path.join(imageDir, "t3flare-mise-shim.c"), "utf8");
const dockerfile = fs.readFileSync(path.join(imageDir, "Dockerfile"), "utf8");
const miseVersion = /^ARG MISE_VERSION=(\S+)$/m.exec(dockerfile)?.[1] ?? "";
const miseSha256 = /^ARG MISE_SHA256=(\S+)$/m.exec(dockerfile)?.[1] ?? "";
let pulled = false;

const withImage = (name: string, fn: () => void) =>
  it(name, (context: TestContext) => {
    if (!pulled) context.skip();
    fn();
  });

/**
 * Tiny C fake `mise` ELF binary so `/proc/<pid>/exe` resolves to `/usr/local/bin/mise` itself (not `/bin/sh`).
 * Supports:
 *   - `--spawn-git`: spawns `git recursive-arg` directly via PATH.
 *   - `--spawn-via-sh`: spawns `sh -c "git via-sh-arg"` (multi-hop ancestor check).
 *   - `--spawn-missing`: spawns `notatool arg` (missing fallback -> exit 127).
 *   - `reshim`: mimics `mise reshim` writing `/root/.local/share/mise/shims/git -> $__MISE_BIN`.
 *   - otherwise: prints `REAL_MISE:<TAG> argv0=<argv[0]> arg1=<argv[1]> __MISE_BIN=<env> execfn=<AT_EXECFN> exe=<exe>`.
 */
const fakeMiseSource = (tag: string) => `#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/auxv.h>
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
  if (argc >= 2 && strcmp(argv[1], "reshim") == 0) {
    const char *mb = getenv("__MISE_BIN");
    const char *target = (mb && mb[0] != '\\0') ? mb : "/usr/local/bin/mise";
    unlink("/root/.local/share/mise/shims/git");
    if (symlink(target, "/root/.local/share/mise/shims/git") != 0) return 1;
    printf("RESHIM target=%s\\n", target);
    return 0;
  }
  const char *execfn = (const char *)(uintptr_t)getauxval(AT_EXECFN);
  if (execfn == NULL) execfn = "";
  char exe_buf[4096];
  ssize_t exe_n = readlink("/proc/self/exe", exe_buf, sizeof(exe_buf) - 1);
  if (exe_n > 0) {
    exe_buf[exe_n] = '\\0';
  } else {
    snprintf(exe_buf, sizeof(exe_buf), "?");
  }
  const char *mb = getenv("__MISE_BIN");
  printf("REAL_MISE:${tag} argv0=%s arg1=%s __MISE_BIN=%s execfn=%s exe=%s\\n",
         argv[0], argc >= 2 ? argv[1] : "", mb ? mb : "", execfn, exe_buf);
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

  withImage(
    "guards /opt/t3flare/mise/bin/mise, blocks hostile PATH hijack, survives mise upgrade, and fails closed on self-exec",
    () => {
      const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
      const script = `set -euo pipefail
apt-get update -qq >/dev/null
DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends gcc libc6-dev >/dev/null

mkdir -p /src /opt/t3flare/mise/bin /usr/local/share/mise/shims /root/.local/share/mise/shims /usr/local/share/mise/installs/conda-git/2.56.0/bin /custom/shims /custom-data/shims /workspace/repo/bin /w/demo/bin /tmp/cwd-hijack

printf %s '${b64(shimSource)}' | base64 -d > /src/t3flare-mise-shim.c
printf %s '${b64(fakeMiseSource("pinned"))}' | base64 -d > /src/fake-mise-pinned.c
printf %s '${b64(fakeMiseSource("upgraded"))}' | base64 -d > /src/fake-mise-upgraded.c

gcc -O2 -Wall -Wextra -Werror -o /opt/t3flare/mise/bin/mise /src/t3flare-mise-shim.c
gcc -O2 -Wall -Wextra -Werror -o /usr/local/bin/mise /src/fake-mise-pinned.c
gcc -O2 -Wall -Wextra -Werror -o /src/upgraded-mise /src/fake-mise-upgraded.c

# Real fallback git binary in system installs (not on default PATH).
cat > /usr/local/share/mise/installs/conda-git/2.56.0/bin/git <<'EOF'
#!/bin/sh
echo "FALLBACK_GIT argv0=$0 arg1=$1 PATH=$PATH"
EOF
chmod 755 /usr/local/share/mise/installs/conda-git/2.56.0/bin/git

# Hostile git decoys in workspace and relative CWD directories.
for dir in /workspace/repo/bin /w/demo/bin /tmp/cwd-hijack; do
  cat > "$dir/git" <<'EOF'
#!/bin/sh
echo "HIJACKED_GIT from=$0"
EOF
  chmod 755 "$dir/git"
done

# System shims point to the guard at /opt/t3flare/mise/bin/mise.
ln -sfn /opt/t3flare/mise/bin/mise /usr/local/share/mise/shims/git
ln -sfn /opt/t3flare/mise/bin/mise /usr/local/share/mise/shims/notatool

export MISE_SHIMS_DIR=/custom/shims
export MISE_DATA_DIR=/custom-data
export PATH=/opt/t3flare/mise/bin:/root/.local/share/mise/shims:/usr/local/share/mise/shims:/custom/shims:/custom-data/shims:/other/mise/shims:/usr/local/bin:/usr/bin:/bin

# 1. Direct mise invocation sets __MISE_BIN=/opt/t3flare/mise/bin/mise and execs /usr/local/bin/mise.
unset __MISE_BIN
echo "CASE1 $(mise --version)"

# 2. Normal shim invocation (no mise ancestor) execs /usr/local/bin/mise via /proc/self/fd/<N>, preserving argv[0]
# and keeping /proc/self/exe at /usr/local/bin/mise while AT_EXECFN stays off mise's basename.
echo "CASE2_BARE $(git --version)"
echo "CASE2 $(/usr/local/share/mise/shims/git --version)"

# 3. Direct recursion: mise -> git shim -> bypasses mise, strips guard & shim dirs from PATH, runs system install git.
echo "CASE3 $(mise --spawn-git)"

# 4. Indirect recursion through /bin/sh: mise -> sh -> git shim -> still detected and bypassed.
echo "CASE4 $(mise --spawn-via-sh)"

# 5. Hostile PATH entries (., /workspace/repo/bin, /w/demo/bin) after shims are ignored during recursive fallback.
echo "CASE5 $(cd /tmp/cwd-hijack && PATH="/opt/t3flare/mise/bin:/usr/local/share/mise/shims:.:/workspace/repo/bin:/w/demo/bin:/usr/local/bin:/usr/bin:/bin" mise --spawn-git)"

# 6. Missing fallback under recursion: exits 127 with clear stderr message.
set +e
err6=$(mise --spawn-missing 2>&1)
rc6=$?
set -e
echo "CASE6 rc=$rc6 err=$err6"

# 7. Owner overwrites /usr/local/bin/mise in place; reshim keeps user shims pointing to /opt/t3flare/mise/bin/mise.
cat /src/upgraded-mise > /usr/local/bin/mise
chmod 755 /usr/local/bin/mise
unset __MISE_BIN
echo "CASE7_RESHIM $(mise reshim)"
echo "CASE7_LINK $(readlink /root/.local/share/mise/shims/git)"
echo "CASE7_USER_SHIM $(/root/.local/share/mise/shims/git --version)"
echo "CASE7_SYS_SHIM $(/usr/local/share/mise/shims/git --version)"
echo "CASE7_RECURSE $(mise --spawn-git)"

# 8. Anti-self-exec guard: if /usr/local/bin/mise ever resolves to the guard inode, fail closed (127, no loop).
ln -sfn /opt/t3flare/mise/bin/mise /usr/local/bin/mise
set +e
err8=$(/opt/t3flare/mise/bin/mise --version 2>&1)
rc8=$?
err8_shim=$(/usr/local/share/mise/shims/git --version 2>&1)
rc8_shim=$?
set -e
echo "CASE8 rc=$rc8 err=$err8"
echo "CASE8_SHIM rc=$rc8_shim err=$err8_shim"
`;

      const result = spawnSync("docker", ["run", "--rm", "-i", "--platform", "linux/amd64", IMAGE, "bash", "-s"], {
        input: script,
        encoding: "utf8",
        timeout: 180_000,
      });
      expect(result.status, result.stderr).toBe(0);
      const lines = result.stdout.split("\n");
      const lineOf = (prefix: string) => lines.find((l) => l.startsWith(`${prefix} `))?.slice(prefix.length + 1) ?? "";

      const expectShimDelegation = (line: string, tag: string, argv0: string) => {
        expect(line).toMatch(
          new RegExp(
            `^REAL_MISE:${tag} argv0=${argv0} arg1=--version __MISE_BIN= execfn=/proc/self/fd/\\d+ exe=/usr/local/bin/mise$`,
          ),
        );
      };

      expect(lineOf("CASE1")).toBe(
        "REAL_MISE:pinned argv0=mise arg1=--version __MISE_BIN=/opt/t3flare/mise/bin/mise execfn=/usr/local/bin/mise exe=/usr/local/bin/mise",
      );
      expectShimDelegation(lineOf("CASE2_BARE"), "pinned", "git");
      expectShimDelegation(lineOf("CASE2"), "pinned", "/usr/local/share/mise/shims/git");

      const case3 = lineOf("CASE3");
      expect(case3).toContain("FALLBACK_GIT");
      expect(case3).toContain("arg1=recursive-arg");
      expect(case3).toContain("PATH=/usr/local/share/mise/installs/conda-git/2.56.0/bin:/usr/local/bin:/usr/bin:/bin");
      expect(case3).not.toContain("/opt/t3flare/mise/bin");
      expect(case3).not.toContain("/mise/shims");
      expect(case3).not.toContain("/custom/shims");
      expect(case3).not.toContain("/custom-data/shims");

      const case4 = lineOf("CASE4");
      expect(case4).toContain("FALLBACK_GIT");
      expect(case4).toContain("arg1=via-sh-arg");
      expect(case4).not.toContain("/mise/shims");

      const case5 = lineOf("CASE5");
      expect(case5).toContain("FALLBACK_GIT");
      expect(case5).not.toContain("HIJACKED_GIT");

      expect(lineOf("CASE6")).toBe(
        "rc=127 err=t3flare-mise-shim: recursive shim for 'notatool' has no non-shim fallback",
      );

      expect(lineOf("CASE7_RESHIM")).toBe("RESHIM target=/opt/t3flare/mise/bin/mise");
      expect(lineOf("CASE7_LINK")).toBe("/opt/t3flare/mise/bin/mise");
      expectShimDelegation(lineOf("CASE7_USER_SHIM"), "upgraded", "/root/.local/share/mise/shims/git");
      expectShimDelegation(lineOf("CASE7_SYS_SHIM"), "upgraded", "/usr/local/share/mise/shims/git");
      const case7Recurse = lineOf("CASE7_RECURSE");
      expect(case7Recurse).toContain("FALLBACK_GIT");
      expect(case7Recurse).toContain("arg1=recursive-arg");
      expect(case7Recurse).not.toContain("/mise/shims");
      expect(case7Recurse).not.toContain("/opt/t3flare/mise/bin");

      expect(lineOf("CASE8")).toBe(
        "rc=127 err=t3flare-mise-shim: /usr/local/bin/mise resolves to guard itself; refusing self-exec",
      );
      expect(lineOf("CASE8_SHIM")).toBe(
        "rc=127 err=t3flare-mise-shim: /usr/local/bin/mise resolves to guard itself; refusing self-exec",
      );
    },
  );

  withImage(
    "real pinned mise dispatches shimmed tools instead of rewriting argv[0] to mise and breaks child recursion",
    () => {
      expect(miseVersion).toMatch(/^v\d{4}\.\d{2}\.\d{2}$/);
      expect(miseSha256).toMatch(/^[0-9a-f]{64}$/);
      const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
      const script = `set -euo pipefail
apt-get update -qq >/dev/null
DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends gcc libc6-dev curl ca-certificates >/dev/null

mkdir -p /src /opt/t3flare/mise/bin /usr/local/bin /usr/local/share/mise/shims
printf %s '${b64(shimSource)}' | base64 -d > /src/t3flare-mise-shim.c
gcc -O2 -Wall -Wextra -Werror -o /opt/t3flare/mise/bin/mise /src/t3flare-mise-shim.c

curl -fsSL -o /usr/local/bin/mise "https://github.com/jdx/mise/releases/download/${miseVersion}/mise-${miseVersion}-linux-x64"
echo "${miseSha256}  /usr/local/bin/mise" | sha256sum -c -
chmod 755 /usr/local/bin/mise

cat > /usr/bin/mytool <<'EOF'
#!/bin/sh
echo "REAL_MYTOOL argv0=$0 args=$*"
EOF
chmod 755 /usr/bin/mytool
ln -sfn /opt/t3flare/mise/bin/mise /usr/local/share/mise/shims/mytool

export PATH=/opt/t3flare/mise/bin:/usr/local/share/mise/shims:/usr/local/bin:/usr/bin:/bin
export MISE_GLOBAL_CONFIG_FILE=/nonexistent MISE_SYSTEM_CONFIG_FILE=/nonexistent
cd /root

echo "REAL_MISE_VERSION $(mise --version)"
echo "REAL_MYTOOL_BARE $(mytool --version)"
echo "REAL_MYTOOL_SHIM $(/usr/local/share/mise/shims/mytool --version)"
set +e
clone_out=$(mytool clone --depth 1 2>&1)
clone_rc=$?
set -e
echo "REAL_MYTOOL_ARGS rc=$clone_rc out=$clone_out"
echo "RECURSE_MYTOOL $(mise exec -- mytool child-arg)"
`;

      const result = spawnSync("docker", ["run", "--rm", "-i", "--platform", "linux/amd64", IMAGE, "bash", "-s"], {
        input: script,
        encoding: "utf8",
        timeout: 170_000,
      });
      expect(result.status, result.stderr).toBe(0);
      const lines = result.stdout.split("\n");
      const lineOf = (prefix: string) => lines.find((l) => l.startsWith(`${prefix} `))?.slice(prefix.length + 1) ?? "";

      expect(lineOf("REAL_MISE_VERSION")).toContain(miseVersion.replace(/^v/, ""));
      expect(lineOf("REAL_MYTOOL_BARE")).toBe("REAL_MYTOOL argv0=/usr/bin/mytool args=--version");
      expect(lineOf("REAL_MYTOOL_SHIM")).toBe("REAL_MYTOOL argv0=/usr/bin/mytool args=--version");
      expect(lineOf("REAL_MYTOOL_ARGS")).toBe("rc=0 out=REAL_MYTOOL argv0=/usr/bin/mytool args=clone --depth 1");
      expect(lineOf("REAL_MYTOOL_ARGS")).not.toContain("no tasks defined in ~");
      expect(lineOf("RECURSE_MYTOOL")).toBe("REAL_MYTOOL argv0=/usr/bin/mytool args=child-arg");
    },
  );
});
