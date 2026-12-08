package ag.nyavity;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.LocalServerSocket;
import android.net.LocalSocket;
import android.net.LocalSocketAddress;
import android.os.Build;
import android.os.Process;
import android.util.Log;
import java.io.ByteArrayOutputStream;
import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.lang.reflect.Method;
import java.nio.charset.StandardCharsets;
import org.json.JSONArray;
import org.json.JSONObject;
import rikka.shizuku.Shizuku;

/**
 * 特权命令的中转：两条通道（后端）二选一，设置 → 设备与权限 里切换 ——
 *   su      ：经 Magisk / KernelSU / APatch 等提供的 su，以 root（uid 0）身份执行；
 *   shizuku ：经 Shizuku / Sui，以 shell（uid 2000）身份执行，不用 root。
 * 两条路的差别只在「怎么起进程」（newProcess），priv 命令、截屏、静默装、am start、保活都跟着切换。
 *
 * 为什么绕一圈：Shizuku 的 binder 只在本应用的 Java 进程里，而终端里跑的 priv 是普通子进程（bash/node），
 * 拿不到 binder。所以本进程开一个本地套接字当中转：
 *
 *   priv 'cmd'（应用 uid 的子进程）→ 私有目录里的文件套接字 files/.priv.sock（$CCAPP_PRIV_SOCK）
 *     → 本类（核对对端 uid 必须是本应用自己）→ su -c / Shizuku.newProcess → 特权身份执行
 *
 * 安全：每个连接先查 SO_PEERCRED —— 不是本应用 uid 的一律断开，别的应用借不到这份权限。
 * 反过来客户端也得确认连的是真服务：以前用抽象套接字 "cc.codroid.priv"，名字全机共享，别的应用抢先绑上就能
 * 收走命令、伪造回应（审查 H2）。文件套接字放在私有目录里，别的应用连路径都进不去，抢不走。
 * 抽象套接字已经关掉（审查 10-29 M2）：客户端 priv.mjs 在 files/app/bin，每次启动按内容哈希从 APK 刷新，不会留旧版。
 *
 * 协议（一问一答）：客户端先发一行 JSON 请求；
 *   op=exec 之后双向走帧：[1 字节类型][4 字节长度 BE][数据]
 *     客户端 → 0=stdin（长度 0 表示 EOF）
 *     服务端 → 1=stdout 2=stderr 3=退出码(4 字节) 4=错误文本
 *   其余 op 回一行 JSON。
 */
final class Priv {
    /** 译文要拼进 sh -c '…' 的双引号里：单双引号换成全角，免得断开命令 */
    static String shq(String s) { return s.replace("'", "’").replace("\"", "”").replace("$", "＄").replace("`", "’"); }

    static final String TAG = "nyavity-priv";
    static final String MANAGER = "moe.shizuku.privileged.api";
    static final int REQ = 7331;

    private static Context ctx;
    private static volatile boolean started;
    private static volatile String lastPermission = "";

    static synchronized void start(Context c) {
        if (started) return;
        started = true;
        ctx = c.getApplicationContext();
        // Sui（Magisk / KernelSU 模块，提供和 Shizuku 一样的接口，但没有 Shizuku 管理器应用）：先认它，binder 由 Sui 直接递过来（#112）
        try { sui = rikka.sui.Sui.init(ctx.getPackageName()); } catch (Throwable t) { sui = false; }
        if (sui) Log.i(TAG, "检测到 Sui");
        Shizuku.addBinderReceivedListenerSticky(() -> {
            invalidateVerified();
            Log.i(TAG, "Shizuku binder 到手 uid=" + safeUid());
            if (Consent.on(ctx, Consent.KEEPALIVE) && granted()) {
                new Thread(() -> keepAlive(true), "keepalive").start();
            }
        });
        Shizuku.addBinderDeadListener(() -> { invalidateVerified(); Log.w(TAG, "Shizuku binder 断了"); });
        Shizuku.addRequestPermissionResultListener((code, result) -> {
            invalidateVerified();
            lastPermission = result == PackageManager.PERMISSION_GRANTED ? "granted" : "denied";
            ShizukuSetup.get(ctx).onPermission(result == PackageManager.PERMISSION_GRANTED);
            if (result == PackageManager.PERMISSION_GRANTED && Consent.on(ctx, Consent.KEEPALIVE)) {
                new Thread(() -> keepAlive(true), "keepalive").start();
            }
        });
        Consent.dropLegacy(ctx);
        new Thread(Priv::serveFile, "priv-server-fs").start();
    }

    static File sockFile(Context c) { return new File(c.getFilesDir(), ".priv.sock"); }
    private static LocalSocket fsSock;   // 留着引用：被回收时会把监听的 fd 一起关掉

    private static void serveFile() {
        File f = sockFile(ctx);
        LocalServerSocket ss;
        try {
            f.delete();                    // 上一个进程留下的套接字文件，不删 bind 会报地址已占用
            LocalSocket b = new LocalSocket();
            b.bind(new LocalSocketAddress(f.getPath(), LocalSocketAddress.Namespace.FILESYSTEM));
            ss = new LocalServerSocket(b.getFileDescriptor());
            fsSock = b;
            android.system.Os.chmod(f.getPath(), 0600);
        } catch (Exception e) { Log.e(TAG, "开不了文件套接字", e); return; }
        acceptLoop(ss);
    }

    private static SharedPreferences prefs() { return ctx.getSharedPreferences("priv", Context.MODE_PRIVATE); }

    // ── 特权通道（可切换的后端）────────────────────────────────────────
    // shizuku：经 Shizuku / Sui 以 shell（uid 2000）身份执行 —— 不用 root，但要装 Shizuku 并授权；
    // su      ：经 Magisk / KernelSU / APatch 等提供的 su 以 root 身份执行 —— 已经 root 的机器一条命令就到了。
    // 两条路的差别只在「怎么起进程」（见 newProcess），上面所有功能（priv 命令、截屏、静默装、am start、保活）
    // 都跟着这个开关走，不用各改各的。切换存在 priv prefs 的 backend 里，默认 shizuku（老用户升级后行为不变）。
    static final String BACKEND_SHI = "shizuku", BACKEND_SU = "su";
    private static volatile String backendCache;

    static String backend() {
        String b = backendCache;
        if (b == null) {
            b = prefs().getString("backend", BACKEND_SHI);
            if (!BACKEND_SU.equals(b)) b = BACKEND_SHI;
            backendCache = b;
        }
        return b;
    }

    static boolean suBackend() { return BACKEND_SU.equals(backend()); }

    private static volatile long suAt;
    private static volatile boolean suOk;
    private static volatile String suWhy = "";

    /**
     * 探 su：真起一次 {@code su -c id -u}。没 root 的机器 su 不存在 / 被拒，几十毫秒就回来；
     * root 管理器正在屏幕上等用户点「允许」时最多等 3 秒，超时按不可用算（不让设置页卡住）。
     * 结果缓存：可用 10 秒、不可用 3 秒（用户在 root 管理器里点了允许后能很快翻过来）。
     */
    static boolean suAvailable() {
        long now = monoMs();
        if (suAt > 0 && now - suAt < (suOk ? 10_000L : 3_000L)) return suOk;
        boolean ok = false;
        String why = "";
        java.lang.Process p = null;
        try {
            p = new ProcessBuilder("su", "-c", "id -u").redirectErrorStream(true).start();
            try { p.getOutputStream().close(); } catch (Throwable ignored) {}
            final java.lang.Process fp = p;
            final String[] out = { "" };
            Thread rd = new Thread(() -> {
                try (InputStream in = fp.getInputStream()) { out[0] = new String(readAll(in), StandardCharsets.UTF_8).trim(); }
                catch (Throwable ignored) {}
            }, "priv-su-probe");
            rd.setDaemon(true);
            rd.start();
            if (!waitProcess(p, 3000)) {
                try { p.destroy(); } catch (Throwable ignored) {}
                why = Tr.t("su 3 秒没响应（root 管理器那边可能还在等你点允许）");
            } else {
                String v = out[0];
                int nl = v.lastIndexOf('\n');
                String last = (nl >= 0 ? v.substring(nl + 1) : v).trim();
                ok = "0".equals(last);
                if (!ok) why = last.isEmpty() ? Tr.t("su 拒绝执行（没有授予 root）") : last;
            }
        } catch (Throwable t) {
            if (p != null) { try { p.destroy(); } catch (Throwable ignored) {} }
            why = Tr.t("这台机器上没有 su（没获取 root）");
        }
        suWhy = why;
        suOk = ok;
        suAt = monoMs();
        return ok;
    }

    static String suDetail() { return suWhy == null ? "" : suWhy; }

    /** 当前通道能不能真执行特权命令：设置页的「已就绪」和 priv 的准入门槛都以它为准 */
    static boolean ready() { return suBackend() ? suAvailable() : verified(); }

    /** 当前通道执行时的身份：su → root(0)；Shizuku → shell(2000) 或 root(0)，没起来是 -1 */
    static int execUid() { return suBackend() ? 0 : (running() ? safeUid() : -1); }

    // ── 状态 ───────────────────────────────────────────────────────────
    private static volatile boolean sui;
    static boolean sui() { return sui; }
    static boolean installed() {
        if (sui) return true;
        try { ctx.getPackageManager().getPackageInfo(MANAGER, 0); return true; }
        catch (Exception e) { return false; }
    }
    static boolean running() {
        try { return Shizuku.pingBinder(); } catch (Throwable t) { return false; }
    }
    static boolean granted() {
        try { return running() && !Shizuku.isPreV11() && Shizuku.checkSelfPermission() == PackageManager.PERMISSION_GRANTED; }
        catch (Throwable t) { return false; }
    }
    /**
     * 实测：真起一个进程跑 id -u。Shizuku 客户端库会缓存"已授权"（在 Shizuku 里撤销后我们这边不刷新），
     * 设置页显示的"已就绪"以它为准。结果缓存 10 秒，设置页 1.5 秒一轮的刷新不至于狂起进程。
     */
    private static long monoMs() {
        try { return android.os.SystemClock.elapsedRealtime(); }
        catch (Throwable t) { return System.nanoTime() / 1_000_000L; }
    }
    private static volatile long verifiedAt;
    private static volatile boolean verifiedOk;
    private static volatile long verifyGen;
    private static final Object VERIFY_LOCK = new Object();
    private static boolean verifyInFlight;
    static void invalidateVerified() {
        synchronized (VERIFY_LOCK) {
            verifyGen++;
            verifiedAt = 0;
            verifiedOk = false;
        }
    }
    static boolean verified() {
        if (!granted()) return false;
        long ttl = verifiedOk ? 10_000L : 1_500L;
        if (verifiedAt > 0 && monoMs() - verifiedAt < ttl) return verifiedOk;
        long gen0;
        synchronized (VERIFY_LOCK) {
            ttl = verifiedOk ? 10_000L : 1_500L;
            if (verifiedAt > 0 && monoMs() - verifiedAt < ttl) return verifiedOk;
            if (verifyInFlight) {
                long deadline = System.nanoTime() + 3500_000_000L;
                while (verifyInFlight) {
                    long rem = (deadline - System.nanoTime()) / 1_000_000L;
                    if (rem <= 0) return false;
                    try { VERIFY_LOCK.wait(rem); } catch (InterruptedException ie) { Thread.currentThread().interrupt(); return false; }
                }
                return verifiedOk;
            }
            verifyInFlight = true;
            gen0 = verifyGen;
        }
        boolean ok = false;
        try {
            String[] r = runProcessWithTimeout(new String[]{"/system/bin/id", "-u"}, 3000);
            ok = "0".equals(r[0]) && (r[1].equals("2000") || r[1].equals("0"));
        } catch (Throwable t) { ok = false; }
        finally {
            synchronized (VERIFY_LOCK) {
                if (verifyGen == gen0) {
                    verifiedOk = ok;
                    verifiedAt = monoMs();
                }
                verifyInFlight = false;
                VERIFY_LOCK.notifyAll();
            }
        }
        return ok;
    }

    /**
     * ShizukuRemoteProcess 不重写 Process.waitFor(long, TimeUnit) 与 isAlive()；
     * 而 java.lang.Process 默认实现轮询 exitValue() 时只捕获 IllegalThreadStateException。
     * 跨 Android Binder 后服务端抛的 IllegalThreadStateException("process hasn't exited")
     * 会反序列化成父类 IllegalArgumentException("process hasn't exited")，导致标准带参 waitFor/isAlive 当场误炸。
     */
    static boolean isBinderNotExited(Throwable t) {
        if (!(t instanceof IllegalArgumentException)) return false;
        String m = t.getMessage();
        return m != null && (m.contains("hasn't exited") || m.contains("has not exited"));
    }

    static boolean processAlive(java.lang.Process p) {
        if (p == null) return false;
        try {
            Method m = p.getClass().getMethod("alive");
            m.setAccessible(true);
            return Boolean.TRUE.equals(m.invoke(p));
        } catch (NoSuchMethodException ignored) {
        } catch (java.lang.reflect.InvocationTargetException e) {
            return isBinderNotExited(e.getTargetException());
        } catch (Throwable ignored) {
            return false;
        }
        try {
            p.exitValue();
            return false;
        } catch (IllegalThreadStateException e) {
            return true;
        } catch (IllegalArgumentException e) {
            if (isBinderNotExited(e)) return true;
            return false;
        } catch (Throwable t) {
            return false;
        }
    }

    static boolean waitProcess(java.lang.Process p, long timeoutMs) throws InterruptedException {
        if (p == null) return false;
        long waitMs = Math.max(0L, timeoutMs);
        long deadline = System.nanoTime() + waitMs * 1_000_000L;
        try {
            Method m = p.getClass().getMethod("waitForTimeout", long.class, java.util.concurrent.TimeUnit.class);
            m.setAccessible(true);
            return Boolean.TRUE.equals(m.invoke(p, waitMs, java.util.concurrent.TimeUnit.MILLISECONDS));
        } catch (NoSuchMethodException ignored) {
        } catch (java.lang.reflect.InvocationTargetException e) {
            Throwable cause = e.getTargetException();
            if (cause instanceof InterruptedException) throw (InterruptedException) cause;
            if (!isBinderNotExited(cause)) {
                throw (cause instanceof RuntimeException) ? (RuntimeException) cause : new RuntimeException(cause);
            }
        } catch (IllegalAccessException ignored) {
        }
        while (true) {
            try {
                p.exitValue();
                return true;
            } catch (IllegalThreadStateException e) {
                // 仍在运行
            } catch (IllegalArgumentException e) {
                if (!isBinderNotExited(e)) throw e;
            }
            long remNs = deadline - System.nanoTime();
            if (remNs <= 0) return false;
            Thread.sleep(Math.min(Math.max(1L, remNs / 1_000_000L), 50L));
        }
    }

    /** 带超时的短命令执行并确保流关闭与僵死进程回收，防止 Shizuku 僵死时线程/FD 泄漏 */
    private static String[] runProcessWithTimeout(String[] argv, long timeoutMs) {
        java.lang.Process p = null;
        try {
            p = newProcess(argv, null, "/");
            try { p.getOutputStream().close(); } catch (Throwable ignored) {}
            final java.lang.Process fp = p;
            final String[] out = { "" };
            Thread rd = new Thread(() -> {
                try (InputStream in = fp.getInputStream()) {
                    out[0] = new String(readAll(in), StandardCharsets.UTF_8).trim();
                } catch (Throwable ignored) {}
            }, "priv-read");
            rd.setDaemon(true);
            rd.start();
            boolean finished = waitProcess(p, timeoutMs);
            if (!finished) {
                try { p.destroy(); } catch (Throwable ignored) {}
                try { p.getInputStream().close(); } catch (Throwable ignored) {}
                rd.join(500);
                return new String[]{"-", "timeout"};
            }
            rd.join(1000);
            return new String[]{String.valueOf(p.exitValue()), out[0]};
        } catch (Throwable t) {
            if (p != null) { try { p.destroy(); } catch (Throwable ignored) {} }
            return new String[]{"-", String.valueOf(t)};
        }
    }

    private static int safeUid() { try { return Shizuku.getUid(); } catch (Throwable t) { return -1; } }

    static JSONObject status() throws Exception {
        JSONObject o = new JSONObject();
        boolean ins = installed(), run = ins && running(), ok = run && verified();
        boolean suAvail = suAvailable();
        // state 说的是「当前选中的通道能不能用」：界面按它点亮开关、决定画哪些按钮
        o.put("state", suBackend() ? (suAvail ? "ok" : "not_rooted")
            : !ins ? "not_installed" : !run ? "not_running" : !ok ? "no_permission" : "ok");
        o.put("backend", backend());
        o.put("execUid", execUid());
        o.put("su", new JSONObject().put("available", suAvail).put("detail", suDetail()));
        o.put("shizuku", new JSONObject().put("installed", ins).put("running", run).put("granted", ok).put("sui", sui));
        o.put("installed", ins);
        o.put("sui", sui);
        String noAskValue = activeNoAskValue();
        o.put("noask", noAskValue != null);
        if (noAskValue != null) {
            o.put("noaskUntil", NoAskDuration.until(noAskValue));
            int minutes = NoAskDuration.minutes(noAskValue);
            if (minutes > 0) o.put("noaskMinutes", minutes);
        }
        JSONArray durations = new JSONArray();
        for (int minutes : NoAskDuration.options()) {
            durations.put(new JSONObject().put("minutes", minutes).put("label", noAskDurationLabel(minutes)));
        }
        o.put("noaskDurations", durations);
        o.put("running", run);
        o.put("granted", ok);
        if (run) {
            try { o.put("version", Shizuku.getVersion()); } catch (Throwable ignored) {}
            o.put("uid", safeUid());     // 2000 = adb 方式启动，0 = root 方式
        }
        o.put("keepalive", Consent.on(ctx, Consent.KEEPALIVE));
        o.put("lastPermission", lastPermission);
        ShizukuSetup.get(ctx).put(o);
        SharedPreferences bg = ctx.getSharedPreferences("bg", Context.MODE_PRIVATE);
        o.put("frozen", new JSONObject().put("at", bg.getLong("frozenAt", 0)).put("ms", bg.getLong("frozenMs", 0))
            .put("count", bg.getInt("frozenCount", 0)).put("vendor", Build.MANUFACTURER.toLowerCase(java.util.Locale.ROOT)));
        return o;
    }

    // ── 执行 ───────────────────────────────────────────────────────────
    /** 特权进程的唯一入口：按当前通道选 su（root）还是 Shizuku（shell）。
     *  上面所有功能都从这里起进程，所以切换后端不用各处改。 */
    private static java.lang.Process newProcess(String[] argv, String[] envp, String dir) throws Exception {
        if (suBackend()) return rootProcess(argv, envp, dir);
        return shizukuProcess(argv, envp, dir);
    }

    /** su 只在 root 的 shell 里跑「一条命令」，所以把 argv 与 env 拼成一条命令行（逐项单引号转义，不拼裸串） */
    private static java.lang.Process rootProcess(String[] argv, String[] envp, String dir) throws Exception {
        StringBuilder sb = new StringBuilder();
        if (envp != null) for (String kv : envp) {
            int eq = kv == null ? -1 : kv.indexOf('=');
            if (eq <= 0) continue;
            sb.append("export ").append(kv, 0, eq).append('=').append(shellQuote(kv.substring(eq + 1))).append("; ");
        }
        for (int i = 0; i < argv.length; i++) {
            if (i > 0) sb.append(' ');
            sb.append(shellQuote(argv[i]));
        }
        ProcessBuilder pb = new ProcessBuilder("su", "-c", sb.toString());
        if (dir != null && !dir.isEmpty()) pb.directory(new File(dir));
        return pb.start();
    }

    /** 单引号包起来，内部的单引号按 '\'' 拆开 —— 路径里有空格 / 引号也不会被 su 的 shell 拆错 */
    private static String shellQuote(String s) {
        if (s == null) return "''";
        return "'" + s.replace("'", "'\\''") + "'";
    }

    /** Shizuku.newProcess 在 13.x 里是 private（官方想让人改用 UserService），
     *  但它正是 rish 用的那条路，最直接；反射拿出来用。 */
    private static java.lang.Process shizukuProcess(String[] argv, String[] envp, String dir) throws Exception {
        Method m = Shizuku.class.getDeclaredMethod("newProcess", String[].class, String[].class, String.class);
        m.setAccessible(true);
        return (java.lang.Process) m.invoke(null, argv, envp, dir);
    }

    /**
     * 把界面叫回前台（官方账户登录在浏览器里授权完，回调落在 claude 的托管页上，用户不知道该回哪）。
     * 安卓 10 起后台不许直接起 Activity：有 Shizuku 就以 shell 身份 am start（不受这条限制）；
     * 没有就弹一条高优先级通知，点一下回来。返回走的是哪条路
     */
    static String toFront(Context ctx, String text) {
        String cmp = ctx.getPackageName() + "/" + MainActivity.class.getName();
        // am start 成功时也有输出（Starting: Intent …），按退出码和有没有报错判断（11-04 报告 A3：以前看输出是否为空，恒走通知）
        if (ready() && amStarted(runRc("am start --activity-reorder-to-front -n " + cmp))) return suBackend() ? "su" : "shizuku";
        android.app.NotificationManager nm = ctx.getSystemService(android.app.NotificationManager.class);
        nm.createNotificationChannel(new android.app.NotificationChannel("front", Tr.t("回到应用"), android.app.NotificationManager.IMPORTANCE_HIGH));
        android.app.PendingIntent pi = android.app.PendingIntent.getActivity(ctx, 41,
            new Intent(ctx, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_REORDER_TO_FRONT),
            android.app.PendingIntent.FLAG_IMMUTABLE | android.app.PendingIntent.FLAG_UPDATE_CURRENT);
        nm.notify(41, new android.app.Notification.Builder(ctx, "front")
            .setSmallIcon(android.R.drawable.ic_secure)
            .setContentTitle(text == null || text.isEmpty() ? "Nyavity" : text)
            .setContentText(Tr.t("点此回到 Nyavity"))
            .setContentIntent(pi).setAutoCancel(true).setTimeoutAfter(120_000).build());
        return "notification";
    }

    /** runRc 的结果（退出码起不来是 "-"，记 -1）交给 PrivRules 判断 am start 成没成 */
    static boolean amStarted(String[] r) { return PrivRules.amStarted("-".equals(r[0]) ? -1 : Integer.parseInt(r[0]), r[1]); }

    /** 跑一条命令拿全部输出（内部用：保活设置） */
    static String run(String cmd) { return run(cmd, 15_000); }
    static String run(String cmd, long timeoutMs) {
        String[] r = runRc(cmd, timeoutMs);
        return r[0].equals("0") ? r[1] : r[0].equals("-") ? Tr.t("[失败] ") + r[1] : "[rc=" + r[0] + "] " + r[1];
    }
    /** 同上，退出码单独给：{退出码（起不来或超时是 "-"）, 输出} */
    static String[] runRc(String cmd) { return runRc(cmd, 15_000); }
    static String[] runRc(String cmd, long timeoutMs) {
        return runProcessWithTimeout(new String[]{"/system/bin/sh", "-c", cmd + " 2>&1"}, timeoutMs);
    }

    static final String STAGE_LOG = "/data/local/tmp/nyavity-update.log";

    static String cleanInstallLog(String raw) {
        if (raw == null) return "";
        StringBuilder sb = new StringBuilder();
        for (String line : raw.split("\n")) {
            String t = line.trim();
            if (t.isEmpty() || "STARTED".equals(t) || "INSTALL_FAILED".equals(t)) continue;
            if (sb.length() > 0) sb.append('\n');
            sb.append(t);
        }
        return sb.toString();
    }

    /**
     * 静默装自己的新版本。两步走，因为 pm 替换本应用时会杀掉本进程，而 Shizuku 会跟着杀掉本进程开的子进程：
     *   1. 把 APK 流式写到 /data/local/tmp（shell 读不到本应用私有目录，那里它能读写）；
     *   2. setsid 起一个脱离的 shell 去 pm install，装完由它把后台服务拉起来（不靠 MY_PACKAGE_REPLACED ——
     *      国产 ROM 的自启动管理会把这条广播拦掉，实测红魔 SKIPPED）；界面原本开着就把界面也拉起来。
     *      红魔连 shell 起服务都拦（"Blocked by AutoLaunch"），但拉界面不拦：服务起不来时由 shell 发一条通知，点开即恢复。
     * @return 走到返回说明还活着：多半没装上，返回 pm 的输出
     */
    static String pipeInstall(java.io.File apk, boolean reopenUi, String version) {
        String stageApk = null, stageLog = null;
        try {
            // APK 与日志均按包名+随机数独占文件名：既防跨应用（cccodroid / dev / hachimia）互踩和旧残留 "Success" 污染，
            // 也防固定路径被别的 shell 进程抢占或在写完到 pm install 之间被调包（审查 10-29 第六份 低6）
            String pkg = ctx.getPackageName();
            byte[] rb = new byte[8];
            new java.security.SecureRandom().nextBytes(rb);
            String tag = pkg.replace('.', '_') + "-" + Installer.hex(rb);
            stageApk = "/data/local/tmp/upd-" + tag + ".apk";
            stageLog = "/data/local/tmp/upd-" + tag + ".log";
            String sha = Installer.sha256(apk);
            java.lang.Process p = newProcess(new String[]{"/system/bin/sh", "-c", "rm -f " + stageApk + " && cat > " + stageApk + " && chmod 644 " + stageApk}, null, "/");
            try (InputStream in = new java.io.FileInputStream(apk); OutputStream o = p.getOutputStream()) {
                byte[] buf = new byte[1 << 16];
                for (int n; (n = in.read(buf)) > 0; ) o.write(buf, 0, n);
            }
            if (!waitProcess(p, 30_000) || p.exitValue() != 0) {
                try { p.destroy(); } catch (Throwable ignored) {}
                runRc("rm -f " + stageApk);
                return Tr.t("[失败] 写不进 ") + stageApk;
            }
            // 带点击动作的通知有的 ROM 不让 shell 发（红魔：getIntentSender 权限不足），失败就发纯文字的
            String note = "cmd notification post -t \"" + shq(Tr.f("Nyavity 已更新到 v{0}（系统不让它在后台自己启动）", version)) + "\"";
            String notify = "{ " + note + " -c \"activity -n " + pkg + "/.MainActivity\" nyavity-updated \"" + shq(Tr.t("点此打开即可继续使用")) + "\""
                + " || " + note + " nyavity-updated \"" + shq(Tr.t("打开 Nyavity 即可继续使用")) + "\"; } >> " + stageLog + " 2>&1";
            // 拉界面：am start 回「Starting」不等于界面真出来了 —— 刚装完系统还在做安装后扫描（ColorOS 等），
            // 这时的启动会被悄悄丢掉（10-22 用户手机 0.3.11→0.3.12：日志全成功，界面没回来）。
            // 所以先等两秒，起完看本应用有没有在前台，没有就再拉，三次都不行发通知
            String up = "dumpsys activity activities | grep -qE \"ResumedActivity.*" + pkg + "/\"";
            String postOk = "sleep 2; am start-foreground-service -n " + pkg + "/.GatewayService >> " + stageLog + " 2>&1"
                + (reopenUi ? "; ok=; for i in 1 2 3; do am start -W -n " + pkg + "/.MainActivity >> " + stageLog + " 2>&1; sleep 3; "
                     + "if " + up + "; then ok=1; break; fi; echo \"界面没起来（第 $i 次）\" >> " + stageLog + "; done; [ -n \"$ok\" ] || " + notify
                   : "; grep -q Error " + stageLog + " && " + notify)
                + "; rm -f " + stageLog;
            String job = "echo STARTED > " + stageLog + "; ok_pm=; "
                + "if [ \"$(sha256sum " + stageApk + " | cut -d\" \" -f1)\" = " + sha + " ]; then pm install -r " + stageApk + " >> " + stageLog + " 2>&1 && ok_pm=1; else echo \"Error: 安装包被换过\" >> " + stageLog + "; fi; "
                + "rm -f " + stageApk + "; "
                + "if [ -n \"$ok_pm\" ]; then " + postOk + "; else echo INSTALL_FAILED >> " + stageLog + "; sleep 90; rm -f " + stageLog + "; fi";
            String[] sr = runRc("setsid /system/bin/sh -c '" + job + "' < /dev/null > /dev/null 2>&1 &");
            if (!"0".equals(sr[0])) {
                runRc("rm -f " + stageApk + " " + stageLog);
                return Tr.t("[失败] ") + sr[1];
            }
            // 装上的话本进程在这期间就被系统杀掉了。没装上（pm 回 Failure / Error）或 setsid 根本没跑起来时立即收工清理；慢机留足 75 秒
            for (int i = 0; i < 75; i++) {
                Thread.sleep(1000);
                String[] r = runRc("cat " + stageLog);
                if (i >= 3 && (!"0".equals(r[0]) || r[1].isEmpty())) {
                    runRc("rm -f " + stageApk + " " + stageLog);
                    return Tr.t("[失败] ") + (r[1].isEmpty() ? "setsid install did not start" : r[1]);
                }
                if ("0".equals(r[0]) && (r[1].contains("Failure") || r[1].contains("Error") || r[1].contains("Exception") || r[1].contains("INSTALL_FAILED"))) {
                    runRc("rm -f " + stageApk + " " + stageLog);
                    String clean = cleanInstallLog(r[1]);
                    return clean.isEmpty() ? r[1].trim() : clean;
                }
            }
            String[] last = runRc("cat " + stageLog);
            runRc("rm -f " + stageApk + " " + stageLog);
            String clean = "0".equals(last[0]) ? cleanInstallLog(last[1]) : "";
            return !clean.isEmpty() ? clean : Tr.t("[失败] ") + (last[1].isEmpty() ? "pm install timeout" : last[1]);
        } catch (Throwable t) {
            if (stageApk != null || stageLog != null) {
                try { runRc("rm -f " + (stageApk != null ? stageApk : "") + " " + (stageLog != null ? stageLog : "")); } catch (Throwable ignored) {}
            }
            return Tr.t("[失败] ") + t;
        }
    }

    // ── 后台保活增强 ─────────────────────────────────────────────────────
    /**
     * 安卓 12+ 的"幽灵进程"限制：所有应用的子进程合计超过 32 个就开始杀 —— claude、bash、node、
     * 编译器全是子进程，一次并行构建就可能被收割。另有电池白名单、后台运行限制、待机分组。
     * 这些都要 shell 权限才改得动，所以放在 Shizuku 后面，并且只在用户点了开关之后做。
     */
    private static String[] keepAliveOn() {
        String pkg = ctx.getPackageName();
        return new String[]{
            "device_config set_sync_disabled_for_tests persistent; device_config put activity_manager max_phantom_processes 2147483647",
            "settings put global settings_enable_monitor_phantom_procs false",
            "dumpsys deviceidle whitelist +" + pkg,
            "cmd appops set " + pkg + " RUN_IN_BACKGROUND allow; cmd appops set " + pkg + " RUN_ANY_IN_BACKGROUND allow",
            "am set-standby-bucket " + pkg + " active",
        };
    }
    static JSONObject keepAlive(boolean on) {
        JSONObject r = new JSONObject();
        // 关：先撤同意（以后不再自动打开）；恢复没成的照实报失败，界面把开关留在开着，再点一次关就是重试
        if (!on) Consent.revoke(ctx, Consent.KEEPALIVE);
        if (!ready()) {
            try { r.put("ok", false).put("message", suBackend() ? Tr.f("Root（su）通道不可用：{0}", suDetail()) : Tr.t("Shizuku 未就绪或未授权")); } catch (Exception ignored) {}
            return r;
        }
        String[] K = keepAliveOn();
        String[][] steps = on ? new String[][]{
            {Tr.t("幽灵进程上限"), K[0]},
            {Tr.t("关闭幽灵进程监控"), K[1]},
            {Tr.t("电池白名单"), K[2]},
            {Tr.t("允许后台运行"), K[3]},
            {Tr.t("待机分组设为活跃"), K[4]},
        } : new String[][]{
            {Tr.t("恢复幽灵进程上限"), "device_config delete activity_manager max_phantom_processes; device_config set_sync_disabled_for_tests none"},
            {Tr.t("恢复幽灵进程监控"), "settings delete global settings_enable_monitor_phantom_procs"},
        };
        // 每一步看退出码：中途 Shizuku 断了、某条命令被 ROM 拒了，不能报「已恢复」（GHSA-7wwv）
        try {
            JSONArray arr = new JSONArray();
            java.util.List<String> bad = new java.util.ArrayList<>();
            for (String[] s : steps) {
                String[] x = runRc(s[1]);
                boolean ok = x[0].equals("0");
                if (!ok) bad.add(s[0]);
                arr.put(new JSONObject().put("step", s[0]).put("ok", ok).put("out", (ok ? "" : "[rc=" + x[0] + "] ") + x[1]));
            }
            r.put("ok", bad.isEmpty()).put("steps", arr);
            if (!bad.isEmpty()) r.put("message", Tr.f("这几步没成功：{0}。可以再点一次开关重试。", String.join(Tr.t("、"), bad)));
            if (on) r.put("phantom", run("device_config get activity_manager max_phantom_processes"));
        } catch (Exception ignored) {}
        Log.i(TAG, "保活增强 " + (on ? "开" : "关") + "：" + r);
        return r;
    }

    // ── 套接字服务 ───────────────────────────────────────────────────────
    private static void acceptLoop(LocalServerSocket ss) {
        int me = Process.myUid();
        while (true) {
            try {
                LocalSocket s = ss.accept();
                int peer = s.getPeerCredentials().getUid();
                if (peer != me) {
                    Log.w(TAG, "拒绝外来连接 uid=" + peer);
                    s.close();
                    continue;
                }
                new Thread(() -> handle(s), "priv-conn").start();
            } catch (IOException e) {
                Log.e(TAG, "accept 出错", e);
            }
        }
    }

    private static void handle(LocalSocket s) {
        try (LocalSocket sock = s) {
            InputStream in = sock.getInputStream();
            OutputStream out = sock.getOutputStream();
            JSONObject req = new JSONObject(readLine(in));
            String op = req.optString("op");
            int peerPid = 0; try { peerPid = sock.getPeerCredentials().getPid(); } catch (IOException ignored) {}
            JSONObject resp;
            String gateErr = checkHostOpGate(op, peerPid);
            if (gateErr != null) {
                resp = new JSONObject().put("ok", false).put("message", gateErr);
            } else switch (op) {
                case "exec": {
                    int pid = 0; try { pid = sock.getPeerCredentials().getPid(); } catch (IOException ignored) {}
                    Thread stdin = exec(req, in, out, pid);
                    // 只关写方向，再等客户端自己关。直接 close 的话，客户端还没送完的 stdin 帧留在我们这边没读，
                    // 它下一次写就是 EPIPE —— Node 遇到写错误会当场销毁套接字，连已经到手的输出和退出码一起丢掉。
                    try { sock.shutdownOutput(); } catch (IOException ignored) {}
                    if (stdin != null) stdin.join(5000);
                    else drain(sock, in);
                    return;
                }
                case "status": resp = status(); break;
                case "set_backend": {
                    // 切换特权通道（设置 → 设备与权限）。su 现在探不通也允许切过去（root 管理器弹窗还没点、
                    // 或者用户打算一会儿再授权），只在回应里带上原因，界面照实显示「暂不可用」；
                    // 之后每次刷状态都会重探，授权一记就自动变成「已就绪」。
                    String want = req.optString("backend", "").trim();
                    int pid = 0; try { pid = sock.getPeerCredentials().getPid(); } catch (IOException ignored) {}
                    if (!BACKEND_SHI.equals(want) && !BACKEND_SU.equals(want)) {
                        resp = status().put("ok", false).put("message", Tr.t("不认识的特权通道"));
                    } else {
                        boolean warn = BACKEND_SU.equals(want) && !suAvailable();
                        prefs().edit().putString("backend", want).apply();
                        backendCache = want;
                        suAt = 0;
                        invalidateVerified();
                        Log.i(TAG, "特权通道切到 " + want + " (" + caller(pid) + ")");
                        try { Ledger.add(new Env(ctx), "backend", true, Tr.f("特权通道切到 {0}", BACKEND_SU.equals(want) ? "Root（su）" : "Shizuku"), null); } catch (Throwable ignored) {}
                        resp = status().put("ok", true);
                        if (warn) resp.put("warning", Tr.f("已切到 Root（su），但现在还跑不起来：{0}。给手机获取 root（或用 root 管理器允许本应用）后会自动变可用。", suDetail()));
                    }
                    break;
                }
                case "request":
                    if (suBackend()) resp = new JSONObject().put("ok", true).put("message", Tr.t("Root（su）通道不需要授权"));
                    else if (!running()) resp = new JSONObject().put("ok", false).put("message", Tr.t("Shizuku 没在运行"));
                    else if (granted()) resp = new JSONObject().put("ok", true).put("message", Tr.t("已授权"));
                    else { lastPermission = "pending"; Shizuku.requestPermission(REQ); resp = new JSONObject().put("ok", true).put("message", Tr.t("已弹出授权请求")); }
                    break;
                case "open_manager": {
                    Intent i = ctx.getPackageManager().getLaunchIntentForPackage(MANAGER);
                    if (i != null) { i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK); ctx.startActivity(i); }
                    resp = new JSONObject().put("ok", i != null);
                    break;
                }
                case "keepalive": {
                    // 打开要用户点头：会改全局的幽灵进程上限、把本应用加进电池白名单（10-31 复核：以前谁发一条都直接改）
                    boolean on = req.optBoolean("enable", true);
                    String pageVisit = on ? PageConsent.consume(ctx, req.optString("pageTicket"), "keepalive", "1") : null;
                    int pid = 0; try { pid = sock.getPeerCredentials().getPid(); } catch (IOException ignored) {}
                    if (on && !Consent.on(ctx, Consent.KEEPALIVE) && !confirm(Tr.t("打开后台保活增强：") + "\n" + String.join("\n", keepAliveOn()), caller(pid), "keepalive")) {
                        resp = new JSONObject().put("ok", false).put("message", Tr.t("没有允许，保活增强没有打开"));
                        break;
                    }
                    if (on && !Consent.on(ctx, Consent.KEEPALIVE)) Consent.grant(ctx, Consent.KEEPALIVE, "1", pageVisit);
                    resp = keepAlive(on);
                    break;
                }
                case "noask": {
                    // 特权命令免确认（总开关）：打开要过原生对话框里的免责说明，脚本发请求没用；关掉随时可以
                    boolean on = req.optBoolean("enable", false);
                    // 时长可选，最长一周（11-08 用户定）；只认固定几档，别的一律按 24 小时。选的时长写进原生说明里，由用户在这里确认
                    int hours = req.optInt("hours", 24);
                    int minutes = req.optInt("minutes", hours >= 1 && hours <= 168 ? hours * 60 : NoAskDuration.DEFAULT);
                    final int selected = NoAskDuration.supports(minutes) ? minutes : NoAskDuration.DEFAULT;
                    String pageVisit = on ? PageConsent.consume(ctx, req.optString("pageTicket"), "noask", String.valueOf(selected)) : null;
                    String until = Tr.f("{0} 后自动关闭，恢复逐条确认。", noAskDurationLabel(selected));
                    int pid = 0; try { pid = sock.getPeerCredentials().getPid(); } catch (IOException ignored) {}
                    if (on && !noAsk() && !confirm(Tr.t("特权命令不再逐条确认（风险自负）") + "\n\n"
                            + Tr.f("打开后，Antigravity、终端和本机其他程序发来的特权命令都不再弹框问你，直接以 {0} 身份执行，Nyavity 在后台时也一样。这类命令能装卸应用、改权限和系统设置。", suBackend() ? "root" : "Shizuku（shell）") + "\n\n"
                            + Tr.t("命令写错、模型判断失误、或者混进来的脚本，都可能造成数据丢失、应用异常甚至需要恢复出厂设置。打开即表示你了解并自行承担这些风险，Nyavity 及其作者不对由此造成的损失负责。") + "\n\n"
                            + Tr.t("涉及 Nyavity 自身、Shizuku / Sui 的命令会尽量拦下来再问你，但拦不住所有写法（比如藏在脚本文件里的）。随时可以在设置里关掉。") + "\n\n"
                            + until, caller(pid), "noask")) {
                        resp = new JSONObject().put("ok", false).put("message", Tr.t("没有确认，仍然逐条询问"));
                        break;
                    }
                    synchronized (NOASK_GATE) {
                        if (!on || !noAsk()) {
                            clearRenewal();
                            if (on) Consent.grant(ctx, Consent.NOASK, NoAskDuration.value(selected, System.currentTimeMillis()), pageVisit);
                            else Consent.revoke(ctx, Consent.NOASK);
                        }
                    }
                    Log.w(TAG, "特权命令免确认 " + (on ? "打开" : "关闭"));
                    resp = new JSONObject().put("ok", true).put("noask", on);
                    break;
                }
                case "to_front": resp = new JSONObject().put("ok", true).put("via", toFront(ctx, req.optString("text"))); break;
                case "freeze_ack": ctx.getSharedPreferences("bg", Context.MODE_PRIVATE).edit().clear().apply(); resp = status(); break;
                case "open_app_settings": {      // 自启动、悬浮窗之类的开关都在应用详情页里
                    ctx.startActivity(new Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS, android.net.Uri.parse("package:" + ctx.getPackageName())).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
                    resp = new JSONObject().put("ok", true);
                    break;
                }
                case "battery": resp = Battery.snapshot(ctx); break;   // 耗电统计（网关每 5 分钟取一次）
                case "usb_list": resp = Usb.list(ctx); break;
                // 一键安装 / 激活 Shizuku（ShizukuSetup），进度在 status 的 setup 字段里
                case "shz_install": ShizukuSetup.get(ctx).install(false); resp = status(); break;
                case "shz_activate": {
                    // 激活会打开无线调试、拉起 Shizuku：要用户在原生对话框里点头，脚本发一条没用（11-04 报告 A6）
                    int pid = 0; try { pid = sock.getPeerCredentials().getPid(); } catch (IOException ignored) {}
                    if (!confirm(Tr.t("激活 Shizuku：会临时打开无线调试，用配对过的钥匙启动 Shizuku 服务。"), caller(pid), "shz_activate")) {
                        resp = status().put("ok", false).put("message", Tr.t("没有允许，没有激活 Shizuku"));
                        break;
                    }
                    ShizukuSetup.get(ctx).activate(); resp = status(); break;
                }
                case "shz_split_settings": resp = MainActivity.requestSplitPairing(); break;
                case "shz_pair": ShizukuSetup.get(ctx).onCode(req.optString("code")); resp = status(); break;
                case "shz_repair": {
                    boolean started = ShizukuSetup.get(ctx).repair();
                    resp = status().put("ok", started);
                    if (!started) resp.put("message", Tr.t("Shizuku 正在检查连接，请稍后再试"));
                    break;
                }
                case "shz_adb_keepalive": {
                    Object enable = req.opt("enable");
                    if (!(enable instanceof Boolean)) {
                        resp = status().put("ok", false).put("message", Tr.t("请求参数不对"));
                        break;
                    }
                    boolean on = (Boolean) enable;
                    String pageVisit = on ? PageConsent.consume(ctx, req.optString("pageTicket"), "shz_adb_keepalive", "1") : null;
                    ShizukuSetup shz = ShizukuSetup.get(ctx);
                    if (on && !shz.adbKeepalive()) {
                        if (Build.VERSION.SDK_INT < 30 || sui || !shz.hasWss() || !shz.prefs().getBoolean("paired", false)) {
                            resp = status().put("ok", false).put("message", Tr.t("先通过无线调试配对并授权 Shizuku"));
                            break;
                        }
                        int pid = 0; try { pid = sock.getPeerCredentials().getPid(); } catch (IOException ignored) {}
                        if (!confirm(Tr.t("无线 ADB 保活会保持 USB 调试。断开 Wi-Fi 后仍可恢复 Shizuku，系统 ADB 端口可能在局域网可达。"),
                                caller(pid), "shz_adb_keepalive")) {
                            resp = status().put("ok", false).put("message", Tr.t("没有允许，无线 ADB 保活没有打开"));
                            break;
                        }
                        shz.setAdbKeepalive(true, pageVisit);
                    } else if (!on) {
                        shz.setAdbKeepalive(false);
                    }
                    resp = status().put("ok", true);
                    break;
                }
                case "shz_autostart": {
                    // 打开 = 以后开机时不问就打开无线调试：和保活一样，要原生确认并签名存档；关掉随时可以
                    boolean on = req.optBoolean("enable", true);
                    String pageVisit = on ? PageConsent.consume(ctx, req.optString("pageTicket"), "shz_autostart", "1") : null;
                    int pid = 0; try { pid = sock.getPeerCredentials().getPid(); } catch (IOException ignored) {}
                    if (on && !ShizukuSetup.get(ctx).autostart() && !confirm(Tr.t("开机后自动激活 Shizuku：每次开机会临时打开无线调试，用配对过的钥匙启动 Shizuku。"), caller(pid), "shz_autostart")) {
                        resp = status().put("ok", false).put("message", Tr.t("没有允许，自动激活没有打开"));
                        break;
                    }
                    ShizukuSetup.get(ctx).setAutostart(on, pageVisit); resp = status(); break;
                }
                // 更新（Updater）
                case "upd_status": resp = Updater.get(ctx).status(); break;
                case "upd_check": Updater.get(ctx).checkAsync(true); resp = Updater.get(ctx).status(); break;
                case "upd_apply": {
                    String item = req.optString("item"), ver = req.optString("version", "");
                    int pid = 0; try { pid = sock.getPeerCredentials().getPid(); } catch (IOException ignored) {}
                    if ("agy".equals(item) && Updater.get(ctx).switchingNow() && Updater.get(ctx).agyInstalled()) {
                        resp = new JSONObject().put("ok", false).put("message", Tr.t("正在切换 Antigravity 的版本设置，稍后再试"));
                        break;
                    }
                    String chk = ver.trim().isEmpty() ? Updater.get(ctx).latestAgy() : ver;
                    if ("agy".equals(item) && Updater.get(ctx).agyDowngrade(chk)
                        && !ask(Tr.f("把 Antigravity 降级到 {0}", chk), caller(pid), "upd:" + chk, false)) {
                        resp = new JSONObject().put("ok", false).put("message", Tr.t("没有允许，Antigravity 没有降级"));
                        break;
                    }
                    resp = Updater.get(ctx).apply(item, true, "agy".equals(item) && ver.trim().isEmpty() ? chk : ver);
                    break;
                }
                case "upd_set": {
                    // 换安装包方案（28 / 36）：只能 36 的机器切 28 会被拒，原因原样交给界面弹出来
                    String no = req.has("flavor") ? Updater.get(ctx).setFlavor(req.optString("flavor")) : null;
                    int pid = 0; try { pid = sock.getPeerCredentials().getPid(); } catch (IOException ignored) {}
                    Updater.get(ctx).set(req, caller(pid));
                    resp = Updater.get(ctx).status();
                    if (no != null) resp.put("ok", false).put("refused", true).put("message", no);
                    break;
                }
                case "upd_verify": resp = Updater.get(ctx).verifyAsync(req.optBoolean("full", true)); break;
                case "upd_repair": resp = Updater.get(ctx).repair(); break;
                // 通知（Notify）：两个开关 + 跳系统的通知设置
                case "notify_status": resp = Notify.get(ctx).status(); break;
                case "notify_set": Notify.get(ctx).set(req); resp = Notify.get(ctx).status(); break;
                case "notify_settings": {
                    ctx.startActivity(new Intent(android.provider.Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                        .putExtra(android.provider.Settings.EXTRA_APP_PACKAGE, ctx.getPackageName()).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
                    resp = new JSONObject().put("ok", true);
                    break;
                }
                case "island_status": resp = Notify.get(ctx).islandStatus(); break;
                case "island_set": Notify.get(ctx).islandSet(req); resp = Notify.get(ctx).islandStatus(); break;
                case "island_preview": resp = Notify.get(ctx).islandPreview(); break;
                case "island_promo_settings": Notify.get(ctx).openIslandPromoSettings(); resp = new JSONObject().put("ok", true); break;
                case "island_overlay_settings": Notify.get(ctx).openIslandOverlaySettings(); resp = new JSONObject().put("ok", true); break;
                case "share_logs": resp = Share.send(ctx, Share.bundleLogs(ctx), "application/zip"); break;
                case "factory_reset": {
                    // 设置页「恢复初始设置」：这里只请界面弹原生确认框（MainActivity.askFactoryReset），执行要用户在框里点；
                    // 谁发来的请求都一样，脚本发了也只是弹个框。界面不在前台就不弹
                    if (!foreground()) { resp = new JSONObject().put("ok", false).put("message", Tr.t("请先把 Nyavity 切到前台")); break; }
                    ctx.startActivity(MainActivity.internal(ctx, MainActivity.ACTION_FACTORY_RESET).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
                    resp = new JSONObject().put("ok", true).put("asked", true);
                    break;
                }
                case "share_file": {
                    // 查看器、用量月报都走这里：不在固定分享根里的文件走零拷贝单文件只读句柄（支持 >512 MB 大文件）
                    try {
                        java.io.File f = new java.io.File(req.optString("path"));
                        android.net.Uri u = Share.shareUri(ctx, f);
                        java.io.File cf = f.getCanonicalFile();
                        String mime = req.optString("mime", "");
                        resp = Share.send(ctx, cf, u, mime.isEmpty() ? Share.mimeOf(cf) : mime);
                    } catch (Exception e) { resp = new JSONObject().put("ok", false).put("message", e.getMessage()); }
                    break;
                }
                case "apk_install": {
                    // 查看器里点「安装」：只在 cccodroid 前台时受理，还要用户在应用自己的确认框里点头，之后才轮到系统安装确认。
                    // 这条通道 Claude 和脚本也连得上：不这样拦，后台就能拿任意 APK 一遍遍弹系统安装框（11-09 用户定）
                    int pid = 0; try { pid = sock.getPeerCredentials().getPid(); } catch (IOException ignored) {}
                    if (!foreground()) { resp = new JSONObject().put("ok", false).put("message", Tr.t("请先把 Nyavity 切到前台")); break; }
                    File staged = null;
                    try {
                        File f = new File(req.optString("path")).getCanonicalFile();
                        if (!f.isFile() || !f.getName().toLowerCase(java.util.Locale.ROOT).endsWith(".apk")) throw new IOException(Tr.t("不是 .apk 文件"));
                        Share.guard(ctx, f);       // 凭据、私有目录里工作区以外的不碰，和分享同一道
                        staged = Apk.stage(ctx, f);
                        android.content.pm.PackageInfo pi = Apk.archiveInfo(ctx, staged);
                        if (pi == null) throw new IOException(Tr.t("不是有效的安装包"));
                        // 自己的新版本走「设置 → 更新」：那边核签名、记状态，这里装了更新页的状态就对不上
                        if (ctx.getPackageName().equals(pi.packageName)) throw new IOException(Tr.t("Nyavity 自己的新版本请到「设置 → 更新」里装"));
                        String text = Tr.f("安装应用「{0}」\n包名 {1}\n版本 {2}\n\n文件：{3}", Apk.label(ctx, pi, staged), pi.packageName, String.valueOf(pi.versionName), f.getPath());
                        if (!confirm(text, caller(pid), "apk:" + f.getPath())) {
                            resp = new JSONObject().put("ok", false).put("message", Tr.t("没有允许，没有安装"));
                            break;
                        }
                        Apk.install(ctx, staged, "file");      // 写进安装会话后就不再读这份，下面删掉
                        resp = new JSONObject().put("ok", true);
                    } catch (Exception e) { resp = new JSONObject().put("ok", false).put("message", String.valueOf(e.getMessage())); }
                    finally { if (staged != null) staged.delete(); }
                    break;
                }
                case "usb_open": Usb.open(ctx, req, sock); return;   // 自己回复（fd 随回复走）
                // 设备工具（device-mcp.mjs 调）与它的设置页
                case "dev": {
                    // 设备工具也记进特权命令记录：直连套接字的调用不经 Claude 那层权限确认，至少要留痕（10-31 三轮复核）
                    long t0 = System.currentTimeMillis();
                    int pid = 0; try { pid = sock.getPeerCredentials().getPid(); } catch (IOException ignored) {}
                    String who = caller(pid), tool = req.optString("tool");
                    // 读剪贴板：你从别的应用复制的密码、验证码都在里面，每次都要点头
                    JSONObject da = req.optJSONObject("args");
                    if ("clipboard_read".equals(tool) && !ask(Tr.t("设备工具：读取剪贴板"), who, "dev:clipboard_read", false)) {
                        resp = new JSONObject().put("ok", false).put("message", Tr.t("用户没有允许读剪贴板（Nyavity 不在前台时也会直接拒绝）"));
                    // 写剪贴板能把你刚复制的收款地址悄悄换掉；打开能把浏览器弹到钓鱼网址、把号码填进拨号盘。
                    // 直连套接字的调用不经 Claude 那层确认，这里每次都问（11-01 独立审查低-4）
                    } else if ("clipboard_write".equals(tool) && !ask(Tr.t("设备工具：写入剪贴板") + "\n\n" + clip(da == null ? "" : da.optString("text", "")), who, "dev:clipboard_write", false)) {
                        resp = new JSONObject().put("ok", false).put("message", Tr.t("用户没有允许写剪贴板（Nyavity 不在前台时也会直接拒绝）"));
                    } else if ("open".equals(tool) && !ask(Tr.t("设备工具：打开") + "\n\n" + clip(da == null ? "{}" : da.toString(2)), who, openKeyOf(da), false)) {
                        resp = new JSONObject().put("ok", false).put("message", Tr.t("用户没有允许打开（Nyavity 不在前台时也会直接拒绝）"));
                    } else if ("share_file".equals(tool) && !ask(Tr.t("设备工具") + ": share_file\n\n" + clip(da == null ? "" : da.optString("path", "")), who, "dev:share_file", false)) {
                        resp = new JSONObject().put("ok", false).put("message", Tr.t("用户没有允许打开（Nyavity 不在前台时也会直接拒绝）"));
                    // 读屏 / 点按 / 输入 / 截图：每个会话第一次问一次，点了允许，这个会话后面的屏幕操作不再问；
                    // 认不出会话的（终端、脚本直连套接字）每次都问（11-03 审查 M-6）
                    } else if (DeviceTools.screenReady(ctx, tool) && !devSessOk(sessToken(pid), who, tool)) {
                        resp = new JSONObject().put("ok", false).put("message", Tr.t("用户没有允许读屏和点按（Nyavity 不在前台时也会直接拒绝）"));
                    } else resp = DeviceTools.call(ctx, req);
                    audit(t0, who, new JSONObject().put("argv", new JSONArray().put("[" + Tr.t("设备工具") + "] " + tool)), resp.optBoolean("ok", true) ? 0 : 1, System.currentTimeMillis() - t0);
                    break;
                }
                // 终端 / CLI 桥接（xdg-open / termux-open-url / termux-clipboard-get / termux-clipboard-set）：
                // 不受「设备工具」开关限制（那是给 Claude MCP 用的），但同 uid 任意进程都能连套接字，
                // 仍坚持「仅前台 + 原生确认框 + 不允许免问 + 留审计记录」，守住防钓鱼 / 防剪贴板劫持边界。
                case "open_url": {
                    long t0 = System.currentTimeMillis();
                    int pid = 0; try { pid = sock.getPeerCredentials().getPid(); } catch (IOException ignored) {}
                    String who = caller(pid), url = req.optString("url", "").trim();
                    android.net.Uri uri = DeviceTools.safeHttpUri(url);
                    if (uri == null) {
                        resp = new JSONObject().put("ok", false).put("message", Tr.t("url 只收 http / https"));
                    } else if ("https".equalsIgnoreCase(uri.getScheme()) && "accounts.google.com".equalsIgnoreCase(uri.getHost())
                            && uri.getPath() != null && uri.getPath().startsWith("/o/oauth2/")) {
                        resp = foreground() ? DeviceTools.openUrl(ctx, url)
                            : new JSONObject().put("ok", false).put("message", Tr.t("请先把 Nyavity 切到前台"));
                    } else if (!ask(url, who, "cli:open_url", false)) {
                        resp = new JSONObject().put("ok", false).put("message", Tr.t("用户没有允许打开（Nyavity 不在前台时也会直接拒绝）"));
                    } else {
                        resp = DeviceTools.openUrl(ctx, url);
                    }
                    // 审计只记 scheme://host，不落完整 URL（避免 OAuth 设备码 / query token 进日志）
                    String auditTarget = uri == null ? "(invalid)" : uri.getScheme().toLowerCase(java.util.Locale.ROOT) + "://" + uri.getHost();
                    audit(t0, who, new JSONObject().put("argv", new JSONArray().put("[open_url] " + auditTarget)), resp.optBoolean("ok", true) ? 0 : 1, System.currentTimeMillis() - t0);
                    break;
                }
                case "clip_set": {
                    long t0 = System.currentTimeMillis();
                    int pid = 0; try { pid = sock.getPeerCredentials().getPid(); } catch (IOException ignored) {}
                    String who = caller(pid), text = req.optString("text", "");
                    if (text.length() > 200000) {
                        resp = new JSONObject().put("ok", false).put("message", Tr.f("太长了（{0} 字），剪贴板一次最多放 20 万字", text.length()));
                    } else if (!ask(clip(text), who, "cli:clip_set", false)) {
                        resp = new JSONObject().put("ok", false).put("message", Tr.t("用户没有允许写剪贴板（Nyavity 不在前台时也会直接拒绝）"));
                    } else {
                        resp = DeviceTools.clipWrite(ctx, new JSONObject().put("text", text));
                    }
                    // 审计只记字符数，不把剪贴板正文落盘（里边可能是验证码、密钥）
                    audit(t0, who, new JSONObject().put("argv", new JSONArray().put("[clip_set] (" + text.length() + " chars)")), resp.optBoolean("ok", true) ? 0 : 1, System.currentTimeMillis() - t0);
                    break;
                }
                case "clip_get": {
                    long t0 = System.currentTimeMillis();
                    int pid = 0; try { pid = sock.getPeerCredentials().getPid(); } catch (IOException ignored) {}
                    String who = caller(pid);
                    if (!ask(Tr.t("设备工具：读取剪贴板"), who, "cli:clip_get", false)) {
                        resp = new JSONObject().put("ok", false).put("message", Tr.t("用户没有允许读剪贴板（Nyavity 不在前台时也会直接拒绝）"));
                    } else {
                        resp = DeviceTools.clipRead(ctx);
                    }
                    audit(t0, who, new JSONObject().put("argv", new JSONArray().put("[clip_get]")), resp.optBoolean("ok", true) ? 0 : 1, System.currentTimeMillis() - t0);
                    break;
                }
                case "dev_status": resp = DeviceTools.status(ctx); break;
                // 定时任务的条件（充电 / 电量 / 仅 Wi-Fi）：平铺的几项，不受「设备工具」开关管（那是给 Claude 用的）。
                // 以前网关问的这个操作根本不存在，Wi-Fi 一直是「不知道」，仅 Wi-Fi 的任务照跑（#108 09-001）
                case "device_status": {
                    try {
                        JSONObject d = DeviceTools.deviceStatus(ctx), b = d.optJSONObject("battery"), n = d.optJSONObject("network");
                        resp = new JSONObject().put("ok", true);
                        if (b != null) resp.put("charging", b.optBoolean("charging")).put("battery", b.optInt("percent"));
                        if (n != null) resp.put("network", n.optString("type")).put("wifi", "wifi".equals(n.optString("type")) || (n.optBoolean("vpn") && vpnOverWifi(ctx)));
                    } catch (Exception e) { resp = new JSONObject().put("ok", false).put("message", String.valueOf(e.getMessage())); }
                    break;
                }
                case "dev_set": resp = DeviceTools.set(ctx, req); break;
                case "a11y_settings":
                    ctx.startActivity(new Intent(android.provider.Settings.ACTION_ACCESSIBILITY_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
                    resp = new JSONObject().put("ok", true);
                    break;
                default: resp = new JSONObject().put("ok", false).put("message", Tr.t("未知操作 ") + op);
            }
            // 改状态的应用内操作也留痕（10-31 四轮复核：以前只有 exec 进特权命令记录）
            if (op.startsWith("upd_") && !op.equals("upd_status") || op.startsWith("shz_") || op.equals("keepalive") || op.equals("dev_set") || op.equals("noask") || op.equals("apk_install")) {
                int pid = 0; try { pid = sock.getPeerCredentials().getPid(); } catch (IOException ignored) {}
                JSONObject r0 = new JSONObject(req.toString());
                r0.remove("code");    // 配对码不进记录
                audit(System.currentTimeMillis(), caller(pid), new JSONObject().put("argv", new JSONArray().put("[" + op + "] " + r0)), resp.optBoolean("ok", true) ? 0 : 1, 0);
            }
            out.write((resp.toString() + "\n").getBytes(StandardCharsets.UTF_8));
            out.flush();
        } catch (Throwable t) {
            Log.e(TAG, "处理请求出错", t);
        }
    }

    /** 开着 VPN 时活动网络是 VPN 本身：看底下有没有一条连上了的 Wi-Fi（定时任务「仅 Wi-Fi」用） */
    private static boolean vpnOverWifi(Context c) {
        android.net.ConnectivityManager cm = c.getSystemService(android.net.ConnectivityManager.class);
        for (android.net.Network n : cm.getAllNetworks()) {
            android.net.NetworkCapabilities nc = cm.getNetworkCapabilities(n);
            if (nc != null && nc.hasTransport(android.net.NetworkCapabilities.TRANSPORT_WIFI) && !nc.hasTransport(android.net.NetworkCapabilities.TRANSPORT_VPN)
                && nc.hasCapability(android.net.NetworkCapabilities.NET_CAPABILITY_INTERNET)) return true;
        }
        return false;
    }

    // ── 高风险命令要用户点头（审查 v0513b 中-3）──
    // 套接字只认同一个 uid，可工具链里跑的一切（npm 的安装脚本、克隆来的 Makefile、模型跑的命令）都是这个 uid，
    // 环境变量谁都能伪造，分不出是 Claude、用户在终端，还是混进来的脚本；发请求的一方完全控制 argv。
    // 所以只有 PrivRules 逐词认得清的查看类命令直接跑，其余一律弹原生对话框问。
    // 「不再问」只对一字不差的同一条命令生效（不然用户放行一条，混进来的脚本跟着搭车）；同一时间只问一条；
    // 应用不在前台就直接拒绝（后台弹不出来，空等 60 秒还占线程）。问的时候设备工具不许动屏幕（见 DeviceTools.call），
    // 免得自己把「允许」点了。
    private static final java.util.concurrent.ConcurrentHashMap<String, Long> TRUST = new java.util.concurrent.ConcurrentHashMap<>();
    private static final java.util.concurrent.ConcurrentHashMap<String, Object[]> ASKS = new java.util.concurrent.ConcurrentHashMap<>();
    // 「截屏给 Claude」是用户在界面上点的：界面经原生桥（带口令，外面的脚本拿不到）领一个一次性截屏码，
    // 网关直接经套接字把它连同请求递过来（不经命令行和环境变量，别的进程看不到）；码只放行 sh -c "screencap -p"，
    // 25 秒＋延时内最多两次（失败会重试一次）
    private static volatile String shotCode;
    private static volatile long shotUntil;
    private static final java.util.concurrent.atomic.AtomicInteger shotLeft = new java.util.concurrent.atomic.AtomicInteger();

    static String armShot(int delaySec) {
        byte[] b = new byte[16];
        new java.security.SecureRandom().nextBytes(b);
        StringBuilder sb = new StringBuilder();
        for (byte x : b) sb.append(String.format("%02x", x & 0xff));
        shotLeft.set(2);
        shotUntil = monoMs() + (Math.max(0, Math.min(30, delaySec)) + 25) * 1000L;
        return shotCode = sb.toString();
    }

    private static boolean shotArmed(String[] argv, String code) {
        if (!(argv.length == 3 && "-c".equals(argv[1]) && "screencap -p".equals(argv[2]) && ("/system/bin/sh".equals(argv[0]) || "sh".equals(argv[0])))) return false;
        String want = shotCode;
        if (want == null || code == null || !java.security.MessageDigest.isEqual(want.getBytes(), code.getBytes())) return false;
        return monoMs() < shotUntil && shotLeft.getAndDecrement() > 0;
    }

    static boolean asking() { return !ASKS.isEmpty(); }

    // ── 免确认 ──
    // 总开关（设置页，打开时原生对话框给免责说明、用户点头才生效）与「本会话都允许」的会话口令（只在内存里）
    private static final java.util.Set<String> SESS_OK = java.util.Collections.newSetFromMap(new java.util.concurrent.ConcurrentHashMap<>());
    /** 允许过屏幕类设备工具的会话口令（只在内存里） */
    private static final java.util.Set<String> DEV_SESS = java.util.Collections.newSetFromMap(new java.util.concurrent.ConcurrentHashMap<>());
    private static boolean devSessOk(String sess, String who, String tool) {
        if (sess != null && DEV_SESS.contains(sess)) return true;
        if (!ask(Tr.t("设备工具：读屏和点按") + " (" + tool + ")\n\n"
                + (sess != null ? Tr.t("允许后，这个会话后面的读屏、点按、输入、截图不再问。") : Tr.t("认不出是哪个会话发起的，这次允许只管这一次。")),
                who, "dev:screen", false)) return false;
        if (sess != null) { if (DEV_SESS.size() > 64) DEV_SESS.clear(); DEV_SESS.add(sess); }
        return true;
    }
    /** 存在 Consent 里（锁屏签名），不再是谁都能改的 prefs（11-03 审查 H-2） */
    /** 免确认是限时的：同意时存的是到期时刻（和同意一起签名，改不了），到点自动关。旧版存的 "1" 当作已到期 */
    private static final Object NOASK_GATE = new Object();
    static final long NOASK_MAX = 7L * 24 * 3600 * 1000;
    private static volatile long renewalGeneration;
    private static final String RENEWAL_HINT = "expiredNoAskMinutes";
    static String noAskDurationLabel(int minutes) {
        if (minutes % 1440 == 0) return Tr.f("{0} 天", minutes / 1440);
        return Tr.f("{0} 小时", minutes / 60);
    }
    private static SharedPreferences renewalHints() { return ctx.getSharedPreferences("priv", Context.MODE_PRIVATE); }
    private static void clearRenewal() {
        renewalGeneration++;
        renewalHints().edit().remove(RENEWAL_HINT).apply();
    }
    private static int expiredDuration() {
        try {
            int minutes = renewalHints().getInt(RENEWAL_HINT, 0);
            return NoAskDuration.supports(minutes) ? minutes : 0;
        } catch (ClassCastException e) { return 0; }
    }
    static boolean noAsk() { return activeNoAskValue() != null; }
    private static String activeNoAskValue() {
        synchronized (NOASK_GATE) {
            String value = Consent.get(ctx, Consent.NOASK);
            if (value == null) return null;
            long until = NoAskDuration.until(value), now = System.currentTimeMillis();
            int minutes = NoAskDuration.minutes(value);
            if (until <= now || until > now + NOASK_MAX + 60000) {
                boolean expired = until > 0 && until <= now && minutes > 0;
                clearRenewal();
                Consent.revoke(ctx, Consent.NOASK);
                if (expired) renewalHints().edit().putInt(RENEWAL_HINT, minutes).apply();
                Log.w(TAG, "特权命令免确认到期，已关闭");
                return null;
            }
            return value;
        }
    }
    /** 动到本应用、Shizuku / Sui 自己的命令：开了免确认也照样问。规则见 PrivRules.touchesSelf */
    static boolean touchesSelf(String text) { return PrivRules.touchesSelf(text, ctx.getPackageName()); }

    /** 会话口令（32 位十六进制）。不认发起方自己的环境变量：同 uid 的进程都能读到别的会话的口令，再塞进自己的环境冒用（审查 0601 高-1）。
     *  沿父进程往上找到网关（本应用直接拉起、跑 server.mjs 的那个），只认网关的直接子进程身上的 —— 那是这一轮的 claude，
     *  环境是网关给的，会话里跑的命令改不了。终端、别的会话、setsid 脱离出去的进程、不是本应用拉起的网关，都找不到这条链，照常问。
     *  靠两条不变量成立，改动时别破坏（审查 0601b）：① 本应用的直接子进程只有网关（GatewayService.spawnGateway）；
     *  ② CCAPP_PRIV_SESS 只放进 run.mjs 给 claude 的环境，网关的其他直接子进程（终端的 ptyhost、cc-mem…）一律不带。
     *  比如把终端改成 shell 直接挂在网关下面，shell 就能 exec env CCAPP_PRIV_SESS=偷来的口令 重新执行自己，冒充已允许的会话 */
    static boolean isGatewayPeer(int pid) {
        return isGatewayPeerWith(pid, android.os.Process.myPid(), GatewayService::isGatewayPid, Priv::ppid, Priv::proc);
    }

    static boolean isGatewayPeerWith(
            int pid,
            int myPid,
            java.util.function.IntPredicate liveGwCheck,
            java.util.function.IntUnaryOperator ppidFn,
            java.util.function.BiFunction<Integer, String, String> procFn) {
        if (pid <= 0) return false;
        if (liveGwCheck != null && liveGwCheck.test(pid)) return true;
        if (myPid <= 0 || ppidFn == null || procFn == null) return false;
        if (ppidFn.applyAsInt(pid) != myPid) return false;
        String cmd = procFn.apply(pid, "cmdline");
        return cmd != null && cmd.contains("server.mjs");
    }

    static boolean devToolRequiresAsk(String tool) {
        return "clipboard_read".equals(tool)
            || "clipboard_write".equals(tool)
            || "open".equals(tool)
            || "share_file".equals(tool);
    }

    static boolean requiresGatewayPeer(String op) {
        if (op == null) return false;
        switch (op) {
            case "upd_set":
            case "upd_apply":
            case "upd_verify":
            case "upd_repair":
            case "dev_set":
            case "noask":
            case "set_backend":
            case "shz_install":
            case "shz_autostart":
            case "shz_repair":
            case "shz_pair":
            case "shz_adb_keepalive":
            case "shz_split_settings":
            case "island_set":
            case "island_preview":
            case "island_promo_settings":
            case "island_overlay_settings":
            case "open_app_settings":
            case "notify_settings":
            case "a11y_settings":
            case "open_manager":
            case "notify_set":
            case "share_logs":
            case "share_file":
                return true;
            default:
                return false;
        }
    }

    static boolean requiresForegroundOp(String op) {
        if (op == null) return false;
        switch (op) {
            case "upd_set":
            case "dev_set":
            case "set_backend":
            case "share_logs":
            case "share_file":
                return true;
            default:
                return false;
        }
    }

    static String hostOpGateError(String op, boolean gatewayPeer, boolean inForeground) {
        if (requiresGatewayPeer(op) && !gatewayPeer) return "只允许网关发起这项操作";
        if (requiresForegroundOp(op) && !inForeground) return Tr.t("请先把 Nyavity 切到前台");
        return null;
    }

    private static String checkHostOpGate(String op, int pid) {
        boolean needGw = requiresGatewayPeer(op), needFg = requiresForegroundOp(op);
        if (!needGw && !needFg) return null;
        return hostOpGateError(op, !needGw || isGatewayPeer(pid), !needFg || foreground());
    }

    static String sessToken(int pid) { return chainToken(pid, android.os.Process.myPid()); }
    /** me：本应用的进程号（拆出来是为了能在宿主上测） */
    static String chainToken(int pid, int me) {
        return chainTokenWith(pid, me, Priv::ppid, Priv::proc, Priv::witness);
    }

    static String chainTokenWith(
            int pid,
            int me,
            java.util.function.IntUnaryOperator ppidFn,
            java.util.function.BiFunction<Integer, String, String> procFn,
            java.util.function.BiFunction<Integer, Integer, String> witnessFn) {
        int below = 0, cur = pid;
        for (int i = 0; i < 64 && cur > 1; i++) {
            int pp = ppidFn.applyAsInt(cur);
            if (pp <= 0) return null;
            // 网关经引导起时命令行里是 boot.mjs 的原文，原文里也有 "server.mjs"（GatewayService.spawnGateway）；
            // 若 cur 或 below 开了 nodump 读不到 cmdline/environ，回退问网关作证（Wave 3 4.5）
            if (pp == me) {
                if (below <= 0) return null;
                String cmd = procFn.apply(cur, "cmdline");
                if (cmd != null && cmd.contains("server.mjs")) {
                    String tok = envTokenWith(below, procFn);
                    if (tok != null) return tok;
                }
                return witnessFn.apply(cur, below);
            }
            // 0.6.7 起网关和发行版的 claude 不可转储（android/native/nodump.c）：部分内核上 /proc/<pp>/stat 仍可读（ppid(pp)>0），
            // 但 /proc/<pp>/cmdline 与 /environ 返回 EACCES（""）；cmdline 读空时同样触发网关作证（Wave 3 4.5）
            if (pp != 1) {
                String ppCmd = procFn.apply(pp, "cmdline");
                if (ppidFn.applyAsInt(pp) <= 0 || ppCmd == null || ppCmd.isEmpty()) {
                    return witnessFn.apply(pp, cur);
                }
            }
            below = cur; cur = pp;
        }
        return null;
    }

    /** 问网关：anc（看不见的祖先）、top（它下面看得见的那个）是不是它起的某一轮 claude，口令是什么。应答按派生钥匙验签 */
    static String witness(int anc, int top) {
        try {
            byte[] nb = new byte[16];
            new java.security.SecureRandom().nextBytes(nb);
            StringBuilder n = new StringBuilder();
            for (byte x : nb) n.append(String.format("%02x", x));
            java.net.HttpURLConnection c = Env.gateway("/api/priv/witness?n=" + n + "&anc=" + anc + "&top=" + top);
            c.setConnectTimeout(800); c.setReadTimeout(1500);
            try {
                if (c.getResponseCode() != 200) return null;
                java.io.ByteArrayOutputStream bo = new java.io.ByteArrayOutputStream();
                try (java.io.InputStream in = c.getInputStream()) { byte[] b = new byte[1024]; for (int k; bo.size() < 4096 && (k = in.read(b)) > 0; ) bo.write(b, 0, k); }
                JSONObject j = new JSONObject(new String(bo.toByteArray(), StandardCharsets.UTF_8));
                String tok = j.optString("tok", ""), mac = j.optString("mac", "");
                if (!Env.witnessOk(n.toString(), anc, top, tok, mac)) { Log.w(TAG, "网关作证的签名对不上"); return null; }
                return tok.matches("[0-9a-f]{32}") ? tok : null;
            } finally { c.disconnect(); }
        } catch (Exception e) { Log.w(TAG, "问网关作证失败：" + e.getMessage()); return null; }
    }
    /** /proc/<pid>/stat 的父进程号；进程名里可能有空格和括号，从最后一个 ')' 后面数 */
    static int ppid(int pid) {
        String s = proc(pid, "stat");
        int r = s.lastIndexOf(')');
        if (r < 0) return -1;
        try { return Integer.parseInt(s.substring(r + 2).split(" ")[1]); } catch (Exception e) { return -1; }
    }
    private static String envToken(int pid) {
        return envTokenWith(pid, Priv::proc);
    }
    private static String envTokenWith(int pid, java.util.function.BiFunction<Integer, String, String> procFn) {
        String env = procFn.apply(pid, "environ");
        if (env == null || env.isEmpty()) return null;
        for (String kv : env.split("\0")) if (kv.startsWith("CCAPP_PRIV_SESS=")) {
            String v = kv.substring(16);
            return v.matches("[0-9a-f]{32}") ? v : null;
        }
        return null;
    }
    private static String proc(int pid, String f) {
        try { return new String(java.nio.file.Files.readAllBytes(new java.io.File("/proc/" + pid + "/" + f).toPath()), StandardCharsets.UTF_8); }
        catch (Exception e) { return ""; }
    }

    private static boolean trustable(String[] argv, String cwd, JSONObject env) {
        if (env != null || !"/".equals(cwd)) return false;
        // 直接起某个程序（不是 sh -c）：程序本身就是文件，内容随时能换
        if (!(argv.length == 3 && "-c".equals(argv[1]) && ("/system/bin/sh".equals(argv[0]) || "sh".equals(argv[0])))) return false;
        for (int i = 1; i < argv.length; i++) if (argv[i].indexOf('/') >= 0) return false;
        return true;
    }

    static boolean foreground() {
        android.app.ActivityManager.RunningAppProcessInfo i = new android.app.ActivityManager.RunningAppProcessInfo();
        android.app.ActivityManager.getMyMemoryState(i);
        return i.importance <= android.app.ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND;
    }

    /** 弹原生对话框等用户回答；true = 允许 */
    private static boolean ask(String cmd, String who, String key) { return ask(cmd, who, key, true); }

    /** 别的模块要用户点头时用（只给「允许这一次」） */
    static boolean confirm(String text, String who, String key) { return ask(text, who, key, false); }

    private static String openKeyOf(JSONObject da) {
        String k = da == null ? "" : da.optString("kind", "").trim().toLowerCase(java.util.Locale.ROOT);
        return k.isEmpty() ? "dev:open" : "dev:open:" + k;
    }

    /** 将内部确认来路 key 映射到弹窗类型（P3-03：精确区分链接、其他打开动作、分享、读屏与降级，不误报为浏览器或 Shizuku） */
    static String dialogKind(boolean trustable, String key) {
        if (trustable || key == null) return "";
        return !trustable && "noask".equals(key) ? "noask"
            : !trustable && key.startsWith("apk:") ? "apk"
            : !trustable && ("cli:open_url".equals(key) || "dev:open:url".equals(key)) ? "url"
            : !trustable && ("dev:open".equals(key) || key.startsWith("dev:open:")) ? "dev_open"
            : !trustable && ("cli:clip_set".equals(key) || "dev:clipboard_write".equals(key)) ? "clip_set"
            : !trustable && ("cli:clip_get".equals(key) || "dev:clipboard_read".equals(key)) ? "clip_get"
            : !trustable && "dev:share_file".equals(key) ? "share_file"
            : !trustable && "dev:screen".equals(key) ? "screen"
            : !trustable && (key.startsWith("upd:") || key.startsWith("devkit:")) ? "downgrade"
            : "";
    }

    /** trustable = false：只给「允许这一次」。命令里引用了文件（或工作目录不是根）时，信任的是文本不是文件内容，
     *  别人把文件换掉再原样发一遍就搭上车了（10-31 三轮复核） */
    private static boolean ask(String cmd, String who, String key, boolean trustable) { return ask(cmd, who, key, trustable, null); }
    /** sess：发起方带着的会话口令（见 run.mjs privToken）。给了就在确认框里多一个「本会话都允许」 */
    private static boolean ask(String cmd, String who, String key, boolean trustable, String sess) {
        return ask(cmd, who, key, trustable, sess, false);
    }

    private static boolean ask(String cmd, String who, String key, boolean trustable, String sess, boolean canRenew) {
        Long t = trustable ? TRUST.get(key) : null;
        if (t != null && monoMs() < t) return true;
        // 命令整条摆出来（对话框正文能滚动）：截头截尾的话，危险的那段正好藏在省略的中间。太长的不问，直接拒
        if (cmd.length() > 4000) return false;
        String show = cmd;
        String id = Long.toHexString(System.nanoTime()) + Integer.toHexString((int) (Math.random() * 0x7fffffff));
        java.util.concurrent.CountDownLatch done = new java.util.concurrent.CountDownLatch(1);
        int expired;
        long generation;
        synchronized (NOASK_GATE) {
            expired = canRenew && !noAsk() ? expiredDuration() : 0;
            generation = renewalGeneration;
        }
        Object[] slot = { done, Boolean.FALSE, Boolean.FALSE, Boolean.FALSE, expired, generation };
        synchronized (ASKS) {     // 「同一时间只问一条」：查和登记要一起做，不然同时来的两条都会弹
            if (!ASKS.isEmpty() || !foreground()) return false;
            ASKS.put(id, slot);
        }
        try {
            ctx.startActivity(MainActivity.internal(ctx, MainActivity.ACTION_PRIV_OK).putExtra("id", id)
                .putExtra("cmd", show).putExtra("who", who).putExtra("trust", trustable).putExtra("sess", sess != null)
                // 设置页的免责框：按来路认（exec 的 key 是 JSON 数组开头，撞不上），不看正文 —— 正文是命令原文，能伪造成免责说明的样子（审查 0601 高-2）
                // 装 APK（apk_install）及其他非 Shizuku 动作同理按来路认，避免误报为 Shizuku 特权命令或系统浏览器打开
                .putExtra("kind", dialogKind(trustable, key))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            done.await(60, java.util.concurrent.TimeUnit.SECONDS);
        } catch (Exception e) { Log.w(TAG, "问不了用户", e); }
        finally { ASKS.remove(id); MainActivity.dropPriv(id); }
        if (trustable && Boolean.TRUE.equals(slot[2])) {
            if (TRUST.size() > 64) TRUST.clear();
            TRUST.put(key, monoMs() + 10 * 60_000L);
        }
        if (sess != null && Boolean.TRUE.equals(slot[1]) && Boolean.TRUE.equals(slot[3])) {
            if (SESS_OK.size() > 64) SESS_OK.clear();
            SESS_OK.add(sess);
            Log.i(TAG, "这个会话后面的特权命令不再逐条问（" + who + "）");
        }
        return Boolean.TRUE.equals(slot[1]);
    }

    /** 对话框的回答：how 0=拒绝 1=允许这一次 2=允许，这条命令 10 分钟内不再问 3=允许，这个会话后面的都不再问 */
    static int renewalDuration(String id) {
        Object[] slot = ASKS.get(id);
        return slot != null && (long) slot[5] == renewalGeneration ? (int) slot[4] : 0;
    }

    static void renewAndAllow(Activity activity, String id, int minutes, java.util.function.Consumer<Boolean> complete) {
        Object[] slot = ASKS.get(id);
        if (slot == null || renewalDuration(id) == 0 || !NoAskDuration.supports(minutes)) {
            complete.accept(false);
            return;
        }
        long generation = (long) slot[5];
        Consent.grantAfterVerification(activity, Consent.NOASK, NoAskDuration.value(minutes, System.currentTimeMillis()),
            () -> ASKS.get(id) == slot && renewalGeneration == generation
                && ((java.util.concurrent.CountDownLatch) slot[0]).getCount() > 0,
            saved -> {
                if (saved) {
                    synchronized (NOASK_GATE) {
                        if (renewalGeneration == generation) clearRenewal();
                    }
                    answer(id, 1);
                }
                complete.accept(saved);
            });
    }

    static void answer(String id, int how) {
        Object[] slot = id == null ? null : ASKS.get(id);
        if (slot == null) return;
        slot[2] = how == 2;
        slot[3] = how == 3;
        slot[1] = how > 0;
        ((java.util.concurrent.CountDownLatch) slot[0]).countDown();
    }

    /** 弹窗展示命令：仅在严格 3 参数的 sh/-c 形式下缩略为 argv[2]，其余完整拼出 argv 防额外参数隐藏（P1-02） */
    static String execDisplayText(String[] argv, String envStr) {
        boolean simpleSh = argv != null && argv.length == 3
            && ("/system/bin/sh".equals(argv[0]) || "sh".equals(argv[0]))
            && "-c".equals(argv[1]);
        String body = simpleSh ? argv[2] : (argv == null ? "" : String.join(" ", argv));
        return body + (envStr != null ? "\n\n[env] " + envStr : "");
    }
    /** 自保护检查文本：永远覆盖完整 argv 与 env，防止 sh -c "... $1" _ cc.codroid 绕过 touchesSelf/namesSelf（P1-02） */
    static String execCheckText(String[] argv, String envStr) {
        return (argv == null ? "" : String.join(" ", argv)) + (envStr != null ? "\n\n[env] " + envStr : "");
    }

    /** 返回负责转发 stdin 的线程（它在客户端关闭时结束）；没起进程就返回 null */
    private static Thread exec(JSONObject req, InputStream in, OutputStream rawOut, int peerPid) throws Exception {
        DataOutputStream out = new DataOutputStream(rawOut);
        long t0 = System.currentTimeMillis();
        String who = caller(peerPid);
        if (!ready()) {
            audit(t0, who, req, 126, 0);
            String why = suBackend()
                ? Tr.f("Root（su）通道不可用：{0}（设置 → 设备与权限 里可切回 Shizuku）", suDetail())
                : installed() ? (running() ? Tr.t("Shizuku 还没授权给 Nyavity（设置 → Shizuku 里点授权）") : Tr.t("Shizuku 没在运行，先打开 Shizuku 启动服务"))
                : Tr.t("没装 Shizuku（https://shizuku.rikka.app/）");
            frame(out, 4, why.getBytes(StandardCharsets.UTF_8));
            frameExit(out, 126);
            return null;
        }
        JSONArray a = req.getJSONArray("argv");
        String[] argv = new String[a.length()];
        for (int i = 0; i < argv.length; i++) argv[i] = a.getString(i);
        if (argv.length == 0 || argv[0] == null || argv[0].isEmpty()) {
            frame(out, 4, "priv: empty command".getBytes(StandardCharsets.UTF_8));
            frameExit(out, 2);
            return null;
        }
        String[] envp = null;
        JSONObject e = req.optJSONObject("env");
        if (e != null) {
            envp = new String[e.length()];
            java.util.Iterator<String> it = e.keys();
            for (int i = 0; it.hasNext(); i++) { String k = it.next(); envp[i] = k + "=" + e.getString(k); }
        }
        String envStr = e != null ? e.toString() : null;
        String text = execDisplayText(argv, envStr);
        String checkText = execCheckText(argv, envStr);
        boolean risky = PrivRules.risky(argv, envp != null, req.optString("cwd", "/")) && !(envp == null && shotArmed(argv, req.optString("shot", null)))
            || PrivRules.namesSelf(checkText, ctx.getPackageName());   // 免问的 am force-stop 等点了本应用 / Shizuku 的名：也要问（审查 0601c + P1-02）
        // 免确认：设置里打开了总开关，或这个会话已经点过「本会话都允许」。动到本应用自己、Shizuku / Sui 的命令照样问
        String sess = risky && ("agy".equals(who) || "claude".equals(who)) ? sessToken(peerPid) : null;
        boolean self = risky && touchesSelf(checkText);
        String pass = !risky || self ? null : noAsk() ? "免确认" : sess != null && SESS_OK.contains(sess) ? "本会话已允许" : null;
        if (pass != null) who = who + "·" + pass;
        else if (risky && !ask(text, who, a + "\0" + req.optString("cwd", "/") + "\0" + e, trustable(argv, req.optString("cwd", "/"), e), self ? null : sess, !self)) {
            audit(t0, who, req, 126, 0);
            frame(out, 4, Tr.t("特权命令未获允许（应用需在前台且无其他待确认项）。如需后台免确认，可在下次弹窗勾选「本会话都允许」，或在「设置 → 设备与权限」开启限时免确认。").getBytes(StandardCharsets.UTF_8));
            frameExit(out, 126);
            return null;
        }
        String dir = req.optString("cwd", "/");
        java.lang.Process p;
        try { p = newProcess(argv, envp, dir); }
        catch (Throwable t) { audit(t0, who, req, 127, 0); frame(out, 4, (Tr.t("起进程失败：") + t).getBytes(StandardCharsets.UTF_8)); frameExit(out, 127); return null; }

        Thread o1 = pump(p.getInputStream(), out, 1, p);
        Thread o2 = pump(p.getErrorStream(), out, 2, p);
        // 客户端 → 进程 stdin。零长帧是客户端的 stdin 到头了：只关进程的 stdin，命令照常跑完（sleep、安装这类不读 stdin 的不受影响）；
        // 套接字断了（客户端被杀、会话停了）才算取消：命令还在跑就停掉它。以前断开也只关 stdin，特权命令在后台接着跑（审查 v0.5.20 09-010）
        Thread inT = new Thread(() -> {
            DataInputStream din = new DataInputStream(in);
            OutputStream pin = p.getOutputStream();
            boolean open = true;
            try {
                while (true) {
                    int type = din.read();
                    if (type < 0) break;
                    int len = din.readInt();
                    if (len == 0) { if (open) { open = false; try { pin.close(); } catch (IOException ignored) {} } continue; }
                    if (len < 0 || len > (1 << 24)) break;     // 负数或离谱的长度别去 new（审查 10-30 第九份 安卓低13）
                    byte[] b = new byte[len];
                    din.readFully(b);
                    // 进程自己先关了 stdin：写不进去不等于客户端走了，后面的帧照读、丢掉
                    if (type == 0 && open) try { pin.write(b); pin.flush(); } catch (IOException we) { open = false; }
                }
            } catch (IOException ignored) {
            } finally {
                if (open) try { pin.close(); } catch (IOException ignored) {}
                stopIfAlive(p, "客户端断开");
            }
        }, "priv-stdin");
        inT.setDaemon(true);
        inT.start();
        int rc = p.waitFor();
        // 子进程已退出但孙进程继承管道时不无限阻塞 frameExit（最多等 2 秒收尾）
        o1.join(2000); o2.join(2000);
        try { p.getInputStream().close(); } catch (IOException ignored) {}
        try { p.getErrorStream().close(); } catch (IOException ignored) {}
        audit(t0, who, req, rc, System.currentTimeMillis() - t0);
        frameExit(out, rc);
        return inT;
    }

    // ── 审计：每条经 priv 执行的命令记一行 JSON（何时、谁发起、命令、退出码、用时），设置页可查 ──
    // 只在本应用私有目录；超过 1 MB 轮转成 .1（只留一份旧的）。命令截到 600 字符
    static final String AUDIT = "home/priv-audit.jsonl";
    private static final int AUDIT_MAX = 1 << 20;

    /** 发起方：看连上来的那个进程（priv.mjs）继承的环境变量，再看它的父进程是不是 cc-mem */
    /** 确认框里摆出来的内容：太长就留头尾（对话框超过 4000 字直接拒） */
    private static String clip(String x) {
        return x.length() <= 3000 ? x : x.substring(0, 1500) + "\n…（" + Tr.f("共 {0} 字", x.length()) + "）…\n" + x.substring(x.length() - 1500);
    }

    private static String caller(int pid) {
        if (pid <= 0) return "?";
        try {
            byte[] env = java.nio.file.Files.readAllBytes(new java.io.File("/proc/" + pid + "/environ").toPath());
            String e = "\0" + new String(env, StandardCharsets.UTF_8) + "\0";
            String parent = "";
            try {
                String st = new String(java.nio.file.Files.readAllBytes(new java.io.File("/proc/" + pid + "/stat").toPath()), StandardCharsets.UTF_8);
                String ppid = st.substring(st.lastIndexOf(')') + 2).split(" ")[1];
                parent = new String(java.nio.file.Files.readAllBytes(new java.io.File("/proc/" + ppid + "/cmdline").toPath()), StandardCharsets.UTF_8);
            } catch (Exception ignored) {}
            if (parent.contains("cc-mem")) return "cc-mem";
            if (e.contains("\0CCAPP_RUN=1\0")) return "agy";
            if (e.contains("\0CCAPP_TERMINAL=1\0")) return "terminal";
            if (e.contains("\0CCAPP_PORT=")) return "gateway";
        } catch (Exception ignored) {}
        return "other";
    }

    private static synchronized void audit(long t0, String who, JSONObject req, int rc, long ms) {
        try {
            JSONArray a = req.optJSONArray("argv");
            StringBuilder cmd = new StringBuilder();
            if (a != null) {
                // priv '命令' 到这里是 [/system/bin/sh, -c, 命令]：只记命令本身
                if (a.length() == 3 && "/system/bin/sh".equals(a.optString(0)) && "-c".equals(a.optString(1))) cmd.append(a.optString(2));
                else for (int i = 0; i < a.length(); i++) { if (i > 0) cmd.append(' '); cmd.append(a.optString(i)); }
            }
            String c = cmd.length() > 600 ? cmd.substring(0, 600) + "…" : cmd.toString();
            JSONObject o = new JSONObject().put("t", t0).put("by", who).put("cmd", c).put("rc", rc).put("ms", ms);
            java.io.File f = new java.io.File(ctx.getFilesDir(), AUDIT);
            f.getParentFile().mkdirs();
            if (f.length() > AUDIT_MAX) f.renameTo(new java.io.File(f.getPath() + ".1"));
            try (java.io.FileOutputStream w = new java.io.FileOutputStream(f, true)) { w.write((o + "\n").getBytes(StandardCharsets.UTF_8)); }
        } catch (Exception e) { Log.w(TAG, "审计日志没写成", e); }
    }

    /** 把客户端还在发的东西读干净，直到它关闭（最多等 5 秒） */
    private static void drain(LocalSocket sock, InputStream in) {
        try {
            sock.setSoTimeout(5000);
            byte[] b = new byte[4096];
            while (in.read(b) >= 0) { }
        } catch (IOException ignored) {}
    }

    private static Thread pump(InputStream src, DataOutputStream out, int type, java.lang.Process p) {
        Thread t = new Thread(() -> {
            byte[] buf = new byte[16384];
            int n;
            try {
                while (true) {
                    try { if ((n = src.read(buf)) <= 0) return; } catch (IOException e) { return; }
                    // 输出送不回去 = 客户端已经走了：同上，停掉还在跑的命令
                    try { synchronized (out) { out.writeByte(type); out.writeInt(n); out.write(buf, 0, n); out.flush(); } }
                    catch (IOException e) { stopIfAlive(p, "输出送不回客户端"); return; }
                }
            } finally {
                try { src.close(); } catch (IOException ignored) {}
            }
        }, "priv-out" + type);
        t.start();
        return t;
    }

    private static void stopIfAlive(java.lang.Process p, String why) {
        try { if (processAlive(p)) { Log.w(TAG, "特权命令还在跑，" + why + "，停掉"); p.destroy(); } } catch (Throwable ignored) {}
    }

    private static void frame(DataOutputStream out, int type, byte[] b) throws IOException {
        synchronized (out) { out.writeByte(type); out.writeInt(b.length); out.write(b); out.flush(); }
    }
    private static void frameExit(DataOutputStream out, int rc) throws IOException {
        synchronized (out) { out.writeByte(3); out.writeInt(4); out.writeInt(rc); out.flush(); }
    }

    private static String readLine(InputStream in) throws IOException {
        ByteArrayOutputStream b = new ByteArrayOutputStream();
        for (int c; (c = in.read()) >= 0 && c != '\n'; ) {
            if (b.size() >= (4 << 20)) throw new IOException("line too long");   // 一行不给无限长（审查 低13）
            b.write(c);
        }
        return b.toString("UTF-8");
    }
    private static byte[] readAll(InputStream in) throws IOException {
        ByteArrayOutputStream b = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        for (int n; (n = in.read(buf)) > 0; ) b.write(buf, 0, n);
        return b.toByteArray();
    }
}
