# t3flare's Container image (step 2a; ADR-0015: one image for Durable agents and, later, CLI agents).
#
# The Workspace Container's image: Ubuntu 26.04 LTS with fuse3, the everyday command-line tools, a C toolchain,
# computerd under its supervisor with a memory guard, and mise with its installs of the base mise.toml's Toolchains.
# Every program a project uses is a mise Toolchain; the image's installs are only found by mise for a Workspace that
# asks for those versions. The image is glibc-based because computerd is a glibc Node SEA, and linux/amd64 because
# that is what Cloudflare Containers run.

# Keep in step with the version of @cloudflare/computer the Workspace DO runs (apps/environment/test/cliManifest.test.ts
# fails when they differ): the Workspace and computerd speak a sync protocol that is not stable across releases.
ARG COMPUTERD_VERSION=0.11.2
# On a mise bump, run apps/environment/test/docker/mise.docker.test.ts (the nightly test:docker does): the Global mise
# config leans on its layering, its token sources and how it reads an empty variable, which move between versions.
ARG MISE_VERSION=v2026.12.21
ARG MISE_SHA256=43f7f3f2176f0cbf5ff69345604c86d55d6dacf062a73c5a4805b952afe406c0
# The CLI agents (step 4a; apps/sandbox-image/src/clis.ts holds the same values, apps/environment/test/cliManifest.test.ts keeps them equal).
ARG CODEX_VERSION=0.167.2
ARG CODEX_SHA256=8246e846c550ea21197fcc4067bc270dca895e94ea42ed6a282e6f4e0125b15f
# Step 4b: OpenCode's release binary (one per platform; npm's package installs the musl build beside it, M0 P7).
ARG OPENCODE_VERSION=2.6.7
ARG OPENCODE_SHA256=528ca8f31e1260ac12e3a1898227637fec5254fd0286f0b56dbe740b8ba87217
# SPI-1460 (ADR-0051): Google Antigravity CLI (`agy`) linux-x64 release binary, verified by SHA-512.
ARG ANTIGRAVITY_VERSION=1.6.4
ARG ANTIGRAVITY_BUILD=4620199824064512
ARG ANTIGRAVITY_SHA512=ec5844c3130cd78b9ccdb10ec9bf6f6ec960933b4cc3efe7c23c6a80b4635591d2a4b3cc9d8e25c5afe0b60adddca3452cbea67112bade42f09240ad5e1d3272
# The Container desktop (SPI-1447, ADR-0050): agent-desktop's release binary and noVNC's page
# (apps/sandbox-image/src/desktop.ts holds the same values, apps/agents/test/containerDesktopScript.test.ts keeps them
# equal).
ARG AGENT_DESKTOP_VERSION=1.4.1
ARG AGENT_DESKTOP_SHA256=c23fe4e4bcc59dc3775482a623c73c7984c62b2f8dd0ffdec0a92e6bebff6605
ARG NOVNC_VERSION=1.7.0
ARG NOVNC_SHA256=b1003a11b6e6e8d8f7f5e5586daae7f8ca651d8aee0aa155ff9ac841c48f52c6
# Container Docker (#332, ADR-0052): Docker's official Ubuntu APT signing key fingerprint
# (apps/sandbox-image/src/docker.ts holds the same value).
ARG DOCKER_APT_GPG_FINGERPRINT=9DC858229FC7DD38854AE2D88D81803C0EBFCD88

# Every base image is pinned by digest as well as by tag, so a rebuild cannot move to another computerd build or Ubuntu
# point release. Refresh a digest together with its tag: computerd's is the manifest of
# `ghcr.io/cloudflare/computer-computerd-linux-x64:<COMPUTERD_VERSION>`, Ubuntu's the index of `ubuntu:26.04`.

# A single layer over scratch whose only content is the computerd binary at /usr/local/bin/computerd.
FROM --platform=linux/amd64 ghcr.io/cloudflare/computer-computerd-linux-x64:${COMPUTERD_VERSION}@sha256:783f3760367d25ca1555f88e8409d89d9f224737afcda3caa0af3ad0f20524ae AS computerd

# mise is fetched and checked against its digest in a stage of its own, so the final image holds only the binary.
FROM --platform=$BUILDPLATFORM ubuntu:26.04@sha256:6a06111c3b0a8600feadb270aec771dc239bf407b25625f93f44ab00e11f4d3c AS mise
ARG MISE_VERSION
ARG MISE_SHA256
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && curl -fsSL -o /mise https://github.com/jdx/mise/releases/download/${MISE_VERSION}/mise-${MISE_VERSION}-linux-x64 \
 && echo "${MISE_SHA256}  /mise" | sha256sum -c - \
 && chmod 755 /mise

# Codex, the same way: the release's static binary, checked against its digest, in a stage of its own.
FROM --platform=$BUILDPLATFORM ubuntu:26.04@sha256:6a06111c3b0a8600feadb270aec771dc239bf407b25625f93f44ab00e11f4d3c AS codex
ARG CODEX_VERSION
ARG CODEX_SHA256
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && curl -fsSL -o /codex.tgz https://github.com/openai/codex/releases/download/rust-v${CODEX_VERSION}/codex-x86_64-unknown-linux-musl.tar.gz \
 && echo "${CODEX_SHA256}  /codex.tgz" | sha256sum -c - \
 && tar -xzf /codex.tgz -C / \
 && mv /codex-x86_64-unknown-linux-musl /codex \
 && chmod 755 /codex

# OpenCode (step 4b), the same way: the release's binary, checked against its digest.
FROM --platform=$BUILDPLATFORM ubuntu:26.04@sha256:6a06111c3b0a8600feadb270aec771dc239bf407b25625f93f44ab00e11f4d3c AS opencode
ARG OPENCODE_VERSION
ARG OPENCODE_SHA256
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && curl -fsSL -o /opencode.tgz https://github.com/anomalyco/opencode/releases/download/v${OPENCODE_VERSION}/opencode-linux-x64.tar.gz \
 && echo "${OPENCODE_SHA256}  /opencode.tgz" | sha256sum -c - \
 && mkdir /out && tar -xzf /opencode.tgz -C /out \
 && mv /out/opencode /opencode \
 && chmod 755 /opencode

# Antigravity (SPI-1460, ADR-0051), the same way: Google's release binary, checked against its SHA-512 digest.
FROM --platform=$BUILDPLATFORM ubuntu:26.04@sha256:6a06111c3b0a8600feadb270aec771dc239bf407b25625f93f44ab00e11f4d3c AS antigravity
ARG ANTIGRAVITY_VERSION
ARG ANTIGRAVITY_BUILD
ARG ANTIGRAVITY_SHA512
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && curl -fsSL -o /antigravity.tgz https://storage.googleapis.com/antigravity-public/antigravity-cli/${ANTIGRAVITY_VERSION}-${ANTIGRAVITY_BUILD}/linux-x64/cli_linux_x64.tar.gz \
 && echo "${ANTIGRAVITY_SHA512}  /antigravity.tgz" | sha512sum -c - \
 && mkdir /out && tar -xzf /antigravity.tgz -C /out \
 && mv /out/antigravity /antigravity \
 && chmod 755 /antigravity

# The Container desktop's two downloads, the same way: agent-desktop's release (the binary and the clipboard helper it
# looks for beside itself), and noVNC's tagged source, of which only the page and its scripts are kept. noVNC is not
# Ubuntu's package, which would bring an apt Node beside the image's.
FROM --platform=$BUILDPLATFORM ubuntu:26.04@sha256:6a06111c3b0a8600feadb270aec771dc239bf407b25625f93f44ab00e11f4d3c AS desktop
ARG AGENT_DESKTOP_VERSION
ARG AGENT_DESKTOP_SHA256
ARG NOVNC_VERSION
ARG NOVNC_SHA256
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && curl -fsSL -o /agent-desktop.tgz https://github.com/vercel-labs/agent-desktop/releases/download/v${AGENT_DESKTOP_VERSION}/agent-desktop-v${AGENT_DESKTOP_VERSION}-x86_64-unknown-linux-gnu.tar.gz \
 && echo "${AGENT_DESKTOP_SHA256}  /agent-desktop.tgz" | sha256sum -c - \
 && mkdir /agent-desktop && tar -xzf /agent-desktop.tgz -C /agent-desktop \
 && test -x /agent-desktop/agent-desktop && test -x /agent-desktop/agent-desktop-linux-clipboard-owner \
 && curl -fsSL -o /novnc.tgz https://github.com/novnc/noVNC/archive/refs/tags/v${NOVNC_VERSION}.tar.gz \
 && echo "${NOVNC_SHA256}  /novnc.tgz" | sha256sum -c - \
 && mkdir /novnc && tar -xzf /novnc.tgz -C /novnc --strip-components=1 \
      noVNC-${NOVNC_VERSION}/app noVNC-${NOVNC_VERSION}/core noVNC-${NOVNC_VERSION}/vendor \
      noVNC-${NOVNC_VERSION}/vnc.html noVNC-${NOVNC_VERSION}/defaults.json noVNC-${NOVNC_VERSION}/mandatory.json \
      noVNC-${NOVNC_VERSION}/package.json noVNC-${NOVNC_VERSION}/LICENSE.txt

# Container C helpers (Docker's socket activator #332/ADR-0052, entrypoint supervisor `t3flare-supervise`,
# skills read-only mount helper `t3flare-lock-skills`, and mise shim recursion guard `t3flare-mise-shim`),
# compiled in a stage of their own so the final image holds only the stripped binaries.
FROM --platform=linux/amd64 ubuntu:26.04@sha256:6a06111c3b0a8600feadb270aec771dc239bf407b25625f93f44ab00e11f4d3c AS docker-activate
COPY t3flare-docker-activate.c /src/t3flare-docker-activate.c
COPY t3flare-supervise.c /src/t3flare-supervise.c
COPY t3flare-lock-skills.c /src/t3flare-lock-skills.c
COPY t3flare-mise-shim.c /src/t3flare-mise-shim.c
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends gcc libc6-dev \
 && gcc -O2 -Wall -Wextra -Werror -o /t3flare-docker-activate /src/t3flare-docker-activate.c \
 && gcc -O2 -Wall -Wextra -Werror -o /t3flare-supervise /src/t3flare-supervise.c \
 && gcc -O2 -Wall -Wextra -Werror -o /t3flare-lock-skills /src/t3flare-lock-skills.c \
 && gcc -O2 -Wall -Wextra -Werror -o /t3flare-mise-shim /src/t3flare-mise-shim.c \
 && strip /t3flare-docker-activate /t3flare-supervise /t3flare-lock-skills /t3flare-mise-shim \
 && chmod 755 /t3flare-docker-activate /t3flare-supervise /t3flare-lock-skills /t3flare-mise-shim

FROM --platform=linux/amd64 ubuntu:26.04@sha256:6a06111c3b0a8600feadb270aec771dc239bf407b25625f93f44ab00e11f4d3c AS workspace

# The everyday tools agents and scripts expect (some from exe.dev's exeuntu list), build-essential and the
# headers native npm and pip packages build against, and earlyoom, the memory guard
# the supervisor runs. Versioned Toolchains
# (Node, pnpm, Bun, Python, git, gh) are mise's, never apt's: mise's shims come first on PATH anyway, so a git an apt
# package pulled in would not shadow mise's. fd's binary is fdfind here; it gets its own name too.
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      fuse3 ca-certificates \
      curl wget jq ripgrep fd-find unzip zip xz-utils \
      procps psmisc lsof iproute2 dnsutils netcat-openbsd \
      less file tree openssh-client gnupg sudo sqlite3 tzdata \
      rsync socat net-tools iputils-ping bubblewrap locales time \
      build-essential pkg-config libssl-dev zlib1g-dev libffi-dev \
      earlyoom \
 && ln -s /usr/bin/fdfind /usr/local/bin/fd \
 && sed -i 's/^# *en_US.UTF-8 UTF-8/en_US.UTF-8 UTF-8/' /etc/locale.gen && locale-gen \
 && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/* /usr/share/doc/* /usr/share/man/* /usr/share/info/*

# The real pinned mise binary stays at `/usr/local/bin/mise`; the recursion guard sits ahead of shims on PATH at
# `/opt/t3flare/mise/bin/mise` (following `/opt/t3flare/docker/bin` and `/opt/t3flare/desktop/bin`). Because
# `/opt/t3flare/mise/bin` precedes shims and `/usr/local/bin`, both system shims and any future `mise reshim` keep
# targeting `/opt/t3flare/mise/bin/mise` even if an Owner's Image setup overwrites `/usr/local/bin/mise`.
COPY --from=mise --chown=0:0 /mise /usr/local/bin/mise
COPY --from=docker-activate --chown=0:0 /t3flare-mise-shim /opt/t3flare/mise/bin/mise

# The base mise.toml's Toolchains (`mise.toml`, which commands read as mise's system config), installed into mise's
# system directory, /usr/local/share/mise/installs, where mise looks for a version a config asks for before it
# downloads one. Its lockfile is made here too, next to it, since `mise lock` downloads aqua and Python artifacts to
# checksum them. A Workspace asking for other versions installs them under /root.
# Strip debug info from the image's Node binary (-32 MB) in the same layer so the unstripped binary never lands in
# the final image.
COPY mise.toml /usr/local/share/t3flare/mise.toml
RUN cd /usr/local/share/t3flare \
 && export PATH="/opt/t3flare/mise/bin:$PATH" \
 && export MISE_GLOBAL_CONFIG_FILE=/usr/local/share/t3flare/mise.toml MISE_TRUSTED_CONFIG_PATHS=/usr/local/share/t3flare \
 && mise install --system \
 && mise lock --global --platform linux-x64 \
 && mise reshim --system \
 && for s in /usr/local/share/mise/shims/*; do \
      [ -L "$s" ] || continue; \
      t="$(readlink "$s")"; \
      case "$t" in /usr/local/bin/mise|mise) ln -sfn /opt/t3flare/mise/bin/mise "$s" ;; esac; \
    done \
 && test "$(readlink /usr/local/share/mise/shims/git)" = /opt/t3flare/mise/bin/mise \
 && (cd / \
     && PATH="/opt/t3flare/mise/bin:/usr/local/share/mise/shims:/usr/local/bin:/usr/bin:/bin" \
        MISE_SYSTEM_CONFIG_FILE=/usr/local/share/t3flare/mise.toml \
        MISE_GLOBAL_CONFIG_FILE=/nonexistent \
        MISE_TRUSTED_CONFIG_PATHS=/usr/local/share/t3flare \
        git --version | grep -q '^git version ' \
     && PATH="/opt/t3flare/mise/bin:/usr/local/share/mise/shims:/usr/local/bin:/usr/bin:/bin" \
        MISE_SYSTEM_CONFIG_FILE=/usr/local/share/t3flare/mise.toml \
        MISE_GLOBAL_CONFIG_FILE=/nonexistent \
        MISE_TRUSTED_CONFIG_PATHS=/usr/local/share/t3flare \
        gh --version | grep -q '^gh version ') \
 && for n in /usr/local/share/mise/installs/node/*/bin/node; do [ -f "$n" ] && [ ! -L "$n" ] && strip --strip-unneeded "$n"; done \
 && rm -rf /root/.cache /root/.local /tmp/*

# SPI-992 (review M5): the system gitconfig of every git the image installs (conda git reads $PREFIX/etc/gitconfig, not
# /etc) and /etc/gitconfig: the credential helper, which gives the Workspace's one-repo token for https://github.com
# only (no push gateway since the back-to-stock cut, owner 2026-11-12). Nothing is written per Container start; each
# git here must read it back, or the build fails.
COPY gitconfig /usr/local/share/t3flare/gitconfig
RUN set -e; found=0; \
 for git in /usr/local/share/mise/installs/*/*/bin/git; do \
   [ -x "$git" ] || continue; \
   prefix="$(cd "$("$git" --exec-path)/../.." && pwd)"; \
   mkdir -p "$prefix/etc" && cp /usr/local/share/t3flare/gitconfig "$prefix/etc/gitconfig"; \
   "$git" config --system --get credential.helper | grep -q t3flare/git-credential; \
   found=1; \
 done; \
 test "$found" = 1; \
 cp /usr/local/share/t3flare/gitconfig /etc/gitconfig

# The CLI agents (step 4a, plan §6), at fixed paths the CLI profiles name absolutely, after the mise layer so a CLI bump
# rebuilds only this: Codex's checked binary, pi from a committed lock with the image's Node (`npm ci`, no scripts), and
# pi's handle command on the model relay (SPI-1170). Not mise: a project's toolchains must never shadow them.
COPY --from=codex --chown=0:0 /codex /opt/t3flare/bin/codex
COPY cli/package.json cli/package-lock.json /opt/t3flare/pi/
RUN cd /opt/t3flare/pi \
 && PATH=/usr/local/share/mise/installs/node/26.13.0/bin:$PATH npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
 && rm -rf /root/.npm
COPY --chmod=755 t3flare-pi /opt/t3flare/bin/pi
COPY --chmod=755 t3flare-pi-handle /opt/t3flare/bin/t3flare-pi-handle

# Step 4b, plan §6: Claude Code over ACP (claude-agent-acp and the Claude Agent SDK, whose platform package holds the
# claude binary) from its own committed lock, and OpenCode's checked binary, each in its own layers so a bump rebuilds
# one; their launchers (which install the managed settings and the system configuration) and OpenCode's key plugin.
COPY claude/package.json claude/package-lock.json /opt/t3flare/claude/
RUN cd /opt/t3flare/claude \
 && PATH=/usr/local/share/mise/installs/node/26.13.0/bin:$PATH npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
 && rm -rf /root/.npm \
 && test -x node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude
COPY --from=opencode --chown=0:0 /opencode /opt/t3flare/opencode/opencode
COPY --chmod=755 t3flare-claude-agent-acp /opt/t3flare/bin/claude-agent-acp
COPY --chmod=755 t3flare-claude-handle /opt/t3flare/bin/t3flare-claude-handle
COPY --chmod=755 t3flare-claude-policy /opt/t3flare/bin/t3flare-claude-policy
COPY claude-handle-unset.cjs /opt/t3flare/share/claude-handle-unset.cjs
COPY --chmod=755 t3flare-opencode /opt/t3flare/bin/opencode
COPY opencode-key-plugin /opt/t3flare/share/opencode-key-plugin

# Antigravity over ACP (SPI-1460, ADR-0051), in its own layer so a pin bump rebuilds only this: Google's checked
# binary, its launcher wrapper, and the Container-local browser helper (`xdg-open` shim off default PATH for Auth runner
# `oauth-business` URL capture; M0 confirmed agy 1.5.19 invokes `xdg-open`, ignoring $BROWSER).
COPY --from=antigravity --chown=0:0 /antigravity /opt/t3flare/antigravity/antigravity
COPY --chmod=755 t3flare-antigravity /opt/t3flare/bin/antigravity
COPY --chmod=755 t3flare-antigravity-browser /opt/t3flare/bin/t3flare-antigravity-browser
RUN mkdir -p /opt/t3flare/antigravity/browser \
 && ln -s /opt/t3flare/bin/t3flare-antigravity-browser /opt/t3flare/antigravity/browser/xdg-open

# The Container desktop (SPI-1447, ADR-0050), after the CLI layers so a pin bump rebuilds only this: an X11 display on
# Xvfb with openbox, a D-Bus session bus with the AT-SPI bus agent-desktop reads, x11vnc and websockify for noVNC's page,
# and fonts. Nothing starts it with the Container: `container-desktop ensure` does, or the `agent-desktop` shim's first
# run. The shim and container-desktop stand in a directory of their own, first on PATH (below).
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      xvfb x11-utils openbox dbus dbus-x11 at-spi2-core libatk-bridge2.0-0t64 x11vnc websockify \
      fonts-dejavu-core fonts-liberation2 \
 && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/* /usr/share/doc/* /usr/share/man/* /usr/share/info/*
COPY --from=desktop --chown=0:0 /agent-desktop /opt/t3flare/agent-desktop
COPY --from=desktop --chown=0:0 /novnc /opt/t3flare/novnc
COPY --chmod=755 container-desktop agent-desktop /opt/t3flare/desktop/bin/

# Container Docker (#332, ADR-0052), in its own layer after the Container desktop: GPG-verified rootful Docker CE from
# Docker's official Ubuntu 26.04 (resolute) APT repository, iptables for default-bridge NAT/Compose networking, daemon
# config matching Cloudflare Containers' 1420 MTU and cgroupfs, user_allow_other in /etc/fuse.conf so non-root Docker
# workloads can bind-mount computerd's FUSE /workspace, the socket activator, and the Builder-fallback PATH shims.
ARG DOCKER_APT_GPG_FINGERPRINT
RUN install -m 0755 -d /etc/apt/keyrings /etc/docker \
 && curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /tmp/docker.asc \
 && fprs="$(gpg --batch --with-colons --show-keys /tmp/docker.asc \
      | awk -F: '/^pub:/ {pub=1; next} pub && /^fpr:/ {print $10; pub=0}')" \
 && test "$fprs" = "${DOCKER_APT_GPG_FINGERPRINT}" \
 && gpg --batch --dearmor -o /etc/apt/keyrings/docker.gpg /tmp/docker.asc \
 && chmod a+r /etc/apt/keyrings/docker.gpg \
 && rm -f /tmp/docker.asc \
 && echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu resolute stable" \
      > /etc/apt/sources.list.d/docker.list \
 && apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      iptables docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin \
 && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/* /usr/share/doc/* /usr/share/man/* /usr/share/info/* \
 && sed -i 's/^# *user_allow_other/user_allow_other/' /etc/fuse.conf \
 && grep -qx 'user_allow_other' /etc/fuse.conf
COPY --from=docker-activate --chown=0:0 /t3flare-docker-activate /usr/local/bin/t3flare-docker-activate
COPY daemon.json /etc/docker/daemon.json
COPY --chmod=755 container-docker docker docker-compose /opt/t3flare/docker/bin/

COPY --from=docker-activate --chown=0:0 /t3flare-supervise /usr/local/bin/t3flare-supervise
COPY --from=docker-activate --chown=0:0 /t3flare-lock-skills /usr/local/bin/t3flare-lock-skills

# The memory guard, which the supervisor runs: earlyoom (an apt package above), and a note for the commands that run
# when it stops a process, which the file every command's bash reads first (BASH_ENV) prints when the command ends.
COPY --chmod=755 t3flare-memory-guard /usr/local/bin/t3flare-memory-guard
COPY command.bash /usr/local/share/t3flare/command.bash

# Ubuntu's stock /root/.bashrc goes (ADR-0047 §9): a Terminal sources ~/.bashrc unless the Owner turns that off, so the
# only one there is the Owner's own, from their Image setup or Container setup; without one a Terminal keeps t3flare's
# prompt. No other shell reads it: commands run under BASH_ENV, never interactive.
RUN rm -f /root/.bashrc

# A copy at the directory's earlier path, for one release: a Workspace Container started on the previous image keeps
# running after a deploy (Containers run by Durable Objects take no rollout), so the commands' environment
# (apps/sandbox-image/src/env.ts) names this path until every Container runs this image. Then env.ts moves to
# /usr/local/share/t3flare and the copy goes. A copy, not a link, so mise sees the same paths as before.
RUN cp -a /usr/local/share/t3flare /usr/local/share/cloudpid

# computerd mounts its file system at MOUNT_POINT, so commands see the Workspace's files at /workspace. FUSE_MOUNT=auto
# mounts through /dev/fuse where the platform exposes it (Cloudflare Containers) and falls back to a userspace shim
# where it does not. mise keeps the Toolchains it installs on the Container's own disk, in its default place under
# /root, and its shims put them on PATH, before the shims of the image's own installs. PATH is the one variable
# computerd passes on to a command, so it is the one set here: mise's other settings reach a command in its exec
# environment (`COMMAND_ENV`, apps/sandbox-image/src/env.ts).
# computerd defaults to an in-memory store (`COMPUTERD_DB=memory`): on Cloudflare Containers' virtual disk, SQLite's
# WAL/DDL fsyncs on a fresh file store added ~680 ms to every cold start (`858 ms` vs `172 ms` in-memory). A
# Container restored from a future per-Workspace snapshot overrides `COMPUTERD_DB` at launch when needed.
# The Container Docker (`DOCKER_BIN`) and Container desktop (`DESKTOP_BIN`) directories come before mise's shims, so a
# Toolchain's own `docker` or `agent-desktop` never skips startup; `COMPUTERD_FUSE_EXTRA_OPTS=allow_other` lets non-root
# Docker workloads bind-mount `/workspace` and `/w/<id>` (requires `user_allow_other` in `/etc/fuse.conf` above). The
# desktop's display and session bus are named here for the image's own processes, and reach a command, a Terminal and a
# CLI agent through `COMMAND_ENV`, since computerd passes on only PATH. So do the two switches that make Electron
# (ACCESSIBILITY_ENABLED) and Qt (QT_LINUX_ACCESSIBILITY_ALWAYS_ON) apps show their accessibility trees to
# agent-desktop: without them they do only when a screen reader runs.
# Unpack computerd's bundle.mjs + N-API fuse.node directly from the `computerd` stage via BuildKit mounts so neither
# the duplicate 121 MB Node v22 SEA binary nor the unpack helper enters any layer of the final image. Symlinking the
# image's own stripped Node runtime as `/opt/t3flare/computerd/computerd` shares the kernel page cache with user
# `node` commands, restores `/proc/<pid>/comm` == `computerd` via `process.title`, and eliminates base64 data-URL ESM
# loading + per-boot fuse.node extraction. Both `fuse.node` `process.dlopen` and `GET /health` + `/proc/$pid/comm`
# are verified right here at build time.
RUN --mount=from=computerd,source=/usr/local/bin/computerd,target=/mnt/computerd-sea \
    --mount=type=bind,source=unpack-computerd.mjs,target=/mnt/unpack-computerd.mjs \
    mkdir -p /var/lib/computerd /tmp/cd-check \
 && bash -c ' \
      set -euo pipefail; \
      NODE_BIN=""; \
      for p in /usr/local/share/mise/installs/node/*/bin/node; do NODE_BIN="$(readlink -f "$p")"; break; done; \
      test -x "$NODE_BIN"; \
      "$NODE_BIN" /mnt/unpack-computerd.mjs /mnt/computerd-sea /opt/t3flare/computerd; \
      "$NODE_BIN" -e '\''const m={exports:{}}; process.dlopen(m, "/opt/t3flare/computerd/fuse.node"); if (Object.keys(m.exports).length === 0) process.exit(1);'\''; \
      ln -sf "$NODE_BIN" /opt/t3flare/computerd/computerd; \
      printf "#!/bin/sh\nexec /opt/t3flare/computerd/computerd /opt/t3flare/computerd/bundle.mjs \"\$@\"\n" > /usr/local/bin/computerd; \
      chmod 755 /usr/local/bin/computerd; \
      PORT=18999 MOUNT_POINT=/tmp/cd-check FUSE_MOUNT=none COMPUTERD_DB=memory \
        /opt/t3flare/computerd/computerd /opt/t3flare/computerd/bundle.mjs >/tmp/cd-check.log 2>&1 & \
      pid=$!; \
      ready=0; \
      for i in $(seq 1 400); do \
        if curl -sf -I http://127.0.0.1:18999/health >/dev/null 2>&1; then ready=1; break; fi; \
        sleep 0.05; \
      done; \
      comm="$(cat "/proc/$pid/comm" 2>/dev/null || true)"; \
      kill -TERM "$pid" 2>/dev/null || true; \
      wait "$pid" 2>/dev/null || true; \
      if [ "$ready" != 1 ] || [ "$comm" != "computerd" ]; then \
        echo "unpacked computerd check failed: ready=$ready comm=$comm"; \
        cat /tmp/cd-check.log; \
        exit 1; \
      fi \
    ' \
 && rm -rf /tmp/cd-check /tmp/cd-check.log /tmp/*

ENV PORT=8080 \
    MOUNT_POINT=/workspace \
    FUSE_MOUNT=auto \
    COMPUTERD_FUSE_EXTRA_OPTS=allow_other \
    COMPUTERD_DB=memory \
    DISPLAY=:99 \
    DBUS_SESSION_BUS_ADDRESS=unix:path=/run/container-desktop/bus \
    ACCESSIBILITY_ENABLED=1 \
    QT_LINUX_ACCESSIBILITY_ALWAYS_ON=1 \
    PATH=/opt/t3flare/docker/bin:/opt/t3flare/desktop/bin:/opt/t3flare/mise/bin:/root/.local/share/mise/shims:/usr/local/share/mise/shims:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
EXPOSE 8080

# computerd runs under the C supervisor (`t3flare-supervise`) that launches computerd immediately, starts Container
# Docker's socket activator, defers the memory guard until computerd listens on PORT, and reports unexpected exits.
ENTRYPOINT ["/usr/local/bin/t3flare-supervise"]
