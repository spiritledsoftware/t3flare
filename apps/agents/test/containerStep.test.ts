// Proves `ContainerStep` and `runBoundedExit` deadline invariants:
// - A hung `deps.exec()` trips `deadlineMs`, releases `hold()`, clears `inFlight()`, calls `used()`, and kills a
//   late-resolving `ContainerExec` without unhandled rejections (preventing permanent `starting` wedges and hold leaks).
// - `runBoundedExit` (used by `WorkspaceDO.#sandboxWorks()` and `#ensureSkillsLocked()`) bounds both `start()` and
//   `exitCode`, killing the process on timeout even if `start()` resolves after the deadline.
import { describe, expect, it } from "vitest";

import {
  type BoundedContainerProcess,
  type ContainerExec,
  ContainerStep,
  runBoundedExit,
  type StepState,
} from "../src/workspace/containerStep.ts";

const memoryStorage = () => {
  const map = new Map<string, unknown>();
  return {
    get: <T>(key: string): T | undefined => map.get(key) as T | undefined,
    put: <T>(key: string, value: T): void => {
      map.set(key, value);
    },
  };
};

describe("ContainerStep deadline over hung exec()", () => {
  it("trips deadlineMs when deps.exec() hangs, releases hold(), clears inFlight(), and kills a late-resolving exec", async () => {
    let holds = 0;
    let usedCalls = 0;
    let killed = 0;
    let resolveExec!: (exec: ContainerExec) => void;
    let rejectOutput!: (err: Error) => void;

    const step = new ContainerStep<StepState>({
      key: "step",
      exec: () =>
        new Promise<ContainerExec>((resolve) => {
          resolveExec = resolve;
        }),
      hold: () => {
        holds++;
        return () => {
          holds--;
        };
      },
      used: async () => {
        usedCalls++;
      },
      storage: memoryStorage(),
      attempt: async (runtime, attemptsBefore, run) => {
        const res = await run(["bash", "-c", "true"], "", 30);
        return { runtime, outcome: res.ended, attempts: attemptsBefore + 1, at: 1 };
      },
      failed: (runtime, attempts) => ({ runtime, outcome: "exec-failed", attempts, at: 1 }),
    });

    const state = await step.ensure("rt-1");
    expect(state).toEqual({ runtime: "rt-1", outcome: "deadline", attempts: 1, at: 1 });
    expect(holds).toBe(0);
    expect(step.inFlight()).toBe(false);
    expect(usedCalls).toBe(1);

    // Late resolution of `deps.exec()` must immediately kill the orphaned process and suppress output rejections.
    resolveExec({
      output: new Promise((_, reject) => {
        rejectOutput = reject;
      }),
      kill: () => {
        killed++;
        rejectOutput(new Error("killed"));
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(killed).toBe(1);
    expect(holds).toBe(0);
  });

  it("suppresses unhandled rejection if deps.exec() rejects after deadlineMs", async () => {
    let holds = 0;
    let rejectExec!: (err: Error) => void;
    const step = new ContainerStep<StepState>({
      key: "step",
      exec: () =>
        new Promise<ContainerExec>((_, reject) => {
          rejectExec = reject;
        }),
      hold: () => {
        holds++;
        return () => {
          holds--;
        };
      },
      used: async () => undefined,
      storage: memoryStorage(),
      attempt: async (runtime, attemptsBefore, run) => {
        const res = await run(["bash", "-c", "true"], "", 20);
        return { runtime, outcome: res.ended, attempts: attemptsBefore + 1, at: 1 };
      },
      failed: (runtime, attempts) => ({ runtime, outcome: "exec-failed", attempts, at: 1 }),
    });

    const state = await step.ensure("rt-2");
    expect(state.outcome).toBe("deadline");
    expect(holds).toBe(0);
    rejectExec(new Error("late connect failure"));
    await new Promise((r) => setTimeout(r, 10));
  });
});

describe("runBoundedExit", () => {
  it("times out a hung start() and kills the process if start() resolves late", async () => {
    let killSignal: number | undefined;
    let resolveStart!: (proc: BoundedContainerProcess) => void;
    let rejectExit!: (err: Error) => void;

    const result = await runBoundedExit(
      () =>
        new Promise<BoundedContainerProcess>((resolve) => {
          resolveStart = resolve;
        }),
      25,
    );
    expect(result).toEqual({ ended: "timedOut" });

    resolveStart({
      exitCode: new Promise((_, reject) => {
        rejectExit = reject;
      }),
      kill: (sig) => {
        killSignal = sig;
        rejectExit(new Error("killed"));
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(killSignal).toBe(9);
  });

  it("times out a hung exitCode and kills the running process", async () => {
    let killSignal: number | undefined;
    const result = await runBoundedExit(
      async () => ({
        exitCode: new Promise<number>(() => undefined),
        kill: (sig) => {
          killSignal = sig;
        },
      }),
      25,
    );
    expect(result).toEqual({ ended: "timedOut" });
    expect(killSignal).toBe(9);
  });

  it("distinguishes normal exit, start failure, and exitCode failure", async () => {
    expect(await runBoundedExit(async () => ({ exitCode: Promise.resolve(0), kill: () => undefined }), 500)).toEqual({
      ended: "exit",
      exitCode: 0,
    });
    expect(
      await runBoundedExit(async () => {
        throw new Error("container stopped");
      }, 500),
    ).toMatchObject({ ended: "failed", phase: "start" });
    expect(
      await runBoundedExit(
        async () => ({ exitCode: Promise.reject(new Error("stream reset")), kill: () => undefined }),
        500,
      ),
    ).toMatchObject({ ended: "failed", phase: "exit" });
  });
});
