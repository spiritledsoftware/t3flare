// In-memory Durable Object KV storage shared by the Environment tests: structured-cloned values, an optional failing
// write hook, and the map's own views for leak scans and storage assertions.
export const memoryKv = () => {
  const map = new Map<string, unknown>();
  let failPut: ((key: string) => boolean) | undefined;
  return {
    map,
    failWhen: (test: ((key: string) => boolean) | undefined) => void (failPut = test),
    get: <T>(key: string): T | undefined => map.get(key) as T | undefined,
    put: <T>(key: string, value: T) => {
      if (failPut?.(key) === true) throw new Error("storage write failed");
      map.set(key, structuredClone(value));
    },
    delete: (key: string) => map.delete(key),
    has: (key: string) => map.has(key),
    entries: () => [...map.entries()],
    keys: () => [...map.keys()],
    list: () => map[Symbol.iterator](),
  };
};
