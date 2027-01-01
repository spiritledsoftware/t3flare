/*
 * t3flare-mise-shim: recursion guard around mise and its system shims.
 *
 * The Workspace image installs git only via mise (`conda:git`) and places mise's shims ahead of system bin dirs on
 * PATH. Upstream `mise` spawns `git` internally (e.g. `git ls-remote`, `mise dot`) without stripping shims from PATH,
 * which re-enters `/usr/local/share/mise/shims/git` -> `mise` -> `git` in an exponential OOM fork bomb.
 *
 * Normal invocations pass straight through to the real mise binary (`argv[0]` untouched, preserving owner-pinned tools
 * and hostile-config checks). When invoked as a non-`mise` shim with a `mise` ancestor in `/proc`, this guard bypasses
 * `mise`, strips mise shim directories from PATH, and execs the real tool binary directly from sanitized PATH or
 * `<system_installs>/<pkg>/<ver>/bin/<tool>`.
 *
 * Env overrides for tests:
 *   T3FLARE_MISE_REAL             Real mise binary to exec (overrides auto-detection of upgraded `/usr/local/bin/mise`).
 *   T3FLARE_MISE_BIN              Path checked for an Owner-upgraded mise binary (default: /usr/local/bin/mise).
 *   T3FLARE_MISE_SYSTEM_INSTALLS  Base directory for system mise installs (default: /usr/local/share/mise/installs).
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

#define DEFAULT_MISE_REAL "/usr/local/libexec/t3flare/mise"
#define DEFAULT_MISE_BIN "/usr/local/bin/mise"
#define DEFAULT_SYSTEM_INSTALLS "/usr/local/share/mise/installs"
#define MAX_ANCESTOR_HOPS 64

static const char *env_or(const char *name, const char *fallback) {
  const char *val = getenv(name);
  return (val != NULL && val[0] != '\0') ? val : fallback;
}

static const char *base_name(const char *path) {
  if (path == NULL) return "";
  const char *slash = strrchr(path, '/');
  return slash != NULL ? slash + 1 : path;
}

static bool same_file(const struct stat *a, const struct stat *b) {
  return a->st_dev == b->st_dev && a->st_ino == b->st_ino;
}

/*
 * Returns true if `path` is the same binary as `/proc/self/exe` (same inode, or identical copy of this guard).
 * Comparing contents when sizes match ensures a copied `/usr/local/bin/mise` is recognized as our guard while an
 * Owner-upgraded `mise` binary (even overwritten in place) is recognized as a different binary.
 */
static bool is_same_binary(const char *path, const struct stat *self_st, bool has_self_st) {
  if (!has_self_st || path == NULL || path[0] == '\0') return false;
  struct stat st;
  if (stat(path, &st) != 0 || !S_ISREG(st.st_mode)) return false;
  if (same_file(&st, self_st)) return true;
  if (st.st_size != self_st->st_size) return false;

  int fd1 = open("/proc/self/exe", O_RDONLY | O_CLOEXEC);
  if (fd1 < 0) return false;
  int fd2 = open(path, O_RDONLY | O_CLOEXEC);
  if (fd2 < 0) {
    close(fd1);
    return false;
  }

  unsigned char buf1[4096];
  unsigned char buf2[4096];
  bool equal = true;
  for (;;) {
    ssize_t n1;
    do {
      n1 = read(fd1, buf1, sizeof(buf1));
    } while (n1 < 0 && errno == EINTR);
    if (n1 < 0) {
      equal = false;
      break;
    }
    if (n1 == 0) {
      ssize_t n2;
      do {
        n2 = read(fd2, buf2, 1);
      } while (n2 < 0 && errno == EINTR);
      if (n2 != 0) equal = false;
      break;
    }
    size_t want = (size_t)n1;
    size_t got = 0;
    while (got < want) {
      ssize_t n2 = read(fd2, buf2 + got, want - got);
      if (n2 < 0 && errno == EINTR) continue;
      if (n2 <= 0) {
        equal = false;
        break;
      }
      got += (size_t)n2;
    }
    if (!equal || memcmp(buf1, buf2, want) != 0) {
      equal = false;
      break;
    }
  }

  close(fd2);
  close(fd1);
  return equal;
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
  const char *real_mise;
  struct stat real_st;
  bool has_real_st;
  struct stat default_real_st;
  bool has_default_real_st;
  const char *mise_bin;
  struct stat bin_st;
  bool bin_is_upgraded;
  struct stat self_st;
  bool has_self_st;
};

static bool is_mise_process(pid_t pid, const struct mise_ctx *ctx) {
  char link_path[64];
  snprintf(link_path, sizeof(link_path), "/proc/%ld/exe", (long)pid);

  struct stat anc_st;
  bool has_anc_st = (stat(link_path, &anc_st) == 0);
  if (has_anc_st) {
    if (ctx->has_self_st && same_file(&anc_st, &ctx->self_st)) return false;
    if (ctx->has_real_st && same_file(&anc_st, &ctx->real_st)) return true;
    if (ctx->has_default_real_st && same_file(&anc_st, &ctx->default_real_st)) return true;
    if (ctx->bin_is_upgraded && same_file(&anc_st, &ctx->bin_st)) return true;
  }

  char exe_buf[PATH_MAX];
  ssize_t n = readlink(link_path, exe_buf, sizeof(exe_buf) - 1);
  if (n <= 0) return false;
  exe_buf[n] = '\0';
  strip_deleted_suffix(exe_buf);

  if (strcmp(exe_buf, ctx->real_mise) == 0) return true;
  if (strcmp(exe_buf, DEFAULT_MISE_REAL) == 0) return true;
  if (ctx->bin_is_upgraded && strcmp(exe_buf, ctx->mise_bin) == 0) return true;
  if (strcmp(base_name(exe_buf), "mise") == 0) {
    if (is_same_binary(exe_buf, &ctx->self_st, ctx->has_self_st)) return false;
    return true;
  }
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

static bool is_shim_dir(const char *dir, size_t len, const char *mise_shims_dir, const char *mise_data_shims) {
  len = trim_trailing_slashes(dir, len);
  if (len == 0) return true;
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
    if (seg_len > 0 && !is_shim_dir(p, seg_len, mise_shims_dir, mise_data_shims)) {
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
  struct stat st;
  if (stat(candidate, &st) != 0 || !S_ISREG(st.st_mode)) return false;
  if (access(candidate, X_OK) != 0) return false;
  if (ctx->has_self_st && (same_file(&st, &ctx->self_st) || is_same_binary(candidate, &ctx->self_st, ctx->has_self_st))) {
    return false;
  }
  if (ctx->has_real_st && same_file(&st, &ctx->real_st)) return false;
  if (ctx->has_default_real_st && same_file(&st, &ctx->default_real_st)) return false;
  if (ctx->bin_is_upgraded && same_file(&st, &ctx->bin_st)) return false;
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
    if (trimmed > 0) {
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

int main(int argc, char **argv) {
  if (argc < 1 || argv[0] == NULL) {
    dprintf(STDERR_FILENO, "t3flare-mise-shim: missing argv[0]\n");
    _exit(127);
  }

  struct mise_ctx ctx;
  memset(&ctx, 0, sizeof(ctx));

  ctx.mise_bin = env_or("T3FLARE_MISE_BIN", DEFAULT_MISE_BIN);
  ctx.has_self_st = (stat("/proc/self/exe", &ctx.self_st) == 0);
  if (stat(ctx.mise_bin, &ctx.bin_st) == 0 && S_ISREG(ctx.bin_st.st_mode) && access(ctx.mise_bin, X_OK) == 0 &&
      !is_same_binary(ctx.mise_bin, &ctx.self_st, ctx.has_self_st)) {
    ctx.bin_is_upgraded = true;
  }

  const char *override_real = getenv("T3FLARE_MISE_REAL");
  if (override_real != NULL && override_real[0] != '\0') {
    ctx.real_mise = override_real;
  } else {
    ctx.real_mise = ctx.bin_is_upgraded ? ctx.mise_bin : DEFAULT_MISE_REAL;
  }

  ctx.has_real_st = (stat(ctx.real_mise, &ctx.real_st) == 0);
  ctx.has_default_real_st = (stat(DEFAULT_MISE_REAL, &ctx.default_real_st) == 0);

  const char *tool = base_name(argv[0]);
  if (strcmp(tool, "mise") == 0) {
    const char *mise_bin_env = getenv("__MISE_BIN");
    if ((mise_bin_env == NULL || mise_bin_env[0] == '\0') && access(ctx.mise_bin, X_OK) == 0) {
      setenv("__MISE_BIN", ctx.mise_bin, 1);
    }
    execv(ctx.real_mise, argv);
    dprintf(STDERR_FILENO, "t3flare-mise-shim: exec '%s' failed: %s\n", ctx.real_mise, strerror(errno));
    _exit(127);
  }

  if (!has_mise_ancestor(&ctx)) {
    execv(ctx.real_mise, argv);
    dprintf(STDERR_FILENO, "t3flare-mise-shim: exec '%s' failed: %s\n", ctx.real_mise, strerror(errno));
    _exit(127);
  }

  /* Recursion detected: a `mise` ancestor spawned this shim. Bypass `mise` and exec a real binary directly. */
  if (tool[0] == '\0' || strcmp(tool, ".") == 0 || strcmp(tool, "..") == 0) {
    dprintf(STDERR_FILENO, "t3flare-mise-shim: recursive shim for '%s' has no non-shim fallback\n", tool);
    _exit(127);
  }

  char *sanitized_path = build_sanitized_path(getenv("PATH"));
  const char *system_installs = env_or("T3FLARE_MISE_SYSTEM_INSTALLS", DEFAULT_SYSTEM_INSTALLS);
  char resolved[PATH_MAX];
  bool found = false;
  if (sanitized_path != NULL && find_on_path(sanitized_path, tool, resolved, sizeof(resolved), &ctx)) {
    found = true;
  } else if (find_in_system_installs(system_installs, tool, resolved, sizeof(resolved), &ctx)) {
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
    size_t san_len = sanitized_path != NULL ? strlen(sanitized_path) : 0;
    char *new_path = malloc(dir_len + (san_len > 0 ? 1 + san_len : 0) + 1);
    if (new_path != NULL) {
      memcpy(new_path, resolved, dir_len);
      if (san_len > 0) {
        new_path[dir_len] = ':';
        memcpy(new_path + dir_len + 1, sanitized_path, san_len + 1);
      } else {
        new_path[dir_len] = '\0';
      }
      setenv("PATH", new_path, 1);
      free(new_path);
    }
  } else if (sanitized_path != NULL) {
    setenv("PATH", sanitized_path, 1);
  }
  free(sanitized_path);

  execv(resolved, argv);
  dprintf(STDERR_FILENO, "t3flare-mise-shim: exec '%s' failed: %s\n", resolved, strerror(errno));
  _exit(127);
}
