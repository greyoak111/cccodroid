package android.content.pm;

public class ApplicationInfo {
    public static final int FLAG_DEBUGGABLE = 1 << 1;
    public int flags = 0;
    public int targetSdkVersion = 28;
    public String nativeLibraryDir = "";
    public String sourceDir = "";
    public String publicSourceDir = "";
    public CharSequence loadLabel(PackageManager pm) { return "cccodroid"; }
}
