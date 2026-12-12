#!/bin/sh
# 第二轮 Android/C 边界回归；编译参数与 gateway/tests/wave5-native.test.mjs 的现有 clang 门禁一致。
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../../.." && pwd)
OUT=$(mktemp -d "${TMPDIR:-/tmp}/cccodroid-native-boundaries.XXXXXX")
trap 'rm -rf "$OUT"' EXIT HUP INT TERM
CC=${CC:-clang}
case $(uname -m) in
  aarch64|arm64) ;;
  *) printf 'SKIP second-round native runtime checks: need aarch64, got %s\n' "$(uname -m)"; exit 0 ;;
esac
"$CC" -Wall -Wextra -Werror -O2 \
  -o "$OUT/second-round-boundaries" "$ROOT/android/tests/native/second-round-boundaries.c"
"$OUT/second-round-boundaries"
