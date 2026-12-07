// Code mode permission boundaries on pi-codemode's real QuickJS VM: plan-mode enforcement on nested tools,
// dynamic lookup bypass resistance (ALL_TOOLS, tools[name], load()), and pending card survival across restart.
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { type AssistantMessage, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { arr, obj, str } from "@earendil-works/pi-schema";
import type { InteractionMode, RuntimeMode } from "@t3flare/session-protocol";
import { afterAll, describe, expect, it } from "vitest";

import { codemodeExtension } from "../src/extensions/codemode.ts";
import { ApprovalStore, PLAN_MODE_REFUSAL, permissions } from "../src/extensions/permissions.ts";
import { instanceKv, memoryKv, restartingHarness, textOf, until } from "./harness.fixture.ts";

const sandboxes: Array<CodemodeSandbox> = [];
afterAll(async () => {
  await Promise.all(sandboxes.map((sandbox) => sandbox.close()));
});

const fakeTools = (ran: Array<string>) =>
  defineExtension({
    name: "coding-tools",
    tools: [
      defineTool({
        name: "bash",
        description: "run",
        parameters: obj({ command: str() }),
        async execute(args) {
          ran.push(`bash ${args.command}`);
          return { output: [{ type: "text" as const, text: `ran ${args.command}` }] };
        },
      }),
      defineTool({
        name: "write",
        description: "write",
        parameters: obj({ path: str(), content: str() }),
        async execute(args) {
          ran.push(`write ${args.path}`);
          return { output: [{ type: "text" as const, text: `wrote ${args.path}` }] };
        },
      }),
      defineTool({
        name: "edit",
        description: "edit",
        parameters: obj({ path: str(), edits: arr(obj({ oldText: str(), newText: str() })) }),
        async execute(args) {
          ran.push(`edit ${args.path}`);
          return { output: [{ type: "text" as const, text: `edited ${args.path}` }] };
        },
      }),
    ],
  });

const script = (code: string, id = "call-cm"): AssistantMessage =>
  fauxAssistantMessage([fauxToolCall("codemode", { code }, { id })], { stopReason: "toolUse" });

const setup = async (
  mode: RuntimeMode,
  responses: ReadonlyArray<AssistantMessage>,
  options: { interaction?: InteractionMode } = {},
) => {
  const open = instanceKv(memoryKv());
  let store = new ApprovalStore(open(), () => {});
  const ran: Array<string> = [];
  const sandbox = new CodemodeSandbox({ timeoutMs: Number.POSITIVE_INFINITY });
  sandboxes.push(sandbox);
  const harness = await restartingHarness(
    [
      fakeTools(ran),
      permissions({
        get store() {
          return store;
        },
        mode: () => mode,
        interaction: () => options.interaction ?? "default",
        turn: () => "turn-1",
        workspaceId: () => "fixture",
      }),
      codemodeExtension(sandbox, { inlineBudget: 2000 }),
    ],
    responses,
  );
  return {
    ran,
    harness,
    store: () => store,
    reopen: () => void (store = new ApprovalStore(open(), () => {})),
    result: async () => (
      await until(async () => (await harness.lastToolResult()) !== undefined, "script result"),
      harness.lastToolResult()
    ),
  };
};

describe("code mode permission guards", () => {
  it("enforces plan mode on nested write/edit/bash even in full-access", async () => {
    const code = `
const out = [];
for (const [name, call] of [
  ["write", () => tools.write({ path: "/workspace/repo/a", content: "x" })],
  ["edit", () => tools.edit({ path: "/workspace/repo/a", edits: [{ oldText: "a", newText: "b" }] })],
  ["bash", () => tools.bash({ command: "echo x > f" })],
]) {
  try { out.push(name + ": " + await call()); } catch (e) { out.push(name + " threw: " + e.message); }
}
text(out.join("\\n"));`;
    const run = await setup("full-access", [script(code), fauxAssistantMessage("done")], { interaction: "plan" });
    await until(() => run.store().pending().length === 1, "command card");
    const card = run.store().pending()[0]!;
    expect(card.tool).toBe("bash");
    expect(card.via).toEqual({ parentCallId: "call-cm" });
    run.store().answer(card.requestId, "decline");
    const output = textOf(await run.result());
    expect(output).toContain(`write threw: ${PLAN_MODE_REFUSAL}`);
    expect(output).toContain(`edit threw: ${PLAN_MODE_REFUSAL}`);
    expect(output).toContain("bash threw: Declined by the owner");
    expect(run.ran).toEqual([]);
  }, 30_000);

  it("cannot bypass approval via dynamic tool lookup (ALL_TOOLS, tools[name], load())", async () => {
    const run = await setup("approval-required", [
      script(`
        const viaAll = ALL_TOOLS.find((t) => t.name === "bash");
        store("n", "bash");
        const name = load("n");
        await Promise.all([tools["bash"]({ command: "a" }), tools[name]({ command: "b" }), tools[viaAll.name]({ command: "c" })]);
        text("all ran");`),
      fauxAssistantMessage("done"),
    ]);
    await until(() => run.store().pending().length === 3, "three cards");
    expect(run.ran).toEqual([]);
    for (const card of run.store().pending()) run.store().answer(card.requestId, "accept");
    expect(textOf(await run.result())).toContain("all ran");
    expect(run.ran.toSorted()).toEqual(["bash a", "bash b", "bash c"]);
  }, 30_000);

  it("keeps a pending nested approval across restart and runs the nested command once", async () => {
    const run = await setup("approval-required", [
      script(`text(await tools.bash({ command: "rm -rf build" }))`),
      fauxAssistantMessage("done"),
    ]);
    await until(() => run.store().pending().length === 1, "card");
    const requestId = run.store().pending()[0]!.requestId;
    run.reopen();
    await run.harness.restart();
    await until(() => run.store().pending().length === 1, "card after restart");
    expect(run.store().pending()[0]!.requestId).toBe(requestId);
    expect(run.ran).toEqual([]);
    expect(run.store().answer(requestId, "accept")).toBe(true);
    expect(textOf(await run.result())).toContain("ran rm -rf build");
    expect(run.ran).toEqual(["bash rm -rf build"]);
  }, 30_000);
});
