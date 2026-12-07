// t3's PTY seam env allowlist (step 2b, ADR-0021, review F0): drops credentials before opening a Container terminal.
import { describe, expect, it } from "vitest";

import { filterTerminalEnv } from "../src/terminal/ptyAdapter.ts";

describe("the terminal env", () => {
  it("keeps terminal, locale and t3's keys, and drops anything named like a credential", () => {
    const { env, droppedCredentials } = filterTerminalEnv({
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
      NO_COLOR: "1",
      T3CODE_PROJECT_ROOT: "/w/demo",
      T3CODE_WORKTREE_PATH: "/w/.wt/demo/x",
      PATH: "/usr/bin",
      HOME: "/t3/home",
      MODEL_PROXY_API_KEY: "sk-secret",
      GITHUB_TOKEN: "ghs_x",
      T3CODE_AUTH_TOKEN: "x",
      fish_features: "no-query-term",
    });
    expect(env).toEqual({
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
      NO_COLOR: "1",
      T3CODE_PROJECT_ROOT: "/w/demo",
      T3CODE_WORKTREE_PATH: "/w/.wt/demo/x",
    });
    expect(droppedCredentials).toEqual(["MODEL_PROXY_API_KEY", "GITHUB_TOKEN", "T3CODE_AUTH_TOKEN"]);
  });
});
