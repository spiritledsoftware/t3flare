// Re-export the shared workerd-safe compatibility checker (`src/updates/cliCompatibility.ts`) for CLI bump scripts.
export {
  checkCliCompatibility,
  type CliCompatibilityResult,
  formatCliCompatibilityFailure,
} from "../../src/updates/cliCompatibility.ts";
