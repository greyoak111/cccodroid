package cc.codroid;

import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.os.Build;
import java.io.BufferedInputStream;
import java.io.BufferedReader;
import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Pattern;
import java.util.zip.GZIPInputStream;

/**
 * 网关与界面层（files/app）的 Ed25519 签名热更新（HotPatch）。
 *
 * 信任锚点与工程边界：
 *   1. 公钥固定在只读 APK 的 classes.dex（Ed25519.INDEX_PUBKEY_B64）；
 *   2. 清单（cccodroid-hotpatch.json）经 Ed25519 签名保护，严格解析全量 JSON（禁重复键、禁尾随杂质），
 *      强绑定包名（target）、发布标签（release）、版本号（version > 基础 APK 版本）、兼容宿主 APK versionCode 区间
 *      [minApkCode, maxApkCode]、单调递增序号 seq、全量文件清单哈希 filesSha256 以及压缩包字节数与 sha256；
 *   3. 防回滚水位线（apkCode / seq / version / filesSha）：正常新装严格递增；仅当盘上热更已清空回退至基座 APK 时，
 *      允许使用完全一致（seq / version / filesSha 全匹配）的已验签官方包执行原位修复；
 *   4. 所有部署、自愈、清理与 AppFiles 共享同一把锁（AppFiles.class），双目录切换采用无损换名与事务恢复标记（.hotpatch-tx），
 *      任何一步换名失败绝不删除原有效目录；
 *   5. 引导 boot.mjs 始终从只读 APK assets 直接经 node -e 注入，版本配置开关（gw/edition.mjs SEALED）在正式版强制锁定。
 */
final class HotPatch {
    static final String META_ASSET = "cccodroid-hotpatch.json";
    static final String SIG_ASSET = "cccodroid-hotpatch.json.sig";
    static final String ARCHIVE_ASSET = "cccodroid-hotpatch.tar.gz";

    static final String STORE_DIR = "hotpatch";
    private static final String LOCAL_META = "hotpatch.json";
    private static final String LOCAL_SIG = "hotpatch.json.sig";
    private static final String LOCAL_BUNDLE = "bundle.tar.gz";
    private static final String TX_FILE = ".hotpatch-tx";
    private static final String PREFS = "hotpatch";

    static final int MAX_META_BYTES = 64 << 10;
    static final int MAX_SIG_BYTES = 4 << 10;
    private static final int MAX_FILES_BYTES = 4 << 20;
    private static final int MAX_WHATSNEW_BYTES = 256 << 10;
    private static final long MAX_ARCHIVE_BYTES = 64L << 20;

    private static final Pattern VER_RE = Pattern.compile(
        "^\\d+\\.\\d+\\.\\d+(?:\\.\\d+)?(?:-[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$");
    private static final Pattern SHA_RE = Pattern.compile("^[0-9a-f]{64}$");
    private static final Pattern TAG_RE = Pattern.compile("^[0-9a-f]{12,64}$");
    private static final Pattern SEALED_TRUE_RE = Pattern.compile("(?m)^let SEALED = true;\\s*$");
    private static final Pattern SEALED_FALSE_RE = Pattern.compile("(?m)\\bSEALED\\s*=\\s*false\\b");
    private static final Pattern WN_NAME_RE = Pattern.compile(
        "^v\\d+\\.\\d+\\.\\d+(?:\\.\\d+)?(?:-[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?\\.(zh|en)\\.md$");

    private HotPatch() {}

    /** 基座 APK versionCode / 版本号不兼容或已被本地水位线超越（与网络/签名/格式错误区分，供更新器安全回退找整包 APK） */
    static final class IncompatibleException extends IOException {
        IncompatibleException(String msg) { super(msg); }
    }

    static final class Meta {
        final String target;
        final String release;
        final String version;
        final long seq;
        final long minApkCode;
        final long maxApkCode;
        final String tag;
        final String filesSha;
        final String archiveFile;
        final long archiveBytes;
        final String archiveSha;

        Meta(String target, String release, String version, long seq, long minApkCode, long maxApkCode,
             String tag, String filesSha, String archiveFile, long archiveBytes, String archiveSha) {
            this.target = target;
            this.release = release;
            this.version = version;
            this.seq = seq;
            this.minApkCode = minApkCode;
            this.maxApkCode = maxApkCode;
            this.tag = tag;
            this.filesSha = filesSha;
            this.archiveFile = archiveFile;
            this.archiveBytes = archiveBytes;
            this.archiveSha = archiveSha;
        }
    }

    static final class Floor {
        final long apkCode;
        final long seq;
        final String version;
        final String filesSha;

        Floor(long apkCode, long seq, String version) {
            this(apkCode, seq, version, "");
        }

        Floor(long apkCode, long seq, String version, String filesSha) {
            this.apkCode = apkCode;
            this.seq = seq;
            this.version = version == null ? "" : version;
            this.filesSha = filesSha == null ? "" : filesSha;
        }
    }

    /** 用内置 Ed25519 公钥校验签名（标准库 Base64，兼容 Android API 26+ 与桌面 JVM 单测） */
    static boolean verifySignature(byte[] msg, String sigB64) {
        return verifySignatureWithKey(msg, sigB64, Ed25519.INDEX_PUBKEY_B64);
    }

    static boolean verifySignatureWithKey(byte[] msg, String sigB64, String pubB64) {
        if (msg == null || msg.length == 0 || msg.length > MAX_META_BYTES || sigB64 == null || sigB64.length() > MAX_SIG_BYTES || pubB64 == null) {
            return false;
        }
        try {
            byte[] sig = Base64.getMimeDecoder().decode(sigB64.trim().getBytes(StandardCharsets.US_ASCII));
            byte[] pub = Base64.getMimeDecoder().decode(pubB64.trim().getBytes(StandardCharsets.US_ASCII));
            return Ed25519.verify(pub, msg, sig);
        } catch (Exception e) {
            return false;
        }
    }

    static Meta verifyMeta(
            byte[] metaBytes,
            String sigB64,
            String pubB64,
            String pkgName,
            long apkCode,
            String apkVersionName,
            String expectedRelease,
            Floor floor,
            boolean forNewInstall) throws IOException {
        return verifyMeta(metaBytes, sigB64, pubB64, pkgName, apkCode, apkVersionName, expectedRelease, floor, forNewInstall, false);
    }

    /**
     * 解析并校验签名后的热更清单（全量严格 JSON 解析，无 org.json 依赖）。
     * @param expectedRelease 线上检查时传入该 Release 的实际 tag_name（防跨 tag 搬运）；本地落盘复核传 null
     * @param forNewInstall   true = 准备下载/新装；false = 启动/运行期核验已装热更
     * @param allowSameRepair true = 当前盘上无有效热更（例如留底包损坏已回退至基座 APK），允许 seq/version/filesSha 完全一致的同版修复重装
     */
    static Meta verifyMeta(
            byte[] metaBytes,
            String sigB64,
            String pubB64,
            String pkgName,
            long apkCode,
            String apkVersionName,
            String expectedRelease,
            Floor floor,
            boolean forNewInstall,
            boolean allowSameRepair) throws IOException {
        if (!verifySignatureWithKey(metaBytes, sigB64, pubB64)) {
            throw new IOException("热更新清单签名校验失败");
        }
        String json = new String(metaBytes, StandardCharsets.UTF_8);
        Map<String, Object> root = StrictJson.parseObject(json);
        String kind = reqStr(root, "kind");
        Long schema = reqLong(root, "schema");
        if (!"cccodroid-hotpatch".equals(kind) || schema == null || schema.longValue() != 1L) {
            throw new IOException("热更新清单格式或协议版本不受支持");
        }
        String target = reqStr(root, "target");
        if (pkgName == null || pkgName.isEmpty() || !pkgName.equals(target)) {
            throw new IOException("热更新包目标包名不匹配：" + target);
        }
        String version = reqStr(root, "version");
        if (version == null || !VER_RE.matcher(version).matches()) {
            throw new IOException("热更新版本号不合法");
        }
        String release = reqStr(root, "release");
        if (release == null || (!release.equals("hotpatch-v" + version) && !release.equals("v" + version))) {
            throw new IOException("热更新 release 标签与版本号不一致");
        }
        if (expectedRelease != null && !expectedRelease.isEmpty() && !expectedRelease.equals(release)) {
            throw new IOException("热更新清单与所在发布标签不符");
        }
        Long seq = reqLong(root, "seq");
        Long minApk = reqLong(root, "minApkCode");
        Long maxApk = reqLong(root, "maxApkCode");
        if (seq == null || seq.longValue() <= 0 || minApk == null || maxApk == null
                || minApk.longValue() <= 0 || maxApk.longValue() < minApk.longValue()) {
            throw new IOException("热更新序号或兼容基线字段无效");
        }
        String tag = reqStr(root, "tag");
        String filesSha = reqStr(root, "filesSha256");
        if (tag == null || !TAG_RE.matcher(tag).matches() || filesSha == null || !SHA_RE.matcher(filesSha).matches()) {
            throw new IOException("热更新 TAG 或 FILES 校验值格式无效");
        }
        Map<String, Object> archiveObj = reqObj(root, "archive");
        String archFile = reqStr(archiveObj, "file");
        Long archBytes = reqLong(archiveObj, "bytes");
        String archSha = reqStr(archiveObj, "sha256");
        if (!ARCHIVE_ASSET.equals(archFile) || archBytes == null || archBytes.longValue() <= 0
                || archBytes.longValue() > MAX_ARCHIVE_BYTES || archSha == null || !SHA_RE.matcher(archSha).matches()) {
            throw new IOException("热更新压缩包元数据无效");
        }
        if (apkCode < minApk.longValue() || apkCode > maxApk.longValue()) {
            throw new IncompatibleException("热更新与当前 APK 基座版本不兼容（apkCode=" + apkCode + "，要求 " + minApk + ".." + maxApk + "）");
        }
        if (apkVersionName == null || apkVersionName.isEmpty() || Updater.cmpVer(version, apkVersionName) <= 0) {
            throw new IncompatibleException("热更新版本（" + version + "）不高于当前 APK 基座版本（" + apkVersionName + "）");
        }
        if (floor != null && floor.apkCode == apkCode && floor.seq > 0) {
            int cmp = floor.version.isEmpty() ? 1 : Updater.cmpVer(version, floor.version);
            if (forNewInstall) {
                boolean sameVerifiedArtifact = allowSameRepair
                    && seq.longValue() == floor.seq
                    && version.equals(floor.version)
                    && !floor.filesSha.isEmpty()
                    && filesSha.equals(floor.filesSha);
                if (!sameVerifiedArtifact && (seq.longValue() <= floor.seq || (!floor.version.isEmpty() && cmp <= 0))) {
                    throw new IncompatibleException("拒绝降级或重放旧热更新（seq=" + seq + "，已装水位=" + floor.seq + "）");
                }
            } else {
                if (seq.longValue() < floor.seq || (!floor.version.isEmpty() && cmp < 0)
                        || (seq.longValue() == floor.seq && !floor.filesSha.isEmpty() && !filesSha.equals(floor.filesSha))) {
                    throw new IOException("检测到热更新回滚或同序号摘要不符（seq=" + seq + "，水位=" + floor.seq + "）");
                }
            }
        }
        return new Meta(target, release, version, seq.longValue(), minApk.longValue(), maxApk.longValue(),
            tag, filesSha, archFile, archBytes.longValue(), archSha);
    }

    /** 校验解包后的 app 目录：拒绝一切软链/非常规文件、核对 FILES 自身哈希与全部条目、校验封口位与 TAG */
    static List<String> verifyTree(File appDir, String expectedFilesSha, String expectedTag, boolean requireSealed) {
        List<String> bad = new ArrayList<>();
        if (appDir == null || !isRegularDir(appDir)) {
            bad.add("app (not-dir)");
            return bad;
        }
        if (expectedFilesSha == null || !SHA_RE.matcher(expectedFilesSha).matches()) {
            bad.add("FILES (bad-expect-sha)");
            return bad;
        }
        File filesFile = new File(appDir, "FILES");
        if (!isRegularFile(filesFile) || filesFile.length() <= 0 || filesFile.length() > MAX_FILES_BYTES) {
            bad.add("FILES (missing)");
            return bad;
        }
        byte[] listBytes;
        try { listBytes = Files.readAllBytes(filesFile.toPath()); }
        catch (IOException e) { bad.add("FILES (unreadable)"); return bad; }
        if (!expectedFilesSha.equals(sha256(listBytes))) {
            bad.add("FILES");
            return bad;
        }
        Map<String, String> want = parseFilesManifest(listBytes, bad);
        if (!bad.isEmpty()) return bad;
        for (String req : new String[] { "server.mjs", "boot.mjs", "TAG", "gw/edition.mjs" }) {
            if (!want.containsKey(req)) bad.add(req + " (manifest-missing)");
        }
        if (!bad.isEmpty()) return bad;
        want.put("FILES", expectedFilesSha);
        walkStrict(appDir, "", want, bad);
        for (String k : want.keySet()) {
            if (bad.size() >= 20) break;
            if (!k.isEmpty()) bad.add(k + " (missing)");
        }
        if (!bad.isEmpty()) return bad;
        if (expectedTag != null && !expectedTag.isEmpty()) {
            try {
                String gotTag = new String(Files.readAllBytes(new File(appDir, "TAG").toPath()), StandardCharsets.UTF_8).trim();
                if (!expectedTag.equals(gotTag)) bad.add("TAG");
            } catch (IOException e) {
                bad.add("TAG");
            }
        }
        if (requireSealed) {
            try {
                String ed = new String(Files.readAllBytes(new File(appDir, "gw/edition.mjs").toPath()), StandardCharsets.UTF_8);
                if (!SEALED_TRUE_RE.matcher(ed).find() || SEALED_FALSE_RE.matcher(ed).find()) {
                    bad.add("gw/edition.mjs (unsealed)");
                }
            } catch (IOException e) {
                bad.add("gw/edition.mjs");
            }
        }
        return bad;
    }

    static Map<String, String> parseFilesManifest(byte[] listBytes, List<String> bad) {
        Map<String, String> want = new HashMap<>();
        try (BufferedReader r = new BufferedReader(new InputStreamReader(new ByteArrayInputStream(listBytes), StandardCharsets.UTF_8))) {
            int count = 0;
            for (String l; (l = r.readLine()) != null; ) {
                if (l.isEmpty()) continue;
                if (l.length() <= 65 || l.charAt(64) != ' ') {
                    bad.add("FILES (line-format)");
                    return want;
                }
                String h = l.substring(0, 64), rel = l.substring(65);
                if (!SHA_RE.matcher(h).matches() || !safeRelPath(rel) || "FILES".equals(rel) || want.containsKey(rel)) {
                    bad.add("FILES (" + rel + ")");
                    return want;
                }
                want.put(rel, h);
                count++;
            }
            if (count < 10) bad.add("FILES (too-few)");
        } catch (IOException e) {
            bad.add("FILES (parse)");
        }
        return want;
    }

    private static boolean safeRelPath(String p) {
        if (p == null || p.isEmpty() || p.startsWith("/") || p.endsWith("/") || p.indexOf('\\') >= 0 || p.indexOf('\0') >= 0) return false;
        String[] parts = p.split("/", -1);
        for (String s : parts) {
            if (s.isEmpty() || ".".equals(s) || "..".equals(s)) return false;
        }
        return true;
    }

    private static void walkStrict(File dir, String rel, Map<String, String> want, List<String> bad) {
        String[] kids = dir.list();
        if (kids == null) { bad.add(rel.isEmpty() ? "." : rel); return; }
        for (String k : kids) {
            if (bad.size() >= 20) return;
            String r = rel.isEmpty() ? k : rel + "/" + k;
            File f = new File(dir, k);
            Path fp = f.toPath();
            if (Files.isSymbolicLink(fp)) { bad.add(r + " (symlink)"); continue; }
            if (Files.isDirectory(fp, LinkOption.NOFOLLOW_LINKS)) { walkStrict(f, r, want, bad); continue; }
            String h = want.remove(r);
            if (h == null || !Files.isRegularFile(fp, LinkOption.NOFOLLOW_LINKS) || !h.equals(sha256(f))) bad.add(r);
        }
    }

    /** 当前盘上是否已经存在与水位一致且 FILES 匹配的激活热更（用于判定是否允许同版回退修复） */
    static boolean hasActiveDeployment(
            File filesDir, File appDir, String pubB64, String pkgName, long apkCode, String apkVersionName, Floor floor) {
        Meta m = activeMetaForHost(filesDir, pubB64, pkgName, apkCode, apkVersionName, floor);
        if (m == null) return false;
        File appFiles = new File(appDir, "FILES");
        return isRegularFile(appFiles) && m.filesSha.equals(sha256(appFiles));
    }

    /**
     * 启动/安装前恢复异常中断残留（与 AppFiles 共用 AppFiles.class 锁）：
     * 若上次在两次换名之间进程被杀导致 app 或 hotpatch 目录缺失而 .hpold-* 仍在，优先无损扶正原备份目录；
     * 若存在未提交事务（.hotpatch-tx）或旧 store 备份且 store 与当前 app/FILES 不一致，回退至旧 store（首次安装无旧 store 则撤回未完成的新 store），
     * 确保中断恢复后 app 与 hotpatch 始终一致，绝不删除在途自愈/安装正在读取的输入归档。
     */
    static void recoverInterrupted(File filesDir, File appDir) {
        recoverInterrupted(filesDir, appDir, null);
    }

    private static void recoverInterrupted(File filesDir, File appDir, File preserveArchive) {
        synchronized (AppFiles.class) {
            if (filesDir == null || !filesDir.isDirectory()) return;
            File targetApp = appDir != null ? appDir : new File(filesDir, "app");
            File storeDir = new File(filesDir, STORE_DIR);
            File txFile = new File(filesDir, TX_FILE);
            boolean hadTx = txFile.exists();
            if (!targetApp.exists()) {
                File oldApp = findLatestBackup(filesDir, targetApp.getName() + ".hpold-");
                if (oldApp == null) oldApp = findLatestBackup(filesDir, targetApp.getName() + ".old-");
                if (oldApp != null) oldApp.renameTo(targetApp);
            }
            if (!storeDir.exists()) {
                File oldStore = findLatestBackup(filesDir, STORE_DIR + ".hpold-");
                if (oldStore != null) oldStore.renameTo(storeDir);
            }
            File storeMeta = new File(storeDir, LOCAL_META);
            File storeSig = new File(storeDir, LOCAL_SIG);
            File storeBundle = new File(storeDir, LOCAL_BUNDLE);
            File appFiles = new File(targetApp, "FILES");
            if (storeDir.exists()) {
                File oldStore = findLatestBackup(filesDir, STORE_DIR + ".hpold-");
                if (!isRegularFile(storeMeta) || !isRegularFile(storeSig) || !isRegularFile(storeBundle)) {
                    if (oldStore != null) {
                        deleteTreeQuiet(storeDir);
                        oldStore.renameTo(storeDir);
                    } else if (hadTx) {
                        deleteTreeQuiet(storeDir);
                    }
                } else if (isRegularFile(appFiles)) {
                    try {
                        Map<String, Object> obj = StrictJson.parseObject(new String(Files.readAllBytes(storeMeta.toPath()), StandardCharsets.UTF_8));
                        String wantSha = reqStr(obj, "filesSha256");
                        if (wantSha != null && !wantSha.equals(sha256(appFiles))) {
                            if (oldStore != null) {
                                deleteTreeQuiet(storeDir);
                                oldStore.renameTo(storeDir);
                            } else if (hadTx) {
                                // 首次热更在切换完 store 后、切换 app 前中断（无旧 store 备份）：撤回未提交的 store，回到干净的基础 APK 状态
                                deleteTreeQuiet(storeDir);
                            }
                        }
                    } catch (Exception ignored) {
                        if (oldStore != null) {
                            deleteTreeQuiet(storeDir);
                            oldStore.renameTo(storeDir);
                        } else if (hadTx) {
                            deleteTreeQuiet(storeDir);
                        }
                    }
                }
            }
            if (targetApp.exists()) cleanStages(filesDir, targetApp.getName());
            if (storeDir.exists() || findLatestBackup(filesDir, STORE_DIR + ".hpold-") == null) cleanStages(filesDir, STORE_DIR);
            cleanHealTemps(filesDir, preserveArchive);
            deleteTreeQuiet(txFile);
        }
    }

    private static File findLatestBackup(File parent, String prefix) {
        File[] fs = parent.listFiles();
        if (fs == null) return null;
        File best = null;
        for (File f : fs) {
            if (f.getName().startsWith(prefix) && isRegularDir(f)) {
                if (best == null || f.getName().compareTo(best.getName()) > 0) best = f;
            }
        }
        return best;
    }

    private static void cleanHealTemps(File filesDir, File preserveArchive) {
        File[] fs = filesDir.listFiles();
        if (fs == null) return;
        Path keep = null;
        if (preserveArchive != null) {
            try { keep = preserveArchive.toPath().toAbsolutePath().normalize(); } catch (Exception ignored) {}
        }
        for (File f : fs) {
            String n = f.getName();
            if (!n.startsWith(".hotpatch-heal-") || !n.endsWith(".tar.gz")) continue;
            if (keep != null) {
                try { if (keep.equals(f.toPath().toAbsolutePath().normalize())) continue; } catch (Exception ignored) {}
            }
            deleteTreeQuiet(f);
        }
    }

    /** 原子校验并安装热更包（全程持 AppFiles.class 锁，无损换名，支持注入公钥与 TarFs 供宿主 JVM 单测） */
    static Meta installBundle(
            File filesDir,
            File appDir,
            File archiveFile,
            byte[] metaBytes,
            String sigB64,
            String pubB64,
            String pkgName,
            long apkCode,
            String apkVersionName,
            boolean requireSealed,
            Floor floor,
            boolean forNewInstall,
            Installer.TarFs tarFs) throws Exception {
        return installBundle(filesDir, appDir, archiveFile, metaBytes, sigB64, pubB64,
            pkgName, apkCode, apkVersionName, requireSealed, true, floor, forNewInstall, tarFs);
    }

    static Meta installBundle(
            File filesDir,
            File appDir,
            File archiveFile,
            byte[] metaBytes,
            String sigB64,
            String pubB64,
            String pkgName,
            long apkCode,
            String apkVersionName,
            boolean requireSealed,
            boolean requireDirectExec,
            Floor floor,
            boolean forNewInstall,
            Installer.TarFs tarFs) throws Exception {
        synchronized (AppFiles.class) {
            recoverInterrupted(filesDir, appDir, archiveFile);
            return installBundleAfterRecoverLocked(filesDir, appDir, archiveFile, metaBytes, sigB64, pubB64,
                pkgName, apkCode, apkVersionName, requireSealed, requireDirectExec, floor, forNewInstall, tarFs);
        }
    }

    private static Meta installBundleAfterRecoverLocked(
            File filesDir,
            File appDir,
            File archiveFile,
            byte[] metaBytes,
            String sigB64,
            String pubB64,
            String pkgName,
            long apkCode,
            String apkVersionName,
            boolean requireSealed,
            boolean requireDirectExec,
            Floor floor,
            boolean forNewInstall,
            Installer.TarFs tarFs) throws Exception {
        synchronized (AppFiles.class) {
            boolean allowSameRepair = forNewInstall
                && !hasActiveDeployment(filesDir, appDir, pubB64, pkgName, apkCode, apkVersionName, floor);
            Meta meta = verifyMeta(metaBytes, sigB64, pubB64, pkgName, apkCode, apkVersionName, null, floor, forNewInstall, allowSameRepair);
            if (archiveFile == null || !isRegularFile(archiveFile) || archiveFile.length() != meta.archiveBytes) {
                throw new IOException("热更新包文件缺失或大小不符");
            }
            if (!meta.archiveSha.equals(sha256(archiveFile))) {
                throw new IOException("热更新包 sha256 校验不通过");
            }
            filesDir.mkdirs();
            cleanStages(filesDir, appDir.getName());
            cleanStages(filesDir, STORE_DIR);

            String stamp = String.valueOf(System.nanoTime());
            File stageApp = new File(filesDir, appDir.getName() + ".hpstage-" + stamp);
            File oldApp = new File(filesDir, appDir.getName() + ".hpold-" + stamp);
            File storeDir = new File(filesDir, STORE_DIR);
            File stageStore = new File(filesDir, STORE_DIR + ".hpstage-" + stamp);
            File oldStore = new File(filesDir, STORE_DIR + ".hpold-" + stamp);
            File txFile = new File(filesDir, TX_FILE);

            try {
                stageApp.mkdirs();
                stageStore.mkdirs();
                // 1) 先把归档拷入受控暂存区并重核一次 sha256（自愈模式下在换名 storeDir 前已完成读取复制，无需额外外部临时文件）
                File stagedBundle = new File(stageStore, LOCAL_BUNDLE);
                copyRegular(archiveFile, stagedBundle);
                if (stagedBundle.length() != meta.archiveBytes || !meta.archiveSha.equals(sha256(stagedBundle))) {
                    throw new IOException("热更新包在复制后校验不一致");
                }
                // 2) 解出 app/ 到 stageApp，解包期禁止软链/硬链条目；按实际运行方式核验权限（loader 模式下数据目录受 W^X 限制不走 access(X_OK)）
                Installer.TarFs safeFs = strictRegularTarFs(tarFs);
                try (InputStream in = new GZIPInputStream(new BufferedInputStream(new FileInputStream(stagedBundle)))) {
                    Installer.untar(in, stageApp, "app/", safeFs);
                }
                for (String d : new String[] { "scripts", "bin", "pre", "lib" }) {
                    File[] fs = new File(stageApp, d).listFiles();
                    if (fs != null) {
                        for (File f : fs) {
                            if (!isRegularFile(f)) continue;
                            boolean modeSet = f.setExecutable(true, true);
                            if (!f.canRead() || (requireDirectExec && (!modeSet || !f.canExecute()))) {
                                throw new IOException("无法设置热更新入口可执行权限：" + d + "/" + f.getName());
                            }
                        }
                    }
                }
                List<String> bad = verifyTree(stageApp, meta.filesSha, meta.tag, requireSealed);
                if (!bad.isEmpty()) {
                    throw new IOException("热更新内容与签名清单不符：" + joinSample(bad));
                }
                // 3) 解出可选的 whatsnew/（仅接受常规文件 v<版本>.<zh|en>.md）
                File wnStage = new File(stageStore, "whatsnew");
                try (InputStream in = new GZIPInputStream(new BufferedInputStream(new FileInputStream(stagedBundle)))) {
                    Installer.untar(in, wnStage, "whatsnew/", safeFs);
                }
                sanitizeWhatsNewDir(wnStage);
                writeBytes(new File(stageStore, LOCAL_META), metaBytes);
                writeBytes(new File(stageStore, LOCAL_SIG), sigB64.trim().getBytes(StandardCharsets.UTF_8));

                // 4) 写入事务恢复标记后执行无损双目录原子切换：任何旧目录备份重命名失败立即中止，绝不删除在用目录
                String txPayload = stamp + "\n" + meta.seq + "\n" + meta.version + "\n" + meta.filesSha + "\n";
                writeBytes(txFile, txPayload.getBytes(StandardCharsets.UTF_8));

                boolean hadStore = storeDir.exists();
                if (hadStore && !storeDir.renameTo(oldStore)) {
                    deleteTreeQuiet(txFile);
                    throw new IOException("备份旧 hotpatch 目录失败，已中止切换并保留原状态");
                }
                if (!stageStore.renameTo(storeDir)) {
                    if (hadStore && !oldStore.renameTo(storeDir)) {
                        throw new IOException("切换 hotpatch 目录失败且回滚旧目录未完成，保留备份待启动恢复");
                    }
                    deleteTreeQuiet(txFile);
                    throw new IOException("切换 hotpatch 目录失败");
                }

                boolean hadApp = appDir.exists();
                if (hadApp && !appDir.renameTo(oldApp)) {
                    // appDir 仍在原位未动：回退刚刚切过去的 storeDir
                    storeDir.renameTo(stageStore);
                    if (hadStore) {
                        if (!storeDir.exists() && !oldStore.renameTo(storeDir)) {
                            throw new IOException("备份旧 files/app 失败且回退 hotpatch 目录未完成，保留备份待启动恢复");
                        }
                    } else if (storeDir.exists()) {
                        deleteTreeQuiet(storeDir);
                    }
                    deleteTreeQuiet(txFile);
                    throw new IOException("备份旧 files/app 目录失败，已中止切换并保留原应用目录");
                }
                if (!stageApp.renameTo(appDir)) {
                    boolean appRolledBack = !hadApp || oldApp.renameTo(appDir);
                    storeDir.renameTo(stageStore);
                    boolean storeRolledBack = !hadStore ? !storeDir.exists() : (!storeDir.exists() && oldStore.renameTo(storeDir));
                    if (appRolledBack && storeRolledBack) {
                        deleteTreeQuiet(txFile);
                    }
                    throw new IOException("切换 files/app 目录失败" + (appRolledBack && storeRolledBack ? "" : "（备份已保留待恢复）"));
                }

                // 5) 两个新目录均已就位，安全清理旧备份与事务标记
                if (hadApp) deleteTreeQuiet(oldApp);
                if (hadStore) deleteTreeQuiet(oldStore);
                deleteTreeQuiet(txFile);
                return meta;
            } catch (Exception e) {
                deleteTreeQuiet(stageApp);
                deleteTreeQuiet(stageStore);
                throw e;
            }
        }
    }

    private static Installer.TarFs strictRegularTarFs(final Installer.TarFs delegate) {
        return new Installer.TarFs() {
            @Override public void symlink(String target, File link) throws IOException {
                throw new IOException("热更新归档禁止包含软链条目：" + link.getName());
            }
            @Override public void link(File target, File link) throws IOException {
                throw new IOException("热更新归档禁止包含硬链条目：" + link.getName());
            }
            @Override public void chmod(File f, int mode) throws IOException {
                if (delegate != null) delegate.chmod(f, mode);
                else {
                    f.setReadable(true, true);
                    f.setWritable(true, true);
                    if ((mode & 0111) != 0) f.setExecutable(true, true);
                }
            }
        };
    }

    private static void sanitizeWhatsNewDir(File wnDir) {
        if (!wnDir.exists()) return;
        File[] fs = wnDir.listFiles();
        if (fs == null || fs.length == 0) { deleteTreeQuiet(wnDir); return; }
        int kept = 0;
        for (File f : fs) {
            String n = f.getName();
            if (!isRegularFile(f) || f.length() <= 0 || f.length() > MAX_WHATSNEW_BYTES || !WN_NAME_RE.matcher(n).matches()) {
                deleteTreeQuiet(f);
            } else {
                kept++;
            }
        }
        if (kept == 0) deleteTreeQuiet(wnDir);
    }

    /** Android 运行时入口：在 AppFiles.class 统一锁下校验并安装热更包，成功后推进防回滚水位线 */
    static Meta install(Context c, Env env, File archiveFile, byte[] metaBytes, String sigB64) throws Exception {
        synchronized (AppFiles.class) {
            PackageInfo pi = c.getPackageManager().getPackageInfo(c.getPackageName(), 0);
            long apkCode = pkgCode(pi);
            String prevVer = activeVersion(c, env.files);
            Floor floor = readFloor(c, apkCode);
            boolean requireDirectExec = env != null ? !env.loader : !Env.useLoader(c);
            Meta meta = installBundle(env.files, env.app, archiveFile, metaBytes, sigB64, Ed25519.INDEX_PUBKEY_B64,
                c.getPackageName(), apkCode, pi.versionName, GwRuntime.sealed(c), requireDirectExec, floor, true, Installer.OS_FS);
            if (!writeFloor(c, apkCode, meta.seq, meta.version, meta.filesSha)) {
                android.util.Log.w("cccodroid", "写入热更新水位线返回 false，下次启动 ensureSynced 将自动补齐");
            }
            AppFiles.noteUpdated((prevVer == null || prevVer.isEmpty() ? pi.versionName : prevVer) + "->" + meta.version);
            AppFiles.markSeen(c);
            return meta;
        }
    }

    /** 用已落盘的 bundle.tar.gz 自愈还原 files/app（与 AppFiles 共享 AppFiles.class 锁，直接在受控暂存区复制校验，不经易被清理的外部临时文件） */
    static Meta restoreStoredForHost(
            File filesDir,
            File appDir,
            String pubB64,
            String pkgName,
            long apkCode,
            String apkVersionName,
            boolean requireSealed,
            boolean requireDirectExec,
            Floor floor,
            Installer.TarFs tarFs) throws Exception {
        synchronized (AppFiles.class) {
            recoverInterrupted(filesDir, appDir, null);
            File store = new File(filesDir, STORE_DIR);
            File mf = new File(store, LOCAL_META), sf = new File(store, LOCAL_SIG), bf = new File(store, LOCAL_BUNDLE);
            if (!isRegularFile(mf) || !isRegularFile(sf) || !isRegularFile(bf)) {
                throw new IOException("热更新留底仓文件不完整");
            }
            byte[] mb = Files.readAllBytes(mf.toPath());
            String sig = new String(Files.readAllBytes(sf.toPath()), StandardCharsets.UTF_8);
            return installBundleAfterRecoverLocked(filesDir, appDir, bf, mb, sig, pubB64,
                pkgName, apkCode, apkVersionName, requireSealed, requireDirectExec, floor, false, tarFs);
        }
    }

    static boolean restoreStored(Context c, Env env) {
        synchronized (AppFiles.class) {
            try {
                PackageInfo pi = c.getPackageManager().getPackageInfo(c.getPackageName(), 0);
                long apkCode = pkgCode(pi);
                boolean requireDirectExec = env != null ? !env.loader : !Env.useLoader(c);
                Meta m = restoreStoredForHost(env.files, env.app, Ed25519.INDEX_PUBKEY_B64,
                    c.getPackageName(), apkCode, pi.versionName, GwRuntime.sealed(c), requireDirectExec,
                    readFloor(c, apkCode), Installer.OS_FS);
                writeFloor(c, apkCode, m.seq, m.version, m.filesSha);
                return true;
            } catch (Exception e) {
                return false;
            }
        }
    }

    /** 读取当前有效且通过 Ed25519 验签与防回滚校验的已装热更；不存在或已由新 APK 超越/损坏返回 null */
    static Meta activeMeta(Context c, File filesDir) {
        if (c == null || filesDir == null) return null;
        try {
            PackageInfo pi = c.getPackageManager().getPackageInfo(c.getPackageName(), 0);
            long apkCode = pkgCode(pi);
            return activeMetaForHost(filesDir, Ed25519.INDEX_PUBKEY_B64, c.getPackageName(), apkCode, pi.versionName, readFloor(c, apkCode));
        } catch (Exception e) {
            return null;
        }
    }

    /** 判断盘上残留的 hotpatch 是否为刚被新版基础 APK 正常超越退役的合法官方热更 */
    static Meta retiredByApkUpgrade(Context c, File filesDir, File appDir) {
        if (c == null || filesDir == null || appDir == null) return null;
        try {
            PackageInfo pi = c.getPackageManager().getPackageInfo(c.getPackageName(), 0);
            return retiredByApkUpgradeForHost(filesDir, appDir, Ed25519.INDEX_PUBKEY_B64,
                c.getPackageName(), pkgCode(pi), pi.versionName, GwRuntime.sealed(c));
        } catch (Exception e) {
            return null;
        }
    }

    static Meta retiredByApkUpgradeForHost(
            File filesDir, File appDir, String pubB64, String pkgName, long apkCode, String apkVersionName, boolean requireSealed) {
        File store = new File(filesDir, STORE_DIR);
        File mf = new File(store, LOCAL_META), sf = new File(store, LOCAL_SIG);
        if (!isRegularFile(mf) || !isRegularFile(sf) || mf.length() > MAX_META_BYTES || sf.length() > MAX_SIG_BYTES) return null;
        try {
            byte[] mb = Files.readAllBytes(mf.toPath());
            String sig = new String(Files.readAllBytes(sf.toPath()), StandardCharsets.UTF_8);
            if (!verifySignatureWithKey(mb, sig, pubB64)) return null;
            Map<String, Object> root = StrictJson.parseObject(new String(mb, StandardCharsets.UTF_8));
            if (!"cccodroid-hotpatch".equals(reqStr(root, "kind"))) return null;
            String target = reqStr(root, "target");
            String version = reqStr(root, "version");
            Long minApk = reqLong(root, "minApkCode");
            Long maxApk = reqLong(root, "maxApkCode");
            Long seq = reqLong(root, "seq");
            String tag = reqStr(root, "tag");
            String filesSha = reqStr(root, "filesSha256");
            if (pkgName == null || !pkgName.equals(target) || version == null || !VER_RE.matcher(version).matches()
                    || minApk == null || maxApk == null || seq == null || tag == null || filesSha == null) return null;
            boolean superseded = apkCode > maxApk.longValue()
                || (apkVersionName != null && !apkVersionName.isEmpty() && Updater.cmpVer(version, apkVersionName) <= 0);
            if (!superseded) return null;
            if (!verifyTree(appDir, filesSha, tag, requireSealed).isEmpty()) return null;
            return new Meta(target, "hotpatch-v" + version, version, seq.longValue(),
                minApk.longValue(), maxApk.longValue(), tag, filesSha, ARCHIVE_ASSET, 0L, "");
        } catch (Exception e) {
            return null;
        }
    }

    static Meta activeMetaForHost(File filesDir, String pubB64, String pkgName, long apkCode, String apkVersionName, Floor floor) {
        File store = new File(filesDir, STORE_DIR);
        File mf = new File(store, LOCAL_META), sf = new File(store, LOCAL_SIG);
        if (!isRegularFile(mf) || !isRegularFile(sf) || mf.length() > MAX_META_BYTES || sf.length() > MAX_SIG_BYTES) return null;
        try {
            byte[] mb = Files.readAllBytes(mf.toPath());
            String sig = new String(Files.readAllBytes(sf.toPath()), StandardCharsets.UTF_8);
            return verifyMeta(mb, sig, pubB64, pkgName, apkCode, apkVersionName, null, floor, false, false);
        } catch (Exception e) {
            return null;
        }
    }

    /** 当前盘上是否存在完整匹配（清单验签通过且 app/FILES 哈希一致）的激活热更 */
    static boolean isActive(Context c, File filesDir) {
        if (c == null || filesDir == null) return false;
        Meta m = activeMeta(c, filesDir);
        if (m == null) return false;
        File appFiles = new File(new File(filesDir, "app"), "FILES");
        return isRegularFile(appFiles) && m.filesSha.equals(sha256(appFiles));
    }

    /** 当前生效的应用版本号：有合法激活热更且盘上 FILES 匹配时返回热更版本，否则返回 APK versionName */
    static String activeVersion(Context c, File filesDir) {
        String apkVer = "";
        try {
            PackageInfo pi = c.getPackageManager().getPackageInfo(c.getPackageName(), 0);
            apkVer = pi.versionName == null ? "" : pi.versionName;
        } catch (Exception ignored) {}
        Meta m = activeMeta(c, filesDir);
        if (m == null) return apkVer;
        File appFiles = new File(new File(filesDir, "app"), "FILES");
        if (isRegularFile(appFiles) && m.filesSha.equals(sha256(appFiles))) return m.version;
        return apkVer;
    }

    /** 清理已退役或损坏的 hotpatch 目录（持 AppFiles.class 锁） */
    static void clear(File filesDir) {
        synchronized (AppFiles.class) {
            if (filesDir == null) return;
            deleteTreeQuiet(new File(filesDir, STORE_DIR));
            cleanStages(filesDir, STORE_DIR);
            cleanStages(filesDir, "app");
            cleanHealTemps(filesDir, null);
            deleteTreeQuiet(new File(filesDir, TX_FILE));
        }
    }

    /** 热更附带的更新说明目录（files/hotpatch/whatsnew），仅在热更合法激活时返回 */
    static File activeWhatsNewDir(Context c, File filesDir) {
        if (!isActive(c, filesDir)) return null;
        File d = new File(new File(filesDir, STORE_DIR), "whatsnew");
        return isRegularDir(d) ? d : null;
    }

    static Floor readFloor(Context c, long currentApkCode) {
        SharedPreferences sp = c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        long savedApk = sp.getLong("apkCode", -1L);
        if (savedApk != currentApkCode) return new Floor(currentApkCode, 0L, "", "");
        return new Floor(savedApk, sp.getLong("seq", 0L), sp.getString("ver", ""), sp.getString("filesSha", ""));
    }

    static boolean writeFloor(Context c, long apkCode, long seq, String version, String filesSha) {
        SharedPreferences sp = c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        long curApk = sp.getLong("apkCode", -1L);
        long curSeq = curApk == apkCode ? sp.getLong("seq", 0L) : 0L;
        String curVer = curApk == apkCode ? sp.getString("ver", "") : "";
        String curSha = curApk == apkCode ? sp.getString("filesSha", "") : "";
        boolean advancing = seq >= curSeq && (curVer.isEmpty() || Updater.cmpVer(version, curVer) >= 0);
        long nextSeq = Math.max(curSeq, seq);
        String nextVer = curVer.isEmpty() || Updater.cmpVer(version, curVer) >= 0 ? version : curVer;
        String nextSha = advancing && filesSha != null && !filesSha.isEmpty() ? filesSha : curSha;
        return sp.edit()
            .putLong("apkCode", apkCode)
            .putLong("seq", nextSeq)
            .putString("ver", nextVer)
            .putString("filesSha", nextSha)
            .commit();
    }

    static void syncFloorIfActive(Context c, Meta active) {
        if (c == null || active == null) return;
        try {
            PackageInfo pi = c.getPackageManager().getPackageInfo(c.getPackageName(), 0);
            long apkCode = pkgCode(pi);
            Floor f = readFloor(c, apkCode);
            if (f.seq < active.seq || !active.filesSha.equals(f.filesSha) || !active.version.equals(f.version)) {
                writeFloor(c, apkCode, active.seq, active.version, active.filesSha);
            }
        } catch (Exception ignored) {}
    }

    static long pkgCode(PackageInfo p) {
        return Build.VERSION.SDK_INT >= 28 ? p.getLongVersionCode() : p.versionCode;
    }

    // ── 严格全量 JSON 解析器（兼容桌面 JVM 无 org.json 环境：禁重复键、禁尾随杂质、严格整数、完整 RFC 8259 转义） ──
    private static String reqStr(Map<String, Object> obj, String key) {
        if (obj == null) return null;
        Object v = obj.get(key);
        return v instanceof String ? (String) v : null;
    }

    private static Long reqLong(Map<String, Object> obj, String key) {
        if (obj == null) return null;
        Object v = obj.get(key);
        return v instanceof Long ? (Long) v : null;
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> reqObj(Map<String, Object> obj, String key) throws IOException {
        if (obj == null) throw new IOException("热更新清单对象为空");
        Object v = obj.get(key);
        if (!(v instanceof Map)) throw new IOException("热更新清单缺少对象字段：" + key);
        return (Map<String, Object>) v;
    }

    static final class StrictJson {
        private final String s;
        private int pos;
        private int depth;

        private StrictJson(String s) { this.s = s; }

        static Map<String, Object> parseObject(String src) throws IOException {
            if (src == null) throw new IOException("JSON 为空");
            StrictJson p = new StrictJson(src);
            p.skipWs();
            if (p.pos >= p.s.length() || p.s.charAt(p.pos) != '{') {
                throw new IOException("JSON 顶层必须是对象");
            }
            Map<String, Object> root = p.readObject();
            p.skipWs();
            if (p.pos != p.s.length()) {
                throw new IOException("JSON 顶层对象后存在多余内容");
            }
            return root;
        }

        private void skipWs() {
            while (pos < s.length()) {
                char c = s.charAt(pos);
                if (c == ' ' || c == '\t' || c == '\r' || c == '\n') pos++;
                else break;
            }
        }

        private Object readValue() throws IOException {
            skipWs();
            if (pos >= s.length()) throw new IOException("JSON 意外截断");
            char c = s.charAt(pos);
            if (c == '"') return readString();
            if (c == '{') return readObject();
            if (c == '[') return readArray();
            if (c == 't') { expectLiteral("true"); return Boolean.TRUE; }
            if (c == 'f') { expectLiteral("false"); return Boolean.FALSE; }
            if (c == 'n') { expectLiteral("null"); return null; }
            if (c == '-' || (c >= '0' && c <= '9')) return readNumber();
            throw new IOException("JSON 非法字符：" + c);
        }

        private void expectLiteral(String lit) throws IOException {
            if (!s.startsWith(lit, pos)) throw new IOException("JSON 字面量无效");
            pos += lit.length();
        }

        private Map<String, Object> readObject() throws IOException {
            if (++depth > 16) throw new IOException("JSON 嵌套过深");
            pos++; // '{'
            Map<String, Object> map = new LinkedHashMap<>();
            skipWs();
            if (pos < s.length() && s.charAt(pos) == '}') {
                pos++;
                depth--;
                return map;
            }
            while (true) {
                skipWs();
                if (pos >= s.length() || s.charAt(pos) != '"') throw new IOException("JSON 对象键必须是字符串");
                String key = readString();
                if (map.containsKey(key)) throw new IOException("JSON 存在重复字段：" + key);
                skipWs();
                if (pos >= s.length() || s.charAt(pos) != ':') throw new IOException("JSON 缺少冒号");
                pos++;
                Object val = readValue();
                map.put(key, val);
                skipWs();
                if (pos >= s.length()) throw new IOException("JSON 对象未闭合");
                char ch = s.charAt(pos++);
                if (ch == '}') {
                    depth--;
                    return map;
                }
                if (ch != ',') throw new IOException("JSON 对象分隔符错误");
            }
        }

        private List<Object> readArray() throws IOException {
            if (++depth > 16) throw new IOException("JSON 嵌套过深");
            pos++; // '['
            List<Object> list = new ArrayList<>();
            skipWs();
            if (pos < s.length() && s.charAt(pos) == ']') {
                pos++;
                depth--;
                return list;
            }
            while (true) {
                list.add(readValue());
                skipWs();
                if (pos >= s.length()) throw new IOException("JSON 数组未闭合");
                char ch = s.charAt(pos++);
                if (ch == ']') {
                    depth--;
                    return list;
                }
                if (ch != ',') throw new IOException("JSON 数组分隔符错误");
            }
        }

        private String readString() throws IOException {
            pos++; // '"'
            StringBuilder sb = new StringBuilder();
            while (pos < s.length()) {
                char c = s.charAt(pos++);
                if (c == '"') return sb.toString();
                if (c < 0x20) throw new IOException("JSON 字符串含未转义控制字符");
                if (c == '\\') {
                    if (pos >= s.length()) throw new IOException("JSON 转义截断");
                    char esc = s.charAt(pos++);
                    switch (esc) {
                        case '"': case '\\': case '/': sb.append(esc); break;
                        case 'b': sb.append('\b'); break;
                        case 'f': sb.append('\f'); break;
                        case 'n': sb.append('\n'); break;
                        case 'r': sb.append('\r'); break;
                        case 't': sb.append('\t'); break;
                        case 'u':
                            if (pos + 4 > s.length()) throw new IOException("JSON unicode 转义长度不足");
                            String hex = s.substring(pos, pos + 4);
                            for (int i = 0; i < 4; i++) {
                                char hc = hex.charAt(i);
                                boolean ok = (hc >= '0' && hc <= '9') || (hc >= 'a' && hc <= 'f') || (hc >= 'A' && hc <= 'F');
                                if (!ok) throw new IOException("JSON unicode 转义非法");
                            }
                            sb.append((char) Integer.parseInt(hex, 16));
                            pos += 4;
                            break;
                        default:
                            throw new IOException("JSON 非法转义：\\" + esc);
                    }
                } else {
                    sb.append(c);
                }
            }
            throw new IOException("JSON 字符串未闭合");
        }

        private Object readNumber() throws IOException {
            int start = pos;
            if (s.charAt(pos) == '-') pos++;
            if (pos >= s.length()) throw new IOException("JSON 数字截断");
            char first = s.charAt(pos);
            if (first == '0') {
                pos++;
                if (pos < s.length() && s.charAt(pos) >= '0' && s.charAt(pos) <= '9') {
                    throw new IOException("JSON 数字不允许前导零");
                }
            } else if (first >= '1' && first <= '9') {
                while (pos < s.length() && s.charAt(pos) >= '0' && s.charAt(pos) <= '9') pos++;
            } else {
                throw new IOException("JSON 数字格式错误");
            }
            boolean isFloat = false;
            if (pos < s.length() && s.charAt(pos) == '.') {
                isFloat = true;
                pos++;
                int d = 0;
                while (pos < s.length() && s.charAt(pos) >= '0' && s.charAt(pos) <= '9') { pos++; d++; }
                if (d == 0) throw new IOException("JSON 小数位缺失");
            }
            if (pos < s.length() && (s.charAt(pos) == 'e' || s.charAt(pos) == 'E')) {
                isFloat = true;
                pos++;
                if (pos < s.length() && (s.charAt(pos) == '+' || s.charAt(pos) == '-')) pos++;
                int d = 0;
                while (pos < s.length() && s.charAt(pos) >= '0' && s.charAt(pos) <= '9') { pos++; d++; }
                if (d == 0) throw new IOException("JSON 指数位缺失");
            }
            if (pos < s.length()) {
                char tail = s.charAt(pos);
                if (tail != ',' && tail != '}' && tail != ']' && tail != ' ' && tail != '\t' && tail != '\r' && tail != '\n') {
                    throw new IOException("JSON 数字后紧跟非法字符：" + tail);
                }
            }
            String raw = s.substring(start, pos);
            if (isFloat) {
                try { return Double.valueOf(Double.parseDouble(raw)); }
                catch (NumberFormatException e) { throw new IOException("JSON 浮点数溢出"); }
            }
            try { return Long.valueOf(Long.parseLong(raw)); }
            catch (NumberFormatException e) { throw new IOException("JSON 整数超出 64 位范围"); }
        }
    }

    // ── 文件与摘要辅助 ──
    private static boolean isRegularFile(File f) {
        return f != null && Files.isRegularFile(f.toPath(), LinkOption.NOFOLLOW_LINKS);
    }

    private static boolean isRegularDir(File f) {
        return f != null && Files.isDirectory(f.toPath(), LinkOption.NOFOLLOW_LINKS);
    }

    private static void copyRegular(File src, File dst) throws IOException {
        dst.getParentFile().mkdirs();
        try (InputStream in = new FileInputStream(src); OutputStream out = new FileOutputStream(dst)) {
            byte[] buf = new byte[1 << 16];
            for (int n; (n = in.read(buf)) > 0; ) out.write(buf, 0, n);
            out.flush();
        }
    }

    private static void writeBytes(File dst, byte[] data) throws IOException {
        dst.getParentFile().mkdirs();
        try (OutputStream out = new FileOutputStream(dst)) {
            out.write(data);
            out.flush();
        }
    }

    private static void cleanStages(File parent, String baseName) {
        File[] fs = parent.listFiles();
        if (fs == null) return;
        String p1 = baseName + ".hpstage-", p2 = baseName + ".hpold-";
        for (File f : fs) {
            String n = f.getName();
            if (n.startsWith(p1) || n.startsWith(p2)) deleteTreeQuiet(f);
        }
    }

    private static void deleteTreeQuiet(File f) {
        if (f == null) return;
        Path p = f.toPath();
        if (!Files.exists(p, LinkOption.NOFOLLOW_LINKS)) return;
        if (Files.isDirectory(p, LinkOption.NOFOLLOW_LINKS)) {
            File[] kids = f.listFiles();
            if (kids != null) for (File k : kids) deleteTreeQuiet(k);
        }
        try { Files.deleteIfExists(p); } catch (IOException ignored) {}
    }

    private static String joinSample(List<String> list) {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < list.size() && i < 6; i++) {
            if (i > 0) sb.append(", ");
            sb.append(list.get(i));
        }
        return sb.toString();
    }

    static String sha256(byte[] b) {
        try {
            StringBuilder sb = new StringBuilder(64);
            for (byte x : MessageDigest.getInstance("SHA-256").digest(b)) sb.append(String.format("%02x", x));
            return sb.toString();
        } catch (Exception e) { return ""; }
    }

    static String sha256(File f) {
        try (InputStream in = new FileInputStream(f)) {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] buf = new byte[1 << 16];
            for (int n; (n = in.read(buf)) > 0; ) md.update(buf, 0, n);
            StringBuilder sb = new StringBuilder(64);
            for (byte x : md.digest()) sb.append(String.format("%02x", x));
            return sb.toString();
        } catch (Exception e) { return ""; }
    }
}
