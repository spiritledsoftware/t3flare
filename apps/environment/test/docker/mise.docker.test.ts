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
  () => {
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
      for (let tries = 0; !fs.existsSync(path.join(work, "mitmproxy-ca-cert.pem")) && tries < 60; tries++)
        spawnSync("sleep", ["1"]);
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

      const run = (
        env: Readonly<Record<string, string>>,
        script: string,
        options: { proxied?: boolean; hostsYml?: boolean; gitHelper?: boolean; plainGit?: boolean } = {},
      ): Run => {
        const prelude = [
          "set -u",
          "PY=/usr/local/share/mise/installs/python/3.14.10/bin/python3",
          "mkdir -p /workspace/repo",
          options.proxied === true
            ? "cp /m0/mitmproxy-ca-cert.pem /usr/local/share/ca-certificates/m0.crt && update-ca-certificates > /dev/null 2>&1"
            : "",
          options.hostsYml === true
            ? "mkdir -p /root/.config/gh && printf 'github.com:\\n    oauth_token: ghp_m0hostsyml00000000000000000000000000\\n    user: m0\\n    git_protocol: https\\n' > /root/.config/gh/hosts.yml"
            : "",
          options.gitHelper === true
            ? `mkdir -p /tmp/cred/t3flare && printf ghs_m0gitcredential000000000000000000000 > /tmp/cred/t3flare/git-credential && (cd /tmp/cred && $PY -m http.server 80 --bind 127.0.0.1 > /dev/null 2>&1 &) && for i in $(seq 50); do curl -fs http://computer.internal/t3flare/git-credential > /dev/null && break; sleep 0.2; done`
            : "",
          options.plainGit === true
            ? "ln -sf /usr/local/share/mise/installs/conda-git/2.56.0/bin/git /usr/local/bin/git"
            : "",
          "cd /workspace/repo",
        ].filter((line) => line !== "");
        const flags = Object.entries({
          ...env,
          ...(options.proxied === true
            ? {
                HTTPS_PROXY: `http://${PROXY}:8080`,
                HTTP_PROXY: `http://${PROXY}:8080`,
                NO_PROXY: "computer.internal,127.0.0.1",
              }
            : { MISE_OFFLINE: "1" }),
        }).flatMap(([name, value]) => ["-e", `${name}=${value}`]);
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
            input: `${prelude.join("\n")}\n${script}\n`,
            maxBuffer: 64 * 1024 * 1024,
            timeout: 15 * 60_000,
          },
        );
        return { stdout: redact(result.stdout ?? ""), stderr: redact(result.stderr ?? ""), status: result.status };
      };
      const proxiedRun = (
        env: Readonly<Record<string, string>>,
        script: string,
        options: { hostsYml?: boolean; gitHelper?: boolean; plainGit?: boolean } = {},
      ) => {
        fs.rmSync(requestsFile, { force: true });
        const result = run(env, script, { ...options, proxied: true });
        const requests = (fs.existsSync(requestsFile) ? fs.readFileSync(requestsFile, "utf8") : "")
          .split("\n")
          .filter((line) => line !== "")
          .map((line) => JSON.parse(line) as { method: string; host: string; path: string; authorization: string });
        return {
          ...result,
          requests: requests.map((request) => ({ ...request, authorization: redact(request.authorization) })),
        };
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

      // --- version --------------------------------------------------------------------------------------------------
      const dockerfile = fs.readFileSync(path.join(imageContext, "Dockerfile"), "utf8");
      const pinned = /ARG MISE_VERSION=v(\S+)/.exec(dockerfile)?.[1];
      const versionRun = run(DESIGN_ENV, "mise --version 2>/dev/null | head -1");
      const version = versionRun.stdout.trim().split(" ")[0];
      check("version: the image runs the pinned mise", version === pinned, { pinned, ran: versionRun.stdout });

      // --- layering -------------------------------------------------------------------------------------------------
      const TYPICAL =
        '[settings]\nexperimental = true\njobs = 8\n\n[tools]\nnode = "24.11.1"\npython = "3.13.1"\ngo = "1.25.4"\n"github:junegunn/fzf" = "0.56.3"\n\n[env]\nOWNER_VAR = "from the global config"\n';
      const probeWith = (env: Readonly<Record<string, string>>, globalText: string | undefined, repoText?: string) => {
        const result = run(
          env,
          `${PROBE}\n${writeGlobal(globalText)}\n${repoText === undefined ? "" : writeRepo(repoText)}\nprobe`,
        );
        return lastJson(result.stdout);
      };
      const today = probeWith(TODAY_ENV, undefined);
      const absent = probeWith(DESIGN_ENV, undefined);
      const empty = probeWith(DESIGN_ENV, "");
      const typical = probeWith(DESIGN_ENV, TYPICAL);
      const override = probeWith(DESIGN_ENV, TYPICAL, '[tools]\nnode = "22.12.0"\n');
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
        "layering: empty global resolves as today",
        JSON.stringify(versions(empty)) === JSON.stringify(versions(today)) &&
          empty.git === today.git &&
          empty.gh === today.gh,
        { today, empty },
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

      // Hostile owner configs that could break git or gh: lay-down must keep git and gh alive.
      const removers: ReadonlyArray<{ readonly name: string; readonly text: string }> = [
        { name: "disable_tools", text: '[settings]\ndisable_tools = ["gh", "conda:git"]\n' },
        { name: "disable_backends", text: '[settings]\ndisable_backends = ["conda", "aqua"]\n' },
        { name: "enable_tools", text: '[settings]\nenable_tools = ["node"]\n' },
        { name: "invalid TOML", text: "this is = = not toml\n" },
        { name: "gh pinned to a version that does not install", text: '[tools]\ngh = "0.0.1"\n' },
        { name: "git named by a key mise does not know", text: '[tools]\ngit = "2.40.0"\n' },
        { name: "[env] PATH replaced", text: '[env]\nPATH = "/nowhere"\n' },
      ];
      for (const { name, text } of removers) {
        const lines = run(DESIGN_ENV, `${PROBE}\n${layDown(text)}\nprobe`)
          .stdout.split("\n")
          .filter((line) => line.startsWith("{"));
        const laid = lastJson(lines[0] ?? "");
        const after = lastJson(lines[1] ?? "");
        check(
          `layering: git and gh survive "${name}" through the design`,
          after.gitOk === true && after.ghOk === true,
          { name, laid: laid.laid, install: laid.install, gitAfter: after.gitOk, ghAfter: after.ghOk },
        );
      }

      // --- requests -------------------------------------------------------------------------------------------------
      const INSTALL = '[tools]\nnode = "24.11.1"\n"github:junegunn/fzf" = "0.56.3"\n';
      const install = proxiedRun(DESIGN_ENV, `${layDown(INSTALL)}\nnode --version; fzf --version`);
      const installAnswer = lastJson(
        install.stdout
          .split("\n")
          .filter((line) => line.startsWith("{"))
          .at(0) ?? "",
      );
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
          install.stdout.includes("v24.11.1") &&
          install.stdout.includes("0.56.3"),
        { installAnswer, stdout: install.stdout.slice(-400), stderr: install.stderr.slice(-400) },
      );
      check("requests: no api.github.com request", api(install.requests) === 0, byHost(install.requests));
      check(
        "requests: no request carries a token",
        install.requests.every((request) => request.authorization === ""),
        install.requests,
      );

      // --- token exfiltration controls & guards ---------------------------------------------------------------------
      const FZF = '[tools]\n"github:junegunn/fzf" = "0.56.3"\n';
      const SOURCES_ON =
        '[settings]\ngithub.gh_cli_tokens = true\ngithub.use_git_credentials = true\ngithub.credential_command = "echo ghp_m0credentialcommand000000000000000000"\n';
      const toApi = { MISE_USE_VERSIONS_HOST: "false" };
      const tokenCase = (
        name: string,
        env: Readonly<Record<string, string>>,
        globalText: string,
        repoText: string | undefined,
        sources: { hostsYml?: boolean; gitHelper?: boolean; plainGit?: boolean },
      ) => {
        const result = proxiedRun(
          { ...env, ...toApi },
          `${writeGlobal(globalText)}\n${repoText === undefined ? "" : writeRepo(repoText)}\nmise token github 2>&1 | sed 's/^/token: /' \ncd / && mise install > /dev/null 2>&1; cd /workspace/repo && mise install > /dev/null 2>&1; echo "fzf: $(fzf --version 2>&1 | head -1)"`,
          sources,
        );
        const authorized = result.requests.filter((request) => request.authorization !== "");
        return {
          name,
          miseToken: /^token: (github\.com: .*)$/m.exec(result.stdout)?.[1] ?? null,
          apiGithubRequests: api(result.requests),
          withAuthorization: authorized.length,
        };
      };
      const all = { hostsYml: true, gitHelper: true, plainGit: true };
      const hostsControl = tokenCase("control: hosts.yml, no guard", LAYERED_ENV, FZF, undefined, {
        hostsYml: true,
        gitHelper: true,
      });
      const helperControl = tokenCase(
        "control: the image's git helper (git outside the shims), owner turns git credentials on, no guard",
        LAYERED_ENV,
        `[settings]\ngithub.use_git_credentials = true\n${FZF}`,
        undefined,
        { gitHelper: true, plainGit: true },
      );
      const commandControl = tokenCase(
        "control: owner's credential_command, no guard",
        LAYERED_ENV,
        `[settings]\ngithub.credential_command = "echo ghp_m0credentialcommand000000000000000000"\n${FZF}`,
        undefined,
        {},
      );
      const designCases = [
        tokenCase("design: every source present", DESIGN_ENV, FZF, undefined, all),
        tokenCase(
          "design: every source present, the owner's file turns each on",
          DESIGN_ENV,
          `${SOURCES_ON}${FZF}`,
          undefined,
          all,
        ),
        tokenCase("design: every source present, a repo's file turns each on", DESIGN_ENV, FZF, SOURCES_ON, all),
      ];
      check(
        "token: the hosts.yml control sends its token (the proxy sees one)",
        hostsControl.withAuthorization > 0,
        hostsControl,
      );
      check("token: the git helper control sends its token", helperControl.withAuthorization > 0, helperControl);
      check(
        "token: the credential_command control sends its token",
        commandControl.withAuthorization > 0,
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
