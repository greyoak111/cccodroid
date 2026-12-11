package cc.codroid;

import android.app.Activity;
import android.app.AlarmManager;
import android.app.AlertDialog;
import android.app.PendingIntent;
import android.content.Intent;
import android.hardware.biometrics.BiometricManager;
import android.hardware.biometrics.BiometricPrompt;
import android.net.Uri;
import android.os.Build;
import android.os.CancellationSignal;
import android.os.ParcelFileDescriptor;
import android.os.SystemClock;
import android.provider.Settings;
import android.text.InputType;
import android.util.Log;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.Toast;
import java.io.File;
import java.io.FileOutputStream;
import java.util.Arrays;
import java.util.concurrent.atomic.AtomicBoolean;
import org.json.JSONObject;

/** 设置 → 排障里的私有数据整体备份。网页/网关只能请求到这里，密码、认证和文件句柄始终留在原生层。 */
final class PrivateBackup {
    private static final String TAG = "cccodroid-backup";
    // Activity 回调码避开 7–12（附件、网页、工具包与相机）；13 留给开发版邀请文件。
    static final int REQ_EXPORT = 14, REQ_IMPORT = 15;
    interface Events { void send(String json); }
    static volatile Events events;

    private static final AtomicBoolean RUNNING = new AtomicBoolean();
    private static Pending pending;
    private static final class Pending {
        final String mode;
        final CancellationSignal cancel = new CancellationSignal();
        char[] password;
        String exportName;
        boolean authenticated, submitted;
        Pending(String mode, char[] password) { this.mode = mode; this.password = password; }
    }
    private PrivateBackup() {}

    static boolean hasPending(android.content.Context c) {
        return PrivateBackupStore.hasPending(new File(c.getApplicationInfo().dataDir));
    }
    static boolean committedOnly(android.content.Context c) {
        return PrivateBackupStore.committedOnly(new File(c.getApplicationInfo().dataDir));
    }
    static boolean recoverAtStartup(android.content.Context c) throws Exception {
        if (RUNNING.get()) return false;   // 转屏/折叠屏重建的是同进程 Activity，不是上次进程死亡
        return PrivateBackupStore.recoverPending(new File(c.getApplicationInfo().dataDir));
    }
    static void retainedWarning(android.content.Context c) {
        toast(c, Tr.t("数据已恢复，但旧数据留底暂时无法迁移；它仍保存在备份工作区。请导出诊断信息，不要删除该工作区。"));
    }

    /** 先收密码，再做一次性生物/锁屏认证。认证不写入 Consent，不产生任何持久免认证授权。 */
    static synchronized void request(MainActivity a, String mode) {
        if (!"export".equals(mode) && !"import".equals(mode)) return;
        if (RUNNING.get() || pending != null) { toast(a, Tr.t("已有一项备份或恢复操作在进行")); return; }
        if (Build.VERSION.SDK_INT < 30) { toast(a, Tr.t("这项操作需要 Android 11 以上的指纹或锁屏验证")); return; }
        BiometricManager bm = a.getSystemService(BiometricManager.class);
        int can = bm == null ? BiometricManager.BIOMETRIC_ERROR_NO_HARDWARE
            : bm.canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_STRONG | BiometricManager.Authenticators.DEVICE_CREDENTIAL);
        if (can != BiometricManager.BIOMETRIC_SUCCESS) {
            toast(a, Tr.t("指纹或锁屏验证当前不可用，请先在系统设置里启用")); return;
        }
        Pending p = new Pending(mode, null); pending = p;
        boolean export = "export".equals(mode);
        LinearLayout box = new LinearLayout(a); box.setOrientation(LinearLayout.VERTICAL);
        int pad = (int) (20 * a.getResources().getDisplayMetrics().density);
        box.setPadding(pad, pad / 2, pad, 0);
        EditText first = passwordField(a, Tr.t("备份密码（至少 10 个字符）"));
        box.addView(first, new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));
        EditText second = export ? passwordField(a, Tr.t("再输入一次备份密码")) : null;
        if (second != null) box.addView(second, new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));
        AlertDialog d = new AlertDialog.Builder(a)
            .setTitle(Tr.t(export ? "导出加密私有备份" : "导入并恢复私有备份"))
            .setMessage(export
                ? Tr.t("备份包含工作区、会话、接口密钥、SSH、首选项、数据库与工具环境。密码用于加密文件，忘掉后无法恢复；它不会经过网页、网关或日志。缓存、PID 与 socket 不纳入。")
                    + " " + Tr.t("导出会暂停服务并中断正在运行的任务；若进程被系统终止，所选位置可能留下 .part 半成品，请删除后重试。")
                : Tr.t("恢复会替换当前应用私有数据并中断正在运行的任务。先解密到私有暂存区并完整校验，成功后应用重启；旧数据保留在 files/home/.ccapp-pre-restore。"))
            .setView(box)
            .setPositiveButton(Tr.t(export ? "验证并导出" : "验证并导入"), null)
            .setNegativeButton(Tr.t("取消"), (x, w) -> cancel(p))
            .create();
        d.setOnDismissListener(x -> { if (!p.submitted) cancel(p); });
        // 复用敏感确认框的一秒延迟、遮挡触摸拦截和设备工具互斥。
        if (!a.guardBackup(d)) { cancel(p); return; }
        d.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(v -> {
            String a1 = first.getText().toString();
            if (a1.length() < 10 || a1.length() > 256) { toast(a, Tr.t("备份密码需为 10–256 个字符")); return; }
            if (export && !a1.equals(second.getText().toString())) { toast(a, Tr.t("两次输入的备份密码不一致")); return; }
            char[] chars = a1.toCharArray();
            first.setText(""); if (second != null) second.setText("");
            synchronized (PrivateBackup.class) { if (pending != p || p.authenticated) { wipe(chars); return; } p.password = chars; p.submitted = true; }
            d.dismiss();
            authenticate(a, p);
        });
    }

    private static EditText passwordField(Activity a, String hint) {
        EditText e = new EditText(a);
        e.setHint(hint); e.setSingleLine(true);
        e.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        e.setImportantForAutofill(android.view.View.IMPORTANT_FOR_AUTOFILL_NO);
        e.setFilterTouchesWhenObscured(true);
        return e;
    }

    private static void authenticate(MainActivity a, Pending p) {
        try {
            BiometricPrompt prompt = new BiometricPrompt.Builder(a)
                .setTitle(Tr.t("验证后操作私有备份"))
                .setSubtitle("export".equals(p.mode) ? Tr.t("导出加密备份") : Tr.t("导入并恢复应用数据"))
                .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG | BiometricManager.Authenticators.DEVICE_CREDENTIAL)
                .build();
            prompt.authenticate(p.cancel, a.getMainExecutor(), new BiometricPrompt.AuthenticationCallback() {
                @Override public void onAuthenticationSucceeded(BiometricPrompt.AuthenticationResult result) {
                    synchronized (PrivateBackup.class) {
                        if (pending != p || p.password == null) return;
                        p.authenticated = true;       // 只放行这一份内存请求，进程死亡即失效
                    }
                    openPicker(a, p);
                }
                @Override public void onAuthenticationError(int code, CharSequence message) {
                    cancel(p); toast(a, Tr.t("没有通过验证，备份操作未执行"));
                }
            });
        } catch (RuntimeException e) {
            Log.w(TAG, "无法显示备份认证（" + e.getClass().getSimpleName() + "）");
            cancel(p); toast(a, Tr.t("打不开指纹或锁屏验证，备份操作未执行"));
        }
    }

    private static void openPicker(MainActivity a, Pending p) {
        boolean export = "export".equals(p.mode);
        Intent i = new Intent(export ? Intent.ACTION_CREATE_DOCUMENT : Intent.ACTION_OPEN_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE).setType(export ? "application/octet-stream" : "*/*");
        if (export) {
            String stamp = new java.text.SimpleDateFormat("yyyyMMdd-HHmmss", java.util.Locale.US).format(new java.util.Date());
            p.exportName = "cccodroid-" + stamp + ".ccbak";
            i.putExtra(Intent.EXTRA_TITLE, p.exportName + ".part");
        }
        try { a.startActivityForResult(i, export ? REQ_EXPORT : REQ_IMPORT); }
        catch (RuntimeException e) { cancel(p); toast(a, Tr.t("打不开系统文件面板，备份操作未执行")); }
    }

    /** 文件面板回来以后仍须持有刚才那一把一次性认证请求；进程重建后 pending 消失，只能取消重来。 */
    static void onResult(MainActivity a, int req, int result, Intent data) {
        if (req != REQ_EXPORT && req != REQ_IMPORT) return;
        Uri uri = result == Activity.RESULT_OK && data != null ? data.getData() : null;
        Pending p;
        synchronized (PrivateBackup.class) { p = pending; pending = null; }
        if (p == null || !p.authenticated || p.password == null) {
            if (uri != null && req == REQ_EXPORT) try { deleteDocument(a, uri); } catch (RuntimeException ignored) {}
            toast(a, Tr.t("认证请求已失效，请重新发起备份操作")); return;
        }
        if (uri == null || !"content".equals(uri.getScheme()) || !p.mode.equals(req == REQ_EXPORT ? "export" : "import")) {
            wipe(p.password); p.password = null; toast(a, Tr.t("没选文件")); return;
        }
        if (!RUNNING.compareAndSet(false, true)) { wipe(p.password); p.password = null; toast(a, Tr.t("已有一项备份或恢复操作在进行")); return; }
        emit("running", true, "mode", p.mode, "stage", "start");
        new Thread(() -> run(a.getApplicationContext(), p, uri), "private-backup").start();
    }

    private static void run(android.content.Context c, Pending p, Uri uri) {
        File root = new File(c.getApplicationInfo().dataDir);
        PrivateBackupStore.Work work = null;
        boolean paused = false, exported = false, handedOff = false, cleaned = false;
        PendingIntent relaunch = null;
        try {
            if (p.password == null) throw new java.io.IOException("认证请求已失效");
            if ("export".equals(p.mode)) {
                ParcelFileDescriptor pfd = c.getContentResolver().openFileDescriptor(uri, "rwt");
                if (pfd == null) throw new java.io.IOException("打不开目标文档");
                try (FileOutputStream out = new ParcelFileDescriptor.AutoCloseOutputStream(pfd)) {
                    GatewayService.pause(true, Tr.t("正在导出加密私有备份…")); paused = true;
                    PrivateBackupStore.Metadata meta = metadata(c);
                    PrivateBackupStore.exportTree(root, out, p.password, meta, progress(p.mode));
                    out.getFD().sync(); exported = true;
                }
                GatewayService.pauseKick();
                String result = Tr.t("加密备份已导出");
                Uri renamed = null;
                try { renamed = android.provider.DocumentsContract.renameDocument(c.getContentResolver(), uri, p.exportName); }
                catch (Exception unsupported) { /* 完整 .part 仍是合法备份，不为换名失败删掉它 */ }
                if (renamed == null) result = Tr.t("加密备份已完整写入；此文件提供方不支持重命名，备份保留为 .part 文件，可直接导入。");
                emit("running", false, "mode", p.mode, "ok", true, "message", result);
                toast(c, result);
            } else {
                ParcelFileDescriptor pfd = c.getContentResolver().openFileDescriptor(uri, "r");
                if (pfd == null) throw new java.io.IOException("打不开所选备份");
                try (ParcelFileDescriptor.AutoCloseInputStream in = new ParcelFileDescriptor.AutoCloseInputStream(pfd)) {
                    work = PrivateBackupStore.stage(in, root, p.password, c.getPackageName(), primaryAbi(), progress(p.mode));
                }
                // 不让备份里的旧网关/界面代码接管：在当前 APK 里取一份新的铺进暂存树，仍未碰线上数据。
                AppFiles.deploy(c, new File(work.payload, "files/app"));
                // 在旧数据仍在线时备好重启令牌和主进程死亡通知；最终切换由独立进程完成。
                Intent launch = MainActivity.internal(c, "cc.codroid.BACKUP_RESTART").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK);
                relaunch = PendingIntent.getActivity(c, 93, launch, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
                android.os.Bundle handoff = new android.os.Bundle();
                handoff.putBinder(PrivateBackupService.EXTRA_DEATH, new android.os.Binder());
                handoff.putParcelable(PrivateBackupService.EXTRA_RELAUNCH, relaunch);
                Intent service = new Intent(c, PrivateBackupService.class).putExtras(handoff)
                    .putExtra(PrivateBackupService.EXTRA_WORK, work.dir.getAbsolutePath())
                    .putExtra(PrivateBackupService.EXTRA_ROOTS, work.roots.toArray(new String[0]))
                    .putExtra(PrivateBackupService.EXTRA_HARDLINKS, work.hardlinkCopies)
                    .putExtra(PrivateBackupService.EXTRA_PID, android.os.Process.myPid());
                GatewayService.pause(true, Tr.t("正在切换恢复后的私有数据…")); paused = true;
                GatewayService.pauseKick();
                AlarmManager am = c.getSystemService(AlarmManager.class);
                if (am == null) throw new java.io.IOException("无法安排恢复后的重启");
                am.set(AlarmManager.ELAPSED_REALTIME, SystemClock.elapsedRealtime() + 30000, relaunch);  // 恢复服务被杀时兜底
                if (c.startForegroundService(service) == null) throw new java.io.IOException("打不开独立恢复进程");
                handedOff = true;
                toast(c, Tr.t("正在切换恢复后的私有数据…"));
                android.os.Process.killProcess(android.os.Process.myPid()); System.exit(0);
            }
        } catch (Exception e) {
            Log.w(TAG, "备份操作失败（" + e.getClass().getSimpleName() + "）");
            String detail = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
            if (detail.length() > 500) detail = detail.substring(0, 500);
            if ("export".equals(p.mode) && !exported) {
                try { deleteDocument(c, uri); } catch (RuntimeException deleteError) { detail += Tr.t("；目标半成品删除失败，请在文件管理器里删除"); }
            }
            if (relaunch != null && !handedOff) {
                try { c.getSystemService(AlarmManager.class).cancel(relaunch); } catch (RuntimeException ignored) {}
            }
            if (work != null && !handedOff) {
                try { PrivateBackupStore.recoverPending(root); cleaned = true; }
                catch (Exception recovery) { detail += Tr.t("；恢复事务清理失败，请重启应用且不要继续使用"); }
            }
            if (!handedOff && (work == null || cleaned)) {
                emit("running", false, "mode", p.mode, "ok", false, "message", detail);
                toast(c, Tr.f("备份操作失败：{0}", detail));
            }
        } finally {
            wipe(p.password); p.password = null;
            boolean unsafe = work != null && !handedOff && !cleaned;
            if (!handedOff && !unsafe) {
                if (paused) { GatewayService.pauseKick(); GatewayService.pause(false); }
                if (!GatewayService.serviceUp()) GatewayService.start(c);
                RUNNING.set(false);
            } else if (unsafe) {
                // 回滚结果未知时 fail closed：不解除暂停、不拉起服务，也不允许再发起一项操作。
                toast(c, Tr.t("恢复回滚失败，应用将关闭；下次启动会重试，请勿删除备份工作区。"));
                new android.os.Handler(android.os.Looper.getMainLooper()).postDelayed(() -> {
                    android.os.Process.killProcess(android.os.Process.myPid()); System.exit(0);
                }, 1200);
            }
        }
    }

    private static PrivateBackupStore.Metadata metadata(android.content.Context c) {
        String version = "";
        try { version = c.getPackageManager().getPackageInfo(c.getPackageName(), 0).versionName; } catch (Exception ignored) {}
        return new PrivateBackupStore.Metadata(c.getPackageName(), version == null ? "" : version, primaryAbi(), System.currentTimeMillis());
    }
    private static String primaryAbi() { return Build.SUPPORTED_ABIS.length == 0 ? "" : Build.SUPPORTED_ABIS[0]; }

    private static PrivateBackupStore.Progress progress(String mode) {
        return new PrivateBackupStore.Progress() {
            long at, bytes;
            @Override public void on(long files, long totalFiles, long done, long total) {
                long now = SystemClock.elapsedRealtime();
                if (files != totalFiles && now - at < 250 && done - bytes < (8L << 20)) return;
                at = now; bytes = done;
                emit("running", true, "mode", mode, "stage", "copy",
                    "files", files, "totalFiles", totalFiles, "bytes", done, "totalBytes", total);
            }
        };
    }
    private static void emit(Object... values) {
        Events e = events; if (e == null) return;
        try {
            JSONObject j = new JSONObject();
            for (int i = 0; i + 1 < values.length; i += 2) j.put(String.valueOf(values[i]), values[i + 1]);
            e.send(j.toString());
        } catch (Exception ignored) {}
    }
    private static synchronized void cancel(Pending p) { if (p != null) { p.cancel.cancel(); wipe(p.password); p.password = null; if (pending == p) pending = null; } }
    private static void wipe(char[] p) { if (p != null) Arrays.fill(p, '\0'); }
    private static void deleteDocument(android.content.Context c, Uri u) {
        if (c.getContentResolver().delete(u, null, null) <= 0) throw new IllegalStateException("delete returned 0");
    }
    static void toast(android.content.Context c, String s) {
        new android.os.Handler(android.os.Looper.getMainLooper()).post(() -> Toast.makeText(c, s, Toast.LENGTH_LONG).show());
    }
}
