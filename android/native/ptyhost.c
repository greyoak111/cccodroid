/* ptyhost —— 给网关的应用内终端开一个伪终端。
 *
 * node 没有 pty（node-pty 是原生模块，得为每个 node 版本编），所以由这个小程序代劳：
 *   ptyhost <rows> <cols> <程序> [参数…]
 * 在新会话里 fork 出程序，它的 stdin/stdout/stderr 都是 pty 的从端；
 *   本进程 stdin  → pty（键盘输入原样转过去）
 *   pty           → 本进程 stdout（终端输出原样转回来）
 *   fd 3 一行一条 "rows cols\n" → 改窗口大小（TIOCSWINSZ，子进程收到 SIGWINCH）
 * 子进程退出 → 把剩余输出排干后以同样的退出码退出；stdin 关闭（网关不要它了）→ 给整个会话发 SIGHUP。
 * 只用 posix_openpt 那一套，不依赖 forkpty（老 API 级别的 bionic 没有）。 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>

static int wr(int fd, const char *p, ssize_t n) {
  while (n > 0) {
    ssize_t w = write(fd, p, n);
    if (w < 0) { if (errno == EINTR) continue; return -1; }
    p += w; n -= w;
  }
  return 0;
}

static pid_t wait_pid(pid_t pid, int *status, int options) {
  pid_t w;
  while ((w = waitpid(pid, status, options)) < 0 && errno == EINTR) {}
  return w;
}

static unsigned short clamp_dim(long v, unsigned short def) {
  if (v <= 0) return def;
  if (v > 65535) return 65535;
  return (unsigned short)v;
}

static unsigned short parse_dim(const char *s, unsigned short def) {
  if (!s || !*s) return def;
  errno = 0;
  char *end = NULL;
  long v = strtol(s, &end, 10);
  if (end == s || !end || *end != '\0') return def;
  if (errno == ERANGE) return v > 0 ? 65535 : def;
  return clamp_dim(v, def);
}

/* fd 3 的 "rows cols"：strtol 饱和到 LONG_{MIN,MAX} 后交 setsize 钳位，禁止溢出回绕与半截数字。 */
static int parse_resize(const char *s, long *a, long *b) {
  if (!s || !a || !b) return 0;
  char *p = NULL;
  errno = 0;
  long x = strtol(s, &p, 10);
  if (p == s || (*p != ' ' && *p != '\t' && *p != '\r')) return 0;
  while (*p == ' ' || *p == '\t' || *p == '\r') p++;
  if (!*p) return 0;
  errno = 0;
  char *end = NULL;
  long y = strtol(p, &end, 10);
  if (end == p) return 0;
  while (*end == ' ' || *end == '\t' || *end == '\r') end++;
  if (*end) return 0;
  *a = x; *b = y;
  return 1;
}

/* 一行最多 63 字节。超长行从首个装不下的字节起一直丢到换行，绝不能把截断前缀当有效尺寸。 */
struct ctl_line { char data[64]; size_t len; int drop; };
static int ctl_line_char(struct ctl_line *line, char ch, long *a, long *b) {
  if (ch == '\n') {
    int ok = 0;
    if (!line->drop) {
      line->data[line->len] = 0;
      ok = parse_resize(line->data, a, b);
    }
    line->len = 0;
    line->drop = 0;
    return ok;
  }
  if (line->drop) return 0;
  if (line->len >= sizeof line->data - 1) {
    line->len = 0;
    line->drop = 1;
    return 0;
  }
  line->data[line->len++] = ch;
  return 0;
}

static void setsize(int fd, long rows, long cols) {
  struct winsize ws;
  memset(&ws, 0, sizeof ws);
  ws.ws_row = clamp_dim(rows, 24);
  ws.ws_col = clamp_dim(cols, 80);
  ioctl(fd, TIOCSWINSZ, &ws);
}

int main(int argc, char **argv) {
  if (argc < 4) { fprintf(stderr, "usage: ptyhost rows cols prog [args...]\n"); return 2; }
  long rows = (long)parse_dim(argv[1], 24), cols = (long)parse_dim(argv[2], 80);

  /* 先检查 stdin 和 fd 3 在不在：避免 0..2 关闭时 posix_openpt 占用 0..2 或被误当成控制管道 */
  int in_open = fcntl(0, F_GETFD) >= 0;
  int ctl = fcntl(3, F_GETFD) >= 0 ? 3 : -1;
  int m = posix_openpt(O_RDWR | O_NOCTTY);
  if (m >= 0 && m <= 2) {
    int m2 = fcntl(m, F_DUPFD_CLOEXEC, 4);
    close(m);
    m = m2;
  }
  if (m < 0 || grantpt(m) < 0 || unlockpt(m) < 0) { perror("ptyhost: openpt"); return 1; }
  char sname[128];
  int pr = ptsname_r(m, sname, sizeof sname);   /* 返回的是错误号，不设 errno：perror 会打出不相干的原因（11-04 报告 二） */
  if (pr != 0) { fprintf(stderr, "ptyhost: ptsname: %s\n", strerror(pr)); return 1; }
  setsize(m, rows, cols);

  pid_t pid = fork();
  if (pid < 0) { perror("ptyhost: fork"); return 1; }
  if (pid == 0) {
    close(m);
    if (ctl >= 0) close(ctl);
    setsid();
    int s = open(sname, O_RDWR);
    if (s < 0) { perror("ptyhost: open slave"); _exit(127); }
    ioctl(s, TIOCSCTTY, 0);
    dup2(s, 0); dup2(s, 1); dup2(s, 2);
    if (s > 2) close(s);
    signal(SIGPIPE, SIG_DFL);
    execvp(argv[3], argv + 3);
    fprintf(stderr, "ptyhost: exec %s: %s\r\n", argv[3], strerror(errno));
    _exit(127);
  }

  signal(SIGPIPE, SIG_IGN);
  /* 非阻塞 PTY 主端 + 有界写缓冲 + POLLOUT：避免粘贴大段文本且子进程同时大量输出时双向缓冲满导致死锁（P2-07） */
  int mfl = fcntl(m, F_GETFL, 0);
  if (mfl >= 0) fcntl(m, F_SETFL, mfl | O_NONBLOCK);
  char buf[16384], txbuf[65536];
  struct ctl_line line = {0};
  size_t txoff = 0, txlen = 0;
  for (;;) {
    struct pollfd p[3];
    int n = 0;
    p[n].fd = m; p[n].events = POLLIN | (txlen > 0 ? POLLOUT : 0); n++;
    int iin = -1, ictl = -1;
    if (in_open && txlen < sizeof txbuf) { iin = n; p[n].fd = 0; p[n].events = POLLIN; n++; }
    if (ctl >= 0) { ictl = n; p[n].fd = ctl; p[n].events = POLLIN; n++; }
    if (poll(p, n, -1) < 0) { if (errno == EINTR) continue; break; }

    if (p[0].revents & POLLOUT) {
      while (txlen > 0) {
        ssize_t w = write(m, txbuf + txoff, txlen);
        if (w > 0) {
          txoff += (size_t)w;
          txlen -= (size_t)w;
          if (txlen == 0) txoff = 0;
        } else if (w < 0 && errno == EINTR) {
          continue;
        } else if (w < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
          break;
        } else {
          txoff = txlen = 0;
          break;
        }
      }
      if (txlen > 0 && txoff > 0) {
        memmove(txbuf, txbuf + txoff, txlen);
        txoff = 0;
      }
    }
    if (p[0].revents & (POLLIN | POLLHUP | POLLERR)) {
      ssize_t r = read(m, buf, sizeof buf);
      if (r > 0) { if (wr(1, buf, r) < 0) break; }
      else if (r < 0 && (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK)) {}
      else break;                               /* EIO：从端全关了，子进程（及其后代）都走了 */
    }
    if (iin >= 0 && p[iin].revents) {
      size_t space = sizeof txbuf - (txoff + txlen);
      if (space == 0 && txoff > 0) {
        memmove(txbuf, txbuf + txoff, txlen);
        txoff = 0;
        space = sizeof txbuf - txlen;
      }
      size_t want = space < sizeof buf ? space : sizeof buf;
      ssize_t r = want > 0 ? read(0, txbuf + txoff + txlen, want) : 0;
      if (r > 0) {
        txlen += (size_t)r;
        while (txlen > 0) {
          ssize_t w = write(m, txbuf + txoff, txlen);
          if (w > 0) {
            txoff += (size_t)w;
            txlen -= (size_t)w;
            if (txlen == 0) txoff = 0;
          } else if (w < 0 && errno == EINTR) {
            continue;
          } else if (w < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
            break;
          } else {
            txoff = txlen = 0;
            break;
          }
        }
        if (txlen > 0 && txoff > 0) {
          memmove(txbuf, txbuf + txoff, txlen);
          txoff = 0;
        }
      } else if (r == 0 || (r < 0 && errno != EINTR && errno != EAGAIN && errno != EWOULDBLOCK)) {
        /* 网关关掉了终端：先 SIGHUP；交互式 mksh 会忽略它，1 秒后整组 SIGKILL */
        in_open = 0;
        kill(-pid, SIGHUP); kill(pid, SIGHUP);
        close(m);
        for (int i = 0; i < 10 && wait_pid(pid, NULL, WNOHANG) == 0; i++) usleep(100000);
        kill(-pid, SIGKILL); kill(pid, SIGKILL);
        wait_pid(pid, NULL, WNOHANG);
        return 129;
      }
    }
    if (ictl >= 0 && p[ictl].revents) {
      ssize_t r = read(ctl, buf, sizeof buf);
      if (r < 0 && errno == EINTR) continue;   /* 被信号打断不是管道关了，别从此不再调窗口大小（11-04 报告 二） */
      if (r <= 0) { ctl = -1; continue; }
      for (ssize_t i = 0; i < r; i++) {
        long a = 0, b = 0;
        if (ctl_line_char(&line, buf[i], &a, &b)) {
          setsize(m, a, b);
          kill(-pid, SIGWINCH);
        }
      }
    }
  }
  int st = 0;
  if (wait_pid(pid, &st, WNOHANG) == 0) {
    /* 和上面网关关终端那条一致：SIGHUP 后最多等 1 秒，不走就整组 SIGKILL，别在阻塞 waitpid 上永远挂着（审查 10-29 第六份 低6） */
    kill(-pid, SIGHUP); kill(pid, SIGHUP);
    pid_t w = 0;
    for (int i = 0; i < 10 && (w = wait_pid(pid, &st, WNOHANG)) == 0; i++) usleep(100000);
    if (w == 0) { kill(-pid, SIGKILL); kill(pid, SIGKILL); wait_pid(pid, &st, 0); }
  }
  if (WIFEXITED(st)) return WEXITSTATUS(st);
  if (WIFSIGNALED(st)) return 128 + WTERMSIG(st);
  return 0;
}
