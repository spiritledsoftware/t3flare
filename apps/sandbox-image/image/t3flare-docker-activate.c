/*
 * t3flare-docker-activate: minimal POSIX systemd-compatible socket activator for Container Docker (#332, ADR-0052).
 *
 * Usage:
 *   t3flare-docker-activate <socket-path> <pidfile> <log-path> <child-cmd> [child-args...]
 *
 * Owns <socket-path> across dockerd restarts (clean stop or earlyoom SIGKILL), wakes <child-cmd> on the first
 * connection via sd_listen_fds (FD 3, LISTEN_PID, LISTEN_FDS=1, LISTEN_FDNAMES=docker.socket), and shuts down cleanly
 * when supervise sends SIGTERM.
 */
#define _POSIX_C_SOURCE 200809L
#define _DEFAULT_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#ifdef __linux__
#include <sys/syscall.h>
#endif

/* Upper bound on FDs closed when SYS_close_range is unavailable: guards against multi-million RLIMIT_NOFILE loops. */
#define MAX_FALLBACK_CLOSE_FD 65536
/* Cap on queued client connections drained after a fast crash: guards against connection floods starving backoff. */
#define MAX_DRAIN_CONNECTIONS 256
/* Listen backlog on the activation socket: guards against dropping concurrent Testcontainers / SDK connects on wake. */
#define LISTEN_BACKLOG 128
/* Grace period before SIGKILL when forwarding SIGTERM to dockerd on Container shutdown. */
#define CHILD_SIGTERM_GRACE_MS 5000LL
/* Poll interval while waiting for dockerd to exit during shutdown grace. */
#define CHILD_POLL_INTERVAL_NS (50L * 1000L * 1000L)
/* Pause before retrying poll() if fork() fails under transient memory/pid pressure. */
#define FORK_RETRY_DELAY_MS 1000
/* Child exits faster than this are treated as startup crashes or rapid kills for crash-loop protection. */
#define FAST_EXIT_WINDOW_MS 5000LL
/* Base and cap shift for exponential crash-loop backoff (1s -> 2s -> 4s cap). */
#define BACKOFF_BASE_MS 1000
#define BACKOFF_MAX_SHIFT 2
/* Single fast SIGKILL (e.g. earlyoom) re-arms immediately; backoff starts on this many consecutive fast kills. */
#define FAST_SIGKILL_BACKOFF_THRESHOLD 2

static volatile sig_atomic_t g_stop = 0;
static int g_sig_write_fd = -1;

static void on_stop_signal(int sig) {
  (void)sig;
  g_stop = 1;
  if (g_sig_write_fd >= 0) {
    char b = 1;
    ssize_t r = write(g_sig_write_fd, &b, 1);
    (void)r;
  }
}

static long long now_ms(void) {
  struct timespec ts;
  if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
  return (long long)ts.tv_sec * 1000LL + (long long)(ts.tv_nsec / 1000000LL);
}

static int set_cloexec(int fd) {
  int flags = fcntl(fd, F_GETFD, 0);
  if (flags < 0) return -1;
  return fcntl(fd, F_SETFD, flags | FD_CLOEXEC);
}

static int set_nonblock(int fd) {
  int flags = fcntl(fd, F_GETFL, 0);
  if (flags < 0) return -1;
  return fcntl(fd, F_SETFL, flags | O_NONBLOCK);
}

static void close_fds_from(int min_fd) {
#if defined(__linux__) && defined(SYS_close_range)
  if (syscall(SYS_close_range, (unsigned int)min_fd, ~0U, 0U) == 0) return;
#endif
  long max_fd = sysconf(_SC_OPEN_MAX);
  if (max_fd < 0 || max_fd > MAX_FALLBACK_CLOSE_FD) max_fd = MAX_FALLBACK_CLOSE_FD;
  for (int fd = min_fd; fd < (int)max_fd; fd++) {
    (void)close(fd);
  }
}

static int write_pidfile(const char *pid_path) {
  size_t len = strlen(pid_path);
  char *tmp = malloc(len + 5);
  if (!tmp) return -1;
  memcpy(tmp, pid_path, len);
  memcpy(tmp + len, ".tmp", 5);

  int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC, 0644);
  if (fd < 0) {
    free(tmp);
    return -1;
  }
  char buf[32];
  int n = snprintf(buf, sizeof(buf), "%ld\n", (long)getpid());
  int ok = (n > 0 && write(fd, buf, (size_t)n) == n);
  if (close(fd) != 0) ok = 0;
  if (ok && rename(tmp, pid_path) != 0) ok = 0;
  if (!ok) (void)unlink(tmp);
  free(tmp);
  return ok ? 0 : -1;
}

static void drain_pending(int lfd) {
  int flags = fcntl(lfd, F_GETFL, 0);
  if (flags < 0) return;
  if (fcntl(lfd, F_SETFL, flags | O_NONBLOCK) < 0) return;
  for (int i = 0; i < MAX_DRAIN_CONNECTIONS; i++) {
    int cfd = accept(lfd, NULL, NULL);
    if (cfd < 0) break;
    (void)close(cfd);
  }
  (void)fcntl(lfd, F_SETFL, flags);
}

static void sleep_interruptible_ms(int sig_read_fd, int ms) {
  long long deadline = now_ms() + ms;
  while (!g_stop) {
    long long rem = deadline - now_ms();
    if (rem <= 0) break;
    struct pollfd pfd;
    pfd.fd = sig_read_fd;
    pfd.events = POLLIN;
    pfd.revents = 0;
    int r = poll(&pfd, 1, (int)rem);
    if (r > 0) break;
    if (r < 0 && errno != EINTR) break;
  }
}

static void backoff_after_fast_exit(int lfd, int sig_read_fd, int shift) {
  drain_pending(lfd);
  if (shift < 0) shift = 0;
  if (shift > BACKOFF_MAX_SHIFT) shift = BACKOFF_MAX_SHIFT;
  sleep_interruptible_ms(sig_read_fd, (1 << shift) * BACKOFF_BASE_MS);
}

static void stop_child(pid_t child_pid) {
  if (kill(child_pid, SIGTERM) != 0 && errno == ESRCH) return;
  long long deadline = now_ms() + CHILD_SIGTERM_GRACE_MS;
  int status = 0;
  while (now_ms() < deadline) {
    pid_t w = waitpid(child_pid, &status, WNOHANG);
    if (w == child_pid || (w < 0 && errno == ECHILD)) return;
    struct timespec ts = {0, CHILD_POLL_INTERVAL_NS};
    (void)nanosleep(&ts, NULL);
  }
  (void)kill(child_pid, SIGKILL);
  while (waitpid(child_pid, &status, 0) < 0 && errno == EINTR) {
  }
}

static void exec_child(int lfd, const char *log_path, char *const child_argv[]) {
  signal(SIGTERM, SIG_DFL);
  signal(SIGINT, SIG_DFL);
  signal(SIGPIPE, SIG_DFL);

  (void)setsid();

  /* Move lfd to >= 4 before touching FDs 0..3 so no dup2 can clobber it. */
  if (lfd < 4) {
    int moved = fcntl(lfd, F_DUPFD, 4);
    if (moved < 0) _exit(127);
    (void)close(lfd);
    lfd = moved;
  }

  int devnull = open("/dev/null", O_RDONLY);
  if (devnull >= 0) {
    if (devnull != 0) {
      (void)dup2(devnull, 0);
      (void)close(devnull);
    }
  }

  int logfd = open(log_path, O_WRONLY | O_CREAT | O_APPEND, 0644);
  if (logfd < 0) logfd = open("/dev/null", O_WRONLY);
  if (logfd >= 0) {
    (void)dup2(logfd, 1);
    (void)dup2(logfd, 2);
    if (logfd > 2) (void)close(logfd);
  }

  if (dup2(lfd, 3) < 0) _exit(127);
  if (fcntl(3, F_SETFD, 0) < 0) _exit(127);
  close_fds_from(4);

  char listen_pid[48];
  (void)snprintf(listen_pid, sizeof(listen_pid), "LISTEN_PID=%ld", (long)getpid());
  char *envp[] = {
      "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      "HOME=/root",
      "LANG=C.UTF-8",
      listen_pid,
      "LISTEN_FDS=1",
      "LISTEN_FDNAMES=docker.socket",
      NULL,
  };
  execve(child_argv[0], child_argv, envp);
  perror("t3flare-docker-activate: execve");
  _exit(127);
}

int main(int argc, char *argv[]) {
  if (argc < 5) {
    fprintf(stderr, "usage: %s <socket-path> <pidfile> <log-path> <child-cmd> [child-args...]\n", argv[0]);
    return 2;
  }

  const char *sock_path = argv[1];
  const char *pid_path = argv[2];
  const char *log_path = argv[3];
  char *const *child_argv = &argv[4];

  struct sockaddr_un addr;
  size_t sock_len = strlen(sock_path);
  size_t max_sock_len = sizeof(addr.sun_path) - 1;
  if (sock_len == 0) {
    fprintf(stderr, "t3flare-docker-activate: socket path must be non-empty\n");
    return 2;
  }
  if (sock_len > max_sock_len) {
    fprintf(stderr, "t3flare-docker-activate: socket path length %zu exceeds Unix socket limit of %zu bytes: %s\n",
            sock_len, max_sock_len, sock_path);
    return 2;
  }

  int sig_pipe[2] = {-1, -1};
  int lfd = -1;
  int bound = 0;

  if (pipe(sig_pipe) != 0) {
    perror("t3flare-docker-activate: pipe");
    return 1;
  }
  (void)set_cloexec(sig_pipe[0]);
  (void)set_cloexec(sig_pipe[1]);
  (void)set_nonblock(sig_pipe[0]);
  (void)set_nonblock(sig_pipe[1]);
  g_sig_write_fd = sig_pipe[1];

  struct sigaction sa;
  memset(&sa, 0, sizeof(sa));
  sa.sa_handler = on_stop_signal;
  sigemptyset(&sa.sa_mask);
  sa.sa_flags = 0; /* Do not set SA_RESTART so waitpid() wakes immediately on SIGTERM/SIGINT. */
  if (sigaction(SIGTERM, &sa, NULL) != 0 || sigaction(SIGINT, &sa, NULL) != 0) {
    perror("t3flare-docker-activate: sigaction");
    goto fail;
  }
  signal(SIGPIPE, SIG_IGN);

  lfd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (lfd < 0) {
    perror("t3flare-docker-activate: socket");
    goto fail;
  }
  (void)set_cloexec(lfd);

  (void)unlink(sock_path);
  memset(&addr, 0, sizeof(addr));
  addr.sun_family = AF_UNIX;
  memcpy(addr.sun_path, sock_path, sock_len + 1);

  if (bind(lfd, (struct sockaddr *)&addr, (socklen_t)sizeof(addr)) != 0) {
    perror("t3flare-docker-activate: bind");
    goto fail;
  }
  bound = 1;
  if (chmod(sock_path, 0660) != 0) {
    perror("t3flare-docker-activate: chmod");
    goto fail;
  }
  if (listen(lfd, LISTEN_BACKLOG) != 0) {
    perror("t3flare-docker-activate: listen");
    goto fail;
  }
  if (write_pidfile(pid_path) != 0) {
    perror("t3flare-docker-activate: write pidfile");
    goto fail;
  }

  int consecutive_fast_failures = 0;
  int consecutive_fast_kills = 0;

  while (!g_stop) {
    struct pollfd pfds[2];
    pfds[0].fd = lfd;
    pfds[0].events = POLLIN;
    pfds[0].revents = 0;
    pfds[1].fd = sig_pipe[0];
    pfds[1].events = POLLIN;
    pfds[1].revents = 0;

    int ready = poll(pfds, 2, -1);
    if (ready < 0) {
      if (errno == EINTR) continue;
      perror("t3flare-docker-activate: poll");
      break;
    }
    if (g_stop || (pfds[1].revents & POLLIN)) break;
    if (pfds[0].revents & (POLLERR | POLLHUP | POLLNVAL)) {
      fprintf(stderr, "t3flare-docker-activate: listening socket error\n");
      break;
    }
    if (!(pfds[0].revents & POLLIN)) continue;

    long long started_ms = now_ms();
    pid_t child_pid = fork();
    if (child_pid < 0) {
      perror("t3flare-docker-activate: fork");
      sleep_interruptible_ms(sig_pipe[0], FORK_RETRY_DELAY_MS);
      continue;
    }
    if (child_pid == 0) {
      exec_child(lfd, log_path, child_argv);
    }

    int status = 0;
    pid_t w = -1;
    while (!g_stop) {
      w = waitpid(child_pid, &status, 0);
      if (w == child_pid) break;
      if (w < 0 && errno == EINTR) continue;
      break;
    }

    if (g_stop) {
      if (w != child_pid) stop_child(child_pid);
      break;
    }

    long long elapsed_ms = now_ms() - started_ms;
    int clean_exit = WIFEXITED(status) && WEXITSTATUS(status) == 0;
    int fast_sigkill = WIFSIGNALED(status) && WTERMSIG(status) == SIGKILL && elapsed_ms < FAST_EXIT_WINDOW_MS;

    if (clean_exit || elapsed_ms >= FAST_EXIT_WINDOW_MS) {
      consecutive_fast_failures = 0;
      consecutive_fast_kills = 0;
    } else if (fast_sigkill) {
      consecutive_fast_kills++;
      consecutive_fast_failures = 0;
      if (consecutive_fast_kills >= FAST_SIGKILL_BACKOFF_THRESHOLD) {
        backoff_after_fast_exit(lfd, sig_pipe[0], consecutive_fast_kills - FAST_SIGKILL_BACKOFF_THRESHOLD);
      }
    } else {
      consecutive_fast_failures++;
      consecutive_fast_kills = 0;
      backoff_after_fast_exit(lfd, sig_pipe[0], consecutive_fast_failures - 1);
    }
  }

  (void)unlink(sock_path);
  (void)unlink(pid_path);
  (void)close(lfd);
  (void)close(sig_pipe[0]);
  (void)close(sig_pipe[1]);
  return 0;

fail:
  if (bound) (void)unlink(sock_path);
  if (lfd >= 0) (void)close(lfd);
  if (sig_pipe[0] >= 0) (void)close(sig_pipe[0]);
  if (sig_pipe[1] >= 0) (void)close(sig_pipe[1]);
  return 1;
}
