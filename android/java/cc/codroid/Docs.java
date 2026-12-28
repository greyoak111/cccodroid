package cc.codroid;

import android.database.Cursor;
import android.database.MatrixCursor;
import android.os.CancellationSignal;
import android.os.Environment;
import android.os.ParcelFileDescriptor;
import android.provider.DocumentsContract;
import android.provider.DocumentsContract.Document;
import android.provider.DocumentsContract.Root;
import android.provider.DocumentsProvider;
import android.webkit.MimeTypeMap;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileNotFoundException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.Locale;

/**
 * 把应用私有目录借给别的文件管理器：MT 管理器、系统「文件」这些应用经系统文件访问框架
 * （SAF）主动选一次「cccodroid」，就能浏览、复制、改名、删除 workspace/ 里的东西。
 *
 * 为什么不直接 chmod：安卓上应用私有目录是 0700 加上 SELinux 的 untrusted_app 上下文，
 * 别的应用就算拿到路径也读不了，改权限没用。非 root 的唯一正路就是 DocumentsProvider。
 *
 * 作用域只有 home/workspace（用户的项目和产出）：home/ 底下还有网关令牌、厂密钥、
 * Claude 凭据和 .ssh，授权一次目录就等于把这些交给那个文件管理器，不能整体开放。
 * 也别给这个 provider 加导出之外的口子 —— 授权只经系统选择器一次性给出。
 *
 * 侧边栏自定义文件夹：用户在设置里登记的共享存储目录（设置 → 存储，网关 gw/docs-roots.mjs 校验后写到
 * files/home/ccapp-docs-roots.json）也作为根目录出现在系统选择器侧边栏。这里只认共享存储里的目录，
 * 应用私有目录仍然只有 workspace 一个根 —— 配置文件被改坏也不会把 home/ 里的其他东西放出去。
 */
public final class Docs extends DocumentsProvider {
    static final String AUTH = "cc.codroid.docs";
    private static final String ROOT_ID = "workspace";
    private static final String ROOTS_FILE = "ccapp-docs-roots.json";
    private static final int MAX_EXTRA_ROOTS = 20;

    private File home;
    private RootCfg workspaceRoot;

    /** 一个可浏览的根目录：workspace（应用私有）或用户在设置里加的共享存储文件夹。 */
    static final class RootCfg {
        final String id, title;
        final File dir;
        final String base;   // 绝对路径（不解析软链），用于 idOf / 作用域判断
        volatile String realFdPath;

        RootCfg(String id, String title, File dir) {
            this.id = id;
            this.title = title;
            this.dir = dir;
            this.base = baseOf(dir);
        }
    }

    static final class Resolved {
        final RootCfg root;
        final File file;
        Resolved(RootCfg root, File file) { this.root = root; this.file = file; }
    }

    private static String baseOf(File dir) {
        return dir.getAbsoluteFile().toPath().normalize().toString();
    }

    static boolean allowedExtraRoot(String sharedCanon, String dirCanon) {
        if (sharedCanon == null || dirCanon == null || sharedCanon.isEmpty()) return false;
        if (!dirCanon.equals(sharedCanon) && !dirCanon.startsWith(sharedCanon + File.separator)) return false;
        String rel = dirCanon.equals(sharedCanon) ? "" : dirCanon.substring(sharedCanon.length() + 1).replace('\\', '/');
        return !("Android/data".equals(rel) || rel.startsWith("Android/data/")
            || "Android/obb".equals(rel) || rel.startsWith("Android/obb/"));
    }

    private List<RootCfg> extraRoots = Collections.emptyList();
    private long extraStamp = -1;

    @Override
    public boolean onCreate() {
        Tr.init(getContext());
        home = new File(new File(getContext().getFilesDir(), "home"), "workspace");   // 和 Env.home 同一处：files/home/workspace
        workspaceRoot = new RootCfg(ROOT_ID, ROOT_ID, home);
        return home.isDirectory();
    }

    private RootCfg workspace() {
        if (workspaceRoot == null) workspaceRoot = new RootCfg(ROOT_ID, ROOT_ID, home);
        return workspaceRoot;
    }

    /**
     * 读侧边栏自定义根目录配置（网关写的 JSON：{"roots":[{"id","title","path"}]}）。
     * 按文件 mtime/长度缓存；再校验一遍：只能是共享存储里的目录、禁 Android/data 与 obb、id 合法且不重复、不能和已有根目录重叠。
     */
    private synchronized List<RootCfg> extraRoots() {
        File cfg = new File(new File(getContext().getFilesDir(), "home"), ROOTS_FILE);
        boolean reg = false;
        try { reg = java.nio.file.Files.isRegularFile(cfg.toPath(), java.nio.file.LinkOption.NOFOLLOW_LINKS); } catch (Exception ignored) {}
        long len = reg ? cfg.length() : -1;
        long stamp = (reg && len >= 0 && len <= (256 << 10)) ? cfg.lastModified() * 1000 + len : -1;
        if (stamp == extraStamp) return extraRoots;
        extraStamp = stamp;
        List<RootCfg> out = new ArrayList<>();
        if (stamp < 0) { extraRoots = out; return out; }
        String shared;
        try { shared = Environment.getExternalStorageDirectory().getCanonicalPath(); }
        catch (Exception e) { shared = "/storage/emulated/0"; }
        try {
            String raw = new String(java.nio.file.Files.readAllBytes(cfg.toPath()), java.nio.charset.StandardCharsets.UTF_8);
            JSONArray arr = new JSONObject(raw).optJSONArray("roots");
            if (arr != null) {
                for (int i = 0; i < arr.length() && out.size() < MAX_EXTRA_ROOTS; i++) {
                    JSONObject o = arr.optJSONObject(i);
                    if (o == null) continue;
                    String id = o.optString("id", "");
                    String path = o.optString("path", "");
                    String title = o.optString("title", "");
                    if (!id.matches("[A-Za-z0-9_-]{1,32}") || ROOT_ID.equals(id) || !path.startsWith("/")) continue;
                    File dir = new File(path);
                    File canonDir;
                    String canon;
                    try {
                        canonDir = dir.getCanonicalFile();
                        canon = canonDir.getPath();
                    } catch (Exception e) { continue; }
                    // 只认共享存储且排除 Android/data 与 Android/obb：应用私有目录只有 workspace 一个根
                    if (!allowedExtraRoot(shared, canon)) continue;
                    if (!canonDir.isDirectory()) continue;
                    if (title.isEmpty()) title = canonDir.getName();
                    RootCfg r = new RootCfg(id, title, canonDir);
                    boolean clash = false;
                    for (RootCfg x : out) {
                        if (x.id.equals(r.id)) { clash = true; break; }
                        // 文档 ID 靠「属于哪个根」解析，根目录不能互相包含（网关保存时也会拦）
                        String xc = x.dir.getPath();
                        if (xc.equals(canon) || xc.startsWith(canon + File.separator) || canon.startsWith(xc + File.separator)) {
                            clash = true; break;
                        }
                    }
                    if (!clash) out.add(r);
                }
            }
        } catch (Exception ignored) { /* 文件坏了/正在写：当作没有自定义根目录，不影响 workspace */ }
        extraRoots = Collections.unmodifiableList(out);
        return extraRoots;
    }

    private List<RootCfg> allRoots() {
        List<RootCfg> extras = extraRoots();
        List<RootCfg> l = new ArrayList<>(1 + extras.size());
        l.add(workspace());
        l.addAll(extras);
        return l;
    }

    private RootCfg rootById(String id) {
        if (id == null) return null;
        for (RootCfg r : allRoots()) if (r.id.equals(id)) return r;
        return null;
    }

    // ── 文档 ID：<根目录 id> 或 <根目录 id>/<相对路径>；workspace 根沿用旧格式 ──

    static Resolved resolveInRoots(RootCfg ws, List<RootCfg> roots, String docId) throws FileNotFoundException {
        if (docId == null || docId.isEmpty() || ROOT_ID.equals(docId)) return new Resolved(ws, ws.dir);
        for (RootCfg r : roots) {
            if (docId.equals(r.id)) {
                if (!r.dir.isDirectory()) throw new FileNotFoundException(docId);
                return new Resolved(r, r.dir);
            }
            if (docId.startsWith(r.id + "/")) {
                return new Resolved(r, checkedIn(r, new File(r.dir, docId.substring(r.id.length() + 1))));
            }
        }
        // 旧格式：不带 workspace/ 前缀的相对路径，仍按 workspace 解析
        return new Resolved(ws, checkedIn(ws, new File(ws.dir, docId)));
    }

    private Resolved resolveDoc(String docId) throws FileNotFoundException {
        return resolveInRoots(workspace(), allRoots(), docId);
    }

    private File fileOf(String docId) throws FileNotFoundException {
        return resolveDoc(docId).file;
    }

    /** 拼出来的路径一律过一遍所属同一根目录的 canonical 检查：父目录或自身是跨根/出界软链接都不认。 */
    static File checkedIn(RootCfg r, File f) throws FileNotFoundException {
        try {
            String base = r.dir.getCanonicalPath();
            String path = f.getCanonicalPath();
            if (!path.equals(base) && !path.startsWith(base + File.separator)) {
                throw new FileNotFoundException("越界：" + f.getName());
            }
            return f;
        } catch (java.io.IOException e) {
            throw new FileNotFoundException(f.getName());
        }
    }

    /** 名字是文件管理器直接给的：带 /、\0，或者等于 . / .. 的一律拒绝，
     *  否则 ../ 能写到作用域外面去（改网关代码、覆盖令牌）。 */
    private static String safeName(String displayName) throws FileNotFoundException {
        if (displayName == null || displayName.isEmpty()
            || displayName.equals(".") || displayName.equals("..")
            || displayName.indexOf('/') >= 0 || displayName.indexOf('\0') >= 0
            || displayName.indexOf(File.separatorChar) >= 0) {
            throw new FileNotFoundException("文件名不合法");
        }
        return displayName;
    }

    /** 软链接不跟进去：workspace 里自己建的链接可能指到作用域外，删除不能顺着删出去。 */
    private static boolean isSymlink(File f) {
        try { return java.nio.file.Files.isSymbolicLink(f.toPath()); }
        catch (Exception e) { return false; }
    }

    /** 不通过文件访问框架交出去的文件：workspace 下的 .claude/settings(.local).json 里常放 ANTHROPIC_AUTH_TOKEN，
     *  settings / hooks 还能挂钩子，.credentials.json 存登录凭据 —— 目录授权给文件管理器一次，不能把凭据和钩子交出去。
     *  私有密钥目录（.ssh/.gnupg/.ccapp-userconf/.local/share/cccodroid/claude）整体拦住；
     *  但项目级 .claude 目录下的非敏感文件（commands/agents/skills/CLAUDE.md）与外层项目目录的改名/删除照旧放行，与 v0.8.3 保持一致。 */
    static boolean sensitive(File f) {
        if (f == null) return false;
        String nm = f.getName();
        String p = f.getPath().replace('\\', '/');
        File parent = f.getParentFile();
        String pn = parent != null ? parent.getName() : "";
        if (".ssh".equals(nm) || ".gnupg".equals(nm) || ".ccapp-userconf".equals(nm)) return true;
        if (p.endsWith("/.local/share/cccodroid/claude") || p.contains("/.local/share/cccodroid/claude/")) return true;
        if (p.contains("/.ssh/") || p.contains("/.gnupg/") || p.contains("/.ccapp-userconf/")) return true;
        if (p.endsWith("/.claude/hooks") || p.contains("/.claude/hooks/")) return true;
        if (".claude".equals(pn) && (nm.matches("settings(\\.local)?\\.json") || ".credentials.json".equals(nm) || "hooks".equals(nm))) return true;
        return false;
    }

    private static boolean isClaudeMetaDir(File f) {
        if (f == null) return false;
        if (".claude".equals(f.getName())) return true;
        try { return ".claude".equals(f.getCanonicalFile().getName()); }
        catch (java.io.IOException ignored) { return false; }
    }

    /** 软链接按真实路径再认一遍：工作区里自己建的别名可以指向 .claude/settings.json 或敏感目录，只看名字会漏。 */
    private static void denySensitive(File f) throws FileNotFoundException {
        if (sensitive(f)) throw new FileNotFoundException(Tr.t("这个文件不通过文件访问提供"));
        try {
            if (sensitive(f.getCanonicalFile())) throw new FileNotFoundException(Tr.t("这个文件不通过文件访问提供"));
        } catch (java.io.IOException ignored) { /* 悬空链接：交给后面存在性 / 越界检查 */ }
    }

    /** 目录树内是否包含敏感文件/目录（供删/改名拦截：改名父目录会把受保护文件带走并绕过路径名匹配）。 */
    static boolean containsSensitive(File f) {
        if (f == null) return false;
        if (sensitive(f)) return true;
        try { if (sensitive(f.getCanonicalFile())) return true; } catch (java.io.IOException ignored) {}
        if (isSymlink(f) || !f.isDirectory()) return false;
        File[] kids = f.listFiles();
        if (kids == null) return false;
        for (File k : kids) {
            if (containsSensitive(k)) return true;
        }
        return false;
    }

    static void denySensitiveTree(File f) throws FileNotFoundException {
        denySensitive(f);
        if (containsSensitive(f)) throw new FileNotFoundException(Tr.t("这个文件不通过文件访问提供"));
    }

    static boolean wantsTruncate(String mode) {
        return mode != null && mode.contains("w") && !mode.contains("a") && (mode.indexOf('r') < 0 || mode.indexOf('t') >= 0);
    }

    /** ID 用名字本身的路径（不解开软链接），越界检查按所属同一根目录校验真实路径（checkedIn）：
     *  避免根目录 A 里的跨根软链接（如 workspace/x → /sdcard/QQ/x）列出 A 的 ID 却在打开时越界失败，也杜绝跨根混串。
     *  以前 ID 用真实路径：工作区里 alias.txt → target.txt，列出来名字是 alias.txt、ID 却是 target.txt，
     *  在文件管理器里删「别名」实际删掉了原文件（审查 v0.5.20 06-002） */
    static String idInRoots(List<RootCfg> roots, File f) throws FileNotFoundException {
        String path = f.getAbsoluteFile().toPath().normalize().toString();
        for (RootCfg r : roots) {
            if (path.equals(r.base) || path.startsWith(r.base + File.separator)) {
                checkedIn(r, f);
                return path.equals(r.base) ? r.id : r.id + "/" + path.substring(r.base.length() + 1);
            }
        }
        throw new FileNotFoundException("越界：" + f.getName());
    }

    private String idOf(File f) throws FileNotFoundException {
        return idInRoots(allRoots(), f);
    }

    private static String mimeOf(File f) {
        if (f.isDirectory()) return Document.MIME_TYPE_DIR;
        String name = f.getName();
        int dot = name.lastIndexOf('.');
        if (dot >= 0) {
            String ext = name.substring(dot + 1).toLowerCase(Locale.ROOT);
            String m = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
            if (m != null) return m;
            switch (ext) {
                case "md": case "markdown": return "text/markdown";
                case "yml": case "yaml": return "text/yaml";
                case "toml": return "text/plain";
                case "mjs": return "text/javascript";
                case "jsonl": return "application/json";
            }
        }
        return "application/octet-stream";
    }

    /** 先算 ID 再建行：ID 算不出来（越界的链接）就整条不加，不留空行 */
    private void row(MatrixCursor c, File f) throws FileNotFoundException {
        row(c, f, null);
    }

    private void row(MatrixCursor c, File f, String displayName) throws FileNotFoundException {
        denySensitive(f);   // 敏感文件连列表和搜索里都不出现（0.6.10 审计 199-1-01）
        String id = idOf(f);
        MatrixCursor.RowBuilder r = c.newRow();
        r.add(Document.COLUMN_DOCUMENT_ID, id);
        r.add(Document.COLUMN_DISPLAY_NAME, displayName != null ? displayName : (f.getName().isEmpty() ? ROOT_ID : f.getName()));
        r.add(Document.COLUMN_MIME_TYPE, mimeOf(f));
        r.add(Document.COLUMN_SIZE, f.isDirectory() ? 0 : f.length());
        r.add(Document.COLUMN_LAST_MODIFIED, f.lastModified());
        int flags = Document.FLAG_SUPPORTS_RENAME | Document.FLAG_SUPPORTS_DELETE;
        flags |= f.isDirectory() ? Document.FLAG_DIR_SUPPORTS_CREATE : Document.FLAG_SUPPORTS_WRITE;
        r.add(Document.COLUMN_FLAGS, flags);
    }

    /** 共享存储路径在侧边栏摘要里写成 /sdcard/…（和界面、文档一致） */
    private static String displayPath(File dir) {
        String abs = baseOf(dir);
        String ext = Environment.getExternalStorageDirectory().getAbsolutePath();
        if (abs.equals(ext)) return "/sdcard";
        if (abs.startsWith(ext + File.separator)) return "/sdcard/" + abs.substring(ext.length() + 1);
        return abs;
    }

    @Override
    public Cursor queryRoots(String[] projection) throws FileNotFoundException {
        String[] cols = projection != null ? projection : new String[] {
            Root.COLUMN_ROOT_ID, Root.COLUMN_DOCUMENT_ID, Root.COLUMN_TITLE, Root.COLUMN_SUMMARY,
            Root.COLUMN_FLAGS, Root.COLUMN_ICON, Root.COLUMN_AVAILABLE_BYTES };
        List<RootCfg> extras = extraRoots();
        MatrixCursor c = new MatrixCursor(cols, 1 + extras.size());
        MatrixCursor.RowBuilder r = c.newRow();
        r.add(Root.COLUMN_ROOT_ID, ROOT_ID);
        r.add(Root.COLUMN_DOCUMENT_ID, ROOT_ID);
        r.add(Root.COLUMN_TITLE, Tr.f("内部文件"));
        r.add(Root.COLUMN_SUMMARY, "workspace/ · " + Tr.f("读写"));
        r.add(Root.COLUMN_FLAGS, Root.FLAG_LOCAL_ONLY | Root.FLAG_SUPPORTS_CREATE
            | Root.FLAG_SUPPORTS_SEARCH | Root.FLAG_SUPPORTS_IS_CHILD);
        r.add(Root.COLUMN_ICON, getContext().getApplicationInfo().icon);
        r.add(Root.COLUMN_AVAILABLE_BYTES, home.getUsableSpace());
        // 侧边栏自定义文件夹（设置 → 存储）：每个目录一个根，读写权限和 workspace 相同
        for (RootCfg x : extras) {
            MatrixCursor.RowBuilder e = c.newRow();
            e.add(Root.COLUMN_ROOT_ID, x.id);
            e.add(Root.COLUMN_DOCUMENT_ID, x.id);
            e.add(Root.COLUMN_TITLE, x.title);
            e.add(Root.COLUMN_SUMMARY, displayPath(x.dir) + " · " + Tr.f("读写"));
            e.add(Root.COLUMN_FLAGS, Root.FLAG_LOCAL_ONLY | Root.FLAG_SUPPORTS_CREATE
                | Root.FLAG_SUPPORTS_SEARCH | Root.FLAG_SUPPORTS_IS_CHILD);
            e.add(Root.COLUMN_ICON, getContext().getApplicationInfo().icon);
            e.add(Root.COLUMN_AVAILABLE_BYTES, x.dir.getUsableSpace());
        }
        return c;
    }

    @Override
    public Cursor queryDocument(String docId, String[] projection) throws FileNotFoundException {
        File f = fileOf(docId);
        if (!f.exists()) throw new FileNotFoundException(docId);
        String[] cols = projection != null ? projection : new String[] {
            Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE,
            Document.COLUMN_SIZE, Document.COLUMN_LAST_MODIFIED, Document.COLUMN_FLAGS };
        MatrixCursor c = new MatrixCursor(cols, 1);
        RootCfg root = rootById(docId);
        row(c, f, root != null && !ROOT_ID.equals(root.id) ? root.title : null);
        return c;
    }

    @Override
    public Cursor queryChildDocuments(String parentId, String[] projection, String sortOrder) throws FileNotFoundException {
        File dir = fileOf(parentId);
        denySensitive(dir);
        String[] cols = projection != null ? projection : new String[] {
            Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE,
            Document.COLUMN_SIZE, Document.COLUMN_LAST_MODIFIED, Document.COLUMN_FLAGS };
        MatrixCursor c = new MatrixCursor(cols, 64);
        // 登记这一层的通知地址：新建、改名、删除后 changed() 一喊，文件管理器自己刷新（不然新建完列表里看不到）
        c.setNotificationUri(getContext().getContentResolver(), DocumentsContract.buildChildDocumentsUri(AUTH, idOf(dir)));
        File[] list = dir.listFiles();
        if (list == null) return c;
        // 目录在前、同类按名字；文件管理器的排序还能再覆盖
        Arrays.sort(list, (a, b) -> a.isDirectory() != b.isDirectory()
            ? (a.isDirectory() ? -1 : 1)
            : a.getName().compareToIgnoreCase(b.getName()));
        for (File f : list) {
            try { row(c, f); } catch (FileNotFoundException ignored) {}
        }
        return c;
    }

    @Override
    public Cursor querySearchDocuments(String rootId, String query, String[] projection) throws FileNotFoundException {
        String[] cols = projection != null ? projection : new String[] {
            Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE,
            Document.COLUMN_SIZE, Document.COLUMN_LAST_MODIFIED, Document.COLUMN_FLAGS };
        MatrixCursor c = new MatrixCursor(cols, 16);
        RootCfg root = rootId == null || rootId.isEmpty() ? workspace() : rootById(rootId);
        if (root == null || !root.dir.isDirectory()) return c;
        String q = query == null ? "" : query.toLowerCase(Locale.ROOT);
        List<File> queue = new ArrayList<>();
        queue.add(root.dir);
        int found = 0, visited = 0;
        // 家目录里有 node_modules、工具包这类深树：只翻四层、最多两千个目录，够用也不至于卡死
        for (int i = 0; i < queue.size() && found < 100 && visited < 2000; i++) {
            File f = queue.get(i);
            File[] list = f.listFiles();
            if (list == null) continue;
            visited++;
            for (File k : list) {
                if (k.getName().startsWith(".git")) continue;
                if (sensitive(k)) continue;
                if (k.isDirectory() && !isSymlink(k)) { if (depthOf(k, root.dir) < 4) queue.add(k); }   // 不顺着链接翻到作用域外
                if (k.getName().toLowerCase(Locale.ROOT).contains(q)) {
                    try { row(c, k); found++; } catch (FileNotFoundException ignored) {}
                    if (found >= 100) break;
                }
            }
        }
        return c;
    }

    private int depthOf(File f, File root) {
        int n = 0;
        File p = f;
        while (p != null && !p.equals(root)) { p = p.getParentFile(); n++; }
        return n;
    }

    @Override
    public String getDocumentType(String docId) throws FileNotFoundException {
        return mimeOf(fileOf(docId));
    }

    @Override
    public ParcelFileDescriptor openDocument(String docId, String mode, CancellationSignal signal) throws FileNotFoundException {
        Resolved res = resolveDoc(docId);
        File target = res.file;
        RootCfg owner = res.root;
        denySensitive(target);   // 读和写都不给（0.6.10 审计 199-1-01）
        if (mode == null) throw new FileNotFoundException("invalid mode");
        int pfdMode = ParcelFileDescriptor.parseMode(mode);
        int rwMask = ParcelFileDescriptor.MODE_READ_ONLY | ParcelFileDescriptor.MODE_WRITE_ONLY | ParcelFileDescriptor.MODE_READ_WRITE;
        int rw = pfdMode & rwMask;
        // 不在 open() 时带 O_TRUNC（Wave 3 4.3）：写模式带 O_NOFOLLOW 且无截断打开，完成 /proc/self/fd 与 st_nlink 核验后再按需 ftruncate(..., 0)；
        // 纯读模式不加 O_NOFOLLOW 以兼容工作区内合法软链别名（仍靠下方 /proc/self/fd 真路径复核防越界）
        boolean isWrite = rw == ParcelFileDescriptor.MODE_WRITE_ONLY || rw == ParcelFileDescriptor.MODE_READ_WRITE;
        int flags = android.system.OsConstants.O_CLOEXEC | (isWrite ? android.system.OsConstants.O_NOFOLLOW : 0);
        if (rw == ParcelFileDescriptor.MODE_READ_WRITE) flags |= android.system.OsConstants.O_RDWR;
        else if (rw == ParcelFileDescriptor.MODE_WRITE_ONLY) flags |= android.system.OsConstants.O_WRONLY;
        else flags |= android.system.OsConstants.O_RDONLY;
        if ((pfdMode & ParcelFileDescriptor.MODE_CREATE) != 0) flags |= android.system.OsConstants.O_CREAT;
        if ((pfdMode & ParcelFileDescriptor.MODE_APPEND) != 0) flags |= android.system.OsConstants.O_APPEND;
        boolean trunc = wantsTruncate(mode) && (pfdMode & ParcelFileDescriptor.MODE_TRUNCATE) != 0;

        ParcelFileDescriptor pfd;
        try {
            java.io.FileDescriptor rawFd = android.system.Os.open(target.getPath(), flags, 0600);
            try {
                pfd = ParcelFileDescriptor.dup(rawFd);
            } finally {
                try { android.system.Os.close(rawFd); } catch (Exception ignored) {}
            }
        } catch (Exception e) {
            throw new FileNotFoundException(target.getName());
        }

        // fileOf 查过真实路径，但查完到打开之间文件可能被换成指向作用域外的软链（审查 v0.5.7 L8）：
        // 打开以后按 fd 反查它实际是哪个文件，不在作用域里就关掉不给。根目录也按 fd 取，两边写法一致
        try {
            String real = android.system.Os.readlink("/proc/self/fd/" + pfd.getFd()), base = realBase(owner);
            // 硬链接不改真实路径：工作区里一个硬链接就能指到凭据文件上，和 Share 一样，普通文件有多个名字就不给（11-04 报告 A9）
            android.system.StructStat st = android.system.Os.fstat(pfd.getFileDescriptor());
            boolean linked = android.system.OsConstants.S_ISREG(st.st_mode) && st.st_nlink > 1;
            // 打开的可能是指向 .claude/settings*.json 的软链：按 fd 的真实路径再挡一次（0.6.10 审计 199-1-01）
            if (sensitive(new File(real))) throw new FileNotFoundException(Tr.t("这个文件不通过文件访问提供"));
            if (!linked && (real.equals(base) || real.startsWith(base + "/"))) {
                if (trunc && android.system.OsConstants.S_ISREG(st.st_mode)) {
                    android.system.Os.ftruncate(pfd.getFileDescriptor(), 0);
                }
                return pfd;
            }
        } catch (Exception e) { /* 落到下面：查不了也不给 */ }
        try { pfd.close(); } catch (java.io.IOException ignored) {}
        throw new FileNotFoundException("越界：" + docId);
    }

    private String realBase(RootCfg r) throws Exception {
        String cached = r.realFdPath;
        if (cached != null) return cached;
        try (ParcelFileDescriptor d = ParcelFileDescriptor.open(r.dir, ParcelFileDescriptor.MODE_READ_ONLY)) {
            String real = android.system.Os.readlink("/proc/self/fd/" + d.getFd());
            r.realFdPath = real;
            return real;
        }
    }

    @Override
    public String createDocument(String parentId, String mimeType, String displayName) throws FileNotFoundException {
        Resolved res = resolveDoc(parentId);
        RootCfg owner = res.root;
        File parent = res.file;
        if (!parent.isDirectory()) parent = parent.getParentFile();
        checkedIn(owner, parent);
        denySensitive(parent);
        String name = safeName(displayName == null || displayName.isEmpty() ? "未命名" : displayName);
        File f = checkedIn(owner, new File(parent, name));
        // 同名已存在就另起名「名字 (1).扩展名」：直接把已有文件交出去，对方一写就把用户的文件冲掉了
        for (int n = 1; f.exists() && n < 1000; n++) {
            int dot = Document.MIME_TYPE_DIR.equals(mimeType) ? -1 : name.lastIndexOf('.');
            String alt = dot > 0 ? name.substring(0, dot) + " (" + n + ")" + name.substring(dot) : name + " (" + n + ")";
            f = checkedIn(owner, new File(parent, alt));
        }
        denySensitive(f);   // 不许在 .claude/ 下新建 settings*.json（0.6.10 审计 199-1-01）
        try {
            if (Document.MIME_TYPE_DIR.equals(mimeType)) {
                if (!f.mkdirs()) throw new java.io.IOException("建目录失败");
            } else if (!f.createNewFile()) {
                throw new java.io.IOException("建文件失败");
            }
            changed(parent);
            return idOf(f);
        } catch (java.io.IOException e) {
            throw new FileNotFoundException("创建失败：" + f.getName());
        }
    }

    @Override
    public void deleteDocument(String docId) throws FileNotFoundException {
        Resolved res = resolveDoc(docId);
        RootCfg owner = res.root;
        File f = res.file;
        denySensitive(f);   // 敏感文件及私有密钥目录本身不给删；普通工作区项目目录照常可删（对齐 v0.8.3）
        // 用规范路径判根：docId 里的 "."/".." 会让未规范化的 File 不等于根目录，从而递归删掉整个根
        try { if (f.getCanonicalFile().equals(owner.dir.getCanonicalFile())) throw new FileNotFoundException("不能删根"); }
        catch (java.io.IOException e) { throw new FileNotFoundException("不能删根"); }
        // 链接只删它本身，别顺着删到链接指向的地方（可能在作用域外）
        // 删不掉要报出去（审查 #105 06-003）：以前不看返回值，删失败也当成功。删了一半的照样通知刷新，让文件管理器看到剩下的
        boolean ok = isSymlink(f) ? f.delete() || !exists(f) : deleteTree(f);
        changed(f.getParentFile());
        if (!ok) throw new FileNotFoundException("删除失败：" + f.getName());
    }

    /** 连悬空链接也算在（File.exists 跟着链接走，悬空的会说不在） */
    private static boolean exists(File f) {
        return java.nio.file.Files.exists(f.toPath(), java.nio.file.LinkOption.NOFOLLOW_LINKS);
    }

    /** 这个目录的内容变了：通知正在看它的文件管理器刷新 */
    private void changed(File dir) {
        try { getContext().getContentResolver().notifyChange(DocumentsContract.buildChildDocumentsUri(AUTH, idOf(dir)), null); }
        catch (FileNotFoundException ignored) {}
    }

    /** 全删掉了返回 true；有一项删不掉（或本来就不在之外的失败）返回 false，其余能删的照删 */
    private static boolean deleteTree(File f) {
        boolean ok = true;
        if (!isSymlink(f) && f.isDirectory()) {
            File[] kids = f.listFiles();
            if (kids == null) ok = false;
            else for (File k : kids) ok &= deleteTree(k);
        }
        return (f.delete() || !exists(f)) && ok;
    }

    @Override
    public String renameDocument(String docId, String displayName) throws FileNotFoundException {
        Resolved res = resolveDoc(docId);
        RootCfg owner = res.root;
        File f = res.file;
        denySensitive(f);   // 敏感文件本身不许改名交出去；普通工作区项目目录即使含 .claude 子目录也照常可改名（对齐 v0.8.3）
        if (isClaudeMetaDir(f)) {
            File cf = f;
            try { cf = f.getCanonicalFile(); } catch (java.io.IOException ignored) {}
            if (containsSensitive(cf)) {
                throw new FileNotFoundException(Tr.t("这个文件不通过文件访问提供"));   // 禁止直接改名含凭据/钩子的 .claude 目录以绕过父目录名匹配
            }
        }
        try { if (f.getCanonicalFile().equals(owner.dir.getCanonicalFile())) throw new FileNotFoundException("改名失败"); }
        catch (java.io.IOException e) { throw new FileNotFoundException("改名失败"); }
        File to = checkedIn(owner, new File(f.getParentFile(), safeName(displayName)));
        denySensitive(to);
        if (!isSymlink(f) && f.isDirectory()) {
            File[] kids = f.listFiles();
            if (kids != null) {
                for (File k : kids) {
                    if (sensitive(new File(to, k.getName()))) throw new FileNotFoundException(Tr.t("这个文件不通过文件访问提供"));
                }
            }
        }
        if (to.equals(f)) return idOf(f);
        // 不覆盖同名：以前直接 renameTo，改成已有文件的名字就把那个文件顶掉了（审查 v0.5.20 06-001）。
        // Files.move 不带 REPLACE_EXISTING：目标在就报错；链接按链接本身挪
        if (exists(to)) throw new FileNotFoundException("已经有叫这个名字的文件了");
        try { java.nio.file.Files.move(f.toPath(), to.toPath()); }
        catch (Exception e) { throw new FileNotFoundException("改名失败"); }
        changed(to.getParentFile());
        return idOf(to);
    }

    static boolean isChildInRoots(RootCfg ws, List<RootCfg> roots, String parentId, String docId) {
        try {
            Resolved pr = resolveInRoots(ws, roots, parentId);
            Resolved cr = resolveInRoots(ws, roots, docId);
            if (!pr.root.id.equals(cr.root.id)) return false;
            String p = pr.file.getCanonicalPath();
            String c = cr.file.getCanonicalPath();
            return c.equals(p) || c.startsWith(p + File.separator);
        } catch (Exception e) {
            return false;
        }
    }

    @Override
    public boolean isChildDocument(String parentId, String docId) {
        return isChildInRoots(workspace(), allRoots(), parentId, docId);
    }
}
