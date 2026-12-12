package cc.codroid;

import java.net.URI;

/** #277 自定义 Web 入口的纯 Java URL 边界；不触发 DNS，也不依赖 WebView 的宽松解析。 */
final class WebToolUrl {
    private WebToolUrl() {}

    static boolean allowed(String raw) {
        if (raw == null) return false;
        String s = raw.trim();
        if (s.isEmpty() || s.length() > 2048) return false;
        for (int i = 0; i < s.length(); i++) if (s.charAt(i) <= 0x20 || s.charAt(i) == 0x7f) return false;
        try {
            URI u = new URI(s);
            String scheme = u.getScheme(), host = u.getHost();
            if (u.isOpaque() || scheme == null || host == null || host.isEmpty() || u.getRawUserInfo() != null) return false;
            if (u.getRawAuthority() == null || u.getRawAuthority().endsWith(":") || u.getPort() > 65535) return false;
            if ("https".equalsIgnoreCase(scheme)) return true;
            return "http".equalsIgnoreCase(scheme) && MainActivity.isLoopbackHost(host);
        } catch (Exception e) {
            return false;
        }
    }
}
