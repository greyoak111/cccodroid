package cc.codroid;

/**
 * 第二份稳定性报告 l 组（Android 宿主）的纯逻辑回归：
 *   BUG-A01 有界等待时的「连续失联多久才结束重起」；
 *   BUG-A02 划掉后的空闲查询查完，复核前台与启动代次；
 *   BUG-A03 准备中的启动遇到停止 / 停住 / 服务换代就放弃；
 *   BUG-A04 通知总开关 / 渠道重要性决定能不能报「已发通知」；
 *   BUG-A05 网关启动号变了才回收旧轮次文本。
 * 用安卓桩（android.jar）编译运行，不碰安卓运行时；这些判断本身只用基本类型。
 */
public class Stab2LHostTest {
    static int fail = 0;
    static void eq(String what, boolean got, boolean want) {
        boolean ok = got == want;
        if (!ok) fail++;
        System.out.println((ok ? "✓ " : "✗ ") + what + "（得到 " + got + "，期望 " + want + "）");
    }
    static void eql(String what, long got, long want) {
        boolean ok = got == want;
        if (!ok) fail++;
        System.out.println((ok ? "✓ " : "✗ ") + what + "（得到 " + got + "，期望 " + want + "）");
    }

    public static void main(String[] a) {
        // ── BUG-A03：spawnGateway 准备期间的取消判断 ──
        eq("A03 一切都新鲜：照常启动", GatewayService.spawnCancelled(false, false, 7, 7), false);
        eq("A03 服务停止后：放弃这次启动", GatewayService.spawnCancelled(true, false, 7, 7), true);
        eq("A03 更新工具包停住：放弃这次启动", GatewayService.spawnCancelled(false, true, 7, 7), true);
        eq("A03 服务代次变了：放弃这次启动", GatewayService.spawnCancelled(false, false, 7, 8), true);

        // ── BUG-A02：划掉后的空闲查询查完还能不能停 ──
        eq("A02 仍在后台、没被重新拉起：可以停", GatewayService.idleQueryStillValid(false, 3, 3), true);
        eq("A02 查询期间回到前台：不能停", GatewayService.idleQueryStillValid(true, 3, 3), false);
        eq("A02 查询期间收到新的启动请求：不能停", GatewayService.idleQueryStillValid(false, 3, 4), false);

        // ── BUG-A01：过了启动宽限、又连续失联够久才结束重起 ──
        long t0 = 1_000_000L;
        eq("A01 启动宽限内不杀",
            GatewayService.unprovenTooLong(t0 + GatewayService.PROOF_GRACE_MS - 1, t0, t0 + 1000), false);
        eq("A01 刚失联一次不杀",
            GatewayService.unprovenTooLong(t0 + GatewayService.PROOF_GRACE_MS + 1000, t0, t0 + GatewayService.PROOF_GRACE_MS + 1000), false);
        eq("A01 连续失联还不够久不杀",
            GatewayService.unprovenTooLong(t0 + GatewayService.PROOF_GRACE_MS + GatewayService.UNPROVEN_KILL_MS - 1,
                t0, t0 + GatewayService.PROOF_GRACE_MS), false);
        eq("A01 宽限后连续失联够久：结束重起",
            GatewayService.unprovenTooLong(t0 + GatewayService.PROOF_GRACE_MS + GatewayService.UNPROVEN_KILL_MS,
                t0, t0 + GatewayService.PROOF_GRACE_MS), true);
        eq("A01 没有失联记录（身份刚证明过）不杀",
            GatewayService.unprovenTooLong(t0 + 10_000_000, t0, 0), false);

        // ── 独立审查 P2-4：alive() 的连续失联判定 ──
        eq("ALIVE 已证明：继续观察",
            GatewayService.aliveDecision(true, t0 + 10_000_000, t0, 0) == GatewayService.ALIVE_KEEP, true);
        eq("ALIVE 宽限内失联：继续观察",
            GatewayService.aliveDecision(false, t0 + GatewayService.PROOF_GRACE_MS - 1, t0, t0 + 1000)
                == GatewayService.ALIVE_KEEP, true);
        eq("ALIVE 首次失联：记起点",
            GatewayService.aliveDecision(false, t0 + GatewayService.PROOF_GRACE_MS + 1000, t0, 0)
                == GatewayService.ALIVE_ARM, true);
        eq("ALIVE 连续失联还不够久：继续观察",
            GatewayService.aliveDecision(false,
                t0 + GatewayService.PROOF_GRACE_MS + GatewayService.UNPROVEN_KILL_MS - 1,
                t0, t0 + GatewayService.PROOF_GRACE_MS) == GatewayService.ALIVE_KEEP, true);
        eq("ALIVE 连续失联够久：结束重起",
            GatewayService.aliveDecision(false,
                t0 + GatewayService.PROOF_GRACE_MS + GatewayService.UNPROVEN_KILL_MS,
                t0, t0 + GatewayService.PROOF_GRACE_MS) == GatewayService.ALIVE_KILL, true);

        // ── 组件安装报告 §1：安装阶段的心跳放宽「证明不了自己」的时限 ──
        eq("安装 switch / move / recover 阶段算安装中", GatewayService.installingPhase("switch"), true);
        eq("安装 switch / move / recover 阶段算安装中", GatewayService.installingPhase("move"), true);
        eq("安装 启动恢复也算安装中", GatewayService.installingPhase("recover"), true);
        eq("安装 downloading / verifying 不算", GatewayService.installingPhase("downloading"), false);
        eq("安装 空阶段不算", GatewayService.installingPhase(""), false);
        eq("安装 心跳 100 秒前还新鲜", GatewayService.installingFresh(t0 + 100_000, t0), true);
        eq("安装 心跳刚过 120 秒不新鲜",
            GatewayService.installingFresh(t0 + GatewayService.INSTALL_GRACE_MS, t0), false);
        eq("安装 心跳是未来时间不新鲜", GatewayService.installingFresh(t0, t0 + 1), false);
        eq("安装 心跳时间戳为 0 不新鲜", GatewayService.installingFresh(t0, 0), false);

        // ── 复核 P2-9：多份心跳取最新，未来时间戳 / 非安装阶段不能盖住新鲜的 ──
        eql("安装 取最新：更晚的新鲜心跳盖过旧的", GatewayService.beatBetter(t0 + 1000, t0 + 500, t0 + 900, "move"), t0 + 900);
        eql("安装 取最新：旧的不盖新的", GatewayService.beatBetter(t0 + 1000, t0 + 900, t0 + 500, "move"), t0 + 900);
        eql("安装 未来时间戳不参与（时间被回拨过）", GatewayService.beatBetter(t0, t0 - 500, t0 + 100, "move"), t0 - 500);
        eql("安装 非安装阶段的心跳不参与取最新", GatewayService.beatBetter(t0 + 1000, t0 + 500, t0 + 900, "downloading"), t0 + 500);
        // ── 复核 P2-13：备份阶段也算安装中，看门狗分得清「在备份」和「卡在 switch」 ──
        eq("安装 backup 阶段算安装中", GatewayService.installingPhase("backup"), true);

        // ── 复核 P2-14：parseBeatAt 与 installingBeat 文件级（手写解析，桌面 JVM 能跑全链路）──
        eq("安装 parseBeatAt 缺 at 字段返回 null", GatewayService.parseBeatAt("{\"id\":\"x\"}", t0) == null, true);
        eq("安装 parseBeatAt 缺 phase 字段返回 null", GatewayService.parseBeatAt("{\"at\":" + (t0 - 1) + "}", t0) == null, true);
        eq("安装 parseBeatAt 未来 at 不认", GatewayService.parseBeatAt("{\"phase\":\"move\",\"at\":" + (t0 + 1) + "}", t0) == null, true);
        eq("安装 parseBeatAt 下载阶段不认", GatewayService.parseBeatAt("{\"phase\":\"downloading\",\"at\":" + (t0 - 1) + "}", t0) == null, true);
        eq("安装 parseBeatAt 畸形字符串不抛", GatewayService.parseBeatAt("not-json-{", t0) == null, true);
        eq("安装 parseBeatAt 正常", (long) GatewayService.parseBeatAt("{\"phase\":\"move\",\"at\":" + (t0 - 1) + "}", t0) == t0 - 1, true);
        // ── 复核 R2-P2-5 / R2-P3-4：解析容空白，boot 对不上不认 ──
        eq("安装 parseBeatAt 冒号后带空白也认", (long) GatewayService.parseBeatAt("{\"phase\" : \"move\", \"at\" : " + (t0 - 1) + "}", t0) == t0 - 1, true);
        eq("安装 parseBeatAt 换行缩进也认", (long) GatewayService.parseBeatAt("{\n  \"phase\": \"move\",\n  \"at\": " + (t0 - 1) + "\n}", t0) == t0 - 1, true);
        eq("安装 parseBeatAt 冒号前没空白字段不存在", GatewayService.parseBeatAt("{\"phasex\":\"move\",\"at\":" + (t0 - 1) + "}", t0) == null, true);
        eq("安装 parseBeatAt boot 对不上不认（跨重启旧文件）", GatewayService.parseBeatAt("{\"phase\":\"move\",\"at\":" + (t0 - 1) + ",\"boot\":\"wrong-boot\"}", t0) == null, true);
        // ── 复核第三轮 §2：id 恰叫 at/boot/phase 不能误命中字段名 ──
        eq("安装 parseBeatAt id 叫 at 不干扰字段", (long) GatewayService.parseBeatAt("{\"id\":\"at\",\"phase\":\"move\",\"at\":" + (t0 - 1) + "}", t0) == t0 - 1, true);
        eq("安装 parseBeatAt id 叫 boot 不干扰字段", (long) GatewayService.parseBeatAt("{\"id\":\"boot\",\"phase\":\"move\",\"at\":" + (t0 - 1) + "}", t0) == t0 - 1, true);
        eq("安装 parseBeatAt id 叫 phase 不干扰字段", (long) GatewayService.parseBeatAt("{\"id\":\"phase\",\"phase\":\"move\",\"at\":" + (t0 - 1) + "}", t0) == t0 - 1, true);
        String boot = "";
        try { boot = new String(java.nio.file.Files.readAllBytes(java.nio.file.Paths.get("/proc/sys/kernel/random/boot_id")), java.nio.charset.StandardCharsets.UTF_8).trim(); } catch (Exception ignored) {}
        if (!boot.isEmpty()) eq("安装 parseBeatAt boot 匹配认", (long) GatewayService.parseBeatAt("{\"phase\":\"move\",\"at\":" + (t0 - 1) + ",\"boot\":\"" + boot + "\"}", t0) == t0 - 1, true);
        try {
            java.io.File tmp = java.nio.file.Files.createTempDirectory("hb").toFile();
            java.io.File runs = new java.io.File(tmp, "components/.runs");
            if (!runs.mkdirs()) throw new RuntimeException("mkdirs");
            java.nio.charset.Charset utf8 = java.nio.charset.StandardCharsets.UTF_8;
            java.nio.file.Files.write(new java.io.File(runs, "a.installing").toPath(),
                ("{\"id\":\"a\",\"phase\":\"move\",\"moved\":100,\"at\":" + (t0 + 900) + "}").getBytes(utf8));
            java.nio.file.Files.write(new java.io.File(runs, "b.installing").toPath(),
                ("{\"id\":\"b\",\"phase\":\"move\",\"moved\":1,\"at\":" + (t0 + 5000) + "}").getBytes(utf8));   // 未来时间戳
            java.nio.file.Files.write(new java.io.File(runs, "c.installing").toPath(),
                ("{\"id\":\"c\",\"phase\":\"downloading\",\"at\":" + (t0 + 950) + "}").getBytes(utf8));      // 阶段不放行
            StringBuilder big = new StringBuilder("{\"id\":\"d\",\"phase\":\"move\",\"at\":" + t0 + ",\"pad\":\"");
            for (int i = 0; i < 4200; i++) big.append('x');
            java.nio.file.Files.write(new java.io.File(runs, "d.installing").toPath(), big.append("\"}").toString().getBytes(utf8));   // 超 4 KB
            if (!new java.io.File(runs, "e.installing").mkdir()) throw new RuntimeException("mkdir");                                  // 目录
            long[] got = GatewayService.installingBeat(tmp, t0 + 1000);
            eq("安装 installingBeat 只取新鲜 move 心跳、挡掉未来/下载/超大/目录", got != null && got[0] == t0 + 900, true);
        } catch (java.io.IOException e) { throw new RuntimeException(e); }

        // ── 独立审查 P2-4：界面页态决策 ──
        eq("UI 已证明：界面", MainActivity.uiPageDecision(true, false, false) == MainActivity.UI_LOAD, true);
        eq("UI 端口空：界面", MainActivity.uiPageDecision(false, false, false) == MainActivity.UI_LOAD, true);
        eq("UI 端口忙但证明不了：等待页",
            MainActivity.uiPageDecision(false, true, false) == MainActivity.UI_WAIT, true);
        eq("UI 运行库对不上：说明页",
            MainActivity.uiPageDecision(false, true, true) == MainActivity.UI_SQUAT, true);
        eq("UI 运行库对不上优先于证明：说明页",
            MainActivity.uiPageDecision(true, false, true) == MainActivity.UI_SQUAT, true);

        // ── BUG-A05：网关启动号变了才回收旧轮次文本 ──
        eq("A05 同一网关不回收", Notify.gatewayChanged("boot1", "boot1"), false);
        eq("A05 网关换代回收", Notify.gatewayChanged("boot2", "boot1"), true);
        eq("A05 第一次 hello（没有上次启动号）不回收", Notify.gatewayChanged("boot1", ""), false);
        eq("A05 旧网关不带启动号不回收", Notify.gatewayChanged("", "boot1"), false);

        // ── BUG-A04：系统总开关 / 具体渠道关掉时不能报「已发通知」 ──
        eq("A04 应用通知总开关关着：不可用",
            DeviceTools.notifyUsable(false, android.app.NotificationManager.IMPORTANCE_DEFAULT), false);
        eq("A04 agent 渠道被关成 IMPORTANCE_NONE：不可用",
            DeviceTools.notifyUsable(true, android.app.NotificationManager.IMPORTANCE_NONE), false);
        eq("A04 总开关与渠道都开着：可用",
            DeviceTools.notifyUsable(true, android.app.NotificationManager.IMPORTANCE_DEFAULT), true);
        eq("A04 低重要度渠道仍会显示：可用",
            DeviceTools.notifyUsable(true, android.app.NotificationManager.IMPORTANCE_LOW), true);

        // ── known-issues #10：Apk.pickSigner 在 history 为空时依次回退 contents / legacy ──
        byte[] certOld = new byte[]{1, 2}, certCur = new byte[]{3, 4}, certLegacy = new byte[]{5, 6};
        eq("APK 单签有轮换历史：取最后一张",
            java.util.Arrays.equals(Apk.pickSigner(false, new byte[][]{certOld, certCur}, new byte[][]{certOld}, new byte[][]{certLegacy}), certCur), true);
        eq("APK 单签 history 为空（无 v3 lineage）：回退 contents[0]",
            java.util.Arrays.equals(Apk.pickSigner(false, new byte[0][], new byte[][]{certCur}, new byte[][]{certLegacy}), certCur), true);
        eq("APK 单签 history 与 contents 都空：回退 legacy[0]",
            java.util.Arrays.equals(Apk.pickSigner(false, null, null, new byte[][]{certLegacy}), certLegacy), true);
        eq("APK 多签：优先取 contents[0]",
            java.util.Arrays.equals(Apk.pickSigner(true, new byte[][]{certOld}, new byte[][]{certCur}, new byte[][]{certLegacy}), certCur), true);
        eq("APK 全为空返回 null",
            Apk.pickSigner(false, null, null, null) == null, true);

        // ── GatewayService：killGateway 期间若收到新启动请求则放弃停机；前台撤销后复用重拉必须重挂 startForeground ──
        eq("STOP 仍停机且启动代次未变：继续 stopSelf", GatewayService.shouldFinishStop(true, 5, 5), true);
        eq("STOP 期间 onStartCommand 把 stopping 复位：放弃停机", GatewayService.shouldFinishStop(false, 5, 6), false);
        eq("STOP 期间启动代次递增：放弃停机", GatewayService.shouldFinishStop(true, 5, 6), false);
        eq("Wave1 5.2 非停机启动且前台已撤销：必须重挂 startForeground",
            GatewayService.needsForegroundOnStart(false, false), true);
        eq("Wave1 5.2 非停机启动且已在前台：不重复闪通知",
            GatewayService.needsForegroundOnStart(false, true), false);
        eq("Wave1 5.2 停机意图不重挂前台",
            GatewayService.needsForegroundOnStart(true, false), false);
        eq("Wave1 Bug5 SQUAT_ADOPTED 清除 gwBlocked",
            GatewayService.shouldClearBlockedOnAdopt(GatewayService.SQUAT_ADOPTED), true);
        eq("Wave1 Bug5 SQUAT_HIJACKED 不清除 gwBlocked",
            GatewayService.shouldClearBlockedOnAdopt(GatewayService.SQUAT_HIJACKED), false);

        // ── 第二轮 P2-20：SIGTERM 后 PID 复用时绝不能只凭 PID 再发 SIGKILL ──
        eq("PID 身份 同存活同 UID 同启动时刻可强杀",
            GatewayService.sameProcessAlive(true, 10258, 10258, 123456, 123456), true);
        eq("PID 身份 进程已退出不强杀",
            GatewayService.sameProcessAlive(false, 10258, -1, 123456, -1), false);
        eq("PID 身份 UID 变了不强杀",
            GatewayService.sameProcessAlive(true, 10258, 10259, 123456, 123456), false);
        eq("PID 身份 启动时刻变了说明 PID 复用不强杀",
            GatewayService.sameProcessAlive(true, 10258, 10258, 123456, 123457), false);
        eq("PID 身份 原启动时刻未知不强杀",
            GatewayService.sameProcessAlive(true, 10258, 10258, -1, -1), false);
        eq("PID 身份 当前启动时刻不可读不强杀",
            GatewayService.sameProcessAlive(true, 10258, 10258, 123456, -1), false);
        eq("PID 身份 启动时刻 0 不算有效凭证", GatewayService.sameStartTime(0, 0), false);
        eq("PID 身份 启动时刻相等且为正才匹配", GatewayService.sameStartTime(42, 42), true);

        // ── Env.probeLoopback：后台探测 127.0.0.2（不走主线程、显式 NO_PROXY）──
        try {
            eq("Env.probeLoopback(127.0.0.2) 在支持 127.0.0.2 的主机上返回 true", Env.probeLoopback("127.0.0.2", 300), true);
            eq("Env.HOST 未被误降级为 127.0.0.1", "127.0.0.2".equals(Env.HOST), true);
        } catch (java.io.IOException e) {
            eq("Env.HOST 在 127.0.0.2 不可达时回退 127.0.0.1", "127.0.0.1".equals(Env.HOST), true);
        }

        // ── WorkIsland：内置工作岛胶囊文案、状态色与资源回退 ──
        eq("WorkIsland.shortChip 无清单保持原标题", "思考中".equals(WorkIsland.shortChip("思考中", 0, 0, false)), true);
        eq("WorkIsland.shortChip 有清单拼接进度", "整理清单 2/5".equals(WorkIsland.shortChip("整理清单", 2, 5, false)), true);
        eq("WorkIsland.shortChip 完成态不拼进度", "任务完成".equals(WorkIsland.shortChip("任务完成", 3, 3, true)), true);
        eq("WorkIsland.shortChip 过长标题截断到 16 字符以内", WorkIsland.shortChip("12345678901234567890", 0, 0, false).length() <= 16, true);
        eq("WorkIsland.statusColor waiting 为琥珀色", WorkIsland.statusColor("waiting") == WorkIsland.COLOR_WAITING, true);
        eq("WorkIsland.statusColor done 为绿色", WorkIsland.statusColor("done") == WorkIsland.COLOR_DONE, true);
        eq("WorkIsland.statusColor error 为红色", WorkIsland.statusColor("error") == WorkIsland.COLOR_ERROR, true);
        eq("WorkIsland.statusColor working 为主题色", WorkIsland.statusColor("working") == WorkIsland.COLOR_WORKING, true);
        eq("WorkIsland.iconRes 空上下文回退系统图标", WorkIsland.iconRes(null, "ic_work_island", 42) == 42, true);
        eq("WorkIsland.normalizeIconMode 默认回退 action", "action".equals(WorkIsland.normalizeIconMode("unknown")), true);
        eq("WorkIsland.normalizeIconMode null 回退 action", "action".equals(WorkIsland.normalizeIconMode(null)), true);
        eq("WorkIsland.normalizeIconMode ring", "ring".equals(WorkIsland.normalizeIconMode("ring")), true);
        eq("WorkIsland.normalizeIconMode classic", "classic".equals(WorkIsland.normalizeIconMode("classic")), true);
        eq("WorkIsland.stateIconName thinking", "ic_work_thinking".equals(WorkIsland.stateIconName("thinking", false, "action")), true);
        eq("WorkIsland.stateIconName searching", "ic_work_searching".equals(WorkIsland.stateIconName("searching", false, "action")), true);
        eq("WorkIsland.stateIconName reading", "ic_work_reading".equals(WorkIsland.stateIconName("reading", false, "action")), true);
        eq("WorkIsland.stateIconName writing", "ic_work_writing".equals(WorkIsland.stateIconName("writing", false, "action")), true);
        eq("WorkIsland.stateIconName running", "ic_work_running".equals(WorkIsland.stateIconName("running", false, "action")), true);
        eq("WorkIsland.stateIconName planning", "ic_work_planning".equals(WorkIsland.stateIconName("planning", false, "action")), true);
        eq("WorkIsland.stateIconName subtask", "ic_work_subtask".equals(WorkIsland.stateIconName("subtask", false, "action")), true);
        eq("WorkIsland.stateIconName waiting", "ic_work_waiting".equals(WorkIsland.stateIconName("waiting", false, "action")), true);
        eq("WorkIsland.stateIconName error", "ic_work_error".equals(WorkIsland.stateIconName("error", false, "action")), true);
        eq("WorkIsland.stateIconName done", "ic_work_done".equals(WorkIsland.stateIconName("done", true, "action")), true);
        eq("WorkIsland.stateIconName done+error 维持错误图标", "ic_work_error".equals(WorkIsland.stateIconName("error", true, "action")), true);
        eq("WorkIsland.stateIconName working 回退默认星标", "ic_work_island".equals(WorkIsland.stateIconName("working", false, "action")), true);
        eq("WorkIsland.stateIconName classic 维持星标", "ic_work_island".equals(WorkIsland.stateIconName("reading", false, "classic")), true);
        eq("WorkIsland.stateIconName classic+error 显示告警", "ic_work_error".equals(WorkIsland.stateIconName("error", false, "classic")), true);
        eq("WorkIsland.stateIconName classic+done 显示完成", "ic_work_done".equals(WorkIsland.stateIconName("done", true, "classic")), true);
        eq("WorkIsland.shouldUseProgressRingIcon ring 有清单启用", WorkIsland.shouldUseProgressRingIcon("ring", false, "writing", 3), true);
        eq("WorkIsland.shouldUseProgressRingIcon ring 无清单回退动作图标", WorkIsland.shouldUseProgressRingIcon("ring", false, "writing", 0), false);
        eq("WorkIsland.shouldUseProgressRingIcon waiting 不盖铃铛", WorkIsland.shouldUseProgressRingIcon("ring", false, "waiting", 3), false);
        eq("WorkIsland.shouldUseProgressRingIcon error 不盖告警", WorkIsland.shouldUseProgressRingIcon("ring", false, "error", 3), false);
        eq("WorkIsland.shouldUseProgressRingIcon done 不盖完成图标", WorkIsland.shouldUseProgressRingIcon("ring", true, "done", 3), false);
        eq("WorkIsland.shouldUseProgressRingIcon action 模式不启用圆环", WorkIsland.shouldUseProgressRingIcon("action", false, "writing", 3), false);
        eq("WorkIsland.progressRingSweep 0/3 保底 42°", WorkIsland.progressRingSweep(0, 3) == 42f, true);
        eq("WorkIsland.progressRingSweep 2/4 为 180°", WorkIsland.progressRingSweep(2, 4) == 180f, true);
        eq("WorkIsland.progressRingSweep 3/3 满圆 360°", WorkIsland.progressRingSweep(3, 3) == 360f, true);
        eq("WorkIsland.progressRingSweep 无效总数为 0°", WorkIsland.progressRingSweep(1, 0) == 0f, true);

        // ── Share：零拷贝单文件只读句柄（解除 512 MB 拷贝上限、过期/改名/软链切换/驱逐均生效）──
        try {
            java.io.File sdir = java.nio.file.Files.createTempDirectory("share-grant-test").toFile();
            java.io.File store = new java.io.File(sdir, "share-grants.json");
            java.io.File big = new java.io.File(sdir, "archive-1gb.bin");
            java.nio.file.Files.write(big.toPath(), "hello".getBytes("UTF-8"));
            java.io.File canon = big.getCanonicalFile();
            long gt0 = 1_700_000_000_000L;
            String tok = Share.putGrant(store, canon, gt0);
            eq("Share.putGrant 返回 32 位十六进制随机 token", tok.matches("[0-9a-f]{32}"), true);
            eq("Share.resolveGrant 有效期内解析回原文件（零拷贝）",
                canon.equals(Share.resolveGrant(store, tok, "archive-1gb.bin", gt0 + 1000)), true);
            boolean badName = false;
            try { Share.resolveGrant(store, tok, "spoof.txt", gt0 + 1000); } catch (java.io.FileNotFoundException e) { badName = true; }
            eq("Share.resolveGrant 拒绝文件名不匹配", badName, true);
            boolean expired = false;
            try { Share.resolveGrant(store, tok, "archive-1gb.bin", gt0 + 25L * 3600 * 1000); } catch (java.io.FileNotFoundException e) { expired = true; }
            eq("Share.resolveGrant 拒绝 24 小时后过期的句柄", expired, true);
            boolean badTok = false;
            try { Share.resolveGrant(store, "../etc/passwd", "archive-1gb.bin", gt0 + 1000); } catch (java.io.FileNotFoundException e) { badTok = true; }
            eq("Share.resolveGrant 拒绝非法 token", badTok, true);
            // 超过 64 条上限时驱逐最早过期的句柄
            String first = Share.putGrant(store, canon, gt0 + 1);
            for (int i = 0; i < 65; i++) Share.putGrant(store, canon, gt0 + 100 + i);
            boolean evicted = false;
            try { Share.resolveGrant(store, first, "archive-1gb.bin", gt0 + 200); } catch (java.io.FileNotFoundException e) { evicted = true; }
            eq("Share.putGrant 超出 64 条上限后驱逐最早条", evicted, true);
            // 授权后原路径被替换成指向别处的软链：canonicalPath 对不上，拒绝
            java.io.File secret = new java.io.File(sdir, "secret.txt");
            java.nio.file.Files.write(secret.toPath(), "s".getBytes("UTF-8"));
            String tok2 = Share.putGrant(store, canon, gt0 + 500);
            big.delete();
            java.nio.file.Files.createSymbolicLink(big.toPath(), secret.toPath());
            boolean symBlocked = false;
            try { Share.resolveGrant(store, tok2, "archive-1gb.bin", gt0 + 600); } catch (java.io.FileNotFoundException e) { symBlocked = true; }
            eq("Share.resolveGrant 拒绝授权后被替换成软链的路径", symBlocked, true);
            eq("Share.secret 拦截大写 FUSE 路径 .SSH/ID_RSA", Share.secret(new java.io.File("/sdcard/.SSH/ID_RSA")), true);
            eq("Share.secret 拦截大写 FUSE 路径 CCAPP-SEED.JSON", Share.secret(new java.io.File("/sdcard/CCAPP-SEED.JSON")), true);
            eq("Share.secret 放行普通文档", Share.secret(new java.io.File("/sdcard/Documents/report.pdf")), false);
            big.delete(); secret.delete(); store.delete(); sdir.delete();
        } catch (Exception e) {
            System.out.println("FAIL Share 句柄单测异常: " + e);
            fail++;
        }

        // ── Env.invokeOnBoot：onBoot 抛异常（如无 Looper 线程调 CookieManager）不打翻网关证明 ──
        final String[] gotBoot = { null };
        Env.invokeOnBoot(v -> gotBoot[0] = v, "cookie-ok");
        eq("Env.invokeOnBoot 正常透传 cookieVal", "cookie-ok".equals(gotBoot[0]), true);
        boolean survived = true;
        try {
            Env.invokeOnBoot(v -> { throw new IllegalStateException("SetCookie must be called on a thread with a running Looper."); }, "cookie-boom");
        } catch (Throwable t) {
            survived = false;
        }
        eq("Env.invokeOnBoot 吞住回调异常不打翻证明结果", survived, true);

        // ── Priv 跨 Binder 进程等待与存活探测（ShizukuRemoteProcess 不重写带参 waitFor / isAlive）──
        eq("Priv.isBinderNotExited 识别 Binder 反序列化的 IllegalArgumentException",
            Priv.isBinderNotExited(new IllegalArgumentException("process hasn't exited")), true);
        eq("Priv.isBinderNotExited 不误判其他参数异常",
            Priv.isBinderNotExited(new IllegalArgumentException("bad flag")), false);
        try {
            final int[] polls = { 0 };
            java.lang.Process binderProc = new java.lang.Process() {
                @Override public java.io.OutputStream getOutputStream() { return new java.io.ByteArrayOutputStream(); }
                @Override public java.io.InputStream getInputStream() { return new java.io.ByteArrayInputStream(new byte[0]); }
                @Override public java.io.InputStream getErrorStream() { return new java.io.ByteArrayInputStream(new byte[0]); }
                @Override public int waitFor() { return 0; }
                @Override public int exitValue() {
                    if (++polls[0] <= 3) throw new IllegalArgumentException("process hasn't exited");
                    return 0;
                }
                @Override public void destroy() {}
            };
            eq("Priv.processAlive 在 exitValue 抛 Binder hasn't exited 时返回 true", Priv.processAlive(binderProc), true);
            eq("Priv.waitProcess 容忍 Binder hasn't exited 轮询直到进程退出", Priv.waitProcess(binderProc, 1000), true);
            eq("Priv.processAlive 在进程退出后返回 false", Priv.processAlive(binderProc), false);

            java.lang.Process hangProc = new java.lang.Process() {
                @Override public java.io.OutputStream getOutputStream() { return new java.io.ByteArrayOutputStream(); }
                @Override public java.io.InputStream getInputStream() { return new java.io.ByteArrayInputStream(new byte[0]); }
                @Override public java.io.InputStream getErrorStream() { return new java.io.ByteArrayInputStream(new byte[0]); }
                @Override public int waitFor() { return 0; }
                @Override public int exitValue() { throw new IllegalArgumentException("process hasn't exited"); }
                @Override public void destroy() {}
            };
            eq("Priv.waitProcess 到时未退出返回 false 而非误抛异常", Priv.waitProcess(hangProc, 60), false);

            final boolean[] remoteCalled = { false, false };
            java.lang.Process shzLikeProc = new java.lang.Process() {
                public boolean alive() { remoteCalled[0] = true; return true; }
                public boolean waitForTimeout(long t, java.util.concurrent.TimeUnit u) { remoteCalled[1] = true; return t == 500 && u == java.util.concurrent.TimeUnit.MILLISECONDS; }
                @Override public java.io.OutputStream getOutputStream() { return new java.io.ByteArrayOutputStream(); }
                @Override public java.io.InputStream getInputStream() { return new java.io.ByteArrayInputStream(new byte[0]); }
                @Override public java.io.InputStream getErrorStream() { return new java.io.ByteArrayInputStream(new byte[0]); }
                @Override public int waitFor() { return 0; }
                @Override public int exitValue() { throw new AssertionError("不应退化轮询 exitValue"); }
                @Override public void destroy() {}
            };
            eq("Priv.processAlive 优先走 ShizukuRemoteProcess.alive()", Priv.processAlive(shzLikeProc) && remoteCalled[0], true);
            eq("Priv.waitProcess 优先走 ShizukuRemoteProcess.waitForTimeout()", Priv.waitProcess(shzLikeProc, 500) && remoteCalled[1], true);

            java.lang.Process shzIteProc = new java.lang.Process() {
                public boolean alive() { throw new IllegalArgumentException("process hasn't exited"); }
                public boolean waitForTimeout(long t, java.util.concurrent.TimeUnit u) { throw new IllegalArgumentException("process hasn't exited"); }
                @Override public java.io.OutputStream getOutputStream() { return new java.io.ByteArrayOutputStream(); }
                @Override public java.io.InputStream getInputStream() { return new java.io.ByteArrayInputStream(new byte[0]); }
                @Override public java.io.InputStream getErrorStream() { return new java.io.ByteArrayInputStream(new byte[0]); }
                @Override public int waitFor() { return 0; }
                @Override public int exitValue() { throw new IllegalArgumentException("process hasn't exited"); }
                @Override public void destroy() {}
            };
            eq("Priv.processAlive 正确拆包反射 InvocationTargetException(Binder hasn't exited)", Priv.processAlive(shzIteProc), true);
            eq("Priv.waitProcess 反射抛 Binder hasn't exited 时回退轮询不崩", Priv.waitProcess(shzIteProc, 40), false);

            eq("Priv.cleanInstallLog 剥掉 STARTED 与 INSTALL_FAILED 保留真实报错",
                "Failure [INSTALL_FAILED_OLDER_SDK]".equals(Priv.cleanInstallLog("STARTED\nFailure [INSTALL_FAILED_OLDER_SDK]\nINSTALL_FAILED\n")), true);

            eq("PageConsent.isPermanentRestoreFailure 解析期异常判为永久失效",
                PageConsent.isPermanentRestoreFailure(true, new IllegalArgumentException("bad uuid")), true);
            eq("PageConsent.isPermanentRestoreFailure KeyStore 瞬时异常不进 BAD_SIG",
                PageConsent.isPermanentRestoreFailure(false, new java.security.KeyStoreException("KeyMint busy")), false);
            eq("PageConsent.isPermanentRestoreFailure Provider 运行时抖动不进 BAD_SIG",
                PageConsent.isPermanentRestoreFailure(false, new java.security.ProviderException("StrongBox busy")), false);
            eq("DeviceTools.isSafeHttpUrl 拒绝伪装 IPv6 括号主机 [evil.com]", DeviceTools.isSafeHttpUrl("http://[evil.com]/"), false);
            eq("DeviceTools.isSafeHttpUrl 放行大写十六进制 IPv6 [FF02::1]", DeviceTools.isSafeHttpUrl("http://[FF02::1]:8080/"), true);
        } catch (Exception e) {
            System.out.println("FAIL Priv 进程等待单测异常: " + e);
            fail++;
        }

        if (fail > 0) { System.out.println(fail + " 条失败"); System.exit(1); }
        System.out.println("全部通过");
    }
}
