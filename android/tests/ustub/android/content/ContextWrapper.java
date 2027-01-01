package android.content;

import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import java.io.File;

public class ContextWrapper extends Context {
    private final Context base;
    public ContextWrapper(Context base) { this.base = base; }
    @Override public File getFilesDir() { return base.getFilesDir(); }
    @Override public String getPackageName() { return base.getPackageName(); }
    @Override public ApplicationInfo getApplicationInfo() { return base.getApplicationInfo(); }
    @Override public SharedPreferences getSharedPreferences(String name, int mode) { return base.getSharedPreferences(name, mode); }
    @Override public PackageManager getPackageManager() { return base.getPackageManager(); }
    @Override public Object getSystemService(String name) { return base.getSystemService(name); }
}
