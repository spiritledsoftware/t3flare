// Shadow of `t3code/apps/server/src/peer/PeerNameLookup.ts` (ADR-0001).
//
// Stock `PeerLinks` isolates peer DNS lookups in a spawned Node child process and binds an `undici` HTTP/1.1
// dispatcher via `createRequire("undici")` so stalled libuv DNS lookups cannot starve other outbound requests.
// In the Environment DO (workerd), there is no Node child process, no `undici`, and no libuv DNS threadpool:
// workerd's native `globalThis.fetch` already resolves DNS asynchronously off-thread.
import * as Context from "effect/Context";

export interface PeerNameResolver {
  readonly lookup: (...args: ReadonlyArray<unknown>) => Promise<ReadonlyArray<unknown>>;
  readonly concurrent: number;
}

export const Resolver = Context.Reference<PeerNameResolver | undefined>("t3/peer/PeerNameLookup/Resolver", {
  defaultValue: () => undefined,
});

export const WORKER_CONCURRENT = 1;

export const makeWorkerResolver = () => ({
  lookup: () => Promise.resolve([]),
  concurrent: 1,
  close: () => {},
  pid: () => undefined,
});

export const make = () => ({
  lookup: () => {},
});

export const makeFetch = () => ({
  fetch: ((input, init) => globalThis.fetch(input, init)) as typeof globalThis.fetch,
  close: () => Promise.resolve(),
});
