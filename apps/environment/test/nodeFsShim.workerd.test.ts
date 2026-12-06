// @effect-diagnostics nodeBuiltinImport:off
// The `node:fs` shim's descriptors on real DO SQLite: an open with Node's numeric flags reads the file it opens
// (t3's `readThemeFileGuarded` opens Environment themes with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`), where it once
// read numeric flags as `w` and emptied the file.
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import * as NodeFS from "node:fs";
import { describe, expect, it } from "vitest";

import * as store from "../src/platform/stateStore.ts";
import * as fs from "../src/shims/node-fs.ts";
import * as fsp from "../src/shims/node-fs-promises.ts";
import * as lockfile from "../src/shims/proper-lockfile.ts";

declare global {
  namespace Cloudflare {
    interface Env {
      readonly TEST_OBJECTS: DurableObjectNamespace;
    }
  }
}

const inObject = <T>(name: string, run: () => T | Promise<T>) =>
  runInDurableObject(env.TEST_OBJECTS.getByName(name), async (_instance, state) => {
    store.bindStateStorage({ sql: state.storage.sql, transactionSync: (f) => state.storage.transactionSync(f) });
    return run();
  });

const GUARDED_READ =
  NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0) | (NodeFS.constants.O_NONBLOCK ?? 0);

/** t3's `readThemeFileGuarded`, minus its error handling. */
const guardedRead = (path: string): string => {
  const fd = fs.openSync(path, GUARDED_READ);
  try {
    const info = fs.fstatSync(fd);
    const contents = new Uint8Array(info.size);
    let offset = 0;
    while (offset < contents.length) {
      const read = fs.readSync(fd, contents, offset, contents.length - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    return new TextDecoder().decode(contents.subarray(0, offset));
  } finally {
    fs.closeSync(fd);
  }
};

describe("node:fs shim descriptors", () => {
  it("reads a file opened with numeric read-only flags, and leaves it whole", async () => {
    await inObject("numeric-read", () => {
      store.mkdir("/t3/themes", { recursive: true });
      fs.writeFileSync("/t3/themes/a.json", '{"name":"A"}');
      expect(guardedRead("/t3/themes/a.json")).toBe('{"name":"A"}');
      expect(fs.readFileSync("/t3/themes/a.json", "utf8")).toBe('{"name":"A"}');
      // t3 keys a theme's background image on it (`findThemeBackground`).
      expect(typeof fs.lstatSync("/t3/themes/a.json").mtimeNs).toBe("bigint");
    });
  });

  it("refuses a missing file and, with O_NOFOLLOW, a symlink", async () => {
    await inObject("numeric-refusals", () => {
      store.mkdir("/t3/themes", { recursive: true });
      expect(() => fs.openSync("/t3/themes/missing.json", GUARDED_READ)).toThrow(/ENOENT/);
      fs.writeFileSync("/t3/themes/real.json", "{}");
      fs.symlinkSync("/t3/themes/real.json", "/t3/themes/link.json");
      if (NodeFS.constants.O_NOFOLLOW !== undefined)
        expect(() => fs.openSync("/t3/themes/link.json", GUARDED_READ)).toThrow(/ELOOP/);
    });
  });

  it("creates, truncates and appends as the numeric write flags say", async () => {
    await inObject("numeric-write", () => {
      const { O_WRONLY, O_CREAT, O_EXCL, O_TRUNC, O_APPEND } = NodeFS.constants;
      store.mkdir("/t3/w", { recursive: true });
      fs.closeSync(fs.openSync("/t3/w/f", O_WRONLY | O_CREAT | O_EXCL));
      expect(() => fs.openSync("/t3/w/f", O_WRONLY | O_CREAT | O_EXCL)).toThrow(/EEXIST/);
      fs.writeFileSync("/t3/w/f", "kept");
      fs.closeSync(fs.openSync("/t3/w/f", O_WRONLY | O_APPEND));
      expect(fs.readFileSync("/t3/w/f", "utf8")).toBe("kept");
      fs.closeSync(fs.openSync("/t3/w/f", O_WRONLY | O_TRUNC));
      expect(fs.readFileSync("/t3/w/f", "utf8")).toBe("");
      expect(() => fs.openSync("/t3/w", "a")).toThrow(/EISDIR/);
      expect(() => fs.openSync("/t3/w", O_WRONLY | O_CREAT)).toThrow(/EISDIR/);
      expect(() => fs.openSync("/t3/w", "wx")).toThrow(/EEXIST/);
    });
  });

  it("answers the callback forms t3 calls on the State directory: realpath and stat", async () => {
    await inObject("callbacks", async () => {
      store.mkdir("/t3/c", { recursive: true });
      fs.writeFileSync("/t3/c/f", "abc");
      fs.symlinkSync("/t3/c/f", "/t3/c/link");
      const realpath = (path: string) =>
        new Promise<string>((resolve, reject) =>
          fs.realpath(path, (error: Error | null, resolved?: string) => (error ? reject(error) : resolve(resolved!))),
        );
      const stat = (path: string) =>
        new Promise<{ size: number }>((resolve, reject) =>
          fs.stat(path, (error: Error | null, stats?: { size: number }) => (error ? reject(error) : resolve(stats!))),
        );
      expect(await realpath("/t3/c/link")).toBe("/t3/c/f");
      expect((await stat("/t3/c/f")).size).toBe(3);
      await expect(stat("/t3/c/missing")).rejects.toThrow(/ENOENT/);
      // As t3's usage reader calls it: promisified, with options.
      expect(
        (await new Promise<{ size: number }>((resolve) => fs.stat("/t3/c/f", {}, (_error, stats) => resolve(stats))))
          .size,
      ).toBe(3);
      expect(fs.constants).toBe(NodeFS.constants);
    });
  });

  it("reads sequentially from the descriptor's position when none is given", async () => {
    await inObject("sequential-read", () => {
      store.mkdir("/t3/r", { recursive: true });
      fs.writeFileSync("/t3/r/f", "abcdef");
      const fd = fs.openSync("/t3/r/f", "r");
      const buffer = new Uint8Array(4);
      expect(fs.readSync(fd, buffer, 0, 4, null)).toBe(4);
      expect(fs.readSync(fd, buffer, 0, 4, 1)).toBe(4);
      expect(new TextDecoder().decode(buffer)).toBe("bcde");
      expect(fs.readSync(fd, buffer, { position: null })).toBe(2);
      expect(new TextDecoder().decode(buffer.subarray(0, 2))).toBe("ef");
      fs.closeSync(fd);
    });
  });

  it("reports the object's 10 GB, less what its database takes, as the State directory's space (SPI-1368)", async () => {
    await inObject("statfs", async () => {
      const before = await fsp.statfs();
      expect(before.blocks * before.bsize).toBeLessThanOrEqual(10_000_000_000);
      expect(before.bfree * before.bsize).toBeLessThanOrEqual(10_000_000_000 - store.databaseSize());
      store.mkdir("/t3/big", { recursive: true });
      fs.writeFileSync("/t3/big/f", new Uint8Array(4 * 1024 * 1024));
      const after = await fsp.statfs();
      expect(after.blocks).toBe(before.blocks);
      expect(after.bavail).toBeLessThan(before.bavail);
    });
  });

  it("watches a State directory path with a watcher that never fires, and closes it (t3's themes folder, v0.1.13)", async () => {
    await inObject("watch", () => {
      const events: Array<unknown> = [];
      const watcher = fs.watch("/t3/userdata/themes", (event: unknown) => events.push(event));
      watcher.on("error", (error: unknown) => events.push(error));
      expect(() => watcher.close()).not.toThrow();
      expect(events).toEqual([]);
    });
  });

  it("answers callback lstat and exclusive linkSync on the State directory (v0.1.14)", async () => {
    await inObject("lstat-and-link", async () => {
      store.mkdir("/t3/l", { recursive: true });
      fs.writeFileSync("/t3/l/src", "payload");
      fs.symlinkSync("/t3/l/src", "/t3/l/sym");
      const lstat = (path: string) =>
        new Promise<{ isSymbolicLink(): boolean; isFile(): boolean }>((resolve, reject) =>
          fs.lstat(path, (error: Error | null, stats?: { isSymbolicLink(): boolean; isFile(): boolean }) =>
            error ? reject(error) : resolve(stats!),
          ),
        );
      expect((await lstat("/t3/l/sym")).isSymbolicLink()).toBe(true);
      expect((await lstat("/t3/l/src")).isFile()).toBe(true);
      await expect(lstat("/t3/l/missing")).rejects.toThrow(/ENOENT/);

      fs.linkSync("/t3/l/src", "/t3/l/lock");
      expect(fs.readFileSync("/t3/l/lock", "utf8")).toBe("payload");
      expect(() => fs.linkSync("/t3/l/src", "/t3/l/lock")).toThrow(/EEXIST/);
      expect(() => fs.linkSync("/t3/l/missing", "/t3/l/other")).toThrow(/ENOENT/);
      expect(() => fs.linkSync("/t3/l", "/t3/l/dirlink")).toThrow(/EPERM/);
    });
  });

  it("provides in-isolate mutual exclusion in the proper-lockfile shim over State directory paths (v0.1.14)", async () => {
    await inObject("proper-lockfile", async () => {
      store.mkdir("/t3/themes", { recursive: true });
      const lockOpts = { lockfilePath: "/t3/themes/.t3-theme-publish.lock" };
      const release = await lockfile.lock("/t3/themes", lockOpts);
      expect(await lockfile.check("/t3/themes", lockOpts)).toBe(true);
      await expect(lockfile.lock("/t3/themes", lockOpts)).rejects.toMatchObject({ code: "ELOCKED" });
      await release();
      expect(await lockfile.check("/t3/themes", lockOpts)).toBe(false);
      // Default key matches `${file}.lock`, and `resetLocks` clears held locks after a warm-isolate DO reset.
      const implicit = await lockfile.lock("/t3/themes");
      await expect(lockfile.lock("/t3/themes", { lockfilePath: "/t3/themes.lock" })).rejects.toMatchObject({
        code: "ELOCKED",
      });
      lockfile.resetLocks();
      expect(await lockfile.check("/t3/themes")).toBe(false);
      await implicit();
      // Missing target fails ENOENT when realpath is enabled (default), succeeds when realpath: false.
      await expect(lockfile.lock("/t3/themes/missing")).rejects.toThrow(/ENOENT/);
      const releaseNoRealpath = await lockfile.lock("/t3/themes/missing", { realpath: false });
      await releaseNoRealpath();
    });
  });
});
