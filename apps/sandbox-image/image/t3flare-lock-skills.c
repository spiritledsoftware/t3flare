/*
 * t3flare-lock-skills: binds /workspace/.t3flare/skills (the single parent of the per-agent Environment skill
 * directories, #362) over itself read-only once per Container launch.
 *
 * Replaces the 8-fork shell snippet in SKILLS_LOCK_SCRIPT on the Container's first command (~1.5 ms vs ~30 ms)
 * and writes /run/t3flare-skills-locked (cleared by t3flare-supervise on every boot) so subsequent commands
 * skip locking with a single shell builtin test instead of forking grep.
 */
#define _GNU_SOURCE
#define _POSIX_C_SOURCE 200809L
#define _DEFAULT_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <unistd.h>

#define SKILLS_DIR "/workspace/.t3flare/skills"
#define LOCK_FILE "/tmp/t3flare-skills.lock"
#define DONE_FILE "/run/t3flare-skills-locked"
#define FAILED_FILE "/tmp/t3flare-skills-lock.failed"
#define FAILED_TMP "/tmp/t3flare-skills-lock.failed.tmp"

/*
 * Every canonical agent's directory (#362, `SKILL_AGENTS`): made before the parent is bound read-only, because the
 * mount materializes only the agents with files — an agent scoped to no skills would otherwise have no directory,
 * and a CLI's link into it (`process.ts` `linkLines`) could not make one on a read-only path.
 */
static const char *const AGENT_SKILL_DIRS[] = {
    "durable", "codex", "pi", "claude", "opencode", "antigravity",
};

static void write_failed(const char *step, int err) {
  int fd = open(FAILED_TMP, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
  if (fd < 0) return;
  char msg[512];
  int n = snprintf(msg, sizeof(msg), "%s: %s\n", step, strerror(err));
  if (n > 0) {
    size_t len = (size_t)n < sizeof(msg) ? (size_t)n : sizeof(msg) - 1;
    ssize_t r = write(fd, msg, len);
    (void)r;
  }
  close(fd);
  (void)rename(FAILED_TMP, FAILED_FILE);
}

static void mark_done(void) {
  int fd = open(DONE_FILE, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
  if (fd >= 0) close(fd);
}

static bool has_ro_option(const char *opts, size_t len) {
  size_t i = 0;
  while (i < len) {
    size_t start = i;
    while (i < len && opts[i] != ',') i++;
    if (i - start == 2 && opts[start] == 'r' && opts[start + 1] == 'o') return true;
    if (i < len && opts[i] == ',') i++;
  }
  return false;
}

/* Parses /proc/self/mountinfo fields 5 (mount point) and 6 (mount options) to confirm `target` is mounted `ro`. */
static bool already_mounted_ro(const char *target) {
  int fd = open("/proc/self/mountinfo", O_RDONLY | O_CLOEXEC);
  if (fd < 0) return false;
  size_t target_len = strlen(target);
  size_t cap = 65536;
  size_t len = 0;
  char *buf = malloc(cap);
  if (buf == NULL) {
    close(fd);
    return false;
  }
  for (;;) {
    if (len + 4096 >= cap) {
      if (cap >= 1024 * 1024) break;
      cap *= 2;
      char *tmp = realloc(buf, cap);
      if (tmp == NULL) {
        free(buf);
        close(fd);
        return false;
      }
      buf = tmp;
    }
    ssize_t r = read(fd, buf + len, cap - len - 1);
    if (r > 0) {
      len += (size_t)r;
    } else if (r < 0 && errno == EINTR) {
      continue;
    } else {
      break;
    }
  }
  close(fd);
  buf[len] = '\0';

  bool found = false;
  char *line = buf;
  while (*line != '\0') {
    char *nl = strchr(line, '\n');
    size_t line_len = nl != NULL ? (size_t)(nl - line) : strlen(line);
    /* Fields (0-based): 0=id 1=parent 2=major:minor 3=root 4=mountpoint 5=mount-options */
    const char *p = line;
    const char *end = line + line_len;
    const char *f4 = NULL;
    size_t f4_len = 0;
    const char *f5 = NULL;
    size_t f5_len = 0;
    for (int col = 0; col <= 5 && p < end; col++) {
      while (p < end && (*p == ' ' || *p == '\t')) p++;
      const char *start = p;
      while (p < end && *p != ' ' && *p != '\t') p++;
      if (col == 4) {
        f4 = start;
        f4_len = (size_t)(p - start);
      } else if (col == 5) {
        f5 = start;
        f5_len = (size_t)(p - start);
      }
    }
    if (f4 != NULL && f5 != NULL && f4_len == target_len && memcmp(f4, target, target_len) == 0 &&
        has_ro_option(f5, f5_len)) {
      found = true;
      break;
    }
    if (nl == NULL) break;
    line = nl + 1;
  }
  free(buf);
  return found;
}

/* Reads existing per-mountpoint flags via statvfs so MS_REMOUNT preserves nosuid/nodev/noexec/relatime/etc. */
static unsigned long existing_mount_flags(const char *path) {
  struct statvfs sv;
  if (statvfs(path, &sv) != 0) return 0;
  unsigned long flags = 0;
  if (sv.f_flag & ST_NOSUID) flags |= MS_NOSUID;
  if (sv.f_flag & ST_NODEV) flags |= MS_NODEV;
  if (sv.f_flag & ST_NOEXEC) flags |= MS_NOEXEC;
#ifdef ST_NOATIME
  if (sv.f_flag & ST_NOATIME) flags |= MS_NOATIME;
#endif
#ifdef ST_NODIRATIME
  if (sv.f_flag & ST_NODIRATIME) flags |= MS_NODIRATIME;
#endif
#ifdef ST_RELATIME
  if (sv.f_flag & ST_RELATIME) flags |= MS_RELATIME;
#endif
  if (sv.f_flag & ST_SYNCHRONOUS) flags |= MS_SYNCHRONOUS;
  return flags;
}

static int mkdir_p(const char *path) {
  char buf[512];
  size_t len = strlen(path);
  if (len == 0 || len >= sizeof(buf)) {
    errno = ENAMETOOLONG;
    return -1;
  }
  memcpy(buf, path, len + 1);
  for (size_t i = 1; i <= len; i++) {
    if (buf[i] == '/' || buf[i] == '\0') {
      char saved = buf[i];
      buf[i] = '\0';
      if (mkdir(buf, 0755) != 0 && errno != EEXIST) return -1;
      buf[i] = saved;
    }
  }
  return 0;
}

int main(void) {
  if (access(DONE_FILE, F_OK) == 0 || access(FAILED_FILE, F_OK) == 0) return 0;

  int lock_fd = open(LOCK_FILE, O_CREAT | O_RDWR | O_CLOEXEC, 0644);
  if (lock_fd >= 0) {
    while (flock(lock_fd, LOCK_EX) != 0 && errno == EINTR) {}
  }

  int rc = 0;
  if (access(DONE_FILE, F_OK) == 0 || access(FAILED_FILE, F_OK) == 0) {
    goto out;
  }
  if (already_mounted_ro(SKILLS_DIR)) {
    mark_done();
    goto out;
  }
  if (mkdir_p(SKILLS_DIR) != 0) {
    write_failed("mkdir " SKILLS_DIR, errno);
    rc = 1;
    goto out;
  }
  for (size_t i = 0; i < sizeof(AGENT_SKILL_DIRS) / sizeof(AGENT_SKILL_DIRS[0]); i++) {
    char dir[128];
    char step[160];
    if (snprintf(dir, sizeof(dir), "%s/%s", SKILLS_DIR, AGENT_SKILL_DIRS[i]) >= (int)sizeof(dir) ||
        snprintf(step, sizeof(step), "mkdir %s", dir) >= (int)sizeof(step)) {
      write_failed("mkdir agent skill dir", ENAMETOOLONG);
      rc = 1;
      goto out;
    }
    if (mkdir_p(dir) != 0) {
      write_failed(step, errno);
      rc = 1;
      goto out;
    }
  }
  unsigned long preserved = existing_mount_flags(SKILLS_DIR);
  if (mount(SKILLS_DIR, SKILLS_DIR, NULL, MS_BIND, NULL) != 0) {
    write_failed("mount --bind " SKILLS_DIR, errno);
    rc = 1;
    goto out;
  }
  if (mount(NULL, SKILLS_DIR, NULL, MS_BIND | MS_REMOUNT | MS_RDONLY | preserved, NULL) != 0) {
    int saved_err = errno;
    (void)umount2(SKILLS_DIR, MNT_DETACH);
    write_failed("mount -o remount,bind,ro " SKILLS_DIR, saved_err);
    rc = 1;
    goto out;
  }
  mark_done();

out:
  if (lock_fd >= 0) close(lock_fd);
  return rc;
}
