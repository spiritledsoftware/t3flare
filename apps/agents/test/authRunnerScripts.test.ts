// Unit tests for the Auth runner Container scripts on real Node (ADR-0051, SPI-1461):
// - MATERIALIZE_AUTH_SCRIPT enforces 0700 parent dirs, 0600 files, no symlinks, and strict root containment;
// - CAPTURE_AUTH_SCRIPT captures opaque files from relative root/files, skips symlinks, and enforces MAX_CLI_SIGN_IN_BYTES;
// - CALLBACK_FORWARD_SCRIPT performs a proxy-free local GET to 127.0.0.1:<port> without leaking query params.
// @effect-diagnostics nodeBuiltinImport:off
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

import { MAX_CLI_SIGN_IN_BYTES } from "@t3flare/harness-registry";
import { describe, expect, it } from "vitest";

import {
  authRunnerProcessCommand,
  CALLBACK_FORWARD_SCRIPT,
  CAPTURE_AUTH_SCRIPT,
  MATERIALIZE_AUTH_SCRIPT,
} from "../src/workspace/authRunnerScripts.ts";

const runNode = (script: string, stdin: unknown, env: Record<string, string> = {}) =>
  spawnSync(process.execPath, ["-e", script], {
    input: JSON.stringify(stdin),
    encoding: "utf8",
    env: { ...process.env, ...env },
  });

const runNodeAsync = (
  script: string,
  stdin: unknown,
  env: Record<string, string> = {},
): Promise<{ readonly status: number | null; readonly stdout: string; readonly stderr: string }> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", script], {
      env: { ...process.env, ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => (stdout += chunk));
    child.stderr.on("data", (chunk: string) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(JSON.stringify(stdin));
  });

describe("authRunnerScripts", () => {
  it("builds a one-shot authRunnerProcessCommand without /workspace mounts and validates inputs", () => {
    const cmd = authRunnerProcessCommand({ marker: "proc-auth-1", argv: ["/usr/local/bin/agy", "acp", "--login"] });
    expect(cmd).toContain("ulimit -c 0");
    expect(cmd).toContain("/var/lib/t3flare/cli/proc-auth-1");
    expect(cmd).toContain("exec -a setsid /usr/bin/setsid --wait '/usr/local/bin/agy' 'acp' '--login'");
    expect(cmd).not.toContain("/workspace");
    expect(() => authRunnerProcessCommand({ marker: "bad", argv: ["/bin/true"] })).toThrow(/marker/);
    expect(() => authRunnerProcessCommand({ marker: "proc-ok", argv: ["relative"] })).toThrow(/absolute/);
  });

  it("refuses roots outside /var/lib/t3flare/cli in MATERIALIZE_AUTH_SCRIPT and CAPTURE_AUTH_SCRIPT", () => {
    const mat = runNode(MATERIALIZE_AUTH_SCRIPT, { root: "/tmp/evil", files: { "a.json": btoa("x") } });
    expect(mat.status).not.toBe(0);
    expect(mat.stderr).toContain("invalid ephemeral auth root");

    const cap = runNode(CAPTURE_AUTH_SCRIPT, { root: "/tmp/evil", captureRoot: "", maxBytes: MAX_CLI_SIGN_IN_BYTES });
    expect(cap.status).toBe(0);
    expect(JSON.parse(cap.stdout)).toEqual({ ok: false, error: "invalid ephemeral auth root" });
  });

  it("forwards a proxy-free local GET to 127.0.0.1:<port> and never leaks query parameters", async () => {
    const received: Array<{ url: string | undefined; method: string | undefined }> = [];
    const server = http.createServer((req, res) => {
      received.push({ url: req.url, method: req.method });
      if (req.url?.startsWith("/fail")) {
        res.statusCode = 403;
        res.end("forbidden");
        return;
      }
      res.statusCode = 200;
      res.end("signed in");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    try {
      const ok = await runNodeAsync(
        CALLBACK_FORWARD_SCRIPT,
        { url: `http://127.0.0.1:${port}/oauth2callback?code=SECRET_CODE_42&state=st1`, timeoutMs: 5_000 },
        // Bogus proxy must be ignored because http.request uses agent: false directly to 127.0.0.1.
        { HTTP_PROXY: "http://127.0.0.1:1", http_proxy: "http://127.0.0.1:1" },
      );
      expect(ok.status).toBe(0);
      expect(JSON.parse(ok.stdout)).toEqual({ ok: true, status: 200 });
      expect(ok.stdout).not.toContain("SECRET_CODE_42");
      expect(received[0]).toEqual({ url: "/oauth2callback?code=SECRET_CODE_42&state=st1", method: "GET" });

      const fail = await runNodeAsync(CALLBACK_FORWARD_SCRIPT, {
        url: `http://127.0.0.1:${port}/fail?code=SECRET_CODE_99`,
        timeoutMs: 5_000,
      });
      expect(fail.status).toBe(0);
      expect(JSON.parse(fail.stdout)).toEqual({
        ok: false,
        status: 403,
        error: "loopback callback returned HTTP 403",
      });
      expect(fail.stdout).not.toContain("SECRET_CODE_99");
    } finally {
      server.close();
    }
  });

  it("materializes files at 0600 (0700 parent dirs) and captures them while skipping symlinks (using tmp root override)", () => {
    // Verify the exact script logic on a temp dir by replacing the CLI_ROOT constant in-memory for local host tests
    // (real /var/lib/t3flare/cli is also verified in Docker by processWrapper.test.ts).
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "t3flare-auth-"));
    try {
      const root = path.join(tmp, "proc-auth-test");
      const matScript = MATERIALIZE_AUTH_SCRIPT.replace(
        'const CLI_ROOT = "/var/lib/t3flare/cli";',
        `const CLI_ROOT = ${JSON.stringify(tmp)};`,
      );
      const capScript = CAPTURE_AUTH_SCRIPT.replace(
        'const CLI_ROOT = "/var/lib/t3flare/cli";',
        `const CLI_ROOT = ${JSON.stringify(tmp)};`,
      );

      const mat = runNode(matScript, {
        root,
        files: {
          ".gemini/oauth_creds.json": btoa('{"tok":"abc"}'),
          "deep/nested/creds.dat": btoa("binary-ish"),
        },
      });
      expect(mat.status, mat.stderr).toBe(0);
      expect(fs.statSync(root).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(root, ".gemini")).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(root, "deep")).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(root, "deep", "nested")).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(root, ".gemini", "oauth_creds.json")).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.join(root, "deep", "nested", "creds.dat")).mode & 0o777).toBe(0o600);

      // Plant a symlink pointing outside root — capture must skip it!
      fs.symlinkSync("/etc/hosts", path.join(root, ".gemini", "escape-link"));

      const cap = runNode(capScript, { root, captureRoot: ".gemini", maxBytes: MAX_CLI_SIGN_IN_BYTES });
      expect(cap.status, cap.stderr).toBe(0);
      expect(JSON.parse(cap.stdout)).toEqual({
        ok: true,
        files: { ".gemini/oauth_creds.json": btoa('{"tok":"abc"}') },
        totalBytes: '{"tok":"abc"}'.length,
      });

      // Exceeding maxBytes fails cleanly
      const capOver = runNode(capScript, { root, captureRoot: "", maxBytes: 5 });
      expect(capOver.status).toBe(0);
      expect(JSON.parse(capOver.stdout)).toMatchObject({
        ok: false,
        error: expect.stringMatching(/MAX_CLI_SIGN_IN_BYTES/),
      });

      // Materializing over a symlink target is refused
      const matLink = runNode(matScript, {
        root,
        files: { ".gemini/escape-link": btoa("overwrite") },
      });
      expect(matLink.status).not.toBe(0);
      expect(matLink.stderr).toContain("symlink");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
