---
name: nyavity-android-su
description: 在设备与权限中启用 Root（su）模式时使用：说明可以通过 su -c 调用常见 Android 特权命令及可执行的操作范围。
---

# Nyavity Android Root (`su`) 特权命令指南

当前设备在「设置 → 设备与权限」中已启用 **Root（`su`）模式**。在需要系统级信息或跨应用调试时，可通过 `Bash` 工具调用 `su -c '...'` 执行特权命令。

## 常见可用能力与命令示例

### 1. 权限与设备状态自检
```sh
su -c 'id; getenforce; uname -a'
su -c 'getprop ro.product.model; getprop ro.build.version.release; getprop ro.build.version.sdk'
su -c 'dumpsys battery; wm size; wm density'
```

### 2. 应用与组件管理（`pm` / `am`）
```sh
su -c 'pm list packages -3'
su -c 'pm path <package_name>'
su -c 'dumpsys package <package_name> | head -n 60'
su -c 'am start -n <package_name>/<activity_name>'
su -c 'am force-stop <package_name>'
```

### 3. 进程、窗口与系统日志
```sh
su -c 'ps -ef | head -n 50'
su -c 'dumpsys activity activities | grep -E "topResumedActivity|mResumedActivity"'
su -c 'logcat -d -t 80'
```

### 4. 系统设置与网络 / 存储状态
```sh
su -c 'settings list system | head -n 40'
su -c 'settings list global | head -n 40'
su -c 'ip addr; ip route'
su -c 'df -h'
```

## 注意事项
- **引号规范**：Android 默认 `/system/bin/sh` 对嵌套引号敏感，优先用 `su -c '...'`；若需传变量或复杂脚本，可写入 `/data/local/tmp/` 临时文件执行后删除。
- **安全边界**：切勿执行擦除数据、修改分区表或破坏系统完整性的破坏性操作；涉及系统设置修改前先确认用户意图。
