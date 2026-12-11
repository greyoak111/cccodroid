package cc.codroid;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.EOFException;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.nio.charset.StandardCharsets;
import java.nio.channels.FileLock;
import java.nio.file.DirectoryStream;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.nio.file.attribute.BasicFileAttributes;
import java.nio.file.attribute.FileTime;
import java.nio.file.attribute.PosixFilePermission;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import javax.crypto.Cipher;
import javax.crypto.SecretKeyFactory;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.PBEKeySpec;
import javax.crypto.spec.SecretKeySpec;

/**
 * 应用私有目录的可移植加密备份。这个类不碰 Android API，所有安全规则都能在主机上用临时目录实测。
 *
 * 格式 v2：固定头 + 密码校验值 + 加密清单 + 逐文件、逐块 AES-GCM 密文 + 结束标记。
 * 清单里有相对路径、类型、权限、时间、大小；文件名和软链目标不会明文出现在包里。
 * 每块最多 4 MiB，独立 IV；路径、文件序号、块序号、偏移、块长和文件总大小都进 AAD。
 * 换名、换序、换块、拼接、截断都过不了认证；解密任何一块都不依赖整文件进入内存。
 * 不用 ZIP：恢复根本不需要先解压到一个可被路径穿越影响的目录，清单通过认证后才会创建任何文件。
 */
final class PrivateBackupStore {
    static final byte[] MAGIC = "CCPRIVBK".getBytes(StandardCharsets.US_ASCII);
    static final int VERSION = 2, KDF_ITERS = 600000, MAX_ENTRIES = 200000;
    static final int MAX_MANIFEST = 64 << 20, MAX_PATH_BYTES = 4096, MAX_SKIPPED = 4096, MAX_ROOTS = 256;
    static final int CHUNK = 4 << 20;
    static final String WORK_NAME = ".cccodroid-backup-work";
    private static final String WORK_LOCK = WORK_NAME + ".lock";
    private static final byte DIR = 1, FILE = 2, LINK = 3, HARD = 4;
    private static final byte RECORD_FILE = 70, RECORD_CHUNK = 67, RECORD_END = 69;
    private static final byte[] KEY_CHECK = "cccodroid private backup key check v1".getBytes(StandardCharsets.US_ASCII);
    private static final byte[] FILE_AAD = "cccodroid-backup-file-chunk-v2".getBytes(StandardCharsets.US_ASCII);
    private static final int BUFFER = 128 << 10;

    interface Progress { void on(long files, long totalFiles, long bytes, long totalBytes); }
    static final class Metadata {
        final String pkg, version, abi;
        final long createdAt;
        Metadata(String pkg, String version, String abi, long createdAt) {
            this.pkg = pkg; this.version = version; this.abi = abi; this.createdAt = createdAt;
        }
    }
    static final class Entry {
        String path, target = "";
        byte type;
        int mode;
        long mtime, size;
    }
    static final class Manifest {
        final List<Entry> entries = new ArrayList<>();
        final List<Entry> files = new ArrayList<>();
        final List<String> skipped = new ArrayList<>();
        long totalBytes;
    }
    static final class Work {
        final File dir, payload, old;
        final List<String> roots;
        final List<Boolean> hadOld = new ArrayList<>();
        int hardlinkCopies;
        Work(File dir, File payload, List<String> roots) {
            this.dir = dir; this.payload = payload; this.old = new File(dir, "old"); this.roots = roots;
        }
    }

    private PrivateBackupStore() {}

    /** 顶层缓存和本次工作区不进包；运行时 PID 与 socket 也没有恢复价值。其余目录不凭名字擅自省略。 */
    private static boolean excluded(String p) {
        return p.equals("cache") || p.startsWith("cache/") || p.equals("code_cache") || p.startsWith("code_cache/")
            || p.equals("files/cache") || p.startsWith("files/cache/")
            || p.equals(WORK_NAME) || p.startsWith(WORK_NAME + "/") || p.equals(WORK_LOCK) || p.equals("files/.gateway.pid");
    }

    static void exportTree(File root, OutputStream destination, char[] password, Metadata meta, Progress progress) throws Exception {
        requirePassword(password);
        Manifest m = new Manifest();
        FileTime rootMtime = Files.getLastModifiedTime(root.toPath(), LinkOption.NOFOLLOW_LINKS);
        Map<String, String> hardlinks = new HashMap<>();
        Set<String> paths = new HashSet<>();
        if (!root.isDirectory()) throw new IOException("备份根目录不存在");
        List<File> roots = children(root, "");
        for (File f : roots) scan(root, f, f.getName(), m, paths, hardlinks, 0);
        validateManifest(m);   // 导出端也过同一份规则，不能写出自己以后读不了的包
        byte[] manifestPlain = manifestBytes(m);
        if (manifestPlain.length > MAX_MANIFEST) throw new IOException("备份清单过大");

        byte[] salt = random(16), checkIv = random(12), manifestIv = random(12);
        SecretKeySpec key = derive(password, salt, KDF_ITERS);
        try {
            byte[] aad = headerAad(meta, salt);
            byte[] check = crypt(true, key, checkIv, concat(MAGIC, "key-check".getBytes(StandardCharsets.US_ASCII)), KEY_CHECK);
            byte[] encryptedManifest = crypt(true, key, manifestIv, aad, manifestPlain);
            DataOutputStream out = new DataOutputStream(new BufferedOutputStream(destination, BUFFER));
            out.write(MAGIC); out.writeInt(VERSION); out.writeInt(KDF_ITERS); out.write(salt);
            writeString(out, meta.pkg, 256); writeString(out, meta.version, 256); writeString(out, meta.abi, 64);
            out.writeLong(meta.createdAt);
            out.write(checkIv); writeBytes(out, check, 128);
            out.write(manifestIv); writeBytes(out, encryptedManifest, MAX_MANIFEST + 16);
            long doneBytes = 0;
            for (int i = 0; i < m.files.size(); i++) {
                Entry e = m.files.get(i);
                File f = resolve(root, e.path);
                Map<String, Object> before = unix(f, "unix:dev,ino,ctime,mode");
                BasicFileAttributes basicBefore = Files.readAttributes(f.toPath(), BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS);
                if (!basicBefore.isRegularFile() || basicBefore.size() != e.size
                        || basicBefore.lastModifiedTime().toMillis() != e.mtime) throw new IOException("导出期间文件发生变化：" + e.path);
                out.writeByte(RECORD_FILE); out.writeLong(e.size);
                long count = 0;
                int chunkIndex = 0;
                try (InputStream in = new BufferedInputStream(new FileInputStream(f), BUFFER)) {
                    while (count < e.size) {
                        int n = (int) Math.min(CHUNK, e.size - count);
                        byte[] plain = new byte[n];
                        readFully(in, plain);
                        byte[] iv = random(12);
                        byte[] enc = crypt(true, key, iv, chunkAad(e.path, i, e.size, chunkIndex, count, n), plain);
                        Arrays.fill(plain, (byte) 0);
                        out.writeByte(RECORD_CHUNK); out.writeInt(n); out.write(iv); out.write(enc);
                        count += n; chunkIndex++;
                        if (progress != null) progress.on(i + (count == e.size ? 1 : 0), m.files.size(), doneBytes + count, m.totalBytes);
                    }
                }
                if (count != e.size) throw new IOException("导出期间文件变小：" + e.path);
                Map<String, Object> after = unix(f, "unix:dev,ino,ctime,mode");
                BasicFileAttributes basicAfter = Files.readAttributes(f.toPath(), BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS);
                if (!before.equals(after) || basicBefore.size() != basicAfter.size()
                        || !basicBefore.lastModifiedTime().equals(basicAfter.lastModifiedTime())
                        || !sameFileKey(basicBefore.fileKey(), basicAfter.fileKey()))
                    throw new IOException("导出期间文件发生变化：" + e.path);
                doneBytes += e.size;
                if (e.size == 0 && progress != null) progress.on(i + 1L, m.files.size(), doneBytes, m.totalBytes);
            }
            for (Entry e : m.entries) {
                Path p = resolve(root, e.path).toPath();
                if (e.type == DIR) {
                    if (!Files.isDirectory(p, LinkOption.NOFOLLOW_LINKS)
                            || Files.getLastModifiedTime(p, LinkOption.NOFOLLOW_LINKS).toMillis() != e.mtime)
                        throw new IOException("导出期间目录内容发生变化：" + e.path);
                } else if (e.type == FILE) {
                    BasicFileAttributes b = Files.readAttributes(p, BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS);
                    if (!b.isRegularFile() || b.size() != e.size || b.lastModifiedTime().toMillis() != e.mtime)
                        throw new IOException("导出完成后复核发现文件已变化：" + e.path);
                }
            }
            if (!Files.getLastModifiedTime(root.toPath(), LinkOption.NOFOLLOW_LINKS).equals(rootMtime))
                throw new IOException("导出期间应用根目录发生变化");
            out.writeByte(RECORD_END);
            out.flush();
        } finally { wipeKey(key); }
    }

    /** 解密到新的私有暂存树；返回时尚未碰 root 里的任何现有数据。 */
    static Work stage(InputStream source, File root, char[] password, String expectedPkg, String expectedAbi, Progress progress) throws Exception {
        requirePassword(password);
        File workRoot = new File(root, WORK_NAME);
        recoverPending(root);
        if (!workRoot.mkdirs() && !workRoot.isDirectory()) throw new IOException("建不了备份工作区");
        setMode(workRoot.toPath(), 0700);
        File dir = new File(workRoot, "restore-" + Long.toHexString(System.currentTimeMillis()) + "-" + Long.toHexString(new SecureRandom().nextLong()));
        File payload = new File(dir, "payload");
        if (!payload.mkdirs()) throw new IOException("建不了恢复暂存区");
        setMode(dir.toPath(), 0700); setMode(payload.toPath(), 0700);
        boolean ok = false;
        try {
            DataInputStream in = new DataInputStream(new BufferedInputStream(source, BUFFER));
            int hardlinkCopies = 0;
            expect(in, MAGIC);
            if (in.readInt() != VERSION) throw new IOException("不支持的备份格式版本");
            int iterations = in.readInt();
            if (iterations != KDF_ITERS) throw new IOException("备份密钥参数不受支持");
            byte[] salt = new byte[16]; in.readFully(salt);
            Metadata meta = new Metadata(readString(in, 256), readString(in, 256), readString(in, 64), in.readLong());
            if (!expectedPkg.equals(meta.pkg)) throw new IOException("这个备份属于另一个应用包名");
            if (!expectedAbi.equals(meta.abi)) throw new IOException("备份的 CPU 架构与这台设备不同");
            byte[] checkIv = new byte[12]; in.readFully(checkIv);
            byte[] check = readBytes(in, 128);
            byte[] manifestIv = new byte[12]; in.readFully(manifestIv);
            byte[] encryptedManifest = readBytes(in, MAX_MANIFEST + 16);
            SecretKeySpec key = derive(password, salt, iterations);
            try {
                byte[] aad = headerAad(meta, salt);
                try {
                    byte[] got = crypt(false, key, checkIv, concat(MAGIC, "key-check".getBytes(StandardCharsets.US_ASCII)), check);
                    if (!MessageDigest.isEqual(got, KEY_CHECK)) throw new IOException("密码错误或备份已损坏");
                } catch (GeneralSecurityException e) { throw new IOException("密码错误或备份已损坏"); }
                Manifest m;
                try { m = readManifest(crypt(false, key, manifestIv, aad, encryptedManifest)); }
                catch (GeneralSecurityException e) { throw new IOException("备份清单认证失败"); }
                validateManifest(m);
                if (root.getUsableSpace() < m.totalBytes + (512L << 20)) throw new IOException("可用空间不足：恢复暂存副本之外还要保留 512 MB 余量");
                for (Entry e : m.entries) if (e.type == DIR) Files.createDirectory(resolve(payload, e.path).toPath());
                long doneBytes = 0;
                for (int i = 0; i < m.files.size(); i++) {
                    Entry e = m.files.get(i);
                    if (in.readUnsignedByte() != RECORD_FILE) throw new IOException("备份文件记录不完整或顺序不符");
                    if (in.readLong() != e.size) throw new IOException("备份文件大小与清单不符");
                    File dst = resolve(payload, e.path);
                    long count = 0;
                    int chunkIndex = 0;
                    try (FileOutputStream out = new FileOutputStream(dst)) {
                        setMode(dst.toPath(), 0600);
                        while (count < e.size) {
                            int expected = (int) Math.min(CHUNK, e.size - count);
                            if (in.readUnsignedByte() != RECORD_CHUNK) throw new IOException("备份分块记录不完整或顺序不符");
                            int n = in.readInt();
                            if (n != expected) throw new IOException("备份分块长度与文件大小不符");
                            byte[] iv = new byte[12]; in.readFully(iv);
                            byte[] enc = new byte[n + 16]; in.readFully(enc);
                            byte[] plain;
                            try { plain = crypt(false, key, iv, chunkAad(e.path, i, e.size, chunkIndex, count, n), enc); }
                            catch (GeneralSecurityException ex) { throw new IOException("密码错误或文件分块认证失败：" + e.path); }
                            if (plain.length != n) throw new IOException("解密后的分块大小不符：" + e.path);
                            out.write(plain); Arrays.fill(plain, (byte) 0); Arrays.fill(enc, (byte) 0);
                            count += n; chunkIndex++;
                            if (progress != null) progress.on(i + (count == e.size ? 1 : 0), m.files.size(), doneBytes + count, m.totalBytes);
                        }
                        out.getFD().sync();
                    }
                    doneBytes += e.size;
                    if (e.size == 0 && progress != null) progress.on(i + 1L, m.files.size(), doneBytes, m.totalBytes);
                }
                if (in.readUnsignedByte() != RECORD_END || in.read() != -1) throw new IOException("备份末尾不完整或有多余数据");
                for (Entry e : m.entries) {
                    Path p = resolve(payload, e.path).toPath();
                    if (e.type == HARD) {
                        Path target = resolve(payload, e.target).toPath();
                        try { Files.createLink(p, target); }
                        catch (IOException | UnsupportedOperationException unsupported) {
                            // 部分 Android 内核/SELinux 策略连同 uid 的硬链也拒绝。内容和权限仍可完整恢复，但不谎称保留 inode 关系。
                            Files.copy(target, p, StandardCopyOption.COPY_ATTRIBUTES); hardlinkCopies++;
                        }
                    } else if (e.type == LINK) Files.createSymbolicLink(p, new File(e.target).toPath());
                }
                // 最后才放权限和时间：只读目录不会挡住它自己的子文件；软链不跟随、不碰它指向的目标。
                for (int i = m.entries.size() - 1; i >= 0; i--) {
                    Entry e = m.entries.get(i);
                    if (e.type == LINK) continue;
                    Path p = resolve(payload, e.path).toPath();
                    setMode(p, e.mode);
                    Files.setLastModifiedTime(p, FileTime.fromMillis(e.mtime));
                }
                List<String> roots = new ArrayList<>();
                try (DirectoryStream<Path> ds = Files.newDirectoryStream(payload.toPath())) {
                    for (Path p : ds) roots.add(p.getFileName().toString());
                }
                Collections.sort(roots);
                if (roots.isEmpty()) throw new IOException("备份里没有任何可恢复的数据目录");
                Work work = new Work(dir, payload, roots);
                work.hardlinkCopies = hardlinkCopies;
                writeJournal(work, -1);
                ok = true;
                return work;
            } finally { wipeKey(key); }
        } finally { if (!ok) deleteTree(dir); }
    }

    /** 进程内 synchronized 不够：主进程、恢复进程和兜底 Activity 可能同时存在。锁文件永不进入切换集。 */
    interface LockedAction { void run() throws Exception; }
    static void withLock(File root, LockedAction action) throws Exception {
        if (Files.isSymbolicLink(root.toPath()) || (!root.isDirectory() && !root.mkdirs())) throw new IOException("备份根目录不可用");
        File file = new File(root, WORK_LOCK);
        if (Files.isSymbolicLink(file.toPath())) throw new IOException("备份锁文件类型异常");
        try (RandomAccessFile raf = new RandomAccessFile(file, "rw"); FileLock lock = raf.getChannel().lock()) {
            setMode(file.toPath(), 0600);
            action.run();
        }
    }

    /** 切换前已写好事务记录。任何普通失败都回滚；进程被杀则由 recoverPending 在下次启动回滚。 */
    static void commit(Work work) throws Exception { commit(work, null); }
    interface CommitObserver { void afterRoot(int index) throws Exception; }
    static synchronized void commit(Work work, CommitObserver observer) throws Exception {
        File root = work.dir.getParentFile().getParentFile();
        withLock(root, () -> commitLocked(work, observer));
    }
    static void commitLocked(Work work, CommitObserver observer) throws Exception {
        File root = work.dir.getParentFile().getParentFile();
        // 整体恢复不是“只覆盖包里有的目录”：当前多出来的持久目录也必须挪进留底，否则新旧数据库会混用。
        Set<String> union = new HashSet<>(work.roots);
        File[] currentRoots = root.listFiles();
        if (currentRoots == null) throw new IOException("读不了当前应用根目录");
        for (File f : currentRoots) if (safeTop(f.getName())) union.add(f.getName());
        if (union.isEmpty() || union.size() > MAX_ROOTS) throw new IOException("恢复事务顶层目录数异常");
        work.roots.clear(); work.roots.addAll(union); Collections.sort(work.roots);
        work.hadOld.clear();
        for (String name : work.roots) work.hadOld.add(exists(safeRootChild(root, name)));
        writeJournal(work, 0);           // 从 -1（仅暂存）进入切换：此时以后进程死亡必须按 hadOld 回滚
        try {
            for (int i = 0; i < work.roots.size(); i++) {
                String name = work.roots.get(i);
                File current = safeRootChild(root, name), staged = safeRootChild(work.payload, name), old = safeRootChild(work.old, name);
                if (exists(current)) {
                    if (!work.old.mkdirs() && !work.old.isDirectory()) throw new IOException("建不了恢复留底目录");
                    move(current.toPath(), old.toPath());
                }
                if (exists(staged)) move(staged.toPath(), current.toPath());
                if (observer != null) observer.afterRoot(i);
            }
            writeJournal(work, 1);       // 所有顶层目录都已就位；此状态启动时只留底，不回滚
        } catch (Exception e) {
            try {
                rollback(work);
                writeJournal(work, 2);   // 已回滚：重复收拾只清理工作区，不能再动 current
            } catch (Exception rollbackError) { e.addSuppressed(rollbackError); }
            throw e;
        }
    }

    /** 应用启动、下一次备份前都要先调用：未提交的回滚，已提交的把旧数据移到私有留底。
     *  @return true 仅表示新数据已提交、但 old/ 暂时没法迁移；这不等于回滚失败，不能永久阻断启动。 */
    static boolean hasPending(File root) { return exists(new File(root, WORK_NAME)); }

    /** 网关主线程用的无锁判别：只有所有工作都已提交、仅旧数据留底待迁移时才可直接运行。
     *  任何半暂存、切换中、软链或读不出的记录都 fail closed，交给 Activity 的后台恢复线程。 */
    static boolean committedOnly(File root) {
        File wr = new File(root, WORK_NAME);
        if (Files.isSymbolicLink(wr.toPath()) || !wr.isDirectory()) return false;
        File[] jobs = wr.listFiles();
        if (jobs == null || jobs.length == 0) return false;
        try {
            for (File job : jobs) {
                File journal = new File(job, "journal.bin");
                if (Files.isSymbolicLink(job.toPath()) || !job.isDirectory()
                    || Files.isSymbolicLink(journal.toPath()) || !journal.isFile()) return false;
                if (readJournal(job).state != 1) return false;
            }
            return true;
        } catch (Exception malformed) { return false; }
    }

    static synchronized boolean recoverPending(File root) throws Exception {
        if (!hasPending(root)) return false;   // 正常启动不额外创建锁文件
        final boolean[] retained = { false };
        withLock(root, () -> { retained[0] = recoverPendingLocked(root); });
        return retained[0];
    }
    static boolean recoverPendingLocked(File root) throws Exception {
        File wr = new File(root, WORK_NAME);
        if (!wr.exists()) return false;
        if (Files.isSymbolicLink(wr.toPath()) || !wr.isDirectory()) throw new IOException("备份工作区类型异常");
        File[] jobs = wr.listFiles();
        if (jobs == null) throw new IOException("读不了备份工作区");
        boolean retained = false;
        for (File job : jobs) {
            File jf = new File(job, "journal.bin");
            if (!jf.isFile()) { deleteTree(job); continue; }       // 只解密到一半，尚未切换
            Journal j = readJournal(job);
            Work w = new Work(job, new File(job, "payload"), j.roots);
            w.hadOld.addAll(j.hadOld);
            if (j.state == -1 || j.state == 2) deleteTree(job);
            else if (j.state == 0) { rollback(w); deleteTree(job); }
            else if (j.state == 1) {
                try { finishCommittedLocked(root, w); }
                catch (Exception deferred) { if (exists(w.old)) retained = true; }   // old/ 原地保留，下次启动再试；绝不让已提交恢复变成启动死锁
            } else throw new IOException("恢复事务状态未知");
        }
        File[] left = wr.listFiles();
        if (left != null && left.length == 0) wr.delete();
        return retained;
    }

    /** 成功恢复后仍不吞旧数据：整个 old/ 用 rename 留到新的私有 home 下。 */
    static synchronized void finishCommitted(File root, Work work) throws Exception {
        withLock(root, () -> finishCommittedLocked(root, work));
    }
    static void finishCommittedLocked(File root, Work work) throws Exception {
        if (exists(work.old)) {
            File base = new File(root, "files/home/.ccapp-pre-restore");
            if (!base.mkdirs() && !base.isDirectory()) throw new IOException("建不了恢复前数据留底目录");
            setMode(base.toPath(), 0700);
            File dst = new File(base, work.dir.getName());
            move(work.old.toPath(), dst.toPath());
        }
        deleteTree(work.dir);
    }

    private static final class Journal {
        final int state; final List<String> roots; final List<Boolean> hadOld;
        Journal(int state, List<String> roots, List<Boolean> hadOld) { this.state = state; this.roots = roots; this.hadOld = hadOld; }
    }
    private static void writeJournal(Work work, int state) throws Exception {
        if (work.roots.isEmpty() || work.roots.size() > MAX_ROOTS) throw new IOException("恢复事务顶层目录数异常");
        ByteArrayOutputStream bo = new ByteArrayOutputStream();
        DataOutputStream d = new DataOutputStream(bo);
        d.write("CCRESTOR".getBytes(StandardCharsets.US_ASCII)); d.writeInt(1); d.writeInt(state); d.writeInt(work.roots.size());
        for (int i = 0; i < work.roots.size(); i++) {
            writeString(d, work.roots.get(i), 256);
            d.writeBoolean(i < work.hadOld.size() && work.hadOld.get(i));
        }
        d.flush();
        File tmp = new File(work.dir, "journal.tmp"), dst = new File(work.dir, "journal.bin");
        try (FileOutputStream out = new FileOutputStream(tmp)) { out.write(bo.toByteArray()); out.getFD().sync(); }
        moveReplace(tmp.toPath(), dst.toPath());
    }
    private static Journal readJournal(File dir) throws Exception {
        byte[] raw = Files.readAllBytes(new File(dir, "journal.bin").toPath());
        if (raw.length > 65536) throw new IOException("恢复事务记录过大");
        DataInputStream in = new DataInputStream(new ByteArrayInputStream(raw));
        expect(in, "CCRESTOR".getBytes(StandardCharsets.US_ASCII));
        if (in.readInt() != 1) throw new IOException("恢复事务记录版本未知");
        int state = in.readInt(), n = in.readInt();
        if (n <= 0 || n > MAX_ROOTS) throw new IOException("恢复事务目录数异常");
        List<String> roots = new ArrayList<>();
        List<Boolean> hadOld = new ArrayList<>();
        Set<String> seen = new HashSet<>();
        for (int i = 0; i < n; i++) {
            String s = readString(in, 256); boolean had = in.readBoolean();
            if (!safeTop(s) || !seen.add(s)) throw new IOException("恢复事务路径异常");
            roots.add(s); hadOld.add(had);
        }
        if (in.read() != -1) throw new IOException("恢复事务记录有多余数据");
        return new Journal(state, roots, hadOld);
    }
    private static void rollback(Work work) throws Exception {
        File root = work.dir.getParentFile().getParentFile();
        Exception failure = null;
        for (int i = work.roots.size() - 1; i >= 0; i--) {
            String name = work.roots.get(i);
            File current = safeRootChild(root, name), staged = safeRootChild(work.payload, name), old = safeRootChild(work.old, name);
            try {
                boolean had = i < work.hadOld.size() && work.hadOld.get(i);
                if (exists(old)) {
                    if (exists(current)) deleteTree(current);
                    move(old.toPath(), current.toPath());
                } else if (!had && !exists(staged) && exists(current)) {
                    // 原先没有这一项，暂存项已经换入：撤掉新项。若原先有且 old 已归位，绝不能把 current 再删一次。
                    deleteTree(current);
                }
            } catch (Exception e) { if (failure == null) failure = e; else failure.addSuppressed(e); }
        }
        if (failure != null) throw failure;
    }

    private static void scan(File root, File f, String rel, Manifest m, Set<String> paths, Map<String, String> hardlinks, int depth) throws Exception {
        if (depth > 256 || m.entries.size() >= MAX_ENTRIES) throw new IOException("目录层级或条目数超过备份上限");
        Path p = f.toPath();
        Map<String, Object> u = unix(f, "unix:dev,ino,mode,nlink");
        int kind = ((Number) u.get("mode")).intValue() & 0170000;
        if (kind == 0140000) { if (m.skipped.size() < MAX_SKIPPED) m.skipped.add(rel + " (socket)"); return; }
        Entry e = new Entry(); e.path = rel; e.mode = ((Number) u.get("mode")).intValue() & 0777;
        BasicFileAttributes b = Files.readAttributes(p, BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS);
        e.mtime = b.lastModifiedTime().toMillis();
        if (b.isSymbolicLink()) {
            e.type = LINK; e.target = Files.readSymbolicLink(p).toString();
            if (e.target.getBytes(StandardCharsets.UTF_8).length > MAX_PATH_BYTES) throw new IOException("软链目标过长");
        } else if (b.isDirectory()) e.type = DIR;
        else if (b.isRegularFile()) {
            e.size = b.size();
            String id = u.get("dev") + ":" + u.get("ino");
            if (((Number) u.get("nlink")).longValue() > 1 && hardlinks.containsKey(id)) {
                e.type = HARD; e.target = hardlinks.get(id); e.size = 0;
            } else {
                e.type = FILE; m.files.add(e); m.totalBytes = Math.addExact(m.totalBytes, e.size);
                if (((Number) u.get("nlink")).longValue() > 1) hardlinks.put(id, rel);
            }
        } else throw new IOException("不支持的特殊文件：" + rel);
        if (!validPath(rel) || excluded(rel) || !paths.add(rel)) throw new IOException("备份路径异常：" + rel);
        if (rel.indexOf('/') < 0 && e.type == LINK) throw new IOException("顶层持久项不能是软链：" + rel);
        m.entries.add(e);
        if (e.type != DIR) return;
        for (File kid : children(f, rel)) scan(root, kid, rel + "/" + kid.getName(), m, paths, hardlinks, depth + 1);
    }

    private static List<File> children(File f, String rel) throws IOException {
        List<File> kids = new ArrayList<>();
        try (DirectoryStream<Path> ds = Files.newDirectoryStream(f.toPath())) {
            for (Path kid : ds) {
                String child = rel.isEmpty() ? kid.getFileName().toString() : rel + "/" + kid.getFileName().toString();
                if (!excluded(child)) kids.add(kid.toFile());
            }
        }
        kids.sort(Comparator.comparing(File::getName));
        return kids;
    }

    private static byte[] manifestBytes(Manifest m) throws IOException {
        ByteArrayOutputStream bo = new ByteArrayOutputStream();
        DataOutputStream out = new DataOutputStream(bo);
        out.writeInt(1); out.writeInt(m.entries.size()); out.writeLong(m.totalBytes);
        for (Entry e : m.entries) {
            writeString(out, e.path, MAX_PATH_BYTES); out.writeByte(e.type); out.writeInt(e.mode); out.writeLong(e.mtime); out.writeLong(e.size);
            if (e.type == LINK || e.type == HARD) writeString(out, e.target, MAX_PATH_BYTES);
        }
        out.writeInt(m.skipped.size());
        for (String s : m.skipped) writeString(out, s, MAX_PATH_BYTES + 16);
        out.flush(); return bo.toByteArray();
    }
    private static Manifest readManifest(byte[] raw) throws IOException {
        if (raw.length > MAX_MANIFEST) throw new IOException("备份清单过大");
        DataInputStream in = new DataInputStream(new ByteArrayInputStream(raw));
        if (in.readInt() != 1) throw new IOException("备份清单版本未知");
        int n = in.readInt();
        if (n <= 0 || n > MAX_ENTRIES) throw new IOException("备份清单条目数异常");
        Manifest m = new Manifest(); long total = in.readLong();
        for (int i = 0; i < n; i++) {
            Entry e = new Entry(); e.path = readString(in, MAX_PATH_BYTES); e.type = in.readByte(); e.mode = in.readInt(); e.mtime = in.readLong(); e.size = in.readLong();
            if (e.type == FILE) m.files.add(e);
            if (e.type == LINK || e.type == HARD) e.target = readString(in, MAX_PATH_BYTES);
            m.entries.add(e);
        }
        int ns = in.readInt();
        if (ns < 0 || ns > MAX_SKIPPED) throw new IOException("备份排除清单异常");
        for (int i = 0; i < ns; i++) m.skipped.add(readString(in, MAX_PATH_BYTES + 16));
        long sum = 0; for (Entry e : m.files) sum = Math.addExact(sum, e.size);
        if (in.read() != -1 || total != sum || total < 0) throw new IOException("备份清单总大小不符");
        m.totalBytes = total;
        return m;
    }
    static void validateManifest(Manifest m) throws Exception {
        Map<String, Entry> all = new HashMap<>();
        Set<String> regular = new HashSet<>();
        long sum = 0;
        int roots = 0;
        for (Entry e : m.entries) {
            if (!validPath(e.path) || excluded(e.path) || all.put(e.path, e) != null) throw new IOException("备份含非法或重复路径");
            if (e.type != DIR && e.type != FILE && e.type != LINK && e.type != HARD) throw new IOException("备份含未知文件类型");
            if ((e.mode & ~0777) != 0 || e.mtime < 0 || e.size < 0) throw new IOException("备份文件元数据异常");
            if (e.type != FILE && e.size != 0) throw new IOException("非普通文件不能声明文件体");
            if ((e.path.equals("files") || e.path.equals("files/home") || e.path.equals("files/home/.ccapp-pre-restore")) && e.type != DIR)
                throw new IOException("应用文件与留底路径的父级必须是真实目录");
            int slash = e.path.lastIndexOf('/');
            if (slash >= 0) {
                Entry parent = all.get(e.path.substring(0, slash));
                if (parent == null || parent.type != DIR) throw new IOException("父目录未先出现或不是目录");
            } else {
                if (!safeTop(e.path)) throw new IOException("备份顶层目录异常");
                if (e.type == LINK) throw new IOException("顶层持久项不能是软链");
                if (++roots > MAX_ROOTS) throw new IOException("备份顶层目录数超过上限");
            }
            if (e.type == FILE) { regular.add(e.path); sum = Math.addExact(sum, e.size); }
            if (e.type == HARD && (!validPath(e.target) || !regular.contains(e.target))) throw new IOException("硬链目标必须是已恢复的明文普通文件");
            if (e.type == LINK && e.target.isEmpty()) throw new IOException("软链目标不能为空");
        }
        if (sum != m.totalBytes) throw new IOException("备份总大小与清单不符");
        Entry files = all.get("files");
        if (files == null || files.type != DIR) throw new IOException("备份缺少真实的 files 目录");
    }

    private static SecretKeySpec derive(char[] password, byte[] salt, int iterations) throws GeneralSecurityException {
        PBEKeySpec spec = new PBEKeySpec(password, salt, iterations, 256);
        try { return new SecretKeySpec(SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256").generateSecret(spec).getEncoded(), "AES"); }
        finally { spec.clearPassword(); }
    }
    private static void requirePassword(char[] p) throws IOException { if (p == null || p.length < 10 || p.length > 256) throw new IOException("备份密码需为 10–256 个字符"); }
    private static void wipeKey(SecretKeySpec key) { try { byte[] b = key.getEncoded(); Arrays.fill(b, (byte) 0); } catch (RuntimeException ignored) {} }
    private static Cipher cipher(boolean encrypt, SecretKeySpec key, byte[] iv, byte[] aad) throws GeneralSecurityException {
        Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
        c.init(encrypt ? Cipher.ENCRYPT_MODE : Cipher.DECRYPT_MODE, key, new GCMParameterSpec(128, iv)); c.updateAAD(aad); return c;
    }
    private static byte[] crypt(boolean encrypt, SecretKeySpec key, byte[] iv, byte[] aad, byte[] input) throws GeneralSecurityException {
        return cipher(encrypt, key, iv, aad).doFinal(input);
    }
    private static byte[] headerAad(Metadata m, byte[] salt) throws IOException {
        ByteArrayOutputStream bo = new ByteArrayOutputStream(); DataOutputStream d = new DataOutputStream(bo);
        d.write(MAGIC); d.writeInt(VERSION); d.writeInt(KDF_ITERS); d.write(salt);
        writeString(d, m.pkg, 256); writeString(d, m.version, 256); writeString(d, m.abi, 64); d.writeLong(m.createdAt); d.flush(); return bo.toByteArray();
    }
    private static byte[] chunkAad(String path, int fileIndex, long fileSize, int chunkIndex, long offset, int length) throws IOException {
        ByteArrayOutputStream bo = new ByteArrayOutputStream(); DataOutputStream d = new DataOutputStream(bo);
        d.write(FILE_AAD); writeString(d, path, MAX_PATH_BYTES); d.writeInt(fileIndex); d.writeLong(fileSize);
        d.writeInt(chunkIndex); d.writeLong(offset); d.writeInt(length); d.flush(); return bo.toByteArray();
    }
    private static void readFully(InputStream in, byte[] out) throws IOException {
        int at = 0;
        while (at < out.length) {
            int n = in.read(out, at, out.length - at);
            if (n < 0) throw new EOFException("文件在导出期间变小");
            if (n > 0) at += n;
        }
    }

    private static boolean validPath(String p) {
        if (p == null || p.isEmpty() || p.startsWith("/") || p.indexOf('\0') >= 0 || p.getBytes(StandardCharsets.UTF_8).length > MAX_PATH_BYTES) return false;
        String[] parts = p.split("/", -1);
        for (String s : parts) if (s.isEmpty() || s.equals(".") || s.equals("..")) return false;
        return true;
    }
    private static boolean safeTop(String s) { return validPath(s) && s.indexOf('/') < 0 && !excluded(s) && !s.equals(".ccapp-pre-restore"); }
    private static File safeRootChild(File root, String name) throws IOException { if (!safeTop(name)) throw new IOException("恢复事务含非法目录名"); return new File(root, name); }
    private static File resolve(File root, String rel) throws IOException {
        if (!validPath(rel)) throw new IOException("非法相对路径");
        File f = new File(root, rel);
        if (!f.toPath().normalize().equals(root.toPath().resolve(rel).normalize())) throw new IOException("路径越界");
        return f;
    }
    private static boolean exists(File f) { return Files.exists(f.toPath(), LinkOption.NOFOLLOW_LINKS); }
    private static boolean sameFileKey(Object a, Object b) { return a == null ? b == null : a.equals(b); }
    private static Map<String, Object> unix(File f, String attrs) throws IOException { return Files.readAttributes(f.toPath(), attrs, LinkOption.NOFOLLOW_LINKS); }
    private static void setMode(Path p, int mode) throws IOException {
        Set<PosixFilePermission> perms = new HashSet<>();
        int[] bits = { 0400, 0200, 0100, 040, 020, 010, 04, 02, 01 };
        PosixFilePermission[] ps = { PosixFilePermission.OWNER_READ, PosixFilePermission.OWNER_WRITE, PosixFilePermission.OWNER_EXECUTE,
            PosixFilePermission.GROUP_READ, PosixFilePermission.GROUP_WRITE, PosixFilePermission.GROUP_EXECUTE,
            PosixFilePermission.OTHERS_READ, PosixFilePermission.OTHERS_WRITE, PosixFilePermission.OTHERS_EXECUTE };
        for (int i = 0; i < bits.length; i++) if ((mode & bits[i]) != 0) perms.add(ps[i]);
        Files.setPosixFilePermissions(p, perms);
    }
    private static void move(Path a, Path b) throws IOException { Files.move(a, b, StandardCopyOption.ATOMIC_MOVE); }
    private static void moveReplace(Path a, Path b) throws IOException { Files.move(a, b, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING); }
    static void deleteTree(File f) throws IOException {
        Path p = f.toPath();
        if (!Files.exists(p, LinkOption.NOFOLLOW_LINKS)) return;
        if (Files.isDirectory(p, LinkOption.NOFOLLOW_LINKS) && !Files.isSymbolicLink(p)) {
            try (DirectoryStream<Path> ds = Files.newDirectoryStream(p)) { for (Path kid : ds) deleteTree(kid.toFile()); }
        }
        Files.deleteIfExists(p);
    }

    private static byte[] random(int n) { byte[] b = new byte[n]; new SecureRandom().nextBytes(b); return b; }
    private static byte[] concat(byte[] a, byte[] b) { byte[] c = Arrays.copyOf(a, a.length + b.length); System.arraycopy(b, 0, c, a.length, b.length); return c; }
    private static void writeString(DataOutputStream out, String s, int max) throws IOException { writeBytes(out, s.getBytes(StandardCharsets.UTF_8), max); }
    private static String readString(DataInputStream in, int max) throws IOException {
        byte[] raw = readBytes(in, max);
        try {
            return StandardCharsets.UTF_8.newDecoder()
                .onMalformedInput(java.nio.charset.CodingErrorAction.REPORT)
                .onUnmappableCharacter(java.nio.charset.CodingErrorAction.REPORT)
                .decode(java.nio.ByteBuffer.wrap(raw)).toString();
        } catch (java.nio.charset.CharacterCodingException e) { throw new IOException("备份路径不是有效 UTF-8"); }
    }
    private static void writeBytes(DataOutputStream out, byte[] b, int max) throws IOException { if (b.length > max) throw new IOException("字段过长"); out.writeInt(b.length); out.write(b); }
    private static byte[] readBytes(DataInputStream in, int max) throws IOException {
        int n = in.readInt(); if (n < 0 || n > max) throw new IOException("字段长度异常");
        byte[] b = new byte[n]; in.readFully(b); return b;
    }
    private static void expect(InputStream in, byte[] want) throws IOException { byte[] got = new byte[want.length]; new DataInputStream(in).readFully(got); if (!Arrays.equals(got, want)) throw new IOException("不是 cccodroid 私有备份"); }
}
