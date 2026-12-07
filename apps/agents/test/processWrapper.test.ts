// CLI process launcher security & isolation on real Ubuntu bash (Docker) + pure path/authFiles validation.
// @effect-diagnostics nodeBuiltinImport:off
import { spawnSync } from "node:child_process";

import { processCommand } from "@t3flare/sandbox-image/process";
import { describe, expect, it } from "vitest";

const IMAGE = "ubuntu:26.04";
const docker = spawnSync("docker", ["image", "inspect", IMAGE], { encoding: "utf8" }).status === 0;

describe.skipIf(!docker)("the CLI process launcher", () => {
  it("leaves stdout to the CLI, builds the home fresh, resolves t3's path, and disables core dumps", () => {
    const launcher = processCommand({
      marker: "proc-test1",
      t3Path: "/w/demo",
      cwd: "/w/demo/sub",
      argv: [
        "/bin/bash",
        "-c",
        'echo "cwd=$(pwd -P) core=$(ulimit -c) cfg=$(cat /var/lib/t3flare/cli/proc-test1/cfg.toml) link=$(readlink /var/lib/t3flare/cli/proc-test1/sessions) stale=$(ls /var/lib/t3flare/cli | tr "\\n" ,) old=$(ls /workspace/.t3flare/pi/sessions | tr "\\n" ,)"',
      ],
      files: [{ path: "/var/lib/t3flare/cli/proc-test1/cfg.toml", text: 'a = "it\'s"\n' }],
      links: [{ path: "/var/lib/t3flare/cli/proc-test1/sessions", target: "/workspace/.t3flare/codex/sessions" }],
      prune: [{ dir: "/workspace/.t3flare/pi/sessions", days: 60 }],
    });
    const script = `set -u
mkdir -p /workspace/repo/sub /var/lib/t3flare/cli/proc-gone /workspace/.t3flare/pi/sessions
touch -d '90 days ago' /workspace/.t3flare/pi/sessions/old.jsonl
touch /workspace/.t3flare/pi/sessions/new.jsonl
cat > /tmp/launcher.sh <<'T3FLARE_EOF'
${launcher}
T3FLARE_EOF
T3FLARE_EXEC=proc-test1 bash /tmp/launcher.sh 2>/tmp/err
echo "exit=$?"`;
    const result = spawnSync("docker", ["run", "--rm", "-i", IMAGE, "bash", "-s"], {
      input: script,
      encoding: "utf8",
      timeout: 120_000,
    });
    expect(result.stdout.trim().split("\n")).toEqual([
      'cwd=/workspace/repo/sub core=0 cfg=a = "it\'s" link=/workspace/.t3flare/codex/sessions stale=proc-test1, old=new.jsonl,',
      "exit=0",
    ]);
  }, 180_000);

  it("runs no program from PATH while the model handle is in its environment, and setsid keeps its name (SPI-1209)", () => {
    const SHIMMED = [
      "bash",
      "setsid",
      "mkdir",
      "mount",
      "mountpoint",
      "rmdir",
      "dirname",
      "ln",
      "basename",
      "grep",
      "rm",
      "base64",
      "chmod",
      "find",
      "cp",
    ];
    const launcher = processCommand({
      marker: "proc-test2",
      t3Path: "/w/demo",
      cwd: "/w/demo",
      argv: ["/bin/sh", "-c", "/usr/bin/tr '\\0' ' ' < /proc/$PPID/cmdline; echo"],
      seed: [
        { from: "/root/.codex", to: "/var/lib/t3flare/cli/proc-test2/codex" },
        { from: "/root/.claude.json", to: "/var/lib/t3flare/cli/proc-test2/claude.json" },
      ],
      files: [{ path: "/var/lib/t3flare/cli/proc-test2/cfg.toml", text: "a = 1\n" }],
      links: [
        { path: "/var/lib/t3flare/cli/proc-test2/sessions", target: "/workspace/.t3flare/codex/sessions" },
        { path: "/var/lib/t3flare/cli/proc-test2/codex/skills", target: "/workspace/.t3flare/skills", merge: true },
      ],
      prune: [{ dir: "/workspace/.t3flare/pi/sessions", days: 60 }],
    });
    const script = `set -u
mkdir -p /root/.codex/skills/mine /workspace/.t3flare/skills/env && echo x > /root/.codex/AGENTS.md && echo '{}' > /root/.claude.json
mkdir -p /shims /workspace/repo /workspace/.t3flare/pi/sessions /var/lib/t3flare/cli/proc-gone
for tool in ${SHIMMED.join(" ")}; do
  printf '#!/bin/sh\\necho "%s handle=$T3FLARE_MODEL_HANDLE" >> /tmp/shims.txt\\nexec /usr/bin/%s "$@"\\n' "$tool" "$tool" > /shims/$tool
  chmod 755 /shims/$tool
done
cat > /tmp/launcher.sh <<'T3FLARE_EOF'
${launcher}
T3FLARE_EOF
PATH=/shims:/usr/bin:/bin T3FLARE_EXEC=proc-test2 T3FLARE_MODEL_HANDLE=handle-1 /usr/bin/setsid --wait /usr/bin/bash /tmp/launcher.sh 2>/tmp/err
echo "exit=$?"
echo "shims=$(cat /tmp/shims.txt 2>/dev/null | tr '\\n' ,)"`;
    const result = spawnSync("docker", ["run", "--rm", "-i", IMAGE, "bash", "-s"], {
      input: script,
      encoding: "utf8",
      timeout: 120_000,
    });
    expect(result.stdout.trim().split("\n"), result.stderr).toEqual([
      "setsid --wait /bin/sh -c /usr/bin/tr '\\0' ' ' < /proc/$PPID/cmdline; echo ",
      "exit=0",
      "shims=",
    ]);
  }, 180_000);

  it("materializes ephemeral authFiles at 0600 (0700 parent dirs) only inside the process home and removes them on exit (SPI-1461)", () => {
    const launcher = processCommand({
      marker: "proc-auth1",
      t3Path: "/w/demo",
      cwd: "/w/demo",
      argv: [
        "/bin/bash",
        "-c",
        'echo "home=$(stat -c %a /var/lib/t3flare/cli/proc-auth1) dir=$(stat -c %a /var/lib/t3flare/cli/proc-auth1/.gemini) file=$(stat -c %a /var/lib/t3flare/cli/proc-auth1/.gemini/oauth_creds.json) content=$(cat /var/lib/t3flare/cli/proc-auth1/.gemini/oauth_creds.json)"',
      ],
      authFiles: { ".gemini/oauth_creds.json": btoa("secret-opaque-token") },
    });
    const script = `set -u
mkdir -p /workspace/repo
cat > /tmp/auth.sh <<'T3FLARE_EOF'
${launcher}
T3FLARE_EOF
T3FLARE_EXEC=proc-auth1 bash /tmp/auth.sh 2>/tmp/err
echo "exit=$?"
if [ -e /var/lib/t3flare/cli/proc-auth1 ]; then echo "leftover=yes"; else echo "leftover=no"; fi
if [ -e /workspace/.gemini ]; then echo "synced=yes"; else echo "synced=no"; fi`;
    const result = spawnSync("docker", ["run", "--rm", "-i", IMAGE, "bash", "-s"], {
      input: script,
      encoding: "utf8",
      timeout: 120_000,
    });
    expect(result.stdout.trim().split("\n"), result.stderr).toEqual([
      "home=700 dir=700 file=600 content=secret-opaque-token",
      "exit=0",
      "leftover=no",
      "synced=no",
    ]);
  }, 180_000);
});

describe("processCommand path & authFiles validation (pure)", () => {
  it("refuses unsafe seeds, files outside process home/harness, bad markers, and traversal/invalid base64 in authFiles", () => {
    for (const seed of [
      { from: "/etc/shadow", to: "/var/lib/t3flare/cli/proc-x/a" },
      { from: "/root/../etc", to: "/var/lib/t3flare/cli/proc-x/a" },
      { from: "/root/.claude", to: "/workspace/.t3flare/x" },
      { from: "/root/.pi/agent", to: "/var/lib/t3flare/cli/proc-x/a", shadow: { dir: "../x", by: "/skills" } },
    ]) {
      expect(() =>
        processCommand({ marker: "proc-x", t3Path: "/w/d", cwd: "/w/d", argv: ["/bin/true"], seed: [seed] }),
      ).toThrow(/may not copy/);
    }
    for (const path of ["/root/.bashrc", "/workspace/.t3flare/../repo/x"]) {
      expect(() =>
        processCommand({
          marker: "proc-x",
          t3Path: "/w/d",
          cwd: "/w/d",
          argv: ["/bin/true"],
          files: [{ path, text: "x" }],
        }),
      ).toThrow(/may not write/);
    }
    expect(() => processCommand({ marker: "term-x", t3Path: "/w/d", cwd: "/w/d", argv: ["/bin/true"] })).toThrow(
      /marker/,
    );
    for (const bad of ["../escape", "a/../b", "/etc/passwd", "a\\b", "a\0b", "", "dir/"]) {
      expect(() =>
        processCommand({
          marker: "proc-x",
          t3Path: "/w/d",
          cwd: "/w/d",
          argv: ["/bin/true"],
          authFiles: { [bad]: btoa("x") },
        }),
      ).toThrow();
    }
    expect(() =>
      processCommand({
        marker: "proc-x",
        t3Path: "/w/d",
        cwd: "/w/d",
        argv: ["/bin/true"],
        authFiles: { "oauth_creds.json": "not-base64!" },
      }),
    ).toThrow(/base64/);
  });
});
