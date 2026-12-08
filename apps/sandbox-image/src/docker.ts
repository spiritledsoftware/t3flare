// Container Docker (#332, ADR-0052): the rootful Docker Engine in a Workspace's Container that agents and tools use to
// build images and run Docker workloads, activated on first use via socket activation on `/var/run/docker.sock` (with
// thin PATH shims for Builder fallback). No Node imports, so the agents Worker can import it.

/**
 * The directory prepended to the image's PATH beside `DESKTOP_BIN` (ahead of mise shims): holds `container-docker` and
 * the thin `docker` / `docker-compose` shims.
 */
export const DOCKER_BIN = "/opt/t3flare/docker/bin";

/**
 * Where Container Docker keeps its lock, activator pid file, and daemon log: on `/run` (tmpfs), never captured by a
 * Base snapshot.
 */
export const DOCKER_STATE_DIR = "/run/container-docker";

/** The Unix domain socket owned by `t3flare-docker-activate` in Workspace Containers (or `dockerd` in the Builder). */
export const DOCKER_SOCKET = "/var/run/docker.sock";

/** `dockerd`'s pid file, checked against `/proc/<pid>/comm` so stale pid files from crashes or snapshots are ignored. */
export const DOCKER_PIDFILE = "/var/run/docker.pid";

/** Matches Cloudflare Containers' `cfeth0` MTU (1420) so large TLS handshakes and image pulls never stall on PMTUD. */
export const DOCKER_MTU = 1420;

/** Primary key fingerprint of Docker's official Ubuntu APT signing key (`https://download.docker.com/linux/ubuntu/gpg`). */
export const DOCKER_APT_GPG_FINGERPRINT = "9DC858229FC7DD38854AE2D88D81803C0EBFCD88";
