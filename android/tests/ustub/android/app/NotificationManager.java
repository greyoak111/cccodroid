package android.app;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

public class NotificationManager {
    public static final int IMPORTANCE_DEFAULT = 3;
    public static final int IMPORTANCE_HIGH = 4;
    public static final int IMPORTANCE_LOW = 2;
    public final Map<Integer, Notification> posted = new HashMap<>();
    public final List<Integer> cancelled = new ArrayList<>();
    public int notifyCount = 0;

    public void createNotificationChannel(NotificationChannel channel) {}
    public void notify(int id, Notification notification) {
        notifyCount++;
        posted.put(id, notification);
    }
    public void cancel(int id) {
        cancelled.add(id);
        posted.remove(id);
    }
    public boolean areNotificationsEnabled() { return true; }
    public NotificationChannel getNotificationChannel(String channelId) { return null; }
}
