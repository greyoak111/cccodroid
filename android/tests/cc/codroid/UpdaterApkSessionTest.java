package cc.codroid;

import android.app.NotificationManager;
import android.content.Context;
import android.content.ContextWrapper;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageInfo;
import android.content.pm.PackageInstaller;
import android.content.pm.PackageManager;
import android.content.res.AssetManager;
import java.io.File;
import java.io.IOException;
import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * 整包 APK 自更新会话状态机端到端 JVM 故障注入回归测试（五审 P1-01 / P1-02 / P2-01 / P2-02）：
 *   直接实例化并调用真实 Updater 与 Events 方法，验证：
 *   1. P1-01：未经 STATUS_PENDING_USER_ACTION 直接拒装 targetSdk 28（含系统安装器与静默 pm install 收尾），不残留 installing；
 *   2. P1-02：丢待确认广播时，仅靠 status() 轮询与后台 15s 定时器均可自动从 installing 恢复 ready 并放行工具包；
 *   3. P2-01：旧 session 的迟到 STATUS_PENDING_USER_ACTION 广播在 Events 入口即被拦截，不弹旧确认框、不覆盖通知 #40；
 *   4. P2-02：abandonSession 抛异常且系统会话仍存活时保留本地归属，拒绝切方案与重复创建新会话。
 */
public final class UpdaterApkSessionTest {
    private static int checks = 0;

    private static void ok(String name, boolean cond) {
        if (!cond) throw new AssertionError("断言失败: " + name);
        checks++;
    }

    private static SharedPreferences memPrefs(final Map<String, Object> store) {
        final SharedPreferences.Editor editor = (SharedPreferences.Editor) Proxy.newProxyInstance(
            SharedPreferences.class.getClassLoader(),
            new Class<?>[]{ SharedPreferences.Editor.class },
            (p, m, args) -> {
                String n = m.getName();
                if ("putString".equals(n) || "putInt".equals(n) || "putLong".equals(n) || "putBoolean".equals(n)) {
                    if (args[1] == null) store.remove((String) args[0]);
                    else store.put((String) args[0], args[1]);
                    return p;
                }
                if ("remove".equals(n)) { store.remove((String) args[0]); return p; }
                if ("clear".equals(n)) { store.clear(); return p; }
                if ("commit".equals(n)) return Boolean.TRUE;
                if ("apply".equals(n)) return null;
                return p;
            }
        );
        return (SharedPreferences) Proxy.newProxyInstance(
            SharedPreferences.class.getClassLoader(),
            new Class<?>[]{ SharedPreferences.class },
            (p, m, args) -> {
                String n = m.getName();
                if ("edit".equals(n)) return editor;
                if ("contains".equals(n)) return store.containsKey((String) args[0]);
                if ("getString".equals(n)) { Object v = store.get((String) args[0]); return v instanceof String ? v : args[1]; }
                if ("getInt".equals(n)) { Object v = store.get((String) args[0]); return v instanceof Number ? ((Number) v).intValue() : args[1]; }
                if ("getLong".equals(n)) { Object v = store.get((String) args[0]); return v instanceof Number ? ((Number) v).longValue() : args[1]; }
                if ("getBoolean".equals(n)) { Object v = store.get((String) args[0]); return v instanceof Boolean ? v : args[1]; }
                if ("getAll".equals(n)) return new HashMap<>(store);
                return null;
            }
        );
    }

    private static final class StubContext extends ContextWrapper {
        final File filesDir;
        final Map<String, Object> prefData = new HashMap<>();
        final SharedPreferences prefs = memPrefs(prefData);
        final NotificationManager nm = new NotificationManager();
        final PackageInstaller pi = new PackageInstaller();
        final ApplicationInfo appInfo = new ApplicationInfo();
        final List<Intent> startedActivities = new ArrayList<>();
        final PackageManager pm;

        StubContext(File root) {
            super(null);
            this.filesDir = new File(root, "files");
            this.filesDir.mkdirs();
            new File(this.filesDir, "updates").mkdirs();
            appInfo.targetSdkVersion = 28;
            appInfo.nativeLibraryDir = new File(root, "lib").getPath();
            this.pm = new StubPm(this);
        }

        @Override public Context getApplicationContext() { return this; }
        @Override public File getFilesDir() { return filesDir; }
        @Override public String getPackageName() { return "cc.codroid"; }
        @Override public ApplicationInfo getApplicationInfo() { return appInfo; }
        @Override public SharedPreferences getSharedPreferences(String name, int mode) { return prefs; }
        @Override public PackageManager getPackageManager() { return pm; }
        @Override public AssetManager getAssets() { throw new RuntimeException("no assets in jvm stub"); }
        @Override public void startActivity(Intent intent) { startedActivities.add(intent); }
        @Override public String getSystemServiceName(Class<?> cls) {
            if (cls == NotificationManager.class) return Context.NOTIFICATION_SERVICE;
            return null;
        }
        @Override public Object getSystemService(String name) {
            if (Context.NOTIFICATION_SERVICE.equals(name)) return nm;
            return null;
        }
    }

    private static final class StubPm extends PackageManager {
        private final StubContext owner;
        StubPm(StubContext owner) { this.owner = owner; }
        @Override public PackageInstaller getPackageInstaller() { return owner.pi; }
        @Override public PackageInfo getPackageInfo(String pkg, int flags) {
            PackageInfo p = new PackageInfo();
            p.packageName = "cc.codroid";
            p.versionName = "0.8.7";
            p.versionCode = 157;
            p.applicationInfo = owner.appInfo;
            return p;
        }
    }

    private static Updater newUpdater(StubContext ctx) throws Exception {
        Field single = Updater.class.getDeclaredField("inst");
        single.setAccessible(true);
        single.set(null, null);
        Constructor<Updater> ctor = Updater.class.getDeclaredConstructor(Context.class);
        ctor.setAccessible(true);
        Updater u = ctor.newInstance(ctx);
        Field checkingF = Updater.class.getDeclaredField("checking");
        checkingF.setAccessible(true);
        checkingF.setBoolean(u, true); // 离线单测拦截真实外网 check 线程，改由 pendingRecheck 断言重查触发
        single.set(null, u);
        return u;
    }

    private static boolean takePendingRecheck(Updater u) throws Exception {
        Field f = Updater.class.getDeclaredField("pendingRecheck");
        f.setAccessible(true);
        boolean v = f.getBoolean(u);
        f.setBoolean(u, false);
        return v;
    }

    private static Updater.Item appItem(Updater u) throws Exception {
        Field f = Updater.class.getDeclaredField("app");
        f.setAccessible(true);
        return (Updater.Item) f.get(u);
    }

    private static Updater.ApkClaim stageAndClaimApk(Updater u, StubContext ctx, String flavor, int sessionId, long handOffAtMs) throws Exception {
        Updater.Item app = appItem(u);
        Field genF = Updater.class.getDeclaredField("appPlanGen");
        genF.setAccessible(true);
        File apk = new File(ctx.filesDir, "updates/cccodroid-0.8.8-" + flavor + ".apk");
        Files.write(apk.toPath(), new byte[]{ 0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4 });
        app.file = apk;
        app.size = apk.length();
        app.latest = "0.8.8";
        app.url = "https://example.com/cccodroid.apk";
        app.sha = Installer.sha256(apk);
        app.patchMeta = null;
        app.patchSig = null;
        app.candGen = genF.getLong(u);
        app.candFlavor = flavor;
        app.set("ready", "");

        Method tryClaim = Updater.class.getDeclaredMethod("tryClaimApkLocked", boolean.class);
        tryClaim.setAccessible(true);
        Updater.ApkClaim claim;
        synchronized (u) {
            claim = (Updater.ApkClaim) tryClaim.invoke(u, true);
        }
        ok("成功认领整包票据并进入 installing", claim != null && "installing".equals(app.state));
        if (sessionId >= 0) {
            PackageInstaller.SessionInfo info = new PackageInstaller.SessionInfo();
            info.sessionId = sessionId;
            ctx.pi.sessions.put(sessionId, info);
        }
        Method handOff = Updater.class.getDeclaredMethod("handOffApk", Updater.ApkClaim.class, int.class, boolean.class);
        handOff.setAccessible(true);
        ok("handOffApk 成功交接", (Boolean) handOff.invoke(u, claim, sessionId, false));
        Field atF = Updater.ApkClaim.class.getDeclaredField("handedOffAtMs");
        atF.setAccessible(true);
        atF.setLong(claim, handOffAtMs);
        return claim;
    }

    public static void main(String[] args) throws Exception {
        File tmp = Files.createTempDirectory("cccodroid-upd-apk-session-").toFile();
        try {
            // 1) P1-01a：系统安装器未经 STATUS_PENDING_USER_ACTION 直接拒装 targetSdk 28 → 不残留 installing，自动切 36
            {
                StubContext ctx = new StubContext(new File(tmp, "c1"));
                Updater u = newUpdater(ctx);
                Updater.Item app = appItem(u);
                stageAndClaimApk(u, ctx, "28", 31, System.nanoTime() / 1_000_000L);
                ctx.pi.sessions.remove(31);
                u.onInstallResult("app", false, "INSTALL_FAILED_DEPRECATED_SDK_VERSION: targetSdk 28 rejected", 31);
                ok("P1-01(系统直拒): app.state 已退出 installing 转入 unknown", "unknown".equals(app.state));
                ok("P1-01(系统直拒): wantFlavor 已切换至 36、触发补查且不阻塞工具包",
                    "36".equals(u.wantFlavor()) && !u.only36().isEmpty() && !u.appInstalling()
                    && takePendingRecheck(u) && Updater.canEnterDevkitApply(u.appInstalling(), "ready"));
            }

            // 2) P1-01b：静默 pm install 直接返回 DEPRECATED_SDK_VERSION（session == -1）→ releaseApkLocked + markOnly36 不残留 installing
            {
                StubContext ctx = new StubContext(new File(tmp, "c2"));
                Updater u = newUpdater(ctx);
                Updater.Item app = appItem(u);
                Updater.ApkClaim silentClaim = stageAndClaimApk(u, ctx, "28", -1, System.nanoTime() / 1_000_000L);
                Method rel = Updater.class.getDeclaredMethod("releaseApkLocked", Updater.ApkClaim.class);
                Method mark = Updater.class.getDeclaredMethod("markOnly36", String.class);
                rel.setAccessible(true);
                mark.setAccessible(true);
                synchronized (u) {
                    boolean okRel = (Boolean) rel.invoke(u, silentClaim);
                    ok("P1-01(静默直拒): releaseApkLocked 返回 true", okRel);
                    mark.invoke(u, "INSTALL_FAILED_DEPRECATED_SDK_VERSION: pm install rejected");
                }
                ok("P1-01(静默直拒): app.state 已退出 installing 转入 unknown、触发补查且不阻塞工具包",
                    "unknown".equals(app.state) && "36".equals(u.wantFlavor()) && !u.appInstalling()
                    && takePendingRecheck(u));
            }

            // 3) P1-02：丢 STATUS_PENDING_USER_ACTION 广播，仅调用 status() 轮询与后台定时器均可自动恢复 ready
            {
                StubContext ctx = new StubContext(new File(tmp, "c3"));
                Updater u = newUpdater(ctx);
                Updater.Item app = appItem(u);
                long nowMs = System.nanoTime() / 1_000_000L;
                stageAndClaimApk(u, ctx, "28", 41, nowMs - 1000L);
                JSONObject sEarly = u.status();
                JSONArray itemsEarly = sEarly.optJSONArray("items");
                ok("P1-02: 未满 15s 时轮询保持 installing",
                    "installing".equals(itemsEarly.optJSONObject(0).optString("state")) && u.appInstalling());

                // 推进交接时间超过 15 秒，不执行任何 apply / setFlavor，仅调用一次 status()
                Field claimF = Updater.class.getDeclaredField("activeApkClaim");
                claimF.setAccessible(true);
                Updater.ApkClaim active = (Updater.ApkClaim) claimF.get(u);
                Field atF = Updater.ApkClaim.class.getDeclaredField("handedOffAtMs");
                atF.setAccessible(true);
                atF.setLong(active, (System.nanoTime() / 1_000_000L) - Updater.APK_PENDING_FALLBACK_MS - 100L);

                JSONObject sAfter = u.status();
                ok("P1-02(仅轮询): status() 自动恢复 ready 并放行工具包",
                    "ready".equals(sAfter.optJSONArray("items").optJSONObject(0).optString("state"))
                    && "ready".equals(app.state) && !u.appInstalling() && active.isAwaitingUser());

                // 再验证无任何 status() 轮询时，主动定时器到点同样自动恢复 ready
                StubContext ctxTimer = new StubContext(new File(tmp, "c3b"));
                Updater uTimer = newUpdater(ctxTimer);
                Updater.Item appTimer = appItem(uTimer);
                Updater.ApkClaim timerClaim = stageAndClaimApk(uTimer, ctxTimer, "28", 42,
                    (System.nanoTime() / 1_000_000L) - Updater.APK_PENDING_FALLBACK_MS - 100L);
                uTimer.schedulePendingUserFallback(timerClaim, 42, 30L);
                Thread.sleep(90L);
                ok("P1-02(无轮询定时器): 后台定时器自动恢复 ready 并解除阻塞",
                    "ready".equals(appTimer.state) && !uTimer.appInstalling() && timerClaim.isAwaitingUser());
            }

            // 4) P2-01：旧 session 11 的迟到待确认广播在 Events 入口被拒，不弹窗、不覆盖当前 session 22 的通知 #40
            {
                StubContext ctx = new StubContext(new File(tmp, "c4"));
                Updater u = newUpdater(ctx);
                stageAndClaimApk(u, ctx, "28", 22, System.nanoTime() / 1_000_000L);
                Events receiver = new Events();

                Intent valid22 = new Intent(Events.ACTION_INSTALLED)
                    .putExtra("what", "app")
                    .putExtra("installSession", 22)
                    .putExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_PENDING_USER_ACTION)
                    .putExtra(Intent.EXTRA_INTENT, new Intent("confirm-22"));
                receiver.onReceive(ctx, valid22);
                ok("P2-01: 当前有效会话 22 正常挂出通知 #40",
                    ctx.nm.notifyCount == 1 && ctx.nm.posted.containsKey(40));

                Intent stale11 = new Intent(Events.ACTION_INSTALLED)
                    .putExtra("what", "app")
                    .putExtra("installSession", 11)
                    .putExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_PENDING_USER_ACTION)
                    .putExtra(Intent.EXTRA_INTENT, new Intent("confirm-11"));
                receiver.onReceive(ctx, stale11);
                ok("P2-01: 旧会话 11 的迟到广播被拦截，不启动确认界面、不覆盖通知 #40",
                    ctx.nm.notifyCount == 1 && ctx.startedActivities.isEmpty());
            }

            // 5) P2-02：abandonSession 抛异常且旧系统会话仍存活时保留本地归属，拒绝切方案与重复创建会话；会话结束后放行
            {
                StubContext ctx = new StubContext(new File(tmp, "c5"));
                Updater u = newUpdater(ctx);
                stageAndClaimApk(u, ctx, "28", 51, System.nanoTime() / 1_000_000L);
                ok("进入待确认态", u.onInstallPendingUser("app", 51));

                ctx.pi.abandonError = new SecurityException("install already in progress");
                ctx.pi.removeOnAbandonError = false;
                String swapRefused = u.setFlavor("36");
                ok("P2-02: abandon 失败且系统会话存活时拒绝切换至 36 并保持原方案",
                    swapRefused != null && swapRefused.contains("正在安装") && "28".equals(u.wantFlavor())
                    && ctx.pi.sessions.containsKey(51));

                JSONObject applyRefused = u.apply("app", true);
                ok("P2-02: abandon 失败且系统会话存活时重按安装返回正在安装，不新建第二条会话",
                    applyRefused.optBoolean("ok") && applyRefused.optString("message").contains("正在安装")
                    && ctx.pi.sessions.size() == 1);

                // 系统会话结束后，即使 abandonSession 抛异常也能通过复查释放归属并成功切换 36
                ctx.pi.removeOnAbandonError = true;
                String swapOk = u.setFlavor("36");
                ok("P2-02: 系统会话已不存在时释放归属并成功切换至 36",
                    swapOk == null && "36".equals(u.wantFlavor()) && ctx.pi.sessions.isEmpty());
            }

            System.out.println("✓ UpdaterApkSessionTest 全部通过（" + checks + " 项整包会话生命周期与故障注入断言）");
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
