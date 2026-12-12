package cc.codroid;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.webkit.CookieManager;
import android.webkit.WebView;
import android.widget.Toast;

/**
 * #277 用户添加的侧栏 Web 入口。与主界面和普通浏览器分开进程，宽屏也只用这个全屏窗口：
 * Cookie 不按端口隔离，嵌回主进程会把回退到 127.0.0.1 的会话 Cookie 带给本机其他端口。
 * Android 9+ 再配独立 WebView 数据目录；更早的系统不能分目录，直接禁止这个进程收发 Cookie。
 */
public class WebToolActivity extends Activity implements BrowserPane.Host {
    static final String EXTRA_URL = "url";
    private static final long HEARTBEAT_MS = 2000, HEARTBEAT_TTL = 6000;
    private static boolean dataReady;
    private final Handler beats = new Handler(Looper.getMainLooper());
    private BrowserPane pane;
    private boolean resumed;

    static boolean allowed(String url) {
        return WebToolUrl.allowed(url) && !BrowserPane.forbidden(url);
    }

    /** data:/blob: 是页面自己的非网络资源；顶层导航不接受它们，见 BrowserPane.route。 */
    static boolean allowedResource(String url) {
        if (url == null) return false;
        String l = url.toLowerCase(java.util.Locale.ROOT);
        return l.startsWith("data:") || l.startsWith("blob:") || l.equals("about:blank") || allowed(url);
    }

    static void open(Context c, String url) {
        if (!allowed(url)) {
            Toast.makeText(c, Tr.t("只允许 HTTPS，或 127.0.0.1 / localhost 上的 HTTP 页面"), Toast.LENGTH_LONG).show();
            return;
        }
        c.startActivity(new Intent(c, WebToolActivity.class).putExtra(EXTRA_URL, url));
    }

    private static synchronized void prepareWebViewData() {
        if (dataReady) return;
        if (Build.VERSION.SDK_INT >= 28) WebView.setDataDirectorySuffix("webtool");
        else CookieManager.getInstance().setAcceptCookie(false);
        dataReady = true;
    }

    static boolean heartbeatFresh(long until, long now) { return until > now; }

    private void beat(boolean on) {
        sendBroadcast(new Intent(this, Events.class).setAction(Events.ACTION_WEBTOOL).putExtra("on", on));
    }
    private final Runnable heartbeat = new Runnable() {
        @Override public void run() {
            if (!resumed) return;
            beat(true);
            beats.postDelayed(this, HEARTBEAT_MS);
        }
    };
    static long heartbeatTtl() { return HEARTBEAT_TTL; }

    @Override protected void onCreate(Bundle b) {
        // 必须是 :webtool 进程里的第一个 WebKit 调用，且每个进程只调一次。
        prepareWebViewData();
        Tr.init(this);
        boolean night = BrowserPane.night(this);
        setTheme(night ? android.R.style.Theme_Material_NoActionBar : android.R.style.Theme_Material_Light_NoActionBar);
        super.onCreate(b);
        int bg = BrowserPane.pal(this, night, "bg");
        getWindow().setStatusBarColor(bg);
        getWindow().setNavigationBarColor(bg);
        if (!night) getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR);
        pane = new BrowserPane(this, this, 8, true);
        getWindow().getDecorView().setBackgroundColor(bg);
        pane.setFitsSystemWindows(true);
        setContentView(pane);
        if (b != null) pane.restoreState(b);
        else load(getIntent());
    }

    @Override protected void onNewIntent(Intent i) { super.onNewIntent(i); setIntent(i); load(i); }
    private void load(Intent i) { pane.load(i == null ? null : i.getStringExtra(EXTRA_URL)); }
    @Override public void onPaneClose() { finish(); }
    @Override public void onPicked(String json) { /* 入口不开放选取注入，BrowserPane 的入口模式也不会显示它。 */ }
    @Override protected void onSaveInstanceState(Bundle o) { super.onSaveInstanceState(o); pane.saveState(o); }
    @Override protected void onActivityResult(int req, int res, Intent data) { if (req == 8) pane.onResult(res, data); }
    @Override public void onBackPressed() { if (!pane.back()) finish(); }

    @Override protected void onResume() {
        super.onResume();
        resumed = true;
        beat(true);
        beats.removeCallbacks(heartbeat);
        beats.postDelayed(heartbeat, HEARTBEAT_MS);
        FrameRate.apply(this);
        pane.resume();
    }
    @Override protected void onPause() {
        resumed = false;
        beats.removeCallbacks(heartbeat);
        beat(false);
        pane.pause();
        super.onPause();
    }
    @Override protected void onDestroy() {
        resumed = false;
        beats.removeCallbacks(heartbeat);
        if (pane != null) pane.destroy();
        super.onDestroy();
    }
}
