/* 第二轮 Android/C 边界回归。直接包含生产源，纯函数与真实 libc 互层都测；不创建/杀无关进程。 */
/* 多个生产 .c 合进一个翻译单元时，必须在任何系统头之前开启 POSIX/GNU 接口。 */
#define _GNU_SOURCE
#define main seccomp_enosys_run_main
#include "../../native/seccomp-enosys-run.c"
#undef main
#define main ptyhost_main
#include "../../native/ptyhost.c"
#undef main
/* exec-shim 使用 aarch64 裸系统调用寄存器；其它主机仍编译并覆盖 seccomp/ptyhost 探针。 */
#if defined(__aarch64__)
/* bionic 头文件的 AT_FDCWD 写成 "- 100"，垫片的独立无头文件写法是 "-100"；同一值，避免宏形式告警。 */
#undef AT_FDCWD
#include "../../native/exec-shim.c"

/* 本机测试用 bionic 跑非 BIONIC 分支；给垫片的 glibc errno 名接一座小桥。正式库仍按 build.sh 分开编译。 */
#ifdef __ANDROID__
extern int *__errno(void);
int *__errno_location(void) { return __errno(); }
#endif
#endif

static int checks = 0, failures = 0;
static const char *null_str;
#if defined(__aarch64__)
static char *null_buf;
static char *const *null_av;
#endif
#define CHECK(name, expr) do { \
  checks++; \
  if (expr) printf("ok %d - %s\n", checks, name); \
  else { failures++; printf("not ok %d - %s (line %d)\n", checks, name, __LINE__); } \
} while (0)

static int feed_ctl(struct ctl_line *line, const char *s, long *a, long *b) {
  int fired = 0;
  while (*s) if (ctl_line_char(line, *s++, a, b)) fired++;
  return fired;
}

static void test_seccomp(void) {
  CHECK("pidfd 接受最小有效 fd 3", parse_pidfd("3") == 3);
  CHECK("pidfd 接受普通 fd", parse_pidfd("42") == 42);
  CHECK("pidfd 拒绝 NULL", parse_pidfd(null_str) == -1);
  CHECK("pidfd 拒绝空串", parse_pidfd("") == -1);
  CHECK("pidfd 拒绝 0/2", parse_pidfd("0") == -1 && parse_pidfd("2") == -1);
  CHECK("pidfd 拒绝符号与前导空格", parse_pidfd("+3") == -1 && parse_pidfd(" 3") == -1 && parse_pidfd("-3") == -1);
  CHECK("pidfd 拒绝尾随垃圾", parse_pidfd("3junk") == -1 && parse_pidfd("3 ") == -1);
  CHECK("pidfd 拒绝 long 溢出", parse_pidfd("999999999999999999999999999999") == -1);
  CHECK("pidfd 拒绝 int 溢出", sizeof(int) < sizeof(long) ? parse_pidfd("2147483648") == -1 : 1);

  CHECK("detach_name 拒绝 NULL/空名", detach_name(null_str) == 0 && detach_name("") == 0);
  CHECK("detach_name 内建完整名匹配", detach_name("gdb") == 1 && detach_name("lldb-server") == 1);
  CHECK("detach_name 版本后缀不误放", detach_name("gdb-18.1") == 0);
  CHECK("detach_name 环境清单精确匹配", ({ setenv("ENOSYS_RUN_DETACH", "alpha:beta", 1); detach_name("beta") == 1 && detach_name("bet") == 0; }));
  unsetenv("ENOSYS_RUN_DETACH");
  char unterminated[512];
  memset(unterminated, 'x', sizeof unterminated);
  CHECK("detach_name 512 字节无 NUL 有界拒绝", detach_name(unterminated) == 0);

  CHECK("main argc=0/argv=NULL 安全拒绝", seccomp_enosys_run_main(0, NULL) == 127);
  char *null_argv0[] = { NULL };
  char *empty_argv0[] = { (char *)"", NULL };
  char *null_target[] = { (char *)"enosys-run", NULL };
  CHECK("main argv[0]=NULL 安全拒绝", seccomp_enosys_run_main(1, null_argv0) == 127);
  CHECK("main argv[0] 空串安全拒绝", seccomp_enosys_run_main(1, empty_argv0) == 127);
  CHECK("main argc 内目标 NULL 安全拒绝", seccomp_enosys_run_main(2, null_target) == 127);
  char out[8];
  CHECK("loader_target 拒绝空输出/零容量", loader_target(1, NULL, 0) == 0 && loader_target(1, out, 0) == 0);
}

static void test_ptyhost(void) {
  CHECK("启动尺寸正常解析", parse_dim("24", 80) == 24 && parse_dim("80", 24) == 80);
  CHECK("启动尺寸正值溢出饱和", parse_dim("999999999999999999999999999", 24) == 65535);
  CHECK("启动尺寸负值溢出回默认", parse_dim("-999999999999999999999999999", 24) == 24);
  CHECK("启动尺寸拒绝半截数字", parse_dim("24junk", 80) == 80);

  long a = 0, b = 0;
  CHECK("控制行解析 rows cols", parse_resize("24 80", &a, &b) == 1 && a == 24 && b == 80);
  CHECK("控制行允许尾部空白", parse_resize("25 81 \t\r", &a, &b) == 1 && a == 25 && b == 81);
  CHECK("控制行正溢出保留 LONG_MAX 供钳位", parse_resize("999999999999999999999999999 90", &a, &b) == 1 && a == LONG_MAX && b == 90);
  CHECK("控制行负溢出保留 LONG_MIN 供默认", parse_resize("-999999999999999999999999999 90", &a, &b) == 1 && a == LONG_MIN && b == 90);
  CHECK("控制行拒绝缺列/垃圾/无分隔", parse_resize("24", &a, &b) == 0 && parse_resize("24 80x", &a, &b) == 0 && parse_resize("24x 80", &a, &b) == 0);

  struct ctl_line line = {0};
  a = b = 0;
  CHECK("63 字节短行仍生效", ({
    char text[65];
    memset(text, ' ', 63);
    memcpy(text, "12 34", 5);
    text[63] = '\n'; text[64] = 0;
    feed_ctl(&line, text, &a, &b) == 1 && a == 12 && b == 34;
  }));
  a = b = 0;
  CHECK("64 字节超长行整行丢弃", ({
    char text[66];
    memset(text, ' ', 64);
    memcpy(text, "12 34", 5);
    text[64] = '\n'; text[65] = 0;
    feed_ctl(&line, text, &a, &b) == 0;
  }));
  CHECK("超长行后的下一条正常行恢复", feed_ctl(&line, "40 50\n", &a, &b) == 1 && a == 40 && b == 50);
  CHECK("跨多次写入的超长行也丢弃", ({
    int fires = feed_ctl(&line, "11 22", &a, &b);
    for (int i = 0; i < 100; i++) fires += feed_ctl(&line, " ", &a, &b);
    fires += feed_ctl(&line, "\n", &a, &b);
    fires == 0;
  }));
  CHECK("跨写超长行之后也恢复", feed_ctl(&line, "41 51\n", &a, &b) == 1 && a == 41 && b == 51);
}

#if defined(__aarch64__)
static void test_exec_shim(void) {
  char buf[16];
  char *av[] = { (char *)"test", NULL };
  char *ev[] = { NULL };
  int pid = -1;

  errno = 0;
  CHECK("readlink NULL path -> -1/EFAULT", readlink(null_str, buf, sizeof buf) == -1 && errno == EFAULT);
  errno = 0;
  CHECK("readlink NULL buffer -> -1/EFAULT", readlink("/proc/self/exe", null_buf, sizeof buf) == -1 && errno == EFAULT);
  errno = 0;
  CHECK("readlinkat NULL path -> -1/EFAULT", readlinkat(AT_FDCWD, null_str, buf, sizeof buf) == -1 && errno == EFAULT);

  /* 让旧版 mkplan 确实会走到 path 解引用；新版必须在进入前返回。 */
  setenv("CCAPP_LD", "/system/bin/sh", 1);
  errno = 0;
  CHECK("execve NULL path -> -1/EFAULT", execve(null_str, av, ev) == -1 && errno == EFAULT);
  errno = 0;
  CHECK("execvpe NULL file -> -1/EFAULT", execvpe(null_str, av, ev) == -1 && errno == EFAULT);
  errno = 0;
  CHECK("execveat NULL path -> -1/EFAULT", execveat(AT_FDCWD, null_str, av, ev, 0) == -1 && errno == EFAULT);
  errno = 0;
  CHECK("execveat 相对路径负 dirfd -> EBADF", execveat(-2, "relative", av, ev, 0) == -1 && errno == EBADF);
  errno = 0;
  CHECK("execveat AT_EMPTY_PATH 负 fd -> EBADF", execveat(-2, "", av, ev, AT_EMPTY_PATH_) == -1 && errno == EBADF);
  errno = 0;
  CHECK("execveat 绝对路径仍忽略负 dirfd", execveat(-2, "/definitely/not/a/cccodroid/file", av, ev, 0) == -1 && errno == ENOENT);

  CHECK("posix_spawn NULL path -> EFAULT", posix_spawn(&pid, null_str, NULL, NULL, av, ev) == EFAULT);
  CHECK("posix_spawn NULL pid -> EFAULT", posix_spawn(NULL, "/system/bin/sh", NULL, NULL, av, ev) == EFAULT);
  CHECK("posix_spawn NULL argv/envp -> EFAULT", posix_spawn(&pid, "/system/bin/sh", NULL, NULL, null_av, ev) == EFAULT && posix_spawn(&pid, "/system/bin/sh", NULL, NULL, av, null_av) == EFAULT);
  CHECK("posix_spawnp NULL file/pid -> EFAULT", posix_spawnp(&pid, null_str, NULL, NULL, av, ev) == EFAULT && posix_spawnp(NULL, "sh", NULL, NULL, av, ev) == EFAULT);

  unsigned char plain[] = { 'e', 'c', 'h', 'o' };
  unsigned char elf[] = { 0x7f, 'E', 'L', 'F' };
  unsigned char shebang[] = { '#', '!', '/', 'b' };
  CHECK("is_plain_script pread64 负返回不回落 sh", plain_script_header(-29, plain) == 0 && plain_script_header(-1, NULL) == 0);
  CHECK("is_plain_script 仍识别 ELF/shebang", plain_script_header(4, elf) == 0 && plain_script_header(4, shebang) == 0);
  CHECK("is_plain_script 普通文本仍允许 sh 回退", plain_script_header(4, plain) == 1);
  unsetenv("CCAPP_LD");
}
#endif

int main(void) {
  test_seccomp();
  test_ptyhost();
#if defined(__aarch64__)
  test_exec_shim();
#endif
  printf("second-round native boundaries: %d checks, %d failures\n", checks, failures);
  return failures ? 1 : 0;
}
