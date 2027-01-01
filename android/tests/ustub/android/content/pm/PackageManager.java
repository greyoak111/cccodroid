package android.content.pm;

public abstract class PackageManager {
    public static final int GET_SIGNATURES = 64;
    public static final int GET_SIGNING_CERTIFICATES = 0x08000000;
    public static class NameNotFoundException extends Exception {}

    public abstract PackageInstaller getPackageInstaller();
    public abstract PackageInfo getPackageInfo(String packageName, int flags) throws NameNotFoundException;
    public PackageInfo getPackageArchiveInfo(String archiveFilePath, int flags) { return null; }
}
