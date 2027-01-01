package android.content;

import android.os.Parcelable;
import java.util.HashMap;
import java.util.Map;

public class Intent implements Parcelable {
    public static final String EXTRA_INTENT = "android.intent.extra.INTENT";
    public static final int FLAG_ACTIVITY_NEW_TASK = 0x10000000;
    private String action;
    private int flags;
    private final Map<String, Object> extras = new HashMap<>();

    public Intent() {}
    public Intent(String action) { this.action = action; }
    public Intent(Context c, Class<?> cls) {}
    public Intent(String action, android.net.Uri uri) { this.action = action; }
    public String getAction() { return action; }
    public Intent setAction(String a) { this.action = a; return this; }
    public Intent addFlags(int f) { this.flags |= f; return this; }
    public int getFlags() { return flags; }
    public Intent setPackage(String p) { return this; }
    public Intent setDataAndType(android.net.Uri d, String t) { return this; }
    public Intent putExtra(String k, String v) { extras.put(k, v); return this; }
    public Intent putExtra(String k, int v) { extras.put(k, v); return this; }
    public Intent putExtra(String k, boolean v) { extras.put(k, v); return this; }
    public Intent putExtra(String k, Parcelable v) { extras.put(k, v); return this; }
    public String getStringExtra(String k) { Object v = extras.get(k); return v instanceof String ? (String) v : null; }
    public int getIntExtra(String k, int d) { Object v = extras.get(k); return v instanceof Number ? ((Number) v).intValue() : d; }
    public boolean getBooleanExtra(String k, boolean d) { Object v = extras.get(k); return v instanceof Boolean ? (Boolean) v : d; }
    @SuppressWarnings("unchecked")
    public <T extends Parcelable> T getParcelableExtra(String k) { return (T) extras.get(k); }
    @Override public int describeContents() { return 0; }
    @Override public void writeToParcel(android.os.Parcel dest, int f) {}
}
