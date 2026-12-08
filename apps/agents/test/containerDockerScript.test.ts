// Container Docker (#332, ADR-0052): proves the socket activator (`t3flare-docker-activate.c`), the `container-docker`
// / `docker` / `docker-compose` shims, `USAGE_SCRIPT` cgroup v2 parent normalization, Builder `RUN_SCRIPT` teardown,
// and Dockerfile / `daemon.json` alignment with `@t3flare/sandbox-image/docker`.
// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

import {
  DOCKER_APT_GPG_FINGERPRINT,
  DOCKER_BIN,
  DOCKER_MTU,
  DOCKER_PIDFILE,
  DOCKER_SOCKET,
  DOCKER_STATE_DIR,
} from "@t3flare/sandbox-image/docker";
import { afterAll, describe, expect, it } from "vitest";

import { runScript } from "../src/workspace/builderScripts.ts";
import { USAGE_SCRIPT } from "../src/workspace/usageScript.ts";

const imageDir = path.resolve(import.meta.dirname, "../../sandbox-image/image");
const has = (command: string) => spawnSync("bash", ["-c", `command -v ${command}`]).status === 0;

const waitFor = async (predicate: () => boolean, timeoutMs = 5_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out after ${timeoutMs}ms`);
};

const waitForExit = (pid: number): Promise<void> =>
  waitFor(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  });

const compileActivator = (destDir: string): string => {
  const bin = path.join(destDir, "t3flare-docker-activate");
  const compile = spawnSync(
    "gcc",
    ["-O2", "-Wall", "-Wextra", "-Werror", "-o", bin, path.join(imageDir, "t3flare-docker-activate.c")],
    { encoding: "utf8" },
  );
  expect(compile.status, compile.stderr).toBe(0);
  return bin;
};

const unixRequest = (
  sockPath: string,
  timeoutMs = 5_000,
): Promise<{ ok: boolean; data: string; error?: string | undefined }> =>
  new Promise((resolve) => {
    const socket = net.createConnection(sockPath);
    let data = "";
    let done = false;
    const finish = (result: { ok: boolean; data: string; error?: string | undefined }) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => finish({ ok: false, data, error: "timeout" }), timeoutMs);
    socket.on("connect", () => socket.write("PING\n"));
    socket.on("data", (chunk) => {
      data += chunk.toString("utf8");
      if (data.includes("\n")) finish({ ok: true, data });
    });
    socket.on("end", () => finish({ ok: data.length > 0, data, error: data.length === 0 ? "eof" : undefined }));
    socket.on("error", (err) => finish({ ok: false, data, error: err.message }));
  });

const activatorDir = has("gcc") ? fs.mkdtempSync(path.join(os.tmpdir(), "t3flare-docker-bin-")) : undefined;
let compiledActivator: string | undefined;
const getActivatorBin = (): string => {
  compiledActivator ??= compileActivator(activatorDir!);
  return compiledActivator;
};

afterAll(() => {
  if (activatorDir) fs.rmSync(activatorDir, { recursive: true, force: true });
});

describe("Container Docker image wiring", () => {
  it("keeps Dockerfile, daemon.json, and scripts aligned with @t3flare/sandbox-image/docker", () => {
    const dockerfile = fs.readFileSync(path.join(imageDir, "Dockerfile"), "utf8");
    const daemonJson = JSON.parse(fs.readFileSync(path.join(imageDir, "daemon.json"), "utf8")) as Record<
      string,
      unknown
    >;
    const ctl = fs.readFileSync(path.join(imageDir, "container-docker"), "utf8");

    expect(/^ARG DOCKER_APT_GPG_FINGERPRINT=(.+)$/m.exec(dockerfile)?.[1]).toBe(DOCKER_APT_GPG_FINGERPRINT);
    expect(dockerfile).toContain(`COPY --chmod=755 container-docker docker docker-compose ${DOCKER_BIN}/`);
    expect(dockerfile).toContain(`PATH=${DOCKER_BIN}:`);
    expect(dockerfile).toContain("COMPUTERD_FUSE_EXTRA_OPTS=allow_other");

    expect(daemonJson["mtu"]).toBe(DOCKER_MTU);
    expect(
      (daemonJson["default-network-opts"] as Record<string, Record<string, string>>)["bridge"]?.[
        "com.docker.network.driver.mtu"
      ],
    ).toBe(String(DOCKER_MTU));
    expect(daemonJson["exec-opts"]).toEqual(["native.cgroupdriver=cgroupfs"]);
    expect(daemonJson).not.toHaveProperty("storage-driver");
    expect(daemonJson).not.toHaveProperty("hosts");

    expect(ctl).toContain(`CONTAINER_DOCKER_STATE:-${DOCKER_STATE_DIR}`);
    expect(ctl).toContain(`CONTAINER_DOCKER_SOCKET:-${DOCKER_SOCKET}`);
    expect(ctl).toContain(`CONTAINER_DOCKER_PIDFILE:-${DOCKER_PIDFILE}`);
  });
});

describe.skipIf(!has("gcc") || !has("python3"))("t3flare-docker-activate socket activation", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t3flare-docker-act-"));
  const sockPath = path.join(root, "docker.sock");
  const actPidFile = path.join(root, "activator.pid");
  const logPath = path.join(root, "dockerd.log");
  const modeFile = path.join(root, "mode");
  const countFile = path.join(root, "launches");
  const infoFile = path.join(root, "child-info.json");
  const sigtermFile = path.join(root, "child-sigterm");
  const stubPath = path.join(root, "stub-daemon");

  let activator: ReturnType<typeof spawn> | undefined;

  afterAll(() => {
    if (activator && activator.exitCode === null) {
      activator.kill("SIGKILL");
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("compiles cleanly with -Wall -Wextra -Werror and proves activation, isolation, re-arm, crash-loop backoff, and shutdown", async () => {
    const bin = getActivatorBin();

    // Stub daemon speaking sd_listen_fds on FD 3.
    const stubSource = `#!/usr/bin/python3
import json, os, signal, socket, sys

mode_file, count_file, info_file, sigterm_file = sys.argv[1:5]
with open(count_file, "a") as f:
    f.write(f"{os.getpid()}\\n")

mode = open(mode_file).read().strip() if os.path.exists(mode_file) else "serve"
if mode == "crash":
    sys.exit(1)

info = {
    "pid": os.getpid(),
    "sid": os.getsid(0),
    "listen_pid": os.environ.get("LISTEN_PID"),
    "listen_fds": os.environ.get("LISTEN_FDS"),
    "listen_fdnames": os.environ.get("LISTEN_FDNAMES"),
    "has_exec_marker": "T3FLARE_EXEC" in os.environ,
}
with open(info_file, "w") as f:
    json.dump(info, f)

srv = socket.fromfd(3, socket.AF_UNIX, socket.SOCK_STREAM)
srv.settimeout(0.2)
stopping = False

def on_term(_signum, _frame):
    global stopping
    stopping = True
    with open(sigterm_file, "a") as f:
        f.write(f"{os.getpid()}\\n")

signal.signal(signal.SIGTERM, on_term)

while not stopping:
    try:
        conn, _ = srv.accept()
    except socket.timeout:
        continue
    except OSError:
        break
    try:
        conn.recv(64)
        conn.sendall(f"OK {os.getpid()}\\n".encode())
    finally:
        conn.close()

srv.close()
sys.exit(0)
`;
    fs.writeFileSync(stubPath, stubSource, { mode: 0o755 });
    fs.writeFileSync(modeFile, "serve");

    activator = spawn(bin, [sockPath, actPidFile, logPath, stubPath, modeFile, countFile, infoFile, sigtermFile], {
      env: { ...process.env, T3FLARE_EXEC: "proc-activator-test" },
      stdio: ["ignore", "pipe", "pipe"],
    });

    await waitFor(() => fs.existsSync(sockPath) && fs.existsSync(actPidFile));

    // Zero daemon before first connect.
    expect(fs.existsSync(countFile)).toBe(false);
    expect(fs.readFileSync(actPidFile, "utf8").trim()).toBe(String(activator.pid));

    // First raw connect wakes the daemon and hands off FD 3 with systemd socket activation env and clean environment.
    const first = await unixRequest(sockPath);
    expect(first.ok, first.error).toBe(true);
    const info1 = JSON.parse(fs.readFileSync(infoFile, "utf8")) as {
      pid: number;
      sid: number;
      listen_pid: string;
      listen_fds: string;
      listen_fdnames: string;
      has_exec_marker: boolean;
    };
    expect(first.data.trim()).toBe(`OK ${info1.pid}`);
    expect(info1.listen_pid).toBe(String(info1.pid));
    expect(info1.listen_fds).toBe("1");
    expect(info1.listen_fdnames).toBe("docker.socket");
    expect(info1.has_exec_marker).toBe(false);
    expect(info1.sid).toBe(info1.pid);
    if (process.platform === "linux") {
      const environ = fs.readFileSync(`/proc/${info1.pid}/environ`, "utf8");
      expect(environ).not.toContain("T3FLARE_EXEC=");
    }

    // Clean SIGTERM of child (exit 0) preserves socket and re-arms immediately.
    process.kill(info1.pid, "SIGTERM");
    await waitForExit(info1.pid);
    expect(fs.existsSync(sockPath)).toBe(true);

    const second = await unixRequest(sockPath);
    expect(second.ok, second.error).toBe(true);
    const info2 = JSON.parse(fs.readFileSync(infoFile, "utf8")) as { pid: number };
    expect(info2.pid).not.toBe(info1.pid);
    expect(second.data.trim()).toBe(`OK ${info2.pid}`);

    // Abrupt SIGKILL (simulating earlyoom) preserves socket and re-arms immediately on first fast kill.
    process.kill(info2.pid, "SIGKILL");
    await waitForExit(info2.pid);
    expect(fs.existsSync(sockPath)).toBe(true);

    const tKillWake = Date.now();
    const third = await unixRequest(sockPath);
    expect(third.ok, third.error).toBe(true);
    expect(Date.now() - tKillWake).toBeLessThan(900);
    const info3 = JSON.parse(fs.readFileSync(infoFile, "utf8")) as { pid: number };
    expect(info3.pid).not.toBe(info2.pid);

    // Stop child cleanly before crash-loop test.
    process.kill(info3.pid, "SIGTERM");
    await waitForExit(info3.pid);

    // Fast startup error (exit 1): drains queued client fast (EOF, no hang), holds ~1s backoff without spin, then recovers.
    fs.writeFileSync(modeFile, "crash");
    const launchesBeforeCrash = fs.readFileSync(countFile, "utf8").trim().split("\n").length;
    const tCrash = Date.now();
    const crashed = await unixRequest(sockPath, 2_000);
    expect(crashed.ok).toBe(false);
    expect(crashed.error).not.toBe("timeout");

    // Immediately switch to healthy mode and connect while activator is sleeping its 1s backoff:
    // recovery must wait for the backoff window (>= 850ms) and launch exactly once more (no CPU spin).
    fs.writeFileSync(modeFile, "serve");
    const recovered = await unixRequest(sockPath, 4_000);
    const recoveryMs = Date.now() - tCrash;
    expect(recovered.ok, recovered.error).toBe(true);
    expect(recoveryMs).toBeGreaterThanOrEqual(850);
    const launchesAfterRecovery = fs.readFileSync(countFile, "utf8").trim().split("\n").length;
    expect(launchesAfterRecovery - launchesBeforeCrash).toBe(2);
    const info4 = JSON.parse(fs.readFileSync(infoFile, "utf8")) as { pid: number };
    expect(recovered.data.trim()).toBe(`OK ${info4.pid}`);

    // Clean shutdown: SIGTERM to activator forwards SIGTERM to child, unlinks socket + pidfile, exits 0.
    const exited = new Promise<number | null>((resolve) => activator!.once("close", resolve));
    activator.kill("SIGTERM");
    const code = await exited;
    expect(code).toBe(0);
    expect(fs.existsSync(sockPath)).toBe(false);
    expect(fs.existsSync(actPidFile)).toBe(false);
    expect(fs.readFileSync(sigtermFile, "utf8")).toContain(String(info4.pid));
  }, 20_000);
});

describe.skipIf(!has("flock") || !has("curl") || !has("python3"))(
  "container-docker, docker, and docker-compose shims",
  () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "t3flare-docker-shims-"));
    const fakeDaemon = path.join(root, "fake-dockerd");

    const daemonSource = `#!/usr/bin/python3
import http.server, json, os, signal, socket, socketserver, sys, time

host = None
pidfile = None
for i, arg in enumerate(sys.argv[1:]):
    if arg.startswith("--host="):
        host = arg.split("=", 1)[1]
    elif arg == "-H" and i + 2 < len(sys.argv):
        host = sys.argv[i + 2]
    elif arg.startswith("--pidfile="):
        pidfile = arg.split("=", 1)[1]

log_dir = os.path.dirname(pidfile)
with open(os.path.join(log_dir, "daemon-launches"), "a") as f:
    f.write(f"{os.getpid()}\\n")
with open(os.path.join(log_dir, "daemon-env.json"), "w") as f:
    json.dump({
        "pid": os.getpid(),
        "sid": os.getsid(0),
        "has_exec_marker": "T3FLARE_EXEC" in os.environ,
    }, f)
with open(pidfile, "w") as f:
    f.write(f"{os.getpid()}\\n")

class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/_ping":
            self.send_response(200)
            self.send_header("Content-Length", "2")
            self.end_headers()
            self.wfile.write(b"OK")
        else:
            self.send_response(404)
            self.end_headers()
    def log_message(self, *_args):
        pass

if host == "fd://":
    srv_sock = socket.fromfd(3, socket.AF_UNIX, socket.SOCK_STREAM)
else:
    sock_path = host.removeprefix("unix://")
    if os.path.exists(sock_path):
        os.unlink(sock_path)
    srv_sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv_sock.bind(sock_path)
    srv_sock.listen(64)

class UnixHTTPServer(socketserver.UnixStreamServer):
    def server_bind(self):
        pass
    def server_activate(self):
        pass

httpd = UnixHTTPServer(None, Handler, bind_and_activate=False)
httpd.socket = srv_sock
httpd.timeout = 0.1

stopping = False
def on_term(_signum, _frame):
    global stopping
    stopping = True

signal.signal(signal.SIGTERM, on_term)
while not stopping:
    httpd.handle_request()
# Simulate dockerd unlinking its pidfile before finishing flush so stop must wait on the captured PID.
try:
    os.unlink(pidfile)
except FileNotFoundError:
    pass
time.sleep(0.25)
httpd.server_close()
sys.exit(0)
`;

    fs.writeFileSync(fakeDaemon, daemonSource, { mode: 0o755 });

    afterAll(() => {
      fs.rmSync(root, { recursive: true, force: true });
    });

    it("serializes concurrent Builder ensures via flock, scrubs T3FLARE_EXEC, reports status without starting, and waits for captured PID on stop", async () => {
      const stateDir = path.join(root, "builder-state");
      fs.mkdirSync(stateDir, { recursive: true });
      const sockPath = path.join(stateDir, "docker.sock");
      const pidPath = path.join(stateDir, "docker.pid");
      const env = {
        ...process.env,
        CONTAINER_DOCKER_STATE: stateDir,
        CONTAINER_DOCKER_SOCKET: sockPath,
        CONTAINER_DOCKER_PIDFILE: pidPath,
        CONTAINER_DOCKER_DAEMON: fakeDaemon,
        CONTAINER_DOCKER_DAEMON_COMM: "fake-dockerd",
        T3FLARE_EXEC: "proc-builder-test",
      };
      const script = path.join(imageDir, "container-docker");

      const before = spawnSync(script, ["status"], { env, encoding: "utf8" });
      expect(before.status).toBe(3);
      expect(before.stdout.trim()).toBe("dockerd: stopped");
      expect(fs.existsSync(path.join(stateDir, "daemon-launches"))).toBe(false);

      const racing = await Promise.all(
        [1, 2, 3].map(
          () =>
            new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
              const child = spawn(script, ["ensure"], { env });
              let stdout = "";
              let stderr = "";
              child.stdout.on("data", (c: Buffer) => (stdout += c));
              child.stderr.on("data", (c: Buffer) => (stderr += c));
              child.on("close", (code: number) => resolve({ code: code ?? 1, stdout, stderr }));
            }),
        ),
      );
      for (const r of racing) {
        expect(r.code, r.stderr).toBe(0);
        expect(r.stdout).toBe("");
        expect(r.stderr).toBe("");
      }

      const launches = fs.readFileSync(path.join(stateDir, "daemon-launches"), "utf8").trim().split("\n");
      expect(launches).toHaveLength(1);
      const daemonInfo = JSON.parse(fs.readFileSync(path.join(stateDir, "daemon-env.json"), "utf8")) as {
        pid: number;
        sid: number;
        has_exec_marker: boolean;
      };
      expect(daemonInfo.has_exec_marker).toBe(false);
      if (process.platform === "linux") {
        expect(daemonInfo.sid).toBe(daemonInfo.pid);
      }

      const running = spawnSync(script, ["status"], { env, encoding: "utf8" });
      expect(running.status).toBe(0);
      expect(running.stdout.trim()).toBe(`dockerd: running (pid ${daemonInfo.pid})`);

      const stopped = spawnSync(script, ["stop"], { env, encoding: "utf8" });
      expect(stopped.status, stopped.stderr).toBe(0);
      // Even though fake-dockerd unlinks its pidfile 250ms before exiting, stop must wait until the PID is actually gone.
      expect(() => process.kill(daemonInfo.pid, 0)).toThrow();
      expect(fs.existsSync(pidPath)).toBe(false);
      expect(fs.existsSync(sockPath)).toBe(false);
      expect(spawnSync(script, ["status"], { env, encoding: "utf8" }).status).toBe(3);
    }, 20_000);

    it("never activates on status under socket activation, wakes on ensure, and preserves activator on stop", async () => {
      if (!has("gcc")) return;
      const stateDir = path.join(root, "act-state");
      fs.mkdirSync(stateDir, { recursive: true });
      const bin = getActivatorBin();

      const sockPath = path.join(stateDir, "docker.sock");
      const actPidPath = path.join(stateDir, "activator.pid");
      const pidPath = path.join(stateDir, "docker.pid");
      const logPath = path.join(stateDir, "dockerd.log");
      const ctl = path.join(imageDir, "container-docker");
      const wrapper = path.join(stateDir, "exec-activated.sh");
      fs.writeFileSync(
        wrapper,
        `#!/bin/sh
export CONTAINER_DOCKER_STATE=${JSON.stringify(stateDir)}
export CONTAINER_DOCKER_SOCKET=${JSON.stringify(sockPath)}
export CONTAINER_DOCKER_PIDFILE=${JSON.stringify(pidPath)}
export CONTAINER_DOCKER_DAEMON=${JSON.stringify(fakeDaemon)}
export CONTAINER_DOCKER_DAEMON_COMM=fake-dockerd
exec ${JSON.stringify(ctl)} _exec-activated
`,
        { mode: 0o755 },
      );

      const act = spawn(bin, [sockPath, actPidPath, logPath, wrapper], { stdio: "ignore" });
      try {
        await waitFor(() => fs.existsSync(sockPath) && fs.existsSync(actPidPath));
        const env = {
          ...process.env,
          CONTAINER_DOCKER_STATE: stateDir,
          CONTAINER_DOCKER_SOCKET: sockPath,
          CONTAINER_DOCKER_PIDFILE: pidPath,
          CONTAINER_DOCKER_ACTIVATOR_PIDFILE: actPidPath,
          CONTAINER_DOCKER_DAEMON: fakeDaemon,
          CONTAINER_DOCKER_DAEMON_COMM: "fake-dockerd",
          CONTAINER_DOCKER_ACTIVATOR_COMM: "t3flare-docker-",
        };

        // status never dials the socket: zero daemon launches.
        const s1 = spawnSync(ctl, ["status"], { env, encoding: "utf8" });
        expect(s1.status).toBe(3);
        expect(s1.stdout.trim()).toBe(`dockerd: stopped (socket-armed, activator pid ${act.pid})`);
        expect(fs.existsSync(path.join(stateDir, "daemon-launches"))).toBe(false);

        // ensure wakes via socket activation silently.
        const e1 = spawnSync(ctl, ["ensure"], { env, encoding: "utf8" });
        expect(e1.status, e1.stderr).toBe(0);
        expect(e1.stdout).toBe("");
        const pid1 = Number(fs.readFileSync(pidPath, "utf8").trim());
        expect(spawnSync(ctl, ["status"], { env, encoding: "utf8" }).status).toBe(0);

        // stop stops dockerd without killing activator or unlinking socket.
        const st = spawnSync(ctl, ["stop"], { env, encoding: "utf8" });
        expect(st.status, st.stderr).toBe(0);
        expect(() => process.kill(pid1, 0)).toThrow();
        expect(act.exitCode).toBeNull();
        expect(fs.existsSync(sockPath)).toBe(true);
        const s2 = spawnSync(ctl, ["status"], { env, encoding: "utf8" });
        expect(s2.status).toBe(3);
        expect(s2.stdout.trim()).toBe(`dockerd: stopped (socket-armed, activator pid ${act.pid})`);

        // Next ensure transparently re-activates a new daemon PID.
        const e2 = spawnSync(ctl, ["ensure"], { env, encoding: "utf8" });
        expect(e2.status, e2.stderr).toBe(0);
        const pid2 = Number(fs.readFileSync(pidPath, "utf8").trim());
        expect(pid2).not.toBe(pid1);
      } finally {
        act.kill("SIGTERM");
        await new Promise((resolve) => act.once("close", resolve));
      }
    }, 20_000);

    it("passes through DOCKER_HOST, non-default DOCKER_CONTEXT, and client-only args without ensure, and delegates docker-compose", () => {
      const shimDir = path.join(root, "shim-bin");
      const realDir = path.join(root, "real-bin");
      const altComposeDir = path.join(root, "alt-compose-bin");
      const ensureLog = path.join(root, "ensure-calls");
      const dockerLog = path.join(root, "real-docker-calls");
      const altComposeLog = path.join(root, "alt-compose-calls");
      fs.mkdirSync(shimDir, { recursive: true });
      fs.mkdirSync(realDir, { recursive: true });
      fs.mkdirSync(altComposeDir, { recursive: true });

      fs.copyFileSync(path.join(imageDir, "docker"), path.join(shimDir, "docker"));
      fs.copyFileSync(path.join(imageDir, "docker-compose"), path.join(shimDir, "docker-compose"));
      fs.chmodSync(path.join(shimDir, "docker"), 0o755);
      fs.chmodSync(path.join(shimDir, "docker-compose"), 0o755);

      fs.writeFileSync(
        path.join(shimDir, "container-docker"),
        `#!/usr/bin/env bash\necho "$*" >> ${JSON.stringify(ensureLog)}\n`,
        { mode: 0o755 },
      );
      fs.writeFileSync(
        path.join(realDir, "docker"),
        `#!/usr/bin/env bash\necho "$*" >> ${JSON.stringify(dockerLog)}\n`,
        { mode: 0o755 },
      );
      fs.writeFileSync(
        path.join(altComposeDir, "docker-compose"),
        `#!/usr/bin/env bash\necho "$*" >> ${JSON.stringify(altComposeLog)}\n`,
        { mode: 0o755 },
      );

      const hostPathWithoutCompose = (process.env.PATH ?? "")
        .split(":")
        .filter((dir) => dir !== "" && !fs.existsSync(path.join(dir, "docker-compose")))
        .join(":");
      const baseEnv = {
        ...process.env,
        PATH: `${shimDir}:${realDir}:${hostPathWithoutCompose}`,
        CONTAINER_DOCKER_SOCKET: path.join(root, "nonexistent.sock"),
        CONTAINER_DOCKER_PIDFILE: path.join(root, "nonexistent.pid"),
        CONTAINER_DOCKER_STATE: path.join(root, "nonexistent-state"),
        DOCKER_HOST: "",
        DOCKER_CONTEXT: "",
      };

      const runShim = (binName: "docker" | "docker-compose", args: string[], extraEnv: Record<string, string> = {}) =>
        spawnSync(path.join(shimDir, binName), args, {
          env: { ...baseEnv, ...extraEnv },
          encoding: "utf8",
        });

      // Passthrough cases must not invoke container-docker ensure.
      expect(runShim("docker", ["ps"], { DOCKER_HOST: "tcp://127.0.0.1:2375" }).status).toBe(0);
      expect(runShim("docker", ["ps"], { DOCKER_CONTEXT: "remote" }).status).toBe(0);
      expect(runShim("docker", ["--version"]).status).toBe(0);
      expect(runShim("docker", ["-v"]).status).toBe(0);
      expect(runShim("docker", ["--help"]).status).toBe(0);
      expect(runShim("docker", ["help"]).status).toBe(0);
      expect(runShim("docker", []).status).toBe(0);
      expect(fs.existsSync(ensureLog)).toBe(false);

      // Local command without live socket/activator invokes ensure before execing real docker.
      expect(runShim("docker", ["ps"], { DOCKER_CONTEXT: "default" }).status).toBe(0);
      expect(fs.readFileSync(ensureLog, "utf8").trim().split("\n")).toEqual(["ensure"]);

      // docker-compose delegates to `docker compose` when no other docker-compose is on PATH.
      expect(runShim("docker-compose", ["up", "-d"]).status).toBe(0);
      const dockerCalls = fs.readFileSync(dockerLog, "utf8").trim().split("\n");
      expect(dockerCalls.at(-1)).toBe("compose up -d");

      // docker-compose delegates to another docker-compose later on PATH when present.
      expect(
        runShim("docker-compose", ["ps"], {
          PATH: `${shimDir}:${altComposeDir}:${realDir}:${hostPathWithoutCompose}`,
        }).status,
      ).toBe(0);
      expect(fs.readFileSync(altComposeLog, "utf8").trim()).toBe("ps");
    });
  },
);

describe("USAGE_SCRIPT cgroup v2 parent normalization", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t3flare-usage-script-"));

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const runUsage = (cgroupLine: string, parentDir: string) => {
    const cgFile = path.join(root, "proc-cgroup");
    fs.writeFileSync(cgFile, `${cgroupLine}\n`);
    return spawnSync("bash", ["-c", USAGE_SCRIPT], {
      env: { ...process.env, T3FLARE_CGROUP_FILE: cgFile, T3FLARE_CGROUP_ROOT: parentDir },
      encoding: "utf8",
    });
  };

  it("reads memory.peak and usage_usec from the parent Container cgroup for /, /init, /cloudchamber, and /cloudchamber/init", () => {
    const cgRoot = path.join(root, "cgroup");
    fs.mkdirSync(path.join(cgRoot, "init"), { recursive: true });
    fs.mkdirSync(path.join(cgRoot, "cloudchamber", "init"), { recursive: true });
    fs.writeFileSync(path.join(cgRoot, "memory.peak"), "111000\n");
    fs.writeFileSync(path.join(cgRoot, "cpu.stat"), "usage_usec 222000\nuser_usec 100\n");
    fs.writeFileSync(path.join(cgRoot, "init", "cpu.stat"), "usage_usec 9\n");
    fs.writeFileSync(path.join(cgRoot, "cloudchamber", "memory.peak"), "333000\n");
    fs.writeFileSync(path.join(cgRoot, "cloudchamber", "cpu.stat"), "usage_usec 444000\n");
    fs.writeFileSync(path.join(cgRoot, "cloudchamber", "init", "cpu.stat"), "usage_usec 7\n");

    for (const line of ["0::/", "0::/init"]) {
      const res = runUsage(line, cgRoot);
      expect(res.status, line).toBe(0);
      expect(res.stdout, line).toContain("peak 111000");
      expect(res.stdout, line).toContain("usage_usec 222000");
    }

    for (const line of ["0::/cloudchamber", "0::/cloudchamber/init"]) {
      const res = runUsage(line, cgRoot);
      expect(res.status, line).toBe(0);
      expect(res.stdout, line).toContain("peak 333000");
      expect(res.stdout, line).toContain("usage_usec 444000");
    }
  });
});

describe("Builder RUN_SCRIPT Container Docker teardown", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t3flare-builder-run-"));

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("stops container-docker after Image setup while preserving a non-zero setup exit code", () => {
    const builderDir = path.join(root, "builder");
    const workDir = path.join(root, "work");
    const binDir = path.join(root, "bin");
    const stopLog = path.join(root, "stop-called");
    fs.mkdirSync(builderDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    fs.writeFileSync(path.join(builderDir, "image-setup.sh"), "#!/bin/bash\nexit 42\n", { mode: 0o755 });
    fs.writeFileSync(
      path.join(binDir, "container-docker"),
      `#!/bin/bash\necho "$*" >> ${JSON.stringify(stopLog)}\nexit 1\n`,
      { mode: 0o755 },
    );

    const res = spawnSync("bash", ["-c", runScript(builderDir, workDir)], {
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
      encoding: "utf8",
    });

    expect(res.status).toBe(0);
    expect(fs.readFileSync(stopLog, "utf8").trim()).toBe("stop");
    expect(fs.readFileSync(path.join(builderDir, "exit"), "utf8").trim()).toBe("42");
  });
});
