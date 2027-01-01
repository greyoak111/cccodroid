package cc.codroid;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageInstaller;
import android.content.pm.PackageManager;
import android.net.ConnectivityManager;
import android.os.Build;
import android.os.StatFs;
import android.system.Os;
import android.util.Log;
import java.io.File;
import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * 三样东西的更新：应用本体（APK）、开发工具包（devkit）、官方 Claude Code。默认自动。
 *
 *   Claude Code：装进新的版本目录再切 current 指针 —— 正在跑的 claude 用的还是旧文件，不受影响，所以全程静默。
 *                （它自带的自动更新被 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC 关了，而且也不认我们的目录布局。）
 *   APK：下载、核对签名与本应用一致。有 Shizuku 且空闲、界面不在前台时静默装；否则发通知，点一下走系统安装确认。
 *   工具包：按已装的模块下（0.3.8 及以前的整包约 650 MB，升上来时装全部模块），会替换整个 $PREFIX。自动模式只在不计流量的网络上预先下载；
 *           下次冷启动且没有任务在跑时替换（或用户在设置页点"安装"）。用户自装进 $PREFIX 的东西会搬过去。
 *
 * 版本来源：GitHub Releases（v* 是 APK，devkit-* 是工具包）；Claude Code 走官方 downloads.claude.ai。
 *
 * 先后顺序：工具包在下载或替换时，APK 不装（装 APK 会杀掉本进程，把工具包那边拦腰截断）——
 * 等工具包下完（已落盘、已校验）或装完再装 APK。已下好的工具包在新进程启动时接着装。
 * 已装版本只认 .devkit-ok 里记的内容哈希，绝不拿本 APK 内置的钉子去猜（新 APK 的钉子会把旧工具包"认成"新版）。
 */
final class Updater {
    static final String TAG = "cccodroid-upd";
    static final String REPO = "greyoak111/cccodroid";
    /** 备用源：cccodroid.net 镜像了最近几个版本的 APK 和一份同形状的发布列表（dl/releases.json）。
     *  只在 GitHub 连不上 / 下载不顺时用；下来的 APK 照样核 sha256 和签名。工具包太大，没有镜像 */
    static final String MIRROR = "https://cccodroid.net";
    /** 同一份 APK 与发布列表的直连线路（不经 Cloudflare；国内有的网络只通其中一条） */
    static final String DL = "https://dl.cccodroid.net";
    /** 工具包与本 APK 的接口版本：lock.json 里的 compat（缺省 1）对不上就不装，防止新工具包配旧外壳 */
    static final int DEVKIT_COMPAT = 1;
    static final String CH = "updates";
    static final long AUTO_EVERY = 6 * 3600_000L;

    private static Updater inst;
    static synchronized Updater get(Context c) { if (inst == null) inst = new Updater(c.getApplicationContext()); return inst; }

    final Context ctx;
    final Env env;
    private final Item app = new Item("app", "cccodroid"), devkit = new Item("devkit", "开发工具包"), claude = new Item("claude", "Claude Code");
    private volatile boolean checking;
    private volatile boolean checkedOnce;
    private volatile String lastError = "";
    /** APK 已下好但因为工具包在忙而推迟安装；user=用户点的（走系统确认），否则静默规则 */
    private volatile boolean appWaiting, appWaitingUser;
    /** 最近一次校验的结果（给界面看） */
    private volatile JSONObject lastVerify;
    private volatile boolean repairing;    // 这次下载 / 安装是「修复」发起的（账本里分开记）
    private volatile boolean devkitLaunching; // apply("devkit", true) 已切线程发起替换，待 MainActivity 接手进入 installing
    private boolean devkitPendingLaunch;   // 工具包下载完准备进安装界面时恰逢热更持票切换，待热更收尾后自动续接
    private long devkitVerifyGen;          // 每次工具包安装 / 修复 / 下载 / 清理递增，防过期 upd-verify 线程覆盖新状态（Wave 3 5.3）
    private long appPlanGen;               // 每次切换 28/36 方案递增，作废在途的旧检查、下载、安装前校验
    private boolean pendingRecheck, pendingRecheckManual; // checking 期间收到新检查（如 setFlavor），结束后立即补查
    private PatchClaim activePatchClaim;   // 当前唯一获准进入热更安装的认领票据，阻断自动与手动重入
    private ApkClaim activeApkClaim;
    static final long APK_PENDING_FALLBACK_MS = 15_000L;
    private static final java.util.concurrent.ScheduledExecutorService APK_SESSION_WATCHDOG =
        java.util.concurrent.Executors.newSingleThreadScheduledExecutor(r -> {
            Thread t = new Thread(r, "upd-apk-session");
            t.setDaemon(true);
            return t;
        });
    private static final long HOTPATCH_META_BUDGET_MS = 18_000L;
    private static final String VER_CORE_RE = "\\d+\\.\\d+\\.\\d+(?:\\.\\d+)?(?:-[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?";
    private static final String APP_TAG_RE = "v" + VER_CORE_RE;
    private static final String HOTPATCH_TAG_RE = "hotpatch-v" + VER_CORE_RE;

    /** 整包可跨方案安装，热更只能匹配当前基座。切回原方案也不能复用旧代次的结果。 */
    static boolean matchesAppPlan(long gen, String target, long currentGen, String want, String installed, boolean patch) {
        return gen == currentGen && want.equals(target) && (!patch || want.equals(installed));
    }

    /** 认领至交接全程以 Updater 为锁。锁外校验、探忙与安装只读这份快照。 */
    static final class ApkClaim {
        final long gen;
        final File file;
        final String target, sha, version;
        final boolean forceSystem;
        private boolean handedOff;
        private boolean awaitingUser;
        private long handedOffAtMs;
        private int session = -1;

        ApkClaim(Item app) {
            gen = app.candGen;
            target = app.candFlavor;
            file = app.file;
            sha = app.sha;
            version = app.latest;
            forceSystem = app.silentFail;
        }

        boolean tryHandOff(long currentGen, String want, int sessionId) {
            return tryHandOff(currentGen, want, sessionId, System.nanoTime() / 1_000_000L);
        }

        boolean tryHandOff(long currentGen, String want, int sessionId, long nowMs) {
            if (handedOff || gen != currentGen || !target.equals(want)) return false;
            handedOff = true;
            handedOffAtMs = nowMs;
            session = sessionId;
            return true;
        }

        void markAwaitingUser() {
            if (handedOff && session >= 0) awaitingUser = true;
        }

        boolean isAwaitingUser() {
            return handedOff && session >= 0 && awaitingUser;
        }

        boolean isBlockingInstall() {
            return !isAwaitingUser();
        }

        boolean shouldFallbackToAwaitingUser(long nowMs) {
            return handedOff && session >= 0 && !awaitingUser && (nowMs - handedOffAtMs) >= APK_PENDING_FALLBACK_MS;
        }

        boolean acceptsResult(int sessionId) {
            return handedOff && session >= 0 && session == sessionId;
        }
    }

    static final class PatchClaim {
        final long gen;
        final File file;
        final byte[] meta;
        final String sig;
        final String version;
        final String sha;
        PatchClaim(long gen, File file, byte[] meta, String sig, String version, String sha) {
            this.gen = gen;
            this.file = file;
            this.meta = meta;
            this.sig = sig;
            this.version = version;
            this.sha = sha;
        }
    }

    static final class Item {
        final String id, name;
        volatile String current = "", latest = "", state = "unknown", message = "";
        volatile long done, total;
        // 下载需要的东西
        volatile String url, alt, alt2, sha, base, tarSha;
        volatile boolean silentFail;   // 上次静默安装失败过：下次用户点安装改走系统确认
        volatile long size, need;
        volatile File file;
        // 热更新（仅 app 项使用）：非空表示本次待装的是签名热更包而非整包 APK
        volatile byte[] patchMeta;
        volatile String patchSig;
        volatile long candGen;
        volatile String candFlavor = "";
        // 模块化工具包（0.3.9 起）：modules.json 原文、它的 sha256、要装的模块。file 指向落盘的 modules.json（全部块下完才写，等于「已下好」的记号）
        volatile byte[] modules;
        volatile String modSha;
        volatile java.util.List<String> moduleIds;
        Item(String id, String name) { this.id = id; this.name = name; }   // name 存中文原句，输出时才按当前语言翻（单例建得早，那时界面可能还没报语言）
        JSONObject json() throws Exception {
            return new JSONObject().put("id", id).put("name", Tr.t(name)).put("current", current).put("latest", latest)
                .put("state", state).put("message", message).put("done", done).put("total", total);
        }
        void set(String st, String msg) { state = st; message = msg == null ? "" : msg; Log.i(TAG, id + " → " + st + " " + message); }
    }

    /** 确保「更新」渠道存在。安装确认的通知由 Events 发：那条广播可能在新进程里到（Updater 谁也没构造过），
     *  直接拿 Updater.CH 发，系统会因为渠道不存在把通知丢掉（0.6.9 审计 13-09） */
    static void ensureChannel(Context c) {
        Tr.init(c);   // 新进程里词典可能还没初始化，渠道名会退回中文
        NotificationChannel ch = new NotificationChannel(CH, Tr.t("更新"), NotificationManager.IMPORTANCE_DEFAULT);
        ch.setDescription(Tr.t("新版本已下载、等你点一下安装"));
        c.getSystemService(NotificationManager.class).createNotificationChannel(ch);
    }

    private Updater(Context c) {
        ctx = c;
        env = new Env(c);
        app.silentFail = prefs().getBoolean("appSilentFail", false);
        ensureChannel(c);
        refreshCurrent();
        // 上次下好、还没装的工具包（进程重启后状态在内存里没了，靠这条记录接上）
        try {
            JSONObject st = new JSONObject(prefs().getString("devkitStaged", "{}"));
            File f = new File(st.optString("file", "/nonexistent"));
            if (f.isFile() && f.length() == st.optLong("size")) {
                devkit.file = f; devkit.base = st.getString("base"); devkit.sha = st.getString("sha256");
                devkit.size = st.getLong("size"); devkit.url = devkit.base + f.getName(); devkit.latest = tagOf(devkit.base);
                devkit.alt = devkitMirror(devkit.base, f.getName());
                devkit.tarSha = st.optString("tarSha256", null);
                if (st.has("modSha")) {
                    devkit.modules = java.nio.file.Files.readAllBytes(f.toPath());
                    devkit.modSha = st.getString("modSha");
                    devkit.moduleIds = new java.util.ArrayList<>();
                    JSONArray ids = st.optJSONArray("moduleIds");
                    if (ids != null) for (int i = 0; i < ids.length(); i++) devkit.moduleIds.add(ids.getString(i));
                }
                devkit.set("ready", "");
                stagedFromPrefs = true;
                dropStagedIfInstalled();
                dropStagedIfOutdated();
            } else if (prefs().contains("devkitStaged")) {
                f.delete();
                prefs().edit().remove("devkitStaged").apply();
            }
        } catch (Exception ignored) { prefs().edit().remove("devkitStaged").apply(); }
        // 上次下好、还没装的 APK 或签名热更包：通知能活过进程，用户点通知冷启动时不能因为内存状态没了就拒绝安装（#123-2）
        try {
            JSONObject st = new JSONObject(prefs().getString("appStaged", "{}"));
            File f = new File(st.optString("file", "/nonexistent"));
            String latest = st.optString("latest", ""), url = st.optString("url", "");
            long size = st.optLong("size");
            PackageInfo me = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0);
            long myCode = versionCode(me);
            String myApkVer = me.versionName == null ? "" : me.versionName;
            int vc = latest.isEmpty() || app.current.isEmpty() ? -1 : cmpVer(latest, app.current);
            if ("hotpatch".equals(st.optString("kind"))) {
                byte[] mb = java.util.Base64.getMimeDecoder().decode(st.optString("patchMetaB64", "").getBytes(StandardCharsets.US_ASCII));
                String sig = st.optString("patchSig", "");
                boolean allowRepair = !HotPatch.isActive(ctx, env.files);
                HotPatch.Meta meta = HotPatch.verifyMeta(mb, sig, Ed25519.INDEX_PUBKEY_B64, ctx.getPackageName(),
                    myCode, myApkVer, null, HotPatch.readFloor(ctx, myCode), true, allowRepair);
                if (vc > 0 && wantFlavor().equals(flavor()) && meta.version.equals(latest)
                        && isReadyHotpatch(f, size, meta.archiveSha) && !url.isEmpty()) {
                    app.file = f; app.size = size; app.url = url; app.sha = meta.archiveSha;
                    app.latest = latest; app.patchMeta = mb; app.patchSig = sig;
                    app.candGen = appPlanGen; app.candFlavor = flavor();
                    app.set("ready", Tr.t("热更新已就绪，空闲时自动生效"));
                } else {
                    f.delete();
                    prefs().edit().remove("appStaged").apply();
                }
            } else {
                String stFlavor = st.optString("flavor", "");
                boolean swap = shouldSelectSwapApk(false, !stFlavor.equals(flavor()) && stFlavor.equals(wantFlavor()), latest, myApkVer);
                if (f.isFile() && size > 0 && f.length() == size && hasZipHeader(f) && !url.isEmpty()
                        && isSha(st.optString("sha256", "")) && stFlavor.equals(wantFlavor()) && (vc > 0 || swap)) {
                    app.file = f; app.size = size; app.url = url; app.sha = st.optString("sha256", "");
                    app.latest = latest; app.patchMeta = null; app.patchSig = null;
                    app.candGen = appPlanGen; app.candFlavor = stFlavor;
                    app.set("ready", "");
                    restoreApkSession();
                } else {
                    // 文件没了 / 已经装上 / 方案或版本对不上了：这份待装记录留着也没用
                    f.delete();
                    prefs().edit().remove("appStaged").apply();
                }
            }
        } catch (Exception ignored) { prefs().edit().remove("appStaged").apply(); }
        sweepOldApks();
        syncAutoMarker();
    }

    /** 以前下的安装包与热更归档：除了眼下待装的那份，一律删掉。装完靠 MY_PACKAGE_REPLACED 清，可国产 ROM 常拦这条广播，
     *  群友 11-08：updates/ 里攒了 0.3.16 到 0.6.7 五个旧包 74 MB。只认 .apk 与热更归档（含 .part），工具包的别碰 */
    private void sweepOldApks() {
        File[] fs = new File(env.files, "updates").listFiles();
        if (fs == null) return;
        for (File f : fs) {
            String n = f.getName();
            boolean isAppPkg = n.endsWith(".apk") || n.endsWith(".apk.part")
                || (n.startsWith("cccodroid-hotpatch-") && (n.endsWith(".tar.gz") || n.endsWith(".tar.gz.part")));
            if (!f.isFile() || !isAppPkg) continue;
            if (app.file != null && (f.equals(app.file) || n.equals(app.file.getName() + ".part"))) continue;
            if (f.delete()) Log.i(TAG, "删掉旧更新包 " + n);
        }
    }

    /** 清掉暂存工具包的落盘文件、待装记录、通知与内存计划（keepModules 非空时保留新清单里同文件名且同 sha256 的模块分块包供续用） */
    private synchronized void clearStagedDevkit(JSONObject keepModules, String nextState) {
        devkitVerifyGen++;
        if (devkit.file != null) {
            devkit.file.delete();
            new File(devkit.file.getPath() + ".part").delete();
            new File(devkit.file.getPath() + ".part.seg").delete();
            new File(devkit.file.getPath() + ".sha256").delete();
        }
        if (devkit.modules != null) try {
            java.util.Set<String> keep = reusableModuleFiles(keepModules);
            JSONArray all = new JSONObject(new String(devkit.modules, StandardCharsets.UTF_8)).optJSONArray("modules");
            for (int i = 0; all != null && i < all.length(); i++) {
                JSONObject gz = all.optJSONObject(i) == null ? null : all.optJSONObject(i).optJSONObject("gz");
                if (gz == null) continue;
                String fn = gz.optString("file");
                if (fn.isEmpty()) continue;
                if (!keep.contains(fn + ":" + gz.optString("sha256"))) {
                    new File(env.files, fn).delete();
                    new File(env.files, fn + ".part").delete();
                    new File(env.files, fn + ".part.seg").delete();
                    new File(env.files, fn + ".sha256").delete();
                }
            }
        } catch (Exception ignored) {}
        prefs().edit().remove("devkitStaged").apply();
        try { ctx.getSystemService(NotificationManager.class).cancel(20); } catch (Exception ignored) {}
        dropDevkitPlan();
        stagedFromPrefs = false;
        refreshCurrent();
        if (nextState != null) devkit.set(nextState, "");
    }

    static java.util.Set<String> reusableModuleFiles(JSONObject mj) {
        java.util.Set<String> s = new java.util.HashSet<>();
        if (mj == null) return s;
        JSONArray all = mj.optJSONArray("modules");
        if (all == null) return s;
        for (int i = 0; i < all.length(); i++) {
            JSONObject gz = all.optJSONObject(i) == null ? null : all.optJSONObject(i).optJSONObject("gz");
            if (gz != null && !gz.optString("file").isEmpty() && !gz.optString("sha256").isEmpty())
                s.add(gz.optString("file") + ":" + gz.optString("sha256"));
        }
        return s;
    }

    /** 已下载待装的那份其实已经装上了（上次被打断、recover() 接着装完的）：删掉，别再装一遍 */
    synchronized void dropStagedIfInstalled() {
        if (devkitLaunching || !"ready".equals(devkit.state) || devkit.sha == null || !devkit.sha.equals(installedDevkitSha())) return;
        clearStagedDevkit(null, "uptodate");
    }

    /** 预下载的工具包已被已装版本或升级后的 APK 钉子超越（如先预下 11.21.1、再升 APK 到钉 11.21.2）：直接丢弃清理，避免启动死循环与挡住检查新版 */
    synchronized boolean dropStagedIfOutdated() {
        if (devkitLaunching || !"ready".equals(devkit.state)) return false;
        String tag = tagOf(devkit.base), floor = devkitFloor();
        if (!stagedDevkitOutdated(tag, floor)) return false;
        Log.i(TAG, "丢弃过期的待装工具包 " + tag + "（基线 " + floor + "）");
        clearStagedDevkit(null, pinnedInstalled() ? "uptodate" : "unknown");
        return true;
    }

    SharedPreferences prefs() { return ctx.getSharedPreferences("upd", Context.MODE_PRIVATE); }
    boolean auto() { return prefs().getBoolean("auto", true); }
    void syncAutoMarker() {
        File f = new File(env.files, ".upd-auto-off");
        if (!auto()) {
            try { f.getParentFile().mkdirs(); java.nio.file.Files.write(f.toPath(), "1\n".getBytes(StandardCharsets.UTF_8)); }
            catch (Exception e) { Log.w(TAG, "write .upd-auto-off failed", e); }
        } else {
            f.delete();
        }
    }
    boolean ghProxy() { return new File(env.files, ".gh-proxy").isFile(); }
    void setGhProxy(boolean on) {
        File f = new File(env.files, ".gh-proxy");
        if (on) {
            try { f.getParentFile().mkdirs(); java.nio.file.Files.write(f.toPath(), "1\n".getBytes(StandardCharsets.UTF_8)); }
            catch (Exception e) { Log.w(TAG, "write .gh-proxy failed", e); }
        } else {
            f.delete();
        }
    }
    /** stable / latest = 跟随官方渠道；pinned = 固定在 pinVer()，自动更新、检查更新都不动它（用户 10-22 定：不能强制绑最新） */
    String channel() { return prefs().getString("channel", "stable"); }
    String pinVer() { return prefs().getString("pin", ""); }
    // checkClaude 串行锁与换渠道期延后复查标记：避免 upd-channel 在等待 Priv.confirm 期间与 upd-check 并发改写 claude.*（Law 10 / Meta-Pattern A）
    private final Object claudeCheckLock = new Object();
    private volatile boolean pendingClaudeRecheck = false;
    String latestClaude() { return claude.latest; }
    // claude.latest 是哪个渠道查出来的：拿 stable / latest 判降级时，得是同一个渠道的结果才作数
    private volatile String latestCh = "";
    boolean switchingNow() { return switching.get(); }
    boolean claudeInstalled() { refreshCurrent(); return !claude.current.isEmpty(); }
    boolean pinned() { return "pinned".equals(channel()) && !pinVer().isEmpty(); }

    // ── 安装包方案：targetSdk 28（默认，兼容最好）/ 36（系统不让装 28 时用）。同一包名、同一钥匙、同一版本号，互相覆盖安装数据都在 ──
    /** 本机装着的是哪一套 */
    String flavor() { return ctx.getApplicationInfo().targetSdkVersion >= 29 ? "36" : "28"; }
    /** 用户选的：auto / 28 / 36 */
    String flavorPref() { return prefs().getString("flavor", "auto"); }
    /** 认定这台机器只能用 36 的原因（系统拒装 28 时记下，之后一直有效）；空 = 没发现 */
    String only36() { return prefs().getString("only36", ""); }
    /** 更新要下哪一套：只能 36 就 36；用户明选的照办；自动 = 跟着现在装的走（默认发的是 28，换过 36 的人就留在 36） */
    String wantFlavor() {
        if (!only36().isEmpty()) return "36";
        String p = flavorPref();
        return "28".equals(p) || "36".equals(p) ? p : flavor();
    }
    static String apkName(String flavor) { return "36".equals(flavor) ? "cccodroid-36.apk" : "cccodroid.apk"; }
    /** 系统拒装 28 的报错：安卓 14 起有「最低可安装 targetSdk」，以后的版本可能抬过 28 */
    static boolean sdkTooOld(String msg) { return msg != null && msg.contains("DEPRECATED_SDK_VERSION"); }
    /** 装 28 被系统以 targetSdk 太旧拒掉：记下只能 36，改下 36 那套 */
    private synchronized void markOnly36(String why) {
        Log.i(TAG, "系统拒装 targetSdk 28 → 以后只用 36：" + why);
        boolean sessionCleared = tryReleaseAwaitingApkClaimLocked();
        appPlanGen++;
        prefs().edit().putString("only36", why.length() > 200 ? why.substring(0, 200) : why).remove("appStaged").apply();
        if (sessionCleared) prefs().edit().remove("appInstallSession").apply();
        if (!appInstalling() && activeApkClaim == null) {
            if (app.file != null) app.file.delete();
            app.file = null;
            app.url = null;
            app.patchMeta = null;
            app.patchSig = null;
            app.set("unknown", "");
        }
        checkAsync(false);
    }

    // ── 状态 ───────────────────────────────────────────────────────────
    JSONObject status() throws Exception {
        synchronized (this) { recoverEndedSessionLocked(); }
        refreshCurrent();
        JSONArray a = new JSONArray();
        for (Item i : new Item[]{app, devkit, claude}) a.put(i.json());
        return new JSONObject().put("ok", true).put("auto", auto()).put("ghProxy", ghProxy()).put("channel", channel()).put("pin", pinVer())
            .put("flavor", flavor()).put("flavorPref", flavorPref()).put("only36", only36()).put("wantFlavor", wantFlavor())
            .put("lastCheck", prefs().getLong("lastCheck", 0)).put("lastAutoCheck", prefs().getLong("lastAutoCheck", 0)).put("checkedOnce", checkedOnce).put("checking", checking).put("error", lastError).put("items", a)
            .put("verify", lastVerify == null ? JSONObject.NULL : lastVerify);
    }

    /** 换安装包方案。只能 36 的机器要切 28：拒绝（装上去系统也不认）。返回 null = 已切，否则是拒绝的原因 */
    synchronized String setFlavor(String want) {
        if (!want.equals("auto") && !want.equals("28") && !want.equals("36")) return Tr.t("未知的安装包方案");
        if (want.equals("28") && !only36().isEmpty())
            return Tr.t("这台机器的系统已经不让装 targetSdk 28 的版本，切过去会装不上，所以没有切换。") + "\n" + only36();
        if (want.equals(flavorPref())) return null;
        // 已提交给 pm 的静默安装或尚未弹出确认框的交接无法撤回；已处于待用户确认态的系统会话须确认系统撤销成功后才允许切换。
        recoverEndedSessionLocked();
        if (activeApkClaim != null && activeApkClaim.handedOff) {
            if (!tryReleaseAwaitingApkClaimLocked()) return Tr.t("正在安装");
        }
        appPlanGen++;
        prefs().edit().putString("flavor", want).remove("appStaged").remove("appInstallSession").apply();
        Log.i(TAG, "安装包方案 → " + want + "（要下 " + wantFlavor() + "，装着 " + flavor() + "，gen=" + appPlanGen + "）");
        // 要的和装着的不一样：马上查一次，查到就照自动更新的规则下（用户在设置页点「安装」走系统确认）
        // 在途的文件由持有者在提交或交接前按代次丢弃并重查，不能在校验中途删除。
        boolean moving = "downloading".equals(app.state) || appInstalling();
        if (!moving) {
            if (app.file != null && (app.patchMeta != null || !app.file.getName().endsWith("-" + wantFlavor() + ".apk"))) {
                app.file.delete();
                app.file = null;
                app.url = null;
                app.patchMeta = null;
                app.patchSig = null;
            }
            appWaiting = false;
            appWaitingUser = false;
            app.set("unknown", "");
        }
        try { ctx.getSystemService(NotificationManager.class).cancel(21); } catch (Exception ignored) { /* 通知可能已取消 */ }
        checkAsync(true);
        return null;
    }

    void set(JSONObject req) { set(req, "?"); }
    // 换渠道那条线程还在跑（可能在等用户确认降级）：自动更新别插进来，也不接第二次换渠道
    private final java.util.concurrent.atomic.AtomicBoolean switching = new java.util.concurrent.atomic.AtomicBoolean();

    /** who：发起方（Priv.caller 认的，只作对话框里的参考） */
    void set(JSONObject req, String who) {
        if (req.has("auto")) { prefs().edit().putBoolean("auto", req.optBoolean("auto", true)).apply(); syncAutoMarker(); }
        if (req.has("ghProxy")) setGhProxy(req.optBoolean("ghProxy", false));
        String ch = req.optString("channel", ""), pv = req.optString("version", "").trim();
        boolean switched = (ch.equals("stable") || ch.equals("latest")) && !ch.equals(channel());
        String pin = pinVer();
        // 固定版本：换到 pinned、或换固定的版本号都算「明说要这一版」
        if (ch.equals("pinned") && pv.matches("\\d+\\.\\d+\\.\\d+[\\w.+-]*") && (!"pinned".equals(channel()) || !pv.equals(pinVer()))) {
            pin = pv; switched = true;
        }
        if (!switched) return;
        // 同一时间只换一次：上一次还在等确认就不接新的
        if (!switching.compareAndSet(false, true)) { Log.i("cccodroid", "上一次换渠道还没完，这次不接"); return; }
        final String toCh = ch, toPin = pin;
        final String prevCh = prefs().getString("channel", "stable"), prevPin = prefs().getString("pin", "");
        // 换渠道是用户明说要哪个版本：先探测目标版本、确认降级通过后再改偏好和 claude.*，避免 60s 确认窗内污染全局状态与并发 upd-check
        new Thread(() -> {
            boolean preserveError = false;
            try {
                String to;
                if ("pinned".equals(toCh)) {
                    refreshCurrent();
                    to = toPin;
                } else {
                    synchronized (claudeCheckLock) {
                        refreshCurrent();
                        to = probeClaudeOnline(toCh);
                    }
                }
                // 只按版本判，不看状态：「安装中」时状态不更新，以前借这个跳过确认直接写盘（10-31 七轮核验）
                boolean down = claudeDowngrade(to);
                // 换渠道 / 固定版本落到比已装的旧：和 upd_apply 指定旧版本一样要用户点头（10-31 四轮复核：这是降级的另一条路）
                if (down && !Priv.confirm(Tr.f("把 Claude Code 降级到 {0}", to), who, "upd:" + to)) {
                    Log.i("cccodroid", "没有允许降级到 " + to + "，设置不变");
                } else if ("pinned".equals(toCh)) {
                    if (toPin.equals(claude.current)) {
                        prefs().edit().putString("channel", toCh).putString("pin", toPin).commit();
                        checkClaude();
                    } else {
                        // 固定到指定版本需先真正切换成功再落盘偏好：避免下载或安装报错时下拉框提前停在「固定 x.y.z」与实际已装版本脱节
                        boolean okInstall;
                        synchronized (Updater.this) {
                            if ("downloading".equals(claude.state) || "installing".equals(claude.state)) okInstall = false;
                            else { claude.set("installing", ""); okInstall = true; }
                        }
                        if (okInstall && installClaude(toPin) && toPin.equals(claude.current)) {
                            prefs().edit().putString("channel", toCh).putString("pin", toPin).commit();
                            checkClaude();
                        } else {
                            prefs().edit().putString("channel", prevCh).putString("pin", prevPin).commit();
                            preserveError = true; // 保留 installClaude 写下的明确错误提示，不让后续 checkClaude 把错误冲掉
                        }
                    }
                } else {
                    prefs().edit().putString("channel", toCh).putString("pin", toPin).commit();
                    checkClaude();
                    if ("available".equals(claude.state)) apply("claude", true, to);   // 装的就是确认过的这一版
                }
            } catch (Exception ex) {
                // 查不到版本（断网）：stable / latest 的选择照样记下（比已装的旧时 claudeOlder 会挡住自动更新）；固定版本不查网，到不了这里
                if (!"pinned".equals(toCh)) { prefs().edit().putString("channel", toCh).commit(); }
                claude.set("error", Tr.t("连不上 downloads.claude.ai：") + ex.getMessage());
                preserveError = true;
            } finally {
                boolean needRecheck = pendingClaudeRecheck;
                pendingClaudeRecheck = false;
                switching.set(false);
                if (needRecheck && !preserveError) {
                    try { checkClaude(); } catch (Exception ignored) {}
                }
            }
        }, "upd-channel").start();
    }

    private void refreshCurrent() {
        String eff = HotPatch.activeVersion(ctx, env.files);
        if (eff != null && !eff.isEmpty()) app.current = eff;
        else { try { app.current = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0).versionName; } catch (Exception ignored) {} }
        String b = installedDevkitBase();
        devkit.current = !b.isEmpty() ? tagOf(b) : !installedDevkitSha().isEmpty() ? Tr.t("本地安装") : env.devkitReady() ? Tr.t("未知") : "";
        try {
            File curLink = new File(env.home, ".local/share/cccodroid/claude/current");
            claude.current = new File(curLink, "claude").isFile() ? new File(Os.readlink(curLink.getPath())).getName() : "";
        } catch (Exception e) { claude.current = ""; }
    }

    /**
     * 已装工具包来自哪个 Release 目录；离线装的、早期版本装的没有记录，返回空串。
     * 以前这里拿本 APK 内置的钉子兜底 —— 错的：APK 升级后钉子换成新版，旧工具包就被当成新版，显示"已是最新"而内容还是旧的。
     */
    String installedDevkitBase() { return env.devkitInfo().optString("base", ""); }
    private String installedDevkitSha() { return env.devkitInfo().optString("sha256", ""); }
    /** 同一个文件在 dl.cccodroid.net 上的地址：GitHub 下得不顺时接着续传（内容照样核 sha256） */
    static String devkitMirror(String base, String file) { return Installer.DEVKIT_MIRROR + tagOf(base) + "/" + file; }
    /** 小清单与签名文件（modules.json / devkit.lock.json / *.sig）在主站 Cloudflare 双栈边缘上的镜像地址 */
    static String devkitCfMirror(String base, String file) { return MIRROR + "/devkit/" + tagOf(base) + "/" + file; }

    /** 本 APK 绑定的那一版工具包的清单（assets/devkit-pin.json，打包时从 Release 的 devkit.lock.json 摘出来）。
     *  首装从镜像下、本地文件认身份，都拿它当准：校验值跟着 APK 走，不靠下载来源 */
    static JSONObject devkitPin(Context c) {
        try (java.io.InputStream in = c.getAssets().open("devkit-pin.json")) {
            return new JSONObject(new String(readAll(in), StandardCharsets.UTF_8));
        } catch (Exception e) { return null; }
    }

    /** 校验随包内置的 devkit-modules.json 与钉子里的字节数和 sha256 是否完全一致 */
    static byte[] verifyPinnedModules(byte[] raw, long wantBytes, String wantSha) {
        if (raw == null || wantSha == null || wantSha.isEmpty()) return null;
        if (wantBytes > 0 && raw.length != wantBytes) return null;
        try {
            String got = Installer.hex(java.security.MessageDigest.getInstance("SHA-256").digest(raw));
            return wantSha.equals(got) ? raw : null;
        } catch (Exception e) { return null; }
    }

    static byte[] verifyPinnedModules(byte[] raw, JSONObject pin) {
        if (raw == null || pin == null) return null;
        JSONObject pm = pin.optJSONObject("modules");
        return pm == null ? null : verifyPinnedModules(raw, pm.optLong("bytes", -1), pm.optString("sha256", ""));
    }

    /** 读取 APK 内置的模块清单（assets/devkit-modules.json，首装选模块零网络请求，彻底消除 ~0.1 MB 前置卡死） */
    static byte[] devkitPinnedModules(Context c, JSONObject pin) {
        if (c == null || pin == null || pin.optJSONObject("modules") == null) return null;
        try (java.io.InputStream in = c.getAssets().open("devkit-modules.json")) {
            return verifyPinnedModules(readAll(in), pin);
        } catch (Exception e) { return null; }
    }

    /**
     * 本地工具包文件是哪一版：拿它的 sha256（gz 或 tar 都行）对已知清单 —— 本 APK 自带的钉子、刚查到的最新版、
     * GitHub 上最近几个 devkit-* 的 devkit.lock.json。认出来返回 {tag, base, target, compat, sha256(gz), tarSha256}；
     * 认不出（自己构建的、来路不明的、没网查不了）返回 null，由调用方决定要不要让用户硬装。
     */
    JSONObject identifyDevkit(String sha) {
        JSONObject pin = devkitPin(ctx);
        JSONObject hit = matchLock(pin, sha, pin != null ? pin.optString("base") : "");
        if (hit != null) return hit;
        // 整段有个总预算：以前最多顺序翻 8 个 release、每个两份文件、各自 20+60 秒超时还要换镜像再来一遍，
        // 网差时界面能卡在「识别中」十几分钟、没法取消（0.6.9 审计 200-14-07）。超了就按认不出处理，调用方有兜底
        long deadline = System.nanoTime() + IDENTIFY_BUDGET_MS * 1_000_000L;
        try {
            JSONArray rels = new JSONArray(new String(Installer.httpGetSmall(feed(), msLeft(deadline)), StandardCharsets.UTF_8));
            int n = 0;
            for (int i = 0; i < rels.length() && n < 8; i++) {
                JSONObject r = rels.getJSONObject(i);
                String tag = r.optString("tag_name");
                if (r.optBoolean("draft") || !tag.startsWith("devkit-")) continue;
                n++;
                String base = "https://github.com/" + REPO + "/releases/download/" + tag + "/";
                try {
                    // 线上清单要验过签才拿来认本地文件：只靠 TLS 的话，换掉清单就能让自制工具包显示成「已发布的版本」（审查 10-29 低8）
                    byte[] lb = Installer.httpGetSmall(base + "devkit.lock.json", msLeft(deadline));
                    if (!lockSigned(base, lb, deadline)) continue;
                    hit = matchLock(new JSONObject(new String(lb, StandardCharsets.UTF_8)), sha, base);
                    if (hit != null) return hit;
                } catch (Exception ignored) {}
                if (deadline - System.nanoTime() <= 0) { Log.i(TAG, "identifyDevkit: 超过 " + IDENTIFY_BUDGET_MS / 1000 + " 秒没认出来，按认不出处理"); break; }
            }
        } catch (Exception e) { Log.i(TAG, "identifyDevkit: 查不了线上清单 " + e); }
        return null;
    }
    static final long IDENTIFY_BUDGET_MS = 30000;
    /** 预算还剩多少毫秒（至少 1）；已经用完就抛，让当前这一步直接放弃 */
    private static int msLeft(long deadline) throws IOException {
        long left = (deadline - System.nanoTime()) / 1_000_000L;
        if (left <= 0) throw new IOException("identify budget exhausted");
        return (int) Math.min(left, Integer.MAX_VALUE);
    }

    private static JSONObject matchLock(JSONObject lock, String sha, String base) {
        if (lock == null || sha == null) return null;
        JSONObject gz = lock.optJSONObject("gz"), tar = lock.optJSONObject("tar");
        String gzSha = gz != null ? gz.optString("sha256") : "", tarSha = tar != null ? tar.optString("sha256") : "";
        if (!sha.equals(gzSha) && !sha.equals(tarSha)) return null;
        try {
            return new JSONObject().put("tag", tagOf(base)).put("base", base).put("target", lock.optString("target"))
                .put("compat", lock.optInt("compat", 1)).put("sha256", gzSha).put("tarSha256", tarSha);
        } catch (Exception e) { return null; }
    }

    /** 能不能装到本 APK 上：包名对得上、接口版本一致。返回不能装的原因，能装返回 null */
    String devkitIncompatible(JSONObject id) {
        if (id == null) return null;
        if (!ctx.getPackageName().equals(id.optString("target")) || id.optInt("compat", 1) != DEVKIT_COMPAT)
            return Tr.f("{0} 与本版 cccodroid 不兼容", id.optString("tag"));
        return null;
    }

    /** 线上检查与自动暂存的最低版本基线：已装的与本 APK 钉的工具包取较新者 */
    static String devkitFloorOf(String installedTag, String pinTag) {
        String floor = null;
        for (String f : new String[] { installedTag, pinTag })
            if (f != null && f.startsWith("devkit-") && (floor == null || cmpVer(f.substring(7), floor.substring(7)) > 0)) floor = f;
        return floor;
    }

    /** 暂存待装的工具包是否已过期（标签非法，或比线上/APK 基线 floor 旧） */
    static boolean stagedDevkitOutdated(String stagedTag, String floorTag) {
        if (stagedTag == null || !stagedTag.startsWith("devkit-")) return true;
        return floorTag != null && floorTag.startsWith("devkit-") && cmpVer(stagedTag.substring(7), floorTag.substring(7)) < 0;
    }

    /** 已有 ready 暂存包时是否继续保留：仅当暂存包版本 >= 线上 best 时保留，否则允许被验过签的新版计划替换 */
    static boolean stagedKeepsOver(String stagedTag, String bestTag) {
        if (stagedTag == null || !stagedTag.startsWith("devkit-")) return false;
        if (bestTag == null || !bestTag.startsWith("devkit-")) return true;
        return cmpVer(stagedTag.substring(7), bestTag.substring(7)) >= 0;
    }

    /**
     * 实际安装（本地包 / 手动装 / 修复）时是否构成降级：返回被降级的基准 tag，不构成降级返回 null。
     * · 修复（repairing=true）重装当前已装同版本绝不算降级（哪怕已装版本比新 APK 钉子旧）；
     * · 已知当前已装版本 installedTag 时，以真实已装版本为准（从 10.28 本地升到 11.21.1 是升级而非降级）；
     * · 已装版本未知时，退回以本 APK 钉子 pinTag 兜底防回退（0.6.9 审计 14-03）。
     */
    static String downgradeFloorForInstall(String targetTag, String installedTag, String pinTag, boolean repairing) {
        if (targetTag == null || !targetTag.startsWith("devkit-")) return null;
        boolean hasInstalled = installedTag != null && installedTag.startsWith("devkit-");
        if (hasInstalled) {
            if (repairing && targetTag.equals(installedTag)) return null;
            return cmpVer(targetTag.substring(7), installedTag.substring(7)) < 0 ? installedTag : null;
        }
        if (repairing && pinTag != null && targetTag.equals(pinTag)) return null;
        if (pinTag != null && pinTag.startsWith("devkit-") && cmpVer(targetTag.substring(7), pinTag.substring(7)) < 0) return pinTag;
        return null;
    }

    private String devkitFloor() {
        JSONObject pin = devkitPin(ctx);
        return devkitFloorOf(tagOf(installedDevkitBase()), pin != null ? pin.optString("tag", "") : "");
    }

    /** 比基准 floor 旧的工具包要用户点头才装（和 Claude Code 降级同一个规矩）：不静默拒绝 —— 问了，用户不点就不装 */
    private boolean allowDevkitDowngrade(String tag, String floor, String who) {
        if (floor == null) return true;
        if (Priv.confirm(Tr.f("把开发工具包降级到 {0}（现在装的是 {1}）", tag, floor), who, "devkit:" + tag)) return true;
        Log.w(TAG, "用户没有允许把开发工具包降级到 " + tag);
        return false;
    }

    /** 更新卡片的「从本地文件安装」：在 MainActivity 的线程里调，进度打到安装界面。id 为 null = 用户确认过硬装 */
    void applyLocalDevkit(Installer ins, Installer.Source src, long total, boolean gzip, String sha, JSONObject id) throws Exception {
        if (devkitMoving() || appInstalling()) throw new IOException(Tr.t("工具包正在下载或安装，等它结束再试"));
        // 本地文件也能装旧版（0.6.9 审计 14-03）：认得出是哪一版、又比当前已装（未知时按 APK 钉子）旧，就要用户点头
        String tag = id != null ? id.optString("tag") : "";
        JSONObject pin = devkitPin(ctx);
        String floor = downgradeFloorForInstall(tag, tagOf(installedDevkitBase()), pin != null ? pin.optString("tag", "") : "", false);
        if (floor != null && !allowDevkitDowngrade(tag, floor, Tr.t("从本地文件安装开发工具包")))
            throw new IOException(Tr.f("{0} 比现在装着的开发工具包旧，没有安装", tag));
        final String prevDevkitState, prevDevkitMsg;
        synchronized (this) {
            if (devkitMoving() || appInstalling()) throw new IOException(Tr.t("工具包正在下载或安装，等它结束再试"));
            prevDevkitState = devkit.state;
            prevDevkitMsg = devkit.message;
            devkitVerifyGen++;
            devkit.set("installing", "");
        }
        GatewayService.pause(true);
        try {
            for (int i = 0; i < 40 && (GatewayService.hasLiveGatewayProcess() || pingGateway()); i++) Thread.sleep(250);
            ensureGatewayStoppedForReplace(GatewayService.hasLiveGatewayProcess(), pingGateway(), Tr.t("有任务正在跑，等它结束再装"));
            String base = id != null ? id.optString("base") : "";
            String gzSha = id != null && !id.optString("sha256").isEmpty() ? id.optString("sha256") : sha;
            String tarSha = id != null ? id.optString("tarSha256", null) : null;
            ins.installDevkit(src.open(), total, gzip, base, gzSha, tarSha);
            refreshCurrent();
            devkit.set("uptodate", id != null ? "" : Tr.t("本地文件（未核对来源）"));
            Ledger.add(env, "install", true, Tr.t("从本地文件装上 ") + (id != null ? id.optString("tag") : sha.substring(0, 12)),
                new JSONObject().put("sha256", gzSha).put("verified", id != null));
        } catch (GatewayStopTimeoutException stopEx) {
            devkit.set(prevDevkitState, prevDevkitMsg != null && !prevDevkitMsg.isEmpty() ? prevDevkitMsg : stopEx.getMessage());
            throw stopEx;
        } catch (Exception e) {
            devkit.set("error", e.getMessage());
            Ledger.add(env, "install", false, Tr.t("本地安装失败：") + e.getMessage(), null);
            throw e;
        } finally {
            GatewayService.pause(false);
            releaseApp();
        }
    }

    private String pinnedDevkitBase() {
        try (java.io.InputStream in = ctx.getAssets().open("devkit-sources.txt")) {
            return new String(readAll(in), StandardCharsets.UTF_8).trim().split("\\s+")[0];
        } catch (Exception e) { return ""; }
    }
    static String tagOf(String base) {
        java.util.regex.Matcher m = java.util.regex.Pattern.compile("/download/([^/]+)/?$").matcher(base == null ? "" : base);
        return m.find() ? m.group(1) : "";
    }

    // ── 检查 ───────────────────────────────────────────────────────────
    /** 后台线程里跑。manual=true：用户点的"检查更新"——只查不自动装大件；auto 模式下顺带按规则自动下载/安装 */
    void checkAsync(boolean manual) {
        synchronized (this) {
            if (checking) {
                pendingRecheck = true;
                pendingRecheckManual |= manual;
                return;
            }
            checking = true;
        }
        new Thread(() -> {
            try {
                check(manual);
            } finally {
                boolean again;
                boolean againManual;
                synchronized (this) {
                    checking = false;
                    again = pendingRecheck;
                    againManual = pendingRecheckManual;
                    pendingRecheck = false;
                    pendingRecheckManual = false;
                }
                if (again) checkAsync(againManual);
            }
        }, "upd-check").start();
    }

    /** 当前内存与磁盘上是否已经有一份校验通过且与目标方案一致的 ready 候选（离线或遇旧列表时不抹掉它） */
    private boolean hasValidReadyAppCandidateLocked() {
        if (!"ready".equals(app.state) || app.file == null || app.latest == null || app.latest.isEmpty()) return false;
        String want = wantFlavor(), cur = flavor();
        if (app.patchMeta != null) {
            return want.equals(cur) && isReadyHotpatch(app.file, app.size, app.sha);
        }
        return !want.equals(cur)
            ? want.equals(app.candFlavor) && isReadyApk(app.file, app.size, app.sha)
            : want.equals(app.candFlavor) && cmpVer(app.latest, app.current) > 0 && isReadyApk(app.file, app.size, app.sha);
    }

    static boolean shouldSelectSwapApk(boolean isHotTag, boolean wantSwap, String releaseVer, String baseApkVer) {
        return !isHotTag && wantSwap && releaseVer != null && !releaseVer.isEmpty()
            && baseApkVer != null && !baseApkVer.isEmpty() && cmpVer(releaseVer, baseApkVer) >= 0;
    }

    static boolean stagedAppKeepsOver(
            boolean hasValidReady, boolean stagedIsHotpatch, String stagedFlavor,
            String wantFlavor, String curFlavor, String stagedLatest, String remoteVer) {
        if (!hasValidReady || stagedLatest == null || stagedLatest.isEmpty()) return false;
        boolean wantSwap = wantFlavor != null && !wantFlavor.equals(curFlavor);
        if (wantSwap) {
            if (stagedIsHotpatch || !wantFlavor.equals(stagedFlavor)) return false;
        } else if (!stagedIsHotpatch && (wantFlavor == null || !wantFlavor.equals(stagedFlavor))) {
            return false;
        }
        if (remoteVer == null || remoteVer.isEmpty()) return true;
        return cmpVer(stagedLatest, remoteVer) >= 0;
    }

    private void check(boolean manual) {
        try {
            lastError = "";
            refreshCurrent();
            String[] ghErr = new String[1];
            JSONArray[] lists = fetchLists(ghErr);
            JSONArray rels = lists[0];
            boolean mirror = false;
            if (rels == null) {
                lastError = Tr.t("连不上 GitHub：") + ghErr[0];
                rels = lists[1];
                mirror = rels != null;
                // GitHub 不通：应用本身改看镜像的发布列表；工具包没有镜像，如实说查不了（别报成"已是最新"）
                // 持锁并避让 downloading/installing/verifying/ready，防止离线定时检查击穿校验与安装互斥
                synchronized (this) {
                    if (rels == null && canOverwriteAppOnCheck(app.state, appWaiting, devkitMoving()) && !hasValidReadyAppCandidateLocked()) {
                        app.set("error", lastError);
                    }
                    if ("verifying".equals(devkit.state)) {
                        recheckDevkit = true;
                    } else if (canOverwriteDevkitOnCheck(devkit.state)) {
                        if (pinnedInstalled()) devkit.set("uptodate", Tr.t("已是本应用配套的版本（GitHub 连不上，暂时查不了更新的）"));
                        else devkit.set("error", lastError);
                    }
                }
            }
            if (rels != null) {
                try { checkApp(rels); if (mirror && !"error".equals(app.state)) app.message = app.message.isEmpty() ? Tr.t("来自 cccodroid.net 镜像") : app.message + Tr.t(" · 来自 cccodroid.net 镜像"); }
                catch (Exception e) {
                    synchronized (this) {
                        if (canOverwriteAppOnCheck(app.state, appWaiting, devkitMoving()) && !hasValidReadyAppCandidateLocked()) {
                            app.set("error", e.getMessage());
                        }
                    }
                }
                // 首装还没完成（工具包没装好）就别查工具包：那时读不到已装的模块，planModules 会按「整包用户」规划成全部模块，
                // 自动更新在 Wi‑Fi 下把它们全下好，首装刚按勾选装完，启动流程又把这份「已下载的更新」装上 —— 勾了两个、装了八个（群友 10-24）
                if (!env.devkitReady()) {
                    synchronized (this) {
                        if (canOverwriteDevkitOnCheck(devkit.state)) devkit.set("uptodate", Tr.t("首次安装进行中"));
                    }
                } else if (!mirror) {
                    try { checkDevkit(rels); }
                    catch (Exception e) {
                        synchronized (this) {
                            if (canOverwriteDevkitOnCheck(devkit.state)) devkit.set("error", e.getMessage());
                        }
                    }
                }
            }
            if (switching.get()) {
                pendingClaudeRecheck = true;
            } else {
                try { checkClaude(); } catch (Exception e) {
                    synchronized (this) {
                        if (canOverwriteClaudeOnCheck(claude.state)) claude.set("error", Tr.t("连不上 downloads.claude.ai：") + e.getMessage());
                    }
                }
            }
            long now = System.currentTimeMillis();
            android.content.SharedPreferences.Editor ed = prefs().edit().putLong("lastCheck", now);
            if (!manual) ed.putLong("lastAutoCheck", now);
            ed.apply();
            if (auto() && !manual && env.devkitReady()) autoApply();      // 首装期间不自动装任何东西，Claude Code 也由首装流程来装
            releaseApp();         // 工具包停在"已下载"没去装（比如有任务在跑）时，别让 APK 一直等着
        } finally {
            checkedOnce = true;
        }
    }

    /**
     * 发布列表三条线同时问：GitHub（App + 工具包）、cccodroid.net 与 dl.cccodroid.net（只有 App，由 GitHub 定时生成）。
     * 以前先等 GitHub 连接 20 秒 + 读 60 秒超时才看镜像，不开代理的网络里一次检查要卡一分多钟（群友 10-31）。
     * GitHub 通了就用它（镜像可能晚几分钟）；GitHub 报错立刻看镜像；GitHub 一直挂着，最多等它 15 秒，镜像有了就先用镜像。
     * 返回 {GitHub 的列表, 镜像的列表}，没取到的是 null
     */
    private JSONArray[] fetchLists(String[] ghErr) {
        final String[] urls = { feed(), MIRROR + "/dl/releases.json", DL + "/dl/releases.json" };
        final JSONArray[] got = new JSONArray[3];
        final String[] err = new String[3];
        final boolean[] fin = new boolean[3];
        final Object lk = new Object();
        for (int i = 0; i < 3; i++) {
            final int k = i;
            Thread t = new Thread(() -> {
                JSONArray a = null; String e = null;
                try { a = new JSONArray(new String(Installer.httpGetSmall(urls[k]), StandardCharsets.UTF_8)); }
                catch (Exception x) { e = String.valueOf(x.getMessage()); }
                synchronized (lk) { got[k] = a; err[k] = e; fin[k] = true; lk.notifyAll(); }
            }, "upd-feed-" + i);
            t.setDaemon(true);
            t.start();
        }
        long t0 = android.os.SystemClock.elapsedRealtime();
        synchronized (lk) {
            for (;;) {
                long el = android.os.SystemClock.elapsedRealtime() - t0;
                boolean mirOk = got[1] != null || got[2] != null, mirDone = mirOk || fin[1] && fin[2];
                // GitHub 通了就用；GitHub 失败且镜像都有结果了就收；GitHub 挂过 15 秒、镜像确实拿到了列表才不等它。
                // 镜像都不通时得接着等 GitHub（慢但能通的梯子），不能 15 秒就放弃
                if (got[0] != null || fin[0] && mirDone || el >= 15000 && mirOk || el >= 90000) break;
                try { lk.wait(250); } catch (InterruptedException e) { break; }
            }
            ghErr[0] = fin[0] ? err[0] : Tr.t("超时");
            JSONArray mir = got[1];
            if (mir == null || got[2] != null && cmpVer(latestApp(got[2]), latestApp(mir)) > 0) mir = got[2];
            Log.i(TAG, "发布列表：GitHub " + (got[0] != null ? "通" : fin[0] ? "不通" : "未回") + "，镜像 " + (got[1] != null ? "通" : "-") + "/" + (got[2] != null ? "通" : "-"));
            return new JSONArray[]{ got[0], mir };
        }
    }

    /** 列表里最新的 App / 热更版本号（不带 v / hotpatch-v），没有返回 "0" */
    static String latestApp(JSONArray rels) {
        String best = "0";
        for (int i = 0; i < rels.length(); i++) {
            JSONObject r = rels.optJSONObject(i);
            if (r == null || r.optBoolean("draft")) continue;
            String ver = appTagVersion(r.optString("tag_name"));
            if (ver != null && cmpVer(ver, best) > 0) best = ver;
        }
        return best;
    }

    static String appTagVersion(String tag) {
        if (tag == null) return null;
        if (tag.matches(APP_TAG_RE)) return tag.substring(1);
        if (tag.matches(HOTPATCH_TAG_RE)) return tag.substring("hotpatch-v".length());
        return null;
    }

    private static JSONObject findAsset(JSONArray assets, String name) {
        if (assets == null || name == null) return null;
        for (int i = 0; i < assets.length(); i++) {
            JSONObject a = assets.optJSONObject(i);
            if (a != null && name.equals(a.optString("name"))) return a;
        }
        return null;
    }

    private static final class SignedMetaPair {
        final byte[] metaBytes;
        final String sigText;
        SignedMetaPair(byte[] metaBytes, String sigText) {
            this.metaBytes = metaBytes;
            this.sigText = sigText;
        }
    }

    static int hotpatchBudgetLeftMs(long deadlineNs) throws IOException {
        long left = (deadlineNs - System.nanoTime()) / 1_000_000L;
        if (left <= 0) throw new IOException(Tr.t("超时"));
        return (int) Math.min(8000L, Math.max(1L, left));
    }

    /** 按同一来源成对拉取热更清单与签名（单文件严格限 64 KiB / 4 KiB，共享总时间预算且无保底下限），并现场初核签名防单源半同步错配 */
    private static SignedMetaPair fetchHotpatchPair(String tag, JSONObject metaAsset, JSONObject sigAsset, long deadlineNs) throws IOException {
        String metaPrimary = metaAsset != null ? metaAsset.optString("browser_download_url", "") : "";
        String sigPrimary = sigAsset != null ? sigAsset.optString("browser_download_url", "") : "";
        String ghMeta = "https://github.com/" + REPO + "/releases/download/" + tag + "/" + HotPatch.META_ASSET;
        String ghSig = "https://github.com/" + REPO + "/releases/download/" + tag + "/" + HotPatch.SIG_ASSET;
        java.util.List<String[]> pairs = new java.util.ArrayList<>();
        if (!metaPrimary.isEmpty() && !sigPrimary.isEmpty() && (!metaPrimary.equals(ghMeta) || !sigPrimary.equals(ghSig))) {
            pairs.add(new String[] { metaPrimary, sigPrimary });
        }
        pairs.add(new String[] { ghMeta, ghSig });
        pairs.add(new String[] { MIRROR + "/dl/" + tag + "/" + HotPatch.META_ASSET, MIRROR + "/dl/" + tag + "/" + HotPatch.SIG_ASSET });
        pairs.add(new String[] { DL + "/dl/" + tag + "/" + HotPatch.META_ASSET, DL + "/dl/" + tag + "/" + HotPatch.SIG_ASSET });
        IOException last = null;
        for (int i = 0; i < pairs.size(); i++) {
            String[] p = pairs.get(i);
            try {
                hotpatchBudgetLeftMs(deadlineNs);
                byte[] mb = Installer.httpGetSmallDeadline(p[0], deadlineNs, HotPatch.MAX_META_BYTES);
                String sig = new String(Installer.httpGetSmallDeadline(p[1], deadlineNs, HotPatch.MAX_SIG_BYTES), StandardCharsets.UTF_8);
                hotpatchBudgetLeftMs(deadlineNs);
                if (!HotPatch.verifySignature(mb, sig)) {
                    throw new IOException("热更新清单签名校验失败");
                }
                return new SignedMetaPair(mb, sig);
            } catch (IOException e) {
                last = e;
                if ((deadlineNs - System.nanoTime()) <= 0) break;
            }
        }
        throw last != null ? last : new IOException("fetch hotpatch manifest failed");
    }

    // 先在锁外拉取并验签可能存在的热更小清单，再持锁复核代次与方案并原子提交到 app，避免阻塞 status() 轮询（05-008）
    private void checkApp(JSONArray rels) throws Exception {
        final long myGen;
        final String curVer, want, curFlavor, name;
        final boolean hadValidReady, readyIsHot;
        final String readyLatest, readyFlavor;
        synchronized (this) {
            recoverEndedSessionLocked();
            if (!canOverwriteAppOnCheck(app.state, appWaiting, devkitMoving()) || appInstalling()) return;
            myGen = appPlanGen;
            curVer = app.current;
            want = wantFlavor();
            curFlavor = flavor();
            name = apkName(want);
            hadValidReady = hasValidReadyAppCandidateLocked();
            readyIsHot = app.patchMeta != null;
            readyLatest = app.latest;
            readyFlavor = app.candFlavor;
        }
        PackageInfo me = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0);
        long myCode = versionCode(me);
        String myApkVer = me.versionName == null ? "" : me.versionName;
        boolean wantSwap = !want.equals(curFlavor);
        boolean allowRepair = !HotPatch.isActive(ctx, env.files);
        long metaDeadline = System.nanoTime() + HOTPATCH_META_BUDGET_MS * 1_000_000L;
        IOException firstHotErr = null;

        java.util.List<JSONObject> cands = new java.util.ArrayList<>();
        for (int i = 0; i < rels.length(); i++) {
            JSONObject r = rels.optJSONObject(i);
            if (r == null || r.optBoolean("draft")) continue;
            if (appTagVersion(r.optString("tag_name")) != null) cands.add(r);
        }
        java.util.Collections.sort(cands, new java.util.Comparator<JSONObject>() {
            @Override public int compare(JSONObject a, JSONObject b) {
                String va = appTagVersion(a.optString("tag_name")), vb = appTagVersion(b.optString("tag_name"));
                int c = cmpVer(vb, va);
                if (c != 0) return c;
                // 同版本号并存时，非换方案优先看带热更的，换方案优先看完整 APK
                boolean ha = a.optString("tag_name").startsWith("hotpatch-v");
                boolean hb = b.optString("tag_name").startsWith("hotpatch-v");
                return ha == hb ? 0 : (wantSwap ? (ha ? 1 : -1) : (ha ? -1 : 1));
            }
        });

        for (int i = 0; i < cands.size(); i++) {
            synchronized (this) {
                if (appPlanGen != myGen || !want.equals(wantFlavor())) return;
            }
            JSONObject r = cands.get(i);
            String tag = r.optString("tag_name");
            String ver = appTagVersion(tag);
            boolean isHotTag = tag.startsWith("hotpatch-v");
            if (wantSwap && isHotTag) continue;
            int c = cmpVer(ver, curVer);
            boolean swap = shouldSelectSwapApk(isHotTag, wantSwap, ver, myApkVer);
            if (!swap && c <= 0) {
                if (firstHotErr != null) {
                    if (stagedAppKeepsOver(hadValidReady, readyIsHot, readyFlavor, want, curFlavor, readyLatest, ver)) return;
                    throw firstHotErr;
                }
                commitAppUptodate(curVer, myGen, want);
                return;
            }
            if (stagedAppKeepsOver(hadValidReady, readyIsHot, readyFlavor, want, curFlavor, readyLatest, ver)) {
                return;
            }
            JSONArray as = r.optJSONArray("assets");
            // 1) 不需要切换 28/36 方案时，优先尝试经 Ed25519 签名且兼容本机 APK versionCode 的轻量热更包
            if (!wantSwap && c > 0) {
                JSONObject metaAsset = findAsset(as, HotPatch.META_ASSET);
                JSONObject sigAsset = findAsset(as, HotPatch.SIG_ASSET);
                JSONObject archAsset = findAsset(as, HotPatch.ARCHIVE_ASSET);
                if (metaAsset != null && sigAsset != null && archAsset != null) {
                    try {
                        SignedMetaPair pair = fetchHotpatchPair(tag, metaAsset, sigAsset, metaDeadline);
                        hotpatchBudgetLeftMs(metaDeadline);
                        HotPatch.Meta meta = HotPatch.verifyMeta(pair.metaBytes, pair.sigText, Ed25519.INDEX_PUBKEY_B64,
                            ctx.getPackageName(), myCode, myApkVer, tag, HotPatch.readFloor(ctx, myCode), true, allowRepair);
                        long assetSize = archAsset.optLong("size", meta.archiveBytes);
                        if (assetSize > 0 && assetSize != meta.archiveBytes) {
                            throw new IOException("热更归档大小与签名清单不一致");
                        }
                        String d = archAsset.optString("digest", "");
                        if (d.startsWith("sha256:") && !meta.archiveSha.equals(d.substring(7).toLowerCase(java.util.Locale.ROOT))) {
                            throw new IOException("热更归档 digest 与签名清单不一致");
                        }
                        String primary = archAsset.getString("browser_download_url");
                        String gh = "https://github.com/" + REPO + "/releases/download/" + tag + "/" + HotPatch.ARCHIVE_ASSET;
                        String alt = primary.equals(gh) ? MIRROR + "/dl/" + tag + "/" + HotPatch.ARCHIVE_ASSET : gh;
                        String alt2 = DL + "/dl/" + tag + "/" + HotPatch.ARCHIVE_ASSET;
                        File f = new File(env.files, "updates/cccodroid-hotpatch-" + meta.version + ".tar.gz");
                        String mb = String.format(java.util.Locale.ROOT, "%.1f MB", meta.archiveBytes / 1048576.0);
                        String note = Tr.f("热更新 · {0}", mb) + (r.optBoolean("prerelease") ? " · " + Tr.t("预览版") : "");
                        boolean ready = isReadyHotpatch(f, meta.archiveBytes, meta.archiveSha);
                        synchronized (this) {
                            if (appPlanGen != myGen || !want.equals(wantFlavor()) || !want.equals(flavor())
                                    || !canOverwriteAppOnCheck(app.state, appWaiting, devkitMoving()) || appInstalling()) return;
                            if (activeApkClaim != null && !tryReleaseAwaitingApkClaimLocked()) return;
                            app.latest = meta.version;
                            app.url = primary; app.alt = alt; app.alt2 = alt2;
                            app.size = meta.archiveBytes; app.sha = meta.archiveSha;
                            app.file = f; app.patchMeta = pair.metaBytes; app.patchSig = pair.sigText;
                            app.candGen = myGen; app.candFlavor = want;
                            app.set(ready ? "ready" : "available", note);
                        }
                        return;
                    } catch (HotPatch.IncompatibleException compatEx) {
                        Log.i(TAG, "热更新 " + tag + " 与当前基座不兼容，回退查找完整包：" + compatEx.getMessage());
                        if (isHotTag) continue;
                    } catch (Exception ex) {
                        Log.w(TAG, "校验/拉取热更新 " + tag + " 失败：" + ex.getMessage());
                        if (firstHotErr == null) {
                            firstHotErr = ex instanceof IOException ? (IOException) ex : new IOException(ex.getMessage(), ex);
                        }
                        if (isHotTag) continue;
                    }
                } else if (isHotTag) {
                    continue;
                }
            } else if (isHotTag) {
                continue;
            }

            // 2) 完整 APK 路径
            JSONObject a = findAsset(as, name);
            if (a != null) {
                String primary = a.getString("browser_download_url");
                String gh = "https://github.com/" + REPO + "/releases/download/" + tag + "/" + name;
                String alt = primary.equals(gh) ? MIRROR + "/dl/" + tag + "/" + name : gh;
                String alt2 = DL + "/dl/" + tag + "/" + name;
                long sz = a.optLong("size");
                String d = a.optString("digest", "");
                String sha = d.startsWith("sha256:") ? d.substring(7).toLowerCase(java.util.Locale.ROOT) : null;
                if (!isSha(sha)) {
                    synchronized (this) {
                        if (appPlanGen == myGen && want.equals(wantFlavor())
                                && canOverwriteAppOnCheck(app.state, appWaiting, devkitMoving()) && !hasValidReadyAppCandidateLocked()) {
                            app.latest = ver; app.sha = null; app.patchMeta = null; app.patchSig = null;
                            app.set("error", Tr.f("v{0} 的 {1} 没有 sha256 校验值，不下载", ver, name));
                        }
                    }
                    return;
                }
                File f = new File(env.files, "updates/cccodroid-" + ver + "-" + want + ".apk");
                boolean swapNote = wantSwap && c <= 0;
                String note = swapNote ? Tr.f("换成 targetSdk {0} 的安装包", want) : r.optBoolean("prerelease") ? Tr.t("预览版") : "";
                boolean ready = isReadyApk(f, sz, sha);
                synchronized (this) {
                    if (appPlanGen != myGen || !want.equals(wantFlavor())
                            || !canOverwriteAppOnCheck(app.state, appWaiting, devkitMoving()) || appInstalling()) return;
                    if (activeApkClaim != null && !tryReleaseAwaitingApkClaimLocked()) return;
                    app.latest = ver;
                    app.url = primary; app.alt = alt; app.alt2 = alt2;
                    app.size = sz; app.sha = sha; app.file = f;
                    app.patchMeta = null; app.patchSig = null;
                    app.candGen = myGen; app.candFlavor = want;
                    app.set(ready ? "ready" : "available", note);
                }
                return;
            }
            synchronized (this) {
                if (appPlanGen == myGen && want.equals(wantFlavor())
                        && canOverwriteAppOnCheck(app.state, appWaiting, devkitMoving()) && !hasValidReadyAppCandidateLocked()) {
                    app.latest = ver; app.patchMeta = null; app.patchSig = null;
                    app.set("error", Tr.f("v{0} 里没有 {1}", ver, name));
                }
            }
            return;
        }
        if (firstHotErr != null) {
            if (stagedAppKeepsOver(hadValidReady, readyIsHot, readyFlavor, want, curFlavor, readyLatest, curVer)) return;
            throw firstHotErr;
        }
        commitAppUptodate(curVer, myGen, want);
    }

    private synchronized void commitAppUptodate(String latest, long expectedGen, String expectedWant) {
        if (appPlanGen != expectedGen || !expectedWant.equals(wantFlavor())) return;
        if (!canOverwriteAppOnCheck(app.state, appWaiting, devkitMoving()) || activePatchClaim != null) return;
        if (hasValidReadyAppCandidateLocked()) return;
        String safeLatest = (latest != null && !latest.isEmpty() && (app.current.isEmpty() || cmpVer(latest, app.current) >= 0))
            ? latest : app.current;
        if (safeLatest != null && !safeLatest.isEmpty()) app.latest = safeLatest;
        app.patchMeta = null; app.patchSig = null;
        app.set("uptodate", "");
    }

    static boolean hasGzipHeader(File f) {
        if (f == null || !f.isFile() || f.length() < 10) return false;
        try (java.io.InputStream in = new java.io.FileInputStream(f)) {
            int b0 = in.read(), b1 = in.read();
            return b0 == 0x1f && b1 == 0x8b;
        } catch (Exception e) { return false; }
    }

    static boolean isReadyHotpatch(File f, long expectedSize, String expectedSha) {
        if (f == null || !f.isFile() || expectedSize <= 0 || f.length() != expectedSize) return false;
        if (!hasGzipHeader(f)) return false;
        return isSha(expectedSha) && expectedSha.equals(HotPatch.sha256(f));
    }

    static boolean hasZipHeader(File f) {
        if (f == null || !f.isFile() || f.length() < 4) return false;
        try (java.io.InputStream in = new java.io.FileInputStream(f)) {
            byte[] h = new byte[4];
            int n = 0;
            while (n < 4) {
                int r = in.read(h, n, 4 - n);
                if (r <= 0) return false;
                n += r;
            }
            return h[0] == 0x50 && h[1] == 0x4b && h[2] == 0x03 && h[3] == 0x04;
        } catch (Exception e) { return false; }
    }

    /** 后台线程检查 updates/*.apk 是否确实完整可用：非空匹配长度、ZIP 头 PK\x03\x04，若提供期望 sha256 则同步核对 */
    static boolean isReadyApk(File f, long expectedSize, String expectedSha) {
        if (f == null || !f.isFile() || expectedSize <= 0 || f.length() != expectedSize) return false;
        if (!hasZipHeader(f)) return false;
        if (isSha(expectedSha)) {
            try { return expectedSha.equals(Installer.sha256(f)); }
            catch (Exception e) { return false; }
        }
        return true;
    }

    private void checkDevkit(JSONArray rels) throws Exception {
        dropStagedIfInstalled();
        dropStagedIfOutdated();
        String best = null;
        for (int i = 0; i < rels.length(); i++) {
            JSONObject r = rels.getJSONObject(i);
            String tag = r.optString("tag_name");
            if (r.optBoolean("draft") || !tag.startsWith("devkit-")) continue;
            if (best == null || cmpVer(tag.substring(7), best.substring(7)) > 0) best = tag;
        }
        if (best == null) { if (!"ready".equals(devkit.state)) devkit.set("uptodate", ""); return; }
        // 不往回装：比已装的、比本 APK 钉的旧，一律当没有新版。签名有效的旧清单照样验得过，
        // 中间人只给一份旧版本的发布列表，就能把工具链退回有已知问题的旧版（审查 v0513b 低-21；APK 和 Claude Code 早就防了）
        {
            String floor = devkitFloor();
            if (floor != null && cmpVer(best.substring(7), floor.substring(7)) < 0) {
                Log.w(TAG, "发布列表里最新的工具包 " + best + " 比 " + floor + " 旧，不装");
                if (!"ready".equals(devkit.state)) devkit.set("uptodate", "");
                return;
            }
        }
        synchronized (this) {
            // 正在下、正在装、正在校验，或者已下好一份不比 best 旧的等着装：别动它的文件、哈希与显示版本号
            String st0 = devkit.state;
            if ("verifying".equals(st0)) { recheckDevkit = true; return; }   // 校验完再补查（见 verifyAsync）
            if ("downloading".equals(st0) || "installing".equals(st0)) return;
            if ("ready".equals(st0)) {
                if (stagedKeepsOver(tagOf(devkit.base), best)) {
                    devkit.latest = tagOf(devkit.base);
                    return;
                }
            } else {
                devkit.latest = best;
            }
        }
        String base = "https://github.com/" + REPO + "/releases/download/" + best + "/";
        // 最新的就是 APK 钉的那版（常态：新工具包跟着新 APK 走）：校验值用 APK 自带的，不联网 ——
        // 国内连不上 github.com 时，以前这里取 devkit.lock.json 失败，整行报错（群友 10-22）
        JSONObject pin = devkitPin(ctx), lock;
        byte[] lockBytes = null;
        if (pin != null && best.equals(pin.optString("tag")) && pin.optJSONObject("gz") != null) lock = pin;
        else {
            byte[][] got = new byte[1][];
            fetchDevkitFile(base, "devkit.lock.json", got);
            lockBytes = got[0];
            lock = new JSONObject(new String(lockBytes, StandardCharsets.UTF_8));
        }
        if (!ctx.getPackageName().equals(lock.optString("target")) || lock.optInt("compat", 1) != DEVKIT_COMPAT) {
            synchronized (this) {
                if (!devkitMoving() && !"verifying".equals(devkit.state) && !"ready".equals(devkit.state))
                    devkit.set("uptodate", Tr.f("{0} 需要更新版本的 cccodroid", best));
            }
            return;
        }
        JSONObject gz = lock.getJSONObject("gz");
        String sha = gz.getString("sha256");
        String have = installedDevkitSha();
        if (!have.isEmpty() && have.equals(sha)) {
            synchronized (this) {
                devkit.current = best;
                if (!"damaged".equals(devkit.state) && !devkitMoving() && !"verifying".equals(devkit.state) && !"ready".equals(devkit.state))
                    devkit.set("uptodate", "");     // 自检查出坏了：同一版本，等用户点修复
            }
            return;
        }
        JSONObject tar = lock.optJSONObject("tar");
        long nextSize = gz.getLong("bytes");
        String nextTarSha = tar != null ? tar.optString("sha256", null) : null;
        long nextNeed = tar != null ? tar.optLong("bytes") : nextSize * 4;
        String nextUrl = base + gz.getString("file");
        String nextAlt = devkitMirror(base, gz.getString("file"));
        File nextFile = new File(env.files, gz.getString("file"));
        // 先在局部变量完成全部网络拉取与验签，再持锁原子提交，避免并发 apply 读到半截未验签计划或覆写在途任务
        ModPlan mp = computeModulesPlan(base);
        if (mp != null) {
            nextSize = mp.size; nextNeed = mp.need; nextFile = mp.file;
        } else if (lock != pin && !lockSigned(base, lockBytes)) {
            throw new IOException(Tr.f("{0} 的工具包清单没核实成（签名对不上或没取到）；过会儿再检查更新", best));
        }
        String mb = String.format(java.util.Locale.ROOT, "%.0f MB", nextSize / 1048576.0);
        String msg = have.isEmpty() && env.devkitReady() ? mb + Tr.t(" · 无法确认已装的是哪一版，建议更新一次") : mb;
        synchronized (this) {
            String stNow = devkit.state;
            if ("verifying".equals(stNow)) { recheckDevkit = true; return; }
            if ("downloading".equals(stNow) || "installing".equals(stNow)) return;
            if ("ready".equals(stNow)) {
                if (stagedKeepsOver(tagOf(devkit.base), best)) return;
                JSONObject keepMj = null;
                if (mp != null) try { keepMj = new JSONObject(new String(mp.modules, StandardCharsets.UTF_8)); } catch (Exception ignored) {}
                clearStagedDevkit(keepMj, null);
            }
            devkit.latest = best;
            devkit.base = base; devkit.sha = sha; devkit.size = nextSize;
            devkit.tarSha = nextTarSha; devkit.need = nextNeed;
            devkit.url = nextUrl; devkit.alt = nextAlt; devkit.file = nextFile;
            devkit.modules = mp != null ? mp.modules : null;
            devkit.modSha = mp != null ? mp.modSha : null;
            devkit.moduleIds = mp != null ? mp.moduleIds : null;
            devkit.set("available", msg);
        }
    }

    /** 清掉待下载的工具包（地址、哈希、文件）：清单没核实成时用 */
    private void dropDevkitPlan() {
        devkit.url = null; devkit.alt = null; devkit.sha = null; devkit.tarSha = null; devkit.base = null; devkit.file = null;
        devkit.modules = null; devkit.modSha = null; devkit.moduleIds = null;
    }

    /** devkit.lock.json 带了 ed25519 签名（devkit.lock.json.sig，和 modules.json 同一把钥匙）且验得过，
     *  而且签进去的 release 就是下载地址里的这个 tag —— 旧版清单连签名一起搬到新 tag 下冒充新版过不去（审查 10-29 中2） */
    static boolean lockSigned(String base, byte[] lockBytes) { return lockSigned(base, lockBytes, 0); }
    /** deadline 不为 0：取签名（含换镜像）都算进这个总预算 */
    static boolean lockSigned(String base, byte[] lockBytes, long deadline) {
        if (lockBytes == null) return false;
        try {
            String rel = new JSONObject(new String(lockBytes, StandardCharsets.UTF_8)).optString("release");
            if (rel.isEmpty() || !rel.equals(tagOf(base))) return false;
            byte[][] got = new byte[1][];
            fetchDevkitFile(base, "devkit.lock.json.sig", got, deadline);
            return Ed25519.verifyIndex(lockBytes, new String(got[0], StandardCharsets.UTF_8));
        } catch (Exception e) { return false; }
    }

    /** 工具包 Release 里的小文件：依次试 GitHub、走 Cloudflare 的 cccodroid.net、直连 dl.cccodroid.net（同一份文件）。返回 true = 来自镜像 */
    private static boolean fetchDevkitFile(String base, String name, byte[][] out) throws IOException { return fetchDevkitFile(base, name, out, 0); }
    private static boolean fetchDevkitFile(String base, String name, byte[][] out, long deadline) throws IOException {
        try { out[0] = Installer.httpGetSmall(base + name, deadline == 0 ? 0 : msLeft(deadline)); return false; }
        catch (IOException e) {
            try { out[0] = Installer.httpGetSmall(devkitCfMirror(base, name), deadline == 0 ? 0 : msLeft(deadline)); return true; }
            catch (IOException ignored) {
                try { out[0] = Installer.httpGetSmall(devkitMirror(base, name), deadline == 0 ? 0 : msLeft(deadline)); return true; }
                catch (IOException e2) { throw new IOException(Tr.t("GitHub 和 cccodroid.net 镜像都连不上：") + e.getMessage()); }
            }
        }
    }

    /** 装着的工具包就是本 APK 钉的那一版 */
    private boolean pinnedInstalled() {
        JSONObject pin = devkitPin(ctx);
        JSONObject gz = pin == null ? null : pin.optJSONObject("gz");
        String have = installedDevkitSha();
        return gz != null && !have.isEmpty() && have.equals(gz.optString("sha256"));
    }

    /**
     * 这个 Release 有 modules.json（模块化）就改成按块装：要装哪些 = 现在已装的那些（整包用户 = 全部模块，一样不少）；
     * 下载量 / 占用按这些块重算。取不到 modules.json 就照旧装整包。
     * modules.json 要带签名（modules.json.sig，和组件索引同一把 ed25519 钥匙）：里面有每块的 sha256，签名对不上就不信它，退回整包。
     * 首装不走这里 —— 那时 modules.json 按 APK 钉的 sha256 核
     */
    private static final class ModPlan {
        final byte[] modules; final String modSha; final java.util.List<String> moduleIds; final long size, need; final File file;
        ModPlan(byte[] m, String s, java.util.List<String> ids, long sz, long nd, File f) {
            modules = m; modSha = s; moduleIds = ids; size = sz; need = nd; file = f;
        }
    }

    private ModPlan computeModulesPlan(String base) {
        try {
            byte[][] got = new byte[1][];
            fetchDevkitFile(base, "modules.json", got);
            byte[] b = got[0];
            fetchDevkitFile(base, "modules.json.sig", got);
            String sig = new String(got[0], StandardCharsets.UTF_8);
            if (!Ed25519.verifyIndex(b, sig)) { Log.w(TAG, "planModules: modules.json 签名对不上，按整包装"); return null; }
            JSONObject mj = new JSONObject(new String(b, StandardCharsets.UTF_8));
            if (!ctx.getPackageName().equals(mj.optString("target")) || mj.optInt("compat", 1) != DEVKIT_COMPAT) return null;
            String sha = Installer.hex(java.security.MessageDigest.getInstance("SHA-256").digest(b));
            if (mj.has("release")) {
                if (!mj.optString("release").equals(tagOf(base))) { Log.w(TAG, "planModules: modules.json 属于 " + mj.optString("release") + "，不是 " + tagOf(base)); return null; }
            } else {
                JSONObject pin = devkitPin(ctx), pm = pin == null ? null : pin.optJSONObject("modules");
                if (pm == null || !sha.equals(pm.optString("sha256"))) { Log.w(TAG, "planModules: modules.json 没写 release、也不是钉的那份"); return null; }
            }
            java.util.List<String> ids = installedModuleIds(mj);
            long dl = 0, need = 0;
            for (JSONObject m : Installer.moduleOrder(mj, ids)) { dl += m.getJSONObject("gz").optLong("bytes"); need += m.getJSONObject("tar").optLong("bytes"); }
            return new ModPlan(b, sha, ids, dl, need, new File(env.files, "modules-" + tagOf(base) + ".json"));
        } catch (Exception e) { Log.i(TAG, "planModules: 按整包装（" + e + "）"); return null; }
    }

    private void planModules(String base) {
        ModPlan mp = computeModulesPlan(base);
        if (mp != null) {
            devkit.modules = mp.modules; devkit.modSha = mp.modSha;
            devkit.moduleIds = mp.moduleIds; devkit.size = mp.size; devkit.need = mp.need;
            devkit.file = mp.file;
        }
    }

    /** 现在装着哪些模块：模块化工具包按各块的 .ok；整包工具包 = 新清单里整包本来就有的模块（full，升级后一样不少，不用的再到扩展页卸） */
    private java.util.List<String> installedModuleIds(JSONObject newMj) {
        java.util.List<String> ids = new java.util.ArrayList<>();
        JSONObject cur = new Installer(env, null).readModules();
        JSONArray all = newMj.optJSONArray("modules");
        for (int i = 0; all != null && i < all.length(); i++) {
            JSONObject m = all.optJSONObject(i);
            if (m == null || !"module".equals(m.optString("kind"))) continue;
            String id = m.optString("id");
            // 整包里没有的模块（full=false，比如后加的 Go、Node 生态）不算已装，要用再到扩展页加
            if (cur == null) { if (m.optBoolean("full", true)) ids.add(id); continue; }
            JSONObject old = Installer.moduleById(cur, id);
            if (old != null && new File(env.usr, old.optString("dir") + "/.ok").isFile()) ids.add(id);
        }
        return ids;
    }

    /** 只探测远端目标渠道最新版本，不改写 claude.state/latestCh/claudeOlder */
    private String probeClaudeOnline(String ch) throws Exception {
        String v = null, why = "";
        String[] urls = { "https://downloads.claude.ai/claude-code-releases/" + ch, "https://cccodroid.net/claude-code/" + ch, "https://dl.cccodroid.net/claude-code/" + ch,
            "https://registry.npmmirror.com/-/package/@anthropic-ai%2fclaude-code-linux-arm64/dist-tags",
            "https://registry.npmjs.org/-/package/@anthropic-ai%2fclaude-code-linux-arm64/dist-tags" };
        for (String u : urls) {
            try {
                String t = new String(Installer.httpGetSmall(u), StandardCharsets.UTF_8).trim();
                if (t.startsWith("{")) t = new JSONObject(t).optString(ch, "");
                if (t.matches("\\d+\\.\\d+\\.\\d+.*")) { v = t; break; }
                why = Tr.t("版本号不对：") + t;
            } catch (Exception ex) { if (why.isEmpty()) why = ex.getMessage(); }
        }
        if (v == null) throw new IOException(why);
        return v;
    }

    private void checkClaude() throws Exception {
        synchronized (claudeCheckLock) {
        // 版本号：官方 → cccodroid.net 镜像 → npm 镜像的 dist-tags（Anthropic 在 npm 上用同名的 stable / latest 标签）。
        // 这里只是「有没有新版」；真正下载时 install-claude.mjs 会按官方清单的 sha256 或 npm 签名校验
        String v = null;
        Exception checkErr = null;
        claudeHeld = false;
        // 固定版本时只顺带查 stable 到了哪一版（提示用），查不到也不算错
        final String ch = pinned() ? "stable" : channel();
        try {
            v = probeClaudeOnline(ch);
        } catch (Exception ex) {
            checkErr = ex;
        }
        if (pinned()) {
            String pin = pinVer();
            // 钉的版本比已装的旧：不自动装回去（10-31 八轮核验：钉住当前版本不用确认，之后一升级，自动更新就会悄悄退回来）。
            // 用户确认过的降级在确认时当场就装了；之后要退回钉的版本，点安装会走降级确认
            refreshCurrent();
            claudeOlder = !claude.current.isEmpty() && cmpVer(pin, claude.current) < 0;
            claude.latest = pin; latestCh = "pinned";
            if (env.claudeOff() && !env.claudeReady()) { if (!"installing".equals(claude.state)) claude.set("missing", ""); return; }
            if (!"installing".equals(claude.state)) {
                String info = v != null && cmpVer(v, pin) != 0 ? Tr.f("已固定 {0} · stable 已到 {1}", pin, v) : Tr.f("已固定 {0}", pin);
                if (pin.equals(claude.current)) claude.set("uptodate", info);
                else claude.set("available", Tr.f("固定到 {0}", pin));
            }
            return;
        }
        if (v == null) throw checkErr != null ? checkErr : new IOException(Tr.t("版本号不对："));
        claude.latest = v; latestCh = ch;
        // 用户在设置里卸了：只报「未安装」，不当成「有更新」（那样自动更新、换渠道都会把它装回去）
        if (env.claudeOff() && !env.claudeReady()) { if (!"installing".equals(claude.state)) claude.set("missing", ""); return; }
        // 已装的版本要和所选渠道的版本「一致」，而不只是「不比它旧」：
        // 从 latest 切回 stable 时，stable 的版本号更小，以前这里判成「已是最新」，结果一直停在 latest 的版本上
        if (!"installing".equals(claude.state)) {
            int c = cmpVer(v, claude.current);
            claudeOlder = c < 0 && !claude.current.isEmpty();
            String tag = channel().equals("latest") ? Tr.t("latest 渠道") : "";
            if (c == 0) claude.set("uptodate", tag);
            else if (c > 0 || claude.current.isEmpty()) claude.set("available", tag);
            else claude.set("available", Tr.f("切回 {0} 渠道：将换成 {1}（比当前的 {2} 旧）", channel(), v, claude.current));
            // 维护者标成「有已知问题」的版本：先不自动装，写明原因；用户自己点更新照样装
            String bad = c != 0 ? knownBad(v) : null;
            claudeHeld = bad != null;
            if (bad != null) claude.set("available", Tr.f("{0} 有已知问题，没有自动更新：{1}", v, bad));
        }
        // 当初只能靠 npm 签名装上、后来按官方清单补核又对不上的（网关 install-claude.mjs --recheck 留下 .mismatch）：
        // 当成「有更新」，点更新（或自动更新）就从头重下这一版，装之前按官方清单核 sha256
        if (!"installing".equals(claude.state) && new File(env.home, ".local/share/cccodroid/claude/current/.mismatch").isFile())
            claude.set("available", Tr.t("这一版与官方清单的 sha256 对不上，点更新重新下载"));
        }
    }

    /** 渠道上的新版被标成有问题时为 true：autoApply 不装它 */
    private volatile boolean claudeHeld;
    /**
     * 渠道给的版本比已装的旧（切回 stable 是正常情形）。版本号来自镜像、本身没签名，被人改小了全链校验照样过：
     * 自动更新不装比当前旧的，等用户自己点（审查 10-29 M3）
     */
    private volatile boolean claudeOlder;

    /**
     * 维护者标成「有已知问题」的 Claude Code 版本（scripts/claude-verified.mjs 发布、网关 gw/ccverified.mjs 验过签存在 home 里的那份）。
     * 返回原因（按界面语言，中文以外都用英文），没标就返回 null。文件不在、读不了都当没标：只少一道提醒，不挡更新
     */
    private String knownBad(String v) {
        try {
            File f = new File(env.home, ".cache/cccodroid/claude-verified.json"), sf = new File(f.getPath() + ".sig");
            if (!f.isFile() || !sf.isFile() || f.length() > (4 << 20)) return null;
            // 网关存的是验过签的原样字节加 .sig：这里再验一遍，同 uid 写进来的假记录不认（审查 11-05 安全 1）
            byte[] body = java.nio.file.Files.readAllBytes(f.toPath());
            if (!Ed25519.verifyIndex(body, new String(java.nio.file.Files.readAllBytes(sf.toPath()), StandardCharsets.UTF_8))) return null;
            JSONObject bad = new JSONObject(new String(body, StandardCharsets.UTF_8)).optJSONObject("bad");
            JSONObject e = bad == null ? null : bad.optJSONObject(v);
            if (e == null) return null;
            String zh = e.optString("zh", ""), en = e.optString("en", "");
            return Tr.lang().startsWith("zh") && !zh.isEmpty() ? zh : !en.isEmpty() ? en : zh;
        } catch (Exception ex) { return null; }
    }

    /** 发布列表地址。home/.config/cccodroid/update-feed 里写了地址就用它（测试更新流程用，形状同 GitHub API）。
     *  只在可调试的包里认：正式包里应用身份的任何程序都能写这个文件，拿它把更新检查指到别处（审查 v0.5.9 B1） */
    private String feed() {
        File f = new File(env.home, ".config/cccodroid/update-feed");
        boolean debuggable = (ctx.getApplicationInfo().flags & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0;
        try { if (debuggable && f.isFile()) { String u = new String(java.nio.file.Files.readAllBytes(f.toPath()), StandardCharsets.UTF_8).trim(); if (!u.isEmpty()) return u; } }
        catch (Exception ignored) {}
        return "https://api.github.com/repos/" + REPO + "/releases?per_page=30";
    }

    /** 自动模式的规则：见类注释 */
    private void autoApply() {
        if (!loopOn) return;
        boolean unmetered = !ctx.getSystemService(ConnectivityManager.class).isActiveNetworkMetered();
        if ("available".equals(claude.state) && unmetered && !claudeHeld && !claudeOlder && !switching.get()) {
            // 版本只读一次，装之前再按已装的现读比一遍：几个字段可能是两次检查交错写的，别凭拼起来的状态装回旧版（10-31 八轮核验）
            String v = claude.latest;
            if (!v.isEmpty() && !claudeDowngrade(v)) apply("claude", false, v);
        }
        if ("available".equals(app.state)) apply("app", false);              // 几 MB，什么网都下
        else if ("ready".equals(app.state)) maybeSilentInstallApp();
        if ("available".equals(devkit.state) && unmetered) apply("devkit", false);
        else if ("ready".equals(devkit.state)) notifyReady(devkit);
    }

    /** 后台定时：服务起来 20 秒后、之后每 30 分钟看一眼，距上次检查超过 6 小时就查。
     *  服务停了又起（同一进程）会再调一次：进程里只留一条循环，不然每重启一次服务就多一条永远睡醒的线程（#131） */
    private Thread loopThread;
    /** 服务在跑才自动装：用户「彻底停止」后进程可能还活着，循环和已经发出去的检查不能再装东西、把服务拉起来（审查 11-05 #16） */
    private volatile boolean loopOn;
    synchronized void loop() {
        loopOn = true;
        if (loopThread != null && loopThread.isAlive()) return;
        loopThread = new Thread(() -> {
            sleep(20_000);
            while (true) {
                long autoAge = System.currentTimeMillis() - prefs().getLong("lastAutoCheck", 0);
                if (loopOn && auto() && autoAge > AUTO_EVERY) checkAsync(false);
                else if (loopOn && auto() && env.devkitReady() && !checkedOnce) checkAsync(true);
                else if (loopOn && auto() && "ready".equals(app.state) && app.patchMeta != null
                        && !appWaiting && !devkitMoving() && !gatewayRuntimeBusy()) {
                    apply("app", false);
                }
                boolean patchPendingIdle = loopOn && auto() && "ready".equals(app.state) && app.patchMeta != null;
                long wait = patchPendingIdle ? 60_000L
                    : (loopOn && auto() && autoAge >= 0 && autoAge < AUTO_EVERY)
                        ? Math.max(60_000L, Math.min(30 * 60_000L, AUTO_EVERY - autoAge))
                        : 30 * 60_000L;
                sleep(wait);
            }
        }, "upd-loop");
        loopThread.start();
    }
    /** 服务停了（GatewayService.onDestroy）：循环留着睡，只是不再检查、不再自动装；服务再起时 loop() 打开 */
    void stopLoop() { loopOn = false; }

    // ── 应用更新 ─────────────────────────────────────────────────────────
    /** @param user 用户点的（或从通知点进来的）：APK 就走安装确认；工具包就去替换 */
    JSONObject apply(String id, boolean user) { return apply(id, user, ""); }

    /** version：只对 Claude Code 有用 —— stable / latest / 具体版本号；空 = 当前渠道查到的最新版 */
    /** 指定的版本比已装的旧（降级）：经套接字谁都能发，降回有漏洞的旧版要用户点头（见 Priv「upd_apply」） */
    boolean claudeDowngrade(String version) {
        // 已装的版本现读：首装、终端里手动装过之后，内存里记的可能还是空的或旧的（10-31 八轮核验）
        refreshCurrent();
        String v = version == null ? "" : version.trim();
        // 渠道名（stable / latest）：换到别的渠道、或者认不出这个渠道现在是哪一版，都按可能降级处理
        if (v.equals("stable") || v.equals("latest"))
            return !claude.current.isEmpty() && (!v.equals(channel()) || !v.equals(latestCh) || claude.latest.isEmpty() || claudeDowngrade(claude.latest));
        return v.matches("\\d+\\.\\d+\\.\\d+[\\w.+-]*") && !claude.current.isEmpty() && cmpVer(v, claude.current) < 0;
    }

    // synchronized + 起线程前先把状态占上（审查 #105 05-007）：每个 Priv 连接一条线程，两次请求挨得近时，
    // 以前都只看到旧状态、各起一份下载/安装，共用 .part 与临时目录互相踩
    synchronized JSONObject apply(String id, boolean user, String version) {
        Item it = id.equals("app") ? app : id.equals("devkit") ? devkit : id.equals("claude") ? claude : null;
        JSONObject r = new JSONObject();
        try {
            if (it == null) return r.put("ok", false).put("message", Tr.t("未知项 ") + id);
            recoverEndedSessionLocked();
            if (it == app && user && activeApkClaim != null && activeApkClaim.isAwaitingUser()) {
                if (!tryReleaseAwaitingApkClaimLocked()) {
                    return r.put("ok", true).put("message", Tr.t("正在安装"));
                }
            }
            if ("downloading".equals(it.state) || "installing".equals(it.state)
                    || (it == app && appInstalling())
                    || (it == devkit && (devkitMoving() || appInstalling()))) {
                return r.put("ok", true).put("message", Tr.t("进行中"));
            }
            if (it == claude) {
                String ver = version == null ? "" : version.trim();
                if (!ver.isEmpty() && !ver.matches("stable|latest|\\d+\\.\\d+\\.\\d+[\\w.+-]*"))
                    return r.put("ok", false).put("message", Tr.f("版本号不对：{0}（填 stable、latest 或 2.1.100 这样的版本号）", ver));
                if (ver.isEmpty()) ver = claude.latest;
                if (ver.isEmpty()) return r.put("ok", false).put("message", Tr.t("先检查更新"));
                final String v = ver;
                claude.set("installing", "");
                new Thread(() -> installClaude(v), "upd-claude").start();
                return r.put("ok", true).put("message", claude.current.isEmpty() ? Tr.f("开始安装 Claude Code {0}", v) : Tr.t("开始更新 Claude Code"));
            }
            // 工具包「出错」时的「重试」一律重新检查：清单的签名在检查里核，不能拿出错前留下的地址直接下（审查 A5）
            if (it == devkit && "error".equals(it.state)) { checkAsync(true); return r.put("ok", true).put("message", Tr.t("正在重新检查更新")); }
            if (it.url == null) {
                // 「出错」时的「重试」：没有待下载的东西（出错的是检查本身），就重新检查一遍
                if ("error".equals(it.state)) { checkAsync(true); return r.put("ok", true).put("message", Tr.t("正在重新检查更新")); }
                return r.put("ok", false).put("message", Tr.t("没有可用的更新，先检查"));
            }
            if (it == app && discardStaleAppLocked(it.candGen, it.candFlavor)) {
                return r.put("ok", true).put("message", Tr.t("正在重新检查更新"));
            }
            if ("ready".equals(it.state)) {
                if (it == app) {
                    if (app.patchMeta != null) {
                        final PatchClaim claim = tryClaimHotpatchLocked(user);
                        if (claim == null) {
                            return r.put("ok", true).put("message", appWaiting ? app.message : Tr.t("进行中"));
                        }
                        final boolean byUser = user;
                        new Thread(() -> runClaimedHotpatch(claim, byUser), "upd-install").start();
                        return r.put("ok", true).put("message", Tr.t("正在应用热更新…"));
                    }
                    final ApkClaim claim = tryClaimApkLocked(user);
                    if (claim == null) return r.put("ok", true).put("message", appWaiting ? app.message : Tr.t("进行中"));
                    new Thread(() -> runClaimedApk(claim, user), "upd-install").start();
                    return r.put("ok", true).put("message", Tr.t("正在安装"));
                }
                if (user) {
                    if (devkitLaunching || appInstalling()) return r.put("ok", true).put("message", Tr.t("进行中"));
                    devkitLaunching = true;
                    new Thread(this::startDevkitApply, "upd-devkit").start();
                    return r.put("ok", true).put("message", Tr.t("正在替换开发工具包"));
                }
                return r.put("ok", true).put("message", Tr.t("已下载，等待安装"));
            }
            if (it == devkit) devkitVerifyGen++;
            // 在置 downloading 并启动线程的同一临界区固定代次与目标方案快照，消除入队与线程启动间的切方案竞态
            final long enqueuePlanGen = appPlanGen;
            final String enqueueWantFlavor = wantFlavor();
            it.set("downloading", "");
            new Thread(() -> download(it, user, enqueuePlanGen, enqueueWantFlavor), "upd-dl-" + id).start();
            return r.put("ok", true).put("message", Tr.t("开始下载"));
        } catch (Exception e) {
            try { r.put("ok", false).put("message", e.getMessage()); } catch (Exception ignored) {}
            return r;
        }
    }

    private Installer installer(Item it) {
        return new Installer(env, new Installer.Progress() {
            public void step(String m) { Log.i(TAG, it.id + ": " + m); if (m.startsWith("  ")) it.message = m.trim(); }
            public void bytes(long d, long t) { it.done = d; it.total = t; }
        });
    }

    static ClaimExit decideDownloadFailure(boolean isApp, boolean planStillMatches, String errMsg) {
        if (isApp && !planStillMatches) {
            return new ClaimExit("unknown", "", true, true, true);
        }
        return new ClaimExit("error", errMsg, false, isApp, false);
    }

    private boolean appPlanMatchesLocked(long gen, String target) {
        return matchesAppPlan(gen, target, appPlanGen, wantFlavor(), flavor(), app.patchMeta != null);
    }

    /** 调用者持 Updater 锁；过期的在途任务退出时补查，此前的检查可能已因 downloading/installing 跳过。 */
    private boolean discardStaleAppLocked(long gen, String target) {
        if (appPlanMatchesLocked(gen, target)) return false;
        if (app.file != null) app.file.delete();
        app.file = null; app.url = null; app.patchMeta = null; app.patchSig = null;
        appWaiting = false; appWaitingUser = false;
        prefs().edit().remove("appStaged").apply();
        app.set("unknown", "");
        checkAsync(true);
        return true;
    }

    private void download(Item it, boolean user, final long startPlanGen, final String startWantFlavor) {
        String via = null, stagedApp = null;
        PatchClaim claimedPatch = null;
        ApkClaim claimedApk = null;
        boolean launchDevkitNow = false;
        synchronized (this) {
            if (it == app && discardStaleAppLocked(startPlanGen, startWantFlavor)) return;
        }
        if (it == app) { it.silentFail = false; prefs().edit().remove("appSilentFail").remove("appInstallSession").apply(); }   // 新版本重新尝试静默安装
        it.set("downloading", "");
        it.done = 0; it.total = it.size;
        try {
            if (it == devkit) {
                long need = it.size + (it.need > 0 ? it.need : it.size * 4) + (300L << 20);   // gz + 解出来的新目录（旧目录换名前一直在）+ 余量
                long free = new StatFs(env.files.getPath()).getAvailableBytes();
                if (free < need) throw new IOException(String.format(java.util.Locale.ROOT, Tr.t("空间不够：需要约 %.1f GB，只剩 %.1f GB"), need / 1e9, free / 1e9));
            }
            if (it == devkit && it.modules != null) downloadModules(it);
            else {
                if (it == app && !isSha(it.sha)) throw new IOException(Tr.t("安装包没有 sha256 校验值，不下载"));
                Installer ins = installer(it); ins.download(it.url, new String[]{ it.alt, it.alt2 }, it.file, it.size, it.sha); via = ins.lastHost;
            }
            if (it == app) {
                synchronized (this) {
                    if (discardStaleAppLocked(startPlanGen, startWantFlavor)) return;
                }
                if (it.patchMeta != null) {
                    PackageInfo me = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0);
                    long myCode = versionCode(me);
                    boolean allowRepair = !HotPatch.isActive(ctx, env.files);
                    HotPatch.Meta meta = HotPatch.verifyMeta(it.patchMeta, it.patchSig, Ed25519.INDEX_PUBKEY_B64,
                        ctx.getPackageName(), myCode, me.versionName, null, HotPatch.readFloor(ctx, myCode), true, allowRepair);
                    if (!isReadyHotpatch(it.file, meta.archiveBytes, meta.archiveSha)) {
                        throw new IOException(Tr.t("热更新包校验不通过"));
                    }
                    String metaB64 = java.util.Base64.getEncoder().encodeToString(it.patchMeta);
                    stagedApp = new JSONObject().put("kind", "hotpatch")
                        .put("file", it.file.getPath()).put("size", it.file.length()).put("sha256", meta.archiveSha)
                        .put("url", it.url).put("latest", meta.version)
                        .put("patchMetaB64", metaB64).put("patchSig", it.patchSig).toString();
                } else {
                    checkApkSigner(it.file, startWantFlavor);
                    // 待装记录：进程被杀 / 冷启动后，点之前那条「已下载」通知还能接着装（#123-2）
                    stagedApp = new JSONObject().put("file", it.file.getPath())
                        .put("size", it.file.length()).put("sha256", it.sha == null ? "" : it.sha).put("url", it.url)
                        .put("latest", it.latest).put("flavor", startWantFlavor).toString();
                }
            }
            if (it == devkit) {
                JSONObject st = new JSONObject().put("file", it.file.getPath())
                    .put("base", it.base).put("sha256", it.sha).put("size", it.file.length()).put("tarSha256", it.tarSha == null ? "" : it.tarSha);
                if (it.modules != null) st.put("modSha", it.modSha).put("moduleIds", new JSONArray(it.moduleIds));
                prefs().edit().putString("devkitStaged", st.toString()).apply();
            }
            synchronized (this) {
                if (it == app) {
                    // 文件校验期间可切方案。待装记录、ready 与认领必须和 setFlavor 互斥。
                    if (discardStaleAppLocked(startPlanGen, startWantFlavor)) return;
                    prefs().edit().putString("appStaged", stagedApp).apply();
                    it.candGen = startPlanGen;
                    it.candFlavor = startWantFlavor;
                }
                it.set("ready", via != null ? Tr.f("从 {0} 下载", via) : "");
                if (it == app && it.patchMeta != null) {
                    if (user || loopOn) claimedPatch = tryClaimHotpatchLocked(user);
                } else if (it == app) {
                    if (user || loopOn) claimedApk = tryClaimApkLocked(user);
                } else if (it == devkit && user) {
                    // 在从 downloading 切到 ready 的同一把锁里连续占住 devkitLaunching，消除与热更认领的空窗
                    if (!appInstalling()) {
                        devkitLaunching = true;
                        launchDevkitNow = true;
                    } else {
                        devkitPendingLaunch = true;
                    }
                }
            }
            if (launchDevkitNow) startDevkitApply();
            else if (it == devkit) {
                notifyReady(it);
                if (!user) releaseApp();
            }
        } catch (Exception e) {
            if (it == app) {
                if (it.file != null) it.file.delete();
                prefs().edit().remove("appStaged").apply();
            }
            boolean triggerRecheck = false;
            synchronized (this) {
                boolean planMatches = it != app || appPlanMatchesLocked(startPlanGen, startWantFlavor);
                ClaimExit ex = decideDownloadFailure(it == app, planMatches, e.getMessage());
                if (ex.clearCandidate) {
                    it.file = null;
                    it.url = null;
                    it.patchMeta = null;
                    it.patchSig = null;
                }
                it.set(ex.nextState, ex.nextMsg);
                triggerRecheck = ex.triggerRecheck;
                if (it == devkit) {
                    repairing = false;
                    devkitPendingLaunch = false;
                }
            }
            if (triggerRecheck) checkAsync(true);
            if (it == devkit) releaseApp();
            return;
        }
        // 下载已提交。安装失败由对应票据收尾，不再按下载失败删除待装文件。
        if (claimedPatch != null) runClaimedHotpatch(claimedPatch, user);
        else if (claimedApk != null) runClaimedApk(claimedApk, user);
    }

    /** 模块化：按依赖顺序逐块下到 files/（断点续传、两个来源互为备用、按 modules.json 的 sha256 核），全部下完才落 modules.json */
    private void downloadModules(Item it) throws Exception {
        JSONObject mj = new JSONObject(new String(it.modules, StandardCharsets.UTF_8));
        long[] before = {0};
        Installer ins = new Installer(env, new Installer.Progress() {
            public void step(String m) { Log.i(TAG, "devkit: " + m); if (m.startsWith("  ")) it.message = m.trim(); }
            public void bytes(long d, long t) { it.done = before[0] + d; it.total = it.size; }
        });
        for (JSONObject m : Installer.moduleOrder(mj, it.moduleIds)) {
            JSONObject gz = m.getJSONObject("gz");
            String file = gz.getString("file");
            ins.download(it.base + file, devkitMirror(it.base, file), new File(env.files, file), gz.optLong("bytes"), gz.getString("sha256"));
            before[0] += gz.optLong("bytes");
        }
        Installer.write(it.file, new String(it.modules, StandardCharsets.UTF_8));
    }

    /** 发布证书（证书 DER 的 SHA-256，同 Apk.signer）。换钥匙时新旧都列上，过渡期后再删旧的 */
    static final String[] SIGNERS = { "b70361595dd3d8d704dd210ed596fc577014ce2272884fb6980bf69623338fe0" };
    private static boolean isSha(String h) { return h != null && h.matches("[0-9a-f]{64}"); }

    /** 下载来的 APK 必须是本应用、同一把签名钥匙。签名不同系统本来也拒装，这里先挡住，免得弹一个必失败的确认框 */
    private void checkApkSigner(File apk, String target) throws Exception {
        PackageManager pm = ctx.getPackageManager();
        PackageInfo a = Apk.archiveInfo(ctx, apk);
        if (a == null || !ctx.getPackageName().equals(a.packageName)) throw new IOException(Tr.t("下载的不是 cccodroid 安装包"));
        String sa = Apk.signer(a);
        if (!sa.equals(Apk.signer(pm.getPackageInfo(ctx.getPackageName(), Apk.SIG_FLAGS))))
            throw new IOException(Tr.t("安装包签名与本应用不一致，拒绝安装"));
        // 只比「已装的那张」不够：已装的被换过（root、别的安装途径），比较基准就跟着换了。另外钉死发布证书（更新链复盘 U-03）
        if (!java.util.Arrays.asList(SIGNERS).contains(sa)) throw new IOException(Tr.t("安装包不是 cccodroid 发布证书签的，拒绝安装"));
        String got = a.applicationInfo != null && a.applicationInfo.targetSdkVersion >= 29 ? "36" : "28";
        if (!got.equals(target)) throw new IOException(Tr.f("下载的是 targetSdk {0} 的安装包，要的是 {1}", got, target));
        // 比真实版本号，别只信更新源声称的 tag（审查 10-29 第六份 低1）：同版本只在换 28/36 时才装，不然中间人能让它反复重装
        PackageInfo me = pm.getPackageInfo(ctx.getPackageName(), 0);
        String mine = ctx.getApplicationInfo().targetSdkVersion >= 29 ? "36" : "28";
        long va = versionCode(a), vm = versionCode(me);
        if (va < vm || (va == vm && got.equals(mine))) throw new IOException(Tr.f("下载的安装包版本（{0}）不比已装的新，不装", a.versionName));
    }

    /** 版本号：PackageInfo.getLongVersionCode 是 API 28 才有的，Android 8.0/8.1（minSdk 26）上直接调会 NoSuchMethodError（#123-1） */
    private static long versionCode(PackageInfo pi) {
        return Build.VERSION.SDK_INT >= 28 ? pi.getLongVersionCode() : pi.versionCode;
    }

    /** 工具包正在下载 / 替换 / 校验：这时装 APK 或发起并发安装/修复/卸载会互相踩 */
    static boolean isDevkitMovingState(String state) {
        return "downloading".equals(state) || "installing".equals(state) || "verifying".equals(state);
    }

    static boolean canCommitVerifyResult(long startedGen, long currentGen, String currentState) {
        return startedGen == currentGen && "verifying".equals(currentState);
    }

    /** 离线/异常检查路径覆盖状态前的统一避让守卫（与 checkApp/checkDevkit/checkClaude 保持对称） */
    static boolean canOverwriteAppOnCheck(String state, boolean waiting, boolean devkitMoving) {
        return !"downloading".equals(state) && !"installing".equals(state) && !waiting && !("ready".equals(state) && devkitMoving);
    }

    static boolean canOverwriteDevkitOnCheck(String state) {
        return !isDevkitMovingState(state) && !"ready".equals(state);
    }

    static boolean canOverwriteClaudeOnCheck(String state) {
        return !"installing".equals(state) && !"downloading".equals(state);
    }

    boolean devkitMoving() { return isDevkitMovingState(devkit.state) || devkitLaunching; }

    synchronized boolean appInstalling() {
        return "installing".equals(app.state) || activePatchClaim != null
            || (activeApkClaim != null && activeApkClaim.isBlockingInstall());
    }

    /** 推迟 APK，等工具包这一步走完（synchronized 防与 releaseApp 丢唤醒） */
    private synchronized boolean deferApp(boolean user) {
        if (!devkitMoving()) return false;
        appWaiting = true; appWaitingUser |= user;
        app.set("ready", ("installing".equals(devkit.state) ? Tr.t("等开发工具包装完再装，免得把它打断") : Tr.t("等开发工具包下完再装，免得把它打断")));
        return true;
    }
    /** 工具包这一步走完（下完 / 装完 / 出错）：放行等着的 APK 或热更 */
    private void releaseApp() {
        boolean user;
        PatchClaim claimedPatch = null;
        ApkClaim claimedApk = null;
        synchronized (this) {
            if (!appWaiting || devkitMoving()) return;
            user = appWaitingUser;
            appWaiting = false; appWaitingUser = false;
            if (!"ready".equals(app.state)) return;
            if (app.patchMeta != null) {
                if (user || loopOn) claimedPatch = tryClaimHotpatchLocked(user);
            } else if (user || loopOn) {
                claimedApk = tryClaimApkLocked(user);
            }
        }
        if (claimedPatch != null) runClaimedHotpatch(claimedPatch, user);
        else if (claimedApk != null) runClaimedApk(claimedApk, user);
    }

    /** 在 Updater 同一把锁下原子认领待装热更并推进 ready → installing，彻底阻断自动与手动重入 */
    synchronized PatchClaim tryClaimHotpatchLocked(boolean user) {
        if (activePatchClaim != null || !"ready".equals(app.state) || app.patchMeta == null || app.patchSig == null) {
            return null;
        }
        if (discardStaleAppLocked(app.candGen, app.candFlavor)) return null;
        if (app.file == null || !app.file.isFile()) {
            prefs().edit().remove("appStaged").apply();
            app.patchMeta = null; app.patchSig = null;
            app.set("error", Tr.t("安装包不见了，重新检查更新"));
            return null;
        }
        if (deferApp(user)) return null;
        byte[] metaCopy = java.util.Arrays.copyOf(app.patchMeta, app.patchMeta.length);
        PatchClaim claim = new PatchClaim(appPlanGen, app.file, metaCopy, app.patchSig, app.latest, app.sha);
        activePatchClaim = claim;
        app.set("installing", Tr.t("正在应用热更新…"));
        return claim;
    }

    /**
     * 热更认领票据统一收束规则（无 Context 依赖的纯状态机核，供线上运行与 JVM 单测共用）：
     * 只要票据结束（释放回 ready、延后等工具包、安装成功、安装失败或暂存包丢失/方案已切），app.state 绝不残留 installing。
     */
    static final class ClaimExit {
        final String nextState;
        final String nextMsg;
        final boolean clearCandidate;
        final boolean deleteClaimFile;
        final boolean triggerRecheck;

        ClaimExit(String nextState, String nextMsg, boolean clearCandidate, boolean deleteClaimFile, boolean triggerRecheck) {
            this.nextState = nextState;
            this.nextMsg = nextMsg == null ? "" : nextMsg;
            this.clearCandidate = clearCandidate;
            this.deleteClaimFile = deleteClaimFile;
            this.triggerRecheck = triggerRecheck;
        }
    }

    static ClaimExit decidePreInstallRelease(
            boolean planStillMatches, boolean claimFileExists, String readyMsg, String missingFileErrMsg) {
        if (!planStillMatches) {
            return new ClaimExit("unknown", "", true, true, true);
        }
        if (!claimFileExists) {
            return new ClaimExit("error", missingFileErrMsg, true, false, false);
        }
        return new ClaimExit("ready", readyMsg, false, false, false);
    }

    static ClaimExit decidePostInstallCompletion(
            boolean planStillMatches, boolean installSucceeded, String okMsg, String failMsg) {
        if (!planStillMatches) {
            return new ClaimExit("unknown", "", true, true, true);
        }
        if (installSucceeded) {
            return new ClaimExit("uptodate", okMsg, true, true, false);
        }
        return new ClaimExit("error", failMsg, true, true, false);
    }

    private void applyClaimExitLocked(PatchClaim claim, ClaimExit ex) {
        if (activePatchClaim == claim) activePatchClaim = null;
        if (ex.deleteClaimFile && claim != null && claim.file != null) claim.file.delete();
        if (ex.clearCandidate) {
            app.file = null;
            app.url = null;
            app.patchMeta = null;
            app.patchSig = null;
            appWaiting = false;
            appWaitingUser = false;
            prefs().edit().remove("appStaged").apply();
        }
        app.set(ex.nextState, ex.nextMsg);
    }

    private void releasePendingDevkitAfterHotpatch() {
        boolean launch = false;
        synchronized (this) {
            if (devkitPendingLaunch) {
                devkitPendingLaunch = false;
                if ("ready".equals(devkit.state) && !devkitMoving() && !appInstalling()) {
                    devkitLaunching = true;
                    launch = true;
                }
            }
        }
        if (launch) startDevkitApply();
    }

    private void releaseHotpatchClaimToReady(PatchClaim claim, String readyMsg) {
        boolean triggerRecheck = false;
        synchronized (this) {
            if (activePatchClaim != claim) return;
            boolean planMatches = appPlanGen == claim.gen && wantFlavor().equals(flavor());
            boolean fileOk = claim.file != null && claim.file.isFile();
            ClaimExit ex = decidePreInstallRelease(planMatches, fileOk, readyMsg, Tr.t("安装包不见了，重新检查更新"));
            applyClaimExitLocked(claim, ex);
            triggerRecheck = ex.triggerRecheck;
        }
        if (triggerRecheck) checkAsync(true);
        releasePendingDevkitAfterHotpatch();
    }

    private ApkClaim tryClaimApkLocked(boolean user) {
        if (appInstalling() || activeApkClaim != null || !"ready".equals(app.state) || app.patchMeta != null) return null;
        if (discardStaleAppLocked(app.candGen, app.candFlavor) || deferApp(user)) return null;
        activeApkClaim = new ApkClaim(app);
        app.set("installing", "");
        return activeApkClaim;
    }

    static boolean abandonAndConfirmGone(int sessionId,
            java.util.function.IntConsumer abandoner,
            java.util.function.IntPredicate sessionAlive) {
        if (sessionId < 0) return true;
        try {
            abandoner.accept(sessionId);
            return true;
        } catch (RuntimeException e) {
            try {
                return !sessionAlive.test(sessionId);
            } catch (RuntimeException checkEx) {
                return false;
            }
        }
    }

    private boolean tryAbandonPackageSession(int sessionId) {
        if (sessionId < 0) return true;
        final PackageInstaller pi;
        try {
            pi = ctx.getPackageManager().getPackageInstaller();
        } catch (RuntimeException e) {
            return false;
        }
        return abandonAndConfirmGone(sessionId, pi::abandonSession, id -> pi.getSessionInfo(id) != null);
    }

    /** 仅在系统安装会话确认已撤销或已结束时，才解除本地待确认票据归属并取消通知 #40。 */
    private boolean tryReleaseAwaitingApkClaimLocked() {
        ApkClaim claim = activeApkClaim;
        if (claim == null) return true;
        if (!claim.isAwaitingUser()) return false;
        if (!tryAbandonPackageSession(claim.session)) return false;
        try { ctx.getSystemService(NotificationManager.class).cancel(40); }
        catch (Exception ignored) {}
        activeApkClaim = null;
        prefs().edit().remove("appInstallSession").apply();
        return true;
    }

    /** 系统弹窗 / 通知待用户确认：返回 true 表示回执属于当前有效安装会话，允许弹出系统确认页或挂通知。 */
    synchronized boolean onInstallPendingUser(String what, int session) {
        if (!"app".equals(what)) return true;
        if (activeApkClaim == null || !activeApkClaim.acceptsResult(session)) {
            if (session >= 0) tryAbandonPackageSession(session);
            return false;
        }
        ApkClaim claim = activeApkClaim;
        if (!appPlanMatchesLocked(claim.gen, claim.target)) {
            if (tryAbandonPackageSession(session)) {
                try { ctx.getSystemService(NotificationManager.class).cancel(40); }
                catch (Exception ignored) {}
                releaseApkLocked(claim);
            } else {
                claim.markAwaitingUser();
                app.set("ready", "");
            }
            return false;
        }
        claim.markAwaitingUser();
        app.set("ready", "");
        return true;
    }

    void schedulePendingUserFallback(final ApkClaim claim, final int session, long delayMs) {
        APK_SESSION_WATCHDOG.schedule(() -> {
            synchronized (Updater.this) {
                if (activeApkClaim == claim && claim.acceptsResult(session) && !claim.isAwaitingUser()) {
                    recoverEndedSessionLocked();
                }
            }
        }, Math.max(1L, delayMs), java.util.concurrent.TimeUnit.MILLISECONDS);
    }

    /** 校验、探忙、暂停网关均可耗时。真正交给任一安装器前，再与切换方案串行判定一次。 */
    private synchronized boolean handOffApk(ApkClaim claim, int session, boolean foreground) {
        if (activeApkClaim != claim || claim.handedOff) return false;
        if (!claim.tryHandOff(appPlanGen, wantFlavor(), session)) {
            releaseApkLocked(claim);
            return false;
        }
        if (session >= 0) {
            SharedPreferences.Editor edit = prefs().edit().putInt("appInstallSession", session);
            if (foreground) edit.putLong("reopenAt", System.currentTimeMillis());
            edit.apply();
            schedulePendingUserFallback(claim, session, APK_PENDING_FALLBACK_MS + 50L);
        }
        return true;
    }

    static boolean canResumeApkSession(int expected, int session, String pkg, String installer, String target, boolean committed) {
        return expected >= 0 && expected == session && committed && pkg != null && pkg.equals(installer) && pkg.equals(target);
    }

    /** 冷启动时只凭系统中仍存在的已提交自更新会话恢复互斥。仅有回执编号不能阻止重试。 */
    private void restoreApkSession() {
        int id = prefs().getInt("appInstallSession", -1);
        if (id < 0) return;
        try {
            PackageInstaller.SessionInfo info = ctx.getPackageManager().getPackageInstaller().getSessionInfo(id);
            if (info == null || !canResumeApkSession(id, info.getSessionId(), ctx.getPackageName(),
                    info.getInstallerPackageName(), info.getAppPackageName(),
                    Build.VERSION.SDK_INT >= 29 ? info.isCommitted() : info.isSealed())) return;
            ApkClaim claim = new ApkClaim(app);
            if (!claim.tryHandOff(appPlanGen, wantFlavor(), id)) return;
            claim.markAwaitingUser();
            activeApkClaim = claim;
        } catch (RuntimeException e) {
            Log.w(TAG, "恢复安装会话失败", e);
        }
    }

    /** 若系统取消或结束会话却未送达结果，在下一次操作时允许重试；若广播被系统延迟或吞掉，超时后退回待用户确认态防卡死。 */
    private void recoverEndedSessionLocked() {
        ApkClaim claim = activeApkClaim;
        if (claim == null || claim.session < 0) return;
        boolean alive;
        try {
            alive = ctx.getPackageManager().getPackageInstaller().getSessionInfo(claim.session) != null;
        } catch (RuntimeException e) {
            Log.w(TAG, "查询安装会话失败", e);
            return;
        }
        if (!alive) {
            if (releaseApkLocked(claim)) app.set("ready", "");
        } else if (claim.shouldFallbackToAwaitingUser(System.nanoTime() / 1_000_000L)) {
            claim.markAwaitingUser();
            app.set("ready", "");
        }
    }

    /** 返回 false 表示票据已失效，调用方不得再覆盖新方案的状态；释放有效票据时先退出 installing，避免 markOnly36 被残留状态自锁。 */
    private boolean releaseApkLocked(ApkClaim claim) {
        if (activeApkClaim != claim) return false;
        activeApkClaim = null;
        if (claim.session >= 0) prefs().edit().remove("appInstallSession").apply();
        if (discardStaleAppLocked(claim.gen, claim.target)) return false;
        if ("installing".equals(app.state)) app.set("ready", "");
        return true;
    }

    private void runClaimedApk(ApkClaim claim, boolean user) {
        boolean verified = false;
        try {
            // 冷启动恢复的文件也按入队方案复核，校验期间不读可变的 app.*。
            if (claim.file == null || !claim.file.isFile()) throw new IOException(Tr.t("安装包不见了，重新检查更新"));
            checkApkSigner(claim.file, claim.target);
            if (!isSha(claim.sha) || !claim.sha.equals(Installer.sha256(claim.file)))
                throw new IOException(Tr.t("安装包和下载时校验的不是同一份，已删掉，重新检查更新"));
            verified = true;
            boolean silent = !claim.forceSystem && Priv.verified() && !gatewayBusy();
            boolean fgAtCheck = MainActivity.appForeground();
            synchronized (this) {
                // 校验中已切换的请求不暂停网关，也不再创建系统安装会话。
                if (!appPlanMatchesLocked(claim.gen, claim.target)) {
                    releaseApkLocked(claim);
                    return;
                }
                if (!user && (!loopOn || !silent || fgAtCheck)) {
                    if (!releaseApkLocked(claim)) return;
                    app.set("ready", "");
                    if (loopOn) notifyReady(app);
                    return;
                }
            }
            if (silent) {
                // 前台不能提前停网关，否则 pm install 校验期间 WebView 会报 502。
                boolean fg = MainActivity.appForeground();
                if (!fg) GatewayService.pause(true);
                String out;
                try {
                    if (!handOffApk(claim, -1, false)) return;
                    out = Priv.pipeInstall(claim.file, fg, claim.version);
                } finally { if (!fg) GatewayService.pause(false); }
                Log.i(TAG, "pm install → " + out);
                synchronized (this) {
                    if (!releaseApkLocked(claim)) return;
                    if (sdkTooOld(out) && "28".equals(claim.target)) { markOnly36(out.trim()); return; }
                    if (out != null && out.contains("Success")) {
                        prefs().edit().remove("appStaged").apply();
                        app.set("uptodate", "");
                    } else {
                        app.silentFail = true;
                        prefs().edit().putBoolean("appSilentFail", true).apply();
                        app.set("ready", Tr.f("静默安装失败（{0}），点安装走系统确认", out));
                    }
                }
                return;
            }
            // 系统安装器异步回调，直到 onInstallResult 才释放票据。冷启动可按回执编号排除旧请求。
            Apk.install(ctx, claim.file, "app", session -> handOffApk(claim, session, MainActivity.appForeground()));
        } catch (Exception e) {
            synchronized (this) {
                if (!releaseApkLocked(claim)) return;
                if (!verified) {
                    if (claim.file != null) claim.file.delete();
                    prefs().edit().remove("appStaged").apply();
                }
                app.set("error", (verified ? Tr.t("安装失败：") : "") + e.getMessage());
            }
        }
    }

    /** 自动安装与手动安装共用同一认领入口，整包无法静默安装时只发通知。 */
    private void maybeSilentInstallApp() {
        PatchClaim patch;
        ApkClaim apk;
        synchronized (this) {
            if (!loopOn || !"ready".equals(app.state)) return;
            patch = app.patchMeta != null ? tryClaimHotpatchLocked(false) : null;
            apk = app.patchMeta == null ? tryClaimApkLocked(false) : null;
        }
        if (patch != null) runClaimedHotpatch(patch, false);
        else if (apk != null) runClaimedApk(apk, false);
    }

    private void runClaimedHotpatch(PatchClaim claim, boolean user) {
        if (user ? gatewayBusy() : gatewayRuntimeBusy()) {
            releaseHotpatchClaimToReady(claim, user ? Tr.t("有任务正在跑，等它结束再装") : Tr.t("热更新已就绪，空闲时自动生效"));
            return;
        }
        boolean deferred = false;
        synchronized (this) {
            if (appPlanGen != claim.gen || !wantFlavor().equals(flavor())) {
                // 锁外将在下方统一触发重查并释放工具包等待
            } else if (devkitMoving()) {
                if (claim.file != null && claim.file.isFile()) {
                    activePatchClaim = null;
                    if (!deferApp(user)) {
                        app.set("ready", user ? Tr.t("有任务正在跑，等它结束再装") : Tr.t("热更新已就绪，空闲时自动生效"));
                    }
                    deferred = true;
                }
            }
        }
        if (deferred) return;
        synchronized (this) {
            if (appPlanGen != claim.gen || !wantFlavor().equals(flavor()) || claim.file == null || !claim.file.isFile()) {
                releaseHotpatchClaimToReady(claim, "");
                return;
            }
        }
        boolean pausedGw = false;
        boolean kickGw = false;
        try {
            GatewayService.pause(true, Tr.t("正在应用热更新…"));
            pausedGw = true;
            for (int i = 0; i < 34 && (GatewayService.hasLiveGatewayProcess() || pingGateway()); i++) {
                sleep(150);
            }
            if (GatewayService.hasLiveGatewayProcess() || pingGateway()) {
                // 停机宽限内网关仍未完全退出：绝不在进程存活时切换 files/app，退回 ready 待下次空闲再试
                GatewayService.pause(false, null);
                pausedGw = false;
                releaseHotpatchClaimToReady(claim, user ? Tr.t("有任务正在跑，等它结束再装") : Tr.t("热更新已就绪，空闲时自动生效"));
                return;
            }
            synchronized (this) {
                if (appPlanGen != claim.gen || !wantFlavor().equals(flavor()) || claim.file == null || !claim.file.isFile()) {
                    GatewayService.pause(false, null);
                    pausedGw = false;
                    releaseHotpatchClaimToReady(claim, "");
                    return;
                }
            }
            kickGw = true;
            HotPatch.Meta m = HotPatch.install(ctx, env, claim.file, claim.meta, claim.sig);
            try { ctx.getSystemService(NotificationManager.class).cancel(21); } catch (Exception ignored) {}
            boolean triggerRecheck;
            synchronized (this) {
                refreshCurrent();
                boolean planMatches = appPlanGen == claim.gen && wantFlavor().equals(flavor());
                ClaimExit ex = decidePostInstallCompletion(planMatches, true, Tr.t("热更新已生效"), "");
                applyClaimExitLocked(claim, ex);
                triggerRecheck = ex.triggerRecheck;
            }
            Ledger.add(env, "install", true, Tr.f("已应用热更新 v{0}", m.version),
                new JSONObject().put("sha256", m.archiveSha).put("seq", m.seq));
            if (triggerRecheck) checkAsync(true);
        } catch (Exception e) {
            boolean triggerRecheck;
            synchronized (this) {
                boolean planMatches = appPlanGen == claim.gen && wantFlavor().equals(flavor());
                ClaimExit ex = decidePostInstallCompletion(planMatches, false, "", Tr.t("安装失败：") + e.getMessage());
                applyClaimExitLocked(claim, ex);
                triggerRecheck = ex.triggerRecheck;
            }
            try { Ledger.add(env, "install", false, Tr.t("安装失败：") + e.getMessage(), null); } catch (Exception ignored) {}
            if (triggerRecheck) checkAsync(true);
        } finally {
            if (pausedGw) {
                if (kickGw) GatewayService.pauseKick();
                GatewayService.pause(false, null);
            }
            releasePendingDevkitAfterHotpatch();
        }
    }

    void onInstallResult(String what, boolean ok, String msg) {
        onInstallResult(what, ok, msg, -1);
    }

    synchronized void onInstallResult(String what, boolean ok, String msg, int session) {
        if (!"app".equals(what)) return;
        if (activeApkClaim != null) {
            if (!activeApkClaim.acceptsResult(session) || !releaseApkLocked(activeApkClaim)) return;
        } else {
            // 进程重建后只接收同一份待装 APK 的回执，兼容旧版未携带 session 的回调。
            if (session != prefs().getInt("appInstallSession", -1) || app.patchMeta != null || !"ready".equals(app.state)) return;
            prefs().edit().remove("appInstallSession").apply();
        }
        if (!ok && sdkTooOld(msg) && "28".equals(wantFlavor())) { markOnly36(msg); return; }
        if (ok) prefs().edit().remove("appStaged").apply();
        app.set(ok ? "uptodate" : "ready", ok ? "" : msg);
    }

    /** 卸载之后（MainActivity.uninstallUi）：状态改成「未安装」 */
    void claudeRemoved() { refreshCurrent(); claude.set("missing", ""); }

    private boolean installClaude(String ver) {
        claude.set("installing", "");
        claude.done = 0; claude.total = 0;
        try {
            int rc = installer(claude).run(env.bin("bash").getPath(), new File(env.app, "scripts/install-claude.sh").getPath(), ver);
            refreshCurrent();
            if (rc != 0) throw new IOException(Tr.t("install-claude.sh 返回 ") + rc);
            env.claudeOffFlag().delete();        // 装上了：以后照常跟着更新走
            claude.set("uptodate", Tr.f("已更新到 {0}（下一轮对话起生效）", claude.current));
            return true;
        } catch (Exception e) { claude.set("error", e.getMessage()); return false; }
    }

    // ── 工具包替换 ───────────────────────────────────────────────────────
    boolean devkitStaged() { return "ready".equals(devkit.state) && devkit.file != null && devkit.file.isFile(); }

    void cancelDevkitLaunch() { synchronized (this) { devkitLaunching = false; } releaseApp(); }

    /** 交给界面做：替换期间网关要停，界面切回安装进度页 */
    private void startDevkitApply() {
        try {
            if (gatewayBusy()) {
                synchronized (this) { devkitLaunching = false; devkit.set("ready", Tr.t("有任务正在跑，等它结束再装")); }
                releaseApp();
                return;
            }
            ctx.startActivity(MainActivity.internal(ctx, MainActivity.ACTION_APPLY_DEVKIT).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        } catch (Exception e) {
            synchronized (this) { devkitLaunching = false; }
            releaseApp();
            Log.w(TAG, "startDevkitApply failed", e);
        }
    }

    private static final class Unverified extends IOException {
        Unverified() { super(Tr.t("已下载的工具包核实不了来源，已删除；重新检查更新会再下一次")); }
    }
    /** 待装记录是从 prefs 里读回来的（进程重启过）：那是本应用 uid 的普通文件，同 uid 的脚本写得进去，装之前要重新核来源 */
    private boolean stagedFromPrefs;
    /** 从 prefs 接上的待装工具包：按下载时同样的规矩再核一遍来源（11-03 审查 L-15）。
     *  按块装：modules.json 要验得过签名、属于这个 tag（或就是 APK 钉的那份）；整包：sha256 是 APK 钉的，或者有验得过签名的同 tag 清单写着它 */
    private void verifyStaged() throws Exception {
        String base = devkit.base, tag = tagOf(base);
        JSONObject pin = devkitPin(ctx);
        if (devkit.modules != null) {
            JSONObject pm = pin == null ? null : pin.optJSONObject("modules");
            boolean ok = pm != null && devkit.modSha.equals(pm.optString("sha256"));
            if (!ok) {
                byte[][] got = new byte[1][];
                fetchDevkitFile(base, "modules.json.sig", got);
                JSONObject mj = new JSONObject(new String(devkit.modules, StandardCharsets.UTF_8));
                ok = Ed25519.verifyIndex(devkit.modules, new String(got[0], StandardCharsets.UTF_8)) && tag.equals(mj.optString("release"));
            }
            if (!ok) throw new Unverified();
            return;
        }
        JSONObject pgz = pin == null ? null : pin.optJSONObject("gz");
        if (pgz != null && devkit.sha != null && devkit.sha.equals(pgz.optString("sha256"))) return;
        byte[][] got = new byte[1][];
        fetchDevkitFile(base, "devkit.lock.json", got);
        JSONObject lock = new JSONObject(new String(got[0], StandardCharsets.UTF_8)), lgz = lock.optJSONObject("gz");
        if (!lockSigned(base, got[0]) || lgz == null || devkit.sha == null || !devkit.sha.equals(lgz.optString("sha256")))
            throw new Unverified();
    }

    /** 在 MainActivity 的线程里调。ins 的进度打到安装界面 */
    void applyDevkit(Installer ins) throws Exception { applyDevkit(ins, true); }

    static final class GatewayStopTimeoutException extends IOException {
        GatewayStopTimeoutException(String msg) { super(msg); }
    }

    static void ensureGatewayStoppedForReplace(boolean liveProcess, boolean pingAlive, String busyMsg)
            throws GatewayStopTimeoutException {
        if (liveProcess || pingAlive) {
            throw new GatewayStopTimeoutException(busyMsg);
        }
    }

    static boolean canEnterDevkitApply(boolean appInstalling, String devkitState) {
        return !appInstalling && !"installing".equals(devkitState) && !"downloading".equals(devkitState);
    }

    /** interactive=false 用于冷启动 boot()：过期或降级的暂存包直接丢弃清理并返回 false，绝不在启动阶段弹确认框阻塞 */
    boolean applyDevkit(Installer ins, boolean interactive) throws Exception {
        synchronized (this) {
            if (!canEnterDevkitApply(appInstalling(), devkit.state)) {
                devkitLaunching = false;
                if (!interactive) return false;
                throw new IOException(Tr.t("正在应用热更新…"));
            }
            // 先占住 devkitLaunching，阻断降级确认弹窗等前置检查期间热更并发认领
            devkitLaunching = true;
        }
        boolean ownedInstall = false;
        try {
            String tag = tagOf(devkit.base);
            if (!interactive && stagedDevkitOutdated(tag, devkitFloor())) {
                Log.i(TAG, "启动时跳过并清理过期的待装工具包 " + tag);
                synchronized (this) { repairing = false; devkitLaunching = false; clearStagedDevkit(null, pinnedInstalled() ? "uptodate" : "unknown"); }
                releaseApp();
                return false;
            }
            JSONObject pin = devkitPin(ctx);
            String floor = downgradeFloorForInstall(tag, tagOf(installedDevkitBase()), pin != null ? pin.optString("tag", "") : "", repairing);
            if (floor != null) {
                if (!interactive) {
                    Log.i(TAG, "启动时跳过降级工具包 " + tag + "（当前 " + floor + "）");
                    synchronized (this) { repairing = false; devkitLaunching = false; clearStagedDevkit(null, pinnedInstalled() ? "uptodate" : "unknown"); }
                    releaseApp();
                    return false;
                }
                if (!allowDevkitDowngrade(tag, floor, repairing ? Tr.t("修复开发工具包") : Tr.t("安装开发工具包"))) {
                    synchronized (this) { repairing = false; devkitLaunching = false; clearStagedDevkit(null, pinnedInstalled() ? "uptodate" : "unknown"); }
                    releaseApp();
                    throw new IOException(Tr.f("{0} 比现在装着的开发工具包旧，没有安装", tag));
                }
            }
            synchronized (this) {
                if (!canEnterDevkitApply(appInstalling(), devkit.state)) {
                    devkitLaunching = false;
                    if (!interactive) return false;
                    throw new IOException(Tr.t("正在应用热更新…"));
                }
                ownedInstall = true;
                devkitVerifyGen++;
                devkitLaunching = false;
                devkit.set("installing", "");
            }
            try {
                // 落盘以后可能过了好几天、经历过 APK 升级：装之前再核一遍，坏了就删掉重下，不拿它去换掉能用的旧版
                ins.step(Tr.t("核对已下载的工具包…"));
                if (devkit.modSha != null ? !devkit.modSha.equals(Installer.sha256(devkit.file)) : devkit.sha != null && !devkit.sha.equals(Installer.sha256(devkit.file))) {
                    clearStagedDevkit(null, null);
                    throw new IOException(Tr.t("已下载的工具包校验不通过，已删除；重新检查更新会再下一次"));
                }
                if (stagedFromPrefs) {
                    try { verifyStaged(); }
                    catch (Exception e) {
                        // 连不上网核不了：留着下次再核；核出来不对：连同模块分块包一起清干净
                        if (e instanceof Unverified) clearStagedDevkit(null, null);
                        throw e;
                    }
                    stagedFromPrefs = false;
                }
            } catch (Exception e) { devkit.set("error", e.getMessage()); releaseApp(); throw e; }
            GatewayService.pause(true);
            try {
                for (int i = 0; i < 40 && (GatewayService.hasLiveGatewayProcess() || pingGateway()); i++) Thread.sleep(250);
                ensureGatewayStoppedForReplace(GatewayService.hasLiveGatewayProcess(), pingGateway(), Tr.t("有任务正在跑，等它结束再装"));
                if (devkit.modules != null) ins.installModules(devkit.modules, devkit.moduleIds, devkit.base, devkit.sha, false);
                else ins.installDevkit(devkit.file.getPath(), devkit.base, devkit.sha, devkit.tarSha);
                devkit.file.delete();
                prefs().edit().remove("devkitStaged").apply();
                refreshCurrent();
                devkit.set("uptodate", "");
                ctx.getSystemService(NotificationManager.class).cancel(20);
                Ledger.add(env, repairing ? "repair" : "install", true, (repairing ? Tr.t("修复完成：重装 ") : Tr.t("已装上 ")) + tagOf(devkit.base),
                    new JSONObject().put("sha256", devkit.sha));
                return true;
            } catch (GatewayStopTimeoutException stopEx) {
                devkit.set("ready", stopEx.getMessage());
                if (!interactive) return false;
                throw stopEx;
            } catch (Exception e) {
                devkit.set("error", e.getMessage());
                Ledger.add(env, repairing ? "repair" : "install", false, (repairing ? Tr.t("修复失败：") : Tr.t("安装失败：")) + e.getMessage(), null);
                throw e;
            } finally {
                GatewayService.pause(false);
            }
        } finally {
            synchronized (this) {
                if (ownedInstall) repairing = false;
                devkitLaunching = false;
            }
            releaseApp();
        }
    }

    // ── 校验与修复 ─────────────────────────────────────────────────────────
    /** 后台核对已装工具包。full=false：只看文件在不在（启动时自动跑）；full=true：逐个算哈希（用户点的） */
    /** 检查更新时工具包正在校验、被跳过了：校验一结束就补查一次，不然它会一直显示「未检查」 */
    private volatile boolean recheckDevkit;

    private void recheckAfterVerify() {
        if (!recheckDevkit) return;
        recheckDevkit = false;
        new Thread(() -> {
            try { for (int i = 0; i < 120 && checking; i++) Thread.sleep(250); } catch (InterruptedException ignored) {}
            checkAsync(true);
        }, "upd-recheck").start();
    }

    JSONObject verifyAsync(boolean full) {
        JSONObject r = new JSONObject();
        try {
            if (!env.devkitReady()) return r.put("ok", false).put("message", Tr.t("开发工具包还没装好"));
            final String prev, prevMsg;
            final long vGen;
            synchronized (this) {
                if (devkitMoving()) return r.put("ok", true).put("message", Tr.t("进行中"));
                prev = devkit.state; prevMsg = devkit.message;
                vGen = ++devkitVerifyGen;
                devkit.set("verifying", full ? Tr.t("逐个文件核对哈希") : "");
                devkit.done = 0; devkit.total = 0;
            }
            new Thread(() -> {
                try {
                    JSONObject v = installer(devkit).verifyDevkit(full);
                    v.put("full", full).put("at", System.currentTimeMillis());
                    int nBad = v.optInt("missing") + v.optInt("changed");
                    boolean manifest = v.optBoolean("manifest");
                    boolean shouldRecheck = false;
                    synchronized (this) {
                        if (!canCommitVerifyResult(vGen, devkitVerifyGen, devkit.state)) {
                            Log.i(TAG, "工具包校验结果已过时，忽略写回");
                            return;
                        }
                        lastVerify = v;
                        if (!manifest) {
                            devkit.set(full ? "damaged" : prev, full ? Tr.t("这一版工具包没带文件清单，没法逐个核对；可以修复（重装同一版本）") : prevMsg);
                            shouldRecheck = !full;
                        } else if (nBad == 0) {
                            // 之前是「出错」（多半是上次检查 / 下载没成功）也一样：装着的这份完好，就别再挂着出错和一个点了没用的「重试」
                            devkit.set("damaged".equals(prev) || "error".equals(prev) ? "uptodate" : prev, full ? Tr.f("已核对 {0} 个文件，全部完好", v.optInt("total")) : prevMsg);
                            shouldRecheck = true;
                        } else {
                            devkit.set("damaged", (v.optInt("missing") > 0 ? Tr.f("缺 {0} 个文件", v.optInt("missing")) : "")
                                + (v.optInt("missing") > 0 && v.optInt("changed") > 0 ? "、" : "")
                                + (v.optInt("changed") > 0 ? Tr.f("{0} 个文件内容不对", v.optInt("changed")) : "") + Tr.t("，点修复重装同一版本"));
                        }
                    }
                    // 启动时的快速自检每次都跑，没问题就不记，免得账本被刷满
                    if (full || nBad > 0 || !manifest)
                        Ledger.add(env, "verify", manifest && nBad == 0,
                            (full ? Tr.t("完整校验") : Tr.t("快速自检")) + Tr.t("：") + (!manifest ? Tr.t("没有文件清单，无法核对")
                                : nBad == 0 ? Tr.f("{0} 个文件完好", v.optInt("total"))
                                : Tr.f("缺 {0} 个、内容不对 {1} 个", v.optInt("missing"), v.optInt("changed"))),
                            new JSONObject().put("installed", tagOf(installedDevkitBase())).put("total", v.optInt("total"))
                                .put("missing", v.optInt("missing")).put("changed", v.optInt("changed")).put("samples", v.optJSONArray("samples")));
                    if (shouldRecheck) recheckAfterVerify();
                    if (!full && manifest && nBad > 0) notifyDamaged(v);
                } catch (Exception e) {
                    boolean committed = false;
                    synchronized (this) {
                        if (canCommitVerifyResult(vGen, devkitVerifyGen, devkit.state)) {
                            recheckDevkit = false;
                            devkit.set("error", Tr.t("校验失败：") + e.getMessage());
                            committed = true;
                        }
                    }
                    if (committed) Ledger.add(env, "verify", false, Tr.t("校验失败：") + e.getMessage(), null);
                } finally {
                    releaseApp();
                }
            }, "upd-verify").start();
            return r.put("ok", true).put("message", full ? Tr.t("开始逐个核对（一两分钟）") : Tr.t("开始核对"));
        } catch (Exception e) {
            try { r.put("ok", false).put("message", e.getMessage()); } catch (Exception ignored) {}
            return r;
        }
    }

    /** 修复：把已装的那一版（不知道是哪版就用本 APK 内置的那版）重新下载、重装。用户自装的 pip / npm 包照常保留 */
    JSONObject repair() {
        JSONObject r = new JSONObject();
        synchronized (this) {
            if (devkitMoving() || appInstalling()) {
                try { return r.put("ok", true).put("message", Tr.t("进行中")); } catch (Exception ignored) { return r; }
            }
            devkitVerifyGen++;
            devkit.set("downloading", "");
            repairing = true;
        }
        boolean started = false;
        boolean touchedPlan = false;
        try {
            String base = installedDevkitBase();
            if (base.isEmpty()) base = pinnedDevkitBase();
            boolean modular = new Installer(env, null).readModules() != null;
            JSONObject pin = devkitPin(ctx), lock;
            byte[] lockBytes = null;
            if (pin != null && base.equals(pin.optString("base")) && pin.optJSONObject("gz") != null) lock = pin;
            else {
                byte[][] got = new byte[1][];
                fetchDevkitFile(base, "devkit.lock.json", got);
                lockBytes = got[0];
                lock = new JSONObject(new String(lockBytes, StandardCharsets.UTF_8));
                // 整包重装同样要清单可信（审查 H3）：没签名的整包旧版，改装本 APK 钉的那版
                if (!modular && !lockSigned(base, lockBytes) && pin != null && pin.optJSONObject("gz") != null) {
                    base = pin.optString("base"); lock = pin; lockBytes = null;
                }
            }
            if (!ctx.getPackageName().equals(lock.optString("target")) || lock.optInt("compat", 1) != DEVKIT_COMPAT)
                return r.put("ok", false).put("message", Tr.f("{0} 与本版 cccodroid 不兼容", tagOf(base)));
            JSONObject gz = lock.getJSONObject("gz"), tar = lock.optJSONObject("tar");
            touchedPlan = true;
            devkit.base = base; devkit.latest = tagOf(base);
            devkit.sha = gz.getString("sha256"); devkit.size = gz.getLong("bytes");
            devkit.tarSha = tar != null ? tar.optString("sha256", null) : null;
            devkit.need = tar != null ? tar.optLong("bytes") : devkit.size * 4;
            devkit.url = base + gz.getString("file");
            devkit.alt = devkitMirror(base, gz.getString("file"));
            devkit.file = new File(env.files, gz.getString("file"));
            devkit.modules = null; devkit.modSha = null; devkit.moduleIds = null;
            if (modular) planModules(base);       // 模块化：按已装的块重装
            if (devkit.modules == null && lock != pin && !lockSigned(base, lockBytes)) {
                dropDevkitPlan();   // 同 checkDevkit：没核实的地址别留着给后面的「更新」「重试」用（审查 A5）
                return r.put("ok", false).put("message", Tr.f("{0} 的工具包清单没核实成（签名对不上或没取到）；过会儿再试", tagOf(base)));
            }
            final long repairPlanGen;
            final String repairWantFlavor;
            synchronized (this) {
                repairPlanGen = appPlanGen;
                repairWantFlavor = wantFlavor();
            }
            devkit.set("downloading", Tr.t("修复：重装 ") + devkit.latest);
            Ledger.add(env, "repair", true, Tr.t("开始修复：重新下载 ") + devkit.latest, null);
            new Thread(() -> download(devkit, true, repairPlanGen, repairWantFlavor), "upd-dl-devkit").start();
            started = true;
            return r.put("ok", true).put("message", Tr.f("开始下载 {0} 用于修复", devkit.latest));
        } catch (Exception e) {
            Ledger.add(env, "repair", false, Tr.t("修复没开始：") + e.getMessage(), null);
            try { r.put("ok", false).put("message", Tr.t("修复没开始：") + e.getMessage()); } catch (Exception ignored) {}
            return r;
        } finally {
            if (!started) {
                synchronized (this) {
                    repairing = false;
                    if (touchedPlan) dropDevkitPlan();
                    if ("downloading".equals(devkit.state)) devkit.set("error", r.optString("message", ""));
                }
                releaseApp();
            }
        }
    }

    private void notifyDamaged(JSONObject v) {
        String text = Tr.f("开发工具包缺了 {0} 个文件。点此打开设置修复（重装同一版本，你自己装的 pip / npm 包会保留）", v.optInt("missing"));
        PendingIntent pi = PendingIntent.getActivity(ctx, 23,
            new Intent(ctx, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        ctx.getSystemService(NotificationManager.class).notify(20, new Notification.Builder(ctx, CH)
            .setSmallIcon(android.R.drawable.stat_sys_warning)
            .setContentTitle(Tr.t("开发工具包不完整"))
            .setContentText(text)
            .setStyle(new Notification.BigTextStyle().bigText(text))
            .setContentIntent(pi).setAutoCancel(true).build());
    }

    // ── 通知 ───────────────────────────────────────────────────────────
    private void notifyReady(Item it) {
        String text = it == app ? Tr.f("新版本 v{0} 已下载，点此安装", app.latest)
            : Tr.f("开发工具包 {0} 已下载。点此安装（约 1–2 分钟，期间暂停服务）；不点的话下次打开应用且空闲时自动装", devkit.latest);
        PendingIntent pi = PendingIntent.getActivity(ctx, it == app ? 21 : 22,
            MainActivity.internal(ctx, MainActivity.ACTION_UPDATE).putExtra("item", it.id).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        Notification n = new Notification.Builder(ctx, CH)
            .setSmallIcon(android.R.drawable.stat_sys_download_done)
            .setContentTitle(Tr.f("{0} 有更新", Tr.t(it.name)))
            .setContentText(text)
            .setStyle(new Notification.BigTextStyle().bigText(text))
            .setContentIntent(pi)
            .setAutoCancel(true)
            .build();
        ctx.getSystemService(NotificationManager.class).notify(it == app ? 21 : 20, n);
    }

    // ── 小工具 ───────────────────────────────────────────────────────────
    static boolean pingGateway() {
        HttpURLConnection c = null;
        try {
            c = Env.gateway("/api/status");
            c.setConnectTimeout(800); c.setReadTimeout(1500);
            return c.getResponseCode() == 200;
        } catch (Exception e) { return false; }
        finally { if (c != null) c.disconnect(); }
    }

    static final int GW_IDLE = 0, GW_BUSY = 1, GW_UNKNOWN = 2;

    /** 网关在跑任务（或排着队）吗。问不到就当忙，宁可不打断 */
    static boolean gatewayBusy() { return probeGatewayBusyState(false, GatewayService.hasLiveGatewayProcess()) != GW_IDLE; }

    /** 网关在跑任务、排队、开着活跃终端或正在装模块/组件/压缩归档吗（自动热更新仅在明确确认 IDLE 时才切） */
    static boolean gatewayRuntimeBusy() { return probeGatewayBusyState(true, GatewayService.hasLiveGatewayProcess()) != GW_IDLE; }

    /**
     * 三态探忙（IDLE / BUSY / UNKNOWN）：
     *   · HTTP 200 明确回执 → 按 busy / runtimeBusy / queued 判 IDLE 或 BUSY；
     *   · HTTP 超时或非 200：只要宿主仍持有存活网关子进程（processAlive=true），或二次探活能通，一律判 UNKNOWN（按忙避让），
     *     彻底消除网关因 GC / 高 I/O 连续两次超时被误判为空闲而强杀的风险；仅在确认无存活网关进程且端口不通时判 IDLE。
     */
    interface GatewayConnOpener {
        HttpURLConnection open() throws Exception;
    }

    interface GatewayPinger {
        boolean ping();
    }

    static int classifyGatewayProbeFailure(boolean processAlive, boolean pingOk) {
        return (processAlive || pingOk) ? GW_UNKNOWN : GW_IDLE;
    }

    static int probeGatewayBusyState(boolean includeTerminals, boolean processAlive) {
        return probeGatewayBusyState(
            includeTerminals,
            processAlive,
            new GatewayConnOpener() { @Override public HttpURLConnection open() throws Exception { return Env.gateway("/api/status"); } },
            new GatewayPinger() { @Override public boolean ping() { return pingGateway(); } }
        );
    }

    static int probeGatewayBusyState(
            boolean includeTerminals,
            boolean processAlive,
            GatewayConnOpener opener,
            GatewayPinger pinger) {
        HttpURLConnection c = null;
        try {
            c = opener.open();
            c.setConnectTimeout(800); c.setReadTimeout(3000);
            if (c.getResponseCode() != 200) return GW_UNKNOWN;
            String raw = new String(readAll(c.getInputStream()), StandardCharsets.UTF_8);
            // 用 HotPatch.StrictJson 解析布尔与整数字段，既兼容 Android 运行时，又可在桌面 JVM 单测脱离 org.json 空桩实跑
            java.util.Map<String, Object> o = HotPatch.StrictJson.parseObject(raw);
            boolean baseBusy = Boolean.TRUE.equals(o.get("busy"));
            boolean rtBusy = o.containsKey("runtimeBusy") ? Boolean.TRUE.equals(o.get("runtimeBusy")) : baseBusy;
            boolean busy = includeTerminals ? rtBusy : baseBusy;
            Object qObj = o.get("queued");
            long queued = qObj instanceof Long ? ((Long) qObj).longValue() : 0L;
            return (busy || queued > 0L) ? GW_BUSY : GW_IDLE;
        } catch (Exception e) {
            if (processAlive) return GW_UNKNOWN;
            return classifyGatewayProbeFailure(false, pinger != null && pinger.ping());
        } finally { if (c != null) c.disconnect(); }
    }

    /** 1.2.10 > 1.2.9；非数字段忽略 */
    /** 比版本号。带后缀的预发布版（0.2.0-rc1）排在同号正式版（0.2.0）前面。
     *  0.2.0 以前把 "0.2.0-rc1" 整串拆成 0.2.0.1，判成比 0.2.0 还新，rc1 用户因此收不到 0.2.0 */
    static int cmpVer(String a, String b) {
        String[] pa = a.split("-", 2), pb = b.split("-", 2);
        int c = cmpNums(pa[0], pb[0]);
        if (c != 0) return c;
        boolean sa = pa.length > 1, sb = pb.length > 1;
        if (sa != sb) return sa ? -1 : 1;
        return sa ? cmpPre(pa[1], pb[1]) : 0;
    }

    private static int cmpPre(String a, String b) {
        String sa = a.split("\\+", 2)[0], sb = b.split("\\+", 2)[0];
        String[] x = sa.split("\\.", -1), y = sb.split("\\.", -1);
        int n = Math.min(x.length, y.length);
        for (int i = 0; i < n; i++) {
            int c = cmpPrePart(x[i], y[i]);
            if (c != 0) return c;
        }
        return Integer.compare(x.length, y.length);
    }

    private static int cmpPrePart(String a, String b) {
        int ia = 0, ib = 0, la = a.length(), lb = b.length();
        while (ia < la && ib < lb) {
            boolean da = Character.isDigit(a.charAt(ia)), db = Character.isDigit(b.charAt(ib));
            if (da && db) {
                int ja = ia, jb = ib;
                while (ja < la && Character.isDigit(a.charAt(ja))) ja++;
                while (jb < lb && Character.isDigit(b.charAt(jb))) jb++;
                String p = a.substring(ia, ja).replaceFirst("^0+", "");
                String q = b.substring(ib, jb).replaceFirst("^0+", "");
                int c = p.length() != q.length() ? Integer.compare(p.length(), q.length()) : p.compareTo(q);
                if (c != 0) return c < 0 ? -1 : 1;
                ia = ja; ib = jb;
            } else if (da != db) {
                return da ? -1 : 1;
            } else {
                int ja = ia, jb = ib;
                while (ja < la && !Character.isDigit(a.charAt(ja))) ja++;
                while (jb < lb && !Character.isDigit(b.charAt(jb))) jb++;
                int c = a.substring(ia, ja).compareToIgnoreCase(b.substring(ib, jb));
                if (c != 0) return c < 0 ? -1 : 1;
                ia = ja; ib = jb;
            }
        }
        return Integer.compare(la - ia, lb - ib);
    }

    private static int cmpNums(String a, String b) {
        String[] x = a.split("[^0-9]+"), y = b.split("[^0-9]+");
        for (int i = 0; i < Math.max(x.length, y.length); i++) {
            // 按字符串比数值：超过 long 的数字段 parseLong 会抛（审查 10-30 第九份 安卓低16）
            String p = i < x.length ? x[i].replaceFirst("^0+", "") : "", q = i < y.length ? y[i].replaceFirst("^0+", "") : "";
            int c = p.length() != q.length() ? Integer.compare(p.length(), q.length()) : p.compareTo(q);
            if (c != 0) return c < 0 ? -1 : 1;
        }
        return 0;
    }

    static byte[] readAll(java.io.InputStream in) throws IOException {
        java.io.ByteArrayOutputStream b = new java.io.ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        for (int r; (r = in.read(buf)) > 0; ) b.write(buf, 0, r);
        return b.toByteArray();
    }
    private static void sleep(long ms) { try { Thread.sleep(ms); } catch (InterruptedException ignored) {} }
}
