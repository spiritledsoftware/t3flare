// The Container's copy of the Environment skill set, read-only from a launch's first command (SPI-1148, ADR-0033):
// computerd serves the Workspace's read-only mount writable in the Container, so every command that reaches the
// Container starts with this snippet. It binds the single parent of the per-agent skill directories (#362,
// `@t3flare/skills`' `SKILLS_MOUNT_ROOT`, `/workspace/.t3flare/skills`) over itself and remounts it read-only — every
// agent's directory under it in one mount — once per launch (`flock` makes two first commands share one attempt), and
// costs one `grep` after that. It guards against accident, not against an agent set on it: the agent is root and could
// remount, and its writes would still never reach the Workspace.
//
// It prints nothing and leaves the command's status alone. A failure (a Container that may not mount) is written to
// `SKILLS_LOCK_FAILED` and not tried again in that launch; the Workspace reads the marker with a passive command and
// logs it once.

/** Where every Workspace serves the Environment skill set's agent directories (`@t3flare/skills`' `SKILLS_MOUNT_ROOT`). */
export const ENVIRONMENT_SKILLS_DIR = "/workspace/.t3flare/skills";

/** The marker written in `/run` once the read-only bind mount is active (cleared by `t3flare-supervise` on every boot). */
export const SKILLS_LOCK_DONE = "/run/t3flare-skills-locked";

/** Compiled C helper shipped in the Workspace image (1 syscall path vs 8 shell forks on the first command). */
export const SKILLS_LOCK_BIN = "/usr/local/bin/t3flare-lock-skills";

/** The marker a failed lock leaves in the Container, with the reason. */
export const SKILLS_LOCK_FAILED = "/tmp/t3flare-skills-lock.failed";

/** The POSIX sh snippet put before a Container command (it ends with a newline). */
export const SKILLS_LOCK_SCRIPT = [
  `if [ ! -e ${SKILLS_LOCK_DONE} ] && [ ! -e ${SKILLS_LOCK_FAILED} ]; then`,
  `  if [ -x ${SKILLS_LOCK_BIN} ]; then`,
  `    ${SKILLS_LOCK_BIN} || true`,
  `  elif ! grep -qs " ${ENVIRONMENT_SKILLS_DIR} " /proc/self/mountinfo; then`,
  // Every canonical agent's directory (#362, `SKILL_AGENTS`), as the C helper makes them: the mount materializes only
  // the agents with files, and a CLI's link into an empty agent's directory must not have to make it read-only.
  `    ( exec 9>/tmp/t3flare-skills.lock; flock 9; grep -qs " ${ENVIRONMENT_SKILLS_DIR} " /proc/self/mountinfo || { mkdir -p ${ENVIRONMENT_SKILLS_DIR} ${ENVIRONMENT_SKILLS_DIR}/durable ${ENVIRONMENT_SKILLS_DIR}/codex ${ENVIRONMENT_SKILLS_DIR}/pi ${ENVIRONMENT_SKILLS_DIR}/claude ${ENVIRONMENT_SKILLS_DIR}/opencode ${ENVIRONMENT_SKILLS_DIR}/antigravity && mount --bind ${ENVIRONMENT_SKILLS_DIR} ${ENVIRONMENT_SKILLS_DIR} && mount -o remount,bind,ro ${ENVIRONMENT_SKILLS_DIR}; } ) >${SKILLS_LOCK_FAILED}.tmp 2>&1 && rm -f ${SKILLS_LOCK_FAILED}.tmp || mv -f ${SKILLS_LOCK_FAILED}.tmp ${SKILLS_LOCK_FAILED} 2>/dev/null || true`,
  `  fi`,
  `fi`,
  ``,
].join("\n");
