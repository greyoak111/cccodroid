#!/system/bin/sh
# 下载 / 更新 / 校验官方 Antigravity CLI（agy）
SELF=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
APP=$(CDPATH= cd -- "$SELF/.." && pwd)
JS="$SELF/install-agy.mjs"
NODE=${PREFIX:+$PREFIX/bin/node}
[ -x "$NODE" ] || NODE=$(command -v node 2>/dev/null)
if [ -x "$APP/lib/execpath.cjs" ]; then
  NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--require $APP/lib/execpath.cjs"
  export NODE_OPTIONS
fi
if [ "$CCAPP_EXEC" = "loader" ] && [ -z "$LD_PRELOAD" ] && [ -e /system/bin/linker64 ] && [ -e "$NODE" ]; then
  exec /system/bin/linker64 "$NODE" "$JS" "$@"
fi
exec "$NODE" "$JS" "$@"
