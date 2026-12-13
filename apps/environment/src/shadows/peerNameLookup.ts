// Shadow of `t3code/apps/server/src/peer/PeerNameLookup.ts` (ADR-0001).
//
// Stock `PeerLinks` isolates peer DNS lookups in a spawned Node child process and binds an `undici` HTTP/1.1
// dispatcher via `createRequire("undici")` so stalled libuv DNS lookups cannot starve other outbound requests.
// In the Environment DO (workerd), there is no Node child process, no `undici`, and no libuv DNS threadpool:
// workerd's native `globalThis.fetch` already resolves DNS asynchronously off-thread.
import type * as NodeDns from "node:dns";
import type * as NodeNet from "node:net";

import * as Context from "effect/Context";

export interface PeerNameResolver {
  readonly lookup: (host: string, options: NodeDns.LookupAllOptions) => Promise<ReadonlyArray<NodeDns.LookupAddress>>;
  readonly concurrent: number;
}

export const Resolver = Context.Reference<PeerNameResolver | undefined>("t3/peer/PeerNameLookup/Resolver", {
  defaultValue: () => undefined,
});

export const WORKER_CONCURRENT = 1;

export const makeWorkerResolver = (_host: {
  readonly executable: string;
  readonly isExecutable: boolean;
  readonly environment: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly idleTimeoutMs?: number;
  readonly onWorkerExit?: (pid: number | undefined) => void;
}) => ({
  lookup: (_host: string, _options: NodeDns.LookupAllOptions): Promise<ReadonlyArray<NodeDns.LookupAddress>> =>
    Promise.resolve([]),
  concurrent: 1,
  close: () => {},
  pid: (): number | undefined => undefined,
});

export const make = (_resolver: PeerNameResolver, _now: () => number) => ({
  lookup: ((_hostname, _options, callback) => {
    callback(null, "", 4);
  }) as NodeNet.LookupFunction,
});

export const makeFetch = (_lookup: NodeNet.LookupFunction, _proxy?: unknown) => ({
  fetch: ((input, init) => globalThis.fetch(input, init)) as typeof globalThis.fetch,
  close: () => Promise.resolve(),
});
