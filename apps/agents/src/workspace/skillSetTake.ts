// A Workspace's take of the Environment skill set (SPI-1148, ADR-0033, plan §4.1-§4.2; #362 scoped per agent), apart
// from the Durable Object so it is tested with fakes (`test/skillSet.test.ts`); `WorkspaceDO.takeEnvironmentSkills`
// wires it to its storage, the Environment DO, computer's remount inside `blockConcurrencyWhile`, and its own `exec`.
import { agentProjectedFiles, skillSetProblem, SKILLS_MOUNT_ROOT, type SkillSet } from "@t3flare/skills";
import { SKILLS_LOCK_FAILED } from "@t3flare/workspace-client";

import { WORKSPACE_ROOT } from "./constants.ts";

import {
  type ContainerExpectation,
  expectationInput,
  expectationOf,
  parseWait,
  skillsWaitScript,
  type WaitAnswer,
} from "./skillSetWait.ts";
import type { SkillAgentScope } from "@t3flare/skills";

/** How far apart the wait for a running Container's copy looks, in ms (`skillsWaitScript`'s `sleep 0.2`). */
export const SKILLS_LOOK_MS = 200;

/**
 * What the wait's exec may take past its looks: the lock, the reads of the stdin's paths and the exec's dispatch. Only a
 * backstop for a script that hangs; the looks end the wait first.
 */
export const SKILLS_WAIT_MARGIN_MS = 10_000;

/** How many times the wait looks for `waitMs` (`SKILLS_WAIT_SECONDS`, SPI-1364), at least once. */
export const skillsWaitLooks = (waitMs: number): number => Math.max(1, Math.ceil(waitMs / SKILLS_LOOK_MS));

/** What a take answers: whether the set was taken, the hash held, why not, and the Container's copy. */
export interface TakeAnswer {
  readonly taken: boolean;
  readonly hash: string;
  readonly error?: string;
  /** A running Container's copy waited for, or `stopped` (none to wait for). */
  readonly container?: WaitAnswer | "stopped";
}

export interface TakeDeps {
  /** The Workspace, named in the take's log lines. */
  readonly workspace: string;
  readonly store: {
    hash(): string;
    files(): Record<string, string>;
    /** Each held skill's agent scope, by name (#362); empty when every skill is `"all"`. */
    agents(): Readonly<Record<string, SkillAgentScope>>;
    refused(): { readonly hash: string; readonly message: string } | undefined;
    refuse(refusal: { readonly hash: string; readonly message: string }): void;
    clearRefused(): void;
  };
  /** The Environment's set (`environmentSkillSet`); an Environment that predates it rejects, and so does the take. */
  readonly read: () => Promise<unknown>;
  /** Keeps and mounts `set` with the fallback (`mountWithFallback` inside `blockConcurrencyWhile`). */
  readonly mount: (set: SkillSet) => Promise<{ readonly error?: string }>;
  /** Tells the Environment of a refusal (`skillSetRefused`); a failure is logged, never the take's. */
  readonly report: (hash: string, message: string) => Promise<void>;
  readonly awaitContainer: (expectation: ContainerExpectation) => Promise<WaitAnswer | "stopped" | undefined>;
  readonly warn: (line: string) => void;
}

/**
 * Takes the set when `hash` (the Environment's, carried by a turn) differs from the one held. A set refused before is
 * not read again until the hash moves. A set that is no set, or cannot be mounted, is refused, remembered, reported,
 * and the Workspace keeps what the mount fell back to. Then a running Container's copy is waited for.
 */
export const takeSkillSet = async (deps: TakeDeps, hash: string): Promise<TakeAnswer> => {
  const { store } = deps;
  const held = store.hash();
  if (hash === held) return { taken: false, hash: held };
  const refused = store.refused();
  if (refused?.hash === hash) return { taken: false, hash: held, error: refused.message };
  const refuse = async (refusedHash: string, message: string): Promise<TakeAnswer> => {
    store.refuse({ hash: refusedHash, message });
    deps.warn(
      JSON.stringify({
        t3flare: "skills-refused",
        workspace: deps.workspace,
        hash: refusedHash.slice(0, 12),
        message,
      }),
    );
    await deps
      .report(refusedHash, message)
      .catch((error: unknown) =>
        deps.warn(JSON.stringify({ t3flare: "skills-refusal-unreported", error: String(error) })),
      );
    return { taken: false, hash: store.hash(), error: message };
  };
  const set = await deps.read();
  const problem = skillSetProblem(set);
  if (problem !== undefined) {
    const declared = (set as { hash?: unknown } | null)?.hash;
    return refuse(
      typeof declared === "string" && declared !== "" ? declared : hash,
      `The Environment skill set was refused: ${problem}`,
    );
  }
  const valid = set as SkillSet;
  if (valid.hash === held) return { taken: false, hash: held };
  // The Container's copy is the mounted view (#362): files projected one directory per agent, so a scope change alone
  // is a difference the wait looks for, and stale entries are part of the expectation.
  const previous = agentProjectedFiles(store.files(), store.agents());
  const mounted = await deps.mount(valid);
  if (mounted.error !== undefined) return refuse(valid.hash, mounted.error);
  store.clearRefused();
  const container = await deps.awaitContainer(
    await expectationOf(previous, agentProjectedFiles(valid.files, valid.agents)),
  );
  return { taken: true, hash: valid.hash, ...(container === undefined ? {} : { container }) };
};

/** One command as the wait sends it; `onlyIfRunning`, so it never starts a stopped Container. */
export interface WaitCommand {
  readonly script: string;
  readonly stdin: string;
  readonly cwd: string;
  readonly passive: true;
  readonly onlyIfRunning: true;
  readonly timeoutMs: number;
}

/**
 * A running Container's copy of a new set, waited for: nothing when nothing moved; `stopped`, with no command, when the
 * Container is not running; else one passive command that refuses to start one. The running check and the command's
 * send happen in the same tick (computer's connect would start a stopped Container and, after an eviction, renew its
 * lease and idle clock).
 */
export const awaitContainerCopy = async (
  deps: {
    readonly running: () => boolean;
    readonly exec: (command: WaitCommand) => Promise<{ readonly status: string; readonly stdout: string }>;
    readonly warn: (line: string) => void;
    /** How long the wait looks (`SKILLS_WAIT_SECONDS`, SPI-1364), in ms. */
    readonly waitMs: number;
  },
  expectation: ContainerExpectation,
): Promise<WaitAnswer | "stopped" | undefined> => {
  if (expectation.present.length === 0 && expectation.removed.length === 0) return undefined;
  if (!deps.running()) return "stopped";
  const result = await deps
    .exec({
      script: skillsWaitScript(SKILLS_MOUNT_ROOT, skillsWaitLooks(deps.waitMs), SKILLS_LOCK_FAILED),
      stdin: expectationInput(expectation),
      cwd: WORKSPACE_ROOT,
      passive: true,
      onlyIfRunning: true,
      timeoutMs: skillsWaitLooks(deps.waitMs) * SKILLS_LOOK_MS + SKILLS_WAIT_MARGIN_MS,
    })
    .catch((error: unknown) => ({ status: String(error), stdout: "" }));
  if (result.status === "not-running") return "stopped";
  const answer = parseWait(result.stdout);
  if (!answer.caughtUp)
    deps.warn(
      JSON.stringify({
        t3flare: "skills-container-stale",
        looks: answer.looks,
        stale: answer.stale,
        status: result.status,
      }),
    );
  return answer;
};
