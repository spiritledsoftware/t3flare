// Prints the memory peak (`peak <bytes>`) and CPU time (`usage_usec <µs>`) of the Container's parent cgroup v2
// (`/cloudchamber` on the platform's microVM; the root cgroup has no `memory.peak`). Stripping a trailing `/init`
// keeps accounting accurate after Container Docker's cgroup v2 subtree prep moves processes into `<cg>/init` (#332,
// ADR-0052). No Node imports: the agents Worker imports it, and Node tests run it against fixture cgroup directories.
export const USAGE_SCRIPT = [
  "rel=$(sed -n 's/^0:://p' \"${T3FLARE_CGROUP_FILE:-/proc/self/cgroup}\" | sed 's#/init$##')",
  'cg="${T3FLARE_CGROUP_ROOT:-/sys/fs/cgroup}${rel%/}"',
  'peak=$(cat "$cg/memory.peak" 2>/dev/null) && echo "peak $peak"',
  `grep -E '^usage_usec ' "$cg/cpu.stat" 2>/dev/null`,
  "true",
].join("\n");
