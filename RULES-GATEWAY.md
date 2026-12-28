# 网关工程门禁

开发机用 Node 自带的解析器检查 ESM 源码，不执行网关，不安装 npm 包。内部解析器仅在脚本子进程开启，找不到即失败。

```
node scripts/gw-lint.mjs
node --expose-internals --test scripts/gw-lint-rules.test.mjs
```

- L3 进程入口与装配 → L2 调度与业务 → L1 领域服务与适配器 → L0 基础设施。同层保持有向无环，顺向直接 import。路径清单见 scripts/gw-layers.json。静态重导出、字面量动态 import 一起检查。仅启动入口、守卫和外置 PGP 的固定路径有专门解析规则。
- 模块求值只允许只读快照和内存构造。计时、子进程、写盘、迁移与恢复放到启动函数。脚本审计 gw/ 顶层及同文件直接调用，跨模块的间接动作仍须用冷启动回归覆盖。
- 历史空 catch 按文件及被保护语句的指纹逐项核销。新增清理分支须在块内说明为何可忽略，状态失败须向上传递。迁移文件时逐处核对来源，不得重置总额度。
- 环按强连通分量内部的边计数。拆环期间仅准消除存量边，清零后硬门禁。用 --inspect-graph 输出诊断，脚本不写基线。

## 公开状态写者

| 状态 | 唯一写入模块 |
|---|---|
| RUNS、SESSIONS、最近会话、运行标志 | runs |
| 队列进出、车道索引、插话回退 | queue-lanes |
| 中断回执、交接证据、运行标记 | queue-journal |
| 事件重放及工具副作用记录 | run-events |
| 排程决策、运行账单追加 | sched 负责决策，sched-ledger 持有 DB 和追加 RUNLOG |
| SETTINGS 与代理标记 | settings-store |
| NAMES、PINS 和 PEEK_CACHE | session-index |
| 第三方凭据、余额 | providers 管配置，provider-billing 管账本 |

静态检查覆盖已登记导入对象及其别名的直接写入。间接引用、对象内字段和文件提交顺序仍由事务、故障注入与重启测试验证。
