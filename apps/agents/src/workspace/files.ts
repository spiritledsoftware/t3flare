// The Workspace DO's file operations for the Environment (step 2a plan, section 2): its own files only (computer's
// SQLite VFS), never the Container. Paths are inside the Workspace (`/workspace/…`); the Environment translates.
import type { Workspace as ComputerWorkspace } from "@cloudflare/computer";
import type { DirEntry, FileKind, FileStat, FoundEntry, FsAnswer, FsError, GrepMatch } from "@t3flare/workspace-client";

const errorOf = (cause: unknown): FsError => {
  const code = (cause as { code?: unknown })?.code;
  const message = cause instanceof Error ? cause.message : String(cause);
  const known = ["ENOENT", "EEXIST", "ENOTDIR", "EISDIR", "ENOTEMPTY", "EINVAL"] as const;
  const fromCode = typeof code === "string" ? known.find((candidate) => candidate === code) : undefined;
  const fromMessage = known.find((candidate) => message.includes(candidate));
  return {
    error: fromCode ?? fromMessage ?? (/not found|no such/i.test(message) ? "ENOENT" : "EIO"),
    message,
  };
};

const run = async <A>(f: () => Promise<A>): Promise<FsAnswer<A>> => {
  try {
    return { ok: await f() };
  } catch (cause) {
    return errorOf(cause);
  }
};

const kindOf = (entry: { readonly isDirectory: boolean; readonly isSymbolicLink: boolean }): FileKind =>
  entry.isSymbolicLink ? "symlink" : entry.isDirectory ? "directory" : "file";

const parentOf = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";

/**
 * The most symlink expansions `realPath` follows for one path. A generous guard against symlink loops (POSIX
 * `SYMLOOP_MAX` is typically 40): a loop is refused with a clear error naming this limit and its value.
 */
const MAX_SYMLINK_HOPS = 40;

/** A slice of a file one Workspace DO reads for another's copy: its bytes, and whether it is the last; or the error. */
export type FileChunk = { readonly bytes: Uint8Array; readonly done: boolean } | { readonly error: string };

export const fileOps = (workspace: ComputerWorkspace) => {
  const fs = workspace.fs;
  return {
    stat: (path: string, follow = true): Promise<FsAnswer<FileStat>> =>
      run(async () => {
        const stat = follow ? await fs.stat(path) : await fs.lstat(path);
        return { kind: kindOf(stat), size: stat.size, mtimeMs: stat.mtime, mode: stat.mode };
      }),
    read: (path: string, range?: { readonly offset: number; readonly length: number }): Promise<FsAnswer<Uint8Array>> =>
      run(async () => {
        const stream = await fs.readFile(
          path,
          range === undefined ? {} : { byteOffset: range.offset, byteLength: range.length },
        );
        const chunks: Array<Uint8Array> = [];
        let total = 0;
        for await (const chunk of stream as AsyncIterable<Uint8Array>) {
          chunks.push(chunk);
          total += chunk.byteLength;
        }
        const out = new Uint8Array(total);
        let at = 0;
        for (const chunk of chunks) {
          out.set(chunk, at);
          at += chunk.byteLength;
        }
        return out;
      }),
    write: (
      path: string,
      data: Uint8Array | string,
      options: { readonly append?: boolean; readonly exclusive?: boolean } = {},
    ): Promise<FsAnswer<null>> =>
      run(async () => {
        await fs.mkdir(parentOf(path), { recursive: true });
        if (options.append === true) {
          // computer's file system has no append. Stream the file's bytes, then the new ones, back into it: computer
          // stages a streamed write's chunks and links them only once the stream ends, so the read finishes first, and
          // the file is never held whole in the isolate's memory. Bytes stay bytes, never decoded as text.
          const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
          const before = await fs.readFile(path).catch((cause: unknown) => {
            if (errorOf(cause).error === "ENOENT") return undefined;
            throw cause;
          });
          if (before === undefined) await fs.writeFile(path, bytes);
          else
            await fs.writeFile(
              path,
              before.pipeThrough(
                new TransformStream<Uint8Array, Uint8Array>({ flush: (controller) => controller.enqueue(bytes) }),
              ),
            );
        } else {
          await fs.writeFile(path, data, options.exclusive === true ? { exclusive: true } : {});
        }
        return null;
      }),
    /**
     * Writes `to` from `readChunk`'s chunks, read in order and streamed into one write: the file is never held whole in
     * memory, and `to` is linked only once every chunk has arrived. The first error, if any.
     */
    copyIn: async (
      to: string,
      chunkBytes: number,
      readChunk: (offset: number, length: number) => Promise<FileChunk>,
    ): Promise<string | undefined> => {
      let offset = 0;
      let failed: string | undefined;
      const chunks = new ReadableStream<Uint8Array>({
        pull: async (controller) => {
          const chunk = await readChunk(offset, chunkBytes);
          if ("error" in chunk) {
            failed = chunk.error;
            controller.error(new Error(chunk.error));
            return;
          }
          offset += chunk.bytes.byteLength;
          if (chunk.bytes.byteLength > 0) controller.enqueue(chunk.bytes);
          if (chunk.done) controller.close();
        },
      });
      const wrote = await run(async () => {
        await fs.mkdir(parentOf(to), { recursive: true });
        await fs.writeFile(to, chunks);
        return null;
      });
      return failed ?? ("ok" in wrote ? undefined : wrote.message);
    },
    readdir: (path: string): Promise<FsAnswer<ReadonlyArray<DirEntry>>> =>
      run(async () => (await fs.readdir(path)).map((entry) => ({ name: entry.name, kind: kindOf(entry) }))),
    mkdir: (path: string, recursive: boolean): Promise<FsAnswer<null>> =>
      run(async () => {
        await fs.mkdir(path, { recursive });
        return null;
      }),
    remove: (
      path: string,
      options: { readonly recursive?: boolean; readonly force?: boolean },
    ): Promise<FsAnswer<null>> =>
      run(async () => {
        await fs.rm(path, { recursive: options.recursive === true, force: options.force === true });
        return null;
      }),
    rename: (from: string, to: string): Promise<FsAnswer<null>> =>
      run(async () => {
        await fs.rename(from, to);
        return null;
      }),
    realPath: (path: string): Promise<FsAnswer<string>> =>
      run(async () => {
        // Resolve symlinks one segment at a time, inside the Workspace, following chains and normalizing `.`/`..`.
        let resolved = "";
        let hops = 0;
        const pending = path.split("/").filter(Boolean);
        while (pending.length > 0) {
          const part = pending.shift()!;
          if (part === ".") continue;
          if (part === "..") {
            resolved = resolved.slice(0, resolved.lastIndexOf("/"));
            continue;
          }
          const candidate = `${resolved}/${part}`;
          const stat = await fs.lstat(candidate);
          if (!stat.isSymbolicLink) {
            resolved = candidate;
            continue;
          }
          hops++;
          if (hops > MAX_SYMLINK_HOPS) {
            const error = new Error(
              `EINVAL: too many levels of symbolic links resolving '${path}' (MAX_SYMLINK_HOPS = ${MAX_SYMLINK_HOPS})`,
            );
            (error as { code?: string }).code = "EINVAL";
            throw error;
          }
          const target = await fs.readlink(candidate);
          const targetParts = target.split("/").filter(Boolean);
          if (target.startsWith("/")) resolved = "";
          pending.unshift(...targetParts);
        }
        return resolved === "" ? "/" : resolved;
      }),
    /** Every match under `directory`, or the first `limit` of them. */
    find: (
      directory: string,
      pattern: string | undefined,
      limit?: number,
    ): Promise<FsAnswer<ReadonlyArray<FoundEntry>>> =>
      run(async () =>
        (
          await fs.find(directory, pattern, {
            ...(limit === undefined ? {} : { limit }),
            exclude: ["**/.git", "**/node_modules"],
          })
        ).map((entry) => ({
          path: entry.path,
          kind: entry.type === "dir" ? "directory" : "file",
        })),
      ),
    grep: (
      pattern: string,
      directory: string,
      options: {
        readonly ignoreCase?: boolean;
        readonly regex?: boolean;
        readonly limit?: number;
        readonly include?: string;
      },
    ): Promise<FsAnswer<ReadonlyArray<GrepMatch>>> =>
      run(async () =>
        (await fs.grep(pattern, directory, options)).map((match) => ({
          path: match.path,
          line: match.line,
          text: match.text,
        })),
      ),
  };
};

/**
 * How many matches one page of `grepPaths` holds. Not a cap on the result: each match carries its line's text into the
 * isolate's 128 MB until its page is read, so the walk takes them a page at a time.
 */
export const GREP_PAGE = 200;

/** The paths of every file under `root` holding `value` (a literal), each once, read a page of matches at a time. */
export const grepPaths = async (
  fs: {
    grep(
      pattern: string,
      path: string,
      options: { readonly regex: boolean; readonly limit: number; readonly offset: number },
    ): Promise<ReadonlyArray<{ readonly path: string }>>;
  },
  value: string,
  root: string,
  page = GREP_PAGE,
): Promise<ReadonlyArray<string>> => {
  const paths = new Set<string>();
  for (let offset = 0; ; offset += page) {
    const matches = await fs.grep(value, root, { regex: false, limit: page, offset });
    for (const match of matches) paths.add(match.path);
    if (matches.length < page) return [...paths];
  }
};
