#!/bin/sh
# Java 侧的纯逻辑回归（不依赖安卓运行时）：Ed25519 验签向量、特权命令确认规则、硬件密钥认证验链。
# 编译产物放私有缓存目录，不进仓库。用法：sh scripts/java-tests.sh
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"
OUT=$(mktemp -d "${TMPDIR:-/tmp}/cccodroid-java-tests.XXXXXX")
trap 'rm -rf "$OUT"' EXIT
javac -encoding UTF-8 -nowarn -d "$OUT" "$ROOT/android/tests/stub/android/util/Base64.java" "$ROOT/android/java/cc/codroid/Ed25519.java" "$ROOT/android/tests/cc/codroid/Ed25519Vectors.java"
java -cp "$OUT" cc.codroid.Ed25519Vectors
javac -encoding UTF-8 -nowarn -d "$OUT" "$ROOT/android/java/cc/codroid/PrivRules.java" "$ROOT/android/tests/cc/codroid/PrivRulesTest.java"
java -cp "$OUT" cc.codroid.PrivRulesTest
javac -encoding UTF-8 -nowarn -d "$OUT" "$ROOT/android/java/cc/codroid/PrivApprovalQueue.java" "$ROOT/android/tests/cc/codroid/PrivApprovalQueueTest.java"
java -cp "$OUT" cc.codroid.PrivApprovalQueueTest
javac -encoding UTF-8 -nowarn -d "$OUT" "$ROOT/android/java/cc/codroid/NoAskDuration.java" "$ROOT/android/tests/cc/codroid/NoAskDurationTest.java"
java -cp "$OUT" cc.codroid.NoAskDurationTest
javac -encoding UTF-8 -nowarn -d "$OUT" "$ROOT/android/java/cc/codroid/KeyAttest.java" "$ROOT/android/tests/cc/codroid/KeyAttestTest.java"
java -cp "$OUT" cc.codroid.KeyAttestTest
javac -encoding UTF-8 -nowarn -d "$OUT" "$ROOT/android/java/cc/codroid/SplitPairing.java" "$ROOT/android/tests/cc/codroid/SplitPairingTest.java"
java -cp "$OUT" cc.codroid.SplitPairingTest
javac -encoding UTF-8 -nowarn -d "$OUT" "$ROOT/android/java/cc/codroid/PrivateBackupStore.java" "$ROOT/android/tests/cc/codroid/PrivateBackupStoreTest.java" "$ROOT/android/tests/cc/codroid/PrivateBackupStoreMemoryTest.java" "$ROOT/android/tests/cc/codroid/PrivateBackupStoreLockTest.java"
java -cp "$OUT" cc.codroid.PrivateBackupStoreTest
java -Xmx32m -cp "$OUT" cc.codroid.PrivateBackupStoreMemoryTest
java -cp "$OUT" cc.codroid.PrivateBackupStoreLockTest
# 更新说明挑版本：WhatsNew 引了安卓类，编译要 android.jar（平板 ~/.bldtools，或 ANDROID_JAR）；pick 本身不碰安卓接口
# 若调用方显式指定了 ANDROID_JAR，则不再回退扫描系统默认 SDK 目录，避免错误路径被静默吞掉
AJAR=${ANDROID_JAR:-$HOME/.bldtools/android.jar}
if [ -z "${ANDROID_JAR:-}" ] && [ ! -f "$AJAR" ]; then
  for SDKD in "${ANDROID_SDK_ROOT:-}" "${ANDROID_HOME:-}" "$HOME/Android/Sdk" "$HOME/Library/Android/sdk" /usr/local/lib/android/sdk; do
    [ -n "$SDKD" ] && [ -d "$SDKD/platforms" ] || continue
    CAND=$(node -e 'const fs=require("fs"),p=require("path"),d=process.argv[1];try{const xs=fs.readdirSync(d).filter(x=>/^android-\d+$/.test(x)&&fs.existsSync(p.join(d,x,"android.jar"))).sort((a,b)=>+a.slice(8)-+b.slice(8));if(xs.length)process.stdout.write(p.join(d,xs[xs.length-1],"android.jar"))}catch{}' "$SDKD/platforms" 2>/dev/null || true)
    if [ -n "$CAND" ] && [ -f "$CAND" ]; then AJAR="$CAND"; break; fi
  done
fi
if [ -f "$AJAR" ]; then
  javac -encoding UTF-8 -nowarn -d "$OUT" -cp "$AJAR:$(ls "$ROOT"/third_party/shizuku/*.jar | tr '\n' ':')" $(find "$ROOT/android/java" -name '*.java') "$ROOT/android/tests/cc/codroid/WhatsNewPickTest.java"
  java -cp "$OUT:$AJAR" cc.codroid.WhatsNewPickTest
  # 第二份稳定性报告 l 组（BUG-A01/A02/A03/A04/A05 的纯逻辑；只调基本类型判断，不碰安卓运行时）
  javac -encoding UTF-8 -nowarn -d "$OUT" -cp "$OUT:$AJAR" "$ROOT/android/tests/cc/codroid/Stab2LHostTest.java"
  java -cp "$OUT:$AJAR" cc.codroid.Stab2LHostTest
  # 05-工具包重装丢组件：同一版重装时组件自己 dpkg 包清单里的文件要跟着搬（只造 MANIFEST，不碰 org.json）
  javac -encoding UTF-8 -nowarn -d "$OUT" -cp "$OUT:$AJAR" "$ROOT/android/tests/cc/codroid/InstallerCarryTest.java"
  java -cp "$OUT:$AJAR" cc.codroid.InstallerCarryTest
  # DeviceTools 两条打开 URL 路径统一严格校验（safeHttpUri / isSafeHttpUrl）
  javac -encoding UTF-8 -nowarn -d "$OUT" -cp "$OUT:$AJAR" "$ROOT/android/tests/cc/codroid/DeviceToolsUrlTest.java"
  java -cp "$OUT:$AJAR" cc.codroid.DeviceToolsUrlTest
  javac -encoding UTF-8 -nowarn -d "$OUT" -cp "$OUT:$AJAR" "$ROOT/android/tests/cc/codroid/A11yProtectedPackageTest.java"
  java -cp "$OUT:$AJAR" cc.codroid.A11yProtectedPackageTest
  javac -encoding UTF-8 -nowarn -d "$OUT" -cp "$OUT:$AJAR" "$ROOT/android/tests/cc/codroid/UpdaterDevkitStagedTest.java"
  java -cp "$OUT:$AJAR" cc.codroid.UpdaterDevkitStagedTest
  javac -encoding UTF-8 -nowarn -d "$OUT" -cp "$OUT:$AJAR" "$ROOT/android/tests/cc/codroid/Wave3SecurityTest.java"
  java -cp "$OUT:$AJAR" cc.codroid.Wave3SecurityTest
  javac -encoding UTF-8 -nowarn -d "$OUT" -cp "$OUT:$AJAR" "$ROOT/android/tests/cc/codroid/Wave5AndroidTest.java"
  java -cp "$OUT:$AJAR" cc.codroid.Wave5AndroidTest
  # #277 侧栏 Web 入口：严格 URL 白名单、独立进程与数据目录、逐次导航校验
  javac -encoding UTF-8 -nowarn -d "$OUT" -cp "$OUT:$AJAR" "$ROOT/android/tests/cc/codroid/WebToolUrlTest.java"
  java -cp "$OUT:$AJAR" cc.codroid.WebToolUrlTest
  # Ed25519 签名热更新：真实验签、整树 FILES 严核、软链/多文件/解封口拦截、防回滚水位线与基座升级退役
  javac -encoding UTF-8 -nowarn -d "$OUT" -cp "$OUT:$AJAR" "$ROOT/android/tests/cc/codroid/HotPatchTest.java"
  java -cp "$OUT:$AJAR" cc.codroid.HotPatchTest
  javac -encoding UTF-8 -nowarn -d "$OUT" -cp "$OUT:$AJAR" "$ROOT/android/tests/cc/codroid/InstallerDeadlineTest.java"
  java -cp "$OUT:$AJAR" cc.codroid.InstallerDeadlineTest
  mkdir -p "$OUT/ustub"
  javac -encoding UTF-8 -nowarn -d "$OUT/ustub" -cp "$OUT:$AJAR" $(find "$ROOT/android/tests/ustub" -name '*.java') "$ROOT/android/tests/cc/codroid/UpdaterApkSessionTest.java"
  java -cp "$OUT/ustub:$OUT:$AJAR" cc.codroid.UpdaterApkSessionTest
else
  if [ "${ALLOW_NO_ANDROID_JAR:-0}" = "1" ] && [ "${CI:-}" != "true" ] && [ "${GITHUB_ACTIONS:-}" != "true" ]; then
    echo "⚠ 跳过依赖 android.jar 的 Java 测试（ALLOW_NO_ANDROID_JAR=1，仅限本机）" >&2
  else
    echo "✗ 找不到 android.jar（请设置 ANDROID_JAR 或 ANDROID_SDK_ROOT；本机临时跳过需显式设置 ALLOW_NO_ANDROID_JAR=1）" >&2
    exit 1
  fi
fi
