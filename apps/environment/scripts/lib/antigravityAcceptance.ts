// @effect-diagnostics globalDate:off
// The acceptance test's Antigravity check (SPI-1465, ADR-0051; `scripts/acceptance.ts --antigravity`):
// configures an Antigravity provider instance with `gemini-api-key` (never unattended human Google login in CI),
// runs a real approval-required edit-and-test turn in a fresh Workspace Container, and proves:
// 1. the pinned `antigravity` binary (`CLIS.antigravity.version`) boots in a Cloudflare Container (`router-trace`),
// 2. it relays Gemini API traffic through the Model relay (`GOOGLE_GEMINI_BASE_URL` + `antigravityRelayTargetId`),
// 3. the turn completes and edits the repo with approvals, and
// 4. zero credential leaks appear in the Workspace DO or Container (`/check/leak` scans `endpoint:<relayTargetId>`).
import { ANTIGRAVITY_DEFAULT_MODEL } from "@t3tools/contracts/model";
import { antigravityRelayTargetId } from "@t3flare/models/relay";
import { CLIS } from "@t3flare/sandbox-image/clis";

import {
  admin,
  dispatch,
  itemsOf,
  projectionOf,
  runsOf,
  sendMessage,
  SETTLED,
  sleep,
  threadWindow,
  uuid,
  wsCall,
} from "./client.ts";
import { changed, EDIT_AND_TEST, ensureProject } from "./acpTurn.ts";

export interface AntigravityAcceptanceReport {
  readonly ok: boolean;
  readonly failures: ReadonlyArray<string>;
  readonly [key: string]: unknown;
}

const INSTANCE_ID = "antigravity";

export const antigravityAcceptance = async (cookie: string, apiKey: string): Promise<AntigravityAcceptanceReport> => {
  const failures: Array<string> = [];
  const check = (name: string, ok: boolean, detail?: unknown) => {
    if (!ok) failures.push(`${name}${detail === undefined ? "" : `: ${JSON.stringify(detail).slice(0, 500)}`}`);
    return ok;
  };
  const workspace = `acceptance-antigravity-${Date.now().toString(36)}`;
  const relayTargetId = await antigravityRelayTargetId(INSTANCE_ID);
  const started = Date.now();
  await admin("GET", "/_t3flare/agents/router-trace?clear=1");

  try {
    await wsCall(cookie, "server.updateSettings", {
      patch: {},
      providerInstanceMutation: {
        operation: "upsert",
        instanceId: INSTANCE_ID,
        instance: {
          driver: "antigravity",
          enabled: true,
          config: { authMethod: "gemini-api-key", apiKey },
        },
      },
    });

    const { projectId } = await ensureProject(cookie, workspace);
    const model = {
      instanceId: INSTANCE_ID,
      model: ANTIGRAVITY_DEFAULT_MODEL,
      options: [],
    };
    const threadId = uuid();
    await dispatch(cookie, {
      type: "thread.create",
      commandId: uuid(),
      threadId,
      projectId,
      title: "antigravity approval-required",
      modelSelection: model,
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });

    const before = projectionOf(await threadWindow(cookie, threadId));
    const runsBefore = runsOf(before).length;
    const requestsBefore = new Set<string>((before?.runtimeRequests ?? []).map((r: any) => r.id));
    await sendMessage(cookie, threadId, EDIT_AND_TEST, model);

    const answered: Array<{ id: string; at: number }> = [];
    let projection: any;
    while (Date.now() - started < 10 * 60_000) {
      projection = projectionOf(await threadWindow(cookie, threadId).catch(() => undefined));
      for (const request of (projection?.runtimeRequests ?? []).filter(
        (r: any) => r.status === "pending" && !answered.some((a) => a.id === r.id),
      )) {
        answered.push({ id: request.id, at: Date.now() });
        await dispatch(cookie, {
          type: "runtime-request.respond",
          commandId: uuid(),
          threadId,
          requestId: request.id,
          decision: "accept",
        });
      }
      const runs = runsOf(projection);
      if (runs.length > runsBefore && runs.every((run) => SETTLED.has(run.status))) break;
      await sleep(1500);
    }

    const runs = runsOf(projection).map((run: any) => ({
      id: run.id,
      status: run.status,
      failure: run.failure ?? null,
    }));
    const requests = (projection?.runtimeRequests ?? [])
      .filter((r: any) => !requestsBefore.has(r.id))
      .map((r: any) => ({
        id: r.id,
        kind: r.kind,
        status: r.status,
        decision: r.decision ?? null,
      }));
    const items = itemsOf(projection);
    const diff = await changed(workspace);

    const config = (await wsCall(cookie, "server.getConfig", {})) as { providers?: ReadonlyArray<any> } | undefined;
    const provider = config?.providers?.find((entry: any) => entry.instanceId === INSTANCE_ID);
    const trace = ((await admin("GET", "/_t3flare/agents/router-trace")).json?.entries ?? []) as ReadonlyArray<any>;
    const antigravityTrace = trace.filter((entry) => entry.command === "antigravity");
    const leak = (await admin("POST", `/_t3flare/check/leak?id=${encodeURIComponent(workspace)}`)).json as any;

    check("the turn completed", runs.at(-1)?.status === "completed", runs);
    check(
      "approval requests were asked and each was accepted",
      requests.length > 0 && requests.every((r: any) => r.decision === "accept"),
      requests,
    );
    check("the diff holds the edit", diff.includes("greeting"), diff);
    check(
      "the pinned Antigravity binary booted in a Container",
      provider?.installed === true &&
        provider?.version === CLIS.antigravity.version &&
        antigravityTrace.some((entry) => entry.route === "process"),
      {
        installed: provider?.installed ?? null,
        version: provider?.version ?? null,
        expectedVersion: CLIS.antigravity.version,
        trace: antigravityTrace,
      },
    );
    check(
      "Antigravity authenticated via gemini-api-key and reported models",
      provider?.status === "ready" && provider?.auth?.status === "authenticated" && (provider?.models?.length ?? 0) > 0,
      {
        status: provider?.status ?? null,
        auth: provider?.auth ?? null,
        models: provider?.models?.length ?? 0,
      },
    );
    // Together with the completed Gemini turn and the zero-leak scan below (no Gemini API key in the DO or Container),
    // verifying `endpoint:<relayTargetId>` in `leak.lookedFor` proves the Environment DO resolved the Antigravity Model
    // relay target and scanned for its sealed key.
    check(
      "the Environment DO resolved the Antigravity Model relay target and scanned for its key",
      Array.isArray(leak?.lookedFor) && leak.lookedFor.includes(`endpoint:${relayTargetId}`),
      { relayTargetId, lookedFor: leak?.lookedFor ?? null },
    );
    check(
      "no credential in the Workspace's files or processes",
      (leak?.do ?? []).length === 0 && (leak?.container?.hits ?? []).length === 0 && (leak?.flagged ?? null) === null,
      leak,
    );

    return {
      ok: failures.length === 0,
      failures,
      cli: "antigravity",
      workspace,
      relayTargetId,
      provider:
        provider === undefined
          ? null
          : {
              installed: provider.installed,
              version: provider.version,
              status: provider.status,
              auth: provider.auth,
              models: provider.models?.length ?? 0,
            },
      routerTrace: antigravityTrace,
      turn: {
        threadId,
        runs,
        requests,
        items: items.length,
        diff,
        ms: Date.now() - started,
      },
      leak,
    };
  } finally {
    await admin("POST", `/_t3flare/agents/workspace-stop?id=${encodeURIComponent(workspace)}`).catch(() => undefined);
    await admin("POST", `/_t3flare/agents/workspace-remove?id=${encodeURIComponent(workspace)}`).catch(() => undefined);
    await wsCall(cookie, "server.updateSettings", {
      patch: {},
      providerInstanceMutation: { operation: "remove", instanceId: INSTANCE_ID },
    }).catch(() => undefined);
  }
};
