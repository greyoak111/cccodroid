---
name: nyavity-android-su-read-and-press
description: 在启用「读屏与点按」时使用：指导 AI 如何结合 su（uiautomator、screencap、dumpsys、input）读取当前屏幕元素与画面并执行精准点按、滑动和输入。
---

# Nyavity Android `su` 读屏与点按指南

当前已启用「读屏与点按」，在需要查看屏幕内容或操作手机界面时，可通过 `su -c '...'` 组合 **读屏** 与 **输入控制** 命令完成自动化操作。

## 1. 查看当前界面与屏幕分辨率
```sh
su -c 'wm size'
su -c 'dumpsys window | grep -E "mCurrentFocus|mFocusedApp"'
```

## 2. 读屏：获取 UI 控件树与精确坐标
优先使用 `uiautomator dump` 获取当前界面的 XML 控件树（含文本、`content-desc`、`resource-id` 与 `bounds="[x1,y1][x2,y2]"`）：
```sh
su -c 'uiautomator dump /data/local/tmp/ui.xml && cat /data/local/tmp/ui.xml; rm -f /data/local/tmp/ui.xml'
```
- 计算控件中心点坐标：`x = (x1 + x2) / 2`，`y = (y1 + y2) / 2`。
- 若遇到 WebView / 游戏 / 自绘界面控件树信息不足，可配合截屏查看画面：
```sh
su -c 'screencap -p /data/local/tmp/screen.png'
```
读取或分析完成后及时清理临时文件：`su -c 'rm -f /data/local/tmp/screen.png'`。

## 3. 点按、滑动与输入（`input`）
- **点按**：`su -c 'input tap <x> <y>'`
- **长按（约 600ms）**：`su -c 'input swipe <x> <y> <x> <y> 600'`
- **滑动 / 翻页**：`su -c 'input swipe <x1> <y1> <x2> <y2> 300'`
- **输入文本（空格用 `%s`）**：`su -c 'input text "hello%sworld"'`
- **常用按键**：
  - 返回键：`su -c 'input keyevent 4'`
  - 主页键：`su -c 'input keyevent 3'`
  - 回车键：`su -c 'input keyevent 66'`
  - 退格删除：`su -c 'input keyevent 67'`

## 4. 操作建议
1. **先读后点**：每次跳转页面或弹窗出现后，先重新 `uiautomator dump` 或截屏确认坐标，不要盲猜坐标。
2. **留出渲染时间**：点击、切应用或发送文本后可 `sleep 1` 再读取新界面状态。
3. **清理临时文件**：用完 `/data/local/tmp/ui.xml` 与 `/data/local/tmp/screen.png` 后及时删除。
