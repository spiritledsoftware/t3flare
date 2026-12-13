/*
 * t3flare-supervise: minimal POSIX C entrypoint supervisor for Workspace Containers.
 *
 * Replaces the bash supervise script to eliminate ~120 ms of shell/pipe/subshell cold-start
 * overhead before `computerd` even execs, and defers `t3flare-memory-guard` (`bash` + `earlyoom`)
 * until 600 ms after `computerd` is listening on PORT (or 1.5 s fallback) so cold boot gets 100% of CPU and I/O.
 *
 * Behaviour preserved from the shell supervisor:
 *   - Recreates T3FLARE_START_MARKER (/run/t3flare-started) with atime/mtime backdated by 50 ms
 *     via futimens() so coarse-clock scans never miss a write of the same tick (zero sleep).
 *   - When T3FLARE_RESET_STORE=1 and COMPUTERD_DB is a file path (not "memory"), deletes the DB
 *     and its -wal/-shm files before starting computerd.
 *   - Removes stale runtime state from snapshots (memory_notes, docker_state, docker_pidfile,
 *     docker_socket).
 *   - Starts computerd first, passing through all CLI arguments and stdout/stderr to fd 1 while
 *     keeping the last 200 lines (capped to 32 KiB) in memory with data:<mime>;base64,<64+ chars>
 *     payloads collapsed to [base64 dropped].
 *   - Starts Container Docker's socket activator (t3flare-docker-activate) beside computerd.
 *   - Starts the memory guard (t3flare-memory-guard) once computerd accepts connections on PORT.
 *   - Forwards SIGTERM/SIGINT to computerd, tears down helper processes cleanly on exit, and
 *     POSTs an unexpected-exit report to T3FLARE_REPORT_HOST:T3FLARE_REPORT_PORT/container-exit
 *     with a 5 s timeout before exiting with computerd's status.
 */
#define _POSIX_C_SOURCE 200809L
#define _DEFAULT_SOURCE
#define _DARWIN_C_SOURCE

#include <arpa/inet.h>
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <netinet/in.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define KEEP_LINES 200
#define KEEP_BYTES 32768
#define BASE64_MIN 64
#define BASE64_MARKER "[base64 dropped]"
#define LINE_BUF_MAX 65536
#define HELPER_STOP_TIMEOUT_MS 2000
#define DRAIN_TIMEOUT_MS 2000
#define REPORT_TIMEOUT_MS 5000
#define GUARD_FALLBACK_DELAY_MS 1500
#define GUARD_POST_READY_MS 600
#define PORT_PROBE_INTERVAL_MS 25
#define START_MARKER_BACKDATE_NS (50L * 1000L * 1000L)

static volatile sig_atomic_t g_asked = 0;
static int g_sig_pipe[2] = {-1, -1};

static void on_signal(int sig) {
  int saved = errno;
  if (sig == SIGTERM || sig == SIGINT) {
    g_asked = 1;
  }
  if (g_sig_pipe[1] >= 0) {
    char b = (char)sig;
    ssize_t r = write(g_sig_pipe[1], &b, 1);
    (void)r;
  }
  errno = saved;
}

static void set_nonblock(int fd) {
  int flags = fcntl(fd, F_GETFL, 0);
  if (flags >= 0) (void)fcntl(fd, F_SETFL, flags | O_NONBLOCK);
}

static long long now_monotonic_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (long long)ts.tv_sec * 1000LL + (long long)(ts.tv_nsec / 1000000L);
}

/* Polls until ready or `deadline_ms`, transparently retrying on EINTR. */
static int poll_until(struct pollfd *fds, nfds_t nfds, long long deadline_ms) {
  for (;;) {
    long long rem = deadline_ms - now_monotonic_ms();
    if (rem <= 0) return 0;
    int pr = poll(fds, nfds, (int)rem);
    if (pr < 0 && errno == EINTR) continue;
    return pr;
  }
}

static const char *env_or(const char *name, const char *fallback) {
  const char *v = getenv(name);
  return (v != NULL && v[0] != '\0') ? v : fallback;
}

static void write_all(int fd, const char *buf, size_t len) {
  size_t off = 0;
  while (off < len) {
    ssize_t n = write(fd, buf + off, len - off);
    if (n > 0) {
      off += (size_t)n;
    } else if (n < 0 && errno == EINTR) {
      continue;
    } else {
      break;
    }
  }
}

static void rm_rf_at(int parent_fd, const char *name) {
  if (unlinkat(parent_fd, name, 0) == 0 || errno == ENOENT) return;
  if (errno != EISDIR && errno != EPERM) return;
  int fd = openat(parent_fd, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (fd < 0) return;
  DIR *d = fdopendir(fd);
  if (d == NULL) {
    close(fd);
    return;
  }
  struct dirent *ent;
  while ((ent = readdir(d)) != NULL) {
    if (strcmp(ent->d_name, ".") == 0 || strcmp(ent->d_name, "..") == 0) continue;
    rm_rf_at(dirfd(d), ent->d_name);
  }
  closedir(d);
  (void)unlinkat(parent_fd, name, AT_REMOVEDIR);
}

/* Recursively removes a file or directory (used only for small /run state directories). */
static void rm_rf(const char *path) {
  rm_rf_at(AT_FDCWD, path);
}

static void touch_backdated_marker(const char *path) {
  unlink(path);
  int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
  if (fd < 0) return;
  struct timespec now;
  if (clock_gettime(CLOCK_REALTIME, &now) == 0) {
    if (now.tv_nsec >= START_MARKER_BACKDATE_NS) {
      now.tv_nsec -= START_MARKER_BACKDATE_NS;
    } else {
      now.tv_sec -= 1;
      now.tv_nsec = 1000000000L + now.tv_nsec - START_MARKER_BACKDATE_NS;
    }
    struct timespec times[2] = {now, now};
    (void)futimens(fd, times);
  }
  close(fd);
}

/* --- Ring buffer with inline data:<mime>;base64,<64+> collapsing --- */

static char *g_lines[KEEP_LINES];
static size_t g_line_lens[KEEP_LINES];
static size_t g_line_head = 0;
static size_t g_line_count = 0;

static bool is_mime_char(unsigned char c) {
  return isalnum(c) || c == '-' || c == '.' || c == '+' || c == '/' || c == ';' || c == '=' || c == '_';
}

static bool is_b64_char(unsigned char c) {
  return isalnum(c) || c == '+' || c == '/' || c == '=' || c == '_' || c == '-';
}

/* Collapses every `data:<mime>;base64,<64+ chars>` run in `src` into a newly allocated line. */
static char *collapse_base64_line(const char *src, size_t len, size_t *out_len) {
  size_t cap = len + 32;
  char *dst = malloc(cap);
  if (dst == NULL) {
    *out_len = 0;
    return NULL;
  }
  size_t i = 0;
  size_t w = 0;
  const size_t marker_len = sizeof(BASE64_MARKER) - 1;
  while (i < len) {
    if (i + 13 < len && memcmp(src + i, "data:", 5) == 0) {
      size_t j = i + 5;
      while (j < len && is_mime_char((unsigned char)src[j])) {
        if (j + 8 <= len && memcmp(src + j, ";base64,", 8) == 0) {
          size_t payload_start = j + 8;
          size_t payload_end = payload_start;
          while (payload_end < len && is_b64_char((unsigned char)src[payload_end])) payload_end++;
          if (payload_end - payload_start >= BASE64_MIN) {
            size_t prefix_len = payload_start - i;
            if (w + prefix_len + marker_len + 1 > cap) {
              cap = (w + prefix_len + marker_len + 1) * 2;
              char *tmp = realloc(dst, cap);
              if (tmp == NULL) {
                free(dst);
                *out_len = 0;
                return NULL;
              }
              dst = tmp;
            }
            memcpy(dst + w, src + i, prefix_len);
            w += prefix_len;
            memcpy(dst + w, BASE64_MARKER, marker_len);
            w += marker_len;
            i = payload_end;
            goto next_char;
          }
          break;
        }
        j++;
      }
    }
    if (w + 2 > cap) {
      cap *= 2;
      char *tmp = realloc(dst, cap);
      if (tmp == NULL) {
        free(dst);
        *out_len = 0;
        return NULL;
      }
      dst = tmp;
    }
    dst[w++] = src[i++];
  next_char:;
  }
  *out_len = w;
  return dst;
}

static void push_kept_line(const char *src, size_t len) {
  size_t collapsed_len = 0;
  char *collapsed = collapse_base64_line(src, len, &collapsed_len);
  if (collapsed == NULL) return;
  size_t slot;
  if (g_line_count < KEEP_LINES) {
    slot = (g_line_head + g_line_count) % KEEP_LINES;
    g_line_count++;
  } else {
    slot = g_line_head;
    free(g_lines[slot]);
    g_line_head = (g_line_head + 1) % KEEP_LINES;
  }
  g_lines[slot] = collapsed;
  g_line_lens[slot] = collapsed_len;
}

static char g_cur_line[LINE_BUF_MAX];
static size_t g_cur_len = 0;

static void feed_output_bytes(const char *buf, size_t n) {
  write_all(STDOUT_FILENO, buf, n);
  for (size_t i = 0; i < n; i++) {
    char c = buf[i];
    if (g_cur_len < LINE_BUF_MAX) {
      g_cur_line[g_cur_len++] = c;
    } else if (c == '\n') {
      g_cur_line[LINE_BUF_MAX - 1] = '\n';
    }
    if (c == '\n') {
      push_kept_line(g_cur_line, g_cur_len);
      g_cur_len = 0;
    }
  }
}

static void flush_partial_line(void) {
  if (g_cur_len > 0) {
    push_kept_line(g_cur_line, g_cur_len);
    g_cur_len = 0;
  }
}

/* Non-blocking check whether 127.0.0.1:<port> is accepting connections (used only to defer memory-guard). */
static bool tcp_port_listening(int port) {
  if (port <= 0 || port > 65535) return true;
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  if (fd < 0) return false;
  fcntl(fd, F_SETFD, FD_CLOEXEC);
  set_nonblock(fd);
  struct sockaddr_in addr;
  memset(&addr, 0, sizeof(addr));
  addr.sin_family = AF_INET;
  addr.sin_port = htons((uint16_t)port);
  addr.sin_addr.s_addr = htonl(0x7f000001u);
  int rc = connect(fd, (struct sockaddr *)&addr, sizeof(addr));
  bool ok = false;
  if (rc == 0) {
    ok = true;
  } else if (errno == EINPROGRESS) {
    struct pollfd pfd = {.fd = fd, .events = POLLOUT};
    if (poll(&pfd, 1, 5) > 0) {
      int so_err = 0;
      socklen_t len = sizeof(so_err);
      if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &so_err, &len) == 0 && so_err == 0) ok = true;
    }
  }
  close(fd);
  return ok;
}

static pid_t spawn_child(const char *path, char *const argv[], int out_fd, bool redirect_stderr) {
  pid_t pid = fork();
  if (pid != 0) return pid;
  /* Child: restore default signal handlers and wire output pipe. */
  signal(SIGTERM, SIG_DFL);
  signal(SIGINT, SIG_DFL);
  signal(SIGCHLD, SIG_DFL);
  signal(SIGPIPE, SIG_DFL);
  if (out_fd >= 0) {
    dup2(out_fd, STDOUT_FILENO);
    if (redirect_stderr) dup2(out_fd, STDERR_FILENO);
  }
  execv(path, argv);
  _exit(127);
}

#ifndef MSG_NOSIGNAL
#define MSG_NOSIGNAL 0
#endif

static void send_exit_report(const char *host, const char *port, int status, long long uptime_sec) {
  flush_partial_line();
  size_t total = 0;
  for (size_t i = 0; i < g_line_count; i++) {
    total += g_line_lens[(g_line_head + i) % KEEP_LINES];
  }
  char *tail_buf = malloc(total + 1);
  if (tail_buf == NULL) return;
  size_t off = 0;
  for (size_t i = 0; i < g_line_count; i++) {
    size_t idx = (g_line_head + i) % KEEP_LINES;
    memcpy(tail_buf + off, g_lines[idx], g_line_lens[idx]);
    off += g_line_lens[idx];
  }
  const char *tail_slice = tail_buf;
  size_t tail_len = off;
  if (tail_len > KEEP_BYTES) {
    tail_slice = tail_buf + (tail_len - KEEP_BYTES);
    tail_len = KEEP_BYTES;
  }

  char body_hdr[128];
  int body_hdr_len = snprintf(body_hdr, sizeof(body_hdr), "status=%d\nuptime=%lld\n\n", status, uptime_sec);
  if (body_hdr_len <= 0 || (size_t)body_hdr_len >= sizeof(body_hdr)) {
    free(tail_buf);
    return;
  }
  size_t body_len = (size_t)body_hdr_len + tail_len;

  char http_hdr[512];
  int http_hdr_len = snprintf(
      http_hdr, sizeof(http_hdr),
      "POST /container-exit HTTP/1.1\r\n"
      "Host: %s\r\n"
      "Content-Type: text/plain; charset=utf-8\r\n"
      "Content-Length: %zu\r\n"
      "Connection: close\r\n\r\n",
      host, body_len);
  if (http_hdr_len < 0 || (size_t)http_hdr_len >= sizeof(http_hdr)) {
    free(tail_buf);
    return;
  }

  struct addrinfo hints;
  memset(&hints, 0, sizeof(hints));
  hints.ai_family = AF_UNSPEC;
  hints.ai_socktype = SOCK_STREAM;
  struct addrinfo *res = NULL;
  if (getaddrinfo(host, port, &hints, &res) != 0 || res == NULL) {
    free(tail_buf);
    return;
  }

  long long deadline = now_monotonic_ms() + REPORT_TIMEOUT_MS;
  int fd = -1;
  for (struct addrinfo *ai = res; ai != NULL; ai = ai->ai_next) {
    fd = socket(ai->ai_family, ai->ai_socktype, ai->ai_protocol);
    if (fd < 0) continue;
    fcntl(fd, F_SETFD, FD_CLOEXEC);
    set_nonblock(fd);
    int rc = connect(fd, ai->ai_addr, ai->ai_addrlen);
    if (rc == 0) break;
    if (errno == EINPROGRESS) {
      struct pollfd pfd = {.fd = fd, .events = POLLOUT};
      if (poll_until(&pfd, 1, deadline) > 0) {
        int so_err = 0;
        socklen_t len = sizeof(so_err);
        if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &so_err, &len) == 0 && so_err == 0) break;
      }
    }
    close(fd);
    fd = -1;
  }
  freeaddrinfo(res);
  if (fd < 0) {
    free(tail_buf);
    return;
  }

  const char *parts[3] = {http_hdr, body_hdr, tail_slice};
  size_t lens[3] = {(size_t)http_hdr_len, (size_t)body_hdr_len, tail_len};
  for (int p = 0; p < 3; p++) {
    size_t sent = 0;
    while (sent < lens[p]) {
      if (now_monotonic_ms() >= deadline) goto done;
      ssize_t n = send(fd, parts[p] + sent, lens[p] - sent, MSG_NOSIGNAL);
      if (n > 0) {
        sent += (size_t)n;
      } else if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
        struct pollfd pfd = {.fd = fd, .events = POLLOUT};
        if (poll_until(&pfd, 1, deadline) <= 0) goto done;
      } else if (n < 0 && errno == EINTR) {
        continue;
      } else {
        goto done;
      }
    }
  }
  /* Drain response head briefly so the peer sees a clean close. */
  {
    struct pollfd pfd = {.fd = fd, .events = POLLIN};
    if (poll_until(&pfd, 1, deadline) > 0) {
      char resp[64];
      ssize_t n = recv(fd, resp, sizeof(resp), 0);
      (void)n;
    }
  }
done:
  close(fd);
  free(tail_buf);
}

/* Drains all currently readable bytes from `fd`; returns true when EOF is reached. */
static bool drain_pipe(int fd) {
  char buf[8192];
  for (;;) {
    ssize_t n = read(fd, buf, sizeof(buf));
    if (n > 0) {
      feed_output_bytes(buf, (size_t)n);
    } else if (n == 0) {
      return true;
    } else if (errno == EINTR) {
      continue;
    } else {
      return false;
    }
  }
}

int main(int argc, char *argv[]) {
  const char *computerd_env = getenv("T3FLARE_COMPUTERD");
  const char *computerd = (computerd_env != NULL && computerd_env[0] != '\0') ? computerd_env : "/usr/local/bin/computerd";
  const char *unpacked_bin = "/opt/t3flare/computerd/computerd";
  const char *unpacked_bundle = "/opt/t3flare/computerd/bundle.mjs";
  bool use_unpacked = (computerd_env == NULL || computerd_env[0] == '\0') && access(unpacked_bin, X_OK) == 0 &&
                      access(unpacked_bundle, R_OK) == 0;
  const char *memory_guard = env_or("T3FLARE_MEMORY_GUARD", "/usr/local/bin/t3flare-memory-guard");
  const char *memory_notes = env_or("T3FLARE_MEMORY_NOTES", "/run/t3flare-memory-guard");
  const char *docker_activate = env_or("T3FLARE_DOCKER_ACTIVATE", "/usr/local/bin/t3flare-docker-activate");
  const char *docker_state = env_or("T3FLARE_DOCKER_STATE", "/run/container-docker");
  const char *docker_socket = env_or("T3FLARE_DOCKER_SOCKET", "/var/run/docker.sock");
  const char *docker_pidfile = env_or("T3FLARE_DOCKER_PIDFILE", "/var/run/docker.pid");
  const char *docker_ctl = env_or("T3FLARE_CONTAINER_DOCKER", "/opt/t3flare/docker/bin/container-docker");
  const char *start_marker = env_or("T3FLARE_START_MARKER", "/run/t3flare-started");
  const char *skills_lock_done = env_or("T3FLARE_SKILLS_LOCK_DONE", "/run/t3flare-skills-locked");
  const char *report_host = env_or("T3FLARE_REPORT_HOST", "t3flare.internal");
  const char *report_port = env_or("T3FLARE_REPORT_PORT", "80");
  const char *reset_store = getenv("T3FLARE_RESET_STORE");
  const char *computerd_db = getenv("COMPUTERD_DB");
  const char *port_env = env_or("PORT", "8080");
  int listen_port = atoi(port_env);
  const char *guard_delay_env = getenv("T3FLARE_MEMORY_GUARD_DELAY_MS");
  int guard_fallback_ms = guard_delay_env != NULL ? atoi(guard_delay_env) : GUARD_FALLBACK_DELAY_MS;
  if (guard_fallback_ms < 0) guard_fallback_ms = 0;

  /* Start marker backdated by 50 ms so coarse-clock file scans never miss same-tick writes (zero sleep). */
  touch_backdated_marker(start_marker);

  /* Optional store reset when starting from another Workspace's snapshot. */
  if (reset_store != NULL && strcmp(reset_store, "1") == 0 && computerd_db != NULL && computerd_db[0] != '\0' &&
      strcmp(computerd_db, "memory") != 0) {
    unlink(computerd_db);
    char aux[4096];
    int n_wal = snprintf(aux, sizeof(aux), "%s-wal", computerd_db);
    if (n_wal > 0 && (size_t)n_wal < sizeof(aux)) unlink(aux);
    int n_shm = snprintf(aux, sizeof(aux), "%s-shm", computerd_db);
    if (n_shm > 0 && (size_t)n_shm < sizeof(aux)) unlink(aux);
  }

  /* Clear stale runtime state carried over from a snapshot. */
  rm_rf(memory_notes);
  rm_rf(docker_state);
  unlink(docker_pidfile);
  unlink(docker_socket);
  unlink(skills_lock_done);

  /* Self-pipe for async signal delivery into poll(). */
  if (pipe(g_sig_pipe) != 0) return 1;
  for (int i = 0; i < 2; i++) {
    fcntl(g_sig_pipe[i], F_SETFD, FD_CLOEXEC);
    set_nonblock(g_sig_pipe[i]);
  }

  struct sigaction sa;
  memset(&sa, 0, sizeof(sa));
  sa.sa_handler = on_signal;
  sigemptyset(&sa.sa_mask);
  sa.sa_flags = SA_RESTART;
  sigaction(SIGTERM, &sa, NULL);
  sigaction(SIGINT, &sa, NULL);
  sigaction(SIGCHLD, &sa, NULL);
  signal(SIGPIPE, SIG_IGN);

  /* Shared output pipe from computerd (and helpers) into this supervisor's ring buffer + stdout. */
  int out_pipe[2];
  if (pipe(out_pipe) != 0) return 1;
  fcntl(out_pipe[0], F_SETFD, FD_CLOEXEC);
  fcntl(out_pipe[1], F_SETFD, FD_CLOEXEC);
  set_nonblock(out_pipe[0]);

  /* Launch computerd FIRST (< 1 ms from PID 1 start) with all forwarded args.
   * When the unpacked bundle is installed, exec the symlinked Node binary (`computerd`) directly on
   * `bundle.mjs` with zero wrapper shell fork (bundle.mjs restores /proc/<pid>/comm via process.title). */
  const char *exec_path = use_unpacked ? unpacked_bin : computerd;
  size_t cd_argc = (size_t)argc + (use_unpacked ? 2 : 1);
  char **cd_argv = calloc(cd_argc, sizeof(char *));
  if (cd_argv == NULL) return 1;
  size_t arg_i = 0;
  cd_argv[arg_i++] = (char *)exec_path;
  if (use_unpacked) cd_argv[arg_i++] = (char *)unpacked_bundle;
  for (int i = 1; i < argc; i++) cd_argv[arg_i++] = argv[i];
  cd_argv[arg_i] = NULL;

  long long started_ms = now_monotonic_ms();
  pid_t computerd_pid = spawn_child(exec_path, cd_argv, out_pipe[1], true);
  free(cd_argv);
  if (computerd_pid < 0) return 1;

  /* Launch Docker socket activator (tiny C binary) beside computerd. */
  pid_t docker_pid = -1;
  if (access(docker_activate, X_OK) == 0 && access(docker_ctl, X_OK) == 0) {
    mkdir(docker_state, 0755);
    char act_pid[4096];
    char act_log[4096];
    int n_pid = snprintf(act_pid, sizeof(act_pid), "%s/activator.pid", docker_state);
    int n_log = snprintf(act_log, sizeof(act_log), "%s/dockerd.log", docker_state);
    if (n_pid > 0 && (size_t)n_pid < sizeof(act_pid) && n_log > 0 && (size_t)n_log < sizeof(act_log)) {
      char *docker_argv[] = {(char *)docker_activate, (char *)docker_socket, act_pid,
                             act_log,                 (char *)docker_ctl,    "_exec-activated",
                             NULL};
      docker_pid = spawn_child(docker_activate, docker_argv, out_pipe[1], true);
    }
  }

  /* Defer memory guard (bash + earlyoom) until after computerd is listening + initial sync window (or fallback). */
  pid_t guard_pid = -1;
  bool guard_wanted = (access(memory_guard, X_OK) == 0);
  bool guard_spawned = false;
  long long port_ready_ms = -1;
  if (guard_wanted && guard_fallback_ms == 0) {
    char *guard_argv[] = {(char *)memory_guard, NULL};
    guard_pid = spawn_child(memory_guard, guard_argv, out_pipe[1], false);
    guard_spawned = true;
  }

  bool forwarded_term = false;
  bool computerd_exited = false;
  int computerd_status = 0;

  while (!computerd_exited) {
    if (g_asked && !forwarded_term) {
      forwarded_term = true;
      kill(computerd_pid, SIGTERM);
    }

    if (guard_wanted && !guard_spawned) {
      long long now = now_monotonic_ms();
      if (port_ready_ms < 0 && tcp_port_listening(listen_port)) {
        port_ready_ms = now;
      }
      if ((port_ready_ms >= 0 && now - port_ready_ms >= GUARD_POST_READY_MS) ||
          (now - started_ms >= guard_fallback_ms)) {
        char *guard_argv[] = {(char *)memory_guard, NULL};
        guard_pid = spawn_child(memory_guard, guard_argv, out_pipe[1], false);
        guard_spawned = true;
      }
    }

    int timeout_ms = (guard_wanted && !guard_spawned) ? PORT_PROBE_INTERVAL_MS : 1000;
    struct pollfd pfds[2] = {
        {.fd = out_pipe[0], .events = POLLIN},
        {.fd = g_sig_pipe[0], .events = POLLIN},
    };
    int pr = poll(pfds, 2, timeout_ms);
    if (pr < 0 && errno != EINTR) break;

    if (pfds[0].revents & (POLLIN | POLLHUP)) {
      (void)drain_pipe(out_pipe[0]);
    }
    if (pfds[1].revents & POLLIN) {
      char sigbuf[64];
      while (read(g_sig_pipe[0], sigbuf, sizeof(sigbuf)) > 0) {}
    }

    /* Reap any exited children (also acts as PID 1 zombie reaper). */
    int wstatus = 0;
    pid_t wp;
    while ((wp = waitpid(-1, &wstatus, WNOHANG)) > 0) {
      if (wp == computerd_pid) {
        computerd_exited = true;
        if (WIFEXITED(wstatus)) {
          computerd_status = WEXITSTATUS(wstatus);
        } else if (WIFSIGNALED(wstatus)) {
          computerd_status = 128 + WTERMSIG(wstatus);
        } else {
          computerd_status = 1;
        }
      } else if (wp == docker_pid) {
        docker_pid = -1;
      } else if (wp == guard_pid) {
        guard_pid = -1;
      }
    }
  }

  /* Stop helper processes once computerd exits, draining out_pipe while waiting so a full pipe cannot deadlock. */
  if (docker_pid > 0) kill(docker_pid, SIGTERM);
  if (guard_pid > 0) kill(guard_pid, SIGTERM);
  long long helper_deadline = now_monotonic_ms() + HELPER_STOP_TIMEOUT_MS;
  while (docker_pid > 0 || guard_pid > 0) {
    (void)drain_pipe(out_pipe[0]);
    pid_t wp;
    while ((wp = waitpid(-1, NULL, WNOHANG)) > 0) {
      if (wp == docker_pid) docker_pid = -1;
      if (wp == guard_pid) guard_pid = -1;
    }
    if (docker_pid <= 0 && guard_pid <= 0) break;
    if (now_monotonic_ms() >= helper_deadline) break;
    struct pollfd pfds[2] = {
        {.fd = out_pipe[0], .events = POLLIN},
        {.fd = g_sig_pipe[0], .events = POLLIN},
    };
    int pr = poll_until(pfds, 2, helper_deadline);
    if (pr <= 0) break;
    if (pfds[0].revents & (POLLIN | POLLHUP)) (void)drain_pipe(out_pipe[0]);
    if (pfds[1].revents & POLLIN) {
      char sigbuf[64];
      while (read(g_sig_pipe[0], sigbuf, sizeof(sigbuf)) > 0) {}
    }
  }
  if (docker_pid > 0) {
    kill(docker_pid, SIGKILL);
    (void)waitpid(docker_pid, NULL, 0);
  }
  if (guard_pid > 0) {
    kill(guard_pid, SIGKILL);
    (void)waitpid(guard_pid, NULL, 0);
  }
  close(out_pipe[1]);

  /* Drain any remaining buffered output until EOF or up to 2 s in case a grandchild still holds the pipe. */
  long long drain_until = now_monotonic_ms() + DRAIN_TIMEOUT_MS;
  for (;;) {
    if (drain_pipe(out_pipe[0])) break;
    struct pollfd pfd = {.fd = out_pipe[0], .events = POLLIN};
    int pr = poll_until(&pfd, 1, drain_until);
    if (pr <= 0) break;
    if (drain_pipe(out_pipe[0])) break;
    if (pfd.revents & (POLLHUP | POLLERR)) break;
  }
  close(out_pipe[0]);

  if (!g_asked) {
    long long uptime_sec = (now_monotonic_ms() - started_ms) / 1000LL;
    send_exit_report(report_host, report_port, computerd_status, uptime_sec);
  }

  for (size_t i = 0; i < g_line_count; i++) {
    free(g_lines[(g_line_head + i) % KEEP_LINES]);
  }
  close(g_sig_pipe[0]);
  close(g_sig_pipe[1]);
  return computerd_status;
}
