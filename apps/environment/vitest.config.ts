// Vitest on Node (ADR-0019), in two projects: `node` for the pure pieces (against Node's own SQLite where
// SQL matters), and `workerd` for the platform pieces against real Durable Object storage, through
// @cloudflare/vitest-plugin.
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { configDefaults, defineConfig, defineProject } from "vitest/config";

import { T3_CONNECT_DEFINES } from "./src/t3/connectPublicConfig.ts";

const workerd = "test/**/*.workerd.test.ts";
// Files that call `vi.mock(...)` need module isolation; the rest share the transformed Effect + t3code module graph.
const isolatedNode = [
  "test/environmentStoreCache.test.ts",
  "test/expireHook.test.ts",
  "test/usagePage.test.ts",
  "test/workerRouting.test.ts",
];

export default defineConfig({
  test: {
    projects: [
      defineProject({
        // T3 Connect's public values, as build.ts defines them for the Worker.
        define: T3_CONNECT_DEFINES,
        // Tests that spawn real git or run t3's real layers can exceed Vitest's 5 s default on a loaded machine.
        test: {
          name: "node",
          include: ["test/**/*.test.ts"],
          exclude: [...configDefaults.exclude, workerd, "test/docker/**", ...isolatedNode],
          isolate: false,
          testTimeout: 30_000,
        },
      }),
      defineProject({
        define: T3_CONNECT_DEFINES,
        test: {
          name: "node-isolated",
          include: isolatedNode,
          testTimeout: 30_000,
        },
      }),
      defineProject({
        define: T3_CONNECT_DEFINES,
        plugins: [
          cloudflareTest({
            main: "./test/workerd.fixture.ts",
            miniflare: {
              compatibilityDate: "2026-11-01",
              compatibilityFlags: ["nodejs_compat", "nodejs_compat_do_not_populate_process_env"],
              durableObjects: { TEST_OBJECTS: { className: "TestObject", useSQLite: true } },
            },
          }),
        ],
        test: { name: "workerd", include: [workerd], isolate: false, fileParallelism: false, testTimeout: 30_000 },
      }),
    ],
  },
});
