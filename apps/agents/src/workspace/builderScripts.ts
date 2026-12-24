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
import { GLOBAL_MISE_SCRIPT } from "@t3flare/sandbox-image/globalMise";

/** The Builder's work directory on its Container: on `/run`, which is tmpfs (not captured by a snapshot). */
export const BUILDER_DIR = "/run/t3flare-builder";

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

const sq = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

const versionMatchRegex = (cli: BinaryUpdateCli, version: string): string => {
  const escaped = version.replaceAll(".", "\\.");
  const prefix =
    cli === "antigravity"
      ? "(^|[^0-9A-Za-z._-]|[[:space:]][vV]|^[vV]|(^|[[:space:]])agy_acp_server_)"
      : "(^|[^0-9A-Za-z._-]|[[:space:]][vV]|^[vV])";
  return `${prefix}${escaped}([^0-9A-Za-z._-]|$)`;
};

const validateOverridesForBuilder = (
  overrides: ReadonlyArray<BuilderCliOverride>,
): ReadonlyArray<Extract<BuilderCliOverride, { readonly kind: "binary" }>> => {
  const validated: Array<Extract<BuilderCliOverride, { readonly kind: "binary" }>> = [];
  for (const raw of overrides) {
    const parsed = builderCliOverride(raw);
    if (parsed === undefined) {
      throw new Error(`t3flare: invalid CLI override handed to Builder: ${JSON.stringify(raw)}`);
    }
    if (parsed.kind === "npm") {
      throw new Error(`t3flare: npm CLI override (${parsed.cli}) is not yet supported in the Builder`);
    }
    validated.push(parsed);
  }
  return builderCliOverrides(validated) as ReadonlyArray<Extract<BuilderCliOverride, { readonly kind: "binary" }>>;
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

/**
 * Generates the Builder's CLI override install script (`BUILDER_FILES.cliInstall`, ADR-0054 #385).
 * Runs BEFORE Global mise and Image setup inside the Builder Container:
 * - Binary CLIs (`codex`, `opencode`, `antigravity`): download release tarball, verify exact SHA-256/SHA-512 checksum
 *   fail-closed, extract into `/run` staging dir, atomically swap into the fixed `/opt/t3flare/...` target path via
 *   same-directory rename, and verify executable + `<cli> --version` matches the target version.
 * - Designed with a `kind` switch so `#386` (npm CLIs: `pi`, `claude`) plugs directly in without refactoring.
 */
export const cliInstallScript = (
  overrides: ReadonlyArray<BuilderCliOverride>,
  options: {
    readonly dir?: string;
    readonly targets?: Readonly<Record<BinaryUpdateCli, { readonly target: string; readonly extractedName: string }>>;
  } = {},
): string => {
  if (overrides.length === 0) return "";
  const dir = options.dir ?? BUILDER_DIR;
  const targets = options.targets ?? CLI_BINARY_TARGETS;
  const sorted = validateOverridesForBuilder(overrides);
  const lines: Array<string> = [
    "set -euo pipefail",
    `dir=${sq(dir)}`,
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
  local stage_root="\${dir}/cli-stage/\${cli}"
  local archive="\${stage_root}/archive.tar.gz"
  local extract_dir="\${stage_root}/extract"
  local target_dir
  target_dir="$(dirname "$target")"
  local staged_bin="\${target_dir}/.\${cli}.t3flare-stage.$$"
  cleanup_cli_stage() { rm -rf "$stage_root" "$staged_bin"; }
  cleanup_cli_stage
  mkdir -p "$extract_dir" "$target_dir"
  echo "t3flare: installing \${cli} \${version}"
  if ! curl -fsSL --proto '=https' --proto-redir '=https' -o "$archive" "$url"; then
    cleanup_cli_stage
    echo "t3flare: failed to download \${cli} \${version} from \${url}" >&2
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
  ];
  for (const entry of sorted) {
    const targetSpec = targets[entry.cli];
    lines.push(
      `install_binary_cli ${sq(entry.cli)} ${sq(entry.version)} ${sq(entry.url)} ${sq(entry.algorithm)} ${sq(entry.digest)} ${sq(targetSpec.extractedName)} ${sq(targetSpec.target)} ${sq(versionMatchRegex(entry.cli, entry.version))}`,
    );
  }
  lines.push(`rm -rf "\${dir}/cli-stage"`);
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
 * Proof script for a candidate Base snapshot (ADR-0047 §2, ADR-0054 #385): verifies `computerd` is running AND every
 * active binary CLI override is executable, exits 0 on `--version`, and reports its expected version. Fails closed on
 * invalid override specifications.
 */
export const proofScript = (
  overrides: ReadonlyArray<BuilderCliOverride> = [],
  targets: Readonly<Record<BinaryUpdateCli, { readonly target: string }>> = CLI_BINARY_TARGETS,
): string => {
  if (overrides.length === 0) return PROOF_SCRIPT;
  const binary = validateOverridesForBuilder(overrides);
  const lines: Array<string> = [
    "set -euo pipefail",
    PROOF_SCRIPT,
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
  ];
  for (const entry of binary) {
    lines.push(
      `verify_proved_cli ${sq(entry.cli)} ${sq(targets[entry.cli].target)} ${sq(versionMatchRegex(entry.cli, entry.version))}`,
    );
  }
  return lines.join("\n");
};
