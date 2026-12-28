# 网关工程门禁

开发机用 Node 自带的解析器检查 ESM 源码，不执行网关，不安装 npm 包。内部解析器仅在脚本子进程开启，找不到即失败。

```
node scripts/gw-lint.mjs
node scripts/gw-lint-rules.test.mjs
```

- L3 进程入口与装配 → L2 调度与业务 → L1 领域服务与适配器 → L0 基础设施。同层保持有向无环，顺向直接 import。路径清单见 scripts/gw-layers.json。静态重导出、字面量动态 import 一起检查。仅启动入口、守卫和外置 PGP 的固定路径有专门解析规则。
- 模块求值只允许只读快照和内存构造。计时、子进程、写盘、迁移与恢复放到启动函数。脚本审计 gw/ 顶层、同文件直接调用、Promise 同步执行器与本地类构造器。跨模块的间接动作仍须用冷启动回归覆盖。
- 历史空 catch 和 Promise 空拒绝回调按文件、外围声明、被保护语句和同一上下文的重复次数逐项核销。每个指纹只准出现一次，存量上限 628 处。新增清理分支须在块内说明为何可忽略，状态失败须向上传递。迁移文件时逐处核对来源，不得重置总额度。
- 环按强连通分量内部的边计数。拆环期间仅准消除存量边，清零后硬门禁。用 --inspect-graph 输出诊断，脚本不写基线。

## 公开状态写者

| 状态 | 唯一写入模块 |
|---|---|
| RUNS、SESSIONS、最近会话、运行标志 | runs |
| 队列进出、车道索引、插话回退 | queue-lanes |
| 中断回执、交接证据、运行标记 | queue-journal |
| 事件重放及工具副作用记录 | run-events |
| 排程账本 DB、运行记录 RUNLOG | sched-ledger 负责账本变更及落盘，sched 负责调度决策 |
| 项目集合 PROJECTS | project-store |
| SETTINGS 与代理标记 | settings-store |
| NAMES、PINS 和 PEEK_CACHE | session-index |
| 第三方凭据、余额 | providers 管 PROVIDERS_CFG，provider-billing 管账本 |

静态检查覆盖已登记对象的具名导入、导入别名、命名空间和深层成员直接写入。运行时取得的间接引用和文件提交顺序仍由事务、故障注入与重启测试验证。

## 启动与逆向调用

入口在主地址监听成功后才建目录并把真实 HOME 的锁文件描述符映射给锁工具的 fd 3，拿锁成功后才加载业务图。普通子进程的同号描述符可用于独立管道，不能复用锁描述符。锁文件永久保留，内核在进程退出后释放锁。冷启动中的请求先收到 503。清单拒载沿 boot 的导入链退出，保留宿主识别的退出码 3。

装配时同步登记以下八个口。重复登记、未登记、封口后再登记均失败。直接导入模块的单元测试如需调用逆向口，应显式导入对应装配方。生产入口在恢复前调用 sealRuntimePorts()。

| 逆向口 | 装配方 | 用途 |
|---|---|---|
| P1 isRuntimeBusy | index | 还原应用文件前等待运行与终端空闲 |
| P2 readPublicFrame | queue | SSE 重放与状态快照 |
| P3 dispatchReserved | run | 队列摘取后同步占槽 |
| P4 retireIdle | queue | 会话操作前结束空闲轮次 |
| P5 guardScheduledStart | sched | 开跑前复核任务状态 |
| P6 recoverScheduledHandoffs | sched | 恢复运行标记时交接调度凭据 |
| P7 settleScheduledRun | sched | 轮次结束记账和重试 |
| P8 onSessionRemoved | queue | 移入回收站或永久删除后清理关联状态 |

严格读取只登记坏状态。恢复前先检查加载清单，然后处理留底、时区以及日月账本补种。回收站事务先恢复文件，接着恢复运行标记和挂起队列，最后重放回收通知。调度和巡检在屏障打开后启动。

## 执行与身份

- 每个 HarnessRegistry 独立登记驱动，RunKernel 在该注册表内独占 runId 和单次租约。生命周期和能力表以 gateway/gw/harness-contract.mjs 为准。ready 表示接手启动，done 在终态和清理后结算。
- 公开入口从 SessionCatalog 解析身份。未登记的旧会话沿用同号 Claude JSONL。其他驱动只能由受信代码显式绑定，当前绑定在内存中，恢复队列中的驱动或代次不符时保持挂起。禁止把原生引用拼入路径、事件或运行标记。
- 布尔能力不能借用 Claude 的文件实现。其他适配器可以给 nativeHistory 提供 archiveView、fileChapter、autoTitle、backfill，给 historyFork 提供 lineageRecord，给 modelDiscovery 提供 readModel 和 setModel。操作接收冻结的 binding 和业务参数，返回公共投影。驱动写入前应检查代次，网关在异步返回后再核对一次。普通会话仍使用 Claude 现有实现。
- 认证与上游在 acquire 固定。自动起名从主租约派生独立的认证文件，两个租约独立释放。能力缓存按 harnessId、providerId、endpointId、model 分桶。
- 私有轮次从 startPrivate 进入，驱动须声明 readOnlyReview。只有调用方持有结果，不能调用 enqueue、公开事件总线、历史或运行标记写者。端侧驱动复用已有本机服务，公开 Claude 端侧对话继续保留 CLI 工具和历史语义。
