// Vitest on Node (ADR-0019): `node` for pure pieces, `workerd` for the Durable Objects against real storage.
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { configDefaults, defineConfig, defineProject } from "vitest/config";

const workerd = "test/**/*.workerd.test.ts";

export default defineConfig({
  test: {
    projects: [
      defineProject({
        // Tests that spawn real git or run t3's real layers can exceed Vitest's 5 s default on a loaded machine.
        test: {
          name: "node",
          include: ["test/**/*.test.ts"],
          exclude: [...configDefaults.exclude, workerd],
          isolate: false,
          testTimeout: 30_000,
        },
      }),
      defineProject({
        plugins: [
          cloudflareTest({
            main: "./test/workerd.fixture.ts",
            miniflare: {
              compatibilityDate: "2026-11-01",
              compatibilityFlags: ["nodejs_compat", "nodejs_compat_do_not_populate_process_env"],
              bindings: { T3FLARE_LEASE_MS: "300", T3FLARE_MAX_CONTAINERS: "2" },
              // The Workspace DO's constructor binds its Worker Loader shell; no test here runs a command through it.
              workerLoaders: { LOADER: {} },
              durableObjects: {
                // The fake-clock subclass for lease timing; the real class (wall clock) for the one test of the default.
                CONTAINER_BUDGET: { className: "FakeClockContainerBudget", useSQLite: true },
                WALL_CLOCK_BUDGET: { className: "ContainerBudget", useSQLite: true },
                SETTING_BUDGET: { className: "SettingContainerBudget", useSQLite: true },
                VFS_PROBE: { className: "VfsProbe", useSQLite: true },
                SKILL_SET_PROBE: { className: "SkillSetProbe", useSQLite: true },
                ENDPOINTS_PROBE: { className: "EndpointsProbe", useSQLite: true },
                // The real Workspace DO, for RPCs that never start its Container (SPI-1436: a purge, then a new folder).
                WORKSPACE: { className: "WorkspaceDO", useSQLite: true },
                // WorkspaceDO with storage-op spy and fake clock for T3F-20 storage-churn invariants.
                WORKSPACE_SPY: { className: "StorageSpyWorkspaceDO", useSQLite: true },
                MOUNT_EFBIG_WORKSPACE: { className: "MountEfbigWorkspaceDO", useSQLite: true },
              },
            },
          }),
        ],
        test: { name: "workerd", include: [workerd], isolate: false, fileParallelism: false, testTimeout: 30_000 },
      }),
    ],
  },
});
