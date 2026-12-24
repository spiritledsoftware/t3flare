# Container Docker

Every Workspace's Container has **Container Docker**: full rootful Docker Engine (`docker`, `docker buildx`,
`docker compose`, and the `/var/run/docker.sock` API for Testcontainers and Docker SDKs) baked into the Workspace image
([ADR-0052](adr/0052-container-docker-is-rootful-docker-ce-in-the-image-started-on-first-use.md)). There is no setting:
nothing of `dockerd` runs until something uses it.

## Starting it

Nothing starts `dockerd` when the Container boots (`0 MiB` of daemon RAM while idle). A lightweight socket activator
(`t3flare-docker-activate`) holds `/var/run/docker.sock` open under the Container's supervisor and wakes
`dockerd -H fd://` transparently on the first connection — whether from `docker`, `docker compose`, Testcontainers,
`dockerode`, `bollard`, `docker-py`, or a raw Unix-socket client, including inside `mise activate` shells.

You can also inspect or control it directly:

- `container-docker ensure` — wakes `dockerd` and waits until `/_ping` answers (silent on success; prints diagnostics
  to stderr on error).
- `container-docker status` — reports whether `dockerd` is running (`exit 0`) or stopped / socket-armed (`exit 3`)
  without dialing the socket or waking the daemon.
- `container-docker stop` — stops `dockerd` cleanly without stopping the socket activator, so the next connection
  transparently wakes it again.

If `earlyoom` kills `dockerd` during an out-of-memory build, the socket activator keeps `/var/run/docker.sock` intact
and re-arms automatically for the next command.

## Bind mounts and file ownership

`computerd` mounts `/workspace` with FUSE `allow_other`, so both root and non-root Docker workloads (`--user 1000:1000`,
Postgres, etc.) can bind-mount `/workspace/repo` and `/w/<id>` and have writes sync back to the Workspace. Files in
`/workspace` are owned by `root:root` (`0:0`), so non-root Docker workloads that write into a bind-mounted directory need
standard Linux directory permissions (such as `chmod`) just as on any Linux host.

## Previewing Docker services

A Docker workload published on all interfaces (`-p 0.0.0.0:<port>:<port>`) is reachable through **Container preview**
at `http://<port>.t3flare.internal/` (subject to **Container preview ports** in the Settings page's Environment
section). Publishing only on loopback (`-p 127.0.0.1:<port>:<port>`) stays Container-local and is not reachable from a
preview tab.

## Ephemeral storage, idle stop, and Base snapshot pre-warming

Container Docker's processes are not input, so the Container stops on its usual **Idle time** schedule and takes
`/var/lib/docker` (pulled images, build cache, volumes, and running Docker workloads) with it.

To avoid re-pulling common base images on every Container start, pull them in **Image setup** (for example
`docker pull postgres:16-alpine` or `docker pull alpine:3.20`). The **Builder** starts `dockerd` on demand via the
`docker` shim and runs `container-docker stop` after **Image setup** finishes so `/var/lib/docker` flushes cleanly into
your **Base snapshot**. Keep pre-warmed image layers within Cloudflare's **20 GB** Container snapshot limit (delta over
the Workspace image), which applies even on Container sizes with more than 20 GB of disk (`cpu-6` at 32 GB, `cpu-8` at
40 GB).

## Aborted commands

Cancelling a running tool call signals the `docker` CLI client (which cancels foreground `docker build` and
`docker compose up`). Detached workloads (`docker run -d`) run under `dockerd`'s own session and keep running until
you stop them or the Container stops on **Idle time**.

## Container size and disk

`dockerd` + `containerd` take about 133 MiB of RSS once started; image layers and BuildKit caches live on the
Container's ephemeral disk under `/var/lib/docker`. `standard-1` (½ vCPU, 4 GiB RAM, 8 GB disk) is tight for multi-GB
images and builds. Use `standard-3` (the default: 2 vCPU, 8 GiB RAM, 16 GB disk), `standard-4` (4 vCPU, 12 GiB RAM,
20 GB disk), `cpu-6` (6 vCPU, 18 GiB RAM, 32 GB disk), or `cpu-8` (8 vCPU, 24 GiB RAM, 40 GB disk) under
**Container size** in the Settings page's Environment section for heavier Docker builds and Testcontainers suites.
