// 两个入口均只有文件头，绝不执行。Claude 用动态 ET_EXEC，llama-server 用 ET_DYN。
export function elf(glibc) {
  const b = Buffer.alloc(512);
  b.set([0x7f, 69, 76, 70, 2, 1, 1]);
  b.writeUInt16LE(glibc ? 2 : 3, 16);
  b.writeUInt16LE(183, 18);
  b.writeUInt32LE(1, 20);
  b.writeBigUInt64LE(64n, 32);
  b.writeUInt16LE(64, 52);
  b.writeUInt16LE(56, 54);
  b.writeUInt16LE(2, 56);
  const interp = glibc ? "/lib/ld-linux-aarch64.so.1" : "/system/bin/linker64";
  b.writeUInt32LE(3, 64);
  b.writeBigUInt64LE(256n, 72);
  b.writeBigUInt64LE(BigInt(interp.length + 1), 96);
  b.write(interp, 256);
  b.writeUInt32LE(2, 120);
  b.writeBigUInt64LE(320n, 128);
  b.writeBigUInt64LE(16n, 152);
  return b;
}
