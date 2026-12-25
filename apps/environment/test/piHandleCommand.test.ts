// @effect-diagnostics nodeBuiltinImport:off
// SPI-1170: the image's pi launcher and handle command (`apps/sandbox-image/image/t3flare-pi`, `t3flare-pi-handle`) are
// shell, so what they restate is checked against its TypeScript sources here; what they do is `test:docker`'s
// (`piRelay.docker.test.ts`) and the stage's (`scripts/p1170.ts`). That they name every program by its absolute path is
// `launchPaths.test.ts`'s, with the rest of the launch path (SPI-1209).
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import { MODEL_HANDLE_ENV, modelRelayUrl } from "@t3flare/models/relay";
import { describe, expect, it } from "vitest";

import { PI_HANDLE_HOLDERS } from "../src/agents/cliProfiles.ts";

const image = path.resolve(import.meta.dirname, "../../sandbox-image/image");
const read = (name: string) => fs.readFileSync(path.join(image, name), "utf8");

describe("pi's launcher and handle command", () => {
  it("keeps pi's launcher aligned with MODEL_HANDLE_ENV and the relay host", () => {
    const script = read("t3flare-pi");
    expect(script).toContain(MODEL_HANDLE_ENV);
    expect(script).toContain(`relay_host=${new URL(modelRelayUrl("x")).hostname}`);
  });

  it("adds the relay's host to no_proxy and NO_PROXY, each keeping its own entries, and leaves `*` as it is", () => {
    // The launcher with its last line (the exec) printing the two values it would set instead.
    const script = read("t3flare-pi").replace(/^exec .*$/m, `printf '%s|%s' "$lower" "$upper"`);
    const run = (env: Record<string, string>) => {
      const result = spawnSync("/bin/sh", ["-c", script], { env: { PATH: "/usr/bin:/bin", ...env }, encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
      return result.stdout;
    };
    expect(run({})).toBe("computer.internal|computer.internal");
    expect(run({ NO_PROXY: "example.org" })).toBe("example.org,computer.internal|example.org,computer.internal");
    expect(run({ no_proxy: "a.example" })).toBe("a.example,computer.internal|a.example,computer.internal");
    expect(run({ no_proxy: "a.example", NO_PROXY: "b.example,.c.example" })).toBe(
      "a.example,computer.internal|b.example,.c.example,computer.internal",
    );
    expect(run({ NO_PROXY: "*" })).toBe("*|*");
    expect(run({ no_proxy: "*", NO_PROXY: "b.example" })).toBe("*|b.example,computer.internal");
    expect(run({ no_proxy: "", NO_PROXY: "b.example" })).toBe("computer.internal|b.example,computer.internal");
  });

  it("takes the handle only from the holder whose command line starts as PI_HANDLE_HOLDERS says", () => {
    const script = read("t3flare-pi-handle");
    const words = /if \[ "\$words" = "([^"]+) " \]/.exec(script)?.[1];
    expect(words).toBeDefined();
    expect(PI_HANDLE_HOLDERS).toEqual([`${words} --mode rpc`]);
    expect(script).toContain(MODEL_HANDLE_ENV);
  });
});
