// The Container's file operations run their real scripts here, in bash on this machine, which stands in for the
// Container; the "Workspace DO" side of the stage is the same disk.
// @effect-diagnostics nodeBuiltinImport:off
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ContainerAccess, ContainerFiles, GREP_OUTPUT_BYTES, LISTING_BYTES } from "./container-files.ts";
import { HostFailure } from "./failure.ts";

const hasRg = spawnSync("rg", ["--version"]).status === 0;

// The Container's GNU coreutils and findutils (`stat --printf`, `realpath -e`, `find -printf`), which a macOS host
// lacks; CI runs Linux and never skips.
const hasGnuTools =
  process.env["CI"] !== undefined ||
  (spawnSync("stat", ["--version"]).status === 0 && spawnSync("find", ["--version"]).status === 0);

const access: ContainerAccess = {
  patterns: async () => ["**/node_modules"],
  running: () => true,
  run: async (script, env) => {
    const ran = spawnSync("bash", ["-c", script], {
      encoding: "utf8",
      env: { ...process.env, ...env },
      // Above node's 1 MiB default, so a grep's whole bounded output arrives.
      maxBuffer: 64 * 1024 * 1024,
    });

    return { exitCode: ran.status, stdout: ran.stdout, stderr: ran.stderr };
  },
};

const files = (over: ContainerAccess = access) =>
  new ContainerFiles(
    over,
    {
      read: async (path) => new Uint8Array(readFileSync(path)),
      write: async (path, bytes) => {
        mkdirSync(join(path, ".."), { recursive: true });
        writeFileSync(path, bytes);
      },
      remove: async (path) => rmSync(path, { force: true }),
    },
    join(root, ".stage"),
  );

/** The failure `operation` ends with: its code and message. */
const failure = async (operation: Promise<unknown>) => {
  try {
    await operation;
  } catch (cause) {
    if (cause instanceof HostFailure) return { code: cause.wire.code, message: cause.wire.message };

    throw cause;
  }

  throw new Error("it did not fail");
};

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "container-files-"));
  mkdirSync(join(root, "pkg/node_modules/effect"), { recursive: true });
  writeFileSync(join(root, "pkg/node_modules/effect/package.json"), '{"name":"effect"}\n');
  writeFileSync(join(root, "pkg/index.ts"), "export const a = 1;\nexport const b = 2;\n");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("the Container's file operations", () => {
  it.skipIf(!hasGnuTools)(
    "replace a file read before keeping its mode, and refuse if it changed since read",
    async () => {
      const container = files();
      const script = join(root, "run.sh");
      writeFileSync(script, "echo old\n");
      chmodSync(script, 0o755);

      await container.readFile(script);
      await container.writeFile(script, new TextEncoder().encode("echo new\n"), false);
      expect(readFileSync(script, "utf8")).toBe("echo new\n");
      expect(statSync(script).mode & 0o777).toBe(0o755);

      const path = join(root, "pkg/index.ts");
      await container.readFile(path);
      writeFileSync(path, "changed meanwhile\n");
      expect((await failure(container.writeFile(path, new TextEncoder().encode("edited\n"), false))).code).toBe(
        "invalid",
      );
      expect(readFileSync(path, "utf8")).toBe("changed meanwhile\n");
    },
  );

  it.skipIf(!hasGnuTools)(
    "find applies exact glob and exclude limits below directories with glob characters and spaces",
    async () => {
      mkdirSync(join(root, "app/[slug]/my dir"), { recursive: true });
      writeFileSync(join(root, "app/[slug]/my dir/page.tsx"), "");

      expect(
        await files().find(join(root, "app/[slug]"), "**/*.tsx", {
          limit: 10,
          exclude: ["**/node_modules/**", "**/my dir/**"],
        }),
      ).toEqual([]);
      expect(await files().find(join(root, "app/[slug]"), "**/*.tsx", { limit: 10, exclude: [] })).toEqual([
        { path: join(root, "app/[slug]/my dir/page.tsx"), type: "file" },
      ]);
    },
  );
});

describe("grep's bounds (SPI-1361)", () => {
  it.skipIf(!hasRg)("takes any context, showing the lines the file has", async () => {
    const path = join(root, "pkg/index.ts");
    const found = await files().grep("const b", path, {
      ignoreCase: false,
      regex: false,
      context: 1_000_000_000,
      limit: 10,
      include: undefined,
      exclude: [],
    });
    // A walk over the whole range (2·10⁹ slots) would take far longer than the test's timeout.
    expect(found.items[0]?.context?.map((line) => line.line)).toEqual([1, 2]);
  });

  // A 50,000-line file whose every line matches makes ripgrep emit more than GREP_OUTPUT_BYTES of events (each line its
  // own match event, of well over 100 bytes), which the bound must cut. The limit's event count (1,000,000 matches at
  // context 1) stays far above the line count, so the byte bound cuts first. Context 1 keeps the items' walk small.
  it.skipIf(!hasRg)(
    "reads at most GREP_OUTPUT_BYTES of ripgrep's events, whatever the limit and context, naming the cut",
    async () => {
      const path = join(root, "big.txt");
      writeFileSync(path, "match this line\n".repeat(50_000));
      const found = await files().grep("match", path, {
        ignoreCase: false,
        regex: false,
        context: 1,
        limit: 1_000_000,
        include: undefined,
        exclude: [],
      });
      expect(found.items.length).toBeGreaterThan(0);
      expect(found.items.length).toBeLessThan(50_000);
      // Each event is a JSON object of well over 64 bytes, so the matches read fit the byte bound.
      expect(found.items.length * 64).toBeLessThan(GREP_OUTPUT_BYTES);
      // The cut is named, with its value (SPI-1394).
      expect(found.cut).toBe(
        "the search read only the first 4 MiB of ripgrep's output, the Container's fixed grep read limit",
      );
    },
  );
});

describe("a listing's byte bound (SPI-1364)", () => {
  const answering = (stdout: string): ContainerAccess => ({
    patterns: async () => ["**/node_modules"],
    running: () => true,
    run: async () => ({ exitCode: 0, stdout, stderr: "" }),
  });

  it("fails a listing that reached the bound, saying so, rather than answering it cut", async () => {
    const line = "f\tsome-file-name.txt\n";
    const over = answering(line.repeat(Math.ceil((LISTING_BYTES + 1) / line.length)).slice(0, LISTING_BYTES + 1));
    for (const listing of [
      files(over).readdir("/workspace/repo/node_modules"),
      files(over).find("/workspace/repo/node_modules", "**", { limit: 1_000_000, exclude: [] }),
    ])
      expect(await failure(listing)).toMatchObject({
        message: expect.stringContaining(`The listing is more than ${LISTING_BYTES} bytes`),
      });
  });
});
