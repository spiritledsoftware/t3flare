// The bash the Builder runs on its Container (SPI-1332, ADR-0047 §1), through the platform's exec. No Node imports: the
// agents Worker imports it, and the docker test runs it on the real image.
//
// The Image setup runs detached (`setsid`), writing its output to a log and its exit code to a file the Builder's alarm
// polls, so a deploy that resets the Builder's object loses nothing. Everything the Builder writes is under `/run`, a
// tmpfs the snapshot does not capture: the Base snapshot holds what the Global mise lay-down and the Image setup wrote,
// and nothing of the Builder's.
import {
  type BinaryUpdateCli,
  type BuilderCliOverride,
  builderCliOverride,
  builderCliOverrides,
} from "@t3flare/harness-registry";
import { CLIS } from "@t3flare/sandbox-image/clis";
import { GLOBAL_MISE_SCRIPT } from "@t3flare/sandbox-image/globalMise";
import { IMAGE_NODE } from "@t3flare/sandbox-image/leakscan";

/** The Builder's work directory on its Container: on `/run`, which is tmpfs (not captured by a snapshot). */
export const BUILDER_DIR = "/run/t3flare-builder";

/**
 * Disk-backed parent directory for CLI tarball downloads, extraction staging, and npm caches.
 * Kept off `/run` tmpfs (~104 MiB, too small for ~125 MiB binary tarballs and npm caches); deterministically cleaned
 * on EXIT and after each CLI so no staging files are baked into the Base snapshot.
 */
export const CLI_STAGE_PARENT = "/var/tmp";

/** Generous per-request connect timeout for CLI tarball downloads (guards against silent TCP hangs). */
export const CLI_CURL_CONNECT_TIMEOUT_SECONDS = 30;
/** Generous overall transfer timeout for a single ~130 MiB CLI tarball download (guards against stalled streams). */
export const CLI_CURL_MAX_TIME_SECONDS = 300;

/** Fixed install paths and archive member names for binary CLI agents in the Workspace image (Dockerfile). */
export const CLI_BINARY_TARGETS: Readonly<
  Record<
    BinaryUpdateCli,
    {
      readonly target: string;
      readonly extractedName: string;
    }
  >
> = {
  codex: {
    target: "/opt/t3flare/bin/codex",
    extractedName: "codex-x86_64-unknown-linux-musl",
  },
  opencode: {
    target: "/opt/t3flare/opencode/opencode",
    extractedName: "opencode",
  },
  antigravity: {
    target: "/opt/t3flare/antigravity/antigravity",
    extractedName: "antigravity",
  },
};

/** Fixed install directories and entrypoints for npm-installed CLI agents in the Workspace image (Dockerfile). */
export interface CliNpmTargets {
  readonly pi: {
    readonly targetDir: string;
    readonly packageName: string;
    readonly entrypoint: string;
  };
  readonly claude: {
    readonly targetDir: string;
    readonly packageName: string;
    readonly entrypoint: string;
    readonly sdkPackage: string;
    readonly sdkLinuxPackage: string;
    readonly nativeBinary: string;
  };
}

export const CLI_NPM_TARGETS: CliNpmTargets = {
  pi: {
    targetDir: "/opt/t3flare/pi",
    packageName: CLIS.pi.package,
    entrypoint: `node_modules/${CLIS.pi.package}/dist/cli.js`,
  },
  claude: {
    targetDir: "/opt/t3flare/claude",
    packageName: CLIS.claude.package,
    entrypoint: `node_modules/${CLIS.claude.package}/dist/index.js`,
    sdkPackage: "@anthropic-ai/claude-agent-sdk",
    sdkLinuxPackage: "@anthropic-ai/claude-agent-sdk-linux-x64",
    nativeBinary: "node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude",
  },
};

const sq = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

const versionMatchRegex = (cli: BuilderCliOverride["cli"], version: string): string => {
  const escaped = version.replaceAll(".", "\\.");
  const prefix =
    cli === "antigravity"
      ? "(^|[^0-9A-Za-z._-]|[[:space:]][vV]|^[vV]|(^|[[:space:]])agy_acp_server_)"
      : "(^|[^0-9A-Za-z._-]|[[:space:]][vV]|^[vV])";
  return `${prefix}${escaped}([^0-9A-Za-z._-]|$)`;
};

const validateOverridesForBuilder = (
  overrides: ReadonlyArray<BuilderCliOverride>,
): ReadonlyArray<BuilderCliOverride> => {
  const validated: Array<BuilderCliOverride> = [];
  for (const raw of overrides) {
    const parsed = builderCliOverride(raw);
    if (parsed === undefined) {
      throw new Error(`t3flare: invalid CLI override handed to Builder: ${JSON.stringify(raw)}`);
    }
    validated.push(parsed);
  }
  return builderCliOverrides(validated);
};

const builderFiles = (dir: string) =>
  ({
    cliInstall: `${dir}/cli-install.sh`,
    setup: `${dir}/image-setup.sh`,
    mise: `${dir}/global-mise.toml`,
    laydown: `${dir}/global-mise.sh`,
    run: `${dir}/run.sh`,
    stage: `${dir}/stage`,
    exit: `${dir}/exit`,
  }) as const;

const DEFAULT_FILES = builderFiles(BUILDER_DIR);

/** The files the Builder writes there before it starts the run, each from an exec's stdin. */
export const BUILDER_FILES = {
  cliInstall: DEFAULT_FILES.cliInstall,
  setup: DEFAULT_FILES.setup,
  mise: DEFAULT_FILES.mise,
  laydown: DEFAULT_FILES.laydown,
  run: DEFAULT_FILES.run,
} as const;

export const BUILDER_LOG = `${BUILDER_DIR}/log`;
export const BUILDER_STAGE = DEFAULT_FILES.stage;
export const BUILDER_EXIT = DEFAULT_FILES.exit;

/** What `BUILDER_FILES.laydown` holds: the Workspace DO's own Global mise lay-down, unchanged. */
export const LAYDOWN_SCRIPT = GLOBAL_MISE_SCRIPT;

/** Shared bash helpers for npm CLI verification (used in both `cliInstallScript` and `proofScript`). */
const npmVerifyFunctions = (nodeBin: string): string => `node_bin=${sq(nodeBin)}
scrub_npm_node_env() {
  unset NODE_OPTIONS
  local var=""
  for var in $(compgen -e); do
    case "$var" in
      [Nn][Pp][Mm]_[Cc][Oo][Nn][Ff][Ii][Gg]_*) unset "$var" ;;
    esac
  done
}
make_probe_home() {
  local base="\${TMPDIR:-/tmp}"
  if [ -d /run ] && [ -w /run ]; then
    base="/run"
  fi
  mktemp -d "\${base%/}/t3flare-cli-probe.XXXXXX"
}
verify_npm_pi() {
  local install_dir="$1" pkg_name="$2" entrypoint="$3" expected_version="$4" pattern="$5"
  local entry_path="\${install_dir}/\${entrypoint}"
  local pkg_json="\${install_dir}/node_modules/\${pkg_name}/package.json"
  if [ ! -f "$entry_path" ]; then
    echo "t3flare: pi entrypoint missing at \${entry_path}" >&2
    return 1
  fi
  if ! (scrub_npm_node_env; "$node_bin" -e 'const fs = require("node:fs"); const p = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); if (p.version !== process.argv[2]) { console.error("pi package.json version mismatch: expected " + process.argv[2] + ", got " + String(p.version)); process.exit(1); }' "$pkg_json" "$expected_version"); then
    return 1
  fi
  local probe_home="" out="" rc=0
  probe_home="$(make_probe_home)" || return 1
  out="$(scrub_npm_node_env; HOME="$probe_home" XDG_CONFIG_HOME="\${probe_home}/.config" XDG_CACHE_HOME="\${probe_home}/.cache" PI_CODING_AGENT_DIR="\${probe_home}/.pi" PI_OFFLINE=1 PI_SKIP_VERSION_CHECK=1 PI_TELEMETRY=0 "$node_bin" "$entry_path" --version 2>&1)" || rc=$?
  rm -rf "$probe_home"
  if [ "$rc" -ne 0 ]; then
    echo "t3flare: pi --version failed: $out" >&2
    return 1
  fi
  if ! printf '%s\\n' "$out" | grep -Eq "$pattern"; then
    echo "t3flare: pi --version mismatch: expected $expected_version, got: $out" >&2
    return 1
  fi
}
verify_npm_claude() {
  local install_dir="$1" pkg_name="$2" entrypoint="$3" sdk_pkg="$4" sdk_linux_pkg="$5" native_bin="$6" expected_version="$7" expected_pkg_ver="$8" expected_sdk_ver="$9" pattern="\${10}"
  local entry_path="\${install_dir}/\${entrypoint}"
  local bin_path="\${install_dir}/\${native_bin}"
  if [ ! -f "$entry_path" ]; then
    echo "t3flare: claude ACP entrypoint missing at \${entry_path}" >&2
    return 1
  fi
  if [ ! -x "$bin_path" ]; then
    echo "t3flare: claude native binary missing or not executable at \${bin_path}" >&2
    return 1
  fi
  if ! (scrub_npm_node_env; "$node_bin" -e 'const fs = require("node:fs"); const [acpPath, sdkPath, linuxPath, expPkg, expSdk, expVer] = process.argv.slice(1); const acp = JSON.parse(fs.readFileSync(acpPath, "utf8")); const sdk = JSON.parse(fs.readFileSync(sdkPath, "utf8")); const linux = JSON.parse(fs.readFileSync(linuxPath, "utf8")); if (acp.version !== expPkg) { console.error("claude-agent-acp version mismatch: expected " + expPkg + ", got " + String(acp.version)); process.exit(1); } if (sdk.version !== expSdk) { console.error("claude-agent-sdk version mismatch: expected " + expSdk + ", got " + String(sdk.version)); process.exit(1); } if (sdk.claudeCodeVersion !== expVer) { console.error("claudeCodeVersion mismatch: expected " + expVer + ", got " + String(sdk.claudeCodeVersion)); process.exit(1); } if (linux.version !== expSdk) { console.error("claude-agent-sdk-linux-x64 version mismatch: expected " + expSdk + ", got " + String(linux.version)); process.exit(1); }' "\${install_dir}/node_modules/\${pkg_name}/package.json" "\${install_dir}/node_modules/\${sdk_pkg}/package.json" "\${install_dir}/node_modules/\${sdk_linux_pkg}/package.json" "$expected_pkg_ver" "$expected_sdk_ver" "$expected_version"); then
    return 1
  fi
  local probe_home="" out="" rc=0
  probe_home="$(make_probe_home)" || return 1
  out="$(scrub_npm_node_env; HOME="$probe_home" XDG_CONFIG_HOME="\${probe_home}/.config" XDG_CACHE_HOME="\${probe_home}/.cache" CLAUDE_CONFIG_DIR="\${probe_home}/.claude" CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_AUTOUPDATER=1 DISABLE_UPDATES=1 DISABLE_TELEMETRY=1 DISABLE_ERROR_REPORTING=1 "$bin_path" --version 2>&1)" || rc=$?
  rm -rf "$probe_home"
  if [ "$rc" -ne 0 ]; then
    echo "t3flare: claude --version failed: $out" >&2
    return 1
  fi
  if ! printf '%s\\n' "$out" | grep -Eq "$pattern"; then
    echo "t3flare: claude --version mismatch: expected $expected_version, got: $out" >&2
    return 1
  fi
}`;

/**
 * Generates the Builder's CLI override install script (`BUILDER_FILES.cliInstall`, ADR-0054 #385, #386).
 * Runs BEFORE Global mise and Image setup inside the Builder Container:
 * - Binary CLIs (`codex`, `opencode`, `antigravity`): download release tarball, verify exact SHA-256/SHA-512 checksum
 *   fail-closed, extract into a disk-backed `/var/tmp` staging dir (off `/run` tmpfs), atomically swap into the fixed
 *   `/opt/t3flare/...` target path via same-directory rename, and verify executable + `<cli> --version` matches the
 *   target version.
 * - npm CLIs (`pi`, `claude`): install exact versions into a fresh sibling staging directory under `/opt/t3flare` with
 *   disk-backed npm cache/TMPDIR under `/var/tmp` and `npm install --omit=dev --ignore-scripts --no-audit --no-fund`,
 *   verify entrypoints, native binary (Claude), installed `package.json` versions, and `--version` output BEFORE
 *   atomically swapping into `/opt/t3flare/pi` or `/opt/t3flare/claude`, then remove staging/backup directories and npm
 *   caches. An `EXIT` trap (plus INT/TERM forwarding) guarantees staging files are never baked into the Base snapshot.
 */
export const cliInstallScript = (
  overrides: ReadonlyArray<BuilderCliOverride>,
  options: {
    readonly dir?: string;
    readonly stageDir?: string;
    readonly targets?: Readonly<Record<BinaryUpdateCli, { readonly target: string; readonly extractedName: string }>>;
    readonly npmTargets?: CliNpmTargets;
    readonly nodeBin?: string;
    readonly npmBin?: string;
  } = {},
): string => {
  if (overrides.length === 0) return "";
  const stageBaseExpr =
    options.stageDir !== undefined ? sq(options.stageDir) : `"${CLI_STAGE_PARENT}/t3flare-cli-stage.$$"`;
  const targets = options.targets ?? CLI_BINARY_TARGETS;
  const npmTargets = options.npmTargets ?? CLI_NPM_TARGETS;
  const nodeBin = options.nodeBin ?? IMAGE_NODE;
  const nodeBinDir = nodeBin.slice(0, nodeBin.lastIndexOf("/"));
  const npmBin = options.npmBin ?? `${nodeBinDir}/npm`;
  const sorted = validateOverridesForBuilder(overrides);
  const hasBinary = sorted.some((entry) => entry.kind === "binary");
  const hasNpm = sorted.some((entry) => entry.kind === "npm");
  const lines: Array<string> = [
    "set -euo pipefail",
    `stage_base=${stageBaseExpr}`,
    `cli_cleanup_paths=("$stage_base")`,
    `cleanup_all_cli_stages() {
  rm -rf "\${cli_cleanup_paths[@]}"
  if [ "$(id -u)" = "0" ]; then rm -rf /root/.npm; fi
}`,
    `trap 'exit 130' INT`,
    `trap 'exit 143' TERM`,
    `trap cleanup_all_cli_stages EXIT`,
  ];

  if (hasBinary) {
    lines.push(
      `verify_cli_version() {
  local cli="$1" binary="$2" expected="$3" pattern="$4"
  if [ ! -x "$binary" ]; then
    echo "t3flare: $cli binary is missing or not executable at $binary" >&2
    return 1
  fi
  local out=""
  if [ "$cli" = "antigravity" ]; then
    out="$(AGY_CLI_DISABLE_AUTO_UPDATE=true "$binary" --version 2>&1)" || {
      echo "t3flare: $cli --version failed: $out" >&2
      return 1
    }
  else
    out="$("$binary" --version 2>&1)" || {
      echo "t3flare: $cli --version failed: $out" >&2
      return 1
    }
  fi
  if ! printf '%s\\n' "$out" | grep -Eq "$pattern"; then
    echo "t3flare: $cli --version mismatch: expected $expected, got: $out" >&2
    return 1
  fi
}
install_binary_cli() {
  local cli="$1" version="$2" url="$3" algo="$4" digest="$5" extracted_name="$6" target="$7" pattern="$8"
  local stage_root="\${stage_base}/\${cli}"
  local archive="\${stage_root}/archive.tar.gz"
  local extract_dir="\${stage_root}/extract"
  local target_dir
  target_dir="$(dirname "$target")"
  local staged_bin="\${target_dir}/.\${cli}.t3flare-stage.$$"
  cli_cleanup_paths+=("$staged_bin")
  cleanup_cli_stage() { rm -rf "$stage_root" "$staged_bin"; }
  cleanup_cli_stage
  mkdir -p "$extract_dir" "$target_dir"
  echo "t3flare: installing \${cli} \${version}"
  local curl_rc=0
  curl -fsSL --proto '=https' --proto-redir '=https' --connect-timeout ${CLI_CURL_CONNECT_TIMEOUT_SECONDS} --max-time ${CLI_CURL_MAX_TIME_SECONDS} -o "$archive" "$url" || curl_rc=$?
  if [ "$curl_rc" -ne 0 ]; then
    cleanup_cli_stage
    if [ "$curl_rc" -eq 28 ]; then
      echo "t3flare: timed out downloading \${cli} \${version} from \${url} (curl connect-timeout ${CLI_CURL_CONNECT_TIMEOUT_SECONDS}s / max-time ${CLI_CURL_MAX_TIME_SECONDS}s)" >&2
    else
      echo "t3flare: failed to download \${cli} \${version} from \${url} (curl exit \${curl_rc})" >&2
    fi
    return 1
  fi
  if [ "$algo" = "sha512" ]; then
    if ! printf '%s  %s\\n' "$digest" "$archive" | sha512sum -c - >/dev/null; then
      cleanup_cli_stage
      echo "t3flare: sha512 checksum mismatch for \${cli} \${version}" >&2
      return 1
    fi
  elif [ "$algo" = "sha256" ]; then
    if ! printf '%s  %s\\n' "$digest" "$archive" | sha256sum -c - >/dev/null; then
      cleanup_cli_stage
      echo "t3flare: sha256 checksum mismatch for \${cli} \${version}" >&2
      return 1
    fi
  else
    cleanup_cli_stage
    echo "t3flare: unsupported digest algorithm \${algo} for \${cli} \${version}" >&2
    return 1
  fi
  # Validate archive entries before extracting as root: reject symlinks, hardlinks, special files, absolute paths, and '..'.
  local tar_types="" tar_paths="" member_path="" line="" entry="" line_no=0 member_line=0
  if ! tar_types="$(tar -tvzf "$archive")" || ! tar_paths="$(tar -tzf "$archive")"; then
    cleanup_cli_stage
    echo "t3flare: failed to list \${cli} \${version} archive" >&2
    return 1
  fi
  while IFS= read -r line; do
    [ -z "$line" ] && continue
    case "$line" in
      -*|d*) ;;
      *)
        cleanup_cli_stage
        echo "t3flare: disallowed non-regular entry (symlink/hardlink/special) in \${cli} \${version} archive" >&2
        return 1
        ;;
    esac
  done <<< "$tar_types"
  while IFS= read -r entry; do
    [ -z "$entry" ] && continue
    line_no=$((line_no + 1))
    case "$entry" in
      /*|..|../*|*/..|*/../*)
        cleanup_cli_stage
        echo "t3flare: disallowed unsafe path (\${entry}) in \${cli} \${version} archive" >&2
        return 1
        ;;
    esac
    if [ "$entry" = "$extracted_name" ] || [ "$entry" = "./$extracted_name" ]; then
      if [ -n "$member_path" ]; then
        cleanup_cli_stage
        echo "t3flare: duplicate \${extracted_name} entries in \${cli} \${version} archive" >&2
        return 1
      fi
      member_path="$entry"
      member_line="$line_no"
    fi
  done <<< "$tar_paths"
  if [ -z "$member_path" ]; then
    cleanup_cli_stage
    echo "t3flare: expected binary \${extracted_name} missing in \${cli} \${version} archive" >&2
    return 1
  fi
  local member_type=""
  member_type="$(printf '%s\\n' "$tar_types" | sed -n "\${member_line}p")"
  case "$member_type" in
    -*) ;;
    *)
      cleanup_cli_stage
      echo "t3flare: expected binary \${extracted_name} is not a regular file in \${cli} \${version} archive" >&2
      return 1
      ;;
  esac
  if ! tar -xzf "$archive" -C "$extract_dir" --no-same-owner --no-same-permissions -- "$member_path"; then
    cleanup_cli_stage
    echo "t3flare: failed to extract \${cli} \${version} archive" >&2
    return 1
  fi
  local extracted="\${extract_dir}/\${extracted_name}"
  if [ ! -f "$extracted" ] || [ -L "$extracted" ]; then
    cleanup_cli_stage
    echo "t3flare: expected binary \${extracted_name} missing or symlink after extracting \${cli} \${version}" >&2
    return 1
  fi
  if ! install -m 0755 "$extracted" "$staged_bin"; then
    cleanup_cli_stage
    return 1
  fi
  if [ "$(id -u)" = "0" ]; then
    chown 0:0 "$staged_bin"
  fi
  # Verify version on the staged binary BEFORE swapping over $target so a mismatch never clobbers the existing binary.
  if ! verify_cli_version "$cli" "$staged_bin" "$version" "$pattern"; then
    cleanup_cli_stage
    return 1
  fi
  if ! mv -f "$staged_bin" "$target"; then
    cleanup_cli_stage
    return 1
  fi
  rm -rf "$stage_root"
}`,
    );
  }

  if (hasNpm) {
    lines.push(
      npmVerifyFunctions(nodeBin),
      `node_bin_dir=${sq(nodeBinDir)}
npm_bin=${sq(npmBin)}
cleanup_npm_stage() {
  rm -rf "$@"
  if [ "$(id -u)" = "0" ]; then rm -rf /root/.npm; fi
}
swap_npm_stage() {
  local cli="$1" stage_dir="$2" target_dir="$3" npm_cache="$4"
  local parent_dir
  parent_dir="$(dirname "$target_dir")"
  local backup_dir="\${parent_dir}/.\${cli}.t3flare-old.$$"
  rm -rf "$backup_dir"
  if [ -e "$target_dir" ]; then
    if ! mv "$target_dir" "$backup_dir"; then
      cleanup_npm_stage "$stage_dir" "$npm_cache"
      echo "t3flare: failed to move previous \${cli} directory aside before swap" >&2
      return 1
    fi
  fi
  if ! mv "$stage_dir" "$target_dir"; then
    if [ -e "$backup_dir" ]; then
      mv "$backup_dir" "$target_dir" || true
    fi
    cleanup_npm_stage "$stage_dir" "$npm_cache"
    echo "t3flare: failed to swap staged \${cli} directory into \${target_dir}" >&2
    return 1
  fi
  cleanup_npm_stage "$backup_dir" "$npm_cache"
}
stage_npm_install() {
  local cli="$1" target_dir="$2" pkg_json_content="$3" stage_dir="$4" npm_cache="$5"
  local parent_dir
  parent_dir="$(dirname "$target_dir")"
  rm -rf "$stage_dir" "$npm_cache"
  mkdir -p "$stage_dir" "\${npm_cache}/tmp" "$parent_dir"
  printf '%s\\n' "$pkg_json_content" > "\${stage_dir}/package.json"
  if ! (scrub_npm_node_env; cd "$stage_dir" && TMPDIR="\${npm_cache}/tmp" PATH="\${node_bin_dir}:\${PATH}" "$npm_bin" install --registry=https://registry.npmjs.org --userconfig="\${npm_cache}/userconfig" --globalconfig="\${npm_cache}/globalconfig" --cache "$npm_cache" --omit=dev --ignore-scripts --no-audit --no-fund); then
    cleanup_npm_stage "$stage_dir" "$npm_cache"
    echo "t3flare: npm install failed for \${cli}" >&2
    return 1
  fi
  if [ "$(id -u)" = "0" ]; then
    chown -R 0:0 "$stage_dir"
  fi
}`,
    );
  }

  for (const entry of sorted) {
    if (entry.kind === "binary") {
      const targetSpec = targets[entry.cli];
      lines.push(
        `install_binary_cli ${sq(entry.cli)} ${sq(entry.version)} ${sq(entry.url)} ${sq(entry.algorithm)} ${sq(entry.digest)} ${sq(targetSpec.extractedName)} ${sq(targetSpec.target)} ${sq(versionMatchRegex(entry.cli, entry.version))}`,
      );
      continue;
    }
    if (entry.cli === "pi") {
      const spec = npmTargets.pi;
      const pkgJson = JSON.stringify({
        name: "t3flare-cli-agents",
        private: true,
        dependencies: { [spec.packageName]: entry.version },
      });
      lines.push(
        `echo ${sq(`t3flare: installing pi ${entry.version}`)}`,
        `pi_parent="$(dirname ${sq(spec.targetDir)})"`,
        `pi_stage="\${pi_parent}/.pi.t3flare-stage.$$"`,
        `cli_cleanup_paths+=("$pi_stage")`,
        `pi_cache="\${stage_base}/npm-cache-pi"`,
        `stage_npm_install 'pi' ${sq(spec.targetDir)} ${sq(pkgJson)} "$pi_stage" "$pi_cache"`,
        `if ! verify_npm_pi "$pi_stage" ${sq(spec.packageName)} ${sq(spec.entrypoint)} ${sq(entry.version)} ${sq(versionMatchRegex("pi", entry.version))}; then cleanup_npm_stage "$pi_stage" "$pi_cache"; exit 1; fi`,
        `swap_npm_stage 'pi' "$pi_stage" ${sq(spec.targetDir)} "$pi_cache"`,
      );
    } else {
      const spec = npmTargets.claude;
      const pkgJson = JSON.stringify({
        name: "t3flare-claude-agent",
        private: true,
        dependencies: { [spec.packageName]: entry.packageVersion },
      });
      lines.push(
        `echo ${sq(`t3flare: installing claude ${entry.version} (${spec.packageName}@${entry.packageVersion}, ${spec.sdkPackage}@${entry.sdkVersion})`)}`,
        `claude_parent="$(dirname ${sq(spec.targetDir)})"`,
        `claude_stage="\${claude_parent}/.claude.t3flare-stage.$$"`,
        `cli_cleanup_paths+=("$claude_stage")`,
        `claude_cache="\${stage_base}/npm-cache-claude"`,
        `stage_npm_install 'claude' ${sq(spec.targetDir)} ${sq(pkgJson)} "$claude_stage" "$claude_cache"`,
        `if ! verify_npm_claude "$claude_stage" ${sq(spec.packageName)} ${sq(spec.entrypoint)} ${sq(spec.sdkPackage)} ${sq(spec.sdkLinuxPackage)} ${sq(spec.nativeBinary)} ${sq(entry.version)} ${sq(entry.packageVersion)} ${sq(entry.sdkVersion)} ${sq(versionMatchRegex("claude", entry.version))}; then cleanup_npm_stage "$claude_stage" "$claude_cache"; exit 1; fi`,
        `swap_npm_stage 'claude' "$claude_stage" ${sq(spec.targetDir)} "$claude_cache"`,
      );
    }
  }
  lines.push(`rm -rf "$stage_base"`);
  return `${lines.join("\n")}\n`;
};

/**
 * Builds the Builder's run script (`BUILDER_FILES.run`): `bash run.sh <the lay-down's arguments>` (`globalMiseArgs`:
 * the revision, digest, source, mode and the install's bounds from `globalMiseInstallMinutes`), under the environment
 * the launch gave it (every Variable, `COMMAND_ENV`, `HOME=/root`). Active CLI overrides are installed and verified
 * first (ADR-0054 #385), then the Global mise config is laid down on the Workspace DO's model, then the Image setup
 * runs as root from `/root`. If Image setup started Container Docker (for example to pre-warm `/var/lib/docker` into
 * the Base snapshot), `container-docker stop` flushes it cleanly before `snapshotContainer()` without masking a
 * non-zero setup exit code (#332, ADR-0052). Its exit code is written last, atomically.
 */
export const runScript = (dir = BUILDER_DIR, workdir = "/root"): string => {
  const files = builderFiles(dir);
  return `set -u
dir=${JSON.stringify(dir)}
if [ -s ${JSON.stringify(files.cliInstall)} ]; then
  echo "cli-install" > ${JSON.stringify(files.stage)}
  echo "t3flare: installing active CLI overrides"
  bash ${JSON.stringify(files.cliInstall)}
  code=$?
  if [ "$code" -ne 0 ]; then
    echo "t3flare: CLI override install exited $code"
    echo "$code" > "$dir/exit.tmp" && mv "$dir/exit.tmp" ${JSON.stringify(files.exit)}
    exit "$code"
  fi
fi
if [ -s ${JSON.stringify(files.mise)} ]; then
  echo "t3flare: laying down the Global mise config"
  bash ${JSON.stringify(files.laydown)} "$@" < ${JSON.stringify(files.mise)}
fi
echo "image-setup" > ${JSON.stringify(files.stage)}
echo "t3flare: running the Image setup"
cd ${JSON.stringify(workdir)}
bash ${JSON.stringify(files.setup)}
code=$?
if command -v container-docker >/dev/null 2>&1; then
  container-docker stop || true
fi
echo "t3flare: the Image setup exited $code"
echo "$code" > "$dir/exit.tmp" && mv "$dir/exit.tmp" ${JSON.stringify(files.exit)}
`;
};

/** The production run script (`BUILDER_FILES.run`). */
export const RUN_SCRIPT = runScript();

/**
 * Incremental run script for CLI-only updates layered onto `lastGood` (ADR-0054 #387): runs ONLY
 * `BUILDER_FILES.cliInstall` for the delta CLI overrides, skipping Global mise lay-down and Image setup completely,
 * and writes its exit code atomically.
 */
export const incrementalRunScript = (dir = BUILDER_DIR): string => {
  const files = builderFiles(dir);
  return `set -u
dir=${JSON.stringify(dir)}
echo "cli-install" > ${JSON.stringify(files.stage)}
echo "t3flare: installing CLI override delta (incremental Base build)"
bash ${JSON.stringify(files.cliInstall)}
code=$?
echo "t3flare: CLI override delta install exited $code"
echo "$code" > "$dir/exit.tmp" && mv "$dir/exit.tmp" ${JSON.stringify(files.exit)}
`;
};

/** The production incremental run script (`BUILDER_FILES.run` in incremental mode). */
export const INCREMENTAL_RUN_SCRIPT = incrementalRunScript();

/** Writes stdin to the file `$1` under the work directory (made first). */
export const WRITE_SCRIPT = `mkdir -p ${BUILDER_DIR} && cat > "$1"`;

/** Starts the run detached and answers at once: `bash -c <this> t3flare-builder <the run's arguments>`. */
export const LAUNCH_SCRIPT = `rm -f ${BUILDER_EXIT} ${BUILDER_LOG} ${BUILDER_STAGE}
setsid bash ${BUILDER_FILES.run} "$@" > ${BUILDER_LOG} 2>&1 < /dev/null &
echo launched`;

/** The run's exit code once it ended: prints it, or nothing while it runs. */
export const EXIT_SCRIPT = `cat ${BUILDER_EXIT} 2>/dev/null || true`;

/** Which step of `RUN_SCRIPT` ran last (`cli-install` or `image-setup`), for failure messages. */
export const STAGE_SCRIPT = `cat ${BUILDER_STAGE} 2>/dev/null || true`;

/** The end of the run's log (`blankSecrets` cuts it by byte offset): `bash -c <this> t3flare-builder <bytes>`. */
export const TAIL_SCRIPT = `tail -c "$1" ${BUILDER_LOG} 2>/dev/null || true`;

/**
 * The proof that a start from the candidate works (ADR-0047 §2): the image's own entrypoint runs computerd, and this
 * command succeeds. Read from `/proc`, which every image has (procps may not be installed).
 */
export const PROOF_SCRIPT = `grep -qx computerd /proc/[0-9]*/comm 2>/dev/null`;

/**
 * Proof script for a candidate Base snapshot (ADR-0047 §2, ADR-0054 #385, #386): verifies `computerd` is running AND
 * every active binary or npm CLI override is present/executable, exits 0 on `--version`, and reports its expected
 * version(s). Fails closed on invalid override specifications.
 */
export const proofScript = (
  overrides: ReadonlyArray<BuilderCliOverride> = [],
  targets: Readonly<Record<BinaryUpdateCli, { readonly target: string }>> = CLI_BINARY_TARGETS,
  options: {
    readonly npmTargets?: CliNpmTargets;
    readonly nodeBin?: string;
  } = {},
): string => {
  if (overrides.length === 0) return PROOF_SCRIPT;
  const validated = validateOverridesForBuilder(overrides);
  const npmTargets = options.npmTargets ?? CLI_NPM_TARGETS;
  const nodeBin = options.nodeBin ?? IMAGE_NODE;
  const hasBinary = validated.some((entry) => entry.kind === "binary");
  const hasNpm = validated.some((entry) => entry.kind === "npm");
  const lines: Array<string> = ["set -euo pipefail", PROOF_SCRIPT];

  if (hasBinary) {
    lines.push(
      `verify_proved_cli() {
  local cli="$1" target="$2" pattern="$3" out=""
  test -x "$target" || return 1
  if [ "$cli" = "antigravity" ]; then
    out="$(AGY_CLI_DISABLE_AUTO_UPDATE=true "$target" --version 2>&1)" || return 1
  else
    out="$("$target" --version 2>&1)" || return 1
  fi
  printf '%s\\n' "$out" | grep -Eq "$pattern"
}`,
    );
  }

  if (hasNpm) {
    lines.push(npmVerifyFunctions(nodeBin));
  }

  for (const entry of validated) {
    if (entry.kind === "binary") {
      lines.push(
        `verify_proved_cli ${sq(entry.cli)} ${sq(targets[entry.cli].target)} ${sq(versionMatchRegex(entry.cli, entry.version))}`,
      );
      continue;
    }
    if (entry.cli === "pi") {
      const spec = npmTargets.pi;
      lines.push(
        `verify_npm_pi ${sq(spec.targetDir)} ${sq(spec.packageName)} ${sq(spec.entrypoint)} ${sq(entry.version)} ${sq(versionMatchRegex("pi", entry.version))}`,
      );
    } else {
      const spec = npmTargets.claude;
      lines.push(
        `verify_npm_claude ${sq(spec.targetDir)} ${sq(spec.packageName)} ${sq(spec.entrypoint)} ${sq(spec.sdkPackage)} ${sq(spec.sdkLinuxPackage)} ${sq(spec.nativeBinary)} ${sq(entry.version)} ${sq(entry.packageVersion)} ${sq(entry.sdkVersion)} ${sq(versionMatchRegex("claude", entry.version))}`,
      );
    }
  }
  return lines.join("\n");
};
