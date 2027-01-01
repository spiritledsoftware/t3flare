// @effect-diagnostics globalFetch:off globalConsole:off cryptoRandomUUID:off globalDate:off
// computer's `WorkspaceProxy` (the Container's egress back to its Workspace DO, `ctx.exports.WorkspaceProxy`) with more
// paths, which computer's proxy answers 404 (it forwards only `/api` and its connect callbacks):
//
// - the git credential helper's token request (`CREDENTIAL_PATH`, ADR-0013), passed to the Workspace DO as a bodiless GET
//   (there is no `/t3flare/model-key` route: it answers 404 as any unknown path);
// - the CLI agents' model relay (`/t3flare/model/<endpointId>/…`, SPI-1167): the Workspace DO checks the process's model
//   handle and gets the endpoint's target from the Environment DO; the request is streamed from here to the endpoint
//   and its answer back, so no Durable Object holds a long stream. Each answer's class goes back to the Workspace DO as
//   the process's last answer (SPI-1172).
//
// Addressed as computer's proxy addresses its host.
import { WorkspaceProxy as ComputerWorkspaceProxy } from "@cloudflare/computer";
import { isRelayTargetId, MODEL_RELAY_PREFIX, MODEL_ROUTED_ID } from "@t3flare/models/relay";

import { type EnvironmentDO, environmentStub, limitsSender, usageSender } from "./environment.ts";
import { handleModelRelay, isModelRelayPath, workspaceRelayDeps } from "./workspace/modelRelay.ts";
import { handleOpenCodeConsole, isOpenCodeConsolePath } from "./workspace/opencodeConsole.ts";
import { CREDENTIAL_PATH, type WorkspaceDO } from "./workspace/WorkspaceDO.ts";

/** The Worker's bindings the proxy reads: computer's `WorkspaceProxy` types its `env` as `unknown`. */
interface ProxyEnv {
  readonly ENVIRONMENT: DurableObjectNamespace<EnvironmentDO>;
  readonly [binding: string]: unknown;
}

export class WorkspaceProxy extends ComputerWorkspaceProxy {
  override async fetch(request: Request): Promise<Response> {
    const pathname = new URL(request.url).pathname;
    const modelRelay = isModelRelayPath(pathname);
    const opencodeConsole = isOpenCodeConsolePath(pathname);
    if (pathname !== CREDENTIAL_PATH && !modelRelay && !opencodeConsole) return super.fetch(request);
    const { binding, id, name } = this.ctx.props;
    // SAFETY: computer types the proxy's `env` as `unknown`; it is this Worker's env, which `ProxyEnv` describes.
    const env = this.env as ProxyEnv;
    // SAFETY: the binding computer's props name is the Workspace DOs' (`WORKSPACE_BINDING`), a namespace of `WorkspaceDO`
    // when the Worker binds it, else absent.
    const namespace = env[binding] as DurableObjectNamespace<WorkspaceDO> | undefined;
    if (namespace === undefined) return new Response("", { status: 500 });
    const named = name === undefined || name === "" ? undefined : namespace.idFromName(name);
    const target = named !== undefined && named.toString() === id ? named : namespace.idFromString(id);
    const workspace = namespace.get(target);
    if (modelRelay) {
      // SPI-1172: each answer reported to the Workspace DO, for the CLI wrapper's view of a failed turn.
      return handleModelRelay(
        request,
        workspaceRelayDeps(workspace, {
          fetch: (upstream) => fetch(upstream),
          log: (event) => console.log(JSON.stringify(event)),
          now: () => Date.now(),
          // Each answer's usage, kept by the Environment for t3's Usage page (SPI-1173).
          usage: usageSender(this.ctx, () => environmentStub(env.ENVIRONMENT)),
          // Each answer's limit windows (its rate-limit headers), kept by the Environment for t3's limit meters (SPI-1174).
          limits: limitsSender(this.ctx, () => environmentStub(env.ENVIRONMENT)),
        }),
      ).catch((error: unknown) => {
        // The route logs its own failures; this is what escaped it, with what the path names (never a value).
        const segment = pathname.slice(MODEL_RELAY_PREFIX.length).split("/", 1)[0] ?? "";
        const endpoint = isRelayTargetId(segment) || segment === MODEL_ROUTED_ID ? segment : null;
        console.warn(
          JSON.stringify({
            t3flare: "model-relay-failed",
            endpoint,
            handle: null,
            error: error instanceof Error ? error.name : "error",
          }),
        );
        return new Response("t3flare: the model relay failed\n", { status: 502 });
      });
    }
    if (opencodeConsole) {
      return handleOpenCodeConsole(request, {
        refresh: (input) => workspace.opencodeConsoleRefresh(input),
        fetch: (upstream) => fetch(upstream),
        log: (event) => console.log(JSON.stringify(event)),
        now: () => Date.now(),
      }).catch((error: unknown) => {
        console.warn(
          JSON.stringify({
            t3flare: "opencode-console-failed",
            error: error instanceof Error ? error.name : "error",
          }),
        );
        return new Response(JSON.stringify({ error: "bad_gateway" }), {
          status: 502,
          headers: { "content-type": "application/json", "cache-control": "no-store" },
        });
      });
    }
    return workspace.fetch(new Request(request.url, { method: "GET" }));
  }
}
