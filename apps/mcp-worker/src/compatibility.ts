// `McpWorker`'s compatibility, in a module that imports nothing, so that its deploy (`alchemy.run.ts`) and its tests
// run with the same settings.

/**
 * The date, and `global_fetch_strictly_public`: the gateway's `fetch` goes out as a request from the Internet would, so
 * an MCP server on one of t3flare's own hosts or another Worker of the account is reached through its front door,
 * Access included, rather than refused (error 1042) or sent to the origin past Access.
 */
export const MCP_WORKER_COMPATIBILITY = {
  date: "2026-08-31",
  flags: ["global_fetch_strictly_public"],
} as const;
