// acpCheck's canary lives in the process-wide env: concurrent checks must not overwrite, clear, or observe each
// other's planted value.
import { afterEach, describe, expect, it } from "vitest";

import { withProcessCanary } from "../src/host/acpCheck.ts";

const original = process.env.T3FLARE_CANARY;

afterEach(() => {
  if (original === undefined) delete process.env.T3FLARE_CANARY;
  else process.env.T3FLARE_CANARY = original;
});

describe("acpCheck canary serialization", () => {
  it("serializes concurrent checks and restores the environment", async () => {
    delete process.env.T3FLARE_CANARY;
    const seen: Array<string | undefined> = [];
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const first = withProcessCanary("canary-one", async () => {
      seen.push(process.env.T3FLARE_CANARY);
      await gate;
      seen.push(process.env.T3FLARE_CANARY);
      return 1;
    });
    let secondDone = false;
    const second = withProcessCanary("canary-two", async () => {
      seen.push(process.env.T3FLARE_CANARY);
      secondDone = true;
      return 2;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(secondDone).toBe(false);
    expect(process.env.T3FLARE_CANARY).toBe("canary-one");
    releaseFirst();
    expect(await Promise.all([first, second])).toEqual([1, 2]);
    expect(seen).toEqual(["canary-one", "canary-one", "canary-two"]);
    expect(process.env.T3FLARE_CANARY).toBeUndefined();
  });

  it("releases the next waiter when a check fails", async () => {
    delete process.env.T3FLARE_CANARY;
    const failed = withProcessCanary("gone", async () => {
      throw new Error("boom");
    });
    const next = withProcessCanary("next", async () => process.env.T3FLARE_CANARY);
    await expect(failed).rejects.toThrow("boom");
    expect(await next).toBe("next");
    expect(process.env.T3FLARE_CANARY).toBeUndefined();
  });
});
