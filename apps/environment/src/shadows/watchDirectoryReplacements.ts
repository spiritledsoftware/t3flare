// Shadow of `t3code/apps/server/src/watchDirectoryReplacements.ts` (ADR-0001).
//
// In the Environment DO, the State directory (`/t3`) lives in this single DO's SQLite (`stateStore.ts`),
// so no external process can swap symlinks or replace directories behind t3's back. Stock
// `watchDirectoryPath` runs `Stream.tick("1 second")` calling `fs.readLink` + `fs.stat` on every
// watched directory (7,200 SQLite reads/hr per watcher) and retries whenever `fs.watch` ends.
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

export const watchDirectoryReplacements = <R>(
  _watchParent: (ready: Deferred.Deferred<void>) => Stream.Stream<unknown, unknown>,
  watchChild: Stream.Stream<void, never, R>,
) => watchChild;

export const watchDirectoryEntry = (_path: string, ready: Deferred.Deferred<void>) =>
  Stream.fromEffect(Deferred.succeed(ready, undefined)).pipe(Stream.drain);

export const watchDirectoryPath = (
  _directory: string,
  _watchChild: Stream.Stream<void>,
  _consumeMissingObservation: Effect.Effect<boolean>,
): Stream.Stream<void> => Stream.empty;
