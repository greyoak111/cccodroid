package android.content;

import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.content.res.AssetManager;
import java.io.File;

public abstract class Context {
    public static final int MODE_PRIVATE = 0;
    public static final String NOTIFICATION_SERVICE = "notification";

    public Context getApplicationContext() { return this; }
    public abstract File getFilesDir();
    public File getCacheDir() { return new File(getFilesDir(), "cache"); }
    public abstract String getPackageName();
    public abstract ApplicationInfo getApplicationInfo();
    public abstract SharedPreferences getSharedPreferences(String name, int mode);
    public abstract PackageManager getPackageManager();
    public AssetManager getAssets() { throw new RuntimeException("no assets"); }
    public void startActivity(Intent intent) {}
    public abstract Object getSystemService(String name);
    public String getSystemServiceName(Class<?> serviceClass) { return null; }
    @SuppressWarnings("unchecked")
    public final <T> T getSystemService(Class<T> serviceClass) {
        String n = getSystemServiceName(serviceClass);
        return n == null ? null : (T) getSystemService(n);
    }
}
