// @effect-diagnostics nodeBuiltinImport:off
// SPI-1463 Docker verification (`pnpm run test:docker`): runs the real pinned `agy` 1.5.19 binary through the exact
// launch pipeline (`profileLaunch` -> `processCommand` -> `/opt/t3flare/bin/antigravity`) inside `t3flare-cli-test`
// against a Container-local stand-in `computer.internal` Model relay (no network, no real API key) and proves:
// 1. `T3FLARE_MODEL_HANDLE` is handed to `agy` as `GEMINI_API_KEY` while `T3FLARE_MODEL_HANDLE` itself is unset from
//    `agy`'s environment, and `GOOGLE_GEMINI_BASE_URL` routes Gemini requests to `/t3flare/model/ag-<hash>/v1beta/...`
//    with `x-goog-api-key: <handle>`;
// 2. `conversations/*.db` (via SQLite `VACUUM INTO`, no `-wal`/`-shm`/`-journal`), `brain/`, and `annotations/` are
//    snapshotted to `/workspace/.t3flare/antigravity/` without ever copying `antigravity-oauth-token`, `acp_token.json`,
//    or `plugin-secrets.json`;
// 3. A second Container with a fresh ephemeral home restores `conversations/*.db`, `brain/`, and `annotations/` cleanly
//    and reads Environment skills from `$GEMINI_HOME/config/skills` read-only.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { antigravityRelayTargetId } from "@t3flare/models/relay";
import { PROCESS_SHELL, processCommand } from "@t3flare/sandbox-image/process";
import { agentSkillsMount } from "@t3flare/skills";
import { beforeAll, describe, expect, it } from "vitest";

import { profileLaunch } from "../../src/agents/cliProfiles.ts";
import { buildTestImage, docker, IMAGE, removeMounted } from "./cliHarness.ts";

describe("Antigravity CLI profile & snapshot wrapper in Container (SPI-1463)", () => {
  beforeAll(() => {
    buildTestImage();
  }, 600_000);

  it("routes gemini-api-key through computer.internal with Handle handoff, snapshots SQLite+brain+annotations cleanly without auth files, and restores in a fresh Container", async () => {
    const targetId = await antigravityRelayTargetId("antigravity");
    const handle = "a1b2c3d4".repeat(8);
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "t3flare-agy-prof-ws-"));
    const envSkills = fs.mkdtempSync(path.join(os.tmpdir(), "t3flare-agy-prof-skills-"));

    fs.mkdirSync(path.join(workspace, "repo", ".gemini", "skills", "repo-hello"), { recursive: true });
    fs.writeFileSync(
      path.join(workspace, "repo", ".gemini", "skills", "repo-hello", "SKILL.md"),
      "---\nname: repo-hello\ndescription: Repo skill\n---\n\nHello from Repo.\n",
    );
    fs.mkdirSync(path.join(workspace, ".t3flare"), { recursive: true });
    fs.mkdirSync(path.join(envSkills, "env-hello"), { recursive: true });
    fs.writeFileSync(
      path.join(envSkills, "env-hello", "SKILL.md"),
      "---\nname: env-hello\ndescription: Environment skill\n---\n\nHello from Environment.\n",
    );

    const makeLaunch = (key: string) => {
      const answer = profileLaunch(
        { cli: "antigravity", args: ["acp"], key, cwd: "/w/fixture", env: {}, allowProbe: false },
        {
          readStateFile: () => undefined,
          piExtensionSource: "",
          antigravity: { authMethod: "gemini-api-key", relayTargetId: targetId },
          dotfiles: false,
        },
      );
      if ("refused" in answer) throw new Error(answer.refused);
      const cmd = processCommand({
        marker: key,
        t3Path: "/w/fixture",
        cwd: "/w/fixture",
        argv: answer.argv,
        ...(answer.files === undefined ? {} : { files: answer.files }),
        ...(answer.links === undefined ? {} : { links: answer.links }),
      });
      return { answer, cmd };
    };

    const run1 = makeLaunch("proc-ag-1");
    const run2 = makeLaunch("proc-ag-2");

    try {
      // Container 1: run agy via exact profileLaunch -> processCommand against local stand-in computer.internal:80.
      const script1 = `
          const { spawn, spawnSync } = require("node:child_process");
          const fs = require("node:fs");
          const http = require("node:http");
          const path = require("node:path");

          (async () => {
            const requests = [];
            const srv = http.createServer((req, res) => {
              let body = "";
              req.on("data", (c) => (body += c));
              req.on("end", () => {
                requests.push({
                  method: req.method,
                  url: req.url,
                  apiKey: req.headers["x-goog-api-key"] || null,
                  auth: req.headers["authorization"] || null,
                });
                const isSse = (req.url || "").includes("alt=sse");
                const payload = {
                  candidates: [{ content: { role: "model", parts: [{ text: "hello from relay" }] }, finishReason: "STOP" }],
                  usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4, totalTokenCount: 14 },
                };
                if (isSse) {
                  res.writeHead(200, { "content-type": "text/event-stream" });
                  res.end("data: " + JSON.stringify(payload) + "\\n\\n");
                } else {
                  res.writeHead(200, { "content-type": "application/json" });
                  res.end(JSON.stringify(payload));
                }
              });
            });
            await new Promise((r) => srv.listen(80, "127.0.0.1", r));

            const env = {
              ...process.env,
              ...${JSON.stringify(run1.answer.env)},
              T3FLARE_EXEC: "proc-ag-1",
              T3FLARE_MODEL_HANDLE: ${JSON.stringify(handle)},
            };
            const child = spawn(${JSON.stringify(PROCESS_SHELL)}, ["-c", ${JSON.stringify(run1.cmd)}], {
              env,
              stdio: ["pipe", "pipe", "pipe"],
            });

            let nextId = 1;
            const pending = new Map();
            let buf = "";
            let stderr = "";
            child.stderr.on("data", (c) => (stderr += c.toString("utf8")));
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
                  if (msg.error) w?.reject(msg.error); else w?.resolve(msg.result);
                }
              }
            });
            const rpc = (method, params) => new Promise((resolve, reject) => {
              const id = nextId++;
              pending.set(id, { resolve, reject });
              child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\\n");
            });

            await rpc("initialize", {
              protocolVersion: 1,
              clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
            });
            await rpc("authenticate", { methodId: "gemini-api-key" });
            const created = await rpc("session/new", { cwd: "/w/fixture", mcpServers: [] });

            // Inspect /proc/<pid>/exe and /proc/<pid>/environ to find the real antigravity binary and snapshot worker.
            let agyPid = null;
            let snapPid = null;
            for (const ent of fs.readdirSync("/proc")) {
              if (!/^\\d+$/.test(ent)) continue;
              try {
                const exe = fs.readlinkSync("/proc/" + ent + "/exe");
                if (exe === "/opt/t3flare/antigravity/antigravity") agyPid = ent;
              } catch {}
              try {
                const cmdline = fs.readFileSync("/proc/" + ent + "/cmdline", "utf8");
                if (cmdline.includes("--t3flare-snapshot")) snapPid = ent;
              } catch {}
            }
            const procEnv = agyPid ? fs.readFileSync("/proc/" + agyPid + "/environ", "utf8").split("\\0") : [];
            const hasModelHandle = procEnv.some((e) => e.startsWith("T3FLARE_MODEL_HANDLE="));
            const geminiKeyEntry = procEnv.find((e) => e.startsWith("GEMINI_API_KEY=")) || null;
            const snapEnv = snapPid ? fs.readFileSync("/proc/" + snapPid + "/environ", "utf8").split("\\0") : [];
            const snapHasAnySecret = snapEnv.some(
              (e) => e.startsWith("T3FLARE_MODEL_HANDLE=") || e.startsWith("GEMINI_API_KEY="),
            );

            // Run a prompt so agy contacts GOOGLE_GEMINI_BASE_URL and creates conversation SQLite state.
            let promptResult = null;
            try {
              promptResult = await rpc("session/prompt", {
                sessionId: created.sessionId,
                prompt: [{ type: "text", text: "Say hello" }],
              });
            } catch (err) {
              promptResult = { error: err };
            }

            // Plant brain/annotations artifacts AND synthetic auth files that must NEVER be copied to /workspace.
            const localAcp = "/var/lib/t3flare/cli/proc-ag-1/gemini/antigravity-acp";
            fs.mkdirSync(path.join(localAcp, "conversations"), { recursive: true });
            fs.mkdirSync(path.join(localAcp, "brain", "sess-1"), { recursive: true });
            fs.mkdirSync(path.join(localAcp, "annotations"), { recursive: true });
            spawnSync("/usr/bin/sqlite3", [
              path.join(localAcp, "conversations", "test-conv.db"),
              "PRAGMA journal_mode=WAL; CREATE TABLE t(v TEXT); INSERT INTO t VALUES ('persisted-row');",
            ]);
            fs.writeFileSync(path.join(localAcp, "brain", "sess-1", "note.md"), "brain-data\\n");
            fs.writeFileSync(path.join(localAcp, "annotations", "a.json"), '{"ok":true}\\n');
            fs.writeFileSync(path.join(localAcp, "antigravity-oauth-token"), "SECRET_OAUTH_TOKEN");
            fs.writeFileSync(path.join(localAcp, "brain", "plugin-secrets.json"), "SECRET_PLUGIN_TOKEN");
            fs.writeFileSync(path.join(localAcp, "annotations", "acp_token.json"), "SECRET_ACP_TOKEN");

            // Check read-only Environment skill and Repo skill visibility inside Container 1.
            const skillText = fs.readFileSync("/var/lib/t3flare/cli/proc-ag-1/gemini/config/skills/env-hello/SKILL.md", "utf8");
            const repoSkillText = fs.readFileSync("/w/fixture/.gemini/skills/repo-hello/SKILL.md", "utf8");
            let skillWritable = false;
            try {
              fs.writeFileSync("/var/lib/t3flare/cli/proc-ag-1/gemini/config/skills/env-hello/planted", "x");
              skillWritable = true;
            } catch {}

            // End agy and wait for the detached snapshot worker's final sync and exit.
            const snapRoot = "/workspace/.t3flare/antigravity";
            child.kill("SIGTERM");
            await new Promise((r) => child.on("exit", r));
            const snapExited = () => {
              if (!snapPid) return true;
              try {
                const stat = fs.readFileSync("/proc/" + snapPid + "/stat", "utf8");
                const rparen = stat.lastIndexOf(")");
                return rparen !== -1 && stat[rparen + 2] === "Z";
              } catch {
                return true;
              }
            };
            const snapReady = () =>
              fs.existsSync(path.join(snapRoot, "conversations", "test-conv.db")) &&
              fs.existsSync(path.join(snapRoot, "brain", "sess-1", "note.md")) &&
              fs.existsSync(path.join(snapRoot, "annotations", "a.json"));
            const deadline = Date.now() + 5000;
            while (Date.now() < deadline && (!snapExited() || !snapReady())) {
              await new Promise((r) => setTimeout(r, 50));
            }
            await new Promise((r) => srv.close(r));

            const convFiles = fs.existsSync(path.join(snapRoot, "conversations"))
              ? fs.readdirSync(path.join(snapRoot, "conversations")).sort()
              : [];
            const integrity = spawnSync("/usr/bin/sqlite3", [
              path.join(snapRoot, "conversations", "test-conv.db"),
              "PRAGMA integrity_check; SELECT v FROM t;",
            ], { encoding: "utf8" }).stdout.trim();
            const walk = (dir) => {
              if (!fs.existsSync(dir)) return [];
              const out = [];
              for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
                const p = path.join(dir, ent.name);
                if (ent.isDirectory()) out.push(...walk(p));
                else out.push(path.relative(snapRoot, p));
              }
              return out.sort();
            };

            console.log(JSON.stringify({
              requests,
              agyPid,
              snapPid,
              hasModelHandle,
              geminiKeyMatchesHandle: geminiKeyEntry === "GEMINI_API_KEY=" + ${JSON.stringify(handle)},
              snapHasAnySecret,
              promptResult,
              skillReadable: skillText.includes("Environment skill"),
              repoSkillReadable: repoSkillText.includes("Repo skill"),
              skillWritable,
              convFiles,
              integrity,
              snapFiles: walk(snapRoot),
              stderrTail: stderr.slice(-400),
            }));
          })();
        `;

      const out1 = docker([
        "run",
        "--rm",
        "--network",
        "none",
        "--add-host",
        "computer.internal:127.0.0.1",
        "-v",
        `${workspace}:/workspace`,
        "-v",
        `${envSkills}:${agentSkillsMount("antigravity")}:ro`,
        "--entrypoint",
        "node",
        IMAGE,
        "-e",
        script1,
      ]);
      const res1 = JSON.parse(out1.stdout.trim().split("\n").at(-1)!) as {
        requests: ReadonlyArray<{ method: string; url: string; apiKey: string | null }>;
        agyPid: string | null;
        snapPid: string | null;
        hasModelHandle: boolean;
        geminiKeyMatchesHandle: boolean;
        snapHasAnySecret: boolean;
        skillReadable: boolean;
        repoSkillReadable: boolean;
        skillWritable: boolean;
        convFiles: ReadonlyArray<string>;
        integrity: string;
        snapFiles: ReadonlyArray<string>;
      };

      expect(res1.agyPid).toBeTruthy();
      expect(res1.snapPid).toBeTruthy();
      expect(res1.hasModelHandle).toBe(false);
      expect(res1.geminiKeyMatchesHandle).toBe(true);
      expect(res1.snapHasAnySecret).toBe(false);
      expect(res1.requests.length).toBeGreaterThan(0);
      expect(res1.requests[0]!.url).toMatch(new RegExp(`^/t3flare/model/${targetId}/v1beta/models/`));
      expect(res1.requests[0]!.apiKey).toBe(handle);
      expect(res1.skillReadable).toBe(true);
      expect(res1.repoSkillReadable).toBe(true);
      expect(res1.skillWritable).toBe(false);
      expect(res1.convFiles).toContain("test-conv.db");
      expect(res1.convFiles.some((f) => f.endsWith("-wal") || f.endsWith("-shm") || f.endsWith("-journal"))).toBe(
        false,
      );
      expect(res1.integrity).toBe("ok\npersisted-row");
      expect(res1.snapFiles).toContain("brain/sess-1/note.md");
      expect(res1.snapFiles).toContain("annotations/a.json");
      expect(res1.snapFiles.join("\n")).not.toMatch(/antigravity-oauth-token|plugin-secrets\.json|acp_token\.json/);

      // Container 2: fresh ephemeral home restores conversations, brain, and annotations from /workspace/.t3flare/antigravity.
      const script2 = `
          const { spawn, spawnSync } = require("node:child_process");
          const fs = require("node:fs");
          const path = require("node:path");

          (async () => {
            const env = {
              ...process.env,
              ...${JSON.stringify(run2.answer.env)},
              T3FLARE_EXEC: "proc-ag-2",
              T3FLARE_MODEL_HANDLE: ${JSON.stringify(handle)},
            };
            const child = spawn(${JSON.stringify(PROCESS_SHELL)}, ["-c", ${JSON.stringify(run2.cmd)}], {
              env,
              stdio: ["pipe", "pipe", "pipe"],
            });
            let nextId = 1;
            const pending = new Map();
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
                  if (msg.error) w?.reject(msg.error); else w?.resolve(msg.result);
                }
              }
            });
            const rpc = (method, params) => new Promise((resolve, reject) => {
              const id = nextId++;
              pending.set(id, { resolve, reject });
              child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\\n");
            });

            await rpc("initialize", {
              protocolVersion: 1,
              clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
            });

            const localAcp = "/var/lib/t3flare/cli/proc-ag-2/gemini/antigravity-acp";
            const restoredRow = spawnSync("/usr/bin/sqlite3", [
              path.join(localAcp, "conversations", "test-conv.db"),
              "SELECT v FROM t;",
            ], { encoding: "utf8" }).stdout.trim();
            const restoredBrain = fs.readFileSync(path.join(localAcp, "brain", "sess-1", "note.md"), "utf8").trim();
            const restoredAnn = fs.readFileSync(path.join(localAcp, "annotations", "a.json"), "utf8").trim();
            child.kill("SIGTERM");
            await new Promise((r) => child.on("exit", r));

            console.log(JSON.stringify({ restoredRow, restoredBrain, restoredAnn }));
          })();
        `;

      const out2 = docker([
        "run",
        "--rm",
        "--network",
        "none",
        "-v",
        `${workspace}:/workspace`,
        "-v",
        `${envSkills}:${agentSkillsMount("antigravity")}:ro`,
        "--entrypoint",
        "node",
        IMAGE,
        "-e",
        script2,
      ]);
      const res2 = JSON.parse(out2.stdout.trim().split("\n").at(-1)!) as {
        restoredRow: string;
        restoredBrain: string;
        restoredAnn: string;
      };
      expect(res2).toEqual({
        restoredRow: "persisted-row",
        restoredBrain: "brain-data",
        restoredAnn: '{"ok":true}',
      });
    } finally {
      removeMounted(workspace);
      fs.rmSync(envSkills, { recursive: true, force: true });
    }
  }, 180_000);
});
