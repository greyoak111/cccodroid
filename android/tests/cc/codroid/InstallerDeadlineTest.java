package cc.codroid;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/** 确定性模拟 chunked 流读锁：close、disconnect 以及 read 都要等到测试主动放行。 */
public final class InstallerDeadlineTest {
    private static final class Stalled extends HttpURLConnection {
        final CountDownLatch release = new CountDownLatch(1);
        final CountDownLatch entered = new CountDownLatch(1);
        final CountDownLatch closed = new CountDownLatch(1);
        final boolean header;

        Stalled(boolean header) throws Exception {
            super(new URL("http://localhost/manifest"));
            this.header = header;
        }
        private synchronized void stall() {
            entered.countDown();
            while (release.getCount() > 0) {
                try {
                    if (!release.await(4, TimeUnit.SECONDS)) throw new AssertionError("caller waited for I/O cleanup");
                } catch (InterruptedException ignored) { /* 模拟不响应中断的读锁 */ }
            }
        }
        @Override public void connect() {}
        @Override public boolean usingProxy() { return false; }
        @Override public synchronized void disconnect() { closed.countDown(); }
        @Override public int getResponseCode() { if (header) stall(); return 200; }
        @Override public long getContentLengthLong() { return -1; }
        @Override public InputStream getInputStream() {
            return new InputStream() {
                @Override public int read() { stall(); return -1; }
                @Override public void close() { disconnect(); }
            };
        }
    }

    private static void checkDeadline(Stalled connection) throws Exception {
        long start = System.nanoTime();
        try {
            Installer.readStreamWithDeadline(null, null, connection, 64, start + TimeUnit.MILLISECONDS.toNanos(200));
            throw new AssertionError("deadline omitted");
        } catch (IOException expected) {
            long elapsed = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start);
            if (connection.entered.getCount() != 0 || elapsed < 140 || elapsed > 1200
                    || !expected.getMessage().contains("超时")) throw new AssertionError("deadline " + elapsed, expected);
        }
    }

    public static void main(String[] args) throws Exception {
        Stalled body = new Stalled(false), headers = new Stalled(true);
        try {
            checkDeadline(body);
            checkDeadline(headers);
            byte[] data = {1, 2, 3};
            if (Installer.readStreamWithDeadline(new ByteArrayInputStream(data), null, null, 3,
                    System.nanoTime() + TimeUnit.SECONDS.toNanos(1)).length != 3) throw new AssertionError();
            try {
                Installer.readStreamWithDeadline(new ByteArrayInputStream(data), null, null, 2,
                        System.nanoTime() + TimeUnit.SECONDS.toNanos(1));
                throw new AssertionError("body limit omitted");
            } catch (IOException expected) {
                if (!expected.getMessage().contains("响应太大")) throw expected;
            }
        } finally {
            body.release.countDown();
            headers.release.countDown();
        }
        if (!body.closed.await(2, TimeUnit.SECONDS) || !headers.closed.await(2, TimeUnit.SECONDS))
            throw new AssertionError("missing cleanup");
        System.out.println("InstallerDeadlineTest OK (blocked body, headers, cleanup, size limit)");
    }
}
