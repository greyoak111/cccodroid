package ag.nyavity;

import android.content.Context;
import java.io.File;
import java.util.Map;

/** 目录布局与子进程环境。前缀固定为 /data/data/ag.nyavity/files/usr —— devkit 按它等长改写过。 */
final class Env {
    static final int PORT = 8791;
    /** 界面和 App 访问网关用的地址。不用 127.0.0.1：Cookie 不按端口隔离，种在 127.0.0.1 上会被同机别的应用
     *  在任意端口收走（GHSA-hwmm 第 1 项）。网关两个地址都听，终端里的工具照旧走 127.0.0.1 + 令牌头。见 gateway/gw/access.mjs 的 UI_HOST。
     *  个别设备上 127.0.0.2 根本连不通（11-14 一加 PGP110 / Android 17：发往它的 SYN 被静默丢掉，只剩 127.0.0.1 能通）：
     *  核不了身份 → 每 40 秒杀一次网关 → 界面永远「等待网关」。类加载时自连探测一次（checkHost），不通就回退 127.0.0.1；
     *  代价是回退设备上会话 Cookie 落在 127.0.0.1，内置浏览器访问本机 127.0.0.1 别的端口时会带上它（11-14 交接 2.6 明示的安全代价） */
    static volatile String HOST = HostProbe.detect();

    /** 独立嵌套类探测 127.0.0.2：
     *  1) 放后台线程执行，避免 Env 在主线程 <clinit> 时同步 Socket.connect 触发 NetworkOnMainThreadException 静默降级为 127.0.0.1；
     *  2) 放在独立类里且不引用 Env，避免后台线程在 Env.<clinit> 持有类初始化锁期间回调 Env 静态方法/lambda 造成类加载死锁。 */
    static final class HostProbe {
        static boolean probe(String host, int timeoutMs) throws java.io.IOException {
            try (java.net.ServerSocket ss = new java.net.ServerSocket()) {
                ss.setReuseAddress(false);
                ss.bind(new java.net.InetSocketAddress(host, 0));
                try (java.net.Socket s = new java.net.Socket(java.net.Proxy.NO_PROXY)) {
                    s.connect(new java.net.InetSocketAddress(host, ss.getLocalPort()), timeoutMs);
                    return true;
                }
            }
        }

        static String detect() {
            final boolean[] ok = { false };
            final Exception[] err = { null };
            Thread t = new Thread(() -> {
                try { ok[0] = probe("127.0.0.2", 300); }
                catch (Exception e) { err[0] = e; }
            }, "env-host-check");
            t.setDaemon(true);
            t.start();
            try { t.join(450); } catch (InterruptedException ie) { Thread.currentThread().interrupt(); }
            if (ok[0]) return "127.0.0.2";
            try {
                android.util.Log.w("Nyavity", "127.0.0.2 在本机连不通，界面地址回退 127.0.0.1："
                    + (err[0] != null ? err[0] : "probe timeout"));
            } catch (RuntimeException ignored) {}
            return "127.0.0.1";
        }
    }

    static boolean probeLoopback(String host, int timeoutMs) throws java.io.IOException {
        return HostProbe.probe(host, timeoutMs);
    }

    /** 网关访问令牌（server.mjs 首次启动时生成，0600，存在应用私有目录）。见 server.mjs「访问控制」 */
    private static volatile File tokenFile = new File("/data/data/ag.nyavity/files/home/.gateway-token");

    /** 这次拉起网关时现造的随机数（GatewayService.spawnGateway 经 stdin 交给网关，不落盘）。
     *  证明身份、静态资源签名、Cookie 用「令牌 + 它」派生的钥匙：令牌同 uid 读得到，另起的冒牌网关有令牌也算不出这个（反破甲 11-03，
     *  见 gateway/gw/access.mjs 的 SPAWN） */
    static volatile String spawnKey = "";
    static String key() {
        String t = token(), k = spawnKey;
        // 手里没有随机数（应用进程重来过）就谁也不认：退回令牌的话，能对上的只可能是拿到令牌的冒牌货（DeepSeek 复核必修 1）。
        // 真网关这时证明不了自己，GatewayService 的 squatted() 把它杀掉、带新随机数重起
        if (t.isEmpty() || k.isEmpty()) return "";
        try { return hmac(t, "spawn:" + k); } catch (Exception e) { return ""; }
    }

    static String token() {
        try { return new String(java.nio.file.Files.readAllBytes(tokenFile.toPath()), "UTF-8").trim(); }
        catch (Exception e) { return ""; }
    }

    /** 校验工具包 / 模块清单声明的包名是否可与本应用配对（允许同为 10 字符等长包名，如 cc.codroid → ag.nyavity）。 */
    static boolean compatibleDevkitTarget(String pkg, String target) {
        if (pkg == null || target == null || pkg.isEmpty() || target.isEmpty()) return false;
        if (pkg.equals(target)) return true;
        if (!target.matches("[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*)+")) return false;
        return pkg.getBytes(java.nio.charset.StandardCharsets.UTF_8).length == target.getBytes(java.nio.charset.StandardCharsets.UTF_8).length;
    }

    static String readPinTarget(Context c) {
        try (java.io.InputStream in = c.getAssets().open("devkit-pin.json")) {
            byte[] buf = new byte[4096]; int n = in.read(buf);
            if (n > 0) return new org.json.JSONObject(new String(buf, 0, n, "UTF-8")).optString("target", "");
        } catch (Throwable ignored) {}
        return "";
    }

    /** 连本机回环网关一律直连（Proxy.NO_PROXY）：系统默认 nonProxyHosts 通常只豁免 127.0.0.1 / localhost，
     *  不含 127.0.0.2；设备配过 HTTP 代理或断网残留失效代理时，发往 127.0.0.2 的 /__proof 会被送去代理反复超时，
     *  把启动页拖成几分钟「等待网关…」（known-issues #8） */
    private static java.net.HttpURLConnection openLoopback(String url) throws java.io.IOException {
        return (java.net.HttpURLConnection) new java.net.URL(url).openConnection(java.net.Proxy.NO_PROXY);
    }

    /** 连本机网关：先核身份，再带上令牌头。网关没起来、没生成令牌、或端口上不是它时抛 IOException，调用方照"没就绪"处理即可 */
    static java.net.HttpURLConnection gateway(String path) throws java.io.IOException { return gateway("GET", path, null); }

    /** 同上，指定方法；body 是之后要写出去的请求体（没有给 null），签名里带它的 sha256，调用方照旧自己 setDoOutput 再写 */
    static java.net.HttpURLConnection gateway(String method, String path, byte[] body) throws java.io.IOException {
        String b = proveBoot(false);
        if (b == null || b.isEmpty()) throw new java.io.IOException(HOST + ":" + PORT + " 上不是 Nyavity 的网关（还没起来，或被别的应用占了）");
        java.net.HttpURLConnection c = openLoopback("http://" + HOST + ":" + PORT + path);
        c.setInstanceFollowRedirects(false);     // 自定义头会跟着重定向转发出去（审查 10-29 第六份 低5）
        c.setRequestMethod(method);
        // 不发令牌原文，按次签名（GHSA-hwmm 附录 B）：核身份到真正发请求之间网关要是换了人，对方拿到的签名只对这一个请求有效、只能用一次。
        // 签进去的还有核到的启动号、监听地址、方法、请求体哈希：截走的签名到了重启后的网关不认，转发时改方法改体也不认（协议见 gateway/gw/access.mjs 的 sigOk）
        try {
            byte[] nb = new byte[16];
            new java.security.SecureRandom().nextBytes(nb);
            String ts = String.valueOf(System.currentTimeMillis()), n = hex(nb);
            String bh = hex(java.security.MessageDigest.getInstance("SHA-256").digest(body == null ? new byte[0] : body));
            c.setRequestProperty("X-CC-Body", bh);
            c.setRequestProperty("X-CC-Sig", ts + "." + n + "." + hmac(token(), "sig2:" + b + ":" + HOST + ":" + method + ":" + ts + ":" + n + ":" + bh + ":" + path));
        } catch (Exception e) { throw new java.io.IOException(e); }
        return c;
    }

    // ── 核身份（审查 S1）：端口全机共享，交出令牌之前先确认对面是真网关。协议见 gateway/gw/access.mjs 的 proof ──
    private static final Object BOOT_LOCK = new Object();
    private static final Object PROOF_FLIGHT_LOCK = new Object();
    private static final class ProofFlight {
        final long epoch;
        final String keySnap;
        boolean done;
        String result;
        ProofFlight(long epoch, String keySnap) { this.epoch = epoch; this.keySnap = keySnap; }
    }
    private static ProofFlight proofFlight;
    private static long bootEpoch;
    private static volatile long provedAt;
    private static volatile String boot = "";
    /** 网关换了一个（启动号变了）时回调，参数是这次的 Cookie 值；MainActivity 拿去种进 WebView */
    static volatile java.util.function.Consumer<String> onBoot;

    /** 忘掉上次核到的启动号：下一次核身份一定回调 onBoot（界面刚接上 onBoot 时用，不然后台服务先核过了，Cookie 就种不上） */
    static void resetBoot() {
        synchronized (BOOT_LOCK) { boot = ""; provedAt = 0; bootEpoch++; }
        synchronized (PROOF_FLIGHT_LOCK) { proofFlight = null; }
    }

    /** 网关作证应答的签名（gateway/gw/access.mjs witnessMac）：按启动随机数派生的钥匙、核到的启动号、监听地址 */
    static boolean witnessOk(String n, int anc, int top, String tok, String mac) {
        String k = key(), b;
        synchronized (BOOT_LOCK) { b = boot; }
        if (k.isEmpty() || b.isEmpty() || mac == null) return false;
        try {
            String want = hmac(k, "witness:" + n + ":" + b + ":" + HOST + ":" + anc + ":" + top + ":" + tok);
            return java.security.MessageDigest.isEqual(want.getBytes(), mac.getBytes());
        } catch (Exception e) { return false; }
    }

    static boolean proveGateway() { return proveGateway(false); }

    /** force：不吃 3 秒缓存。界面的 /api 请求前要用这一版（0.6.10 审计 199-1-04）：
     *  页面加载完以后网关被杀、端口被别的应用占住的空档里，3 秒缓存正好能放过冒牌的一两个请求 ——
     *  里面可能就是用户刚敲的话。多跑一趟本机请求（几毫秒），换来每个 /api 都当场核一次。
     *  并发 /api/* 同毫秒撞进来时复用同一代次的在途实时 /__proof（独立 Flight 对象 + 单调钟总截止时间），
     *  避免跨 flight 串结果、resetBoot() 漏种 Cookie 或旧钥匙回写污染新网关。 */
    static boolean proveGateway(boolean force) {
        return proveBoot(force) != null;
    }

    static boolean proofCacheFresh(boolean force, String boot, long provedAt, long now) {
        return !force && boot != null && !boot.isEmpty() && provedAt > 0 && now >= provedAt && now - provedAt < 3000;
    }

    /** 核身份并返回本次核到的启动号（原子快照，防 resetBoot 与并发写 provedAt/boot 撕裂导致签名带空 boot 吃 403） */
    private static String proveBoot(boolean force) {
        long curEpoch;
        synchronized (BOOT_LOCK) {
            curEpoch = bootEpoch;
            if (proofCacheFresh(force, boot, provedAt, android.os.SystemClock.elapsedRealtime())) return boot;    // 刚核过：别每个请求都多跑一趟
        }
        String keySnap = key();
        if (keySnap.isEmpty()) return null;
        final ProofFlight flight;
        final boolean leader;
        synchronized (PROOF_FLIGHT_LOCK) {
            if (proofFlight != null && proofFlight.epoch == curEpoch && keySnap.equals(proofFlight.keySnap)) {
                flight = proofFlight;
                leader = false;
            } else {
                flight = new ProofFlight(curEpoch, keySnap);
                proofFlight = flight;
                leader = true;
            }
        }
        if (!leader) {
            long deadline = System.nanoTime() + 4500_000_000L;
            synchronized (flight) {
                while (!flight.done) {
                    long remMs = (deadline - System.nanoTime()) / 1_000_000L;
                    if (remMs <= 0) return null;
                    try { flight.wait(remMs); }
                    catch (InterruptedException ie) { Thread.currentThread().interrupt(); return null; }
                }
                return flight.result;
            }
        }
        String res = null;
        try {
            res = proveBootOnce(flight.epoch, flight.keySnap);
            return res;
        } finally {
            synchronized (PROOF_FLIGHT_LOCK) {
                if (proofFlight == flight) proofFlight = null;
            }
            synchronized (flight) {
                flight.result = res;
                flight.done = true;
                flight.notifyAll();
            }
        }
    }

    private static String proveBootOnce(long epoch, String t) {
        if (t.isEmpty()) return null;
        try {
            byte[] nb = new byte[16];
            new java.security.SecureRandom().nextBytes(nb);
            String n = hex(nb);
            java.net.HttpURLConnection c = openLoopback("http://" + HOST + ":" + PORT + "/__proof?n=" + n);
            // 读超时放宽到 3500ms：并发下载/解包组件时安卓闪存瞬时 IO 抖动可超 1.5s，避免界面误吃 502
            c.setConnectTimeout(1000); c.setReadTimeout(3500); c.setInstanceFollowRedirects(false); c.setUseCaches(false);
            try {
                if (c.getResponseCode() != 200) return null;
                byte[] buf = new byte[256];
                int len = 0;
                try (java.io.InputStream in = c.getInputStream()) {
                    for (int k; len < buf.length && (k = in.read(buf, len, buf.length - len)) > 0; ) len += k;
                }
                String[] p = new String(buf, 0, len, java.nio.charset.StandardCharsets.UTF_8).trim().split(" ");
                if (p.length != 2 || !p[0].matches("[0-9a-f]{32}")) return null;
                String want = hmac(t, "proof:" + n + ":" + p[0] + ":" + HOST);   // 绑监听地址：冒牌的转发到 127.0.0.1 上的真网关，算出来的对不上
                if (!java.security.MessageDigest.isEqual(want.getBytes(), p[1].getBytes())) return null;
                String cookieVal = null;
                synchronized (BOOT_LOCK) {
                    if (epoch != bootEpoch || !t.equals(key())) return null;
                    if (!p[0].equals(boot)) {
                        boot = p[0];
                        cookieVal = hmac(t, "cookie:" + boot);
                    }
                    provedAt = android.os.SystemClock.elapsedRealtime();
                }
                if (cookieVal != null) invokeOnBoot(onBoot, cookieVal);
                return p[0];
            } finally { c.disconnect(); }
        } catch (Exception e) { return null; }
    }

    /** 独立隔离 onBoot 回调异常：写 WebView Cookie 失败绝不能打翻已通过的网关身份证明，
     *  否则 proveBootOnce 返回 null 会让 loadUi 误判 UI_WAIT、命中刚写下的 3 秒 provedAt 缓存并在几十毫秒内耗尽重载额度。 */
    static void invokeOnBoot(java.util.function.Consumer<String> cb, String cookieVal) {
        if (cb == null || cookieVal == null) return;
        try { cb.accept(cookieVal); }
        catch (Throwable ce) {
            try { android.util.Log.e("Nyavity", "onBoot 写 Cookie 异常（不阻塞证明）", ce); }
            catch (Throwable ignored) {}
        }
    }

    /** 代 WebView 取界面的页面与静态资源（审查 10-29 第六份 中3）。端口全机共享，网关崩溃到重拉的空档里别的应用能占住它；
     *  它给的页面和脚本跟界面同源，能读到桥口令、能调 /api。所以这里带随机数去取，网关用令牌对「随机数 + 请求行 + 内容哈希」
     *  回一个 HMAC（gateway/gw/access.mjs 的 staticMac），对不上就整个不交给 WebView。pq 是路径加查询串，原样发出去 */
    static android.webkit.WebResourceResponse fetchStatic(String pq) {
        String t = key();
        if (t.isEmpty()) return null;
        pq = pq.replaceAll("([?&])k=[0-9a-f]{32}&?", "$1").replaceAll("[?&]$", "");   // 桥口令一律不往外发（审查 M-3）
        try {
            byte[] nb = new byte[16];
            new java.security.SecureRandom().nextBytes(nb);
            String n = hex(nb);
            java.net.HttpURLConnection c = openLoopback("http://" + HOST + ":" + PORT + pq);
            c.setConnectTimeout(1000); c.setReadTimeout(5000); c.setInstanceFollowRedirects(false); c.setUseCaches(false);
            c.setRequestProperty("X-CC-Nonce", n);
            c.setRequestProperty("Accept-Encoding", "identity");
            try {
                int code = c.getResponseCode();
                if (code == 404 || code == 403 || code == 304 || code == 204) {
                    java.util.Map<String, String> h = new java.util.HashMap<>();
                    h.put("Cache-Control", "no-store");
                    String reason = code == 404 ? "Not Found" : code == 403 ? "Forbidden" : code == 304 ? "Not Modified" : "No Content";
                    return new android.webkit.WebResourceResponse("text/plain", "utf-8", code, reason, h, new java.io.ByteArrayInputStream(new byte[0]));
                }
                if (code != 200) {
                    try { android.util.Log.w("Nyavity", "fetchStatic " + pq.replaceAll("[?#].*", "") + " HTTP " + code); } catch (Throwable ignored) {}
                    return null;
                }
                java.io.ByteArrayOutputStream bo = new java.io.ByteArrayOutputStream();
                try (java.io.InputStream in = c.getInputStream()) {
                    byte[] buf = new byte[1 << 16];
                    for (int k; (k = in.read(buf)) > 0; ) { bo.write(buf, 0, k); if (bo.size() > (16 << 20)) return null; }
                }
                byte[] body = bo.toByteArray();
                String got = c.getHeaderField("X-CC-Mac");
                String want = hmac(t, "static:" + n + ":" + HOST + ":" + pq + ":" + hex(java.security.MessageDigest.getInstance("SHA-256").digest(body)));
                if (got == null || !java.security.MessageDigest.isEqual(want.getBytes(), got.getBytes())) {
                    android.util.Log.e("Nyavity", "界面资源 " + pq.replaceAll("[?#].*", "") + " 不是本应用网关给的（没有或对不上 X-CC-Mac），不交给界面");
                    return null;
                }
                String ct = c.getContentType(), mime = "application/octet-stream", enc = null;
                if (ct != null) {
                    String[] p = ct.split(";");
                    mime = p[0].trim();
                    for (int i = 1; i < p.length; i++) { String q = p[i].trim(); if (q.toLowerCase(java.util.Locale.ROOT).startsWith("charset=")) enc = q.substring(8); }
                }
                java.util.Map<String, String> h = new java.util.HashMap<>();
                for (String k : new String[]{"Content-Security-Policy", "X-Content-Type-Options", "Referrer-Policy", "Cache-Control"}) {
                    String v = c.getHeaderField(k);
                    if (v != null) h.put(k, v);
                }
                return new android.webkit.WebResourceResponse(mime, enc, 200, "OK", h, new java.io.ByteArrayInputStream(body));
            } finally { c.disconnect(); }
        } catch (Exception e) {
            try { android.util.Log.w("Nyavity", "fetchStatic 失败 " + pq.replaceAll("[?#].*", "") + ": " + e); } catch (Throwable ignored) {}
            return null;
        }
    }

    /** 端口上有没有人在听（不发任何东西）。网关两个回环地址都听（server.mjs：主服务 127.0.0.1、界面 HOST=127.0.0.2），
     *  只探 HOST 就漏掉 127.0.0.1 被别的应用占住的情况：supervise 当成「没被占」，反复拉起网关、网关反复退出
     *  （0.6.10 审计 199-1-03）。 */
    static boolean portBusy() {
        return listening(HOST) || listening("127.0.0.1");
    }

    private static boolean listening(String host) {
        try (java.net.Socket s = new java.net.Socket(java.net.Proxy.NO_PROXY)) {
            s.connect(new java.net.InetSocketAddress(host, PORT), 500);
            return true;
        } catch (java.io.IOException e) { return false; }
    }

    private static String hmac(String key, String msg) throws Exception {
        javax.crypto.Mac m = javax.crypto.Mac.getInstance("HmacSHA256");
        m.init(new javax.crypto.spec.SecretKeySpec(key.getBytes(java.nio.charset.StandardCharsets.UTF_8), "HmacSHA256"));
        return hex(m.doFinal(msg.getBytes(java.nio.charset.StandardCharsets.UTF_8)));
    }
    private static String hex(byte[] b) {
        StringBuilder sb = new StringBuilder();
        for (byte x : b) sb.append(String.format("%02x", x & 0xff));
        return sb.toString();
    }

    /** 原生桥（CCApp）的口令：每次进程启动随机生成，只经首页地址交给界面主框架。
     *  addJavascriptInterface 会注入到 WebView 里的每一个 frame（包括 HTML 预览的 iframe），而且分不出是谁在调；
     *  有副作用的方法都要带这个口令，预览页拿不到它（不同源，读不到主框架的地址和 sessionStorage）。10-25 安全审计 H-2 */
    static final String BRIDGE_KEY;
    static {
        byte[] b = new byte[16];
        new java.security.SecureRandom().nextBytes(b);
        StringBuilder sb = new StringBuilder();
        for (byte x : b) sb.append(String.format("%02x", x & 0xff));
        BRIDGE_KEY = sb.toString();
    }
    static boolean bridgeOk(String k) {
        return k != null && java.security.MessageDigest.isEqual(k.getBytes(), BRIDGE_KEY.getBytes());
    }

    /** WebView 首次加载的地址：#k= 把原生桥口令交给界面。放在 # 后面：只留在 WebView 里，不进请求行，
     *  端口被别人抢占时发过去的请求里也没有它（11-03 审查 M-3）。Cookie 由 MainActivity 在核过身份后直接种（onBoot），地址里不再带令牌 */
    static String uiUrl() {
        return "http://" + HOST + ":" + PORT + "/#k=" + BRIDGE_KEY;
    }

    final File files, usr, home, app, log;
    /** 「经加载器」执行方式：数据目录里的程序一律经 /system/bin/linker64（bionic）或 APK 里的 glibc ld.so 起 */
    final boolean loader;
    /** APK 原生库目录（libldlinux.so 在这里；targetSdk 36 只能 exec 这里的文件） */
    final String nativeLib;
    final String pkg;
    final String pinTarget;
    final String appVersion;
    final int targetSdk;
    static final String LINKER = "/system/bin/linker64";

    Env(Context c) {
        files = c.getFilesDir();
        nativeLib = c.getApplicationInfo().nativeLibraryDir;
        pkg = c.getPackageName();
        pinTarget = readPinTarget(c);
        String ver = "";
        try { ver = c.getPackageManager().getPackageInfo(pkg, 0).versionName; } catch (Exception ignored) {}
        appVersion = ver == null ? "" : ver;
        targetSdk = c.getApplicationInfo().targetSdkVersion;
        usr = new File(files, "usr");
        home = new File(files, "home");
        app = new File(files, "app");
        log = new File(home, "gateway.log");
        tokenFile = new File(home, ".gateway-token");
        loader = useLoader(c) && (mustLoader(c) || ldsoMatches());   // 放最后：ldsoMatches 要用到 usr
    }

    /**
     * 执行方式。files/.exec-mode 里写 direct / loader，没有就按 targetSdk 定：≥ 29 的包不能直接 exec 数据目录里的文件，只能经加载器。
     * targetSdk ≥ 29 时写了 direct 也不认（那样什么都起不来）。改了要重启网关才生效
     */
    static boolean mustLoader(Context c) { return c.getApplicationInfo().targetSdkVersion >= 29; }
    static String execPref(Context c) {
        try { return new String(java.nio.file.Files.readAllBytes(new File(c.getFilesDir(), ".exec-mode").toPath()), "UTF-8").trim(); }
        catch (Exception e) { return ""; }
    }
    static boolean useLoader(Context c) { return mustLoader(c) || "loader".equals(execPref(c)); }

    /**
     * APK 里的 ld.so 和工具包里现装的是不是同一份。glibc 要求 ld.so 与 libc.so.6 出自同一次构建：
     * APK 先升级、工具包还没跟上时两者会不一致 —— 28 包此时退回直接执行；36 包没得退，网关日志里会报（见 server.mjs 启动自检）
     */
    boolean ldsoMatches() {
        try {
            byte[] a = java.nio.file.Files.readAllBytes(new File(nativeLib, "libldlinux.so").toPath());
            byte[] b = java.nio.file.Files.readAllBytes(new File(usr, "glibc/lib/ld-linux-aarch64.so.1").toPath());
            return java.util.Arrays.equals(a, b);
        } catch (Exception e) { return false; }
    }

    /** 拼要起的命令：经加载器时，数据目录里的 ELF 程序前面加上 linker64 */
    java.util.List<String> cmd(String... argv) {
        java.util.List<String> l = new java.util.ArrayList<>(java.util.Arrays.asList(argv));
        if (loader && isElf(l.get(0)) && !l.get(0).startsWith("/system/")) l.add(0, LINKER);
        return l;
    }

    /** 拼装命令并应用环境：若 cmd() 在前面插入了 linker64，自动写入 TERMUX_EXEC__PROC_SELF_EXE 指向真实 ELF（A-09） */
    ProcessBuilder proc(String... argv) {
        java.util.List<String> c = cmd(argv);
        ProcessBuilder pb = new ProcessBuilder(c);
        apply(pb.environment(), c);
        return pb;
    }

    void apply(Map<String, String> e, java.util.List<String> cmd) {
        apply(e);
        if (loader && cmd != null && cmd.size() >= 2 && LINKER.equals(cmd.get(0))) {
            e.put("TERMUX_EXEC__PROC_SELF_EXE", cmd.get(1));
        }
    }

    private static boolean isElf(String p) {
        try (java.io.FileInputStream in = new java.io.FileInputStream(p)) {
            byte[] h = new byte[4];
            return in.read(h) == 4 && h[0] == 0x7f && h[1] == 'E' && h[2] == 'L' && h[3] == 'F';
        } catch (Exception e) { return false; }
    }

    File bin(String name) { return new File(usr, "bin/" + name); }

    /** APK 原生库目录里的文件（/data/app/…/lib/arm64，安装时系统解出来，应用 uid 只读） */
    String nlib(String name) { return new File(nativeLib, name).getPath(); }

    // 经加载器时程序不会被直接执行，只看文件在不在（canExecute 走 access(X_OK)，不该拿它判断能不能跑）
    boolean devkitReady() { return new File(usr, ".devkit-ok").isFile() && (loader ? bin("node").isFile() : bin("node").canExecute()); }

    /** 已装工具包的来历（Installer 写的 JSON：base、sha256）。早期版本里只有一行 "ok" → 空对象 */
    org.json.JSONObject devkitInfo() {
        try { return new org.json.JSONObject(new String(java.nio.file.Files.readAllBytes(new File(usr, ".devkit-ok").toPath()), "UTF-8")); }
        catch (Exception e) { return new org.json.JSONObject(); }
    }

    /** 官方 Antigravity CLI：install-agy.sh 装好后写下的版本指针 */
    File agy() { return new File(home, ".local/share/cccodroid/agy/current/agy"); }

    boolean agyReady() { return loader ? agy().isFile() : agy().canExecute(); }

    /** 用户在设置里卸了 Antigravity：有这个标记就别自动装回去（启动都不装），等用户点「安装…」自己装 */
    File agyOffFlag() { return new File(files, ".agy-uninstalled"); }
    boolean agyOff() { return agyOffFlag().isFile(); }

    /**
     * 工作区放在私有目录。/sdcard 是 FUSE：不能执行程序、不能建符号链接、git 嫌属主不对、
     * npm install 建不了 .bin —— 实测在那里几乎干不了开发。私有目录里这些都正常，界面的文件浏览器也看得到。
     */
    File workspace() {
        File p = new File(home, "workspace");
        p.mkdirs();
        return p;
    }

    /** 与别的应用交换文件的地方（交付的 APK、截图之类）。拿不到存储权限时为 null */
    File shared() {
        File w = new File("/sdcard/Nyavity");
        if ((w.isDirectory() || w.mkdirs()) && w.canWrite()) return w;
        return null;
    }

    void apply(Map<String, String> e) {
        e.remove("LD_LIBRARY_PATH");
        e.remove("LD_PRELOAD");
        e.remove("CCAPP_TEST");
        e.put("PREFIX", usr.getPath());
        e.put("HOME", home.getPath());
        e.put("TMPDIR", new File(usr, "tmp").getPath());
        // app/pre 在最前：pkg / apt（压过工具包里同名的旧说明替身）和 adb（服务改开私有套接字，见 pre/adb）
        e.put("PATH", new File(app, "pre").getPath() + ":" + usr.getPath() + "/bin:" + new File(app, "bin").getPath() + ":/system/bin:/system/xbin");
        e.put("LANG", "en_US.UTF-8");
        e.put("TERM", "xterm-256color");
        // typst 自带的只有拉丁字体，不给它路径中文就渲染成空白方框；安卓的字体都在 /system/fonts
        e.put("TYPST_FONT_PATHS", "/system/fonts");
        e.put("SHELL", bin("bash").getPath());
        // 网关（server.mjs）认的变量
        e.put("CCAPP_PREFIX", usr.getPath());
        e.put("CCAPP_HOME", home.getPath());
        e.put("CCAPP_RUNTIME", files.getPath());
        // 整个应用数据目录（shared_prefs、app_webview… 都在里面）：网关据此把它整个当私有目录（gw/pathguard.mjs，0.6.9 审计 P0-1）
        e.put("CCAPP_DATA_DIR", files.getParent());
        e.put("CCAPP_WORKSPACE", workspace().getPath());
        File sh = shared();
        if (sh != null) e.put("CCAPP_SHARED", sh.getPath());
        e.put("CCAPP_PORT", String.valueOf(PORT));
        e.put("CCAPP_TOKEN_FILE", new File(home, ".gateway-token").getPath());
        e.put("CCAPP_SHELL", bin("bash").getPath());
        e.put("CCAPP_LOADER", new File(usr, "glibc/lib/ld-linux-aarch64.so.1").getPath());
        e.put("CCAPP_GLIBC_LIB", new File(usr, "glibc/lib").getPath());
        e.put("CCAPP_AGY", agy().getPath());
        // bionic/Android 原生可执行程序：通过 libccenosys.so 拦下高版本系统调用回落 ENOSYS
        e.put("CCAPP_AGY_PRELOAD", nlib("libccenosys.so"));
        e.put("CCAPP_ENOSYS_RUN", nlib("libccenosysrun.so"));
        e.put("CCAPP_PTYHOST", nlib("libccptyhost.so"));
        e.put("CCAPP_LOADER_RUN", nlib("libccrun.so"));
        e.put("CCAPP_7ZZ", nlib("libcc7zz.so"));          // 随包的 7-Zip（文件管理器的压缩包、终端里的 7z / 7zz），见 third_party/7zip
        // glibc 程序（claude）--preload 的完整列表：再加 libccnodump.so —— 带 CCAPP_NODUMP=1 起的（网关起的发行版 claude）设不可转储，
        // 别的进程不认这个变量、什么也不做（安全 4 第 3 层，android/native/nodump.c）。经加载器时 applyLoader 再插一个 exec-shim
        e.put("CCAPP_GLIBC_PRELOAD", nlib("libccenosys.so") + ":" + nlib("libccnodump.so"));
        e.put("CCAPP_LOG", log.getPath());
        e.put("CCAPP_LEDGER", Ledger.file(this).getPath());   // 修复账本：网关记安全模式、界面能翻
        e.put("CCAPP_SEED", new File(home, "seed.json").getPath());
        e.put("CCAPP_BIN", new File(app, "bin").getPath());
        e.put("CCAPP_PRIV_SOCK", new File(files, ".priv.sock").getPath());   // priv 中转（见 Priv.java）   // 应用自带的小工具（priv）
        e.put("CCAPP_TARGET_SDK", String.valueOf(targetSdk));
        if (!appVersion.isEmpty()) e.put("CCAPP_APP_VERSION", appVersion);
        e.put("CCAPP_EXEC", loader ? "loader" : "direct");
        e.put("CCAPP_NATIVE_LIB", nativeLib);
        e.put("CCAPP_BUILTIN_ISLAND", "1");
        if (loader) applyLoader(e);
        else applyDirect(e);
    }

    private void applyDirect(Map<String, String> e) {
        File tx = new File(usr, "lib/libtermux-exec-direct-ld-preload.so");
        if (!tx.isFile()) tx = new File(usr, "lib/libtermux-exec-ld-preload.so");
        if (tx.isFile()) {
            e.put("CCAPP_BIONIC_PRELOAD", tx.getPath());
            e.put("LD_PRELOAD", tx.getPath());
        }
        e.put("TERMUX_APP__DATA_DIR", files.getParent());
        e.put("TERMUX_APP__LEGACY_DATA_DIR", "/data/data/" + pkg);
    }

    /**
     * 「经加载器」的环境（与直接执行的差别全在这里）：
     *  - bionic：LD_PRELOAD 挂 termux-exec 的 linker 版，exec 数据目录里的程序时自动改成 linker64 起；强制模式，28 包上也照样走（便于验证）
     *  - glibc：claude 经 APK 里的 libldlinux.so 起，--preload 再加 exec-shim.so，Bun 拉子进程时同样改写（见 native/exec-shim.c）
     *  - node：经 linker64 起时 process.execPath 是 linker64，execpath.cjs 改回真实路径
     * glibc 进程不能继承 LD_PRELOAD（bionic 库，ld.so 直接报 invalid ELF header）：网关拉 claude 前会摘掉
     */
    private void applyLoader(Map<String, String> e) {
        String ld = new File(nativeLib, "libldlinux.so").getPath();
        // bionic 进程：先过 exec-shim-bionic（glibc 程序 / glibc ld.so 改走 APK 里的 ld.so），其余交给 termux-exec 的 linker 版
        String tx = nlib("libccexecshimb.so") + ":" + new File(usr, "lib/libtermux-exec-linker-ld-preload.so").getPath();
        e.put("CCAPP_LD", ld);
        e.put("CCAPP_LOADER", ld);
        e.put("CCAPP_GLIBC_PRELOAD", nlib("libccenosys.so") + ":" + nlib("libccexecshim.so") + ":" + nlib("libccnodump.so"));
        e.put("CCAPP_BIONIC_PRELOAD", tx);
        e.put("LD_PRELOAD", tx);
        e.put("TERMUX_APP__DATA_DIR", files.getParent());
        e.put("TERMUX_APP__LEGACY_DATA_DIR", "/data/data/" + pkg);
        e.put("TERMUX_EXEC__SYSTEM_LINKER_EXEC__MODE", "force");
        e.put("CCAPP_LOADER_BIN", new File(files, "loader-bin").getPath());
        e.put("NODE_OPTIONS", "--require=" + new File(app, "lib/execpath.cjs").getPath());
    }
}
