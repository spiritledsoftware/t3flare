// The Container desktop's command and shim (SPI-1447, ADR-0050): the image's `container-desktop` and `agent-desktop`
// name the values `@t3flare/sandbox-image/desktop` names, every command carries its display and bus, and no preview is
// refused its port. Then `container-desktop` runs for real, on another display, ports and state directory, where the
// desktop's packages are installed (the image's apt list: Xvfb, openbox, dbus, at-spi2-core, x11vnc, websockify) and
// the image's noVNC page is at `NOVNC.dir` (websockify will not start without it); skipped elsewhere, as in CI, whose
// runner has none of them.
// @effect-diagnostics nodeBuiltinImport:off
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { NOVNC } from "@t3flare/sandbox-image/desktop";
import { afterAll, describe, expect, it } from "vitest";

const image = path.resolve(import.meta.dirname, "../../sandbox-image/image");
const SCRIPT = path.join(image, "container-desktop");

const has = (command: string) => spawnSync("bash", ["-c", `command -v ${command}`]).status === 0;
const installed =
  ["Xvfb", "openbox", "dbus-daemon", "dbus-send", "x11vnc", "websockify", "xdpyinfo", "ss"].every(has) &&
  fs.existsSync(NOVNC.dir);

describe.skipIf(!installed)("container-desktop, run", () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "container-desktop-"));
  const env = {
    ...process.env,
    CONTAINER_DESKTOP_DISPLAY: ":87",
    CONTAINER_DESKTOP_STATE: state,
    CONTAINER_DESKTOP_VNC_PORT: "15987",
    CONTAINER_DESKTOP_VIEW_PORT: "16087",
    CONTAINER_DESKTOP_SCREENSHOTS: path.join(state, "screenshots"),
    // As a command's, a Terminal's or a CLI agent's: the desktop's processes must not carry it.
    T3FLARE_EXEC: "proc-desktop-test",
  };
  const run = (...args: string[]) => spawnSync(SCRIPT, args, { env, encoding: "utf8", timeout: 60_000 });
  const pids = () =>
    Object.fromEntries(
      ["bus", "xvfb", "openbox", "x11vnc", "websockify"].map((part) => [
        part,
        fs.readFileSync(path.join(state, `${part}.pid`), "utf8").trim(),
      ]),
    );

  afterAll(() => {
    run("stop");
    fs.rmSync(state, { recursive: true, force: true });
  });

  it("starts every part once, however many ensures race, and says where to watch it once", async () => {
    const racing = await Promise.all(
      [1, 2, 3].map(
        () =>
          new Promise<string>((resolve) => {
            const child = spawn(SCRIPT, ["ensure", "--notice-if-started"], { env });
            let out = "";
            child.stdout.on("data", (chunk: Buffer) => (out += chunk));
            child.on("close", (code: number) => resolve(`${code}:${out}`));
          }),
      ),
    );
    expect(racing.every((result) => result.startsWith("0:"))).toBe(true);
    expect(racing.filter((result) => result.includes("Watch it at http://16087.t3flare.internal/"))).toHaveLength(1);
    expect(run("status").status).toBe(0);
  });

  it("starts nothing twice: a second ensure keeps every pid, and says where to watch it", () => {
    const before = pids();
    const again = run("ensure");
    expect(again.status).toBe(0);
    expect(again.stdout).toContain("Watch it at http://16087.t3flare.internal/vnc.html?autoconnect=1&resize=scale");
    expect(again.stdout).toContain(`agent-desktop screenshot --screen 0 ${state}/screenshots/<timestamp>.png`);
    expect(run("ensure", "--notice-if-started").stdout).toBe("");
    expect(pids()).toEqual(before);
  });

  it("runs each part in a session of its own, without the command's marker: nothing counts it or holds for it", () => {
    for (const pid of Object.values(pids())) {
      const environ = fs.readFileSync(`/proc/${pid}/environ`, "utf8");
      expect(environ).not.toContain("T3FLARE_EXEC=");
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const session = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[3];
      expect(session).toBe(pid);
    }
  });

  it("restarts a part that died, and only that part", () => {
    const before = pids();
    process.kill(Number(before["openbox"]), "SIGKILL");
    spawnSync("sleep", ["0.3"]);
    expect(run("status").status).toBe(3);
    expect(run("ensure", "--notice-if-started").stdout).toContain("Watch it at");
    const after = pids();
    expect(after["openbox"]).not.toBe(before["openbox"]);
    expect({ ...after, openbox: "" }).toEqual({ ...before, openbox: "" });
  });

  it("restarts every part after the display when the display died, and keeps the bus", () => {
    const before = pids();
    process.kill(Number(before["xvfb"]), "SIGKILL");
    spawnSync("sleep", ["0.3"]);
    expect(run("ensure", "--notice-if-started").stdout).toContain("Watch it at");
    const after = pids();
    expect(after["bus"]).toBe(before["bus"]);
    for (const part of ["xvfb", "openbox", "x11vnc", "websockify"]) expect(after[part]).not.toBe(before[part]);
    expect(run("status").status).toBe(0);
  });

  it("stops every part", () => {
    const before = pids();
    expect(run("stop").status).toBe(0);
    expect(run("status").status).toBe(3);
    for (const pid of Object.values(before)) expect(fs.existsSync(`/proc/${pid}`)).toBe(false);
  });
});
