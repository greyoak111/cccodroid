package cc.codroid;

import cc.codroid.PrivApprovalQueue.Result;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;

/** 直接驱动 Priv 使用的队列。单调时钟可控，线程间通过闩锁和实际队列深度同步。 */
public final class PrivApprovalQueueTest {
    private static int checks;
    private final AtomicBoolean foreground = new AtomicBoolean(true), auto = new AtomicBoolean();
    private final AtomicLong now = new AtomicLong(1000);
    private final PrivApprovalQueue queue = new PrivApprovalQueue(now::get, foreground::get, auto::get);
    private final CountDownLatch opened = new CountDownLatch(1), answer = new CountDownLatch(1);
    private final AtomicInteger dialogs = new AtomicInteger();
    private static final String KEY = "id 2>/dev/null";

    private static void check(boolean ok, String message) {
        if (!ok) throw new AssertionError(message);
        checks++;
    }

    private static FutureTask<Result> start(java.util.concurrent.Callable<Result> body) {
        FutureTask<Result> task = new FutureTask<>(body);
        Thread t = new Thread(task);
        t.setDaemon(true);
        t.start();
        return task;
    }

    private FutureTask<Result> first(int how) throws Exception {
        FutureTask<Result> task = start(() -> queue.request(true, "A", KEY, deadline -> {
            dialogs.incrementAndGet();
            opened.countDown();
            if (!answer.await(5, TimeUnit.SECONDS)) throw new AssertionError("首个弹窗未收到回答");
            return Result.fromAnswer(how);
        }));
        check(opened.await(3, TimeUnit.SECONDS), "首个弹窗未显示");
        return task;
    }

    private void waitSize(int expected) throws Exception {
        long end = System.nanoTime() + TimeUnit.SECONDS.toNanos(3);
        while (queue.size() != expected && System.nanoTime() < end) Thread.sleep(1);
        check(queue.size() == expected, "队列深度应为 " + expected);
    }

    private void pair(int how, String session, String key, boolean self, boolean enableAuto, Result expected) throws Exception {
        FutureTask<Result> one = first(how);
        FutureTask<Result> two = start(() -> queue.request(!self, session, key, deadline -> {
            dialogs.incrementAndGet();
            return Result.fromAnswer(1);
        }));
        waitSize(2);
        check(dialogs.get() == 1 && !two.isDone(), "第二条请求必须等待");
        auto.set(enableAuto);
        answer.countDown();
        check(one.get(3, TimeUnit.SECONDS) == Result.fromAnswer(how), "第一条授权结果不符");
        check(two.get(3, TimeUnit.SECONDS) == expected, "第二条授权来源不符 " + expected);
        check(dialogs.get() == (expected == Result.ONCE ? 2 : 1), "重复或遗漏弹窗");
        check(queue.size() == 0, "队列未清空");
        if (expected == Result.COMMAND) {
            now.addAndGet(600_000L);
            check(queue.request(true, null, key, d -> Result.DENIED) == Result.DENIED, "十分钟到期后必须重问");
        }
    }

    private void budget() throws Exception {
        FutureTask<Result> one = first(0);
        AtomicLong remaining = new AtomicLong();
        FutureTask<Result> two = start(() -> queue.request(true, "A", KEY, deadline -> {
            remaining.set(deadline - now.get());
            now.addAndGet(1001);
            return Result.fromAnswer(3);
        }));
        waitSize(2);
        now.addAndGet(59_000L);
        answer.countDown();
        check(one.get(3, TimeUnit.SECONDS) == Result.DENIED, "用户拒绝");
        check(two.get(3, TimeUnit.SECONDS) == Result.TIMEOUT && remaining.get() == 1000, "排队和作答应共用 60 秒");
        check(queue.request(true, "A", KEY, d -> Result.DENIED) == Result.DENIED, "迟到回答不得写入会话授权");
    }

    private void background() throws Exception {
        FutureTask<Result> one = first(3);
        FutureTask<Result> two = start(() -> queue.request(true, "A", KEY, d -> Result.ONCE));
        waitSize(2);
        foreground.set(false);
        check(queue.request(true, null, null, d -> Result.ONCE) == Result.BACKGROUND, "后台不入队");
        check(two.get(3, TimeUnit.SECONDS) == Result.BACKGROUND && queue.size() == 1, "排队期间转后台");
        answer.countDown();
        one.get(3, TimeUnit.SECONDS);
    }

    private void capacityAndOrder() throws Exception {
        FutureTask<Result> one = first(1);
        List<Integer> order = new ArrayList<>();
        List<FutureTask<Result>> jobs = new ArrayList<>();
        for (int i = 1; i < PrivApprovalQueue.CAPACITY; i++) {
            int pos = i;
            jobs.add(start(() -> queue.request(false, null, null, d -> {
                order.add(pos);
                return Result.ONCE;
            })));
            waitSize(i + 1);
        }
        check(queue.request(false, null, null, d -> Result.ONCE) == Result.FULL, "第 17 个请求拒绝");
        jobs.get(2).cancel(true);
        waitSize(PrivApprovalQueue.CAPACITY - 1);
        answer.countDown();
        one.get(3, TimeUnit.SECONDS);
        for (FutureTask<Result> job : jobs) if (!job.isCancelled()) job.get(3, TimeUnit.SECONDS);
        for (int i = 0; i < order.size(); i++) check(order.get(i) == (i < 2 ? i + 1 : i + 2), "确认顺序不符");
        check(queue.size() == 0 && order.size() == PrivApprovalQueue.CAPACITY - 2, "队列中断清理");
    }

    public static void main(String[] args) throws Exception {
        PrivApprovalQueue q = new PrivApprovalQueueTest().queue;
        check(!q.request(false, "A", KEY, d -> Result.fromAnswer(3)).allowed(), "自保护命令不能授予会话权限");
        check(!q.request(true, null, null, d -> Result.fromAnswer(2)).allowed(), "不能授予未提供的限时选项");
        check(!Result.fromAnswer(4).allowed(), "未知回答必须拒绝");
        check(Result.SESSION.allowed() && "本会话已允许".equals(Result.SESSION.audit), "会话授权审计归属");
        new PrivApprovalQueueTest().pair(3, "A", "other", false, false, Result.SESSION);
        new PrivApprovalQueueTest().pair(2, "B", KEY, false, false, Result.COMMAND);
        new PrivApprovalQueueTest().pair(1, "A", KEY, false, true, Result.AUTO);
        new PrivApprovalQueueTest().pair(3, "B", KEY, false, false, Result.ONCE);
        new PrivApprovalQueueTest().pair(2, "A", "other", false, false, Result.ONCE);
        new PrivApprovalQueueTest().pair(3, "A", KEY, true, true, Result.ONCE);
        new PrivApprovalQueueTest().pair(2, "A", KEY, true, false, Result.ONCE);
        new PrivApprovalQueueTest().budget();
        new PrivApprovalQueueTest().background();
        new PrivApprovalQueueTest().capacityAndOrder();
        System.out.println("PrivApprovalQueueTest OK (" + checks + " checks)");
    }
}
