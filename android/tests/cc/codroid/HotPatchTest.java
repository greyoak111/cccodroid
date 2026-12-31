package cc.codroid;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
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
import java.util.zip.GZIPOutputStream;

/**
 * 热更新（HotPatch）宿主侧安全边界与原子安装回归单测（桌面 JVM 直跑，零 Android 运行时桩依赖）：
 *   1. 真实 Ed25519 签名校验、解包原子替换、whatsnew 提取与无关文件过滤；
 *   2. 签名篡改、清单字段篡改、跨包名（cc.codrdev → cc.codroid）、跨 tag 搬运拦截；
 *   3. APK versionCode 区间不兼容、版本不高于基座 APK、防回滚水位线（重放与降级）拦截；
 *   4. 发行版封口位（edition.mjs SEALED=false）解封拦截（失败时旧 files/app 毫发无损）；
 *   5. 归档内夹带未登记文件、软链条目、以及落盘后改文件/加文件/植软链全量拦截；
 *   6. 基座 APK 升级后旧热更正常退役 vs 篡改掩盖区分；Updater 标签解析与 GZIP 归档就绪核验。
 */
public final class HotPatchTest {
    private static int checks = 0;

    private static void ok(String name, boolean cond) {
        if (!cond) throw new AssertionError("FAIL: " + name);
        checks++;
    }

    private static void mustThrow(String name, ThrowingRunnable fn, String expectSubstr) {
        try {
            fn.run();
        } catch (Throwable t) {
            String msg = t.getMessage() == null ? "" : t.getMessage();
            if (expectSubstr != null && !msg.contains(expectSubstr)) {
                throw new AssertionError("FAIL: " + name + " (expected '" + expectSubstr + "', got '" + msg + "')", t);
            }
            checks++;
            return;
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
        String tag = HotPatch.sha256((version + ":" + seq).getBytes(StandardCharsets.UTF_8)).substring(0, 12);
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
            HotPatch.Meta active = HotPatch.activeMetaForHost(filesDir, pubB64, "cc.codroid", 158L, "0.8.7", new HotPatch.Floor(158L, 1L, "0.8.7.1"));
            ok("activeMetaForHost 认出已装热更", active != null && "0.8.7.1".equals(active.version));

            // ── 2. 签名错误、JSON 篡改、错钥匙、跨包名、跨 tag 搬运一律拒绝 ──
            BuiltBundle wrongKeyBundle = makeBundle(new File(pkgDir, "wrongkey.tar.gz"), wrongKp.getPrivate(),
                "cc.codroid", "hotpatch-v0.8.7.2", "0.8.7.2", 2L, 158L, 158L,
                baseAppFiles(true, "wrongkey"), null, null, null);
            mustThrow("非官方私钥签名拒绝", () -> HotPatch.verifyMeta(
                wrongKeyBundle.metaBytes, wrongKeyBundle.sigB64, pubB64, "cc.codroid", 158L, "0.8.7", "hotpatch-v0.8.7.2", null, true), "签名校验失败");

            byte[] tamperedMeta = new String(b1.metaBytes, StandardCharsets.UTF_8).replace("0.8.7.1", "0.8.7.9").getBytes(StandardCharsets.UTF_8);
            mustThrow("篡改已签清单拒绝", () -> HotPatch.verifyMeta(
                tamperedMeta, b1.sigB64, pubB64, "cc.codroid", 158L, "0.8.7", null, null, true), "签名校验失败");

            BuiltBundle devBundle = makeBundle(new File(pkgDir, "dev.tar.gz"), kp.getPrivate(),
                "cc.codrdev", "hotpatch-v0.8.7.2", "0.8.7.2", 2L, 158L, 158L,
                baseAppFiles(false, "dev"), null, null, null);
            mustThrow("跨包名热更包拒绝", () -> HotPatch.verifyMeta(
                devBundle.metaBytes, devBundle.sigB64, pubB64, "cc.codroid", 158L, "0.8.7", "hotpatch-v0.8.7.2", null, true), "目标包名不匹配");

            mustThrow("跨发布标签搬运重放拒绝", () -> HotPatch.verifyMeta(
                b1.metaBytes, b1.sigB64, pubB64, "cc.codroid", 158L, "0.8.7", "hotpatch-v0.8.9", null, true), "所在发布标签不符");

            // ── 3. APK versionCode 区间、版本号比较与防回滚水位线 ──
            mustThrow("低于 minApkCode 拒绝", () -> HotPatch.verifyMeta(
                b1.metaBytes, b1.sigB64, pubB64, "cc.codroid", 157L, "0.8.6", null, null, true), "不兼容");
            mustThrow("高于 maxApkCode 拒绝", () -> HotPatch.verifyMeta(
                b1.metaBytes, b1.sigB64, pubB64, "cc.codroid", 159L, "0.8.7", null, null, true), "不兼容");
            mustThrow("版本不高于当前基座 APK 拒绝", () -> HotPatch.verifyMeta(
                b1.metaBytes, b1.sigB64, pubB64, "cc.codroid", 158L, "0.8.7.1", null, null, true), "不高于当前 APK");

            HotPatch.Floor floor2 = new HotPatch.Floor(158L, 2L, "0.8.7.2");
            mustThrow("新装重放相同或更低 seq 拒绝", () -> HotPatch.verifyMeta(
                b1.metaBytes, b1.sigB64, pubB64, "cc.codroid", 158L, "0.8.7", null, floor2, true), "拒绝降级或重放");
            mustThrow("启动期检测到回滚旧 seq 拒绝", () -> HotPatch.verifyMeta(
                b1.metaBytes, b1.sigB64, pubB64, "cc.codroid", 158L, "0.8.7", null, floor2, false), "热更新回滚");

            // ── 4. 正式版封口保护：即便有合法签名，SEALED=false 也严禁换入正式版，且原 files/app 不受损 ──
            BuiltBundle unsealedBundle = makeBundle(new File(pkgDir, "unsealed.tar.gz"), kp.getPrivate(),
                "cc.codroid", "hotpatch-v0.8.7.2", "0.8.7.2", 2L, 158L, 158L,
                baseAppFiles(false, "unsealed"), null, null, null);
            mustThrow("正式版拒绝解封 edition.mjs", () -> HotPatch.installBundle(
                filesDir, appDir, unsealedBundle.archive, unsealedBundle.metaBytes, unsealedBundle.sigB64,
                pubB64, "cc.codroid", 158L, "0.8.7", true, new HotPatch.Floor(158L, 1L, "0.8.7.1"), true, null), "edition.mjs (unsealed)");
            ok("拦截失败后线上已装 v0.8.7.1 原封不动",
                new String(Files.readAllBytes(new File(appDir, "server.mjs").toPath()), StandardCharsets.UTF_8).contains("v0.8.7.1"));

            // ── 5. 归档内夹带未登记文件、软链条目拦截，以及盘上篡改检测 ──
            Map<String, String> unlisted = new LinkedHashMap<>();
            unlisted.put("bin/unlisted-extra.sh", "#!/bin/sh\n");
            BuiltBundle extraFileBundle = makeBundle(new File(pkgDir, "extra.tar.gz"), kp.getPrivate(),
                "cc.codroid", "hotpatch-v0.8.7.3", "0.8.7.3", 3L, 158L, 158L,
                baseAppFiles(true, "extra"), unlisted, null, null);
            mustThrow("归档多出 FILES 未登记文件拒绝", () -> HotPatch.installBundle(
                filesDir, appDir, extraFileBundle.archive, extraFileBundle.metaBytes, extraFileBundle.sigB64,
                pubB64, "cc.codroid", 158L, "0.8.7", true, new HotPatch.Floor(158L, 1L, "0.8.7.1"), true, null), "bin/unlisted-extra.sh");

            BuiltBundle symlinkBundle = makeBundle(new File(pkgDir, "symlink.tar.gz"), kp.getPrivate(),
                "cc.codroid", "hotpatch-v0.8.7.4", "0.8.7.4", 4L, 158L, 158L,
                baseAppFiles(true, "symlink"), null, "gw/sym-entry.mjs", null);
            mustThrow("归档含软链条目解包期即拒绝", () -> HotPatch.installBundle(
                filesDir, appDir, symlinkBundle.archive, symlinkBundle.metaBytes, symlinkBundle.sigB64,
                pubB64, "cc.codroid", 158L, "0.8.7", true, new HotPatch.Floor(158L, 1L, "0.8.7.1"), true, null), "软链");

            // 落盘后植入软链与额外文件必须被 verifyTree 抓出
            File plantedLink = new File(appDir, "gw/planted-link.mjs");
            Files.createSymbolicLink(plantedLink.toPath(), new File(appDir, "server.mjs").toPath());
            List<String> linkBad = HotPatch.verifyTree(appDir, m1.filesSha, m1.tag, true);
            ok("落盘软链被 verifyTree 检出", linkBad.contains("gw/planted-link.mjs (symlink)"));
            Files.delete(plantedLink.toPath());
            ok("移除软链后重新通过核验", HotPatch.verifyTree(appDir, m1.filesSha, m1.tag, true).isEmpty());

            // ── 6. 基座 APK 升级后旧热更退役识别 vs 篡改掩盖拦截 ──
            HotPatch.Meta retired = HotPatch.retiredByApkUpgradeForHost(filesDir, appDir, pubB64, "cc.codroid", 159L, "0.8.8", true);
            ok("完好旧热更在新版基座 APK 下被识别为合法退役", retired != null && "0.8.7.1".equals(retired.version));
            Files.write(new File(appDir, "server.mjs").toPath(), "// tampered!\n".getBytes(StandardCharsets.UTF_8));
            HotPatch.Meta tamperedRetired = HotPatch.retiredByApkUpgradeForHost(filesDir, appDir, pubB64, "cc.codroid", 159L, "0.8.8", true);
            ok("盘上被篡改时拒绝借旧热更当正常升级吃掉留痕", tamperedRetired == null);

            // ── 7. Updater 标签解析 ──
            ok("appTagVersion 解析 v0.8.8", "0.8.8".equals(Updater.appTagVersion("v0.8.8")));
            ok("appTagVersion 解析 hotpatch-v0.8.7.1", "0.8.7.1".equals(Updater.appTagVersion("hotpatch-v0.8.7.1")));
            ok("appTagVersion 忽略 devkit 标签", Updater.appTagVersion("devkit-2026.12.29") == null);

            System.out.println("✓ HotPatchTest 全部通过（" + checks + " 项安全与生命周期断言）");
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
