package cc.codroid;

import java.io.File;
import java.nio.file.Files;
import java.util.concurrent.TimeUnit;

/** 用两个真实 JVM 验证恢复锁不是只有进程内 synchronized。 */
public final class PrivateBackupStoreLockTest {
    public static void main(String[] args) throws Exception {
        if (args.length == 2 && "child".equals(args[0])) {
            File root = new File(args[1]);
            Files.write(new File(root, "ready").toPath(), new byte[] { 1 });
            PrivateBackupStore.withLock(root, () -> Files.write(new File(root, "acquired").toPath(), new byte[] { 1 }));
            return;
        }
        File root = Files.createTempDirectory("cc-backup-lock-").toFile();
        final Process[] child = { null };
        try {
            PrivateBackupStore.withLock(root, () -> {
                File acquired = new File(root, "acquired");
                child[0] = new ProcessBuilder(System.getProperty("java.home") + "/bin/java", "-cp", System.getProperty("java.class.path"),
                    PrivateBackupStoreLockTest.class.getName(), "child", root.getAbsolutePath()).inheritIO().start();
                long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10);
                while (!new File(root, "ready").isFile() && System.nanoTime() < deadline) Thread.sleep(20);
                if (!new File(root, "ready").isFile()) throw new AssertionError("子进程未就绪");
                Thread.sleep(300);
                if (acquired.isFile()) throw new AssertionError("子进程在父进程持锁时进入临界区");
                if (!child[0].isAlive()) throw new AssertionError("子进程在获锁前异常退出");
            });
            if (!child[0].waitFor(10, TimeUnit.SECONDS) || child[0].exitValue() != 0) throw new AssertionError("子进程未正常完成");
            if (!new File(root, "acquired").isFile()) throw new AssertionError("释放后子进程仍未获锁");
            System.out.println("✓ PrivateBackupStoreLockTest：跨 JVM 互斥通过");
        } finally {
            if (child[0] != null && child[0].isAlive()) child[0].destroyForcibly();
            PrivateBackupStore.deleteTree(root);
        }
    }
}
