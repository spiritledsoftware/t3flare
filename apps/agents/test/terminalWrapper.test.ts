// A terminal's wrapper and rc file (step 2b; apps/sandbox-image/src/terminal.ts) on a real bash under a real PTY: in an
// Ubuntu container (the image's base) with Docker, skipped without Docker. The PTY is util-linux `script`'s, standing in
// for the platform's PTY exec.
// @effect-diagnostics nodeBuiltinImport:off
import { spawnSync } from "node:child_process";

import { KILL_SCRIPT } from "@t3flare/sandbox-image/kill";
import { MARK_BUSY, MARK_PROMPT, scanMarkers, terminalCommand } from "@t3flare/sandbox-image/terminal";
import { beforeAll, describe, expect, it } from "vitest";

const IMAGE = "ubuntu:26.04";
const docker = spawnSync("docker", ["image", "inspect", IMAGE], { encoding: "utf8" }).status === 0;

interface CaseSpec {
  readonly input: string;
  readonly after?: string;
  readonly projectRoot?: boolean;
  readonly before?: string;
  readonly readBashrc?: boolean;
}

interface CaseResult {
  readonly output: string;
  readonly exit: number;
  readonly stderr: string;
}

/** Runs a batch of wrapper cases sequentially inside one container under a real PTY, synced on the prompt marker and exit. */
const runBatch = (privileged: boolean, cases: Readonly<Record<string, CaseSpec>>): ReadonlyMap<string, CaseResult> => {
  const entries = Object.entries(cases);
  const step = ([name, spec]: readonly [string, CaseSpec]): string => {
    const wrapper = terminalCommand({
      marker: "term-test1",
      t3Path: spec.projectRoot ? "/w/.wt/demo/feat" : "/w/demo",
      cwd: spec.projectRoot ? "/w/.wt/demo/feat" : "/w/demo/sub",
      ...(spec.projectRoot ? { projectRoot: { t3Path: "/w/demo", view: "/workspace/.t3flare/project-root" } } : {}),
      ...(spec.readBashrc === undefined ? {} : { readBashrc: spec.readBashrc }),
    });
    return `umount /w/demo 2>/dev/null || true
umount /w/.wt/demo/feat 2>/dev/null || true
rm -rf /w /workspace /tmp/case /tmp/t3flare-rc-*
if [ -f /tmp/orig.bashrc ]; then cp -p /tmp/orig.bashrc /root/.bashrc; else rm -f /root/.bashrc; fi
mkdir -p /workspace/repo/sub /tmp/case
echo repo-file > /workspace/repo/file.txt
${spec.before ?? ""}
mkdir -p /workspace/.t3flare/project-root && echo SECRET_FROM_PROJECT=1 > /workspace/.t3flare/project-root/.env
cat > /tmp/case/wrapper.sh <<'T3FLARE_WRAPPER_EOF'
${wrapper}
T3FLARE_WRAPPER_EOF
cat > /tmp/case/input <<'T3FLARE_INPUT_EOF'
${spec.input}
T3FLARE_INPUT_EOF
mkfifo /tmp/case/in.fifo
exec 3<>/tmp/case/in.fifo
T3FLARE_EXEC=term-test1 script -qfec "bash /tmp/case/wrapper.sh" /tmp/case/typescript < /tmp/case/in.fifo > /dev/null 3>&- &
script_pid=$!
i=0
until { grep -aqF $'\\e]6973;p\\a' /tmp/case/typescript 2>/dev/null && grep -aqF -e '# ' -e '$ ' /tmp/case/typescript 2>/dev/null; } || ! kill -0 "$script_pid" 2>/dev/null || [ "$i" -ge 250 ]; do
  sleep 0.02
  i=$((i + 1))
done
cat /tmp/case/input >&3
rc=0
wait "$script_pid" || rc=$?
exec 3>&-
{
${spec.after ?? ":"}
cat /tmp/case/typescript 2>/dev/null || true
} > /tmp/case/out
echo "CASE ${name} $rc $(base64 -w0 /tmp/case/out)"`;
  };

  const script = `set -u
if [ -f /root/.bashrc ]; then cp -p /root/.bashrc /tmp/orig.bashrc; fi
cat > /tmp/kill.sh <<'T3FLARE_KILL_EOF'
${KILL_SCRIPT}
T3FLARE_KILL_EOF
${entries.map(step).join("\n")}
`;
  const args = [
    "run",
    "--rm",
    "-i",
    ...(privileged ? ["--cap-add", "SYS_ADMIN", "--security-opt", "apparmor=unconfined"] : []),
    IMAGE,
    "bash",
    "-s",
  ];
  const result = spawnSync("docker", args, { input: script, encoding: "utf8", timeout: 90_000 });
  const lines = result.stdout.split("\n");
  const results = new Map<string, CaseResult>();
  for (const [name] of entries) {
    const prefix = `CASE ${name} `;
    const line = lines.find((each) => each.startsWith(prefix));
    const rest = line?.slice(prefix.length) ?? "";
    const space = rest.indexOf(" ");
    const exit = space === -1 ? Number.NaN : Number(rest.slice(0, space));
    const encoded = space === -1 ? "" : rest.slice(space + 1);
    results.set(name, {
      output: Buffer.from(encoded, "base64").toString("utf8"),
      exit,
      stderr: result.stderr,
    });
  }
  return results;
};

const getResult = (results: ReadonlyMap<string, CaseResult>, name: string): CaseResult => {
  const result = results.get(name);
  if (result === undefined) throw new Error(`missing case result: ${name}`);
  return result;
};

/** An Owner's ~/.bashrc (ADR-0047 §9): an alias, a prompt, and a PS0 and PROMPT_COMMAND of its own. */
const BASHRC = `cat > /root/.bashrc <<'EOF'
alias hi='echo hello-from-bashrc'
PS1='OWNER$ '
PS0='[ps0-owner]'
PROMPT_COMMAND='echo pc-owner'
EOF`;

describe.skipIf(!docker)("the terminal wrapper", () => {
  describe("with bind mounts", () => {
    let results: ReadonlyMap<string, CaseResult> = new Map();

    beforeAll(() => {
      results = runBatch(true, {
        bashrcOn: { input: 'hi; echo "ps1=$PS1"; exit 0', before: BASHRC, readBashrc: true },
        bashrcOff: { input: "hi; exit 0", before: BASHRC, readBashrc: false },
        bindMount: {
          input:
            'pwd; cat ../file.txt; echo "mark=$T3FLARE_EXEC bashenv=${BASH_ENV:-unset}"; findmnt -n -o TARGET /w/demo; exit 3',
        },
        projectRoot: { input: 'cp "/w/demo/.env" . && cat .env && pwd; exit 0', projectRoot: true },
      });
    }, 120_000);

    it("sources ~/.bashrc when asked, before its markers: the Owner's alias and prompt, and the markers still printed (ADR-0047 §9)", () => {
      const result = getResult(results, "bashrcOn");
      const { text } = scanMarkers("", result.output);
      expect(text).toContain("hello-from-bashrc");
      expect(text).toContain("ps1=OWNER$ ");
      expect(text).toContain("[ps0-owner]");
      expect(text).toContain("pc-owner");
      expect(result.output).toContain(MARK_PROMPT);
      expect(result.output).toContain(MARK_BUSY);
    });

    it("leaves ~/.bashrc alone when not asked: t3flare's rc alone", () => {
      const result = getResult(results, "bashrcOff");
      const { text } = scanMarkers("", result.output);
      expect(text).not.toContain("hello-from-bashrc");
      expect(text).toContain("hi: command not found");
      expect(result.output).toContain(MARK_PROMPT);
    });

    it("binds the repo at t3's path, starts in t3's cwd with the marker, prints the markers, and exits with the shell's code", () => {
      const result = getResult(results, "bindMount");
      expect(result.exit).toBe(3);
      const { text } = scanMarkers("", result.output);
      expect(text).toMatch(/^\/w\/demo\/sub\r?$/m);
      expect(text).toContain("repo-file");
      expect(text).toContain("mark=term-test1 bashenv=unset");
      expect(text).toMatch(/^\/w\/demo\r?$/m); // findmnt: a bind mount
      expect(result.output).toContain(MARK_PROMPT);
      expect(result.output).toContain(MARK_BUSY);
    });

    it("links a worktree's project-root view at the project's path, and says what it holds first", () => {
      const result = getResult(results, "projectRoot");
      expect(result.exit).toBe(0);
      const { text } = scanMarkers("", result.output);
      expect(text).toContain("t3flare: /w/demo holds the project's untracked files only (.env)");
      expect(text).toContain("SECRET_FROM_PROJECT=1");
      expect(text).toMatch(/^\/w\/\.wt\/demo\/feat\r?$/m);
    });
  });

  describe("without SYS_ADMIN", () => {
    let results: ReadonlyMap<string, CaseResult> = new Map();

    beforeAll(() => {
      results = runBatch(false, {
        symlinkFallback: { input: "readlink /w/demo; pwd -P; exit 0" },
        backgroundKill: {
          input: "sleep 600 & exit 0",
          after: `echo "BEFORE $(grep -l -a T3FLARE_EXEC=term-test1 /proc/[0-9]*/environ 2>/dev/null | wc -l)"
echo "KILL $(bash /tmp/kill.sh 2000 term-test1)"
j=0
until [ "$(grep -l -a T3FLARE_EXEC=term-test1 /proc/[0-9]*/environ 2>/dev/null | wc -l)" -eq 0 ] || [ "$j" -ge 15 ]; do
  sleep 0.02
  j=$((j + 1))
done
echo "AFTER $(grep -l -a T3FLARE_EXEC=term-test1 /proc/[0-9]*/environ 2>/dev/null | wc -l)"`,
        },
      });
    }, 120_000);

    it("falls back to a symlink when the bind mount is not allowed", () => {
      const result = getResult(results, "symlinkFallback");
      expect(result.exit).toBe(0);
      const { text } = scanMarkers("", result.output);
      expect(text).toMatch(/^\/workspace\/repo\r?$/m);
      expect(text).toMatch(/^\/workspace\/repo\/sub\r?$/m);
    });

    it("leaves a background job the kill script finds by the terminal's marker after the shell exits", () => {
      const result = getResult(results, "backgroundKill");
      expect(Number(/^BEFORE (\d+)$/m.exec(result.output)?.[1])).toBeGreaterThan(0);
      expect(/^KILL (.*)$/m.exec(result.output)?.[1]).toMatch(/"survivors":0/);
      expect(/^AFTER (\d+)$/m.exec(result.output)?.[1]).toBe("0");
    });
  });
});
