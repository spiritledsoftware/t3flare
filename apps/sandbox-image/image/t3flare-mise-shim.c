/*
 * t3flare-mise-shim: recursion guard around mise and its shims.
 *
 * The Workspace image installs git only via mise (`conda:git`) and places `/opt/t3flare/mise/bin` ahead of mise's
 * shims and `/usr/local/bin` on PATH. Upstream `mise` spawns `git` internally (e.g. `git ls-remote`, `mise dot`)
 * without stripping shims from PATH, which re-enters `/usr/local/share/mise/shims/git` -> `mise` -> `git` in an
 * exponential OOM fork bomb.
 *
 * This guard is installed at `/opt/t3flare/mise/bin/mise` while the real `mise` binary lives at `/usr/local/bin/mise`.
 * Direct `mise` invocations pass straight through to `/usr/local/bin/mise` (`argv[0]` untouched, preserving
 * owner-pinned tools and hostile-config checks), with `__MISE_BIN=/opt/t3flare/mise/bin/mise` set so shims created
 * by `mise reshim` keep targeting this guard even if an Owner's Image setup replaces `/usr/local/bin/mise`.
 *
 * Non-recursive shim invocations (no `mise` ancestor) also delegate to the real `mise` binary, but via
 * `/proc/self/fd/<N>` opened on `/usr/local/bin/mise` rather than its pathname. Since mise v2026.12.21,
 * `with_executed_name` rewrites `argv[0]` to the `mise` binary whenever `AT_EXECFN`'s basename is a mise binary name
 * and `argv[0]` is a shim, so passing `/usr/local/bin/mise` as the exec path makes `mise` treat every shim invocation
 * (e.g. `git --version`) as direct `mise`. Exec'ing the `/proc/self/fd/<N>` path keeps `AT_EXECFN` off mise's
 * basename check while `/proc/self/exe` still resolves to `/usr/local/bin/mise`, so `mise` preserves `argv[0]` and
 * dispatches the shim normally. (`/proc/self/fd/<N>` instead of `fexecve` because `O_CLOEXEC` + `execveat` returns
 * `ENOENT` under Rosetta/QEMU binfmt_misc.)
 *
 * When invoked as a non-`mise` shim with a `mise` ancestor in `/proc`, this guard bypasses `mise`, strips mise shim
 * directories and `/opt/t3flare/mise/bin` from PATH, ignores relative and workspace PATH entries, and execs the real
 * tool binary from sanitized PATH or `/usr/local/share/mise/installs/<pkg>/<ver>/bin/<tool>`.
 */
#define _GNU_SOURCE
#define _POSIX_C_SOURCE 200809L
#define _DEFAULT_SOURCE

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <unistd.h>

#define GUARD_MISE_BIN "/opt/t3flare/mise/bin/mise"
#define GUARD_MISE_DIR "/opt/t3flare/mise/bin"
#define REAL_MISE_BIN "/usr/local/bin/mise"
#define SYSTEM_INSTALLS_DIR "/usr/local/share/mise/installs"
/* Guards `/proc/<pid>/status` parent traversal against unbounded loops on deeply nested or malformed process trees. */
#define MAX_ANCESTOR_HOPS 64

static const char *base_name(const char *path) {
  if (path == NULL) return "";
  const char *slash = strrchr(path, '/');
  return slash != NULL ? slash + 1 : path;
}

static bool same_file(const struct stat *a, const struct stat *b) {
  return a->st_dev == b->st_dev && a->st_ino == b->st_ino;
}

static void strip_deleted_suffix(char *path) {
  static const char suffix[] = " (deleted)";
  size_t len = strlen(path);
  size_t slen = sizeof(suffix) - 1;
  if (len > slen && strcmp(path + len - slen, suffix) == 0) {
    path[len - slen] = '\0';
  }
}

static pid_t read_ppid(pid_t pid) {
  char path[64];
  snprintf(path, sizeof(path), "/proc/%ld/status", (long)pid);
  FILE *f = fopen(path, "r");
  if (f == NULL) return 0;
  char line[256];
  pid_t ppid = 0;
  while (fgets(line, sizeof(line), f) != NULL) {
    if (strncmp(line, "PPid:", 5) == 0) {
      char *end = NULL;
      long val = strtol(line + 5, &end, 10);
      if (end != line + 5 && val > 0) ppid = (pid_t)val;
      break;
    }
  }
  fclose(f);
  return ppid;
}

struct mise_ctx {
  struct stat real_st;
  bool has_real_st;
  struct stat guard_st;
  bool has_guard_st;
  struct stat self_st;
  bool has_self_st;
};

static bool is_guard_stat(const struct stat *st, const struct mise_ctx *ctx) {
  if (ctx->has_self_st && same_file(st, &ctx->self_st)) return true;
  if (ctx->has_guard_st && same_file(st, &ctx->guard_st)) return true;
  return false;
}

static bool is_mise_process(pid_t pid, const struct mise_ctx *ctx) {
  char link_path[64];
  snprintf(link_path, sizeof(link_path), "/proc/%ld/exe", (long)pid);

  struct stat anc_st;
  if (stat(link_path, &anc_st) == 0) {
    if (is_guard_stat(&anc_st, ctx)) return false;
    if (ctx->has_real_st && same_file(&anc_st, &ctx->real_st)) return true;
  }

  char exe_buf[PATH_MAX];
  ssize_t n = readlink(link_path, exe_buf, sizeof(exe_buf) - 1);
  if (n <= 0 || (size_t)n >= sizeof(exe_buf) - 1) return false;
  exe_buf[n] = '\0';
  strip_deleted_suffix(exe_buf);

  if (strcmp(exe_buf, GUARD_MISE_BIN) == 0) return false;
  if (strcmp(exe_buf, REAL_MISE_BIN) == 0) return true;
  if (strcmp(base_name(exe_buf), "mise") == 0) return true;
  return false;
}

static bool has_mise_ancestor(const struct mise_ctx *ctx) {
  pid_t pid = getppid();
  for (int hop = 0; hop < MAX_ANCESTOR_HOPS && pid > 1; hop++) {
    if (is_mise_process(pid, ctx)) return true;
    pid_t next = read_ppid(pid);
    if (next <= 1 || next == pid) break;
    pid = next;
  }
  return false;
}

static size_t trim_trailing_slashes(const char *s, size_t len) {
  while (len > 1 && s[len - 1] == '/') len--;
  return len;
}

static bool path_eq(const char *dir, size_t len, const char *target) {
  if (target == NULL || target[0] == '\0') return false;
  size_t tlen = trim_trailing_slashes(target, strlen(target));
  return len == tlen && memcmp(dir, target, len) == 0;
}

static bool path_is_or_under(const char *dir, size_t len, const char *prefix) {
  size_t plen = strlen(prefix);
  if (len < plen || memcmp(dir, prefix, plen) != 0) return false;
  return len == plen || dir[plen] == '/';
}

static bool is_excluded_path_dir(const char *dir, size_t len, const char *mise_shims_dir, const char *mise_data_shims) {
  len = trim_trailing_slashes(dir, len);
  if (len == 0) return true;
  if (path_eq(dir, len, GUARD_MISE_DIR)) return true;
  if (path_eq(dir, len, "/root/.local/share/mise/shims")) return true;
  if (path_eq(dir, len, "/usr/local/share/mise/shims")) return true;
  if (path_eq(dir, len, mise_shims_dir)) return true;
  if (path_eq(dir, len, mise_data_shims)) return true;
  static const char suffix[] = "/mise/shims";
  size_t slen = sizeof(suffix) - 1;
  if (len >= slen && memcmp(dir + len - slen, suffix, slen) == 0) return true;
  if (len == 10 && memcmp(dir, "mise/shims", 10) == 0) return true;
  return false;
}

/* Rejects relative entries, workspace-controlled directories, and the guard dir when searching PATH for a fallback. */
static bool is_trusted_fallback_dir(const char *dir, size_t len) {
  len = trim_trailing_slashes(dir, len);
  if (len == 0 || dir[0] != '/') return false;
  if (path_eq(dir, len, GUARD_MISE_DIR)) return false;
  if (path_is_or_under(dir, len, "/workspace")) return false;
  if (path_is_or_under(dir, len, "/w")) return false;
  return true;
}

static char *build_sanitized_path(const char *orig_path) {
  if (orig_path == NULL) return strdup("");

  const char *mise_shims_dir = getenv("MISE_SHIMS_DIR");
  const char *mise_data_dir = getenv("MISE_DATA_DIR");
  char *mise_data_shims = NULL;
  if (mise_data_dir != NULL && mise_data_dir[0] != '\0') {
    size_t dlen = trim_trailing_slashes(mise_data_dir, strlen(mise_data_dir));
    mise_data_shims = malloc(dlen + sizeof("/shims"));
    if (mise_data_shims != NULL) {
      memcpy(mise_data_shims, mise_data_dir, dlen);
      memcpy(mise_data_shims + dlen, "/shims", sizeof("/shims"));
    }
  }

  size_t cap = strlen(orig_path) + 1;
  char *out = malloc(cap);
  if (out == NULL) {
    free(mise_data_shims);
    return NULL;
  }
  size_t out_len = 0;

  const char *p = orig_path;
  for (;;) {
    const char *colon = strchr(p, ':');
    size_t seg_len = colon != NULL ? (size_t)(colon - p) : strlen(p);
    if (seg_len > 0 && !is_excluded_path_dir(p, seg_len, mise_shims_dir, mise_data_shims)) {
      if (out_len > 0) out[out_len++] = ':';
      memcpy(out + out_len, p, seg_len);
      out_len += seg_len;
    }
    if (colon == NULL) break;
    p = colon + 1;
  }
  out[out_len] = '\0';
  free(mise_data_shims);
  return out;
}

static bool is_valid_fallback(const char *candidate, const struct mise_ctx *ctx) {
  if (strcmp(candidate, GUARD_MISE_BIN) == 0 || strcmp(candidate, REAL_MISE_BIN) == 0) return false;
  struct stat st;
  if (stat(candidate, &st) != 0 || !S_ISREG(st.st_mode)) return false;
  if (access(candidate, X_OK) != 0) return false;
  if (is_guard_stat(&st, ctx)) return false;
  if (ctx->has_real_st && same_file(&st, &ctx->real_st)) return false;
  return true;
}

static bool find_on_path(const char *sanitized_path, const char *tool, char *out, size_t out_sz,
                         const struct mise_ctx *ctx) {
  if (sanitized_path == NULL || sanitized_path[0] == '\0') return false;
  const char *p = sanitized_path;
  for (;;) {
    const char *colon = strchr(p, ':');
    size_t dlen = colon != NULL ? (size_t)(colon - p) : strlen(p);
    size_t trimmed = trim_trailing_slashes(p, dlen);
    if (is_trusted_fallback_dir(p, trimmed)) {
      int n;
      if (trimmed == 1 && p[0] == '/') {
        n = snprintf(out, out_sz, "/%s", tool);
      } else {
        n = snprintf(out, out_sz, "%.*s/%s", (int)trimmed, p, tool);
      }
      if (n > 0 && (size_t)n < out_sz && is_valid_fallback(out, ctx)) {
        return true;
      }
    }
    if (colon == NULL) break;
    p = colon + 1;
  }
  return false;
}

static void free_dirents(struct dirent **list, int count) {
  if (list == NULL) return;
  for (int i = 0; i < count; i++) free(list[i]);
  free(list);
}

static bool find_in_system_installs(const char *installs_dir, const char *tool, char *out, size_t out_sz,
                                    const struct mise_ctx *ctx) {
  struct dirent **tools = NULL;
  int ntools = scandir(installs_dir, &tools, NULL, alphasort);
  if (ntools < 0) return false;

  bool found = false;
  for (int i = 0; i < ntools && !found; i++) {
    const char *tname = tools[i]->d_name;
    if (strcmp(tname, ".") == 0 || strcmp(tname, "..") == 0) continue;

    char tool_dir[PATH_MAX];
    int tn = snprintf(tool_dir, sizeof(tool_dir), "%s/%s", installs_dir, tname);
    if (tn <= 0 || (size_t)tn >= sizeof(tool_dir)) continue;

    struct dirent **vers = NULL;
    int nvers = scandir(tool_dir, &vers, NULL, alphasort);
    if (nvers < 0) continue;

    for (int j = 0; j < nvers && !found; j++) {
      const char *vname = vers[j]->d_name;
      if (strcmp(vname, ".") == 0 || strcmp(vname, "..") == 0) continue;

      int cn = snprintf(out, out_sz, "%s/%s/bin/%s", tool_dir, vname, tool);
      if (cn > 0 && (size_t)cn < out_sz && is_valid_fallback(out, ctx)) {
        found = true;
      }
    }
    free_dirents(vers, nvers);
  }
  free_dirents(tools, ntools);
  return found;
}

/*
 * Delegates a non-recursive shim invocation to the real `mise` binary via `/proc/self/fd/<N>`.
 * Keeping `AT_EXECFN` off `/usr/local/bin/mise` makes mise v2026.12.21+ preserve `argv[0]` for shim dispatch,
 * while `/proc/self/exe` still points at `/usr/local/bin/mise`. The stat check on the opened fd closes the
 * self-exec window atomically (no TOCTOU between validation and exec).
 */
static void exec_real_mise_as_shim(char **argv, const struct mise_ctx *ctx) {
  int fd = open(REAL_MISE_BIN, O_RDONLY | O_CLOEXEC);
  if (fd < 0) {
    dprintf(STDERR_FILENO, "t3flare-mise-shim: open '%s' failed: %s\n", REAL_MISE_BIN, strerror(errno));
    _exit(127);
  }
  struct stat fd_st;
  if (fstat(fd, &fd_st) != 0) {
    int err = errno;
    close(fd);
    dprintf(STDERR_FILENO, "t3flare-mise-shim: fstat '%s' failed: %s\n", REAL_MISE_BIN, strerror(err));
    _exit(127);
  }
  if (is_guard_stat(&fd_st, ctx)) {
    close(fd);
    dprintf(STDERR_FILENO, "t3flare-mise-shim: %s resolves to guard itself; refusing self-exec\n", REAL_MISE_BIN);
    _exit(127);
  }
  char fd_path[64];
  int n = snprintf(fd_path, sizeof(fd_path), "/proc/self/fd/%d", fd);
  if (n <= 0 || (size_t)n >= sizeof(fd_path)) {
    close(fd);
    dprintf(STDERR_FILENO, "t3flare-mise-shim: failed to format /proc/self/fd path\n");
    _exit(127);
  }
  execv(fd_path, argv);
  int err = errno;
  close(fd);
  dprintf(STDERR_FILENO, "t3flare-mise-shim: exec '%s' failed: %s\n", REAL_MISE_BIN, strerror(err));
  _exit(127);
}

int main(int argc, char **argv) {
  if (argc < 1 || argv[0] == NULL) {
    dprintf(STDERR_FILENO, "t3flare-mise-shim: missing argv[0]\n");
    _exit(127);
  }

  struct mise_ctx ctx;
  memset(&ctx, 0, sizeof(ctx));

  ctx.has_self_st = (stat("/proc/self/exe", &ctx.self_st) == 0);
  ctx.has_guard_st = (stat(GUARD_MISE_BIN, &ctx.guard_st) == 0);
  ctx.has_real_st = (stat(REAL_MISE_BIN, &ctx.real_st) == 0);

  /* Fail closed if `/usr/local/bin/mise` ever resolves to this guard itself, preventing an exec loop. */
  if (ctx.has_real_st && is_guard_stat(&ctx.real_st, &ctx)) {
    dprintf(STDERR_FILENO, "t3flare-mise-shim: %s resolves to guard itself; refusing self-exec\n", REAL_MISE_BIN);
    _exit(127);
  }

  const char *tool = base_name(argv[0]);
  if (strcmp(tool, "mise") == 0) {
    const char *mise_bin_env = getenv("__MISE_BIN");
    if ((mise_bin_env == NULL || mise_bin_env[0] == '\0') && access(GUARD_MISE_BIN, X_OK) == 0) {
      setenv("__MISE_BIN", GUARD_MISE_BIN, 1);
    }
    execv(REAL_MISE_BIN, argv);
    dprintf(STDERR_FILENO, "t3flare-mise-shim: exec '%s' failed: %s\n", REAL_MISE_BIN, strerror(errno));
    _exit(127);
  }

  if (!has_mise_ancestor(&ctx)) {
    exec_real_mise_as_shim(argv, &ctx);
  }

  /* Recursion detected: a `mise` ancestor spawned this shim. Bypass `mise` and exec a real binary directly. */
  if (tool[0] == '\0' || strcmp(tool, ".") == 0 || strcmp(tool, "..") == 0) {
    dprintf(STDERR_FILENO, "t3flare-mise-shim: recursive shim for '%s' has no non-shim fallback\n", tool);
    _exit(127);
  }

  char *sanitized_path = build_sanitized_path(getenv("PATH"));
  if (sanitized_path == NULL) {
    dprintf(STDERR_FILENO, "t3flare-mise-shim: failed to sanitize PATH\n");
    _exit(127);
  }

  char resolved[PATH_MAX];
  bool found = false;
  if (find_on_path(sanitized_path, tool, resolved, sizeof(resolved), &ctx)) {
    found = true;
  } else if (find_in_system_installs(SYSTEM_INSTALLS_DIR, tool, resolved, sizeof(resolved), &ctx)) {
    found = true;
  }

  if (!found) {
    free(sanitized_path);
    dprintf(STDERR_FILENO, "t3flare-mise-shim: recursive shim for '%s' has no non-shim fallback\n", tool);
    _exit(127);
  }

  const char *last_slash = strrchr(resolved, '/');
  size_t dir_len = (last_slash == NULL) ? 0 : (last_slash == resolved ? 1 : (size_t)(last_slash - resolved));
  if (dir_len > 0) {
    size_t san_len = strlen(sanitized_path);
    char *new_path = malloc(dir_len + (san_len > 0 ? 1 + san_len : 0) + 1);
    if (new_path != NULL) {
      memcpy(new_path, resolved, dir_len);
      if (san_len > 0) {
        new_path[dir_len] = ':';
        memcpy(new_path + dir_len + 1, sanitized_path, san_len + 1);
      } else {
        new_path[dir_len] = '\0';
      }
      if (setenv("PATH", new_path, 1) != 0) {
        free(new_path);
        free(sanitized_path);
        dprintf(STDERR_FILENO, "t3flare-mise-shim: failed to set PATH\n");
        _exit(127);
      }
      free(new_path);
    } else if (setenv("PATH", sanitized_path, 1) != 0) {
      free(sanitized_path);
      dprintf(STDERR_FILENO, "t3flare-mise-shim: failed to set PATH\n");
      _exit(127);
    }
  } else if (setenv("PATH", sanitized_path, 1) != 0) {
    free(sanitized_path);
    dprintf(STDERR_FILENO, "t3flare-mise-shim: failed to set PATH\n");
    _exit(127);
  }
  free(sanitized_path);

  execv(resolved, argv);
  dprintf(STDERR_FILENO, "t3flare-mise-shim: exec '%s' failed: %s\n", resolved, strerror(errno));
  _exit(127);
}
