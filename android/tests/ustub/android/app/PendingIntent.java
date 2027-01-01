package android.app;

import android.content.Context;
import android.content.Intent;
import android.content.IntentSender;

public final class PendingIntent {
    public static final int FLAG_UPDATE_CURRENT = 1 << 27;
    public static final int FLAG_IMMUTABLE = 1 << 26;
    public static final int FLAG_MUTABLE = 1 << 25;
    public final Intent intent;
    public final int requestCode;
    public boolean cancelled;

    private PendingIntent(int requestCode, Intent intent) {
        this.requestCode = requestCode;
        this.intent = intent;
    }

    public static PendingIntent getActivity(Context c, int req, Intent i, int flags) {
        return new PendingIntent(req, i);
    }

    public static PendingIntent getBroadcast(Context c, int req, Intent i, int flags) {
        return new PendingIntent(req, i);
    }

    public IntentSender getIntentSender() { return null; }
    public void cancel() { cancelled = true; }
    public void send() throws CanceledException {}
    public static class CanceledException extends Exception {}
}
