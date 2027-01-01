package android.content.pm;

import android.content.IntentSender;
import java.io.ByteArrayOutputStream;
import java.io.Closeable;
import java.io.IOException;
import java.io.OutputStream;
import java.util.HashMap;
import java.util.Map;

public class PackageInstaller {
    public static final String EXTRA_STATUS = "android.content.pm.extra.STATUS";
    public static final String EXTRA_STATUS_MESSAGE = "android.content.pm.extra.STATUS_MESSAGE";
    public static final int STATUS_PENDING_USER_ACTION = -1;
    public static final int STATUS_SUCCESS = 0;
    public static final int STATUS_FAILURE = 1;
    public static final int STATUS_FAILURE_ABORTED = 3;

    public final Map<Integer, SessionInfo> sessions = new HashMap<>();
    public RuntimeException abandonError;
    public boolean removeOnAbandonError;
    private int nextId = 100;

    public int createSession(SessionParams params) throws IOException {
        int id = ++nextId;
        SessionInfo info = new SessionInfo();
        info.sessionId = id;
        info.appPackageName = params.appPkg;
        info.installerPackageName = "cc.codroid";
        sessions.put(id, info);
        return id;
    }

    public Session openSession(int sessionId) throws IOException {
        return new Session(this, sessionId);
    }

    public void abandonSession(int sessionId) {
        if (abandonError != null) {
            if (removeOnAbandonError) sessions.remove(sessionId);
            throw abandonError;
        }
        sessions.remove(sessionId);
    }

    public SessionInfo getSessionInfo(int sessionId) {
        return sessions.get(sessionId);
    }

    public static class SessionParams {
        public static final int MODE_FULL_INSTALL = 1;
        String appPkg;
        public SessionParams(int mode) {}
        public void setAppPackageName(String appPackageName) { this.appPkg = appPackageName; }
        public void setSize(long sizeBytes) {}
    }

    public static class Session implements Closeable {
        private final PackageInstaller owner;
        private final int id;
        Session(PackageInstaller owner, int id) { this.owner = owner; this.id = id; }
        public OutputStream openWrite(String name, long offsetBytes, long lengthBytes) { return new ByteArrayOutputStream(); }
        public void fsync(OutputStream out) {}
        public void commit(IntentSender statusReceiver) {
            SessionInfo info = owner.sessions.get(id);
            if (info != null) { info.committed = true; info.sealed = true; }
        }
        @Override public void close() {}
    }

    public static class SessionInfo {
        public int sessionId;
        public String installerPackageName = "cc.codroid";
        public String appPackageName = "cc.codroid";
        public boolean committed = true;
        public boolean sealed = true;
        public int getSessionId() { return sessionId; }
        public String getInstallerPackageName() { return installerPackageName; }
        public String getAppPackageName() { return appPackageName; }
        public boolean isCommitted() { return committed; }
        public boolean isSealed() { return sealed; }
    }
}
