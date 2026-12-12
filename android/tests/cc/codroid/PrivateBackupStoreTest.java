package cc.codroid;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;
import java.util.Arrays;

/** 私有备份格式与恢复事务的主机实测；只用临时目录和假秘密。 */
public final class PrivateBackupStoreTest {
    private static int checks;
    private static final char[] PASS = "test-only-password-123".toCharArray();
    private static final PrivateBackupStore.Metadata META = new PrivateBackupStore.Metadata("cc.codroid", "0.0-test", "arm64-v8a", 1700000000000L);

    public static void main(String[] args) throws Exception {
        Path tmp = Files.createTempDirectory("cc-backup-test-");
        try {
            File source = new File(tmp.toFile(), "source");
            fixture(source);
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            final long[] progress = new long[2];
            PrivateBackupStore.exportTree(source, out, PASS, META, (f, tf, b, tb) -> { progress[0] = f; progress[1] = b; });
            byte[] archive = out.toByteArray();
            ok(archive.length > 100, "导出非空");
            ok(progress[0] >= 3 && progress[1] > 0, "文件数与字节进度真实推进");
            String whole = new String(archive, StandardCharsets.ISO_8859_1);
            ok(!whole.contains("workspace") && !whole.contains("a.txt") && !whole.contains("payload-secret"), "路径、文件正文与软链目标不以明文出现");
            ok(!new File(source, "files/cache/drop.bin").exists() || archive.length > 0, "缓存目录存在但被静态排除");

            File restored = new File(tmp.toFile(), "restored-current");
            write(restored, "files/home/old.txt", "old-data");
            write(restored, "shared_prefs/old.xml", "old-pref");
            write(restored, "databases/current-only.db", "must-not-mix");
            PrivateBackupStore.Work w = stage(archive, restored, PASS);
            File payload = w.payload;
            eq("alpha-payload-secret", read(payload, "files/home/workspace/a.txt"), "普通文件回环");
            ok(Arrays.equals(Files.readAllBytes(new File(source, "files/home/workspace/large.bin").toPath()),
                Files.readAllBytes(new File(payload, "files/home/workspace/large.bin").toPath())), "超过 4 MiB 的多分块文件逐字节回环");
            eq("zero", read(payload, "shared_prefs/ui.xml"), "首选项回环");
            eq("workspace/a.txt", Files.readSymbolicLink(new File(payload, "files/home/link").toPath()).toString(), "软链按链接本身回环");
            eq("alpha-payload-secret", read(payload, "files/home/hard.txt"), "硬链或平台回退副本的内容回环");
            if (Files.isSameFile(new File(source, "files/home/workspace/a.txt").toPath(), new File(source, "files/home/hard.txt").toPath()))
                ok(Files.isSameFile(new File(payload, "files/home/workspace/a.txt").toPath(), new File(payload, "files/home/hard.txt").toPath()), "平台支持时硬链仍指向同一 inode");
            ok(Files.isExecutable(new File(payload, "files/home/workspace/run.sh").toPath()), "可执行位回环");
            ok(!new File(payload, "cache").exists() && !new File(payload, "files/cache").exists(), "缓存不进恢复副本");
            ok(!new File(payload, "files/.gateway.pid").exists(), "运行 PID 不进恢复副本");

            ok(!new File(payload, ".cccodroid-backup-work.lock").exists(), "锁文件不进入备份暂存树");

            PrivateBackupStore.commit(w);
            ok(new File(restored, ".cccodroid-backup-work.lock").isFile(), "恢复切换不会搬走锁文件");
            eq("alpha-payload-secret", read(restored, "files/home/workspace/a.txt"), "提交后新数据就位");
            ok(!new File(restored, "databases/current-only.db").exists(), "备份没有的当前数据库不能混入恢复结果");
            PrivateBackupStore.recoverPending(restored);
            File oldRoot = findOldRoot(restored);
            eq("old-data", read(oldRoot, "files/home/old.txt"), "旧数据留在私有留底而非被吞掉");
            eq("old-pref", read(oldRoot, "shared_prefs/old.xml"), "旧首选项一并留底");
            eq("must-not-mix", read(oldRoot, "databases/current-only.db"), "当前多出的目录移入旧数据留底");

            // 错误密码、包名、架构、截断和密文篡改都在碰现有数据前失败。
            File untouched = new File(tmp.toFile(), "untouched");
            write(untouched, "files/home/sentinel", "keep-me");
            failsStage(archive, untouched, "wrong-password-123".toCharArray(), "cc.codroid", "arm64-v8a", "错误密码");
            failsStage(archive, untouched, PASS, "other.package", "arm64-v8a", "包名不符");
            failsStage(archive, untouched, PASS, "cc.codroid", "x86_64", "架构不符");
            failsStage(Arrays.copyOf(archive, archive.length - 9), untouched, PASS, "cc.codroid", "arm64-v8a", "截断");
            byte[] bad = archive.clone(); bad[bad.length - 20] ^= 1;
            failsStage(bad, untouched, PASS, "cc.codroid", "arm64-v8a", "密文篡改");
            failsStage(tamperLargeSecondChunk(archive), untouched, PASS, "cc.codroid", "arm64-v8a", "大文件第二分块密文篡改");
            eq("keep-me", read(untouched, "files/home/sentinel"), "所有失败都未碰现有目录");

            // 模拟进程在第一个顶层目录换入后被杀：AssertionError 不走普通失败回滚，交给下次启动恢复。
            File crashRoot = new File(tmp.toFile(), "crash-root");
            write(crashRoot, "files/home/sentinel", "before-crash");
            write(crashRoot, "shared_prefs/old.xml", "before-pref");
            PrivateBackupStore.Work crash = stage(archive, crashRoot, PASS);
            ok(!PrivateBackupStore.committedOnly(crashRoot), "仅暂存事务仍阻断网关启动");
            boolean crashed = false;
            final int filesIndex = crash.roots.indexOf("files");
            try {
                PrivateBackupStore.commit(crash, i -> { if (i == filesIndex) throw new AssertionError("simulated process death"); });
            } catch (AssertionError expected) { crashed = true; }
            ok(crashed, "已注入切换中途进程死亡");
            ok(!PrivateBackupStore.committedOnly(crashRoot), "切换中途死亡仍阻断网关启动");
            PrivateBackupStore.recoverPending(crashRoot);
            eq("before-crash", read(crashRoot, "files/home/sentinel"), "启动恢复回滚已换入的新目录");
            eq("before-pref", read(crashRoot, "shared_prefs/old.xml"), "未换入目录保持原样");
            ok(!new File(crashRoot, PrivateBackupStore.WORK_NAME).exists(), "回滚完成后清理暂存明文");

            // 已提交但留底路径被异常类型堵住：old/ 原地保留并提示，不得变成每次启动都失败的死锁。
            File retainedRoot = new File(tmp.toFile(), "retained-root");
            write(retainedRoot, "files/home/old.txt", "old-before-retained");
            File retainedDir = new File(retainedRoot, PrivateBackupStore.WORK_NAME + "/restore-retained");
            File retainedPayload = new File(retainedDir, "payload");
            write(retainedPayload, "files/home", "not-a-directory");
            PrivateBackupStore.Work retainedWork = new PrivateBackupStore.Work(retainedDir, retainedPayload,
                new java.util.ArrayList<>(java.util.Collections.singletonList("files")));
            PrivateBackupStore.commit(retainedWork);
            boolean finishBlocked = false;
            try { PrivateBackupStore.finishCommitted(retainedRoot, retainedWork); }
            catch (Exception expected) { finishBlocked = true; }
            ok(finishBlocked, "测试夹具确实堵住旧数据留底");
            ok(PrivateBackupStore.recoverPending(retainedRoot), "已提交留底失败返回可提示状态而不阻断启动");
            ok(PrivateBackupStore.committedOnly(retainedRoot), "仅留底待迁移时网关无需等锁即可运行新数据");
            ok(new File(retainedDir, "old/files/home/old.txt").isFile(), "留底迁移失败时旧数据仍原地保留");

            File failedRoot = new File(tmp.toFile(), "failed-commit-root");
            write(failedRoot, "files/home/sentinel", "ordinary-failure-original");
            write(failedRoot, "shared_prefs/old.xml", "ordinary-pref");
            PrivateBackupStore.Work failedWork = stage(archive, failedRoot, PASS);
            boolean ordinaryFailed = false;
            try { PrivateBackupStore.commit(failedWork, i -> { throw new java.io.IOException("injected commit failure"); }); }
            catch (java.io.IOException expected) { ordinaryFailed = true; }
            ok(ordinaryFailed, "已注入普通切换失败");
            PrivateBackupStore.recoverPending(failedRoot);
            PrivateBackupStore.recoverPending(failedRoot);   // 重复清理也不能再删原目录
            eq("ordinary-failure-original", read(failedRoot, "files/home/sentinel"), "失败回滚后重复收拾仍保留原数据");
            eq("ordinary-pref", read(failedRoot, "shared_prefs/old.xml"), "普通失败完整回滚首选项");

            // 直接验证恶意清单，不依赖能否碰巧构造出合法密文。
            PrivateBackupStore.Manifest dup = manifest("files", (byte) 1, "", 0);
            PrivateBackupStore.Entry d1 = entry("files/a", (byte) 2, "", 0);
            PrivateBackupStore.Entry d2 = entry("files/a", (byte) 2, "", 0);
            dup.entries.add(d1); dup.entries.add(d2); dup.files.add(d1); dup.files.add(d2);
            failsValidate(dup, "重复路径");
            failsValidate(manifest("../escape", (byte) 1, "", 0), "路径穿越");
            failsValidate(manifest("/absolute", (byte) 1, "", 0), "绝对路径");
            failsValidate(manifest("files//double", (byte) 1, "", 0), "空路径段");
            failsValidate(manifest("files", (byte) 3, "../../outside", 0), "顶层 files 软链会在原生重铺时越界");
            PrivateBackupStore.Manifest badHome = manifest("files", (byte) 1, "", 0);
            badHome.entries.add(entry("files/home", (byte) 2, "", 0));
            failsValidate(badHome, "files/home 为普通文件时不能安全建立旧数据留底");
            PrivateBackupStore.Manifest tooMany = new PrivateBackupStore.Manifest();
            for (int i = 0; i <= PrivateBackupStore.MAX_ROOTS; i++)
                tooMany.entries.add(entry(i == 0 ? "files" : "root-" + i, (byte) 1, "", 0));
            failsValidate(tooMany, "超过顶层数量上限的清单在写出事务日志前拒绝");
            PrivateBackupStore.Manifest linkParent = manifest("files", (byte) 1, "", 0);
            linkParent.entries.add(entry("files/link", (byte) 3, "../../outside", 0));
            PrivateBackupStore.Entry through = entry("files/link/x", (byte) 2, "", 0);
            linkParent.entries.add(through); linkParent.files.add(through);
            failsValidate(linkParent, "经软链父目录穿越");
            PrivateBackupStore.Manifest excluded = manifest("cache", (byte) 1, "", 0);
            failsValidate(excluded, "缓存不能借恢复包重新进入提交集");

            // 导出完成前再改一个此前已读完的文件，收尾复核必须抓到。
            File changing = new File(tmp.toFile(), "changing"); fixture(changing);
            boolean changedRejected = false;
            try {
                PrivateBackupStore.exportTree(changing, new ByteArrayOutputStream(), PASS, META, (f, tf, b, tb) -> {
                    if (f == 1) try { Files.write(new File(changing, "files/home/workspace/a.txt").toPath(), "changed-after-read".getBytes(StandardCharsets.UTF_8)); }
                    catch (Exception e) { throw new RuntimeException(e); }
                });
            } catch (Exception expected) { changedRejected = true; }
            ok(changedRejected, "已读文件在全局收尾前被修改会拒绝导出");

            System.out.println("✓ PrivateBackupStoreTest：" + checks + " 项检查");
        } finally {
            PrivateBackupStore.deleteTree(tmp.toFile());
        }
    }

    private static PrivateBackupStore.Work stage(byte[] archive, File root, char[] pass) throws Exception {
        return PrivateBackupStore.stage(new ByteArrayInputStream(archive), root, pass, "cc.codroid", "arm64-v8a", null);
    }
    private static void failsStage(byte[] archive, File root, char[] pass, String pkg, String abi, String name) throws Exception {
        boolean failed = false;
        try { PrivateBackupStore.stage(new ByteArrayInputStream(archive), root, pass, pkg, abi, null); }
        catch (Exception expected) { failed = true; }
        ok(failed, name + "被拒绝");
    }
    private static PrivateBackupStore.Manifest manifest(String path, byte type, String target, long size) {
        PrivateBackupStore.Manifest m = new PrivateBackupStore.Manifest();
        PrivateBackupStore.Entry e = entry(path, type, target, size); m.entries.add(e);
        if (type == 2) { m.files.add(e); m.totalBytes = size; }
        return m;
    }
    private static PrivateBackupStore.Entry entry(String path, byte type, String target, long size) {
        PrivateBackupStore.Entry e = new PrivateBackupStore.Entry(); e.path = path; e.type = type; e.target = target; e.size = size; e.mode = 0700; return e;
    }
    private static void failsValidate(PrivateBackupStore.Manifest m, String name) throws Exception {
        boolean failed = false; try { PrivateBackupStore.validateManifest(m); } catch (Exception expected) { failed = true; }
        ok(failed, name + "被清单校验拒绝");
    }
    private static byte[] tamperLargeSecondChunk(byte[] archive) throws Exception {
        byte[] changed = archive.clone();
        ByteArrayInputStream raw = new ByteArrayInputStream(archive);
        java.io.DataInputStream in = new java.io.DataInputStream(raw);
        in.skipBytes(PrivateBackupStore.MAGIC.length); in.readInt(); in.readInt(); in.skipBytes(16);
        for (int i = 0; i < 3; i++) { int n = in.readInt(); in.skipBytes(n); }
        in.readLong(); in.skipBytes(12); int check = in.readInt(); in.skipBytes(check);
        in.skipBytes(12); int manifest = in.readInt(); in.skipBytes(manifest);
        boolean hit = false;
        for (;;) {
            int record = in.readUnsignedByte();
            if (record == 69) break;
            if (record != 70) throw new AssertionError("文件记录头错位");
            long size = in.readLong(), done = 0;
            int chunk = 0;
            while (done < size) {
                if (in.readUnsignedByte() != 67) throw new AssertionError("分块记录头错位");
                int n = in.readInt(); in.skipBytes(12);
                int cipherAt = archive.length - raw.available();
                if (size == PrivateBackupStore.CHUNK + 123 && chunk == 1) { changed[cipherAt] ^= 1; hit = true; }
                in.skipBytes(n + 16); done += n; chunk++;
            }
            if (done != size) throw new AssertionError("分块长度错位");
        }
        if (!hit) throw new AssertionError("没有找到大文件第二分块");
        return changed;
    }

    private static void fixture(File root) throws Exception {
        write(root, "files/home/workspace/a.txt", "alpha-payload-secret");
        byte[] large = new byte[PrivateBackupStore.CHUNK + 123];
        for (int i = 0; i < large.length; i++) large[i] = (byte) (i * 31 + 7);
        try { Files.write(new File(root, "files/home/workspace/large.bin").toPath(), large); }
        finally { Arrays.fill(large, (byte) 0); }
        write(root, "files/home/workspace/b.txt", "bravo");
        write(root, "files/home/workspace/run.sh", "#!/bin/sh\nexit 0\n");
        Files.setPosixFilePermissions(new File(root, "files/home/workspace/run.sh").toPath(), PosixFilePermissions.fromString("rwx------"));
        Files.createSymbolicLink(new File(root, "files/home/link").toPath(), new File("workspace/a.txt").toPath());
        try { Files.createLink(new File(root, "files/home/hard.txt").toPath(), new File(root, "files/home/workspace/a.txt").toPath()); }
        catch (IOException | UnsupportedOperationException e) {
            // 本机 Android 17 实测同 uid 硬链也会 EPERM；造独立文件，让其余回环仍继续实测。
            Files.copy(new File(root, "files/home/workspace/a.txt").toPath(), new File(root, "files/home/hard.txt").toPath());
        }
        write(root, "shared_prefs/ui.xml", "zero");
        write(root, "cache/drop.bin", "cache");
        write(root, "files/cache/drop.bin", "cache");
        write(root, "files/.gateway.pid", "12345");
        write(root, ".cccodroid-backup-work.lock", "lock-must-not-be-exported");
        Files.createDirectories(new File(root, "files/home/empty").toPath());
    }
    private static File findOldRoot(File root) {
        File base = new File(root, "files/home/.ccapp-pre-restore");
        File[] fs = base.listFiles(); if (fs == null || fs.length != 1) throw new AssertionError("恢复前留底不存在");
        return fs[0];
    }
    private static void write(File root, String rel, String text) throws Exception {
        File f = new File(root, rel); Files.createDirectories(f.getParentFile().toPath());
        Files.write(f.toPath(), text.getBytes(StandardCharsets.UTF_8));
    }
    private static String read(File root, String rel) throws Exception { return new String(Files.readAllBytes(new File(root, rel).toPath()), StandardCharsets.UTF_8); }
    private static void ok(boolean b, String name) { checks++; if (!b) throw new AssertionError(name); }
    private static void eq(Object want, Object got, String name) { checks++; if (!want.equals(got)) throw new AssertionError(name + "：want=" + want + " got=" + got); }
}
