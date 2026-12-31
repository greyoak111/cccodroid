package cc.codroid;

import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * 更新说明：更新后第一次打开时，界面在主窗口正中显示这次更新了什么。
 * 说明随 APK 带在 assets/whatsnew/v<版本>.<zh|en>.md（发布时 release.sh 也用这两份当 Release 正文）。
 * 记账在 SharedPreferences "ui" 的 whatsNewSeen：上次看过说明的版本。
 *   全新安装（首次安装时间 == 最近更新时间）→ 不显示（也不记账，见 pending 的只读约定）；
 *   从没有这项功能的旧版升上来（没记过、但不是全新安装）→ 只显示当前版本的；
 *   跳过了几个版本 → 显示看过之后的，新的在前，最多 3 个。
 */
final class WhatsNew {
    private static final String DIR = "whatsnew", KEY = "whatsNewSeen";
    private static final int MAX = 3;

    private WhatsNew() {}

    /** 要显示的说明：JSON 数组 [{v, md}]，没有就是 "[]"。lang 是界面最终用的语言（zh* 用中文，其余英文）。
     *  这个方法只读、不记账（0.6.10 审计 200-1-08）：JS 桥的 whatsNew 没有口令，HTML 预览的 iframe 也能调；
     *  以前它会在全新安装 / 本版没写说明时顺手把「已看过」写掉，预览页一调就把更新说明压掉了。
     *  记账只由带口令的 whatsNewSeen → seen() 负责。 */
    static String pending(Context c, String lang) {
        try {
            PackageInfo p = c.getPackageManager().getPackageInfo(c.getPackageName(), 0);
            File filesDir = c.getFilesDir();
            String curVer = HotPatch.activeVersion(c, filesDir);
            if (curVer == null || curVer.isEmpty()) curVer = p.versionName;
            File hpWn = HotPatch.activeWhatsNewDir(c, filesDir);
            String[] assetNames = c.getAssets().list(DIR);
            String[] hpNames = hpWn == null ? null : hpWn.list();
            List<String> merged = new ArrayList<>();
            if (assetNames != null) Collections.addAll(merged, assetNames);
            if (hpNames != null) for (String n : hpNames) if (!merged.contains(n)) merged.add(n);
            boolean fresh = p.firstInstallTime == p.lastUpdateTime && curVer.equals(p.versionName);
            List<String> vs = pick(merged.toArray(new String[0]), curVer, prefs(c).getString(KEY, null), fresh);
            if (vs == null) return "[]";
            boolean zh = lang != null && lang.toLowerCase(java.util.Locale.ROOT).startsWith("zh");
            JSONArray out = new JSONArray();
            for (String v : vs) {
                if (out.length() >= MAX) break;
                String md = read(c, hpWn, "v" + v + (zh ? ".zh.md" : ".en.md"));
                if (md == null) md = read(c, hpWn, "v" + v + (zh ? ".en.md" : ".zh.md"));
                if (md != null && !md.trim().isEmpty()) out.put(new JSONObject().put("v", v).put("md", md));
            }
            return out.toString();
        } catch (Exception e) { return "[]"; }
    }

    /** 界面显示出来了：记成当前版本，下次不再弹 */
    static void seen(Context c) {
        try {
            String curVer = HotPatch.activeVersion(c, c.getFilesDir());
            if (curVer == null || curVer.isEmpty()) curVer = c.getPackageManager().getPackageInfo(c.getPackageName(), 0).versionName;
            mark(c, curVer);
        } catch (Exception ignored) {}
    }

    /** 该显示哪几版的说明（新的在前）；全新安装返回 null。
     *  当 assets/whatsnew 中存在该主版本的预发布说明（如 v0.1.17-beta1.*.md）时，按完整语义化版本比较，
     *  避免 0.1.17-beta1 升正式版 0.1.17 时吞掉正式版更新说明；
     *  若无对应预发布说明文件（如开发版 0.6.12-dev.1 共用 v0.6.12），回退按去掉后缀的主版本比较。 */
    static List<String> pick(String[] files, String curName, String seenName, boolean fresh) {
        if (seenName == null && fresh) return null;
        List<String> all = new ArrayList<>();
        java.util.Set<String> basesWithPre = new java.util.HashSet<>();
        java.util.Set<String> basesWithStable = new java.util.HashSet<>();
        for (String f : files == null ? new String[0] : files) {
            if (!f.startsWith("v") || !f.endsWith(".md")) continue;
            String v = f.substring(1, f.length() - 3).replaceFirst("\\.(zh|en)$", "");
            if (!all.contains(v)) all.add(v);
            if (v.indexOf('-') >= 0) basesWithPre.add(base(v));
            else basesWithStable.add(v);
        }
        String cur = curName != null && curName.indexOf('-') >= 0 && !basesWithPre.contains(base(curName))
            ? base(curName) : curName;
        String seen = seenName == null ? null
            : (seenName.indexOf('-') >= 0 && !basesWithPre.contains(base(seenName)) ? base(seenName) : seenName);
        List<String> vs = new ArrayList<>();
        for (String v : all) {
            if (Updater.cmpVer(v, cur) > 0) continue;
            if (v.indexOf('-') >= 0 && basesWithStable.contains(base(v)) && Updater.cmpVer(base(v), cur) <= 0) continue;
            if (seen == null ? Updater.cmpVer(v, cur) == 0 : Updater.cmpVer(v, seen) > 0) vs.add(v);
        }
        Collections.sort(vs, new Comparator<String>() {
            @Override public int compare(String a, String b) { return Updater.cmpVer(b, a); }
        });
        return vs;
    }

    /** 0.6.12-dev.1 → 0.6.12；正式版的号原样 */
    static String base(String v) { int i = v == null ? -1 : v.indexOf('-'); return i < 0 ? v : v.substring(0, i); }

    private static SharedPreferences prefs(Context c) { return c.getSharedPreferences("ui", Context.MODE_PRIVATE); }
    private static void mark(Context c, String v) { prefs(c).edit().putString(KEY, v).apply(); }

    private static String read(Context c, File hpWn, String name) {
        if (hpWn != null) {
            File f = new File(hpWn, name);
            if (java.nio.file.Files.isRegularFile(f.toPath(), java.nio.file.LinkOption.NOFOLLOW_LINKS) && f.length() <= (256 << 10)) {
                try { return new String(java.nio.file.Files.readAllBytes(f.toPath()), StandardCharsets.UTF_8); }
                catch (Exception ignored) {}
            }
        }
        try (InputStream in = c.getAssets().open(DIR + "/" + name)) {
            ByteArrayOutputStream b = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            for (int n; (n = in.read(buf)) > 0; ) b.write(buf, 0, n);
            return new String(b.toByteArray(), StandardCharsets.UTF_8);
        } catch (Exception e) { return null; }
    }
}
