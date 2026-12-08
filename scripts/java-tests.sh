#!/bin/sh
# Java 侧的纯逻辑回归（不依赖安卓运行时）：Ed25519 验签向量、特权命令确认规则、硬件密钥认证验链。
# 编译产物放私有缓存目录，不进仓库。用法：sh scripts/java-tests.sh
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"
OUT=$(mktemp -d "${TMPDIR:-/tmp}/cccodroid-java-tests.XXXXXX")
trap 'rm -rf "$OUT"' EXIT
case "$(uname -s 2>/dev/null || echo)" in
  MINGW*|MSYS*|CYGWIN*)
    W_OUT=$(cygpath -w "$OUT")
    wpath() { cygpath -w "$1"; }
    CP_SEP=";"
    ;;
  *)
    W_OUT="$OUT"
    wpath() { printf '%s\n' "$1"; }
    CP_SEP=":"
    ;;
esac
javac -encoding UTF-8 --release 8 -nowarn -d "$W_OUT" "$(wpath "$ROOT/android/tests/stub/android/util/Base64.java")" "$(wpath "$ROOT/android/java/ag/nyavity/Ed25519.java")" "$(wpath "$ROOT/android/tests/ag/nyavity/Ed25519Vectors.java")"
java -cp "$W_OUT" ag.nyavity.Ed25519Vectors
javac -encoding UTF-8 --release 8 -nowarn -d "$W_OUT" "$(wpath "$ROOT/android/java/ag/nyavity/PrivRules.java")" "$(wpath "$ROOT/android/tests/ag/nyavity/PrivRulesTest.java")"
java -cp "$W_OUT" ag.nyavity.PrivRulesTest
javac -encoding UTF-8 --release 8 -nowarn -d "$W_OUT" "$(wpath "$ROOT/android/java/ag/nyavity/NoAskDuration.java")" "$(wpath "$ROOT/android/tests/ag/nyavity/NoAskDurationTest.java")"
java -cp "$W_OUT" ag.nyavity.NoAskDurationTest
javac -encoding UTF-8 --release 8 -nowarn -d "$W_OUT" "$(wpath "$ROOT/android/java/ag/nyavity/KeyAttest.java")" "$(wpath "$ROOT/android/tests/ag/nyavity/KeyAttestTest.java")"
java -cp "$W_OUT" ag.nyavity.KeyAttestTest
javac -encoding UTF-8 --release 8 -nowarn -d "$W_OUT" "$(wpath "$ROOT/android/java/ag/nyavity/SplitPairing.java")" "$(wpath "$ROOT/android/tests/ag/nyavity/SplitPairingTest.java")"
java -cp "$W_OUT" ag.nyavity.SplitPairingTest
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
  W_AJAR=$(wpath "$AJAR")
  SHIZ_CP=""
  for J in "$ROOT"/third_party/shizuku/*.jar; do
    SHIZ_CP="${SHIZ_CP:+$SHIZ_CP$CP_SEP}$(wpath "$J")"
  done
  CP_SHZ="$W_AJAR$CP_SEP$SHIZ_CP"
  CP_FULL="$W_OUT$CP_SEP$W_AJAR$CP_SEP$SHIZ_CP"
  JCP="$W_OUT$CP_SEP$W_AJAR"
  JAVA_SRCS=""
  for JF in $(find "$ROOT/android/java" -name '*.java' | sort); do
    JAVA_SRCS="$JAVA_SRCS $(wpath "$JF")"
  done
  javac -encoding UTF-8 --release 8 -nowarn -d "$W_OUT" -cp "$CP_SHZ" $JAVA_SRCS "$(wpath "$ROOT/android/tests/ag/nyavity/WhatsNewPickTest.java")"
  java -cp "$JCP" ag.nyavity.WhatsNewPickTest
  for T in Stab2LHostTest InstallerCarryTest DeviceToolsUrlTest A11yProtectedPackageTest UpdaterDevkitStagedTest Wave3SecurityTest Wave5AndroidTest; do
    javac -encoding UTF-8 --release 8 -nowarn -d "$W_OUT" -cp "$CP_FULL" "$(wpath "$ROOT/android/tests/ag/nyavity/${T}.java")"
    java -cp "$JCP" "ag.nyavity.${T}"
  done
else
  if [ "${ALLOW_NO_ANDROID_JAR:-0}" = "1" ] && [ "${CI:-}" != "true" ] && [ "${GITHUB_ACTIONS:-}" != "true" ]; then
    echo "⚠ 跳过依赖 android.jar 的 Java 测试（ALLOW_NO_ANDROID_JAR=1，仅限本机）" >&2
  else
    echo "✗ 找不到 android.jar（请设置 ANDROID_JAR 或 ANDROID_SDK_ROOT；本机临时跳过需显式设置 ALLOW_NO_ANDROID_JAR=1）" >&2
    exit 1
  fi
fi
