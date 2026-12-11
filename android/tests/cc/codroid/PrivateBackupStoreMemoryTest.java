package cc.codroid;

import java.io.File;
import java.io.FileOutputStream;
import java.io.FileInputStream;
import java.nio.file.Files;
import java.util.Arrays;

/** 64 MiB 文件放进 32 MiB 堆跑：防止退回 SunJCE 那种整文件累积到 doFinal 的假流式解密。 */
public final class PrivateBackupStoreMemoryTest {
    public static void main(String[] args) throws Exception {
        File tmp = Files.createTempDirectory("cc-backup-memory-").toFile();
        try {
            File source = new File(tmp, "source"), restored = new File(tmp, "restored"), archive = new File(tmp, "archive.ccbak");
            File large = new File(source, "files/home/large.bin");
            if (!large.getParentFile().mkdirs()) throw new AssertionError("建不了测试目录");
            byte[] buf = new byte[1 << 20];
            try (FileOutputStream out = new FileOutputStream(large)) {
                for (int i = 0; i < 64; i++) { Arrays.fill(buf, (byte) i); out.write(buf); }
                out.getFD().sync();
            }
            char[] pass = "memory-test-only-password".toCharArray();
            PrivateBackupStore.Metadata meta = new PrivateBackupStore.Metadata("cc.codroid", "0.0-test", "arm64-v8a", 1);
            try (FileOutputStream out = new FileOutputStream(archive)) {
                PrivateBackupStore.exportTree(source, out, pass, meta, null);
                out.getFD().sync();
            }
            PrivateBackupStore.Work work;
            try (FileInputStream in = new FileInputStream(archive)) {
                work = PrivateBackupStore.stage(in, restored, pass, "cc.codroid", "arm64-v8a", null);
            }
            File copy = new File(work.payload, "files/home/large.bin");
            if (copy.length() != 64L << 20) throw new AssertionError("恢复大小不符");
            try (java.io.RandomAccessFile r = new java.io.RandomAccessFile(copy, "r")) {
                r.seek((63L << 20) + 17);
                if (r.readUnsignedByte() != 63) throw new AssertionError("末块内容不符");
            }
            Arrays.fill(pass, '\0'); Arrays.fill(buf, (byte) 0);
            System.out.println("✓ PrivateBackupStoreMemoryTest：32 MiB 堆完成 64 MiB 分块导出/恢复");
        } finally { PrivateBackupStore.deleteTree(tmp); }
    }
}
