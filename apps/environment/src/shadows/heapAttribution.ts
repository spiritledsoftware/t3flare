// Shadow of `t3code/apps/server/src/observability/HeapAttribution.ts` (ADR-0001).
//
// Stock `HeapAttribution` polls `node:v8.getHeapStatistics()` every 1 s (3,600 ticks/hr) and tracks
// every open span in a `Map` to log Node desktop heap spikes. In workerd `node:v8` heap statistics
// are unavailable/stubbed, so the timer and per-span map add overhead and retention risk with no signal.
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type * as Tracer from "effect/Tracer";

export const make = (
  tracer: Tracer.Tracer,
  _heapUsed?: () => number,
): Effect.Effect<{ readonly tracer: Tracer.Tracer; readonly run: Effect.Effect<void, never, Scope.Scope> }> =>
  Effect.succeed({ tracer, run: Effect.void });
