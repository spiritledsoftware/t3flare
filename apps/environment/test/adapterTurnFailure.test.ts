// When submitTurn fails, the durable adapter must clear the turn and restore thread idle / session ready status.
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { MessageId, NodeId, ProviderSessionId, RunAttemptId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Stream from "effect/Stream";
import { afterEach, describe, expect, it } from "vitest";

import { bindEnvironmentServices, type EnvironmentServices } from "../src/agents/bindings.ts";
import { makePiDurableAdapter } from "../src/provider/adapter.ts";
import type { StaticHeaderMcpRoutes } from "../src/t3/mcpGateway.ts";
import { t3Tables } from "./fixtures/workspaces.ts";

afterEach(() => bindEnvironmentServices(undefined as unknown as EnvironmentServices));

describe("PiDurableAdapter startTurn failure status", () => {
  it("resets thread status to idle and session status to ready when no turns remain", async () => {
    const sql = t3Tables();
    const session = {
      open: async () => ({ busy: false }),
      submitTurn: async () => {
        throw new Error("submit failed");
      },
      abort: async () => ({ aborted: true }),
    };
    bindEnvironmentServices({
      sql,
      agents: {
        SESSIONS: {
          idFromName: (name: string) => name,
          get: () => session,
        },
      },
    } as unknown as EnvironmentServices);

    const instanceId = ProviderInstanceId.make("pi-durable-status-test");
    const adapter = makePiDurableAdapter(
      instanceId,
      { read: () => Effect.succeed(undefined) } as unknown as McpProviderSessions.McpProviderSessions["Service"],
      { isInternalSettings: () => Effect.succeed(false) } as unknown as StaticHeaderMcpRoutes["Service"],
      { bytes: () => Effect.succeed(null), extractedText: () => Effect.succeed(null) },
      { enabled: () => false, locate: () => undefined },
    );
    const threadId = ThreadId.make("thread-status-test");
    const modelSelection = { instanceId, model: "default" };
    const runtimePolicy = {
      runtimeMode: "approval-required",
      interactionMode: "default",
      cwd: "/w/app",
    } as ProviderAdapter.ProviderAdapterRuntimePolicy;

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* adapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("session-status-test"),
            modelSelection,
            runtimePolicy,
          });
          const events: Array<ProviderAdapter.ProviderAdapterEvent> = [];
          yield* runtime.events.pipe(
            Stream.runForEach((event) =>
              Effect.sync(() => {
                events.push(event);
              }),
            ),
            Effect.forkScoped,
          );
          const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
          const now = yield* DateTime.now;
          const turnInput = {
            appThread: {
              lineage: { relationshipToParent: null },
              delegatedFrom: null,
              createdAt: now,
              updatedAt: now,
            },
            threadId,
            runId: RunId.make("run:status-test"),
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: RunAttemptId.make("attempt:status-test"),
            rootNodeId: NodeId.make("node:status-test"),
            providerThread,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("message:status-test"),
              text: "test prompt",
              attachments: [],
            },
            modelSelection,
            runtimePolicy,
          } as unknown as ProviderAdapter.ProviderAdapterTurnInput;
          const result = yield* Effect.exit(runtime.startTurn(turnInput));
          expect(Exit.isFailure(result)).toBe(true);
          for (
            let attempt = 0;
            attempt < 100 &&
            !events.some(
              (event) => event.type === "provider_session.updated" && event.providerSession.status === "ready",
            );
            attempt++
          )
            yield* Effect.sleep("5 millis");

          const threadEvents = events.filter(
            (event): event is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "provider_thread.updated" }> =>
              event.type === "provider_thread.updated",
          );
          const sessionEvents = events.filter(
            (event): event is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "provider_session.updated" }> =>
              event.type === "provider_session.updated",
          );
          expect(threadEvents.some((event) => event.providerThread.status === "active")).toBe(true);
          expect(sessionEvents.some((event) => event.providerSession.status === "running")).toBe(true);
          expect(threadEvents.at(-1)?.providerThread.status).toBe("idle");
          expect(sessionEvents.at(-1)?.providerSession.status).toBe("ready");
        }),
      ),
    );
  });
});
