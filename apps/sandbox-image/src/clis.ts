// The CLI agents the Workspace image carries (step 4a, plan §6): fixed versions, changed only by a commit and a
// deploy (ADR-0024: install and update are refused). The Dockerfile's ARGs equal these (apps/environment/test/cliManifest.test.ts), and each
// pinned version satisfies t3's compatibility manifest at the pin (apps/environment/test/cliManifest.test.ts): a nightly
// that raises a minimum fails with "bump the CLI in clis.ts".
export const CLIS = {
  codex: {
    version: "0.167.2",
    /** The release tarball `codex-x86_64-unknown-linux-musl.tar.gz` of `rust-v<version>`. */
    sha256: "8246e846c550ea21197fcc4067bc270dca895e94ea42ed6a282e6f4e0125b15f",
    /** `codex-aarch64-unknown-linux-musl.tar.gz`: only test:docker's image on an arm64 host (the Workspace image is amd64). */
    sha256Arm64: "ed81fa2c7d209689af061b6f305ed554218de92a1c2c4019142b28f66fa64add",
  },
  pi: {
    version: "1.5.2",
    /** npm's package, locked with its dependencies in image/cli/package-lock.json. */
    package: "@earendil-works/pi-coding-agent",
  },
  /** Step 4b: Claude Code over ACP. `version` is Claude Code's (the `claude` the SDK's platform package holds). */
  claude: {
    version: "2.1.331",
    /** npm's package, locked with its dependencies in image/claude/package-lock.json. */
    package: "@agentclientprotocol/claude-agent-acp",
    packageVersion: "0.112.0",
    sdkVersion: "0.3.331",
  },
  /** Step 4b: OpenCode over ACP. */
  opencode: {
    version: "2.2.7",
    /** The release tarball `opencode-linux-x64.tar.gz` of `v<version>` (anomalyco/opencode). */
    sha256: "89a6cee227b54bc011179c528a5e63176032462b1a5e21723b616801cddc2ca7",
    /** `opencode-linux-arm64.tar.gz`: only test:docker's image on an arm64 host (SPI-1151's skills probe). */
    sha256Arm64: "c1682057f0815cb2abdd6e00305f1146ebaf1c167f0335cdb74ddc80008120e7",
  },
  /** SPI-1460 (ADR-0051): Google Antigravity CLI (`agy`) over ACP. */
  antigravity: {
    version: "1.5.26",
    /** The build id in Google's release bucket path (`<version>-<build>/linux-x64/cli_linux_x64.tar.gz`). */
    build: "5842117080252416",
    /** SHA-512 of `linux-x64/cli_linux_x64.tar.gz` (from Google's `manifests/linux_amd64.json`). */
    sha512:
      "329e6075826b130477140cc53d19c51dc92336d417283902d33414a0bef4e3fbc9c504c93d8c3174ed5e2449d9378edffefbaeaca0c0a1c40a4b2fb74fb7fe81",
    /** SHA-512 of `linux-arm/cli_linux_arm64.tar.gz`: only test:docker's image on an arm64 host (the Workspace image is amd64). */
    sha512Arm64:
      "e4c21ab9f2d4e201f987eac13a57a984874d5ac5baea8f8aed7a976bd218f1a691c6cb6ac67aa9316f1653c4da83bc1df2d44748d00b4748cfe507ee5f0c7f4a",
  },
} as const;
