// The inline changes queue script must handle a malformed authorization URL without leaving the card busy.
import { runInNewContext } from "node:vm";

import { describe, expect, it } from "vitest";

import { CHANGES_SCRIPT } from "../src/harness/pageChanges.ts";

type Listener = (...args: Array<unknown>) => unknown;

const element = () => {
  const listeners = new Map<string, Array<Listener>>();
  const attributes = new Map<string, string>();
  return {
    dataset: {} as Record<string, string>,
    disabled: false,
    hidden: false,
    textContent: "",
    value: "",
    classList: { add: () => undefined, remove: () => undefined, toggle: () => undefined },
    setAttribute: (name: string, value: string) => void attributes.set(name, value),
    addEventListener: (type: string, listener: Listener) => {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    },
    querySelector: (_selector: string): unknown => null,
    querySelectorAll: (_selector: string): Array<unknown> => [],
    click: async () => {
      for (const listener of listeners.get("click") ?? []) await listener();
    },
  };
};

describe("CHANGES_SCRIPT malformed authorization URL", () => {
  it("clears the card's busy state and reports the error", async () => {
    const card = element();
    card.dataset.changeCard = "change-1";
    card.dataset.changeEntity = "harness";
    const status = element();
    const approve = element();
    approve.dataset.changeAction = "approve";
    const queue = element();
    card.querySelector = (selector: string) => {
      if (selector === "[data-change-status]") return status;
      return null;
    };
    card.querySelectorAll = (selector: string) => (selector === "button[data-change-action]" ? [approve] : []);
    queue.querySelectorAll = (selector: string) => (selector.includes("data-change-card") ? [card] : []);
    const document = {
      querySelector: (selector: string) => {
        if (selector === "[data-change-queue]") return queue;
        if (selector === "button[data-approve-all]") return null;
        return null;
      },
      querySelectorAll: () => [],
    };
    const notified: Array<[string, string]> = [];
    let assigned = "";
    const context = {
      document,
      URL,
      csrf: "token",
      freshToken: async () => false,
      notify: (tone: string, message: string) => void notified.push([tone, message]),
      setRevision: () => undefined,
      busy: () => undefined,
      location: {
        assign: (url: string) => {
          assigned = url;
        },
      },
      fetch: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ status: "applied", authorizationUrl: "http://[malformed" }),
        clone: () => ({ text: async () => "" }),
      }),
    };
    runInNewContext(CHANGES_SCRIPT, context);
    await expect(approve.click()).resolves.toBeUndefined();
    expect(approve.disabled).toBe(false);
    expect(notified).toEqual([["err", "The sign-in URL is invalid; not opened."]]);
    expect(assigned).toBe("");
    expect(status.textContent).toBe("");
  });
});
