package cc.codroid;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.RemoteInput;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.net.ConnectivityManager;
import android.net.NetworkCapabilities;
import android.net.nsd.NsdManager;
import android.net.nsd.NsdServiceInfo;
import android.os.Build;
import android.os.SystemClock;
import android.os.Bundle;
import android.provider.Settings;
import android.util.Log;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.InputStream;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import org.json.JSONArray;
import org.json.JSONObject;
import rikka.shizuku.Shizuku;

/**
 * Shizuku 一条龙：下载 → 安装 → 激活 → 授权 →（重启后）自动重新激活。
 *
 * 激活走"无线调试"（安卓 11+，不用电脑）。Shizuku 自己的做法也是这样，只是这里由 cccodroid 代劳：
 *   1. 用户在 开发者选项 → 无线调试 → 使用配对码配对设备，弹出 6 位码；
 *      我们用 NSD 找到本机的配对服务端口（_adb-tls-pairing._tcp），用户在通知栏的输入框里填码 —— 不用来回切应用；
 *   2. 工具包里的 adb：adb pair 127.0.0.1:端口 码 → adb connect 127.0.0.1:连接端口（_adb-tls-connect._tcp）；
 *   3. adb shell <Shizuku 的 nativeLibraryDir>/libshizuku.so —— 就是 Shizuku 的启动器，以 shell 身份拉起服务；
 *   4. 服务起来后经 ShizukuProvider 把 binder 递给我们 → 弹授权框 → 授权后顺手给自己 WRITE_SECURE_SETTINGS。
 * 重启后 Shizuku 会失效：有了 WRITE_SECURE_SETTINGS，我们能自己打开无线调试，配对过的 adb 钥匙仍被信任，
 * 于是 2–4 步全自动重来（需要连着 Wi‑Fi —— 无线调试只在 Wi‑Fi 下工作）。
 */
final class ShizukuSetup {
    static final String TAG = "cccodroid-shz";
    /** Shizuku 官方发布包的签名证书（CN=Rikka）sha256：GitHub 资产没有摘要，靠钉证书防掉包 */
    static final String PIN = "268b5590e868fb08bae7e0ac413564cd1ff88f5ccff74af9dbd0dc918e30db30";
    static final String CH = "shizuku";
    static final int NOTE = 30;
    static final String WSS = "android.permission.WRITE_SECURE_SETTINGS";

    private static ShizukuSetup inst;
    static synchronized ShizukuSetup get(Context c) { if (inst == null) inst = new ShizukuSetup(c.getApplicationContext()); return inst; }

    private final Context ctx;
    private final Env env;
    volatile String phase = "idle", message = "";
    volatile long done, total;
    private volatile boolean busy, activateAfterInstall, activateQueued;
    private volatile int pairPort = -1;
    private static final int TCP_PORT = 5555;
    private static final String TCP_SERIAL = "127.0.0.1:" + TCP_PORT;
    private volatile ScheduledExecutorService keepaliveWorker;
    private volatile String keepaliveState = "waiting";
    private volatile long keepaliveNextPrepareAt, keepaliveNextCheckAt;
    private volatile int keepaliveFailStreak;
    /** 这次配对期间看到的配对服务（名字 → 端口）。这类广播谁都能注册：不止一个时不替用户挑，要他照配对框填端口 */
    private final java.util.Map<String, Integer> pairSeen = new java.util.concurrent.ConcurrentHashMap<>();
    private NsdManager.DiscoveryListener pairDisc;

    private ShizukuSetup(Context c) {
        ctx = c;
        env = new Env(c);
        ensureNotificationChannel(c);
        flushStaleNote(c);
        new Thread(this::sweepLegacyAdb, "shz-sweep").start();
    }

    static void ensureNotificationChannel(Context c) {
        NotificationChannel ch = new NotificationChannel(CH, Tr.t("Shizuku 激活"), NotificationManager.IMPORTANCE_HIGH);
        ch.setDescription(Tr.t("无线调试配对码输入框、激活结果"));
        c.getSystemService(NotificationManager.class).createNotificationChannel(ch);
    }

    /**
     * 老版本（0.6.1 及以前）激活时 adb 服务开在 127.0.0.1:5037、用完也不停：同机任何应用连上去，就能借我们配对过的
     * 钥匙拿到 shell。新版只开私有 socket（见 adb()），这里把老版本留下的那个收掉，整个过程只做一次。
     * 能看到的进程只有自己 uid 的，所以杀不到别人的 adb。终端里自己起的 adb 服务也会被停一次（升级后仅此一次）。
     * Shizuku 已经起来、配对是我们做的：顺手把老版本打开的无线调试关掉（Shizuku 起来后不需要它，下次要用我们自己会开）
     */
    private void sweepLegacyAdb() {
        if (prefs().getInt("adbSwept", 0) >= 1) return;
        int n = 0;
        File[] ps = new File("/proc").listFiles();
        for (File p : ps == null ? new File[0] : ps) {
            if (!p.getName().matches("\\d+")) continue;
            try {
                byte[] b = java.nio.file.Files.readAllBytes(new File(p, "cmdline").toPath());
                String c = new String(b, StandardCharsets.UTF_8).replace('\0', ' ');
                if (!c.contains("fork-server") || c.contains("localfilesystem:")) continue;
                // 经加载器执行时（targetSdk 36 版）argv0 是 /system/bin/linker64，adb 在第二个
                String[] av = c.split(" ", 3);
                boolean isAdb = false;
                for (int i = 0; i < Math.min(2, av.length); i++) if (av[i].equals("adb") || av[i].endsWith("/adb")) isAdb = true;
                if (!isAdb) continue;
                android.os.Process.killProcess(Integer.parseInt(p.getName()));
                n++;
            } catch (Exception ignored) {}
        }
        boolean wifiOff = false;
        // 应用刚起来时 Shizuku 的 binder 可能还没到：等一会儿（最多 30 秒）再判断
        for (int i = 0; i < 30 && !Priv.running(); i++) { try { Thread.sleep(1000); } catch (InterruptedException e) { break; } }
        try {
            if (Build.VERSION.SDK_INT >= 30 && !adbKeepalive() && prefs().getBoolean("paired", false)
                    && hasWss() && Priv.running() && !Priv.sui() && wirelessOn() != 0) {
                Settings.Global.putInt(ctx.getContentResolver(), "adb_wifi_enabled", 0);
                wifiOff = true;
            }
        } catch (Exception e) { log("关无线调试失败：" + e.getMessage()); }
        log("清理老版本留下的 adb 服务 " + n + " 个" + (wifiOff ? "，已关掉无线调试" : ""));
        prefs().edit().putInt("adbSwept", 1).apply();
    }

    /**
     * 进程刚起来不可能有配对线程在跑，上个进程留下的「配对中…」都是孤儿。
     * 光 cancel 不够：实测（联想 ZUI，Android 15）通知服务里早就没有这条了，下拉栏里却还挂着、划不掉 ——
     * 是 SystemUI 自己留的残影（以前用 CATEGORY_CALL + fullScreenIntent，应用被升级 / 杀掉时取消没传到它那份）。
     * 对同一个键先发一条静默的再取消，SystemUI 收到「更新→删除」才会把残影丢掉。
     * 带输入框、还在等配对码的那条（通知服务里真实存在、没有进度标记）留着，它的广播会把流程重新拉起来。
     */
    private void flushStaleNote(Context c) {
        NotificationManager nm = c.getSystemService(NotificationManager.class);
        try {
            for (android.service.notification.StatusBarNotification n : nm.getActiveNotifications())
                if (n.getId() == NOTE && !n.getNotification().extras.getBoolean(EXTRA_PROGRESS)) return;
            NotificationChannel q = new NotificationChannel(CH_QUIET, Tr.t("Shizuku（静默）"), NotificationManager.IMPORTANCE_MIN);
            nm.createNotificationChannel(q);
            nm.notify(NOTE, new Notification.Builder(c, CH_QUIET).setSmallIcon(android.R.drawable.ic_secure)
                .setContentTitle("Shizuku").setOnlyAlertOnce(true).build());
            // 通知服务的 notify 是异步入队的：紧跟着 cancel 会把还在队里的那条直接撤掉，SystemUI 根本收不到更新。
            // 隔一会儿再撤（实测立即撤残影不消失）
            new android.os.Handler(android.os.Looper.getMainLooper()).postDelayed(() -> nm.cancel(NOTE), 1500);
        } catch (Exception ignored) {}
    }

    private static final String CH_QUIET = "shizuku_quiet";

    private static final String EXTRA_PROGRESS = "cc.codroid.progress";

    /** 用户退出应用：收起配对 / 激活通知并注销 NSD 配对监听，避免后台泄漏 */
    void onExit() { stopPairDiscovery(); cancelNote(); MainActivity.clearSplitPairing(ctx); }

    SharedPreferences prefs() { return ctx.getSharedPreferences("shz", Context.MODE_PRIVATE); }
    boolean hasWss() { return ctx.checkSelfPermission(WSS) == PackageManager.PERMISSION_GRANTED; }

    void put(JSONObject o) throws Exception {
        JSONArray lg;
        synchronized (ring) { lg = new JSONArray(ring); }
        o.put("setup", new JSONObject().put("phase", phase).put("message", message).put("done", done).put("total", total).put("log", lg));
        o.put("autostart", autostart());
        o.put("adbKeepalive", adbKeepalive());
        o.put("adbKeepaliveState", keepaliveState);
        o.put("adbKeepaliveSupported", Build.VERSION.SDK_INT >= 30 && !Priv.sui());
        o.put("splitPairing", MainActivity.splitPairingStatus());
        o.put("paired", prefs().getBoolean("paired", false));
        o.put("pairOk", pairOk);
        o.put("pairedBefore", prefs().contains("pairedAt"));
        if (Priv.running()) verifyPairAsync();
        o.put("wss", hasWss());
        // 这次开机有没有收到 BOOT_COMPLETED（国产 ROM 的"自启动管理"会拦）。配对之后重启过才有意义
        long bootAt = System.currentTimeMillis() - android.os.SystemClock.elapsedRealtime();
        SharedPreferences sp = prefs();
        o.put("bootMissed", sp.getBoolean("paired", false) && autostart()
            && bootAt > sp.getLong("pairedAt", Long.MAX_VALUE) && sp.getLong("bootSeen", 0) < bootAt);
        o.put("bootAt", bootAt / 60000);                     // 本次开机的分钟数：前端据此把「我已允许」记到下次开机
        o.put("wireless", Build.VERSION.SDK_INT >= 30);
    }

    private void set(String p, String m) {
        if (phase.equals("pairing") && !p.equals("pairing")) MainActivity.clearSplitPairing(ctx);
        phase = p; message = m == null ? "" : m;
        log(p + " " + message);
    }

    /** 最近的诊断记录（设置页可展开看；有的 ROM 不让读 logcat） */
    private final java.util.ArrayDeque<String> ring = new java.util.ArrayDeque<>();
    void log(String m) {
        Log.i(TAG, m);
        synchronized (ring) {
            ring.addLast(new java.text.SimpleDateFormat("HH:mm:ss", java.util.Locale.ROOT).format(new java.util.Date()) + " " + m);
            while (ring.size() > 40) ring.removeFirst();
        }
    }

    // ── 下载 + 安装 ──────────────────────────────────────────────────────
    void install(boolean thenActivate) {
        synchronized (this) { if (busy) return; busy = true; }
        startInstall(thenActivate);
    }
    /** 调用方已经占着 busy：下载安装线程接手，跑完由它放掉 */
    private volatile File stagedShizukuApk;

    private void startInstall(boolean thenActivate) {
        activateAfterInstall = thenActivate;
        new Thread(() -> {
            try {
                set("downloading", Tr.t("获取 Shizuku 最新版…"));
                JSONObject rel = new JSONObject(new String(Installer.httpGetSmall("https://api.github.com/repos/RikkaApps/Shizuku/releases/latest"), StandardCharsets.UTF_8));
                JSONArray as = rel.getJSONArray("assets");
                JSONObject a = null;
                for (int i = 0; i < as.length(); i++) if (as.getJSONObject(i).optString("name").endsWith(".apk")) { a = as.getJSONObject(i); break; }
                if (a == null) throw new Exception(Tr.f("Shizuku {0} 里没有 APK", rel.optString("tag_name")));
                File f = new File(env.files, "updates/shizuku-" + System.currentTimeMillis() + ".apk");
                done = 0; total = a.optLong("size");
                set("downloading", Tr.f("下载 Shizuku {0}…", rel.optString("tag_name")));
                new Installer(env, new Installer.Progress() {
                    public void step(String m) { if (m.startsWith("  ")) message = m.trim(); }
                    public void bytes(long d, long t) { done = d; total = t; }
                }).download(a.getString("browser_download_url"), f, a.optLong("size"), null);
                PackageInfo p = Apk.archiveInfo(ctx, f);
                if (p == null || !Priv.MANAGER.equals(p.packageName)) { f.delete(); throw new Exception(Tr.t("下载的不是 Shizuku 安装包")); }
                if (!PIN.equals(Apk.signer(p))) { f.delete(); throw new Exception(Tr.t("Shizuku 安装包的签名不是官方的，拒绝安装")); }
                stagedShizukuApk = f;
                set("installing", Tr.t("在系统弹窗里点「安装」（第一次需要先允许 cccodroid 安装应用）"));
                Apk.install(ctx, f, "shizuku");
            } catch (Exception e) {
                set("error", Tr.t("装 Shizuku 失败：") + e.getMessage() + Tr.t("。也可以去 https://shizuku.rikka.app/download/ 手动下载"));
            } finally {
                // 下载期间又点了「激活」（排队了）：交给装好之后的 onInstalled 去激活，别留在队列里等下一次 idle
                // 才冒出来；这里也不能走 idle()：系统安装框还没点，马上激活会再下一份（DeepSeek 复核 b7 低-8）
                synchronized (ShizukuSetup.this) { busy = false; if (activateQueued) { activateQueued = false; activateAfterInstall = true; } }
            }
        }, "shz-install").start();
    }

    void onInstalled(boolean ok, String msg) {
        File staged = stagedShizukuApk;
        stagedShizukuApk = null;
        if (staged != null) staged.delete();
        new File(env.files, "updates/shizuku.apk").delete();
        if (!ok) { set("error", Tr.t("没装上：") + msg); return; }
        set("idle", Tr.t("✓ Shizuku 已安装"));
        if (activateAfterInstall) activate();
    }

    // ── 激活 ───────────────────────────────────────────────────────────
    /** 用户点的"激活"。正在忙（比如自动重新激活还在跑）就排队，等这一轮结束接着来，不悄悄吞掉 */
    void activate() {
        synchronized (this) {
            if (busy) { activateQueued = true; log("上一步还在进行，激活排队中"); return; }
            busy = true;
        }
        wifiOrig = -1;
        new Thread(() -> {
            try {
                wifiOrig = wirelessOn();
                doActivate();
            }
            catch (Exception e) { set("error", e.getMessage()); }
            finally {
                if (handedOff) handedOff = false;
                else {
                    // 没激活成：我们打开的无线调试关回去（11-04 报告 A6）。转去配对的除外，用户正要在里面点配对码
                    if (!Priv.running() && !"pairing".equals(phase)) restoreWifi();
                    idle();
                }
            }
        }, "shz-activate").start();
    }

    private void idle() {
        adbQuit();
        boolean again, teardown;
        synchronized (this) {
            busy = false;
            again = activateQueued && !Priv.granted();
            activateQueued = false;
            teardown = keepaliveTeardownPending && !adbKeepalive();
        }
        if (teardown) new Thread(this::teardownKeepalive, "shz-adb-keepalive-off").start();
        if (again) activate();
    }

    private volatile boolean handedOff;   // 这一轮激活把 busy 交给了安装线程（见 doActivate）
    private void doActivate() throws Exception {
        // 没装：busy 直接交给安装线程（审查 #107 09-014）。以前先放掉再 install 重新占，激活线程收尾时又把它清了，
        // 下载还在跑就能再点出一份下载 / 安装
        if (!Priv.installed()) { handedOff = true; startInstall(true); return; }
        if (Priv.running()) { requestPermission(); return; }
        if (Build.VERSION.SDK_INT < 30) {
            set("error", Tr.t("安卓 11 以下没有无线调试，需要用电脑执行一次：adb shell ") + starter()); return;
        }
        if (Settings.Global.getInt(ctx.getContentResolver(), Settings.Global.DEVELOPMENT_SETTINGS_ENABLED, 0) == 0) {
            set("need_dev", Tr.t("先打开「开发者选项」：设置 → 关于手机 → 连点「版本号」7 次。开好后回来再点一次「激活」"));
            startActivity(new Intent(Settings.ACTION_DEVICE_INFO_SETTINGS));
            return;
        }
        if (!onWifi()) { set("need_wifi", Tr.t("无线调试要连着 Wi‑Fi 才能用（不需要能上网）。连上 Wi‑Fi 后再点「激活」")); return; }
        if (connectAndStart(true)) return;
        startPairing();
    }

    private boolean openWireless() throws Exception {
        if (wirelessOn() == 0 && hasWss()) {
            if (wifiOrig < 0) wifiOrig = 0;
            Settings.Global.putInt(ctx.getContentResolver(), "adb_wifi_enabled", 1);
            for (int i = 0; i < 20 && wirelessOn() == 0; i++) Thread.sleep(250);
            Thread.sleep(1500);   // adbd 要一点时间开始监听、广播服务
        }
        return wirelessOn() != 0;
    }

    /** 已配对过的情况：开无线调试 → 连 → 起服务。成功返回 true */
    private boolean connectAndStart(boolean bounce) throws Exception {
        if (wirelessOn() == 0 && hasWss()) set("connecting", Tr.t("打开无线调试…"));
        if (!openWireless()) { log("无线调试没开，也没有 WRITE_SECURE_SETTINGS 去开它"); return false; }
        set("connecting", Tr.t("寻找本机的无线调试端口…"));
        boolean[] untrusted = new boolean[1];
        String serial = trustedSerial(untrusted);
        if (serial != null) {
            markPaired();    // 钥匙被信任了（不管是哪次配对的）：重启后能自动来
            startServer(serial, bounce);
            return true;
        }
        // 端口在、却连不上：本机已不再信任我们的 adb 钥匙（在无线调试里被"取消保存"了），得重新配对
        if (untrusted[0] && prefs().getBoolean("paired", false)) { prefs().edit().putBoolean("paired", false).apply(); log("钥匙不再被信任，需要重新配对"); }
        return false;
    }

    /** 找一个认我们钥匙的无线调试端口，连上并返回 serial；没有返回 null。只有认证被拒（钥匙真不认了）时 untrusted[0]=true */
    private String trustedSerial(boolean[] untrusted) throws Exception {
        List<Integer> ports = discover("_adb-tls-connect._tcp", 8000);
        // mDNS 找不到（实测开着 VPN 时就找不到）：扫本机回环口，认出回 STLS 的那个端口
        if (ports.isEmpty()) { log("mDNS 没找到，改扫本机端口"); ports = probeLocalAdb(); }
        // 荣耀 Magic V6 实测：无线调试开开关关之后 adbd 重启，mDNS 记录还挂着旧端口，adbd 也要
        // 几秒才重新监听。连不上 ≠ 钥匙失效：先探测真实端口重试，再等两秒重试，别误判成要重新配对。
        for (int attempt = 0; attempt < 3; attempt++) {
            log("连接端口候选 " + ports);
            for (int port : ports) {
                String serial = "127.0.0.1:" + port;
                String out = adb(20, "connect", serial);
                if (!out.contains("connected to")) {
                    if (out.contains("failed to authenticate")) untrusted[0] = true;   // 只有认证失败才是钥匙失效
                    continue;
                }
                String st = adb(10, "-s", serial, "get-state").trim();
                if (st.equals("device")) return serial;
                adb(10, "disconnect", serial); log(serial + " 状态 " + st);
                return null;
            }
            if (attempt < 2) {
                List<Integer> p2 = probeLocalAdb();
                if (!p2.isEmpty()) ports = p2;
                else Thread.sleep(2000);
            }
        }
        return null;
    }

    private void markPaired() {
        if (!prefs().getBoolean("paired", false)) prefs().edit().putBoolean("paired", true).putLong("pairedAt", System.currentTimeMillis()).apply();
    }

    private void startPairing() {
        pairPort = -1;
        pairSeen.clear();
        startPairDiscovery();
        set("pairing", Tr.t("第一次需要配对：在打开的设置里进「无线调试」→ 打开它 →「使用配对码配对设备」。屏幕顶部会一直悬着 cccodroid 的通知，点「填配对码」，把 6 位码和配对框里的端口一起填，如 123456 37285（也可以填在这里）"));
        pairNote(Tr.t("在无线调试里点「使用配对码配对设备」，然后点下面的「填配对码」"), true);
        Intent i = new Intent(Settings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS);
        Bundle b = new Bundle();
        b.putString(":settings:fragment_args_key", "toggle_adb_wireless");     // 设置里高亮"无线调试"那一项
        i.putExtra(":settings:fragment_args_key", "toggle_adb_wireless");
        i.putExtra(":settings:show_fragment_args", b);
        startActivity(i);
    }

    /**
     * 配对码：来自通知栏输入框或设置页。码和配对框里显示的端口必须一起填，如 "123456 37285" 或 "123456 10.10.14.1:37285"。
     * 不再按 mDNS 找到的端口自动发码：别的应用可以冒充唯一一个配对服务、拿到码后自己去配对（审查 v0.5.4 H1-1）。
     * mDNS 现在只用来提示「配对框出现了」。
     */
    void onCode(String input) { onCode(input, null); }

    /**
     * @param done 流程结束时调用（通知栏的广播靠它挂住）。最多挂 8 秒：通知动作发来的是前台广播，
     *             超过 10 秒系统就弹"应用无响应"（实测：配对→启动全程 16 秒，弹了 ANR 框）。
     *             8 秒够把 adb pair 做完（实测 1–2 秒），后面的连接、启动在没挂广播的情况下继续
     */
    void onCode(String input, Runnable done) {
        java.util.concurrent.atomic.AtomicBoolean fired = new java.util.concurrent.atomic.AtomicBoolean();
        Runnable fin = () -> { if (done != null && fired.compareAndSet(false, true)) done.run(); };
        if (done != null) new android.os.Handler(android.os.Looper.getMainLooper()).postDelayed(fin, 8_000);
        String c = "";
        int port = -1;
        for (String tok : (input == null ? "" : input).split("[^0-9]+")) {
            if (tok.length() == 6 && c.isEmpty()) c = tok;
            else if (tok.length() >= 4 && tok.length() <= 5) port = Integer.parseInt(tok);
        }
        if (c.isEmpty()) { pairNote(Tr.t("配对码是 6 位数字，再填一次"), true); set("pairing", Tr.t("配对码是 6 位数字")); fin.run(); return; }
        synchronized (this) {
            if (busy) { fin.run(); return; }
            busy = true;
        }
        final String code = c;
        final int given = port;
        new Thread(() -> {
            try {
                set("pairing", Tr.t("配对中…"));
                pairNote(Tr.t("配对中…"), false);
                // 端口只认用户照配对框填的：只有一个配对服务也可能是冒充的，自动发码等于把码交出去
                if (given <= 0) {
                    set("pairing", Tr.f("为防别的应用冒充配对服务，码要和端口一起填：端口是配对框里「IP 地址和端口」冒号后面那串数字，如 {0}", code + " 37285"));
                    pairNote(Tr.f("码和端口一起填，如 {0}（端口在配对框里）", code + " 37285"), true);
                    return;
                }
                pairPort = given;
                String out = adb(30, "pair", "127.0.0.1:" + pairPort, code);
                if (!out.contains("Successfully paired")) {
                    set("pairing", Tr.f("配对没成功（{0}）。码可能过期了：重新点「使用配对码配对设备」，填新码", out.trim()));
                    pairNote(Tr.t("配对没成功，填新的配对码"), true);
                    return;
                }
                // 「配对成功」是对方说的：冒充的配对服务也能这么回（审查 v0.5.3 H1 残余）。
                // 连上无线调试、确认钥匙真被信任了才记 paired、才报成功
                stopPairDiscovery();
                if (Priv.running()) {     // 只是补配对（Shizuku 本来就在跑）：不用重启它
                    String s = trustedSerial(new boolean[1]);
                    if (s == null) { failNote(Tr.t("配对回了成功，但本机的无线调试不认我们的钥匙，配对可能被别的应用截了。到「无线调试」里取消多出来的配对设备，再重新配对")); return; }
                    adb(10, "disconnect", s);
                    markPaired();
                    pairOk = 1; pairCheckedAt = android.os.SystemClock.elapsedRealtime();
                    cancelNote();
                    set("done", Tr.t("✓ 已重新配对。重启手机后会自动激活（需连着 Wi‑Fi）"));
                    return;
                }
                pairNote(Tr.t("✓ 配对成功，正在启动 Shizuku…"), false);
                Thread.sleep(1500);
                if (!connectAndStart(true)) { failNote(Tr.t("配对回了成功，但连不上无线调试：确认「无线调试」开关开着再点「激活」；还不行就到「无线调试」里取消多出来的配对设备，重新配对")); return; }
                pairOk = 1; pairCheckedAt = android.os.SystemClock.elapsedRealtime();
            } catch (Exception e) {
                // 别只改状态：通知还停在常驻的「配对中…」，用户划不掉
                failNote(Tr.t("配对出错：") + e.getMessage());
            } finally { idle(); fin.run(); }   // 配对失败不关无线调试：码填错了用户还要接着在里面重配
        }, "shz-pair").start();
    }

    private void startServer(String serial) throws Exception {
        startServer(serial, true);
    }

    private void startServer(String serial, boolean bounce) throws Exception {
        set("starting", Tr.t("启动 Shizuku 服务…"));
        String out = adb(40, "-s", serial, "shell", starter());
        // 服务起来了，但凭据要等服务投递。Shizuku 13.5+ 有两条投递路：启动时扫一遍申请了 API
        // 的应用逐个投，和任何应用进程/uid 状态变化时补投。荣耀 Magic V6 / 安卓 17 + Shizuku 13.6
        // 实测：第一条路对 shell 拉起的服务进程返回空（包可见性过滤）；激活时本应用一直前台、
        // 状态不变，第二条路也不触发——等多久都没用。所以主动做一次「退到桌面再回来」：
        // 前后台往返产生状态变化，凭据立刻补投（安卓 10 起后台起 Activity 受限，但离开前台
        // 10 秒宽限内允许）。开机自动激活（reactivateAsync）不弹界面，bounce=false。
        if (bounce) {
            try {
                // 整段在设备侧执行：切到桌面（荣耀上 shell 解析不了 HOME intent 就注入 Home 键），
                // 3 秒后经 shell 的 am start 把应用叫回前台。用 shell 叫回不受安卓后台起 Activity
                // 的限制，也不依赖应用进程在后台没被厂商冻住——整段跑在 adbd 那侧。
                String cmp = ctx.getPackageName() + "/" + MainActivity.class.getName();
                String r = adb(20, "-s", serial, "shell",
                    "am start -c android.intent.category.HOME 2>/dev/null || input keyevent 3; sleep 3; am start --activity-reorder-to-front -n " + cmp);
                adb(10, "disconnect", serial);
                log("自动切出切回：" + tail(r));
            } catch (Exception e) {
                log("自动切出切回失败：" + e.getMessage());
                try { adb(10, "disconnect", serial); } catch (Exception ignored) {}
                bounceBack();   // adb 都不行了：留条通知，点一下回来同样触发补投
            }
        } else {
            adb(10, "disconnect", serial);
        }
        // 起一个一次性进程（ShzNudge）再敲一次门：部分机型上进程状态变化也能触发补投；
        // 本机无效但无害。然后等 60 秒（每 30 秒确认服务进程还在），没到就转入第二阶段——
        // 提示用户切出去再切回来，继续守着，凭据一到自动完成激活（最多再等 10 分钟）。
        boolean[] alive = new boolean[1];
        for (int i = 0; i < 240 && !Priv.running(); i++) {
            Thread.sleep(250);
            if (i > 0 && i % 120 == 0) {
                set("starting", Tr.f("正在连接 Shizuku 服务（{0} 秒）…", i / 4));
                alive[0] = nudgeAndCheck(serial, alive[0], out);
            }
        }
        if (!Priv.running() && !alive[0]) throw new Exception(Tr.t("Shizuku 没起来：") + tail(out));
        // 第二阶段：服务进程在、凭据还没到。系统只在应用状态变化时补投——让用户切出去再切回来。
        // 切回之后 Priv.running() 变 true，这里自动收尾。每 30 秒确认服务进程，没了才放弃。
        for (int i = 0; i < 2400 && !Priv.running(); i++) {
            if (i == 0) set("starting", Tr.t("Shizuku 已启动，切回桌面再返回 cccodroid 即可完成连接"));
            Thread.sleep(250);
            if (i > 0 && i % 120 == 0) alive[0] = nudgeAndCheck(serial, alive[0], out);
        }
        if (!Priv.running()) throw new Exception(Tr.t("等待 Shizuku 连接超时（10 分钟）：") + (alive[0] ? Tr.t("（服务进程仍在，请点「刷新」或重新激活）") : Tr.t("服务进程已退出")) );
        restoreWifi();
        cancelNote();
        requestPermission();
    }

    /** 自动切回前台。安卓 10 起后台起 Activity 受限，但离开前台 10 秒宽限内允许；被拦就留条通知，点一下回来同样触发补投 */
    private void bounceBack() {
        try {
            ctx.startActivity(MainActivity.internal(ctx, MainActivity.ACTION_SHIZUKU_NOOP)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_REORDER_TO_FRONT));
        } catch (Exception e) {
            try {
                PendingIntent pi = PendingIntent.getActivity(ctx, NOTE + 1,
                    MainActivity.internal(ctx, MainActivity.ACTION_SHIZUKU_NOOP).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                    PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
                ctx.getSystemService(NotificationManager.class).notify(NOTE, new Notification.Builder(ctx, CH)
                    .setSmallIcon(android.R.drawable.ic_secure)
                    .setContentTitle("Shizuku")
                    .setContentText(Tr.t("点此返回 cccodroid 完成 Shizuku 连接"))
                    .setStyle(new Notification.BigTextStyle().bigText(Tr.t("点此返回 cccodroid 完成 Shizuku 连接")))
                    .setContentIntent(pi).setAutoCancel(true).build());
            } catch (Exception ignored) {}
            log("自动切回被拦，留了通知：" + e.getMessage());
        }
    }

    /** 看一眼服务进程还在不在（不在就直接抛「没起来」），顺便再敲一次门。返回进程是否还在 */
    private boolean nudgeAndCheck(String serial, boolean wasAlive, String out) throws Exception {
        try {
            String c = adb(15, "connect", serial);
            if (c.contains("connected to")) {
                String pid = adb(15, "-s", serial, "shell", "pidof shizuku_server").trim();
                adb(10, "disconnect", serial);
                if (pid.isEmpty()) throw new Exception(Tr.t("Shizuku 没起来：") + tail(out));
                try { ctx.startService(new Intent(ctx, ShzNudge.class)); } catch (Throwable ignored) {}
                return true;
            }
        } catch (Exception e) {
            if (e.getMessage() != null && e.getMessage().startsWith(Tr.t("Shizuku 没起来："))) throw e;
            log("检查服务进程失败，继续等：" + e.getMessage());
        }
        return wasAlive;
    }

    private String starter() throws Exception {
        return ctx.getPackageManager().getApplicationInfo(Priv.MANAGER, 0).nativeLibraryDir + "/libshizuku.so";
    }

    private void requestPermission() {
        if (Priv.granted()) { onPermission(true); return; }
        set("permission", Tr.t("Shizuku 已启动：在弹窗里点「允许」"));
        try { Shizuku.requestPermission(Priv.REQ); } catch (Throwable t) { set("error", Tr.t("请求授权失败：") + t); }
    }

    /** Priv 的授权回调转过来 */
    void onPermission(boolean ok) {
        if (!ok) { set("error", Tr.t("Shizuku 授权被拒绝了。再点「授权」重试")); return; }
        if (!hasWss()) log("grant WSS → " + Priv.run("pm grant " + ctx.getPackageName() + " " + WSS));
        set("done", hasWss() ? Tr.t("✓ 已激活。重启手机后会自动重新激活（需连着 Wi‑Fi）") : Tr.t("✓ 已激活"));
        cancelNote();
    }

    /**
     * 重启后、或 Shizuku 被杀后自动重新激活。条件：用户没关这个开关、配对过、有 WRITE_SECURE_SETTINGS。
     * 开机时 Wi‑Fi 可能还没连上，最多等 3 分钟。
     */
    void reactivateAsync(boolean boot) {
        if (!autostart() || !prefs().getBoolean("paired", false) || !hasWss()) return;
        if (Build.VERSION.SDK_INT < 30 || !Priv.installed() || Priv.sui()) return;   // Sui 随系统起，不用无线调试拉
        new Thread(() -> {
            try {
                if (boot) Thread.sleep(10_000);
                for (int i = 0; i < 18 && !onWifi(); i++) Thread.sleep(10_000);
                // 避免与 verifyPairAsync / keepaliveTick 的短时探测撞锁后直接放弃开机/起服务自动激活（最多等 30 秒）
                for (int w = 0; w < 60; w++) {
                    synchronized (ShizukuSetup.this) {
                        if (Priv.running()) return;
                        if (!busy) { busy = true; break; }
                    }
                    if (w == 59) return;
                    Thread.sleep(500);
                }
                wifiOrig = -1;
                try {
                    wifiOrig = wirelessOn();
                    if (!onWifi()) { failNote(Tr.t("没连 Wi‑Fi，Shizuku 没能自动激活。连上 Wi‑Fi 后点此重试")); return; }
                    if (!connectAndStart(false)) failNote(Tr.t("Shizuku 自动激活没成功，点此重试"));
                } finally { if (!Priv.running()) restoreWifi(); idle(); }
            } catch (Exception e) {
                failNote(Tr.t("Shizuku 自动激活失败：") + e.getMessage());
            }
        }, "shz-reactivate").start();
    }

    /** 配对是否仍被信任：1 有效、0 失效、-1 没验证过 */
    private volatile int pairOk = -1;
    private volatile long pairCheckedAt = -1;
    static final long PAIR_CHECK_COOLDOWN_MS = 5 * 60_000L;
    static boolean pairCheckCooldownActive(long checkedAt, long nowMono) {
        return checkedAt >= 0 && nowMono - checkedAt < PAIR_CHECK_COOLDOWN_MS;
    }

    /**
     * 打开设置页时静默验证一次配对（最多 5 分钟一次）：删掉无线调试里的配对不会停掉正在跑的 Shizuku，
     * 要到下次重启自动激活时才发现。只在无线调试本来就开着时验证，不为此去开关它。
     */
    void verifyPairAsync() {
        if (!prefs().getBoolean("paired", false) || Build.VERSION.SDK_INT < 30 || busy) return;
        long now = android.os.SystemClock.elapsedRealtime();
        if (pairCheckCooldownActive(pairCheckedAt, now) || wirelessOn() == 0) return;
        pairCheckedAt = now;
        new Thread(() -> {
            synchronized (this) { if (busy) return; busy = true; }
            try {
                List<Integer> ports = discover("_adb-tls-connect._tcp", 6000);
                if (ports.isEmpty()) ports = probeLocalAdb();
                // 只有 adb 明说认证不过（failed to authenticate / unauthorized）才算配对失效；连不上、超时、端口刚好在重开，
                // 都只是这次验证不了，换下一个端口试，试完也不改记录 —— 不然无线调试临时断一下就把自动激活关了（#131）
                for (int port : ports) {
                    String serial = "127.0.0.1:" + port;
                    String out = adb(15, "connect", serial);
                    String state = out.contains("connected to") ? adb(10, "-s", serial, "get-state").trim() : "";
                    adb(10, "disconnect", serial);
                    if (state.equals("device")) { pairOk = 1; return; }
                    if (out.contains("failed to authenticate") || state.contains("unauthorized")) {
                        pairOk = 0;
                        prefs().edit().putBoolean("paired", false).apply();
                        log("配对已失效（无线调试里被取消保存了）");
                        return;
                    }
                }
                if (!ports.isEmpty()) log("这次没能验证配对（连不上无线调试），配对记录不改");
            } catch (Exception e) { log("验证配对出错：" + e.getMessage()); }
            finally { idle(); }
        }, "shz-verify").start();
    }

    /** 用户点"重新配对"：Shizuku 在跑也照样走配对 */
    boolean repair() {
        synchronized (this) {
            if (busy) return false;
            busy = true;
        }
        wifiOrig = -1;
        new Thread(() -> {
            try {
                wifiOrig = wirelessOn();
                if (Build.VERSION.SDK_INT < 30) { set("error", Tr.t("安卓 11 以下没有无线调试")); return; }
                if (!onWifi()) { set("need_wifi", Tr.t("无线调试要连着 Wi‑Fi 才能用。连上 Wi‑Fi 后再点「重新配对」")); return; }
                startPairing();
            } finally { idle(); }
        }, "shz-repair").start();
        return true;
    }

    /** 开机 / Shizuku 被杀后自动重开无线调试：用户点过头的同意（Consent 签名存档），不再是谁都能改的 prefs。
     *  paired 仍是普通 prefs：它只是「配对过」的记号，单独改它不会让任何东西自己跑起来（自动拉起还要这条同意），
     *  真用时 verifyPairAsync 会按实际连不连得上纠正（11-04 报告 A6）。旧版存在 prefs 里的 autostart 不认，升级后要重新打开 */
    boolean autostart() { return Consent.on(ctx, Consent.SHZ_AUTO); }
    void setAutostart(boolean on, String pageVisit) {
        if (on) Consent.grant(ctx, Consent.SHZ_AUTO, "1", pageVisit); else Consent.revoke(ctx, Consent.SHZ_AUTO);
        prefs().edit().remove("autostart").apply();
    }

    // KEEPALIVE 管的是应用后台限制，这条同意单独授权 ADB 通道。
    private volatile boolean keepaliveTeardownPending;
    boolean adbKeepalive() { return Consent.on(ctx, Consent.SHZ_TCP); }

    void setAdbKeepalive(boolean on) { setAdbKeepalive(on, null); }

    void setAdbKeepalive(boolean on, String pageVisit) {
        keepaliveFailStreak = 0;
        keepaliveNextPrepareAt = 0;
        keepaliveNextCheckAt = 0;
        if (on) {
            keepaliveTeardownPending = false;
            Consent.grant(ctx, Consent.SHZ_TCP, "1", pageVisit);
            keepaliveState = "waiting";
        } else {
            keepaliveTeardownPending = true;
            Consent.revoke(ctx, Consent.SHZ_TCP);
            keepaliveState = "waiting";
            // 回退本应用开启的 tcpip 5555 与 USB 调试开关，避免关闭后端口仍长期暴露
            new Thread(this::teardownKeepalive, "shz-adb-keepalive-off").start();
        }
    }

    private void teardownKeepalive() {
        boolean ownedTcp = prefs().getBoolean("adbKeepaliveSetTcp", false);
        boolean ownedUsb = prefs().getBoolean("adbKeepaliveEnabledUsb", false);
        if (!ownedTcp && !ownedUsb) { keepaliveTeardownPending = false; return; }
        for (int i = 0; i < 20; i++) {
            synchronized (this) {
                if (adbKeepalive()) { keepaliveTeardownPending = false; return; }
                if (!busy) { busy = true; break; }
            }
            try { Thread.sleep(250); } catch (InterruptedException e) { return; }
            if (i == 19) return; // keepaliveTeardownPending 仍为 true，当前占锁任务调 idle() 时会立即接力完成回退
        }
        try {
            if (adbKeepalive()) { keepaliveTeardownPending = false; return; }
            if (ownedTcp) {
                prefs().edit().remove("adbKeepaliveSetTcp").apply();
                try {
                    if (systemTcpPort() == TCP_PORT) {
                        adb(8, "connect", TCP_SERIAL);
                        adb(8, "-s", TCP_SERIAL, "usb");
                        try { adb(5, "disconnect", TCP_SERIAL); } catch (Exception ignored) {}
                    }
                } catch (Exception e) {
                    log("关闭无线 ADB 保活切回 USB 失败：" + e.getMessage());
                }
            }
            if (ownedUsb) {
                prefs().edit().remove("adbKeepaliveEnabledUsb").apply();
                try {
                    if (hasWss()) Settings.Global.putInt(ctx.getContentResolver(), Settings.Global.ADB_ENABLED, 0);
                } catch (Exception e) {
                    log("关闭无线 ADB 保活恢复 USB 调试失败：" + e.getMessage());
                }
            }
            keepaliveTeardownPending = false;
        } finally {
            idle();
        }
    }

    synchronized void startKeepaliveWatch() {
        if (keepaliveWorker != null) return;
        ScheduledExecutorService worker = Executors.newSingleThreadScheduledExecutor(r -> new Thread(r, "shz-adb-keepalive"));
        keepaliveState = "waiting";
        keepaliveWorker = worker;
        // 首轮延迟 15 秒，给紧随其后的 reactivateAsync(false) 留出激活窗口，避免 0ms 抢占 busy 把自动激活顶掉
        worker.scheduleWithFixedDelay(() -> keepaliveTick(worker), 15, 15, TimeUnit.SECONDS);
    }

    synchronized void stopKeepaliveWatch() {
        if (keepaliveWorker != null) keepaliveWorker.shutdown();
        keepaliveWorker = null;
    }

    private boolean keepaliveAllowed(ScheduledExecutorService worker) {
        return keepaliveWorker == worker && Build.VERSION.SDK_INT >= 30 && !Priv.sui() && adbKeepalive()
            && Priv.installed() && hasWss() && prefs().getBoolean("paired", false);
    }

    private void backoffKeepalivePrepare() {
        int streak = Math.min(keepaliveFailStreak + 1, 5);
        keepaliveFailStreak = streak;
        long delayMs = Math.min(300_000L, 30_000L << Math.min(streak - 1, 4));
        keepaliveNextPrepareAt = SystemClock.elapsedRealtime() + delayMs;
    }

    private void keepaliveTick(ScheduledExecutorService worker) {
        if (!keepaliveAllowed(worker)) return;
        long now = SystemClock.elapsedRealtime();
        boolean running = Priv.running();
        // 就绪且 Shizuku 正常在跑时不必每 15 秒 fork getprop，改为每 60 秒复核一次端口
        if (running && Priv.granted() && "ready".equals(keepaliveState) && now < keepaliveNextCheckAt) return;
        synchronized (this) {
            if (busy || "pairing".equals(phase)) return;
            busy = true;
        }
        boolean triedWireless = false;
        try {
            running = Priv.running();
            boolean listening = systemTcpListening();
            if (!running || !Priv.granted() || !"ready".equals(keepaliveState) || !listening) {
                keepaliveState = "waiting";
                if (!listening) {
                    int configuredPort = systemTcpPort();
                    if (configuredPort > 0) {
                        keepaliveState = configuredPort == TCP_PORT ? "unavailable" : "conflict";
                        return;
                    }
                    if (!running || !Priv.verified() || !onWifi()) return;
                    if (SystemClock.elapsedRealtime() < keepaliveNextPrepareAt) {
                        keepaliveState = "unavailable";
                        return;
                    }
                    keepaliveState = "preparing";
                    triedWireless = true;
                    if (!prepareKeepalive(worker)) {
                        backoffKeepalivePrepare();
                        return;
                    }
                }
                if (!keepaliveAllowed(worker)) return;
                String result = adb(8, "connect", TCP_SERIAL);
                String transport = adb(5, "-s", TCP_SERIAL, "get-state").trim();
                if (!"device".equals(transport)) {
                    keepaliveState = (result + transport).matches("(?is).*(unauthorized|failed to authenticate).*")
                        ? "unauthorized" : "unavailable";
                    backoffKeepalivePrepare();
                    return;
                }
                if (!Priv.running()) {
                    if (!keepaliveAllowed(worker)) return;
                    // Binder 还没投递时，尤其是双包共存，先确认服务是否已运行。
                    String pid = adb(5, "-s", TCP_SERIAL, "shell", "pidof shizuku_server").trim();
                    if (pid.matches("[0-9]+(\\s+[0-9]+)*")) {
                        try { ctx.startService(new Intent(ctx, ShzNudge.class)); } catch (RuntimeException ignored) {}
                        keepaliveState = "binder";
                        return;
                    }
                    if (!keepaliveAllowed(worker) || keepaliveTeardownPending || Priv.running()) return;
                    startServerFromKeepalive(worker);
                }
                if (keepaliveAllowed(worker)) {
                    boolean readyNow = Priv.verified();
                    keepaliveState = readyNow ? "ready" : "binder";
                    if (readyNow) {
                        keepaliveFailStreak = 0;
                        keepaliveNextPrepareAt = 0;
                        keepaliveNextCheckAt = SystemClock.elapsedRealtime() + 60_000L;
                    }
                }
            } else {
                keepaliveNextCheckAt = SystemClock.elapsedRealtime() + 60_000L;
            }
        } catch (Exception e) {
            keepaliveState = "unavailable";
            if (triedWireless) backoffKeepalivePrepare();
            log("无线 ADB 保活：" + e.getMessage());
            if ("starting".equals(phase)) set("error", Tr.t("Shizuku 未能自动恢复，稍后再试"));
        } finally {
            if (triedWireless) restoreWifi();
            idle();
        }
    }

    /** 保活后台轻量拉起：只短等 10 秒观察凭据，绝不在后台持着 busy 跑 startServer 的 11 分钟循环 */
    private void startServerFromKeepalive(ScheduledExecutorService worker) throws Exception {
        String out = adb(25, "-s", TCP_SERIAL, "shell", starter());
        try { adb(5, "disconnect", TCP_SERIAL); } catch (Exception ignored) {}
        try { ctx.startService(new Intent(ctx, ShzNudge.class)); } catch (Throwable ignored) {}
        for (int i = 0; i < 40 && !Priv.running(); i++) {
            if (!keepaliveAllowed(worker) || keepaliveTeardownPending || activateQueued) return;
            Thread.sleep(250);
        }
        if (!Priv.running() && out != null && !out.trim().isEmpty()) {
            log("无线 ADB 保活已拉起服务，等待系统投递凭据：" + tail(out));
        }
    }

    private boolean prepareKeepalive(ScheduledExecutorService worker) throws Exception {
        wifiOrig = wirelessOn();
        if (!openWireless()) { keepaliveState = "unavailable"; return false; }
        if (!keepaliveAllowed(worker)) return false;
        String serial = findKeepaliveTransport(worker, discover("_adb-tls-connect._tcp", 4_000, 3));
        if (serial == null && keepaliveAllowed(worker)) serial = findKeepaliveTransport(worker, probeLocalAdb(8));
        if (serial == null || !keepaliveAllowed(worker)) { keepaliveState = "unavailable"; return false; }
        // 另一份应用可能刚完成切换，先让设备端监听稳定。
        int configuredPort = systemTcpPort();
        if (configuredPort == TCP_PORT) return systemTcpListening();
        if (configuredPort > 0) { keepaliveState = "conflict"; return false; }
        // 已确认 TLS 配对身份才切换设备端通道。切换时 adbd 会短暂重启。
        boolean usbWasEnabled = Settings.Global.getInt(ctx.getContentResolver(), Settings.Global.ADB_ENABLED, 0) != 0;
        if (!usbWasEnabled && !Settings.Global.putInt(ctx.getContentResolver(), Settings.Global.ADB_ENABLED, 1)) return false;
        if (!usbWasEnabled) prefs().edit().putBoolean("adbKeepaliveEnabledUsb", true).apply();
        boolean ready = false;
        try {
            if (!keepaliveAllowed(worker)) return false;
            adb(8, "-s", serial, "tcpip", String.valueOf(TCP_PORT));
            for (int i = 0; i < 20; i++) {
                if (systemTcpListening()) { ready = true; break; }
                Thread.sleep(250);
            }
            if (ready) prefs().edit().putBoolean("adbKeepaliveSetTcp", true).apply();
            else keepaliveState = "unavailable";
            return ready;
        } finally {
            if (!usbWasEnabled && !ready && systemTcpPort() <= 0) {
                Settings.Global.putInt(ctx.getContentResolver(), Settings.Global.ADB_ENABLED, 0);
                prefs().edit().remove("adbKeepaliveEnabledUsb").apply();
            }
        }
    }

    private String findKeepaliveTransport(ScheduledExecutorService worker, List<Integer> ports) throws Exception {
        for (int port : ports.subList(0, Math.min(ports.size(), 3))) {
            if (!keepaliveAllowed(worker)) break;
            String candidate = "127.0.0.1:" + port;
            if (adb(5, "connect", candidate).contains("connected to")
                    && "device".equals(adb(3, "-s", candidate, "get-state").trim())) return candidate;
        }
        return null;
    }

    private boolean systemTcpListening() throws Exception {
        // 端口开放本身不足以证明它属于 adbd。
        if (systemTcpPort() != TCP_PORT) return false;
        try (Socket socket = new Socket(java.net.Proxy.NO_PROXY)) {
            socket.connect(new InetSocketAddress("127.0.0.1", TCP_PORT), 300);
            return true;
        } catch (java.io.IOException e) {
            return false;
        }
    }

    private int systemTcpPort() throws Exception {
        Process p = new ProcessBuilder("/system/bin/getprop", "service.adb.tcp.port").start();
        try (InputStream in = p.getInputStream()) {
            if (!p.waitFor(1, TimeUnit.SECONDS) || p.exitValue() != 0) {
                throw new java.io.IOException("Unable to read the system ADB port");
            }
            byte[] value = new byte[32];
            int read = in.read(value);
            if (read <= 0) return 0;
            String property = new String(value, 0, read, StandardCharsets.UTF_8).trim();
            return property.isEmpty() ? 0 : Integer.parseInt(property);
        } finally { if (p.isAlive()) p.destroyForcibly(); }
    }

    // ── 工具 ───────────────────────────────────────────────────────────
    private boolean onWifi() {
        ConnectivityManager cm = ctx.getSystemService(ConnectivityManager.class);
        NetworkCapabilities nc = cm.getNetworkCapabilities(cm.getActiveNetwork());
        if (nc != null && nc.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) return true;
        // 走蜂窝上网但 Wi‑Fi 也连着（"WLAN 助理"之类）：看所有网络
        for (android.net.Network n : cm.getAllNetworks()) {
            NetworkCapabilities c = cm.getNetworkCapabilities(n);
            if (c != null && c.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) return true;
        }
        return false;
    }

    /**
     * 激活前无线调试原本是什么状态：0 关、1 开、-1 不知道。Shizuku 起来后不再需要无线调试（实测关掉不影响
     * shizuku_server），原本是关的就关回去。配对流程里是用户自己去打开的，那时记下的仍是开始激活前的 0
     */
    private volatile int wifiOrig = -1;
    private void restoreWifi() {
        if (wifiOrig != 0 || !hasWss()) return;
        try { Settings.Global.putInt(ctx.getContentResolver(), "adb_wifi_enabled", 0); log("无线调试已关回去"); }
        catch (Exception e) { log("关无线调试失败：" + e.getMessage()); }
        wifiOrig = -1;
    }

    /**
     * adb 服务只开在应用私有目录里的 Unix socket 上（目录 0700，别的应用连不进来），用完就停。
     * 不能用默认的 127.0.0.1:5037：adb 服务不校验来访者，同机任何应用都能借我们配对过的钥匙拿到 shell。
     * 注意 ADB_SERVER_SOCKET 环境变量不认 localfilesystem:（实测会退回 5037），只能用 -L
     */
    private String adbSock() { return "localfilesystem:" + new File(env.files, ".adb-shz.sock").getPath(); }

    private void adbQuit() {
        File s = new File(env.files, ".adb-shz.sock");
        if (!s.exists()) return;
        try { adb(5, "kill-server"); } catch (Exception ignored) {}
        s.delete();
    }

    private int wirelessOn() { return Settings.Global.getInt(ctx.getContentResolver(), "adb_wifi_enabled", 0); }

    /** 跑工具包里的 adb，返回合并后的输出；超时就杀掉 */
    private String adb(int timeoutSec, String... args) throws Exception {
        List<String> cmd = new ArrayList<>();
        cmd.add(env.bin("adb").getPath());
        cmd.add("-L"); cmd.add(adbSock());
        Collections.addAll(cmd, args);
        ProcessBuilder pb = env.proc(cmd.toArray(new String[0]));
        pb.environment().remove("CCAPP_TOKEN_FILE");
        pb.directory(env.home);
        pb.redirectErrorStream(true);
        Process p = pb.start();
        p.getOutputStream().close();
        ByteArrayOutputStream bo = new ByteArrayOutputStream();
        Thread rd = new Thread(() -> {
            try (InputStream in = p.getInputStream()) { byte[] b = new byte[4096]; for (int n; (n = in.read(b)) > 0; ) synchronized (bo) { bo.write(b, 0, n); } }
            catch (Exception ignored) {}
        });
        rd.start();
        if (!p.waitFor(timeoutSec, TimeUnit.SECONDS)) p.destroyForcibly();
        rd.join(2000);
        String out;
        synchronized (bo) { out = bo.toString("UTF-8"); }
        log("adb " + String.join(" ", args).replaceAll("\\b\\d{6}$", "******") + " → " + tail(out));
        return out;
    }

    /** 找本机广播的 mDNS 服务端口。局域网里别的设备也可能在广播：优先地址是本机的那些 */
    private List<Integer> discover(String type, long ms) throws Exception {
        return discover(type, ms, Integer.MAX_VALUE);
    }

    private List<Integer> discover(String type, long ms, int maxResolutions) throws Exception {
        NsdManager nm = ctx.getSystemService(NsdManager.class);
        List<NsdServiceInfo> found = Collections.synchronizedList(new ArrayList<>());
        NsdManager.DiscoveryListener l = new Disc(found, null);
        nm.discoverServices(type, NsdManager.PROTOCOL_DNS_SD, l);
        // 等到第一个出现后再多等 1 秒（同类服务一般一起冒出来），最多等 ms
        long t0 = android.os.SystemClock.elapsedRealtime(), first = -1;
        while (android.os.SystemClock.elapsedRealtime() - t0 < ms) {
            long now = android.os.SystemClock.elapsedRealtime();
            if (first < 0 && !found.isEmpty()) first = now;
            if (first >= 0 && now - first > 1000) break;
            Thread.sleep(100);
        }
        try { nm.stopServiceDiscovery(l); } catch (Exception ignored) {}
        Set<String> mine = localAddrs();
        List<Integer> local = new ArrayList<>(), other = new ArrayList<>();
        List<NsdServiceInfo> candidates;
        synchronized (found) { candidates = new ArrayList<>(found.subList(0, Math.min(found.size(), maxResolutions))); }
        for (NsdServiceInfo s : candidates) {
            NsdServiceInfo r = resolve(nm, s);
            if (r == null || r.getPort() <= 0) continue;
            InetAddress h = r.getHost();
            log("发现 " + s.getServiceName() + " → " + (h == null ? "?" : h.getHostAddress()) + ":" + r.getPort());
            (h != null && mine.contains(h.getHostAddress()) ? local : other).add(r.getPort());
        }
        local.addAll(other);      // 连 127.0.0.1:端口 —— 别人的端口在本机上连不上，顶多白试一次
        return local;
    }

    /**
     * 扫 127.0.0.1 上开着的端口，挑出无线调试的 adbd：发一个 ADB CNXN 包，它会回 STLS（要求升级 TLS）。
     * 回环口上被拒绝的连接立即返回，64 个线程扫完 1024–65535 只要几秒。
     */
    private List<Integer> probeLocalAdb() throws Exception {
        return probeLocalAdb(60);
    }

    private List<Integer> probeLocalAdb(int timeoutSeconds) throws Exception {
        java.util.concurrent.ExecutorService pool = java.util.concurrent.Executors.newFixedThreadPool(64);
        List<Integer> hits = Collections.synchronizedList(new ArrayList<>());
        java.util.concurrent.atomic.AtomicInteger next = new java.util.concurrent.atomic.AtomicInteger(1024);
        try {
            for (int t = 0; t < 64; t++) pool.execute(() -> {
                for (int p; !Thread.currentThread().isInterrupted() && (p = next.getAndIncrement()) <= 65535; ) {
                    if (p == Env.PORT || p == 5037) continue;
                    try (java.net.Socket so = new java.net.Socket(java.net.Proxy.NO_PROXY)) {
                        so.connect(new java.net.InetSocketAddress("127.0.0.1", p), 200);
                        so.setSoTimeout(800);
                        so.getOutputStream().write(cnxn());
                        byte[] h = new byte[4];
                        int n = so.getInputStream().read(h);
                        if (n == 4 && (h[0] == 'S' && h[1] == 'T' && h[2] == 'L' && h[3] == 'S')) hits.add(p);
                    } catch (Exception ignored) {}
                }
            });
            pool.shutdown();
            pool.awaitTermination(timeoutSeconds, TimeUnit.SECONDS);
            synchronized (hits) { return new ArrayList<>(hits); }
        } finally {
            pool.shutdownNow();
        }
    }

    /** ADB 协议的 CNXN 消息：24 字节头（小端）+ "host::\0" */
    private static byte[] cnxn() {
        byte[] body = "host::\0".getBytes(StandardCharsets.US_ASCII);
        java.nio.ByteBuffer b = java.nio.ByteBuffer.allocate(24 + body.length).order(java.nio.ByteOrder.LITTLE_ENDIAN);
        int cmd = 0x4e584e43, sum = 0;
        for (byte x : body) sum += x & 0xff;
        b.putInt(cmd).putInt(0x01000001).putInt(256 * 1024).putInt(body.length).putInt(sum).putInt(cmd ^ 0xffffffff).put(body);
        return b.array();
    }

    /** 配对对话框开着的期间持续监听：配对服务只在对话框显示时存在 */
    private synchronized void startPairDiscovery() {
        stopPairDiscovery();
        NsdManager nm = ctx.getSystemService(NsdManager.class);
        Set<String> mine = localAddrs();
        Disc d = new Disc(null, s -> {
            NsdServiceInfo r = resolve(nm, s);
            if (r == null || r.getPort() <= 0) return;
            pairSeen.put(s.getServiceName(), r.getPort());
            InetAddress h = r.getHost();
            if (h == null || mine.isEmpty() || mine.contains(h.getHostAddress()) || pairPort <= 0) {
                boolean fresh = pairPort != r.getPort();
                pairPort = r.getPort();
                if (fresh && "pairing".equals(phase)) pairNote(Tr.t("配对框出现了：点「填配对码」，填 6 位码和配对框里的端口"), true);
            }
            log("配对服务 " + s.getServiceName() + " → " + (h == null ? "?" : h.getHostAddress()) + ":" + r.getPort());
        });
        d.lost = s -> pairSeen.remove(s.getServiceName());     // 配对框关了，服务就没了；重开会换新端口
        pairDisc = d;
        nm.discoverServices("_adb-tls-pairing._tcp", NsdManager.PROTOCOL_DNS_SD, pairDisc);
    }
    private synchronized void stopPairDiscovery() {
        if (pairDisc == null) return;
        try { ctx.getSystemService(NsdManager.class).stopServiceDiscovery(pairDisc); } catch (Exception ignored) {}
        pairDisc = null;
    }

    interface OnFound { void found(NsdServiceInfo s); }
    private static final class Disc implements NsdManager.DiscoveryListener {
        final List<NsdServiceInfo> sink; final OnFound cb; volatile OnFound lost;
        Disc(List<NsdServiceInfo> sink, OnFound cb) { this.sink = sink; this.cb = cb; }
        public void onStartDiscoveryFailed(String t, int e) { if (inst != null) inst.log("NSD 启动失败 " + t + " " + e); }
        public void onStopDiscoveryFailed(String t, int e) {}
        public void onDiscoveryStarted(String t) {}
        public void onDiscoveryStopped(String t) {}
        public void onServiceFound(NsdServiceInfo s) {
            if (inst != null) inst.log("NSD 发现 " + s.getServiceType() + " " + s.getServiceName());
            if (sink != null) sink.add(s);
            if (cb != null) new Thread(() -> cb.found(s), "nsd-resolve").start();
        }
        public void onServiceLost(NsdServiceInfo s) { if (lost != null) lost.found(s); }
    }

    /** resolveService 同一时间只能有一个在跑（否则 FAILURE_ALREADY_ACTIVE），所以串行 */
    @SuppressWarnings("deprecation")
    private static synchronized NsdServiceInfo resolve(NsdManager nm, NsdServiceInfo s) {
        final NsdServiceInfo[] out = new NsdServiceInfo[1];
        CountDownLatch done = new CountDownLatch(1);
        try {
            nm.resolveService(s, new NsdManager.ResolveListener() {
                public void onResolveFailed(NsdServiceInfo i, int e) { if (inst != null) inst.log("resolve 失败 " + i.getServiceName() + " " + e); done.countDown(); }
                public void onServiceResolved(NsdServiceInfo i) { out[0] = i; done.countDown(); }
            });
            done.await(5, TimeUnit.SECONDS);
        } catch (Exception e) { Log.w(TAG, "resolve", e); }
        return out[0];
    }

    private static Set<String> localAddrs() {
        Set<String> s = new HashSet<>();
        try {
            for (NetworkInterface ni : Collections.list(NetworkInterface.getNetworkInterfaces()))
                for (InetAddress a : Collections.list(ni.getInetAddresses())) s.add(a.getHostAddress());
        } catch (Exception ignored) {}
        return s;
    }

    private void startActivity(Intent i) {
        try { ctx.startActivity(i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)); }
        catch (Exception e) { Log.w(TAG, "打不开设置页", e); }
    }

    volatile boolean fullScreenDenied;

    static boolean canUseFullScreen(int sdkInt, boolean nmAllowed) {
        return sdkInt < 34 || nmAllowed;
    }

    // ── 通知 ───────────────────────────────────────────────────────────
    private void pairNote(String text, boolean withInput) {
        Notification.Builder b = new Notification.Builder(ctx, CH)
            .setSmallIcon(android.R.drawable.ic_secure)
            .setContentTitle(Tr.t("Shizuku 无线调试配对"))
            .setContentText(text)
            .setStyle(new Notification.BigTextStyle().bigText(text))
            .setOnlyAlertOnce(false)
            // 不能用 CATEGORY_CALL：「来电」类通知在部分 ROM 的 SystemUI 里被特殊钉住，取消传不到，留下划不掉的残影
            .setCategory(withInput ? Notification.CATEGORY_REMINDER : Notification.CATEGORY_PROGRESS)
            // 过期由系统收：进程被厂商冻结器冻住 / 被杀时我们的代码根本跑不了，常驻通知会一直挂着「配对中…」。
            // 进度类通知允许划掉、90 秒过期；等填码的那条给 10 分钟（配对码本身几分钟就失效）
            .setOngoing(withInput)
            .setTimeoutAfter(withInput ? 600_000 : 90_000);
        if (!withInput) { Bundle x = new Bundle(); x.putBoolean(EXTRA_PROGRESS, true); b.addExtras(x); }
        NotificationManager nm = ctx.getSystemService(NotificationManager.class);
        if (withInput) {
            RemoteInput ri = new RemoteInput.Builder(Events.KEY_CODE).setLabel(Tr.t("6 位配对码 空格 端口")).build();
            int fl = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 31 ? PendingIntent.FLAG_MUTABLE : 0);
            PendingIntent pi = PendingIntent.getBroadcast(ctx, NOTE, new Intent(ctx, Events.class).setAction(Events.ACTION_PAIR), fl);
            b.addAction(new Notification.Action.Builder(null, Tr.t("填配对码"), pi).addRemoteInput(ri).build());
            b.setContentIntent(PendingIntent.getActivity(ctx, NOTE + 1,
                MainActivity.internal(ctx, MainActivity.ACTION_SHIZUKU).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT));
            boolean fsiOk = canUseFullScreen(Build.VERSION.SDK_INT, Build.VERSION.SDK_INT < 34 || nm.canUseFullScreenIntent());
            if (fsiOk) {
                fullScreenDenied = false;
                // 设置页会隐藏其他应用的悬浮窗（安卓 12 起防点击劫持，实测无线调试页也藏），所以输入只能放在通知里；
                // 带 fullScreenIntent 的通知在亮屏使用中会一直悬在顶部、不自动收起 —— 配对码对话框和输入框同时在屏幕上
                b.setFullScreenIntent(PendingIntent.getActivity(ctx, NOTE + 2,
                    MainActivity.internal(ctx, MainActivity.ACTION_SHIZUKU_NOOP).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                    PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT), true);
            } else {
                fullScreenDenied = true;
                Log.w(TAG, "USE_FULL_SCREEN_INTENT 未授予，降级为高优先级普通配对通知");
            }
        }
        nm.notify(NOTE, b.build());
    }

    private void failNote(String text) {
        set("error", text);
        PendingIntent pi = PendingIntent.getActivity(ctx, NOTE + 1,
            MainActivity.internal(ctx, MainActivity.ACTION_SHIZUKU).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        ctx.getSystemService(NotificationManager.class).notify(NOTE, new Notification.Builder(ctx, CH)
            .setSmallIcon(android.R.drawable.ic_secure)
            .setContentTitle("Shizuku")
            .setContentText(text)
            .setStyle(new Notification.BigTextStyle().bigText(text))
            .setContentIntent(pi)
            .setAutoCancel(true)
            .build());
    }

    private void cancelNote() { ctx.getSystemService(NotificationManager.class).cancel(NOTE); }

    private static String tail(String s) {
        s = s == null ? "" : s.trim();
        return s.length() > 300 ? "…" + s.substring(s.length() - 300) : s;
    }
}
