import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const sha256 = (b) => crypto.createHash("sha256").update(b).digest("hex");

/** 读取 go-rebuild.mjs 的替换清单；打包时逐文件核对原包与重建后的哈希。 */
export function loadGoOverlay(rootArg, pkg, patchFile) {
  if (!rootArg) throw new Error("打包 golang 必须先用 devkit/go-rebuild.mjs 生成 --go-overlay（Issue #272）");
  const root = path.resolve(rootArg);
  const info = JSON.parse(fs.readFileSync(path.join(root, "rebuild-info.json"), "utf8"));
  if (info.format !== 4 || info.package !== "golang" || info.version !== pkg.version || info.debSha256 !== pkg.sha256)
    throw new Error("Go overlay 格式、版本或原包 SHA-256 与 plan 不一致");
  if (info.patchSha256 !== sha256(fs.readFileSync(patchFile)) || info.internalLink !== true ||
      info.goos !== "android" || info.goarch !== "arm64" ||
      info.runtimeArgvFix !== "android-arm64-goargs-system-linker64" ||
      info.execveFallback !== "android-arm64-eacces-system-linker64")
    throw new Error("Go overlay 已过期或目标平台不符：请按当前 go-android-loader.patch 重建");

  const files = new Map(), used = new Set();
  for (const r of Array.isArray(info.files) ? info.files : []) {
    if (typeof r.path !== "string" || !r.path.startsWith("usr/lib/go/") || path.posix.normalize(r.path) !== r.path || r.path.includes(".."))
      throw new Error(`Go overlay 非法路径：${r.path}`);
    if (files.has(r.path)) throw new Error(`Go overlay 重复路径：${r.path}`);
    const file = path.join(root, r.path);
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!st?.isFile() || st.isSymbolicLink()) throw new Error(`Go overlay 不是普通文件：${r.path}`);
    const data = fs.readFileSync(file);
    if (data.length !== r.size || sha256(data) !== r.sha256 || !/^[0-9a-f]{64}$/.test(r.originalSha256 || ""))
      throw new Error(`Go overlay 文件哈希或大小不符：${r.path}`);
    files.set(r.path, { ...r, file });
  }
  const required = [
    "bin/go", "bin/gofmt", "src/syscall/exec_unix.go", "src/syscall/exec_linux.go", "src/runtime/runtime1.go",
  ].map((p) => "usr/lib/go/" + p);
  for (const p of required) if (!files.has(p)) throw new Error(`Go overlay 缺 ${p}`);

  return {
    info,
    get count() { return used.size; },
    replace(archivePath, input) {
      const r = files.get(archivePath);
      if (!r) {
        if (/^usr\/lib\/go\/pkg\/tool\/android_arm64\/[^/]+$/.test(archivePath))
          throw new Error(`${archivePath}：Go 工具没有重建替换项`);
        return input;
      }
      if (sha256(input) !== r.originalSha256) throw new Error(`${archivePath}：原包内容与 Go overlay 记录不符`);
      const data = fs.readFileSync(r.file);
      if (data.length !== r.size || sha256(data) !== r.sha256) throw new Error(`${archivePath}：overlay 在加载后被修改`);
      used.add(archivePath);
      return data;
    },
    finish() {
      const unused = [...files.keys()].filter((p) => !used.has(p));
      if (unused.length) throw new Error(`Go overlay 有未使用的替换项：${unused.slice(0, 5).join(", ")}`);
    },
  };
}
