package cc.codroid;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.PrivateKey;
import java.security.Signature;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.atomic.AtomicReference;
import java.util.zip.GZIPOutputStream;

/**
 * 热更新（HotPatch）宿主侧可靠性、事务恢复与调度判定回归单测（桌面 JVM 直跑）：
 *   1. 真实 Ed25519 签名校验、原子替换、whatsnew 提取与非规范文件过滤；
 *   2. 严格全量 JSON 解析（拦截重复键、尾随杂质、半截数字，支持合法 Unicode 转义）；
 *   3. IncompatibleException 与格式/签名异常分级、同摘要回退修复重装 vs 异摘要重放拦截；
 *   4. 双线程并发安装锁串行化（AppFiles.class）、换名失败无损保留旧目录与中断事务恢复（recoverInterrupted）；
 *   5. 正式版 edition 开关锁定、未登记文件与软链解包/落盘拦截、基座 APK 升级退役识别；
 *   6. Updater 三态探忙（网关存活但超时判 UNKNOWN）、28/36 方案切换基座匹配、ready 候选防覆盖与跨语言 cmpVer 对齐。
 */
public final class HotPatchTest {
    private static int checks = 0;

    private static void ok(String name, boolean cond) {
        if (!cond) throw new AssertionError("FAIL: " + name);
        checks++;
    }

    private static Throwable mustThrow(String name, ThrowingRunnable fn, String expectSubstr) {
        try {
            fn.run();
        } catch (Throwable t) {
            String msg = t.getMessage() == null ? "" : t.getMessage();
            if (expectSubstr != null && !msg.contains(expectSubstr)) {
                throw new AssertionError("FAIL: " + name + " (expected '" + expectSubstr + "', got '" + msg + "')", t);
            }
            checks++;
            return t;
        }
        throw new AssertionError("FAIL: " + name + " (did not throw)");
    }

    private interface ThrowingRunnable {
        void run() throws Exception;
    }

    private static String signEd25519(PrivateKey priv, byte[] msg) throws Exception {
        Signature s = Signature.getInstance("Ed25519");
        s.initSign(priv);
        s.update(msg);
        return Base64.getEncoder().encodeToString(s.sign());
    }

    private static Map<String, String> baseAppFiles(boolean sealed, String marker) {
        Map<String, String> m = new LinkedHashMap<>();
        m.put("boot.mjs", "// boot " + marker + "\n");
        m.put("server.mjs", "// server " + marker + "\n");
        m.put("TOOLS.md", "# tools\n");
        m.put("gw/edition.mjs", (sealed ? "let SEALED = true;\n" : "let SEALED = false;\n") + "export const sealed = () => SEALED;\n");
        m.put("gw/index.mjs", "export const v = '" + marker + "';\n");
        m.put("gw/caps.mjs", "export const caps = true;\n");
        m.put("gw/appfiles.mjs", "export const check = true;\n");
        m.put("web/index.html", "<!doctype html><title>" + marker + "</title>\n");
        m.put("web/app.js", "console.log('" + marker + "');\n");
        m.put("bin/claude", "#!/bin/sh\nexit 0\n");
        m.put("scripts/init.sh", "#!/bin/sh\necho ok\n");
        m.put("lib/execpath.cjs", "module.exports = 1;\n");
        return m;
    }

    private static final class BuiltBundle {
        final File archive;
        final byte[] metaBytes;
        final String sigB64;
        final String tag;
        final String filesSha;

        BuiltBundle(File archive, byte[] metaBytes, String sigB64, String tag, String filesSha) {
            this.archive = archive;
            this.metaBytes = metaBytes;
            this.sigB64 = sigB64;
            this.tag = tag;
            this.filesSha = filesSha;
        }
    }

    private static void writeOctal(byte[] h, int off, int len, long val) {
        String s = Long.toOctalString(Math.max(0, val));
        while (s.length() < len - 1) s = "0" + s;
        byte[] b = s.getBytes(StandardCharsets.US_ASCII);
        System.arraycopy(b, 0, h, off, len - 1);
        h[off + len - 1] = 0;
    }

    private static void putTarEntry(ByteArrayOutputStream tar, String name, byte[] body, char type, String linkTarget, int mode) throws IOException {
        byte[] h = new byte[512];
        byte[] nb = name.getBytes(StandardCharsets.UTF_8);
        System.arraycopy(nb, 0, h, 0, Math.min(100, nb.length));
        writeOctal(h, 100, 8, mode);
        writeOctal(h, 108, 8, 0);
        writeOctal(h, 116, 8, 0);
        writeOctal(h, 124, 12, body == null ? 0 : body.length);
        writeOctal(h, 136, 12, 1700000000L);
        Arrays.fill(h, 148, 156, (byte) ' ');
        h[156] = (byte) type;
        if (linkTarget != null) {
            byte[] lb = linkTarget.getBytes(StandardCharsets.UTF_8);
            System.arraycopy(lb, 0, h, 157, Math.min(100, lb.length));
        }
        System.arraycopy("ustar\0".getBytes(StandardCharsets.US_ASCII), 0, h, 257, 6);
        System.arraycopy("00".getBytes(StandardCharsets.US_ASCII), 0, h, 263, 2);
        int sum = 0;
        for (int i = 0; i < 512; i++) sum += (h[i] & 0xff);
        String chk = Integer.toOctalString(sum);
        while (chk.length() < 6) chk = "0" + chk;
        System.arraycopy(chk.getBytes(StandardCharsets.US_ASCII), 0, h, 148, 6);
        h[154] = 0;
        h[155] = ' ';
        tar.write(h);
        if (body != null && body.length > 0) {
            tar.write(body);
            int rem = body.length % 512;
            if (rem != 0) tar.write(new byte[512 - rem]);
        }
    }

    private static BuiltBundle makeBundle(
            File outArchive,
            PrivateKey priv,
            String target,
            String release,
            String version,
            long seq,
            long minApk,
            long maxApk,
            Map<String, String> appFiles,
            Map<String, String> extraUnlistedAppFiles,
            String injectSymlinkRel,
            Map<String, String> whatsNewFiles) throws Exception {
        String tag = HotPatch.sha256((version + ":" + seq + ":" + appFiles.get("server.mjs")).getBytes(StandardCharsets.UTF_8)).substring(0, 12);
        Map<String, byte[]> all = new LinkedHashMap<>();
        for (Map.Entry<String, String> e : appFiles.entrySet()) {
            all.put(e.getKey(), e.getValue().getBytes(StandardCharsets.UTF_8));
        }
        all.put("TAG", (tag + "\n").getBytes(StandardCharsets.UTF_8));

        List<String> keys = new ArrayList<>(all.keySet());
        Collections.sort(keys);
        StringBuilder filesSb = new StringBuilder();
        for (String k : keys) {
            filesSb.append(HotPatch.sha256(all.get(k))).append(' ').append(k).append('\n');
        }
        byte[] filesBytes = filesSb.toString().getBytes(StandardCharsets.UTF_8);
        String filesSha = HotPatch.sha256(filesBytes);
        all.put("FILES", filesBytes);

        if (extraUnlistedAppFiles != null) {
            for (Map.Entry<String, String> e : extraUnlistedAppFiles.entrySet()) {
                all.put(e.getKey(), e.getValue().getBytes(StandardCharsets.UTF_8));
            }
        }

        ByteArrayOutputStream tar = new ByteArrayOutputStream();
        for (Map.Entry<String, byte[]> e : all.entrySet()) {
            int mode = (e.getKey().startsWith("bin/") || e.getKey().startsWith("scripts/")) ? 0755 : 0644;
            putTarEntry(tar, "app/" + e.getKey(), e.getValue(), '0', null, mode);
        }
        if (injectSymlinkRel != null) {
            putTarEntry(tar, "app/" + injectSymlinkRel, null, '2', "../outside-ref", 0777);
        }
        if (whatsNewFiles != null) {
            for (Map.Entry<String, String> e : whatsNewFiles.entrySet()) {
                putTarEntry(tar, "whatsnew/" + e.getKey(), e.getValue().getBytes(StandardCharsets.UTF_8), '0', null, 0644);
            }
        }
        tar.write(new byte[1024]);

        outArchive.getParentFile().mkdirs();
        try (FileOutputStream fos = new FileOutputStream(outArchive);
             GZIPOutputStream gz = new GZIPOutputStream(fos)) {
            gz.write(tar.toByteArray());
        }
        String archSha = HotPatch.sha256(outArchive);
        long archBytes = outArchive.length();

        String json = "{\n"
            + "  \"kind\": \"cccodroid-hotpatch\",\n"
            + "  \"schema\": 1,\n"
            + "  \"target\": \"" + target + "\",\n"
            + "  \"release\": \"" + release + "\",\n"
            + "  \"version\": \"" + version + "\",\n"
            + "  \"seq\": " + seq + ",\n"
            + "  \"minApkCode\": " + minApk + ",\n"
            + "  \"maxApkCode\": " + maxApk + ",\n"
            + "  \"tag\": \"" + tag + "\",\n"
            + "  \"filesSha256\": \"" + filesSha + "\",\n"
            + "  \"archive\": {\n"
            + "    \"file\": \"cccodroid-hotpatch.tar.gz\",\n"
            + "    \"bytes\": " + archBytes + ",\n"
            + "    \"sha256\": \"" + archSha + "\"\n"
            + "  }\n"
            + "}\n";
        byte[] metaBytes = json.getBytes(StandardCharsets.UTF_8);
        String sigB64 = signEd25519(priv, metaBytes);
        return new BuiltBundle(outArchive, metaBytes, sigB64, tag, filesSha);
    }

    public static void main(String[] args) throws Exception {
        File tmp = Files.createTempDirectory("cccodroid-hotpatch-test").toFile();
        try {
            KeyPairGenerator kpg = KeyPairGenerator.getInstance("Ed25519");
            KeyPair kp = kpg.generateKeyPair();
            byte[] spki = kp.getPublic().getEncoded();
            ok("Ed25519 SPKI 长度 44", spki.length == 44);
            String pubB64 = Base64.getEncoder().encodeToString(Arrays.copyOfRange(spki, 12, 44));
            KeyPair wrongKp = kpg.generateKeyPair();

            File filesDir = new File(tmp, "files");
            File appDir = new File(filesDir, "app");
            File pkgDir = new File(tmp, "pkgs");

            // ── 1. 合法签名热更新原子安装 + whatsnew 白名单清洗 + 可执行位 ──
            Map<String, String> wn = new LinkedHashMap<>();
            wn.put("v0.8.7.1.zh.md", "### 修复\n- 热更新机制落地\n");
            wn.put("v0.8.7.1.en.md", "### Fixed\n- Hot update support\n");
            wn.put("draft-notes.txt", "ignored non-matching file\n");
            BuiltBundle b1 = makeBundle(new File(pkgDir, "hp1.tar.gz"), kp.getPrivate(),
                "cc.codroid", "hotpatch-v0.8.7.1", "0.8.7.1", 1L, 158L, 158L,
                baseAppFiles(true, "v0.8.7.1"), null, null, wn);

            ok("GZIP 魔数与就绪校验通过", Updater.isReadyHotpatch(b1.archive, b1.archive.length(), HotPatch.sha256(b1.archive)));
            ok("GZIP 就绪校验拒绝错误长度", !Updater.isReadyHotpatch(b1.archive, b1.archive.length() + 1, HotPatch.sha256(b1.archive)));

            HotPatch.Meta m1 = HotPatch.installBundle(filesDir, appDir, b1.archive, b1.metaBytes, b1.sigB64,
                pubB64, "cc.codroid", 158L, "0.8.7", true, new HotPatch.Floor(158L, 0L, ""), true, null);
            ok("安装成功返回版本 0.8.7.1", "0.8.7.1".equals(m1.version) && m1.seq == 1L);
            ok("落盘整树校验零差异", HotPatch.verifyTree(appDir, m1.filesSha, m1.tag, true).isEmpty());
            ok("bin/claude 具备可执行位", new File(appDir, "bin/claude").canExecute());
            ok("合法 whatsnew 保留", new File(filesDir, "hotpatch/whatsnew/v0.8.7.1.zh.md").isFile());
            ok("非命名规范 whatsnew 文件被剔除", !new File(filesDir, "hotpatch/whatsnew/draft-notes.txt").exists());
            HotPatch.Floor floor1 = new HotPatch.Floor(158L, 1L, "0.8.7.1", m1.filesSha);
            HotPatch.Meta active = HotPatch.activeMetaForHost(filesDir, pubB64, "cc.codroid", 158L, "0.8.7", floor1);
            ok("activeMetaForHost 认出已装热更", active != null && "0.8.7.1".equals(active.version));

            // ── 2. 签名错误、JSON 篡改、错钥匙、跨包名、跨 tag 搬运与异常分级 ──
            BuiltBundle wrongKeyBundle = makeBundle(new File(pkgDir, "wrongkey.tar.gz"), wrongKp.getPrivate(),
                "cc.codroid", "hotpatch-v0.8.7.2", "0.8.7.2", 2L, 158L, 158L,
                baseAppFiles(true, "wrongkey"), null, null, null);
            Throwable sigErr = mustThrow("非官方私钥签名拒绝", () -> HotPatch.verifyMeta(
                wrongKeyBundle.metaBytes, wrongKeyBundle.sigB64, pubB64, "cc.codroid", 158L, "0.8.7", "hotpatch-v0.8.7.2", null, true), "签名校验失败");
            ok("签名错误不归类为 IncompatibleException", !(sigErr instanceof HotPatch.IncompatibleException));

            byte[] tamperedMeta = new String(b1.metaBytes, StandardCharsets.UTF_8).replace("0.8.7.1", "0.8.7.9").getBytes(StandardCharsets.UTF_8);
            mustThrow("篡改已签清单拒绝", () -> HotPatch.verifyMeta(
                tamperedMeta, b1.sigB64, pubB64, "cc.codroid", 158L, "0.8.7", null, null, true), "签名校验失败");

            BuiltBundle devBundle = makeBundle(new File(pkgDir, "dev.tar.gz"), kp.getPrivate(),
                "cc.codrdev", "hotpatch-v0.8.7.2", "0.8.7.2", 2L, 158L, 158L,
                baseAppFiles(false, "dev"), null, null, null);
            Throwable targetErr = mustThrow("跨包名热更包拒绝", () -> HotPatch.verifyMeta(
                devBundle.metaBytes, devBundle.sigB64, pubB64, "cc.codroid", 158L, "0.8.7", "hotpatch-v0.8.7.2", null, true), "目标包名不匹配");
            ok("包名不匹配不归类为 IncompatibleException", !(targetErr instanceof HotPatch.IncompatibleException));

            mustThrow("跨发布标签搬运拒绝", () -> HotPatch.verifyMeta(
                b1.metaBytes, b1.sigB64, pubB64, "cc.codroid", 158L, "0.8.7", "hotpatch-v0.8.9", null, true), "所在发布标签不符");

            // ── 3. 严格全量 JSON 解析（P2-05）：重复字段、数字杂质、尾随垃圾与合法 Unicode 转义 ──
            String validJson = new String(b1.metaBytes, StandardCharsets.UTF_8);
            byte[] dupSeqBytes = validJson.replace("\"seq\": 1,", "\"seq\": 1,\n  \"seq\": 9,").getBytes(StandardCharsets.UTF_8);
            String dupSeqSig = signEd25519(kp.getPrivate(), dupSeqBytes);
            mustThrow("顶层重复字段拒绝", () -> HotPatch.verifyMeta(
                dupSeqBytes, dupSeqSig, pubB64, "cc.codroid", 158L, "0.8.7", null, null, true), "重复字段");

            byte[] floatSeqBytes = validJson.replace("\"seq\": 1,", "\"seq\": 1.5,").getBytes(StandardCharsets.UTF_8);
            String floatSeqSig = signEd25519(kp.getPrivate(), floatSeqBytes);
            mustThrow("浮点数替代整数拒绝", () -> HotPatch.verifyMeta(
                floatSeqBytes, floatSeqSig, pubB64, "cc.codroid", 158L, "0.8.7", null, null, true), "无效");

            byte[] trailingBytes = (validJson + "TRAILING").getBytes(StandardCharsets.UTF_8);
            String trailingSig = signEd25519(kp.getPrivate(), trailingBytes);
            mustThrow("根对象后尾随内容拒绝", () -> HotPatch.verifyMeta(
                trailingBytes, trailingSig, pubB64, "cc.codroid", 158L, "0.8.7", null, null, true), "多余内容");

            byte[] unicodePkgBytes = validJson.replace("\"cc.codroid\"", "\"cc.codr\\u006fid\"").getBytes(StandardCharsets.UTF_8);
            String unicodePkgSig = signEd25519(kp.getPrivate(), unicodePkgBytes);
            HotPatch.Meta unicodeMeta = HotPatch.verifyMeta(
                unicodePkgBytes, unicodePkgSig, pubB64, "cc.codroid", 158L, "0.8.7", null, null, true);
            ok("合法 RFC 8259 Unicode 转义正常解析", "cc.codroid".equals(unicodeMeta.target));

            // ── 4. APK 兼容区间（IncompatibleException）、水位线与回退基座后的同摘要修复（P2-01） ──
            Throwable lowApkErr = mustThrow("低于 minApkCode 抛 IncompatibleException", () -> HotPatch.verifyMeta(
                b1.metaBytes, b1.sigB64, pubB64, "cc.codroid", 157L, "0.8.6", null, null, true), "不兼容");
            ok("低于 minApkCode 属于 IncompatibleException", lowApkErr instanceof HotPatch.IncompatibleException);

            Throwable highApkErr = mustThrow("高于 maxApkCode 抛 IncompatibleException", () -> HotPatch.verifyMeta(
                b1.metaBytes, b1.sigB64, pubB64, "cc.codroid", 159L, "0.8.7", null, null, true), "不兼容");
            ok("高于 maxApkCode 属于 IncompatibleException", highApkErr instanceof HotPatch.IncompatibleException);

            // 热更仍激活在盘上时，重复安装同序号被拦截
            Throwable replayActiveErr = mustThrow("盘上已激活时拒绝重复新装同一热更", () -> HotPatch.installBundle(
                filesDir, appDir, b1.archive, b1.metaBytes, b1.sigB64,
                pubB64, "cc.codroid", 158L, "0.8.7", true, floor1, true, null), "拒绝降级或重放");
            ok("重复新装属于 IncompatibleException", replayActiveErr instanceof HotPatch.IncompatibleException);

            // 模拟留底包损坏导致热更被清除并回退基座 APK：同 seq + 同 version + 同 filesSha 允许修复重装，不同 filesSha 仍拒绝
            HotPatch.clear(filesDir);
            Files.write(new File(appDir, "FILES").toPath(), "base-apk-placeholder\n".getBytes(StandardCharsets.UTF_8));
            BuiltBundle forgedSameSeq = makeBundle(new File(pkgDir, "hp1-diff.tar.gz"), kp.getPrivate(),
                "cc.codroid", "hotpatch-v0.8.7.1", "0.8.7.1", 1L, 158L, 158L,
                baseAppFiles(true, "different-payload"), null, null, null);
            mustThrow("回退后同序号但不同 filesSha 仍拒绝", () -> HotPatch.installBundle(
                filesDir, appDir, forgedSameSeq.archive, forgedSameSeq.metaBytes, forgedSameSeq.sigB64,
                pubB64, "cc.codroid", 158L, "0.8.7", true, floor1, true, null), "拒绝降级或重放");

            HotPatch.Meta repaired = HotPatch.installBundle(filesDir, appDir, b1.archive, b1.metaBytes, b1.sigB64,
                pubB64, "cc.codroid", 158L, "0.8.7", true, floor1, true, null);
            ok("回退基座后完全相同的官方热更包允许修复重装", "0.8.7.1".equals(repaired.version) && HotPatch.verifyTree(appDir, m1.filesSha, m1.tag, true).isEmpty());

            // ── 5. 双线程并发安装串行化（P1-01 / P1-2）与中断事务恢复（P1-02 / P2-02） ──
            BuiltBundle b2 = makeBundle(new File(pkgDir, "hp2.tar.gz"), kp.getPrivate(),
                "cc.codroid", "hotpatch-v0.8.7.2", "0.8.7.2", 2L, 158L, 158L,
                baseAppFiles(true, "v0.8.7.2"), null, null, null);
            BuiltBundle b3 = makeBundle(new File(pkgDir, "hp3.tar.gz"), kp.getPrivate(),
                "cc.codroid", "hotpatch-v0.8.7.3", "0.8.7.3", 3L, 158L, 158L,
                baseAppFiles(true, "v0.8.7.3"), null, null, null);
            CountDownLatch startGate = new CountDownLatch(1);
            AtomicReference<Throwable> t2Err = new AtomicReference<>();
            AtomicReference<Throwable> t3Err = new AtomicReference<>();
            Thread t2 = new Thread(() -> {
                try {
                    startGate.await();
                    HotPatch.installBundle(filesDir, appDir, b2.archive, b2.metaBytes, b2.sigB64,
                        pubB64, "cc.codroid", 158L, "0.8.7", true, floor1, true, null);
                } catch (Throwable ex) { t2Err.set(ex); }
            });
            Thread t3 = new Thread(() -> {
                try {
                    startGate.await();
                    HotPatch.installBundle(filesDir, appDir, b3.archive, b3.metaBytes, b3.sigB64,
                        pubB64, "cc.codroid", 158L, "0.8.7", true, floor1, true, null);
                } catch (Throwable ex) { t3Err.set(ex); }
            });
            t2.start(); t3.start();
            startGate.countDown();
            t2.join(); t3.join();
            ok("并发安装无暂存互删异常", t2Err.get() == null && t3Err.get() == null);
            HotPatch.Meta afterRace = HotPatch.activeMetaForHost(filesDir, pubB64, "cc.codroid", 158L, "0.8.7", floor1);
            ok("并发安装后 store 与 app 目录完全一致无撕裂",
                afterRace != null && HotPatch.verifyTree(appDir, afterRace.filesSha, afterRace.tag, true).isEmpty());

            // 模拟两次换名之间进程异常退出（hotpatch 已换新，但 app 仍躺在 app.hpold-* 未完成切换）
            File storeDir = new File(filesDir, "hotpatch");
            File oldAppBackup = new File(filesDir, "app.hpold-999999");
            File orphanHeal = new File(filesDir, ".hotpatch-heal-999999.tar.gz");
            Files.write(orphanHeal.toPath(), "temp".getBytes(StandardCharsets.UTF_8));
            ok("构造中断现场：移走 app 至 hpold", appDir.renameTo(oldAppBackup) && !appDir.exists());
            HotPatch.recoverInterrupted(filesDir, appDir);
            ok("recoverInterrupted 自动扶正备份 app 目录并清理临时文件",
                appDir.isDirectory() && storeDir.isDirectory() && !orphanHeal.exists()
                && HotPatch.verifyTree(appDir, afterRace.filesSha, afterRace.tag, true).isEmpty());

            // ── 6. 正式版封口保护、未登记文件与软链拦截、基座升级退役 ──
            HotPatch.Floor curFloor = new HotPatch.Floor(158L, afterRace.seq, afterRace.version, afterRace.filesSha);
            BuiltBundle unsealedBundle = makeBundle(new File(pkgDir, "unsealed.tar.gz"), kp.getPrivate(),
                "cc.codroid", "hotpatch-v0.8.7.4", "0.8.7.4", 4L, 158L, 158L,
                baseAppFiles(false, "unsealed"), null, null, null);
            mustThrow("正式版拒绝解封 edition.mjs", () -> HotPatch.installBundle(
                filesDir, appDir, unsealedBundle.archive, unsealedBundle.metaBytes, unsealedBundle.sigB64,
                pubB64, "cc.codroid", 158L, "0.8.7", true, curFloor, true, null), "edition.mjs (unsealed)");
            ok("拦截失败后线上已装热更完好无损", HotPatch.verifyTree(appDir, afterRace.filesSha, afterRace.tag, true).isEmpty());

            Map<String, String> unlisted = new LinkedHashMap<>();
            unlisted.put("bin/unlisted-extra.sh", "#!/bin/sh\n");
            BuiltBundle extraFileBundle = makeBundle(new File(pkgDir, "extra.tar.gz"), kp.getPrivate(),
                "cc.codroid", "hotpatch-v0.8.7.5", "0.8.7.5", 5L, 158L, 158L,
                baseAppFiles(true, "extra"), unlisted, null, null);
            mustThrow("归档多出 FILES 未登记文件拒绝", () -> HotPatch.installBundle(
                filesDir, appDir, extraFileBundle.archive, extraFileBundle.metaBytes, extraFileBundle.sigB64,
                pubB64, "cc.codroid", 158L, "0.8.7", true, curFloor, true, null), "bin/unlisted-extra.sh");

            BuiltBundle symlinkBundle = makeBundle(new File(pkgDir, "symlink.tar.gz"), kp.getPrivate(),
                "cc.codroid", "hotpatch-v0.8.7.6", "0.8.7.6", 6L, 158L, 158L,
                baseAppFiles(true, "symlink"), null, "gw/sym-entry.mjs", null);
            mustThrow("归档含软链条目解包期即拒绝", () -> HotPatch.installBundle(
                filesDir, appDir, symlinkBundle.archive, symlinkBundle.metaBytes, symlinkBundle.sigB64,
                pubB64, "cc.codroid", 158L, "0.8.7", true, curFloor, true, null), "软链");

            HotPatch.Meta retired = HotPatch.retiredByApkUpgradeForHost(filesDir, appDir, pubB64, "cc.codroid", 159L, "0.8.8", true);
            ok("完好旧热更在新版基座 APK 下被识别为合法退役", retired != null && afterRace.version.equals(retired.version));
            Files.write(new File(appDir, "server.mjs").toPath(), "// modified\n".getBytes(StandardCharsets.UTF_8));
            HotPatch.Meta tamperedRetired = HotPatch.retiredByApkUpgradeForHost(filesDir, appDir, pubB64, "cc.codroid", 159L, "0.8.8", true);
            ok("盘上文件不一致时拒绝当正常退役跳过核对", tamperedRetired == null);

            // ── 6b. 留底包自愈还原（P1-A）、loader 模式免 X_OK 兼容（P2-I）与首次热更半途中断回滚 ──
            HotPatch.Meta healed1 = HotPatch.restoreStoredForHost(
                filesDir, appDir, pubB64, "cc.codroid", 158L, "0.8.7", true, false, curFloor, null);
            ok("P1-A: 单文件损坏后 restoreStoredForHost 直接从留底仓自愈成功（不误删归档）",
                healed1 != null && afterRace.version.equals(healed1.version)
                && HotPatch.verifyTree(appDir, afterRace.filesSha, afterRace.tag, true).isEmpty());
            HotPatch.Meta healed2 = HotPatch.restoreStoredForHost(
                filesDir, appDir, pubB64, "cc.codroid", 158L, "0.8.7", true, true, curFloor, null);
            ok("P1-A: 恢复出厂设置连续二次重铺同一留底仓仍完整无损",
                healed2 != null && afterRace.version.equals(healed2.version)
                && new File(filesDir, "hotpatch/bundle.tar.gz").isFile());

            File firstInterruptDir = new File(tmp, "first-interrupt");
            File firstApp = new File(firstInterruptDir, "app");
            firstApp.mkdirs();
            Files.write(new File(firstApp, "FILES").toPath(), "0000000000000000000000000000000000000000000000000000000000000000 TAG\n".getBytes(StandardCharsets.UTF_8));
            File firstStore = new File(firstInterruptDir, "hotpatch");
            firstStore.mkdirs();
            Files.write(new File(firstStore, "hotpatch.json").toPath(), b1.metaBytes);
            Files.write(new File(firstStore, "hotpatch.json.sig").toPath(), b1.sigB64.getBytes(StandardCharsets.UTF_8));
            Files.copy(b1.archive.toPath(), new File(firstStore, "bundle.tar.gz").toPath());
            Files.write(new File(firstInterruptDir, ".hotpatch-tx").toPath(), "123\n1\n0.8.7.1\n\n".getBytes(StandardCharsets.UTF_8));
            HotPatch.recoverInterrupted(firstInterruptDir, firstApp);
            ok("首次热更仅完成 store 换名即中断（无旧 store 备份但有 .hotpatch-tx）时撤回半途 store 保持一致",
                firstApp.isDirectory() && !firstStore.exists() && !new File(firstInterruptDir, ".hotpatch-tx").exists());

            // ── 7. Updater 调度实测：三态探忙、票据状态机防卡死（P1-B）、工具包互斥（P1-C）、网关退出追踪（P1-D）、预算截止（P2-D）与 cmpVer 对齐 ──
            Updater.ClaimExit postOkSwitched = Updater.decidePostInstallCompletion(false, true, "ok", "");
            ok("P1-B: 安装成功期间切换 28/36 方案后退出 installing 转 unknown 并触发重查",
                "unknown".equals(postOkSwitched.nextState) && postOkSwitched.clearCandidate
                && postOkSwitched.deleteClaimFile && postOkSwitched.triggerRecheck);
            Updater.ClaimExit postFailSwitched = Updater.decidePostInstallCompletion(false, false, "", "err");
            ok("P1-B: 安装失败期间切换 28/36 方案后退出 installing 转 unknown 并触发重查",
                "unknown".equals(postFailSwitched.nextState) && postFailSwitched.clearCandidate
                && postFailSwitched.deleteClaimFile && postFailSwitched.triggerRecheck);
            Updater.ClaimExit preMissingFile = Updater.decidePreInstallRelease(true, false, "ready", "missing");
            ok("P1-B: 等待空闲期间暂存文件消失后转 error 且清除候选，绝不残留 installing",
                "error".equals(preMissingFile.nextState) && preMissingFile.clearCandidate && !preMissingFile.triggerRecheck);
            Updater.ClaimExit preNormalReady = Updater.decidePreInstallRelease(true, true, "wait", "missing");
            ok("P1-B: 正常探忙避让退回 ready", "ready".equals(preNormalReady.nextState) && !preNormalReady.clearCandidate);
            Updater.ClaimExit postNormalOk = Updater.decidePostInstallCompletion(true, true, "done", "");
            ok("P1-B: 正常安装完成转 uptodate", "uptodate".equals(postNormalOk.nextState) && postNormalOk.clearCandidate);
            Updater.ClaimExit postNormalErr = Updater.decidePostInstallCompletion(true, false, "", "boom");
            ok("P1-B: 正常安装失败转 error", "error".equals(postNormalErr.nextState) && postNormalErr.clearCandidate);

            ok("P1-C: 热更持票安装期间拒绝进入 applyDevkit", !Updater.canEnterDevkitApply(true, "ready"));
            ok("P1-C: 工具包已在下载或安装中拒绝重入 applyDevkit",
                !Updater.canEnterDevkitApply(false, "installing") && !Updater.canEnterDevkitApply(false, "downloading"));
            ok("P1-C: 空闲且无热更持票时允许进入 applyDevkit", Updater.canEnterDevkitApply(false, "ready"));

            final java.util.concurrent.atomic.AtomicBoolean stubAlive = new java.util.concurrent.atomic.AtomicBoolean(true);
            final java.util.concurrent.atomic.AtomicBoolean stubForcibly = new java.util.concurrent.atomic.AtomicBoolean(false);
            Process stubbornProc = new Process() {
                @Override public java.io.OutputStream getOutputStream() { return new java.io.ByteArrayOutputStream(); }
                @Override public InputStream getInputStream() { return new ByteArrayInputStream(new byte[0]); }
                @Override public InputStream getErrorStream() { return new ByteArrayInputStream(new byte[0]); }
                @Override public int waitFor() { return stubAlive.get() ? 1 : 0; }
                @Override public boolean waitFor(long timeout, java.util.concurrent.TimeUnit unit) { return !stubAlive.get(); }
                @Override public int exitValue() {
                    if (stubAlive.get()) throw new IllegalThreadStateException("still running");
                    return 0;
                }
                @Override public void destroy() {}
                @Override public Process destroyForcibly() { stubForcibly.set(true); return this; }
                @Override public boolean isAlive() { return stubAlive.get(); }
            };
            GatewayService.LiveProcessTracker tracker = new GatewayService.LiveProcessTracker(new Object());
            mustThrow("P3-01: 启动取消时释放启动登记", () -> tracker.startTracked(() -> {
                ok("P3-01: 末次代次检查前已阻止目录切换", tracker.hasLiveProcess());
                throw new IOException("spawn cancelled");
            }), "spawn cancelled");
            ok("P3-01: 未创建进程时无陈旧登记", !tracker.hasLiveProcess());
            CountDownLatch starting = new CountDownLatch(1), finishStart = new CountDownLatch(1);
            AtomicReference<Throwable> startError = new AtomicReference<>();
            Thread starter = new Thread(() -> {
                try {
                    tracker.startTracked(() -> {
                        starting.countDown();
                        if (!finishStart.await(5, java.util.concurrent.TimeUnit.SECONDS)) throw new IOException("start timeout");
                        return stubbornProc;
                    });
                } catch (Throwable e) { startError.set(e); }
            });
            starter.start();
            try {
                ok("P3-01: start 阻塞时其他线程仍可立即判忙",
                    starting.await(5, java.util.concurrent.TimeUnit.SECONDS) && tracker.hasLiveProcess());
                mustThrow("P3-01: 重建时另一次启动失败", () -> tracker.startTracked(() -> {
                    throw new IOException("next failed");
                }), "next failed");
                ok("P3-01: 并发启动失败不会撤销前一个登记", tracker.hasLiveProcess());
            } finally { finishStart.countDown(); starter.join(6000L); }
            ok("P3-01: start 返回至发布间仍识别为存活",
                !starter.isAlive() && startError.get() == null && tracker.current() == null && tracker.hasLiveProcess());
            tracker.publishLocked(stubbornProc);
            ok("P1-D: 运行中网关进程识别为存活", tracker.hasLiveProcess());
            Process detached = tracker.detachForReap();
            ok("P1-D: killGateway 置空当前槽位后、收尾完成前仍识别为存活",
                detached == stubbornProc && tracker.current() == null && tracker.hasLiveProcess());
            tracker.terminateAndReap(detached, 5L, 5L);
            ok("P1-D: destroyForcibly 已发出但内核进程未退完时仍识别为存活（绝不抢切目录）",
                stubForcibly.get() && tracker.hasLiveProcess());
            stubAlive.set(false);
            ok("P1-D: 进程真正退出后自动清出 reaping 集合并回报无存活进程", !tracker.hasLiveProcess());

            // P1-01（三轮）：跨 GatewayService 实例销毁（self == null）与重建，进程级 GLOBAL_PROC_TRACKER 仍持续保活追踪
            final java.util.concurrent.atomic.AtomicBoolean crossServiceAlive = new java.util.concurrent.atomic.AtomicBoolean(true);
            Process crossServiceProc = new Process() {
                @Override public java.io.OutputStream getOutputStream() { return new java.io.ByteArrayOutputStream(); }
                @Override public InputStream getInputStream() { return new ByteArrayInputStream(new byte[0]); }
                @Override public InputStream getErrorStream() { return new ByteArrayInputStream(new byte[0]); }
                @Override public int waitFor() { return crossServiceAlive.get() ? 1 : 0; }
                @Override public boolean waitFor(long timeout, java.util.concurrent.TimeUnit unit) { return !crossServiceAlive.get(); }
                @Override public int exitValue() {
                    if (crossServiceAlive.get()) throw new IllegalThreadStateException("still running");
                    return 0;
                }
                @Override public void destroy() {}
                @Override public Process destroyForcibly() { return this; }
                @Override public boolean isAlive() { return crossServiceAlive.get(); }
            };
            GatewayService.GLOBAL_PROC_TRACKER.startTracked(() -> crossServiceProc);
            GatewayService.GLOBAL_PROC_TRACKER.handOffToReap(crossServiceProc);
            ok("P1-01: 服务销毁（self==null）且进程处于后台收尾态时 hasLiveGatewayProcess 仍为 true",
                GatewayService.hasLiveGatewayProcess());
            crossServiceAlive.set(false);
            ok("P1-01: 旧网关进程彻底退出后进程级 hasLiveGatewayProcess 归零",
                !GatewayService.hasLiveGatewayProcess());

            // P2-01 / P2-08 / P2-02（三轮）：下载入队代次失败收束、工具包停机终检与慢速分块响应硬截止
            Updater.ClaimExit dlStaleFail = Updater.decideDownloadFailure(true, false, "network reset");
            ok("P2-01: 旧方案下载失败时清空旧候选转 unknown 并触发新方案重查",
                "unknown".equals(dlStaleFail.nextState) && dlStaleFail.clearCandidate
                && dlStaleFail.deleteClaimFile && dlStaleFail.triggerRecheck);
            Updater.ClaimExit dlCurFail = Updater.decideDownloadFailure(true, true, "network reset");
            ok("P2-01: 当前方案下载失败正常转 error",
                "error".equals(dlCurFail.nextState) && !dlCurFail.triggerRecheck);

            ok("P1-03: 整包允许跨基座换方案，热更不能跨方案",
                Updater.matchesAppPlan(7, "36", 7, "36", "28", false)
                && !Updater.matchesAppPlan(7, "36", 7, "36", "28", true));
            ok("P1-03: 下载校验期间换方案或切回原方案均不提交旧待装记录",
                !Updater.matchesAppPlan(7, "28", 8, "36", "28", false)
                && !Updater.matchesAppPlan(7, "28", 9, "28", "28", false)
                && !Updater.matchesAppPlan(7, "28", 7, "36", "28", false));
            Updater.Item candidate = new Updater.Item("app", "app");
            candidate.candGen = 7;
            candidate.candFlavor = "28";
            candidate.file = new File("28.apk");
            candidate.sha = "old";
            Updater.ApkClaim staleApk = new Updater.ApkClaim(candidate);
            candidate.candGen = 8;
            candidate.candFlavor = "36";
            candidate.file = new File("36.apk");
            candidate.sha = "new";
            ok("P1-03: 安装前校验使用独立快照，旧方案或旧代次不得交接",
                staleApk.file.getName().equals("28.apk") && "old".equals(staleApk.sha)
                && !staleApk.tryHandOff(8, "36", -1) && !staleApk.tryHandOff(9, "28", 10)
                && !staleApk.tryHandOff(7, "36", 10));
            Updater.ApkClaim currentApk = new Updater.ApkClaim(candidate);
            ok("P1-03: 新方案复核通过且只能交接一次",
                currentApk.tryHandOff(8, "36", 12, 1000L) && !currentApk.tryHandOff(8, "36", 13, 1001L));

            ok("P1-03: 系统取消或失败回执只能释放对应会话",
                currentApk.acceptsResult(12) && !currentApk.acceptsResult(13) && !currentApk.acceptsResult(-1));
            ok("P1-03: 交接初期处于阻塞安装态，广播延迟超 15 秒后可兜底转入待用户确认态",
                currentApk.isBlockingInstall() && !currentApk.isAwaitingUser()
                && !currentApk.shouldFallbackToAwaitingUser(15_999L)
                && currentApk.shouldFallbackToAwaitingUser(16_000L));
            currentApk.markAwaitingUser();
            ok("P1-03: STATUS_PENDING_USER_ACTION 后解除阻塞锁死（允许未知来源返回重试/切方案/装工具包）且保留回执归属",
                currentApk.isAwaitingUser() && !currentApk.isBlockingInstall()
                && !currentApk.shouldFallbackToAwaitingUser(30_000L)
                && currentApk.acceptsResult(12));
            Updater.ApkClaim silentApk = new Updater.ApkClaim(candidate);
            ok("P1-03: 静默安装不会被其他系统回执释放且不可降级为待用户确认态",
                silentApk.tryHandOff(8, "36", -1, 1000L) && !silentApk.acceptsResult(-1) && !silentApk.acceptsResult(12)
                && !silentApk.shouldFallbackToAwaitingUser(50_000L));
            silentApk.markAwaitingUser();
            ok("P1-03: 静默 pm install 全程保持阻塞互斥",
                silentApk.isBlockingInstall() && !silentApk.isAwaitingUser());
            ok("P2-02: abandonAndConfirmGone 正常撤销返回 true",
                Updater.abandonAndConfirmGone(21, id -> {}, id -> true));
            ok("P2-02: abandonSession 抛异常且系统会话仍存活时必须返回 false 保留归属",
                !Updater.abandonAndConfirmGone(21, id -> { throw new SecurityException("install in progress"); }, id -> true));
            ok("P2-02: abandonSession 抛异常但复查系统会话已结束时返回 true 允许释放",
                Updater.abandonAndConfirmGone(21, id -> { throw new IllegalStateException("already gone"); }, id -> false));
            ok("P2-02: abandonSession 与复查均抛异常时保守返回 false 不盲放",
                !Updater.abandonAndConfirmGone(21, id -> { throw new RuntimeException("fail"); }, id -> { throw new RuntimeException("fail2"); }));
            ok("P1-03: 冷启仅恢复本应用已提交的自更新会话",
                Updater.canResumeApkSession(12, 12, "app", "app", "app", true)
                && !Updater.canResumeApkSession(12, 12, "app", "app", "app", false)
                && !Updater.canResumeApkSession(12, 13, "app", "app", "app", true)
                && !Updater.canResumeApkSession(-1, -1, "app", "app", "app", true)
                && !Updater.canResumeApkSession(12, 12, "app", "other", "app", true)
                && !Updater.canResumeApkSession(12, 12, "app", "app", "other", true));

            mustThrow("P2-08: 工具包停机等待结束后网关进程仍存活时严禁进入替换",
                () -> Updater.ensureGatewayStoppedForReplace(true, false, "busy"), "busy");
            mustThrow("P2-08: 工具包停机等待结束后网关端口仍响应时严禁进入替换",
                () -> Updater.ensureGatewayStoppedForReplace(false, true, "busy"), "busy");
            Updater.ensureGatewayStoppedForReplace(false, false, "busy");
            ok("P2-08: 网关进程与端口均已确认退出后放行工具包替换", true);

            InputStream fastDrip = new InputStream() {
                int sent = 0;
                @Override public int read() throws IOException {
                    if (sent >= 10) return -1;
                    sent++;
                    try { Thread.sleep(1L); } catch (InterruptedException e) { throw new IOException("interrupted", e); }
                    return 'a';
                }
            };
            byte[] fastGot = Installer.readStreamWithDeadline(fastDrip, null, null, 64, System.nanoTime() + 150_000_000L);
            ok("P2-02: 预算内分块流正常读完 10 字节", fastGot.length == 10);

            final java.util.concurrent.atomic.AtomicBoolean slowClosed = new java.util.concurrent.atomic.AtomicBoolean(false);
            InputStream slowDrip = new InputStream() {
                int sent = 0;
                @Override public int read() throws IOException {
                    if (slowClosed.get()) throw new IOException("stream closed");
                    if (sent >= 10) return -1;
                    sent++;
                    try { Thread.sleep(40L); } catch (InterruptedException e) { throw new IOException("interrupted", e); }
                    if (slowClosed.get()) throw new IOException("stream closed");
                    return 'b';
                }
                @Override public void close() {
                    slowClosed.set(true);
                }
            };
            long slowT0 = System.nanoTime();
            mustThrow("P2-02: 40ms/字节慢速分块流在 110ms 总预算下到点主动中断抛超时",
                () -> Installer.readStreamWithDeadline(slowDrip, null, null, 64, System.nanoTime() + 110_000_000L), "超时");
            long slowElapsedMs = (System.nanoTime() - slowT0) / 1_000_000L;
            ok("P2-02: 慢速分块流未耗尽全部 400ms 即提前打断（实测 " + slowElapsedMs + "ms）", slowElapsedMs < 260L);

            int shortBudget = Updater.hotpatchBudgetLeftMs(System.nanoTime() + 80_000_000L);
            ok("P2-D: 小清单剩余预算取消 500ms 下限保底", shortBudget >= 1 && shortBudget <= 85);
            mustThrow("P2-D: 截止时刻已过立即抛超时",
                () -> Updater.hotpatchBudgetLeftMs(System.nanoTime() - 1_000_000L), "超时");
            final URL dummyUrl = new URL("http://127.0.0.1:8765/api/status");
            Updater.GatewayConnOpener timeoutOpener = () -> new HttpURLConnection(dummyUrl) {
                @Override public void disconnect() {}
                @Override public boolean usingProxy() { return false; }
                @Override public void connect() throws IOException { throw new SocketTimeoutException("read timed out"); }
                @Override public int getResponseCode() throws IOException { throw new SocketTimeoutException("read timed out"); }
            };
            ok("双次超时但网关进程存活时判 GW_UNKNOWN（按忙避让，绝不误杀）",
                Updater.probeGatewayBusyState(true, true, timeoutOpener, () -> false) == Updater.GW_UNKNOWN);
            ok("双次超时且网关进程已退出、二次探活亦不通时判 GW_IDLE",
                Updater.probeGatewayBusyState(true, false, timeoutOpener, () -> false) == Updater.GW_IDLE);
            ok("首次超时但二次探活能通时判 GW_UNKNOWN",
                Updater.probeGatewayBusyState(true, false, timeoutOpener, () -> true) == Updater.GW_UNKNOWN);

            Updater.GatewayConnOpener terminalOnlyBusyOpener = () -> new HttpURLConnection(dummyUrl) {
                @Override public void disconnect() {}
                @Override public boolean usingProxy() { return false; }
                @Override public void connect() {}
                @Override public int getResponseCode() { return 200; }
                @Override public InputStream getInputStream() {
                    return new ByteArrayInputStream("{\"busy\":false,\"runtimeBusy\":true,\"queued\":0}".getBytes(StandardCharsets.UTF_8));
                }
            };
            ok("自动模式 includeTerminals=true 识别 runtimeBusy=true（终端/模块作业忙）",
                Updater.probeGatewayBusyState(true, true, terminalOnlyBusyOpener, () -> true) == Updater.GW_BUSY);
            ok("手动模式 includeTerminals=false 在仅开着终端时放行 GW_IDLE",
                Updater.probeGatewayBusyState(false, true, terminalOnlyBusyOpener, () -> true) == Updater.GW_IDLE);

            ok("28->36 换方案跳过纯热更标签", !Updater.shouldSelectSwapApk(true, true, "0.8.7.1", "0.8.7"));
            ok("28->36 换方案匹配同基座完整 APK（哪怕已热更到 0.8.7.1）", Updater.shouldSelectSwapApk(false, true, "0.8.7", "0.8.7"));
            ok("28->36 换方案匹配更高版本完整 APK", Updater.shouldSelectSwapApk(false, true, "0.8.8", "0.8.7"));
            ok("28->36 换方案拒绝低于当前基座的旧 APK", !Updater.shouldSelectSwapApk(false, true, "0.8.6", "0.8.7"));

            ok("冷启动 ready 热更遇离线保留", Updater.stagedAppKeepsOver(true, true, "28", "28", "28", "0.8.9", null));
            ok("冷启动 ready 热更遇旧列表保留", Updater.stagedAppKeepsOver(true, true, "28", "28", "28", "0.8.9", "0.8.8"));
            ok("冷启动 ready 热更遇更新版本让位", !Updater.stagedAppKeepsOver(true, true, "28", "28", "28", "0.8.9", "0.8.10"));
            ok("冷启动 ready 热更遇切换 36 方案作废", !Updater.stagedAppKeepsOver(true, true, "28", "36", "28", "0.8.9", "0.8.8"));

            // 与 scripts/hotpatch.mjs 共享的 cmpVer 跨语言一致性向量
            ok("cmpVer: 0.8.7.1 > 0.8.7", Updater.cmpVer("0.8.7.1", "0.8.7") > 0);
            ok("cmpVer: 0.8.8-rc.2 < 0.8.8-rc2", Updater.cmpVer("0.8.8-rc.2", "0.8.8-rc2") < 0);
            ok("cmpVer: 0.8.8-rc.1+2 == 0.8.8-rc.1+1", Updater.cmpVer("0.8.8-rc.1+2", "0.8.8-rc.1+1") == 0);
            ok("cmpVer: 0.8.8 > 0.8.8-rc.1", Updater.cmpVer("0.8.8", "0.8.8-rc.1") > 0);
            ok("cmpVer: 0.8.8-rc. > 0.8.8-rc（与 Node split 行为严格一致）", Updater.cmpVer("0.8.8-rc.", "0.8.8-rc") > 0);
            ok("cmpVer: 0.8.10 > 0.8.9", Updater.cmpVer("0.8.10", "0.8.9") > 0);

            // P2-09：三处版本语法严格统一（禁止 +build 元数据与预发布空段）
            ok("P2-09: Updater 标签识别接受标准热更与预发布版本",
                "0.8.9".equals(Updater.appTagVersion("v0.8.9"))
                && "0.8.7.1".equals(Updater.appTagVersion("hotpatch-v0.8.7.1"))
                && "0.8.9-rc.1".equals(Updater.appTagVersion("hotpatch-v0.8.9-rc.1")));
            ok("P2-09: Updater 标签识别统一拒绝 +build 元数据与末尾空段",
                Updater.appTagVersion("v0.8.9+build.1") == null
                && Updater.appTagVersion("hotpatch-v0.8.9-rc.1+build.1") == null
                && Updater.appTagVersion("hotpatch-v0.8.9-rc.") == null);

            System.out.println("✓ HotPatchTest 全部通过（" + checks + " 项安全、并发与生命周期断言）");
        } finally {
            deleteRec(tmp);
        }
    }

    private static void deleteRec(File f) {
        if (f == null) return;
        if (!Files.isSymbolicLink(f.toPath()) && f.isDirectory()) {
            File[] ks = f.listFiles();
            if (ks != null) for (File k : ks) deleteRec(k);
        }
        try { Files.deleteIfExists(f.toPath()); } catch (IOException ignored) {}
    }
}
