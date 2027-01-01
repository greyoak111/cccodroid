package android.app;

import android.content.Context;

public class Notification {
    public CharSequence title, text;
    public PendingIntent contentIntent;

    public static class Builder {
        private final Notification n = new Notification();
        public Builder(Context context, String channelId) {}
        public Builder setSmallIcon(int icon) { return this; }
        public Builder setContentTitle(CharSequence t) { n.title = t; return this; }
        public Builder setContentText(CharSequence t) { n.text = t; return this; }
        public Builder setContentIntent(PendingIntent intent) { n.contentIntent = intent; return this; }
        public Builder setAutoCancel(boolean autoCancel) { return this; }
        public Builder setOngoing(boolean ongoing) { return this; }
        public Notification build() { return n; }
    }
}
