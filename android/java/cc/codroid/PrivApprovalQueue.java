package cc.codroid;

import java.util.ArrayDeque;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.BooleanSupplier;
import java.util.function.LongSupplier;

/** 原生确认请求按入队顺序处理，等待和用户作答共享同一截止时间。 */
final class PrivApprovalQueue {
    static final int CAPACITY = 16; // 含正在显示的确认框
    static final long TIMEOUT_MS = 60_000L;
    private static final long TRUST_MS = 10 * 60_000L;

    enum Result {
        ONCE, GRANT_COMMAND, GRANT_SESSION,
        AUTO("免确认"), SESSION("本会话已允许"), COMMAND("同一命令已允许"),
        DENIED, BACKGROUND, FULL, TIMEOUT, INTERRUPTED, TOO_LONG;

        final String audit;
        Result() { this(""); }
        Result(String audit) { this.audit = audit; }
        boolean allowed() {
            return this == ONCE || this == GRANT_COMMAND || this == GRANT_SESSION
                || this == AUTO || this == SESSION || this == COMMAND;
        }
        static Result fromAnswer(int how) {
            return how == 1 ? ONCE : how == 2 ? GRANT_COMMAND : how == 3 ? GRANT_SESSION : DENIED;
        }
    }

    interface Prompt {
        Result show(long deadline) throws InterruptedException;
    }

    private final ArrayDeque<Object> pending = new ArrayDeque<>();
    private final ConcurrentHashMap<String, Long> trust = new ConcurrentHashMap<>();
    private final Set<String> sessions = ConcurrentHashMap.newKeySet();
    private final LongSupplier clock;
    private final BooleanSupplier foreground, noAsk;

    PrivApprovalQueue(LongSupplier clock, BooleanSupplier foreground, BooleanSupplier noAsk) {
        this.clock = clock;
        this.foreground = foreground;
        this.noAsk = noAsk;
    }

    int size() {
        synchronized (pending) { return pending.size(); }
    }

    private Result authorized(String session, String trustKey) {
        if (noAsk.getAsBoolean()) return Result.AUTO;
        if (session != null && sessions.contains(session)) return Result.SESSION;
        Long until = trustKey == null ? null : trust.get(trustKey);
        return until != null && clock.getAsLong() < until ? Result.COMMAND : null;
    }

    /** 只有非自保护的 exec 可复用授权。其他原生操作始终逐次确认。 */
    Result request(boolean allowReuse, String session, String trustKey, Prompt prompt) {
        // 已授权的后台执行延续原有行为。需要弹窗的请求必须在前台入队。
        Result prior = allowReuse ? authorized(session, trustKey) : null;
        if (prior != null) return prior;
        if (!foreground.getAsBoolean()) return Result.BACKGROUND;
        long deadline = clock.getAsLong() + TIMEOUT_MS;
        Object ticket = new Object();
        synchronized (pending) {
            if (pending.size() >= CAPACITY) return Result.FULL;
            pending.addLast(ticket);
        }
        try {
            // 队首在用户作答及授权写入期间保留位置。锁内不调用系统服务或等待弹窗。
            for (;;) {
                synchronized (pending) {
                    long left = deadline - clock.getAsLong();
                    if (left <= 0) return Result.TIMEOUT;
                    if (pending.getFirst() == ticket) break;
                    pending.wait(Math.min(left, 500L));
                }
                if (!foreground.getAsBoolean()) return Result.BACKGROUND;
            }
            if (!foreground.getAsBoolean()) return Result.BACKGROUND;
            Result updated = allowReuse ? authorized(session, trustKey) : null;
            if (clock.getAsLong() >= deadline) return Result.TIMEOUT;
            if (updated != null) return updated;
            Result answer = prompt.show(deadline);
            if (clock.getAsLong() >= deadline) return Result.TIMEOUT;
            if (answer == Result.GRANT_COMMAND) {
                if (!allowReuse || trustKey == null) return Result.DENIED;
                if (trust.size() > 64) trust.clear();
                trust.put(trustKey, clock.getAsLong() + TRUST_MS);
            }
            if (answer == Result.GRANT_SESSION) {
                if (!allowReuse || session == null) return Result.DENIED;
                if (sessions.size() > 64) sessions.clear();
                sessions.add(session);
            }
            return answer;
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return Result.INTERRUPTED;
        } finally {
            synchronized (pending) {
                pending.remove(ticket);
                pending.notifyAll();
            }
        }
    }
}
