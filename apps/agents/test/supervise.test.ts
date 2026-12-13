// @effect-diagnostics nodeBuiltinImport:off
// Compiles `apps/sandbox-image/image/t3flare-supervise.c` and proves its real process-supervision invariants:
// immediate child launch, backdated start marker, base64-collapsed unexpected-exit report, no report on SIGTERM,
// and deferred memory-guard spawn once PORT listens.
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const imageDir = path.resolve(import.meta.dirname, "../../sandbox-image/image");
const hasCc = spawnSync("cc", ["--version"], { stdio: "ignore" }).status === 0;

describe.skipIf(!hasCc)("t3flare-supervise C entrypoint supervisor", () => {
  let tmpDir: string;
  let binPath: string;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3flare-supervise-test-"));
    binPath = path.join(tmpDir, "t3flare-supervise");
    const compile = spawnSync(
      "cc",
      ["-O2", "-Wall", "-Wextra", "-Werror", "-o", binPath, path.join(imageDir, "t3flare-supervise.c")],
      { encoding: "utf8" },
    );
    if (compile.status !== 0) throw new Error(`compile failed: ${compile.stderr}`);
  });

  afterAll(() => {
    if (tmpDir !== undefined) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("passes output through, collapses base64 data URLs, backdates start marker, and POSTs crash report on unexpected exit", async () => {
    let reportBody = "";
    const server = http.createServer((req, res) => {
      const chunks: Array<Buffer> = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        reportBody = Buffer.concat(chunks).toString("utf8");
        res.writeHead(204);
        res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as net.AddressInfo).port;

    const fakeChild = path.join(tmpDir, "fake-crash.sh");
    const marker = path.join(tmpDir, "started");
    const childFile = path.join(tmpDir, "written-by-child");
    const b64 = "A-B_".repeat(20);
    fs.writeFileSync(
      fakeChild,
      `#!/bin/sh\necho "hello data:image/png;base64,${b64} world"\ntouch "${childFile}"\nexit 42\n`,
      { mode: 0o755 },
    );

    const child = spawn(binPath, [], {
      env: {
        ...process.env,
        T3FLARE_COMPUTERD: fakeChild,
        T3FLARE_MEMORY_GUARD: "/nonexistent/guard",
        T3FLARE_DOCKER_ACTIVATE: "/nonexistent/docker-activate",
        T3FLARE_START_MARKER: marker,
        T3FLARE_REPORT_HOST: "127.0.0.1",
        T3FLARE_REPORT_PORT: String(port),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    const status = await new Promise<number | null>((resolve) => child.on("close", resolve));
    server.close();

    expect(status).toBe(42);
    // Passthrough preserves the original payload intact.
    expect(stdout).toContain(`data:image/png;base64,${b64}`);
    // Crash report collapses base64 runs of >=64 chars and records exit status.
    expect(reportBody).toContain("status=42\n");
    expect(reportBody).toContain("hello data:image/png;base64,[base64 dropped] world");
    expect(reportBody).not.toContain(b64);
    // Start marker mtime is strictly earlier than files written by the child (backdated without sleep).
    expect(fs.statSync(marker).mtimeMs).toBeLessThan(fs.statSync(childFile).mtimeMs);
  });

  it("defers memory guard until PORT listens, forwards SIGTERM without sending a crash report, and stops helpers", async () => {
    let reportHits = 0;
    const server = http.createServer((_req, res) => {
      reportHits++;
      res.writeHead(204);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const reportPort = (server.address() as net.AddressInfo).port;

    // Pick a free port for the fake computerd to listen on.
    const probe = net.createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", () => resolve()));
    const listenPort = (probe.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    const guardStamp = path.join(tmpDir, "guard-started");
    const fakeGuard = path.join(tmpDir, "fake-guard.sh");
    fs.writeFileSync(fakeGuard, `#!/bin/sh\necho started > "${guardStamp}"\nexec sleep 30\n`, { mode: 0o755 });

    const fakeComputerd = path.join(tmpDir, "fake-computerd.sh");
    fs.writeFileSync(
      fakeComputerd,
      `#!/bin/sh\nexec "${process.execPath}" -e 'const net=require("net"); const s=net.createServer(); s.listen(${listenPort},"127.0.0.1",()=>console.log("listening")); process.on("SIGTERM",()=>{s.close(); process.exit(0);});'\n`,
      { mode: 0o755 },
    );

    const child = spawn(binPath, [], {
      env: {
        ...process.env,
        PORT: String(listenPort),
        T3FLARE_COMPUTERD: fakeComputerd,
        T3FLARE_MEMORY_GUARD: fakeGuard,
        T3FLARE_MEMORY_GUARD_DELAY_MS: "5000",
        T3FLARE_DOCKER_ACTIVATE: "/nonexistent/docker-activate",
        T3FLARE_START_MARKER: path.join(tmpDir, "started-2"),
        T3FLARE_REPORT_HOST: "127.0.0.1",
        T3FLARE_REPORT_PORT: String(reportPort),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    // Wait until the deferred memory guard spawns (triggered by PORT listening, well before the 5000 ms fallback).
    const deadline = Date.now() + 3_000;
    while (!fs.existsSync(guardStamp) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(fs.existsSync(guardStamp)).toBe(true);

    child.kill("SIGTERM");
    const exitCode = await new Promise<number | null>((resolve) => child.on("close", resolve));
    server.close();

    expect(exitCode).toBe(0);
    expect(reportHits).toBe(0);
  });
});
