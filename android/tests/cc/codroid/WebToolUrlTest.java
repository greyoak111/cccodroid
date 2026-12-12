package cc.codroid;

import java.nio.file.Files;
import java.nio.file.Path;

/** #277：独立 Web 入口的 URL 与进程隔离回归；无需启动安卓运行时。 */
public final class WebToolUrlTest {
    private static int n;
    private static void ok(boolean v, String m) {
        n++;
        if (!v) throw new AssertionError(m);
        System.out.println("✓ " + m);
    }

    public static void main(String[] args) throws Exception {
        String[] yes = {
            "http://127.0.0.1:8790/", "HTTP://LOCALHOST:8790/console", "http://[::1]:8790/",
            "https://example.com/console?x=1#top"
        };
        for (String u : yes) ok(WebToolUrl.allowed(u), "放行 " + u);
        String[] no = {
            "javascript:alert(1)", "file:///sdcard/x", "data:text/html,x", "intent://scan", "content://x/y",
            "http://example.com", "http://192.168.1.8:8790", "http://127.0.0.2:8790", "http://127.1:8790",
            "http://127.0.0.1.evil.example", "http://127.0.0.1@evil.example", "https://user:pass@example.com/",
            "http://127.0.0.1:99999", "http://127.0.0.1:not-a-port", "http://127.0.0.1:/", "http://[::1]:/", "https:///missing-host", "//example.com",
            "http://127.0.0.1\\@evil.com/", "https://example.com\\@127.0.0.1/"
        };
        for (String u : no) ok(!WebToolUrl.allowed(u), "拒绝 " + u);

        ok(!WebToolActivity.heartbeatFresh(1000, 1000), "入口进程心跳到点即失效");
        ok(WebToolActivity.heartbeatFresh(1001, 1000), "入口进程心跳未到期");
        ok(!WebToolActivity.heartbeatFresh(0, 1000), "入口进程无心跳不算前台");

        String manifest = Files.readString(Path.of("android/AndroidManifest.xml"));
        ok(manifest.contains("android:name=\".WebToolActivity\""), "独立入口 Activity 已登记");
        ok(manifest.contains("android:process=\":webtool\""), "独立入口不嵌主界面进程");
        String activity = Files.readString(Path.of("android/java/cc/codroid/WebToolActivity.java"));
        ok(activity.contains("WebView.setDataDirectorySuffix(\"webtool\")"), "Android 9+ 使用独立 WebView 数据目录");
        ok(activity.contains("setAcceptCookie(false)"), "旧系统无法分目录时禁止发送 Cookie");
        String pane = Files.readString(Path.of("android/java/cc/codroid/BrowserPane.java"));
        ok(pane.contains("WebToolActivity.allowed(url)"), "每次实际导航都重新校验 URL");
        ok(pane.contains("r.isForMainFrame()"), "主框架不接受仅用于子资源的 data/blob/about 地址");
        System.out.println("WebToolUrlTest OK (" + n + " checks)");
    }
}
