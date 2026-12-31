package cc.codroid;

import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.os.Build;
import java.io.BufferedInputStream;
import java.io.BufferedReader;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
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
import java.util.List;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.zip.GZIPInputStream;

/**
 * 网关与界面层（files/app）的 Ed25519 签名热更新（HotPatch）。
 *
 * 信任锚点与安全边界：
 *   1. 公钥写死在只读 APK 的 classes.dex（Ed25519.INDEX_PUBKEY_B64），同 UID 任何子进程无法篡改；
 *   2. 清单（cccodroid-hotpatch.json）经 Ed25519 签名保护，强绑定包名（target）、发布标签（release）、
 *      版本号（version > 基础 APK 版本）、兼容的宿主 APK versionCode 区间 [minApkCode, maxApkCode]、
 *      单调递增序号 seq、全量文件清单哈希 filesSha256 以及压缩包大小与 sha256；
 *   3. 防回滚水位线（floorApkCode / floorSeq / floorVer）：拒绝任何低于已见最高序号或版本的旧热更包；
 *      基础 APK 升级（versionCode 推进或 APK 版本 >= 热更版本）后旧热更自动退役清理；
 *   4. 引导 boot.mjs 永远从只读 APK assets 直接经 node -e 注入（不读磁盘），网关启动与运行期（appfiles.mjs）
 *      继续按经签名背书的 filesSha256 逐文件严核，发行版封口位（edition.mjs SEALED）禁止被热更解封。
 */
final class HotPatch {
    static final String META_ASSET = "cccodroid-hotpatch.json";
    static final String SIG_ASSET = "cccodroid-hotpatch.json.sig";
    static final String ARCHIVE_ASSET = "cccodroid-hotpatch.tar.gz";

    static final String STORE_DIR = "hotpatch";
    private static final String LOCAL_META = "hotpatch.json";
    private static final String LOCAL_SIG = "hotpatch.json.sig";
    private static final String LOCAL_BUNDLE = "bundle.tar.gz";
    private static final String PREFS = "hotpatch";

    private static final int MAX_META_BYTES = 64 << 10;
    private static final int MAX_FILES_BYTES = 4 << 20;
    private static final int MAX_WHATSNEW_BYTES = 256 << 10;
    private static final long MAX_ARCHIVE_BYTES = 64L << 20;

    private static final Pattern VER_RE = Pattern.compile("^\\d+\\.\\d+\\.\\d+(?:\\.\\d+)?(?:-[0-9A-Za-z.+-]+)?$");
    private static final Pattern SHA_RE = Pattern.compile("^[0-9a-f]{64}$");
    private static final Pattern TAG_RE = Pattern.compile("^[0-9a-f]{12,64}$");
    private static final Pattern UNSEALED_RE = Pattern.compile("(?m)^let SEALED = false;");
    private static final Pattern WN_NAME_RE = Pattern.compile("^v\\d+\\.\\d+\\.\\d+(?:\\.\\d+)?(?:-[0-9A-Za-z.+-]+)?\\.(zh|en)\\.md$");

    private HotPatch() {}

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

        Floor(long apkCode, long seq, String version) {
            this.apkCode = apkCode;
            this.seq = seq;
            this.version = version == null ? "" : version;
        }
    }

    /** 用内置 Ed25519 公钥校验签名（标准库 Base64，兼容 Android API 26+ 与桌面 JVM 单测） */
    static boolean verifySignature(byte[] msg, String sigB64) {
        return verifySignatureWithKey(msg, sigB64, Ed25519.INDEX_PUBKEY_B64);
    }

    static boolean verifySignatureWithKey(byte[] msg, String sigB64, String pubB64) {
        if (msg == null || msg.length == 0 || msg.length > MAX_META_BYTES || sigB64 == null || pubB64 == null) return false;
        try {
            byte[] sig = Base64.getMimeDecoder().decode(sigB64.trim().getBytes(StandardCharsets.US_ASCII));
            byte[] pub = Base64.getMimeDecoder().decode(pubB64.trim().getBytes(StandardCharsets.US_ASCII));
            return Ed25519.verify(pub, msg, sig);
        } catch (Exception e) {
            return false;
        }
    }

    /**
     * 解析并校验签名后的热更清单。不依赖 org.json（桌面 JVM 的 android.jar 为空桩），全链路可在宿主单测实跑。
     * @param expectedRelease 线上检查时传入该 Release 的实际 tag_name（防跨 tag 搬运重放）；本地已落盘复核传 null
     * @param forNewInstall   true = 准备下载/新装（要求严格大于已见水位）；false = 启动/运行期核验已装热更（允许等于当前水位）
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
            boolean forNewInstall) throws IOException {
        if (!verifySignatureWithKey(metaBytes, sigB64, pubB64)) {
            throw new IOException("热更新清单签名校验失败");
        }
        String json = new String(metaBytes, StandardCharsets.UTF_8);
        String kind = jsonStr(json, "kind");
        Long schema = jsonLong(json, "schema");
        if (!"cccodroid-hotpatch".equals(kind) || schema == null || schema.longValue() != 1L) {
            throw new IOException("热更新清单格式或协议版本不受支持");
        }
        String target = jsonStr(json, "target");
        if (pkgName == null || pkgName.isEmpty() || !pkgName.equals(target)) {
            throw new IOException("热更新包目标包名不匹配：" + target);
        }
        String version = jsonStr(json, "version");
        if (version == null || !VER_RE.matcher(version).matches()) {
            throw new IOException("热更新版本号不合法");
        }
        String release = jsonStr(json, "release");
        if (release == null || (!release.equals("hotpatch-v" + version) && !release.equals("v" + version))) {
            throw new IOException("热更新 release 标签与版本号不一致");
        }
        if (expectedRelease != null && !expectedRelease.isEmpty() && !expectedRelease.equals(release)) {
            throw new IOException("热更新清单与所在发布标签不符");
        }
        Long seq = jsonLong(json, "seq");
        Long minApk = jsonLong(json, "minApkCode");
        Long maxApk = jsonLong(json, "maxApkCode");
        if (seq == null || seq.longValue() <= 0 || minApk == null || maxApk == null
                || minApk.longValue() <= 0 || maxApk.longValue() < minApk.longValue()) {
            throw new IOException("热更新序号或兼容基线字段无效");
        }
        if (apkCode < minApk.longValue() || apkCode > maxApk.longValue()) {
            throw new IOException("热更新与当前 APK 基座版本不兼容（apkCode=" + apkCode + "，要求 " + minApk + ".." + maxApk + "）");
        }
        if (apkVersionName == null || apkVersionName.isEmpty() || Updater.cmpVer(version, apkVersionName) <= 0) {
            throw new IOException("热更新版本（" + version + "）不高于当前 APK 基座版本（" + apkVersionName + "）");
        }
        if (floor != null && floor.apkCode == apkCode) {
            int cmp = floor.version.isEmpty() ? 1 : Updater.cmpVer(version, floor.version);
            if (forNewInstall) {
                if (seq.longValue() <= floor.seq || (!floor.version.isEmpty() && cmp <= 0)) {
                    throw new IOException("拒绝降级或重放旧热更新（seq=" + seq + "，已装水位=" + floor.seq + "）");
                }
            } else {
                if (seq.longValue() < floor.seq || (!floor.version.isEmpty() && cmp < 0)) {
                    throw new IOException("检测到热更新回滚（seq=" + seq + " < 水位 " + floor.seq + "）");
                }
            }
        }
        String tag = jsonStr(json, "tag");
        String filesSha = jsonStr(json, "filesSha256");
        if (tag == null || !TAG_RE.matcher(tag).matches() || filesSha == null || !SHA_RE.matcher(filesSha).matches()) {
            throw new IOException("热更新 TAG 或 FILES 校验值格式无效");
        }
        String archiveObj = jsonObjSlice(json, "archive");
        if (archiveObj == null) throw new IOException("热更新清单缺少 archive 段");
        String archFile = jsonStr(archiveObj, "file");
        Long archBytes = jsonLong(archiveObj, "bytes");
        String archSha = jsonStr(archiveObj, "sha256");
        if (!ARCHIVE_ASSET.equals(archFile) || archBytes == null || archBytes.longValue() <= 0
                || archBytes.longValue() > MAX_ARCHIVE_BYTES || archSha == null || !SHA_RE.matcher(archSha).matches()) {
            throw new IOException("热更新压缩包元数据无效");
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
                if (UNSEALED_RE.matcher(ed).find()) bad.add("gw/edition.mjs (unsealed)");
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

    /** 原子校验并安装热更包（支持注入公钥与 TarFs 以便宿主 JVM 跑完整回归） */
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
        Meta meta = verifyMeta(metaBytes, sigB64, pubB64, pkgName, apkCode, apkVersionName, null, floor, forNewInstall);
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

        try {
            stageApp.mkdirs();
            stageStore.mkdirs();
            // 1) 先把归档拷入受控暂存区并重核一次 sha256，彻底消除外部文件解包期 TOCTOU
            File stagedBundle = new File(stageStore, LOCAL_BUNDLE);
            copyRegular(archiveFile, stagedBundle);
            if (stagedBundle.length() != meta.archiveBytes || !meta.archiveSha.equals(sha256(stagedBundle))) {
                throw new IOException("热更新包在复制后校验不一致");
            }
            // 2) 解出 app/ 到 stageApp，归档解包期即禁止软链/硬链条目，设可执行位，并在换名前完成整树 FILES + 封口位严核
            Installer.TarFs safeFs = strictRegularTarFs(tarFs);
            try (InputStream in = new GZIPInputStream(new BufferedInputStream(new FileInputStream(stagedBundle)))) {
                Installer.untar(in, stageApp, "app/", safeFs);
            }
            for (String d : new String[] { "scripts", "bin", "pre", "lib" }) {
                File[] fs = new File(stageApp, d).listFiles();
                if (fs != null) for (File f : fs) f.setExecutable(true, true);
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

            // 4) 双目录原子切换：先切 hotpatch 元数据仓，再切 files/app；若切 app 失败则连同元数据仓一起回滚
            boolean hadStore = storeDir.exists();
            if (hadStore && !storeDir.renameTo(oldStore)) {
                deleteTreeQuiet(storeDir);
                hadStore = false;
            }
            if (!stageStore.renameTo(storeDir)) {
                if (hadStore) oldStore.renameTo(storeDir);
                throw new IOException("切换 hotpatch 目录失败");
            }
            boolean hadApp = appDir.exists();
            if (hadApp && !appDir.renameTo(oldApp)) {
                deleteTreeQuiet(appDir);
                hadApp = false;
            }
            if (!stageApp.renameTo(appDir)) {
                if (hadApp) oldApp.renameTo(appDir);
                deleteTreeQuiet(storeDir);
                if (hadStore) oldStore.renameTo(storeDir);
                throw new IOException("切换 files/app 目录失败");
            }
            if (hadApp) deleteTreeQuiet(oldApp);
            if (hadStore) deleteTreeQuiet(oldStore);
            return meta;
        } catch (Exception e) {
            deleteTreeQuiet(stageApp);
            deleteTreeQuiet(stageStore);
            throw e;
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

    private static void sanitizeWhatsNewDir(File wnDir) throws IOException {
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

    /** Android 运行时入口：校验并安装新热更包，成功后推进防回滚水位线 */
    static Meta install(Context c, Env env, File archiveFile, byte[] metaBytes, String sigB64) throws Exception {
        PackageInfo pi = c.getPackageManager().getPackageInfo(c.getPackageName(), 0);
        long apkCode = pkgCode(pi);
        String prevVer = activeVersion(c, env.files);
        Floor floor = readFloor(c, apkCode);
        Meta meta = installBundle(env.files, env.app, archiveFile, metaBytes, sigB64, Ed25519.INDEX_PUBKEY_B64,
            c.getPackageName(), apkCode, pi.versionName, GwRuntime.sealed(c), floor, true, Installer.OS_FS);
        writeFloor(c, apkCode, meta.seq, meta.version);
        AppFiles.noteUpdated((prevVer == null || prevVer.isEmpty() ? pi.versionName : prevVer) + "->" + meta.version);
        AppFiles.markSeen(c);
        return meta;
    }

    /** 用已落盘的 bundle.tar.gz 自愈还原被篡改的 files/app（签名与归档哈希先重核） */
    static boolean restoreStored(Context c, Env env) {
        try {
            PackageInfo pi = c.getPackageManager().getPackageInfo(c.getPackageName(), 0);
            long apkCode = pkgCode(pi);
            File store = new File(env.files, STORE_DIR);
            File mf = new File(store, LOCAL_META), sf = new File(store, LOCAL_SIG), bf = new File(store, LOCAL_BUNDLE);
            if (!isRegularFile(mf) || !isRegularFile(sf) || !isRegularFile(bf)) return false;
            byte[] mb = Files.readAllBytes(mf.toPath());
            String sig = new String(Files.readAllBytes(sf.toPath()), StandardCharsets.UTF_8);
            // 先拷一份临时包再调 installBundle（installBundle 会替换整个 hotpatch 目录）
            File tmp = new File(env.files, ".hotpatch-heal-" + System.nanoTime() + ".tar.gz");
            try {
                copyRegular(bf, tmp);
                installBundle(env.files, env.app, tmp, mb, sig, Ed25519.INDEX_PUBKEY_B64,
                    c.getPackageName(), apkCode, pi.versionName, GwRuntime.sealed(c), readFloor(c, apkCode), false, Installer.OS_FS);
                return true;
            } finally {
                tmp.delete();
            }
        } catch (Exception e) {
            return false;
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

    /**
     * 判断盘上残留的 hotpatch 是否为「刚被新版基础 APK 正常超越退役」的合法官方热更：
     * 必须同时满足 Ed25519 验签通过、包名一致、当前 APK 已高于该热更的兼容上限或版本号，且盘上 files/app 与该热更 FILES 逐字节吻合，
     * 既避免跨 24 小时后打开新版 APK 误报假篡改，又杜绝借旧热更清单掩盖真实文件篡改。
     */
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
        if (!isRegularFile(mf) || !isRegularFile(sf) || mf.length() > MAX_META_BYTES || sf.length() > 4096) return null;
        try {
            byte[] mb = Files.readAllBytes(mf.toPath());
            String sig = new String(Files.readAllBytes(sf.toPath()), StandardCharsets.UTF_8);
            if (!verifySignatureWithKey(mb, sig, pubB64)) return null;
            String json = new String(mb, StandardCharsets.UTF_8);
            if (!"cccodroid-hotpatch".equals(jsonStr(json, "kind"))) return null;
            String target = jsonStr(json, "target");
            String version = jsonStr(json, "version");
            Long minApk = jsonLong(json, "minApkCode");
            Long maxApk = jsonLong(json, "maxApkCode");
            Long seq = jsonLong(json, "seq");
            String tag = jsonStr(json, "tag");
            String filesSha = jsonStr(json, "filesSha256");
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
        if (!isRegularFile(mf) || !isRegularFile(sf) || mf.length() > MAX_META_BYTES || sf.length() > 4096) return null;
        try {
            byte[] mb = Files.readAllBytes(mf.toPath());
            String sig = new String(Files.readAllBytes(sf.toPath()), StandardCharsets.UTF_8);
            return verifyMeta(mb, sig, pubB64, pkgName, apkCode, apkVersionName, null, floor, false);
        } catch (Exception e) {
            return null;
        }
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

    /** 清理已退役或损坏的 hotpatch 目录 */
    static void clear(File filesDir) {
        if (filesDir == null) return;
        deleteTreeQuiet(new File(filesDir, STORE_DIR));
        cleanStages(filesDir, STORE_DIR);
        cleanStages(filesDir, "app");
    }

    /** 热更附带的更新说明目录（files/hotpatch/whatsnew），仅在热更合法激活时返回 */
    static File activeWhatsNewDir(Context c, File filesDir) {
        if (activeMeta(c, filesDir) == null) return null;
        File d = new File(new File(filesDir, STORE_DIR), "whatsnew");
        return isRegularDir(d) ? d : null;
    }

    static Floor readFloor(Context c, long currentApkCode) {
        SharedPreferences sp = c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        long savedApk = sp.getLong("apkCode", -1L);
        if (savedApk != currentApkCode) return new Floor(currentApkCode, 0L, "");
        return new Floor(savedApk, sp.getLong("seq", 0L), sp.getString("ver", ""));
    }

    static void writeFloor(Context c, long apkCode, long seq, String version) {
        SharedPreferences sp = c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        long curApk = sp.getLong("apkCode", -1L);
        long curSeq = curApk == apkCode ? sp.getLong("seq", 0L) : 0L;
        String curVer = curApk == apkCode ? sp.getString("ver", "") : "";
        long nextSeq = Math.max(curSeq, seq);
        String nextVer = curVer.isEmpty() || Updater.cmpVer(version, curVer) >= 0 ? version : curVer;
        sp.edit().putLong("apkCode", apkCode).putLong("seq", nextSeq).putString("ver", nextVer).commit();
    }

    static long pkgCode(PackageInfo p) {
        return Build.VERSION.SDK_INT >= 28 ? p.getLongVersionCode() : p.versionCode;
    }

    // ── 轻量严格 JSON 字段提取（顶层键匹配，无 org.json 依赖，便于桌面 JVM 测试） ──
    private static int topKeyAfterColon(String s, String key) {
        int depth = 0, i = 0, n = s.length();
        String target = "\"" + key + "\"";
        while (i < n) {
            char c = s.charAt(i);
            if (c == '"') {
                int start = i;
                i++;
                while (i < n) {
                    char ch = s.charAt(i);
                    if (ch == '\\') { i += 2; continue; }
                    if (ch == '"') break;
                    i++;
                }
                if (i >= n) return -1;
                int end = i + 1;
                if (depth == 1 && s.regionMatches(start, target, 0, target.length()) && (end - start) == target.length()) {
                    int k = end;
                    while (k < n && Character.isWhitespace(s.charAt(k))) k++;
                    if (k < n && s.charAt(k) == ':') {
                        k++;
                        while (k < n && Character.isWhitespace(s.charAt(k))) k++;
                        return k;
                    }
                }
                i = end;
                continue;
            }
            if (c == '{' || c == '[') depth++;
            else if (c == '}' || c == ']') depth--;
            i++;
        }
        return -1;
    }

    static String jsonStr(String s, String key) {
        int p = topKeyAfterColon(s, key);
        if (p < 0 || p >= s.length() || s.charAt(p) != '"') return null;
        StringBuilder sb = new StringBuilder();
        for (int i = p + 1; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == '\\') {
                if (++i >= s.length()) return null;
                char esc = s.charAt(i);
                switch (esc) {
                    case '"': case '\\': case '/': sb.append(esc); break;
                    case 'n': sb.append('\n'); break;
                    case 'r': sb.append('\r'); break;
                    case 't': sb.append('\t'); break;
                    default: return null;
                }
            } else if (c == '"') {
                return sb.toString();
            } else {
                sb.append(c);
            }
        }
        return null;
    }

    static Long jsonLong(String s, String key) {
        int p = topKeyAfterColon(s, key);
        if (p < 0 || p >= s.length()) return null;
        int e = p;
        if (s.charAt(e) == '-') e++;
        int digits = 0;
        while (e < s.length() && s.charAt(e) >= '0' && s.charAt(e) <= '9') { e++; digits++; }
        if (digits == 0) return null;
        if (e < s.length() && (s.charAt(e) == '.' || s.charAt(e) == 'e' || s.charAt(e) == 'E')) return null;
        try { return Long.valueOf(Long.parseLong(s.substring(p, e))); }
        catch (NumberFormatException ex) { return null; }
    }

    static String jsonObjSlice(String s, String key) {
        int p = topKeyAfterColon(s, key);
        if (p < 0 || p >= s.length() || s.charAt(p) != '{') return null;
        int depth = 0;
        for (int i = p; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == '"') {
                i++;
                while (i < s.length()) {
                    if (s.charAt(i) == '\\') { i += 2; continue; }
                    if (s.charAt(i) == '"') break;
                    i++;
                }
            } else if (c == '{') {
                depth++;
            } else if (c == '}') {
                if (--depth == 0) return s.substring(p, i + 1);
            }
        }
        return null;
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
