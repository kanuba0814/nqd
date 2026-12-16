# nqd

[![tests](https://github.com/kanuba0814/nqd/actions/workflows/test.yml/badge.svg)](https://github.com/kanuba0814/nqd/actions/workflows/test.yml)

一张 GPU 上的本地模型调度和协商服务。

我家里的服务器只有一张 2080 Ti（22 GB），同一时间只能装下一个大模型后端。用它的有我自己的交互会话、Telegram 上的 Agent，以及 Claude Code 派出的子代理。换模型会丢掉已有的 KV cache（长上下文要重新预填十几分钟），也可能把别人正在用的模型抢走。

nqd 不让任何一方悄悄换模型。想用模型的人先申请租约，nqd 给出明确答复：

| 结果 | 含义 |
|---|---|
| `granted` | 需要的模型已经加载，可以直接用（和其他持有者共享） |
| `alternative` | 点名的模型没加载，但已加载的模型具备所需能力，可以用它代替 |
| `queued` | 正在加载或切换；GPU 空闲时由 nqd 启动所需后端，就绪后转为 granted |
| `conflict` | 切换会抢走优先级不低于自己的持有者、角色策略不允许此时切换，或本地没有合适的模型。需要切换时返回持有者、切换代价（丢多少 KV token、冷启动几秒）和可选做法：`use_loaded`、`fallback_cloud`、`wait`、`ask_owner`（发 Telegram 按钮问我）；本地没有合适模型时只给出云端选项 |
| `denied` | 请求无效（如未知角色），或本地和云端都没有满足要求的模型 |

代码由 Claude Code 实现。冲突规则、优先级和验收标准是我定的。

## 组成

- `nqd/lib/negotiate.mjs`：决策函数，不碰机器状态。输入配置、当前状态（含时间）和请求，输出上面的结果和选项。
- `nqd/lib/scheduler.mjs`：一次只做一个后端切换；租约心跳和过期；GPU 任务作为 systemd 单元运行，显存不够时排队；GPU 完全空闲一段时间后才启动低优先级的空闲填充任务，有人要用 GPU 时先停掉它。
- `nqd/lib/server.mjs`：一个端口同时提供管理 API（`/api`）和模型网关（`/v1`，OpenAI 和 Anthropic 两种格式）。用租约 token 调网关时，请求里的模型名会被改写成租约对应的模型；模型没加载时返回 409 和协商结果，不会静默切换。
- `nqd/lib/store.mjs`：SQLite 保存租约、任务、审批和事件（`node:sqlite`）。
- `nqd/mcp.mjs`：给 Claude Code 的 MCP 服务，有 4 个工具：`gpu_status`、`model_request`、`run_subagent`、`lease_release`。
- `nqd/profiles.json`：我那台机器的后端配置（显存占用、上下文长度、能力标签、冷启动时间），作为示例。
- `docs/design/nqd.md`：设计文档（英文），最后一节记录实际部署和验证到哪一步。

## 验证情况

- 21 个测试（`node --test`）跑在一台模拟机器上：模拟 systemd 单元状态和随之变化的显存占用，时间可以快进。覆盖协商的各种结果；审批的批准、拒绝，以及请求方已放弃后迟到的批准（不切换）；会丢 KV 时不加 force 拒绝停后端；GPU 任务等显存；租约过期等。审批只测到调度器这一层，Telegram 按钮在私有仓库里，没有测试。CI 在 Node 24 上运行。
- 在真实服务器上核对过：状态解析、网关两种格式、未加载模型时返回 409 和选项、租约、CPU 任务、经 MCP 跑一次 pi 子代理（申请租约 → 运行 → 释放）。
- **还没在真实 GPU 上做过**：后端切换、空闲填充任务的启停策略、GPU 任务、Telegram 按钮审批。前三项只有模拟机器上的测试。
- 网关的 HTTP 层（`server.mjs`）和 MCP 协议层没有自动化测试，只在真实服务器上手动核对过，原始记录没有公开。

## 运行

```sh
node --test nqd/test/*.test.mjs                        # 用 Node 24 测过（需要 node:sqlite）
NQD_OBSERVE=1 node nqd/main.mjs                        # 只记录“将要做什么”，不启停任何服务
```

## 已知问题

- 这个仓库是从我的私有仓库里抽出来的。Telegram 机器人适配、pi 扩展和部署脚本没有包含在内，所以 `ask_owner` 在这里只会生成待审批记录。
- 设计里的夜间窗口和按通道准入没有实现；KV 存档也没开始做。
- 切换的决策和执行之间有竞态窗口：A 正准备切到 B 时，新的 A 请求仍可能拿到租约，随后马上被撤销。还没修，也没有测试复现。
- 子代理用 `nqd:<角色>` 直接调网关时，会按角色策略申请租约，策略允许时可能触发切换（不会抢走更高或同级持有者的模型）。

## 许可

MIT
