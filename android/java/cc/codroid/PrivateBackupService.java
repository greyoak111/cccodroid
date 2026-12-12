package cc.codroid;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.os.Build;
import android.os.Bundle;
import android.os.IBinder;
import android.widget.Toast;
import java.io.File;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

/** 一次性独立进程：等主进程死亡，再在跨进程文件锁内切换；结束后自身也退出，不复用缓存进程。 */
public final class PrivateBackupService extends Service {
    static final String EXTRA_DEATH = "death", EXTRA_RELAUNCH = "relaunch", EXTRA_WORK = "work",
        EXTRA_ROOTS = "roots", EXTRA_HARDLINKS = "hardlinks", EXTRA_PID = "pid";
    private static final AtomicBoolean STARTED = new AtomicBoolean();

    @Override public void onCreate() {
        super.onCreate();
        Tr.init(this);
        NotificationManager nm = getSystemService(NotificationManager.class);
        nm.createNotificationChannel(new NotificationChannel("private-backup", Tr.t("导入并恢复私有备份"), NotificationManager.IMPORTANCE_LOW));
        Notification n = new Notification.Builder(this, "private-backup")
            .setSmallIcon(android.R.drawable.stat_sys_upload_done)
            .setContentTitle("cccodroid").setContentText(Tr.t("正在切换恢复后的私有数据…")).setOngoing(true).build();
        if (Build.VERSION.SDK_INT >= 34) startForeground(94, n, 0x40000000 /* FOREGROUND_SERVICE_TYPE_SPECIAL_USE */);
        else startForeground(94, n);
    }

    @Override public IBinder onBind(Intent intent) { return null; }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (!STARTED.compareAndSet(false, true)) return START_NOT_STICKY;
        if (intent == null) { STARTED.set(false); stopSelf(); return START_NOT_STICKY; }
        final Bundle extras = intent.getExtras();
        final IBinder death = extras == null ? null : extras.getBinder(EXTRA_DEATH);
        final PendingIntent relaunch = extras == null ? null : (PendingIntent) extras.getParcelable(EXTRA_RELAUNCH);
        final String path = intent.getStringExtra(EXTRA_WORK);
        final String[] roots = intent.getStringArrayExtra(EXTRA_ROOTS);
        final int hardlinks = intent.getIntExtra(EXTRA_HARDLINKS, 0), mainPid = intent.getIntExtra(EXTRA_PID, 0);
        new Thread(() -> execute(path, roots, hardlinks, mainPid, death, relaunch), "private-backup-commit").start();
        return START_NOT_STICKY;
    }

    private void execute(String path, String[] names, int hardlinks, int mainPid, IBinder death, PendingIntent relaunch) {
        File root = new File(getApplicationInfo().dataDir);
        try {
            // 从等待主进程死亡一直到提交/回滚收口都持锁；30 秒兜底 Activity 只能等，不能并发搬目录。
            PrivateBackupStore.withLock(root, () -> executeLocked(root, path, names, hardlinks, mainPid, death));
        } catch (Exception e) {
            say(Tr.f("备份操作失败：{0}", e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage()));
        } finally {
            if (relaunch != null) {
                try {
                    relaunch.send();
                    android.app.AlarmManager am = getSystemService(android.app.AlarmManager.class);
                    if (am != null) am.cancel(relaunch);   // 已立即拉起，撤掉 30 秒兜底，避免二次重启
                } catch (Exception ignored) {}             // 发送失败则保留兜底；用户也能手动打开
            }
            stopSelf();
            // stopSelf 不等于立刻杀死进程。这个进程只执行一次，禁止 Android 复用它吞掉第二次 STARTED 请求。
            android.os.Process.killProcess(android.os.Process.myPid()); System.exit(0);
        }
    }

    private void executeLocked(File root, String path, String[] names, int hardlinks, int mainPid, IBinder death) {
        try {
            if (path == null || names == null || names.length == 0 || names.length > PrivateBackupStore.MAX_ROOTS || death == null)
                throw new java.io.IOException("恢复交接参数不完整");
            File workRoot = new File(root, PrivateBackupStore.WORK_NAME).getCanonicalFile();
            File dir = new File(path).getCanonicalFile();
            if (!workRoot.equals(dir.getParentFile()) || !dir.getName().startsWith("restore-")
                    || !new File(dir, "journal.bin").isFile() || !new File(dir, "payload").isDirectory())
                throw new java.io.IOException("恢复交接路径无效");

            CountDownLatch gone = new CountDownLatch(1);
            try {
                death.linkToDeath(gone::countDown, 0);
                if (!death.isBinderAlive()) gone.countDown();
            } catch (android.os.RemoteException alreadyDead) { gone.countDown(); }
            if (!gone.await(15, TimeUnit.SECONDS)) {
                // 正常路径主进程会立即自杀；若厂商 ROM 拖延退出，只结束同一个 uid 的明确调用方，再确认一次死亡。
                if (mainPid > 0) android.os.Process.sendSignal(mainPid, 9);
                if (!gone.await(5, TimeUnit.SECONDS)) throw new java.io.IOException("主进程尚未退出，取消恢复切换");
            }

            PrivateBackupStore.Work work = new PrivateBackupStore.Work(dir, new File(dir, "payload"), new ArrayList<>(Arrays.asList(names)));
            PrivateBackupStore.commitLocked(work, null);
            try { PrivateBackupStore.finishCommittedLocked(root, work); }
            catch (Exception deferred) { android.util.Log.w("cccodroid-backup", "旧数据留底留待下次启动"); }
            String note = hardlinks > 0 ? Tr.f("；{0} 处硬链因系统限制按同内容独立文件恢复", hardlinks) : "";
            say(Tr.t("恢复完成，应用即将重启；旧数据已留底") + note);
        } catch (Exception e) {
            android.util.Log.w("cccodroid-backup", "独立恢复失败（" + e.getClass().getSimpleName() + "）");
            String detail = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
            if (detail.length() > 500) detail = detail.substring(0, 500);
            try { PrivateBackupStore.recoverPendingLocked(root); }
            catch (Exception recovery) { detail += Tr.t("；恢复事务清理失败，请重启应用且不要继续使用"); }
            say(Tr.f("备份操作失败：{0}", detail));
        }
    }

    /** Toast 先交给主线程并入系统队列再结束本进程，避免异步 post 尚未执行就被杀。 */
    private void say(String text) {
        CountDownLatch shown = new CountDownLatch(1);
        new android.os.Handler(getMainLooper()).post(() -> {
            try { Toast.makeText(getApplicationContext(), text, Toast.LENGTH_LONG).show(); }
            finally { shown.countDown(); }
        });
        try { shown.await(2, TimeUnit.SECONDS); }
        catch (InterruptedException e) { Thread.currentThread().interrupt(); }
    }

    @Override public void onDestroy() { STARTED.set(false); stopForeground(true); super.onDestroy(); }
}
