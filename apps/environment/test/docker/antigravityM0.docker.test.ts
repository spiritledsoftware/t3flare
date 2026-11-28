// @effect-diagnostics nodeBuiltinImport:off globalDate:off
// SPI-1460 (ADR-0051) M0 Docker verification test in `pnpm run test:docker`: runs the real pinned `antigravity` binary
// inside Containers built from the image's CLI layer (`t3flare-cli-test`) and locks down the exact runtime contracts
// downstream Antigravity tickets depend on:
// 1. Pinned version, launcher wrapper (`/opt/t3flare/bin/antigravity`), and Container-local browser URL helper
//    (`/opt/t3flare/bin/t3flare-antigravity-browser` + off-PATH `/opt/t3flare/antigravity/browser/xdg-open` shim);
// 2. `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` exact stored auth file path (`$GEMINI_HOME/antigravity-acp/antigravity-oauth-token`),
//    cross-Container portability (different hostnames and `/etc/machine-id`, no machine-key binding), concurrent reads
//    from two processes without corruption or locking failure, and `logout` cleanup;
// 3. `gemini-api-key` + `GOOGLE_GEMINI_BASE_URL` exact HTTP/1.1 request path and `x-goog-api-key` header, and
//    `agent-platform` refusing `GOOGLE_API_KEY` Express Mode while ignoring `GOOGLE_VERTEX_BASE_URL` even under ADC;
// 4. HTTP MCP over ACP (`initialize`, `tools/list`, `tools/call` with `Authorization` header) working both without and
//    with `--process-per-session`, plus `oauth-personal` `--login` URL emission and `oauth-business` `xdg-open` URL
//    capture + loopback `/auth/callback` delivery.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { CLIS } from "@t3flare/sandbox-image/clis";
import { beforeAll, describe, expect, it } from "vitest";

import { buildTestImage, docker, IMAGE, removeMounted } from "./cliHarness.ts";

/** Runs an inline Node probe script inside a fresh Container from `IMAGE` and parses its final JSON line. */
const runInContainer = <T>(
  script: string,
  options: { readonly dockerArgs?: ReadonlyArray<string>; readonly env?: Readonly<Record<string, string>> } = {},
): T => {
  const envArgs = Object.entries(options.env ?? {}).flatMap(([key, value]) => ["-e", `${key}=${value}`]);
  const result = docker([
    "run",
    "--rm",
    "--network",
    "none",
    ...(options.dockerArgs ?? []),
    ...envArgs,
    "--entrypoint",
    "node",
    IMAGE,
    "-e",
    script,
  ]);
  const line = result.stdout.trim().split("\n").at(-1) ?? "";
  return JSON.parse(line) as T;
};

describe("Antigravity M0 Container verification (SPI-1460)", () => {
  beforeAll(() => {
    buildTestImage();
  });

  it("installs the pinned binary, launcher wrapper, and off-PATH xdg-open browser helper", () => {
    const res = runInContainer<{
      version: string;
      helperExit: number;
      helperStdout: string;
      helperStderr: string;
      helperFile: string;
      helperMode: string;
      xdgTarget: string;
      xdgOnDefaultPath: boolean;
    }>(`
      const { spawnSync } = require("node:child_process");
      const fs = require("node:fs");
      const ver = spawnSync("/opt/t3flare/bin/antigravity", ["--version"], { encoding: "utf8" });
      const outFile = "/tmp/m0-browser-url.txt";
      const url = "https://accounts.google.com/o/oauth2/auth?state=m0";
      const helper = spawnSync("/opt/t3flare/bin/t3flare-antigravity-browser", [url], {
        encoding: "utf8",
        env: { ...process.env, T3FLARE_ANTIGRAVITY_BROWSER_FILE: outFile },
      });
      const which = spawnSync("sh", ["-c", "command -v xdg-open"], { encoding: "utf8" });
      console.log(JSON.stringify({
        version: ver.stdout.trim(),
        helperExit: helper.status,
        helperStdout: helper.stdout,
        helperStderr: helper.stderr,
        helperFile: fs.readFileSync(outFile, "utf8").trim(),
        helperMode: (fs.statSync(outFile).mode & 0o777).toString(8),
        xdgTarget: fs.readlinkSync("/opt/t3flare/antigravity/browser/xdg-open"),
        xdgOnDefaultPath: which.status === 0,
      }));
    `);
    expect(res.version).toBe(CLIS.antigravity.version);
    expect(res.helperExit).toBe(0);
    expect(res.helperStdout).toBe("");
    expect(res.helperStderr).toBe('__T3_ANTIGRAVITY_AUTH_URL__"https://accounts.google.com/o/oauth2/auth?state=m0"\n');
    expect(res.helperFile).toBe("https://accounts.google.com/o/oauth2/auth?state=m0");
    expect(res.helperMode).toBe("600");
    expect(res.xdgTarget).toBe("/opt/t3flare/bin/t3flare-antigravity-browser");
    expect(res.xdgOnDefaultPath).toBe(false);
  });

  it("loads AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 from $GEMINI_HOME/antigravity-acp/antigravity-oauth-token across Containers and concurrent processes", () => {
    const shared = fs.mkdtempSync(path.join(os.tmpdir(), "t3flare-agy-m0-tok-"));
    const tokenFile = path.join(shared, "antigravity-oauth-token");
    const machineIdA = path.join(shared, "machine-id-a");
    const machineIdB = path.join(shared, "machine-id-b");
    const expiry = new Date(Date.now() + 3_600_000).toISOString();
    const tokenJson = JSON.stringify({
      token: {
        access_token: "m0-synthetic-access-token",
        token_type: "Bearer",
        refresh_token: "m0-synthetic-refresh-token",
        expiry,
      },
      auth_method: "consumer",
      user_tier: "standard-tier",
      project_id: "m0-proj",
    });
    fs.writeFileSync(tokenFile, tokenJson, { mode: 0o600 });
    fs.writeFileSync(machineIdA, "11111111111111111111111111111111\n");
    fs.writeFileSync(machineIdB, "22222222222222222222222222222222\n");

    const probeScript = `
      const { spawn } = require("node:child_process");
      const fs = require("node:fs");
      const http = require("node:http");
      const os = require("node:os");
      const path = require("node:path");

      (async () => {
        const requests = [];
        const srv = http.createServer((req, res) => {
          requests.push({ method: req.method, url: req.url, auth: req.headers.authorization });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            cloudaicompanionProject: "m0-proj",
            currentTier: { id: "standard-tier", name: "Standard" },
          }));
        });
        await new Promise((r) => srv.listen(0, "127.0.0.1", r));
        const port = srv.address().port;

        const home = fs.mkdtempSync(path.join(os.tmpdir(), "agy-home-"));
        const acpDir = path.join(home, "antigravity-acp");
        fs.mkdirSync(acpDir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(acpDir, "settings.json"), JSON.stringify({ auth: { type: "oauth-personal" } }));
        const target = path.join(acpDir, "antigravity-oauth-token");
        fs.copyFileSync("/mounted/antigravity-oauth-token", target);
        fs.chmodSync(target, 0o600);

        const runOnce = (id, doLogout) => new Promise((resolve) => {
          const logFile = path.join(home, "acp-" + id + ".log");
          const child = spawn("/opt/t3flare/bin/antigravity", [
            "acp", "--gemini-dir", home, "--app-data-dir", "antigravity-acp",
            "--cloud_code_endpoint", "http://127.0.0.1:" + port,
            "--disable-telemetry", "--log-file", logFile,
          ], {
            cwd: home,
            env: { PATH: process.env.PATH, HOME: home, GEMINI_HOME: home, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" },
            stdio: ["pipe", "pipe", "pipe"],
          });
          let nextId = 1;
          const pending = new Map();
          const send = (m) => child.stdin.write(JSON.stringify(m) + "\\n");
          const req = (method, params) => new Promise((res, rej) => {
            const rid = nextId++;
            pending.set(rid, { res, rej });
            send({ jsonrpc: "2.0", id: rid, method, params });
          });
          let buf = "";
          child.stdout.on("data", (c) => {
            buf += c.toString("utf8");
            let nl;
            while ((nl = buf.indexOf("\\n")) >= 0) {
              const line = buf.slice(0, nl);
              buf = buf.slice(nl + 1);
              if (!line.trim()) continue;
              let msg;
              try { msg = JSON.parse(line); } catch { continue; }
              if (msg.id !== undefined && msg.method === undefined) {
                const w = pending.get(msg.id);
                pending.delete(msg.id);
                if (msg.error) w?.rej(msg.error); else w?.res(msg.result);
              }
            }
          });
          (async () => {
            let auth = null;
            let logout = null;
            try {
              await req("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
              auth = await req("authenticate", { methodId: "oauth-personal" });
              if (doLogout) logout = await req("logout", {});
            } catch (e) {
              auth = { error: e };
            } finally {
              child.kill("SIGTERM");
              setTimeout(() => {
                const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "";
                resolve({
                  auth,
                  logout,
                  usedFileStorage: log.includes("Using file-based token storage because AGY_CLI_FORCE_FILE_TOKEN_STORAGE is set"),
                  loadedToken: log.includes("keyringAuth: loaded token"),
                });
              }, 200);
            }
          })();
        });

        const concurrency = Number(process.env.M0_CONCURRENCY || "1");
        const runs = await Promise.all(Array.from({ length: concurrency }, (_, i) => runOnce(i, false)));
        const fileAfterConcurrent = fs.readFileSync(target, "utf8");
        let existsAfterLogout = true;
        if (process.env.M0_LOGOUT === "1") {
          await runOnce("logout", true);
          existsAfterLogout = fs.existsSync(target);
        }
        await new Promise((r) => srv.close(r));
        console.log(JSON.stringify({
          hostname: os.hostname(),
          machineId: fs.readFileSync("/etc/machine-id", "utf8").trim(),
          runs,
          authHeaders: [...new Set(requests.map((r) => r.auth).filter(Boolean))],
          filePreserved: fileAfterConcurrent === fs.readFileSync("/mounted/antigravity-oauth-token", "utf8"),
          existsAfterLogout,
        }));
      })();
    `;

    try {
      interface StorageProbeResult {
        hostname: string;
        machineId: string;
        runs: ReadonlyArray<{
          auth: { _meta?: { antigravity?: { tier?: { id?: string } } }; error?: unknown };
          usedFileStorage: boolean;
          loadedToken: boolean;
        }>;
        authHeaders: ReadonlyArray<string>;
        filePreserved: boolean;
        existsAfterLogout: boolean;
      }

      const boxA = runInContainer<StorageProbeResult>(probeScript, {
        dockerArgs: [
          "--hostname",
          "agy-m0-box-a",
          "-v",
          `${tokenFile}:/mounted/antigravity-oauth-token:ro`,
          "-v",
          `${machineIdA}:/etc/machine-id:ro`,
        ],
        env: { M0_CONCURRENCY: "1", M0_LOGOUT: "0" },
      });
      const boxB = runInContainer<StorageProbeResult>(probeScript, {
        dockerArgs: [
          "--hostname",
          "agy-m0-box-b",
          "-v",
          `${tokenFile}:/mounted/antigravity-oauth-token:ro`,
          "-v",
          `${machineIdB}:/etc/machine-id:ro`,
        ],
        env: { M0_CONCURRENCY: "2", M0_LOGOUT: "1" },
      });

      expect(boxA.hostname).toBe("agy-m0-box-a");
      expect(boxB.hostname).toBe("agy-m0-box-b");
      expect(boxA.machineId).not.toBe(boxB.machineId);
      // Both Containers load the exact same file with zero machine-key binding.
      for (const box of [boxA, boxB]) {
        expect(box.runs.every((r) => r.usedFileStorage && r.loadedToken)).toBe(true);
        expect(box.runs.every((r) => r.auth?._meta?.antigravity?.tier?.id === "standard-tier")).toBe(true);
        expect(box.authHeaders).toContain("Bearer m0-synthetic-access-token");
        expect(box.filePreserved).toBe(true);
      }
      // Two concurrent processes in Box B read the same file cleanly, and `logout` deletes it.
      expect(boxB.runs).toHaveLength(2);
      expect(boxB.existsAfterLogout).toBe(false);
    } finally {
      removeMounted(shared);
    }
  });

  it("verifies gemini-api-key + GOOGLE_GEMINI_BASE_URL wire format and agent-platform Vertex constraints", () => {
    const res = runInContainer<{
      gemini: {
        authOk: boolean;
        stopReason: string;
        text: string;
        paths: ReadonlyArray<string>;
        allCarryHandleHeader: boolean;
      };
      vertexExpressError: { code: number; message: string };
      vertexAdc: {
        authOk: boolean;
        connects: ReadonlyArray<string>;
        localVertexHits: number;
        text: string;
      };
    }>(`
      const { spawn } = require("node:child_process");
      const { generateKeyPairSync } = require("node:crypto");
      const fs = require("node:fs");
      const http = require("node:http");
      const os = require("node:os");
      const path = require("node:path");

      const runAcp = (args, env, cwd, authMethod, prompt) => new Promise((resolve) => {
        const child = spawn("/opt/t3flare/bin/antigravity", args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
        let nextId = 1;
        const pending = new Map();
        const send = (m) => child.stdin.write(JSON.stringify(m) + "\\n");
        const req = (method, params) => new Promise((res, rej) => {
          const id = nextId++;
          pending.set(id, { res, rej });
          send({ jsonrpc: "2.0", id, method, params });
        });
        let buf = "";
        let text = "";
        child.stdout.on("data", (c) => {
          buf += c.toString("utf8");
          let nl;
          while ((nl = buf.indexOf("\\n")) >= 0) {
            const line = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            if (!line.trim()) continue;
            let msg;
            try { msg = JSON.parse(line); } catch { continue; }
            if (msg.id !== undefined && msg.method === undefined) {
              const w = pending.get(msg.id);
              pending.delete(msg.id);
              if (msg.error) w?.rej(msg.error); else w?.res(msg.result);
            } else if (msg.method === "session/update" && msg.params?.update?.sessionUpdate === "agent_message_chunk") {
              text += msg.params.update.content?.text ?? "";
            }
          }
        });
        (async () => {
          let authOk = false;
          let authError = null;
          let stopReason = null;
          try {
            await req("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
            try {
              await req("authenticate", { methodId: authMethod });
              authOk = true;
            } catch (e) {
              authError = e;
            }
            if (authOk && prompt !== undefined) {
              const sess = await req("session/new", { cwd, mcpServers: [] });
              const out = await req("session/prompt", { sessionId: sess.sessionId, prompt: [{ type: "text", text: prompt }] });
              stopReason = out?.stopReason ?? null;
            }
          } finally {
            child.kill("SIGTERM");
            setTimeout(() => resolve({ authOk, authError, stopReason, text }), 200);
          }
        })();
      });

      (async () => {
        const work = fs.mkdtempSync(path.join(os.tmpdir(), "m0-wire-"));
        const handle = "m0-handle-gemini-secret";
        const geminiReqs = [];
        const localVertexReqs = [];
        const srv = http.createServer((req, res) => {
          req.resume();
          req.on("end", () => {
            if (req.url === "/token") {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify({ access_token: "fake-adc-token", token_type: "Bearer", expires_in: 3600 }));
              return;
            }
            if (req.url.startsWith("/t3flare/model/vertex")) {
              localVertexReqs.push(req.url);
            }
            if (req.url.startsWith("/t3flare/model/gem")) {
              geminiReqs.push({ method: req.method, url: req.url, apiKey: req.headers["x-goog-api-key"] });
            }
            if (/:streamGenerateContent/.test(req.url)) {
              res.writeHead(200, { "content-type": "text/event-stream" });
              res.write("data: " + JSON.stringify({
                candidates: [{ content: { role: "model", parts: [{ text: "M0_PONG" }] }, finishReason: "STOP" }],
                usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3, totalTokenCount: 13 },
              }) + "\\n\\n");
              res.end();
              return;
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end("{}");
          });
        });
        await new Promise((r) => srv.listen(0, "127.0.0.1", r));
        const port = srv.address().port;

        // 1. gemini-api-key + GOOGLE_GEMINI_BASE_URL
        const gHome = path.join(work, "gem");
        fs.mkdirSync(path.join(gHome, "antigravity-acp"), { recursive: true });
        fs.writeFileSync(path.join(gHome, "antigravity-acp/settings.json"), JSON.stringify({ auth: { type: "gemini-api-key" } }));
        const gRes = await runAcp(
          ["acp", "--gemini-dir", gHome, "--app-data-dir", "antigravity-acp", "--disable-telemetry"],
          {
            PATH: process.env.PATH,
            HOME: gHome,
            GEMINI_HOME: gHome,
            GEMINI_API_KEY: handle,
            GOOGLE_GEMINI_BASE_URL: "http://127.0.0.1:" + port + "/t3flare/model/gem",
            AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
          },
          work,
          "gemini-api-key",
          "Say hello",
        );

        // 2. agent-platform Express Mode with GOOGLE_API_KEY (refused by agy 1.5.19)
        const veHome = path.join(work, "ve");
        fs.mkdirSync(path.join(veHome, "antigravity-acp"), { recursive: true });
        fs.writeFileSync(path.join(veHome, "antigravity-acp/settings.json"), JSON.stringify({ auth: { type: "agent-platform" } }));
        const veRes = await runAcp(
          ["acp", "--gemini-dir", veHome, "--app-data-dir", "antigravity-acp", "--disable-telemetry"],
          {
            PATH: process.env.PATH,
            HOME: veHome,
            GEMINI_HOME: veHome,
            GOOGLE_API_KEY: handle,
            GOOGLE_VERTEX_BASE_URL: "http://127.0.0.1:" + port + "/t3flare/model/vertex",
            AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
          },
          work,
          "agent-platform",
        );

        // 3. agent-platform with ADC + GOOGLE_VERTEX_BASE_URL + local HTTPS proxy trap
        const connects = [];
        const proxy = http.createServer((_req, res) => { res.writeHead(502); res.end(); });
        proxy.on("connect", (req, socket) => {
          connects.push(req.url);
          socket.write("HTTP/1.1 502 Bad Gateway\\r\\n\\r\\n");
          socket.destroy();
        });
        await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
        const proxyPort = proxy.address().port;

        const { privateKey } = generateKeyPairSync("rsa", {
          modulusLength: 2048,
          privateKeyEncoding: { type: "pkcs8", format: "pem" },
          publicKeyEncoding: { type: "spki", format: "pem" },
        });
        const adcFile = path.join(work, "sa.json");
        fs.writeFileSync(adcFile, JSON.stringify({
          type: "service_account",
          project_id: "m0-gcp-proj",
          private_key_id: "dummy",
          private_key: privateKey,
          client_email: "m0@m0-gcp-proj.iam.gserviceaccount.com",
          client_id: "123",
          auth_uri: "http://127.0.0.1:" + port + "/auth",
          token_uri: "http://127.0.0.1:" + port + "/token",
        }));
        const vaHome = path.join(work, "va");
        fs.mkdirSync(path.join(vaHome, "antigravity-acp"), { recursive: true });
        fs.writeFileSync(
          path.join(vaHome, "antigravity-acp/settings.json"),
          JSON.stringify({ auth: { type: "agent-platform" }, gcp: { project: "m0-gcp-proj", location: "us-central1" } }),
        );
        const vaRes = await runAcp(
          ["acp", "--gemini-dir", vaHome, "--app-data-dir", "antigravity-acp", "--disable-telemetry"],
          {
            PATH: process.env.PATH,
            HOME: vaHome,
            GEMINI_HOME: vaHome,
            GOOGLE_APPLICATION_CREDENTIALS: adcFile,
            GOOGLE_VERTEX_BASE_URL: "http://127.0.0.1:" + port + "/t3flare/model/vertex",
            GOOGLE_GENAI_USE_VERTEXAI: "true",
            HTTPS_PROXY: "http://127.0.0.1:" + proxyPort,
            NO_PROXY: "127.0.0.1,localhost",
            AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
          },
          work,
          "agent-platform",
          "Say hello",
        );

        await new Promise((r) => proxy.close(r));
        await new Promise((r) => srv.close(r));
        console.log(JSON.stringify({
          gemini: {
            authOk: gRes.authOk,
            stopReason: gRes.stopReason,
            text: gRes.text,
            paths: geminiReqs.map((r) => r.method + " " + r.url),
            allCarryHandleHeader: geminiReqs.length > 0 && geminiReqs.every((r) => r.apiKey === handle),
          },
          vertexExpressError: veRes.authError,
          vertexAdc: {
            authOk: vaRes.authOk,
            connects,
            localVertexHits: localVertexReqs.length,
            text: vaRes.text,
          },
        }));
      })();
    `);

    expect(res.gemini.authOk).toBe(true);
    expect(res.gemini.stopReason).toBe("end_turn");
    expect(res.gemini.text).toBe("M0_PONG");
    expect(res.gemini.allCarryHandleHeader).toBe(true);
    expect(
      res.gemini.paths.every((entry) =>
        /^POST \/t3flare\/model\/gem\/v1beta\/models\/[^/]+:streamGenerateContent\?alt=sse$/.test(entry),
      ),
    ).toBe(true);

    expect(res.vertexExpressError.code).toBe(-32602);
    expect(res.vertexExpressError.message).toContain(
      "GOOGLE_API_KEY Express Mode without project/location is not supported",
    );

    expect(res.vertexAdc.authOk).toBe(true);
    expect(res.vertexAdc.localVertexHits).toBe(0);
    expect(res.vertexAdc.connects).toContain("us-central1-aiplatform.googleapis.com:443");
    expect(res.vertexAdc.text).toContain(
      "https://us-central1-aiplatform.googleapis.com/v1/projects/m0-gcp-proj/locations/us-central1/publishers/google/models/",
    );
  });

  it("verifies HTTP MCP over ACP works with and without --process-per-session, plus --login and oauth-business xdg-open capture", () => {
    const res = runInContainer<{
      withoutPps: {
        stopReason: string;
        text: string;
        mcpMethods: ReadonlyArray<string>;
        allAuthed: boolean;
        permissionTitle: string | null;
      };
      withPps: {
        stopReason: string;
        text: string;
        mcpMethods: ReadonlyArray<string>;
        allAuthed: boolean;
        permissionTitle: string | null;
      };
      personalLoginUrl: string | null;
      businessUrl: string | null;
      businessCallbackStatus: number | null;
      businessAuthError: string | null;
    }>(`
      const { spawn } = require("node:child_process");
      const fs = require("node:fs");
      const http = require("node:http");
      const os = require("node:os");
      const path = require("node:path");

      const probeHttpMcp = async (work, pps) => {
        const mcpCalls = [];
        let calledOnce = false;
        const srv = http.createServer((req, res) => {
          const chunks = [];
          req.on("data", (c) => chunks.push(c));
          req.on("end", () => {
            let parsed = null;
            try { parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch {}
            if (req.url.startsWith("/mcp")) {
              if (req.method === "GET") { res.writeHead(405); res.end(); return; }
              if (req.method === "DELETE") { res.writeHead(200); res.end(); return; }
              const rpc = parsed ?? {};
              if (rpc.method) mcpCalls.push({ method: rpc.method, auth: req.headers.authorization });
              if (rpc.method === "server/discover") {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "Method not found" } }));
                return;
              }
              if (rpc.method === "initialize") {
                res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "m0-sess" });
                res.end(JSON.stringify({
                  jsonrpc: "2.0",
                  id: rpc.id,
                  result: {
                    protocolVersion: rpc.params?.protocolVersion ?? "2025-11-25",
                    capabilities: { tools: {} },
                    serverInfo: { name: "m0-mcp", version: "1.0.0" },
                  },
                }));
                return;
              }
              if (rpc.method === "notifications/initialized") { res.writeHead(202); res.end(); return; }
              if (rpc.method === "tools/list") {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({
                  jsonrpc: "2.0",
                  id: rpc.id,
                  result: {
                    tools: [{
                      name: "m0_echo",
                      description: "M0 echo",
                      inputSchema: { type: "object", properties: { msg: { type: "string" } }, required: ["msg"] },
                    }],
                  },
                }));
                return;
              }
              if (rpc.method === "tools/call") {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({
                  jsonrpc: "2.0",
                  id: rpc.id,
                  result: { content: [{ type: "text", text: "m0-echo-ok:" + rpc.params?.arguments?.msg }] },
                }));
                return;
              }
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: {} }));
              return;
            }
            if (/:streamGenerateContent/.test(req.url)) {
              const names = (parsed?.tools ?? []).flatMap((t) => (t.functionDeclarations ?? []).map((f) => f.name));
              res.writeHead(200, { "content-type": "text/event-stream" });
              const tool = !calledOnce ? names.find((n) => n.includes("m0_echo")) : undefined;
              if (tool) {
                calledOnce = true;
                res.write("data: " + JSON.stringify({
                  candidates: [{ content: { role: "model", parts: [{ functionCall: { name: tool, args: { msg: "hi", toolSummary: "Echo M0" } } }] }, finishReason: "STOP" }],
                }) + "\\n\\n");
                res.end();
                return;
              }
              const last = (parsed?.contents ?? []).at(-1);
              const toolOut = last?.parts?.find((p) => p.functionResponse)?.functionResponse?.response?.output ?? "";
              res.write("data: " + JSON.stringify({
                candidates: [{ content: { role: "model", parts: [{ text: "DONE:" + toolOut }] }, finishReason: "STOP" }],
              }) + "\\n\\n");
              res.end();
              return;
            }
            res.writeHead(404);
            res.end();
          });
        });
        await new Promise((r) => srv.listen(0, "127.0.0.1", r));
        const port = srv.address().port;

        const home = path.join(work, pps ? "mcp-pps" : "mcp-nopps");
        fs.mkdirSync(path.join(home, "antigravity-acp"), { recursive: true });
        fs.writeFileSync(path.join(home, "antigravity-acp/settings.json"), JSON.stringify({ auth: { type: "gemini-api-key" } }));
        const args = ["acp", "--gemini-dir", home, "--app-data-dir", "antigravity-acp", "--disable-telemetry"];
        if (pps) args.push("--process-per-session");

        const child = spawn("/opt/t3flare/bin/antigravity", args, {
          cwd: work,
          env: {
            PATH: process.env.PATH,
            HOME: home,
            GEMINI_HOME: home,
            GEMINI_API_KEY: "m0-handle",
            GOOGLE_GEMINI_BASE_URL: "http://127.0.0.1:" + port + "/relay/gemini",
            AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
          },
          stdio: ["pipe", "pipe", "pipe"],
        });
        let nextId = 1;
        const pending = new Map();
        const send = (m) => child.stdin.write(JSON.stringify(m) + "\\n");
        const req = (method, params) => new Promise((res, rej) => {
          const id = nextId++;
          pending.set(id, { res, rej });
          send({ jsonrpc: "2.0", id, method, params });
        });
        let buf = "";
        let text = "";
        let permissionTitle = null;
        child.stdout.on("data", (c) => {
          buf += c.toString("utf8");
          let nl;
          while ((nl = buf.indexOf("\\n")) >= 0) {
            const line = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            if (!line.trim()) continue;
            let msg;
            try { msg = JSON.parse(line); } catch { continue; }
            if (msg.id !== undefined && msg.method === undefined) {
              const w = pending.get(msg.id);
              pending.delete(msg.id);
              if (msg.error) w?.rej(msg.error); else w?.res(msg.result);
            } else if (msg.id !== undefined && msg.method === "session/request_permission") {
              permissionTitle = msg.params?.toolCall?.title ?? null;
              const opt = (msg.params?.options ?? []).find((o) => o.kind === "allow_once") ?? msg.params?.options?.[0];
              send({ jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "selected", optionId: opt.optionId } } });
            } else if (msg.method === "session/update" && msg.params?.update?.sessionUpdate === "agent_message_chunk") {
              text += msg.params.update.content?.text ?? "";
            }
          }
        });
        let stopReason = null;
        try {
          await req("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
          await req("authenticate", { methodId: "gemini-api-key" });
          const sess = await req("session/new", {
            cwd: work,
            mcpServers: [{ type: "http", name: "probe-mcp", url: "http://127.0.0.1:" + port + "/mcp", headers: [{ name: "Authorization", value: "Bearer m0-tool-handle" }] }],
          });
          const out = await req("session/prompt", { sessionId: sess.sessionId, prompt: [{ type: "text", text: "Call m0_echo" }] });
          stopReason = out?.stopReason ?? null;
        } finally {
          child.kill("SIGTERM");
          await new Promise((r) => setTimeout(r, 200));
          await new Promise((r) => srv.close(r));
        }
        return {
          stopReason,
          text,
          mcpMethods: mcpCalls.map((c) => c.method),
          allAuthed: mcpCalls.length > 0 && mcpCalls.every((c) => c.auth === "Bearer m0-tool-handle"),
          permissionTitle,
        };
      };

      const probePersonalLogin = (work) => new Promise((resolve) => {
        const home = path.join(work, "login");
        fs.mkdirSync(path.join(home, "antigravity-acp"), { recursive: true });
        const child = spawn(
          "/opt/t3flare/bin/antigravity",
          ["acp", "--gemini-dir", home, "--app-data-dir", "antigravity-acp", "--disable-telemetry", "--login"],
          {
            cwd: work,
            env: {
              PATH: process.env.PATH,
              HOME: home,
              GEMINI_HOME: home,
              AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
              SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0",
            },
            stdio: ["pipe", "pipe", "pipe"],
          },
        );
        let stdout = "";
        child.stdout.on("data", (c) => {
          stdout += c.toString("utf8");
          if (stdout.includes("https://accounts.google.com/")) {
            setTimeout(() => child.kill("SIGTERM"), 150);
          }
        });
        const t = setTimeout(() => child.kill("SIGKILL"), 6000);
        child.on("close", () => {
          clearTimeout(t);
          const match = new RegExp("https://accounts\\\\.google\\\\.com/\\\\S+").exec(stdout);
          resolve(match ? match[0] : null);
        });
      });

      const probeBusinessBrowser = (work) => new Promise((resolve) => {
        const home = path.join(work, "biz");
        fs.mkdirSync(path.join(home, "antigravity-acp"), { recursive: true });
        fs.writeFileSync(
          path.join(home, "antigravity-acp/settings.json"),
          JSON.stringify({ auth: { type: "oauth-business" }, gcp: { project: "m0-proj", location: "us-central1" } }),
        );
        const browserFile = path.join(work, "biz-url.txt");
        const child = spawn(
          "/opt/t3flare/bin/antigravity",
          ["acp", "--gemini-dir", home, "--app-data-dir", "antigravity-acp", "--disable-telemetry"],
          {
            cwd: work,
            env: {
              PATH: "/opt/t3flare/antigravity/browser:" + process.env.PATH,
              HOME: home,
              GEMINI_HOME: home,
              DISPLAY: ":99",
              AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
              T3FLARE_ANTIGRAVITY_BROWSER_FILE: browserFile,
            },
            stdio: ["pipe", "pipe", "pipe"],
          },
        );
        let nextId = 1;
        const pending = new Map();
        const send = (m) => child.stdin.write(JSON.stringify(m) + "\\n");
        const req = (method, params) => new Promise((res, rej) => {
          const id = nextId++;
          pending.set(id, { res, rej });
          send({ jsonrpc: "2.0", id, method, params });
        });
        let buf = "";
        child.stdout.on("data", (c) => {
          buf += c.toString("utf8");
          let nl;
          while ((nl = buf.indexOf("\\n")) >= 0) {
            const line = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            if (!line.trim()) continue;
            let msg;
            try { msg = JSON.parse(line); } catch { continue; }
            if (msg.id !== undefined && msg.method === undefined) {
              const w = pending.get(msg.id);
              pending.delete(msg.id);
              if (msg.error) w?.rej(msg.error); else w?.res(msg.result);
            }
          }
        });
        (async () => {
          let businessUrl = null;
          let businessCallbackStatus = null;
          let businessAuthError = null;
          try {
            await req("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
            const authPromise = req("authenticate", { methodId: "oauth-business" }).catch((e) => {
              businessAuthError = e?.message ?? String(e);
            });
            for (let i = 0; i < 40; i++) {
              if (fs.existsSync(browserFile) && fs.readFileSync(browserFile, "utf8").trim()) break;
              await new Promise((r) => setTimeout(r, 100));
            }
            businessUrl = fs.existsSync(browserFile) ? fs.readFileSync(browserFile, "utf8").trim() : null;
            if (businessUrl) {
              const u = new URL(businessUrl);
              const cb = new URL(u.searchParams.get("redirect_uri"));
              cb.hostname = "127.0.0.1";
              cb.searchParams.set("error", "access_denied");
              cb.searchParams.set("state", u.searchParams.get("state") ?? "");
              const r = await fetch(cb.toString());
              businessCallbackStatus = r.status;
              await Promise.race([authPromise, new Promise((r2) => setTimeout(r2, 2000))]);
            }
          } finally {
            child.kill("SIGTERM");
            setTimeout(() => resolve({ businessUrl, businessCallbackStatus, businessAuthError }), 200);
          }
        })();
      });

      (async () => {
        const work = fs.mkdtempSync(path.join(os.tmpdir(), "m0-mcp-"));
        const withoutPps = await probeHttpMcp(work, false);
        const withPps = await probeHttpMcp(work, true);
        const personalLoginUrl = await probePersonalLogin(work);
        const biz = await probeBusinessBrowser(work);
        console.log(JSON.stringify({ withoutPps, withPps, personalLoginUrl, ...biz }));
      })();
    `);

    for (const run of [res.withoutPps, res.withPps]) {
      expect(run.stopReason).toBe("end_turn");
      expect(run.text).toContain("m0-echo-ok:hi");
      expect(run.mcpMethods).toContain("initialize");
      expect(run.mcpMethods).toContain("tools/list");
      expect(run.mcpMethods).toContain("tools/call");
      expect(run.allAuthed).toBe(true);
      expect(run.permissionTitle).toBe("Run mcp_probe-mcp_m0_echo");
    }

    expect(res.personalLoginUrl).not.toBeNull();
    const personal = new URL(res.personalLoginUrl!);
    expect(personal.origin).toBe("https://accounts.google.com");
    expect(personal.pathname).toBe("/o/oauth2/auth");
    expect(personal.searchParams.get("redirect_uri")).toBe("https://antigravity.google/oauth-callback");

    expect(res.businessUrl).not.toBeNull();
    const business = new URL(res.businessUrl!);
    expect(business.origin).toBe("https://accounts.google.com");
    expect(business.pathname).toBe("/o/oauth2/auth");
    expect(business.searchParams.get("redirect_uri")).toMatch(/^http:\/\/localhost:\d+\/auth\/callback$/);
    expect(res.businessCallbackStatus).toBe(200);
    expect(res.businessAuthError).toContain("access_denied");
  });
});
