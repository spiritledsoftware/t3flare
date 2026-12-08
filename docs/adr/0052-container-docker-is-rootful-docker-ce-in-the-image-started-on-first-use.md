# Container Docker is rootful Docker CE in the image, started on first use

Status: accepted (Owner decisions, 2026-12-08; #332). Refines
[ADR-0049](0049-settings-follow-local-parity-and-guardrails-are-opt-in.md) and follows
[ADR-0050](0050-the-container-desktop-is-x11-in-the-image-driven-by-agent-desktop-and-watched-as-a-container-preview.md).

Agents and Owners need `docker`, `docker build`, `docker compose`, and Testcontainers in a Workspace's Container to
build container images and run local services (Postgres, Redis, etc.) during development and testing, matching stock
local development. Live verification on Cloudflare Containers (`6.18.66-cloudflare-microvm-2026.12.2`, `standard-3`)
confirmed dedicated Firecracker microVMs with `Seccomp: 0`, `NoNewPrivs: 0`, `CAP_SYS_ADMIN`, `CAP_NET_ADMIN`,
`CAP_NET_RAW`, `CAP_MKNOD`, `/dev/fuse`, `/dev/net/tun`, `overlay`, writable cgroup v2 (`cgroup.subtree_control`),
`cfeth0` at MTU `1420`, and `/proc` mounted `rw` with full `iptables` NAT and `ip_forward` support.

We chose:

1. **Baked into the Workspace image, started on first use, never an Environment setting.** It gives agents no reach
   that bash does not already give them, so Local parity (ADR-0049) gives it to every Owner without a toggle
   (mirroring Container desktop in ADR-0050). Its only standing cost when unused is ~98 MiB compressed (~355 MiB
   unpacked) of Workspace image size and `0 MiB` of `dockerd` RAM.
2. **Rootful Docker CE with `iptables`, `ip-forward`, `cgroupfs`, and MTU `1420`.** Installed GPG-verified from
   Docker's official Ubuntu 26.04 (`resolute`) APT repository (`docker-ce`, `docker-ce-cli`, `containerd.io`,
   `docker-buildx-plugin`, `docker-compose-plugin`, plus `iptables`). `/etc/docker/daemon.json` sets
   `native.cgroupdriver=cgroupfs`, MTU `1420` on both `docker0` and user-defined Compose bridges (matching `cfeth0` so
   TLS handshakes and pulls never stall on PMTUD), and `json-file` log rotation (`10m` × 3), while omitting
   `"storage-driver"` (auto-selecting `overlay2`) and `"hosts"` (so `-H fd://` and `--host=` work without conflict).
   Unlike setups that disable `iptables` and `ip-forward`, stock NAT networking works on Cloudflare Containers so
   default-bridge egress, `docker build` without `--network=host`, and Compose DNS (`127.0.0.11`) all work out of the
   box. Cgroup v2 subtree delegation is prepared lazily on first `dockerd` start (moving existing PIDs into `<cg>/init`),
   and `USAGE_SCRIPT` strips trailing `/init` so `container-idle-stop` keeps accurate `memoryPeakBytes` and
   `cpuUsageUsec`.
3. **Socket activation via `t3flare-docker-activate` under `supervise`, plus thin PATH shims for Builder fallback.** A
   small POSIX C binary (`t3flare-docker-activate`) owns `/var/run/docker.sock` under `t3flare-supervise` and wakes
   `container-docker _exec-activated` (`exec dockerd -H fd://`) on the first connection using `sd_listen_fds` (FD 3,
   `LISTEN_PID`, `LISTEN_FDS=1`, `LISTEN_FDNAMES=docker.socket`), scrubbing `T3FLARE_EXEC` and running in its own
   session. Direct socket callers (Testcontainers, Docker SDKs, and `mise activate` shells) work transparently with
   `0 MiB` `dockerd` RAM until first use, and the socket survives both `container-docker stop` and `earlyoom`
   `SIGKILL` (with crash-loop client draining and `1s`/`2s`/`4s` backoff). `t3flare-memory-guard` protects
   `t3flare-docker-activate` (`t3flare-docker-`) while leaving `dockerd`/`containerd` killable so OOMing builds never
   stall `computerd`. Thin `docker` and `docker-compose` shims on `PATH` ahead of mise shims pass straight through with
   zero forks when the socket activator is live, and call `container-docker ensure` in the Builder (where `supervise`
   does not run).
4. **FUSE `allow_other` for non-root bind mounts.** `computerd` mounts `/workspace` without `allow_other` by default,
   which causes non-root Docker workloads (`--user 1000:1000`, Postgres UID 70, etc.) to fail with `Permission denied`
   on bind mounts of `/workspace` and `/w/<id>`. Enabling `user_allow_other` in `/etc/fuse.conf` and setting
   `ENV COMPUTERD_FUSE_EXTRA_OPTS=allow_other` lets root and non-root workloads share the synced Workspace files while
   keeping `FUSE_MOUNT=auto` fallback intact.
5. **Never holds the Container; Image setup may pre-warm a Base snapshot.** Container Docker's processes are not
   input (ADR-0050 §5), so the Container stops on its usual **Idle time** schedule and wipes `/var/lib/docker` (while
   Owner input in a **Container preview** of a published Docker port uses ADR-0050 §6's existing preview holds). In
   the **Builder**, `RUN_SCRIPT` captures `Image setup`'s exit code and runs `container-docker stop || true` before
   writing `${BUILDER_EXIT}`, flushing `/var/lib/docker` cleanly before `snapshotContainer()` so Owners can pre-warm
   base images into their **Base snapshot**.
6. **Zero agent prompt changes, zero MCP tools, zero bundled skills.** Agents discover and run `docker` and
   `docker compose` through their own bash as on the Owner's machine; `container-docker` is listed in
   `CONTAINER_PROGRAMS` beside `container-desktop`.
7. **Known security and process residuals.**
   - **Credentials (ADR-0016, ADR-0051):** Sealed Model endpoint API keys, Subscription tokens, and the Environment
     token never enter the Container. Model relay and MCP relay require live per-process Handles / Tool handles that
     `t3flare-docker-activate` and `container-docker` scrub before starting `dockerd`.
     `http://computer.internal/t3flare/git-credential` (the Workspace's Container token) stays at bash parity with no
     fragile `DOCKER-USER` IP drop, and `leakscan` continues to guard `/workspace` sync.
   - **Aborted commands:** `KILL_SCRIPT` (`T3FLARE_EXEC`) stays unchanged. Aborting a command signals the `docker` CLI
     client (cancelling foreground `docker build` / `docker compose up`), while detached `docker run -d` workloads
     linger until stopped or destroyed on **Idle time**.

## Considered Options

- **Pure-bash lazy PATH shim only (no socket activation):** Simpler (zero C binary, zero standing process under
  `supervise`), matching `container-desktop`, but breaks Testcontainers and direct `/var/run/docker.sock` SDK callers
  (`bollard`, `dockerode`, `docker-py`) unless `docker` or `container-docker ensure` ran first.
- **Eager `dockerd` startup in `supervise`:** Solves direct socket callers without socket activation, but burns
  ~133 MiB of idle RSS on every Container even when Docker is never used, working against `docs/cost.md`'s 2 GiB
  right-sizing path.
- **Disabled `iptables` / `ip-forward`:** Breaks default-bridge outbound internet egress and `docker build` without
  `--network=host`, unnecessarily crippling Local parity when Cloudflare Containers mounts `/proc` `rw` with full
  `iptables` NAT support.
- **Rootless Docker, Podman, or BuildKit-only:** Adds `slirp4netns`/UID-mapping overhead and Docker SDK
  incompatibilities for zero security benefit inside a single-tenant root Firecracker microVM.
- **An Environment setting toggle or Image setup recipe:** Violates ADR-0049 (a guardrail with nothing to guard) and
  cannot set `ENV COMPUTERD_FUSE_EXTRA_OPTS=allow_other` for `computerd`.
