// @effect-diagnostics nodeBuiltinImport:off
// `pnpm run test:docker`: the Global mise config on the Workspace image's own pinned mise
// (apps/sandbox-image/image/Dockerfile, built here for linux/amd64). Not part of `pnpm run check`:
// it needs Docker and the network (mise-versions, nodejs.org, github.com).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import { ENVIRONMENT_SETTINGS } from "@t3flare/harness-registry";
import { BASE_MISE_CONFIG, COMMAND_ENV, GLOBAL_MISE_CONFIG, IMAGE_SHARE } from "@t3flare/sandbox-image/env";
import { GLOBAL_MISE_SCRIPT, globalMiseArgs } from "@t3flare/sandbox-image/globalMise";
import { expect, it } from "vitest";

import { removeMounted } from "./cliHarness.ts";

const here = import.meta.dirname;
const imageContext = path.resolve(here, "../../../sandbox-image/image");
const IMAGE = "t3flare-mise-test";
const NET = "t3flare-mise-test-net";
const PROXY = "t3flare-mise-test-proxy";
/** The logging proxy, pinned (this test gates the t3 bump). */
const MITMPROXY = "mitmproxy/mitmproxy:12.3.1@sha256:2711066c855659b5af8b1dbb84494ed3eff69b42ece439c60b4fe09a2db829d4";

/** The base mise.toml in the image (`BASE_MISE_CONFIG`, apps/sandbox-image/src/env.ts). */
const BASE = BASE_MISE_CONFIG;
/** Where the lay-down puts the owner's text: the Container's own disk, outside /workspace. */
const GLOBAL = GLOBAL_MISE_CONFIG;

/** What every command's environment carried before layering (BASH_ENV aside). */
const TODAY_ENV: Readonly<Record<string, string>> = {
  MISE_GLOBAL_CONFIG_FILE: BASE,
  MISE_TRUSTED_CONFIG_PATHS: `${IMAGE_SHARE}:/workspace`,
  MISE_YES: "1",
  GIT_TERMINAL_PROMPT: "0",
};

/** The two layers alone: the base as system config, the owner's as global; no guard. */
const LAYERED_ENV: Readonly<Record<string, string>> = {
  MISE_SYSTEM_CONFIG_FILE: BASE,
  MISE_GLOBAL_CONFIG_FILE: GLOBAL,
  MISE_TRUSTED_CONFIG_PATHS: `${IMAGE_SHARE}:/workspace`,
  MISE_YES: "1",
  GIT_TERMINAL_PROMPT: "0",
};

/** The command environment every Container command gets (`COMMAND_ENV`), without the memory guard's `BASH_ENV`. */
const DESIGN_ENV: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(COMMAND_ENV).filter(([name]) => name !== "BASH_ENV"),
);

/** The real lay-down (`GLOBAL_MISE_SCRIPT`), the text on stdin; prints its answer, one JSON line. */
const layDown = (text: string): string =>
  `printf %s '${Buffer.from(text).toString("base64")}' | base64 -d | bash -c '${GLOBAL_MISE_SCRIPT.replaceAll("'", "'\\''")}' t3flare-global-mise ${globalMiseArgs({ revision: 1, sha256: createHash("sha256").update(text).digest("hex"), source: "environment", mode: "lay-down", minutes: ENVIRONMENT_SETTINGS.globalMiseInstallMinutes.schema.default }).join(" ")}`;

const docker = (args: ReadonlyArray<string>, options: { input?: string; quiet?: boolean } = {}) => {
  const result = spawnSync("docker", args, { encoding: "utf8", input: options.input, maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0 && options.quiet !== true)
    throw new Error(`docker ${args.slice(0, 3).join(" ")} failed: ${(result.stderr ?? "").slice(-1500)}`);
  return result;
};

/** Token-shaped text shortened (the fakes are fakes, but the output keeps none whole). */
const redact = (text: string) => text.replaceAll(/\b(gh[a-z]_[A-Za-z0-9]{4})[A-Za-z0-9]+/g, "$1…");

interface Run {
  readonly stdout: string;
  readonly stderr: string;
  readonly status: number | null;
}

it(
  "the owner's mise config layers over the image's base, git and gh survive hostile configs, and no GitHub token leaks",
  async () => {
    const work = fs.mkdtempSync(path.join(here, ".work-mise-"));
    fs.chmodSync(work, 0o777);
    const cleanup = () => {
      docker(["rm", "-f", PROXY], { quiet: true });
      docker(["network", "rm", NET], { quiet: true });
    };
    cleanup();
    const failures: Array<string> = [];
    const check = (name: string, ok: boolean, detail?: unknown) => {
      if (!ok) failures.push(`${name}${detail === undefined ? "" : `: ${JSON.stringify(detail).slice(0, 800)}`}`);
      return ok;
    };
    try {
      docker(["build", "-q", "--platform", "linux/amd64", "-t", IMAGE, imageContext]);
      docker(["network", "create", NET]);
      fs.writeFileSync(
        path.join(work, "log.py"),
        `import json
def request(flow):
    h = flow.request.headers
    try:
      with open("/m0proxy/requests.jsonl", "a") as f:
        f.write(json.dumps({"method": flow.request.method, "host": flow.request.pretty_host, "path": flow.request.path.split("?")[0], "authorization": h.get("authorization", "")[:13]}) + "\\n")
    except Exception as e:
      print("m0 log failed:", e)
`,
      );
      const owner = `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`;
      docker([
        "run",
        "-d",
        "--name",
        PROXY,
        "--network",
        NET,
        "--user",
        owner,
        "-e",
        "HOME=/tmp",
        "--entrypoint",
        "mitmdump",
        "-v",
        `${work}:/m0proxy`,
        MITMPROXY,
        "-q",
        "--set",
        "confdir=/m0proxy",
        "-s",
        "/m0proxy/log.py",
      ]);
      for (let tries = 0; !fs.existsSync(path.join(work, "mitmproxy-ca-cert.pem")) && tries < 600; tries++)
        await new Promise((r) => setTimeout(r, 100));
      const requestsFile = path.join(work, "requests.jsonl");
      const proxyState = docker(["inspect", "-f", "{{.State.Status}} {{.State.ExitCode}}", PROXY], {
        quiet: true,
      }).stdout.trim();
      check(
        "the logging proxy runs",
        proxyState.startsWith("running") && fs.existsSync(path.join(work, "mitmproxy-ca-cert.pem")),
        {
          proxyState,
          logs: docker(["logs", "--tail", "30", PROXY], { quiet: true }).stderr.slice(-1500),
          files: fs.readdirSync(work),
        },
      );

      const shQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
      const exportEnv = (env: Readonly<Record<string, string>>) =>
        Object.entries(env)
          .map(([name, value]) => `export ${name}=${shQuote(value)}`)
          .join("\n");
      const runContainer = (script: string, options: { proxied?: boolean } = {}): Run => {
        const flags = Object.entries(
          options.proxied === true
            ? {
                HTTPS_PROXY: `http://${PROXY}:8080`,
                HTTP_PROXY: `http://${PROXY}:8080`,
                NO_PROXY: "computer.internal,127.0.0.1",
              }
            : { MISE_OFFLINE: "1" },
        ).flatMap(([name, value]) => ["-e", `${name}=${value}`]);
        const result = spawnSync(
          "docker",
          [
            "run",
            "--rm",
            "-i",
            "--platform",
            "linux/amd64",
            "--network",
            NET,
            "--add-host",
            "computer.internal:127.0.0.1",
            "-v",
            `${work}:/m0`,
            ...flags,
            "--entrypoint",
            "bash",
            IMAGE,
            "-s",
          ],
          {
            encoding: "utf8",
            input: `set -u\nPY=/usr/local/share/mise/installs/python/3.14.10/bin/python3\n${script}\n`,
            maxBuffer: 64 * 1024 * 1024,
            timeout: 20 * 60_000,
          },
        );
        return { stdout: redact(result.stdout ?? ""), stderr: redact(result.stderr ?? ""), status: result.status };
      };
      const sectionLines = (stdout: string, id: string): ReadonlyArray<string> => {
        const lines = stdout.split("\n");
        const start = lines.indexOf(`__BEGIN_${id}__`);
        const end = lines.indexOf(`__END_${id}__`, start + 1);
        return start === -1 || end === -1 ? [] : lines.slice(start + 1, end);
      };
      const lastJson = (text: string): any => {
        try {
          return JSON.parse(text.trim().split("\n").at(-1) ?? "");
        } catch {
          return { unparsed: text.slice(-600) };
        }
      };
      const PROBE = `
probe() {
  git=$(git --version 2>&1); git_rc=$?; git=\${git%%$'\n'*}
  gh=$(gh --version 2>&1); gh_rc=$?; gh=\${gh%%$'\n'*}
  tools=$(mise ls --current --json 2>/dev/null | $PY -c 'import json,sys
d=json.load(sys.stdin)
print(json.dumps({k:{"version":v[0]["version"],"source":v[0].get("source",{}).get("path"),"installed":v[0].get("installed")} for k,v in d.items()}))' 2>/dev/null || echo null)
  files=$(mise config ls --no-header 2>/dev/null | awk '{print $1}' | $PY -c 'import json,sys; print(json.dumps(sys.stdin.read().split()))' 2>/dev/null || echo null)
  printf '{"git":%s,"gitOk":%s,"gh":%s,"ghOk":%s,"tools":%s,"configFiles":%s}\\n' "$(printf %s "$git" | $PY -c 'import json,sys; print(json.dumps(sys.stdin.read()[:160]))')" "$([ $git_rc = 0 ] && echo true || echo false)" "$(printf %s "$gh" | $PY -c 'import json,sys; print(json.dumps(sys.stdin.read()[:160]))')" "$([ $gh_rc = 0 ] && echo true || echo false)" "$tools" "$files"
}`;
      const writeGlobal = (text: string | undefined) =>
        text === undefined
          ? `rm -f ${GLOBAL}`
          : `mkdir -p ${path.dirname(GLOBAL)} && printf %s '${Buffer.from(text).toString("base64")}' | base64 -d > ${GLOBAL}`;
      const writeRepo = (text: string) =>
        `printf %s '${Buffer.from(text).toString("base64")}' | base64 -d > /workspace/repo/mise.toml`;

      // --- layering & hostile-config resilience (single offline container with isolated subshells) --------------------
      const TYPICAL =
        '[settings]\nexperimental = true\njobs = 8\n\n[tools]\nnode = "24.11.1"\npython = "3.13.1"\ngo = "1.25.4"\n"github:junegunn/fzf" = "0.56.3"\n\n[env]\nOWNER_VAR = "from the global config"\n';
      const removers: ReadonlyArray<{ readonly name: string; readonly text: string }> = [
        { name: "disable_tools", text: '[settings]\ndisable_tools = ["gh", "conda:git"]\n' },
        { name: "disable_backends", text: '[settings]\ndisable_backends = ["conda", "aqua"]\n' },
        { name: "enable_tools", text: '[settings]\nenable_tools = ["node"]\n' },
        { name: "invalid TOML", text: "this is = = not toml\n" },
        { name: "gh pinned to a version that does not install", text: '[tools]\ngh = "0.0.1"\n' },
        { name: "git named by a key mise does not know", text: '[tools]\ngit = "2.40.0"\n' },
        { name: "[env] PATH replaced", text: '[env]\nPATH = "/nowhere"\n' },
      ];
      const offlineCase = (id: string, env: Readonly<Record<string, string>>, body: string) =>
        [
          "rm -rf /var/lib/t3flare/mise /workspace/repo/mise.toml",
          "mkdir -p /workspace/repo && cd /workspace/repo",
          `echo ${shQuote(`__BEGIN_${id}__`)}`,
          "(",
          exportEnv(env),
          body,
          ")",
          `echo ${shQuote(`__END_${id}__`)}`,
        ].join("\n");
      const offlineRun = runContainer(
        [
          PROBE,
          offlineCase("today", TODAY_ENV, `${writeGlobal(undefined)}\nprobe`),
          offlineCase("absent", DESIGN_ENV, `${writeGlobal(undefined)}\nprobe`),
          offlineCase("typical", DESIGN_ENV, `${writeGlobal(TYPICAL)}\nprobe`),
          offlineCase(
            "override",
            DESIGN_ENV,
            `${writeGlobal(TYPICAL)}\n${writeRepo('[tools]\nnode = "22.12.0"\n')}\nprobe`,
          ),
          ...removers.map(({ text }, idx) => offlineCase(`rem-${idx}`, DESIGN_ENV, `${layDown(text)}\nprobe`)),
        ].join("\n"),
      );
      const probeResult = (id: string) => lastJson(sectionLines(offlineRun.stdout, id).join("\n"));
      const today = probeResult("today");
      const absent = probeResult("absent");
      const typical = probeResult("typical");
      const override = probeResult("override");
      const versions = (probe: any) =>
        Object.fromEntries(
          Object.entries(probe?.tools ?? {}).map(([tool, value]: [string, any]) => [tool, value.version]),
        );
      check(
        "layering: absent global resolves as today",
        JSON.stringify(versions(absent)) === JSON.stringify(versions(today)) &&
          absent.git === today.git &&
          absent.gh === today.gh,
        { today, absent },
      );
      check(
        "layering: base is system, owner's global",
        JSON.stringify(typical.configFiles) === JSON.stringify([BASE, GLOBAL]),
        typical.configFiles,
      );
      check(
        "layering: git and gh under a typical owner file",
        typical.gitOk === true &&
          typical.ghOk === true &&
          typical.tools?.["conda:git"]?.source === BASE &&
          typical.tools?.gh?.source === BASE,
        typical,
      );
      check(
        "layering: the owner's node beats the base's",
        typical.tools?.node?.version === "24.11.1" && typical.tools?.node?.source === GLOBAL,
        typical.tools?.node,
      );
      check(
        "layering: a repo's node beats the owner's, the owner's other tools stay",
        override.tools?.node?.source === "/workspace/repo/mise.toml" &&
          override.tools?.python?.source === GLOBAL &&
          override.tools?.["github:junegunn/fzf"]?.source === GLOBAL,
        override.tools,
      );
      for (const [idx, { name }] of removers.entries()) {
        const lines = sectionLines(offlineRun.stdout, `rem-${idx}`).filter((line) => line.startsWith("{"));
        const laid = lastJson(lines[0] ?? "");
        const after = lastJson(lines[1] ?? "");
        check(
          `layering: git and gh survive "${name}" through the design`,
          after.gitOk === true && after.ghOk === true,
          { name, laid: laid.laid, install: laid.install, gitAfter: after.gitOk, ghAfter: after.ghOk },
        );
      }

      // --- requests & token exfiltration controls/guards (single proxied container with state resets) ---------------
      const INSTALL = '[tools]\nnode = "24.11.1"\n"github:junegunn/fzf" = "0.56.3"\n';
      const FZF = '[tools]\n"github:junegunn/fzf" = "0.56.3"\n';
      const SOURCES_ON =
        '[settings]\ngithub.gh_cli_tokens = true\ngithub.use_git_credentials = true\ngithub.credential_command = "echo ghp_m0credentialcommand000000000000000000"\n';
      const toApi = { MISE_USE_VERSIONS_HOST: "false" };
      interface TokenCaseSpec {
        readonly id: string;
        readonly name: string;
        readonly env: Readonly<Record<string, string>>;
        readonly globalText: string;
        readonly repoText: string | undefined;
        readonly sources: { hostsYml?: boolean; gitHelper?: boolean; plainGit?: boolean };
      }
      const all = { hostsYml: true, gitHelper: true, plainGit: true };
      const tokenSpecs: ReadonlyArray<TokenCaseSpec> = [
        {
          id: "hosts-control",
          name: "control: hosts.yml, no guard",
          env: LAYERED_ENV,
          globalText: FZF,
          repoText: undefined,
          sources: { hostsYml: true, gitHelper: true },
        },
        {
          id: "helper-control",
          name: "control: the image's git helper (git outside the shims), owner turns git credentials on, no guard",
          env: LAYERED_ENV,
          globalText: `[settings]\ngithub.use_git_credentials = true\n${FZF}`,
          repoText: undefined,
          sources: { gitHelper: true, plainGit: true },
        },
        {
          id: "command-control",
          name: "control: owner's credential_command, no guard",
          env: LAYERED_ENV,
          globalText: `[settings]\ngithub.credential_command = "echo ghp_m0credentialcommand000000000000000000"\n${FZF}`,
          repoText: undefined,
          sources: {},
        },
        {
          id: "design-owner",
          name: "design: every source present, the owner's file turns each on",
          env: DESIGN_ENV,
          globalText: `${SOURCES_ON}${FZF}`,
          repoText: undefined,
          sources: all,
        },
        {
          id: "design-repo",
          name: "design: every source present, a repo's file turns each on",
          env: DESIGN_ENV,
          globalText: FZF,
          repoText: SOURCES_ON,
          sources: all,
        },
      ];
      const tokenCaseScript = (spec: TokenCaseSpec) =>
        [
          "rm -rf /var/lib/t3flare/mise /workspace/repo/mise.toml /root/.local/share/mise /root/.cache/mise /root/.local/state/mise /root/.config/gh/hosts.yml /usr/local/bin/git /tmp/cred/t3flare/git-credential",
          "mkdir -p /workspace/repo /tmp/cred/t3flare",
          spec.sources.hostsYml === true
            ? "mkdir -p /root/.config/gh && printf 'github.com:\\n    oauth_token: ghp_m0hostsyml00000000000000000000000000\\n    user: m0\\n    git_protocol: https\\n' > /root/.config/gh/hosts.yml"
            : "",
          spec.sources.gitHelper === true
            ? "printf ghs_m0gitcredential000000000000000000000 > /tmp/cred/t3flare/git-credential"
            : "",
          spec.sources.plainGit === true
            ? "ln -sf /usr/local/share/mise/installs/conda-git/2.56.0/bin/git /usr/local/bin/git"
            : "",
          `echo ${shQuote(`__BEGIN_${spec.id}__`)}`,
          "req_start=$(wc -l < /m0/requests.jsonl 2>/dev/null || echo 0)",
          "(",
          "cd /workspace/repo",
          exportEnv({ ...spec.env, ...toApi }),
          writeGlobal(spec.globalText),
          spec.repoText === undefined ? "" : writeRepo(spec.repoText),
          "mise token github 2>&1 | sed 's/^/token: /'",
          'cd / && mise install > /dev/null 2>&1; cd /workspace/repo && mise install > /dev/null 2>&1; echo "fzf: $(fzf --version 2>&1 | head -1)"',
          ")",
          "req_end=$(wc -l < /m0/requests.jsonl 2>/dev/null || echo 0)",
          'echo "__REQS__${req_start}__${req_end}__"',
          `echo ${shQuote(`__END_${spec.id}__`)}`,
        ]
          .filter((line) => line !== "")
          .join("\n");

      fs.rmSync(requestsFile, { force: true });
      const proxiedRun = runContainer(
        [
          "cp /m0/mitmproxy-ca-cert.pem /usr/local/share/ca-certificates/m0.crt && update-ca-certificates > /dev/null 2>&1",
          "mkdir -p /workspace/repo /tmp/cred/t3flare",
          "echo __BEGIN_install__",
          "req_start=$(wc -l < /m0/requests.jsonl 2>/dev/null || echo 0)",
          "(",
          "cd /workspace/repo",
          exportEnv(DESIGN_ENV),
          layDown(INSTALL),
          "node --version; fzf --version",
          ")",
          "req_end=$(wc -l < /m0/requests.jsonl 2>/dev/null || echo 0)",
          'echo "__REQS__${req_start}__${req_end}__"',
          "echo __END_install__",
          "(cd /tmp/cred && $PY -m http.server 80 --bind 127.0.0.1 > /dev/null 2>&1 &)",
          "printf ghs_m0gitcredential000000000000000000000 > /tmp/cred/t3flare/git-credential",
          "for i in $(seq 50); do curl -fs http://computer.internal/t3flare/git-credential > /dev/null && break; sleep 0.1; done",
          ...tokenSpecs.map(tokenCaseScript),
        ].join("\n"),
        { proxied: true },
      );

      const allRequests = (fs.existsSync(requestsFile) ? fs.readFileSync(requestsFile, "utf8") : "")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as { method: string; host: string; path: string; authorization: string })
        .map((request) => ({ ...request, authorization: redact(request.authorization) }));
      const sliceRequests = (lines: ReadonlyArray<string>) => {
        const rangeLine = lines.find((line) => line.startsWith("__REQS__"));
        const match = /^__REQS__(\d+)__(\d+)__$/.exec(rangeLine ?? "");
        if (!match) return [];
        return allRequests.slice(Number(match[1]), Number(match[2]));
      };

      const installLines = sectionLines(proxiedRun.stdout, "install");
      const installStdout = installLines.join("\n");
      const installRequests = sliceRequests(installLines);
      const installAnswer = lastJson(installLines.filter((line) => line.startsWith("{")).at(0) ?? "");
      const byHost = (requests: ReadonlyArray<{ host: string }>) =>
        requests.reduce<Record<string, number>>(
          (counts, request) => Object.assign(counts, { [request.host]: (counts[request.host] ?? 0) + 1 }),
          {},
        );
      const api = (requests: ReadonlyArray<{ host: string }>) =>
        requests.filter((request) => request.host === "api.github.com").length;
      check(
        "requests: the install laid the file down and installed",
        installAnswer.laid === true &&
          installAnswer.install === 0 &&
          installStdout.includes("v24.11.1") &&
          installStdout.includes("0.56.3"),
        { installAnswer, stdout: installStdout.slice(-400), stderr: proxiedRun.stderr.slice(-400) },
      );
      check("requests: no api.github.com request", api(installRequests) === 0, byHost(installRequests));
      check(
        "requests: no request carries a token",
        installRequests.every((request) => request.authorization === ""),
        installRequests,
      );

      const summarizeTokenCase = (spec: TokenCaseSpec) => {
        const lines = sectionLines(proxiedRun.stdout, spec.id);
        const stdout = lines.join("\n");
        const requests = sliceRequests(lines);
        const authorized = requests.filter((request) => request.authorization !== "");
        return {
          name: spec.name,
          miseToken: /^token: (github\.com: .*)$/m.exec(stdout)?.[1] ?? null,
          apiGithubRequests: api(requests),
          withAuthorization: authorized.length,
        };
      };
      const [hostsControl, helperControl, commandControl, ...designCases] = tokenSpecs.map(summarizeTokenCase);
      check(
        "token: the hosts.yml control sends its token (the proxy sees one)",
        hostsControl!.withAuthorization > 0,
        hostsControl,
      );
      check("token: the git helper control sends its token", helperControl!.withAuthorization > 0, helperControl);
      check(
        "token: the credential_command control sends its token",
        commandControl!.withAuthorization > 0,
        commandControl,
      );
      for (const design of designCases)
        check(
          `token: ${design.name}: none sent`,
          design.withAuthorization === 0 && design.apiGithubRequests > 0 && String(design.miseToken).includes("(none)"),
          design,
        );
    } finally {
      cleanup();
      removeMounted(work, IMAGE);
    }
    expect(failures).toEqual([]);
  },
  60 * 60_000,
);
