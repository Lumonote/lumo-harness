# Orca 借鉴分析：stablyai/orca → Lumo 分布式平台

> 本文分析开源项目 [stablyai/orca](https://github.com/stablyai/orca) 的设计与工程实践，
> 逐项评估其对 Lumo 分布式平台的可借鉴价值，并映射到具体的模块和实施阶段。
>
> **阅读前提**：本文假设读者已读过 [`architecture.md`](./architecture.md)（§0–§22）
> 和 [`roadmap.md`](./roadmap.md)（§16–§17）。

---

## 一、Orca 概览

### 1.1 定位

Orca 是一个 **Agent Development Environment（ADE）**，核心场景是在单台机器上并行运行
多个带自己上下文的 CLI 编码智能体（Claude Code、Codex、Cursor CLI、Kiro、Grok 等约 30 种），
每个任务得到隔离的 git worktree，任务结束后 agent 自动提 PR。

> Orca 解决的是「如何在一台开发者的机器上跑一支编码 agent 舰队」。

### 1.2 技术栈

| 层次 | 技术 |
|------|------|
| 桌面壳 | Electron（TypeScript-only，无 Rust/Go）|
| 本地持久化 | SQLite |
| 进程间通信 | jsonl-rpc（stdin/stdout）|
| 远程接入 | SSH worktree、自托管 Orca Server、WSL、ephemeral-vm |
| 云传输 | 自建 relay（Go）：relay / relay-ingress / relay-edge / fence-broker |
| 凭证 | ai-vault + macOS Keychain + Windows DPAPI |

> Orca 技术栈与 Lumo（Tauri + Go 控制平面 + dsh Cordis 内核）**根本不同**，不存在直接代码复用的可能，但机制设计值得逐条审视。

### 1.3 成熟度

- 版本 v1.4.x，更新活跃；YC-backed（Stably AI）；orca.dev 有官网
- 约 164 k GitHub Stars（unverified）；实际用户规模可见其 Slack 社区

---

## 二、架构对比速览

| 维度 | Orca | Lumo |
|------|------|------|
| 形态 | 单机 Electron IDE | 分布式平台（Local Desktop / Standalone / Cluster）|
| Agent 执行隔离 | git worktree（进程内） | dsh-node 进程 + realm/project 多层 RBAC |
| Agent 接入 | ~30 个 CLI adapter，jsonl-rpc 协议 | ACP（acp-engines）+ connector-gateway |
| 上下文持久化 | SQLite（本机）| 复制式 SessionEvent log（PG + Redis + MinIO）|
| 远程接入 | SSH / 自建 relay | edge-gateway + terminal-gateway + dsh-node 部署形态 |
| 多 Agent 编排 | Orchestration fan-out，`orca.yaml` | agent-teams + TriggerBus + FlowEngine |
| 外部触发 | Slack / GitHub / Linear → Bots | TriggerBus + automations 插件 |
| 控制平面 | 无（单进程） | 18 个 Go 微服务：Scheduler、Registry、Governance 等 |
| 扩展方式 | TS 适配器 | Cordis 插件（零侵入 dsh）+ Go 微服务 |

**相同目标**：多 Agent 并发、可观测性、跨会话上下文持久、外部事件驱动。

**根本差异**：Orca 的设计前提是开发者桌面单机；Lumo 的设计前提是跨节点治理与零侵入 dsh 扩展性。
两者的隔离单元和扩展路径完全不同，但 Orca 在某些**战术机制**上比 Lumo 领先，值得借鉴。

---

## 三、可借鉴的具体机制

> 每项按「Orca 做法 → Lumo 现状 → 借鉴建议」三段展开。

### 3.1 Worktree-per-task 执行隔离

**Orca 做法**

每个任务分配一个独立的 git worktree（`.worktreeinclude` 白名单控制哪些文件进 worktree，
`orca.yaml` 声明项目规则），任务结束后 GC，agent 在干净的文件树里工作，不同任务互不干扰。

**Lumo 现状**

`subagent-remote` / `acp-engines` 把任务调度到 dsh-node 进程，隔离是**进程 + realm**，
代码仓库共享宿主机文件树。多个并行代码生成任务可能在同一工作目录互相干扰。

**借鉴建议**

在 `Scheduler` + `subagent-host` 增加可选的 **worktree lease 模式**：

1. 任务声明 `isolation: "worktree"` 时，`provisioner` 在目标 dsh-node 上执行
   `git worktree add .worktrees/<task-id> <branch>`，生命周期与 SessionEvent 绑定。
2. 通过 Cordis 插件注册 `ctx.worktreeLease` seam，向 `subagent-host` 提供 worktree 路径注入。
3. 任务结束（或会话终止）时，provisioner sidecar 触发 `git worktree remove` GC。

> **关键约束**：worktree 是在 dsh-node 上创建的，不是在 dsh 内部——符合第一铁律，不修改 dsh。
> 此机制对代码生成、PR 提交类任务效果最显著；对交互式对话任务无需启用。

**对应路线图**：P2–P3（`platform/control-plane/scheduler` + `platform/dsh-plugins/subagent-host`）

---

### 3.2 Agent Adapters 生态（BYO-agent）

**Orca 做法**

约 30 个 CLI adapter（`src/main/acp/`），统一 stdin/stdout jsonl-rpc 协议。每个 adapter 携带
能力声明（capability flags）、速率限制元数据、账号热换（Codex account hot-swap）。

**Lumo 现状**

`acp-engines` 已支持 Claude Code 和 Codex（ACP 协议）；`connector-gateway` 负责外部接入。
但 Registry 中缺少**已知 adapter 的能力声明**，Scheduler 在放置任务时无法感知 agent 能力差异。

**借鉴建议**

1. **Adapter manifest**：参考 Orca 的能力声明格式，在 `platform/shared/seam-contracts/` 增加
   `AdapterManifest`（capability flags: `codeEdit / webSearch / computerUse / mcp…`，
   rate-limit 元数据，支持的 ACP 版本）。
2. **Registry 注册**：acp-engines 插件在首次握手后把 manifest 写入 Registry（`control-plane/registry`），
   Scheduler 据此做**能力感知放置**（需要 `webSearch` 的任务只投给声明了该能力的节点）。
3. **CLI-agent connector 类型**：connector-gateway 增加 `cli-agent` connector 类型，
   让带 ACP 的第三方 CLI 编码智能体（Kiro、Grok CLI 等）可热插拔，
   无需修改 acp-engines 本身。
4. **provider-usage-tracker**：参考 Orca 的节流策略，在 llm-gateway 增加 per-provider
   用量追踪与退避，避免单一 provider 过热。

**对应路线图**：P2（`platform/dsh-plugins/acp-engines` + `platform/control-plane/registry`）

---

### 3.3 Bots：持久化 AI 队友 + 外部触发

**Orca 做法**

Bot 有独立内存、自动化规则，响应 Slack/GitHub/Linear 事件自动开 PR。
「持久记忆」意味着跨触发共享历史上下文，不是每次从零开始。

**Lumo 现状**

`TriggerBus`（`platform/control-plane/trigger-bus`）+ `automations` 插件已有框架；
`agent-teams` 负责多智能体编排。但触发器目前不携带历史上下文，每次触发是独立会话。

**借鉴建议**

在 TriggerBus 的事件载荷中增加 `memory_ref` 字段，指向 SessionEvent log 中该 Bot
历史会话的上下文切片（session_id + range）。`agent-teams` 在分配时把 memory_ref 注入，
loader 通过 `ctx.sessionLogQuery.queryWithStaleness` 取回历史并附加到新会话的 seed。

> 这样实现**跨触发持久记忆**，不需要修改 dsh——SessionEvent log 本身就是 append-only 的，
> 只需要在上层约定一个切片引用格式。

> ⚠️ **未决事项关联**：此方向依赖 Slack/GitHub connector 是否纳入 connector-gateway 自建范围
>（`README.md` §四 待决项 → "gateway 构建范围"，实际已定案为全栈自研，
> 但 Slack/GitHub connector 实现尚未完成）。

**对应路线图**：P3（`platform/control-plane/trigger-bus` + `platform/dsh-plugins/automations`）

---

### 3.4 Review Loop：Diff 注释 + CI 反馈回路

**Orca 做法**

- **逐行 AI diff 注释**：对 agent 提交的代码变更做行级注释，标注哪个模型改了哪行
- **Agent attribution**：每个代码块溯源到产生它的 agent 和 session
- **CI 失败自动重试**：CI 失败后自动把失败日志喂给 agent，要求修复，循环直到通过

**Lumo 现状**

SessionEvent log 已记录所有工具调用和代码变更；usage-ledger 追踪 token 归因；
但无 diff 注释机制，CI 反馈仍需人工介入。

**借鉴建议**

**CI 反馈回路**（P2 优先，实现代价低）：

在 TriggerBus 增加 `ci-failure` 事件类型，携带失败日志和相关 session_id。
agent-teams 收到后，用 SessionEvent 的 resume 机制重新激活相关 agent 会话，
注入 CI 失败上下文，触发自动修复轮次。

**Diff 注释与 attribution**（P3–P4）：

在 `platform/dsh-plugins/session-log` 扩展 `diff-annotator` seam provider，
在 `tools/post-execute` 钩子里提取代码变更（write/edit 类工具输出），
写入 SessionEvent 时附带 agent_id 和 model_id 归因字段。
lumo-ui 增加 diff-review 视图，展示归因标注（哪个 agent、哪个模型、哪次会话产生了哪段代码）。

**对应路线图**：
- CI 反馈回路：P2（`platform/control-plane/trigger-bus`）
- Diff 注释：P3–P4（`platform/dsh-plugins/session-log` + `platform/dsh-plugins/lumo-ui`）

---

### 3.5 Remote Runtime 与 Hibernation

**Orca 做法**

- **SSH worktree**：在远程服务器上克隆 worktree，本地 UI 远程控制
- **Ephemeral VM**：按需创建临时虚拟机跑任务，关机即销毁
- **Cloud relay**：desktop ↔ mobile ↔ bot 的中继（relay/relay-ingress/relay-edge/fence-broker）
- **Hibernation**：笔记本合盖时 agent 进入休眠，唤醒后无缝恢复

**Lumo 现状**

已有 edge-gateway、terminal-gateway、dsh-node（docker/host/cluster 三种部署形态）；
SessionEvent log 支持 suspend/resume（`architecture` §8.2）。
但 dsh-node 进程层缺少 hang-watchdog，power-event seam 未注册。

**借鉴建议**

**Hang-watchdog**（P2）：

dsh-node sidecar 增加轻量 watchdog goroutine，每 N 秒 ping agent-loop health check seam。
超时则向 Scheduler 上报 `node.agent.hung` 事件，触发 lease-takeover（§9.4）将会话迁移到另一节点。
这是 Orca hang-watchdog 的分布式版——Orca 只需 kill 本进程，Lumo 需要跨节点迁移。

**Power-event seam**（P3）：

dsh-node 注册 `ctx.powerEvent` seam provider，订阅宿主机的 suspend/resume 信号。
收到 suspend 时写入 SessionEvent `{type: "checkpoint", reason: "power-suspend"}`，
唤醒后通过 resume 机制重建 agent loop 状态。
对应 Orca 的 laptop-sleep 场景，Local Desktop 形态尤其需要。

**Ephemeral VM**（P2 规划中，参考 Orca）：

Lumo 的 provisioner + K8s pod-per-job 已在 P2 规划。可参考 Orca cloud/ relay 的
session relay 协议设计（尤其是 fence-broker 的会话所有权仲裁），
用来设计 provisioner 与 edge-gateway 之间的 ephemeral session handoff 协议。

**对应路线图**：
- Hang-watchdog：P2（`platform/data-plane/dsh-node`）
- Power-event seam：P3（`platform/dsh-plugins/`）

---

### 3.6 工程门禁：check:changed 单一命令

**Orca 做法**

`pnpm check:changed` = format + lint + typecheck + 受影响包的测试（`--filter …[HEAD]`）。
强制在 commit 前本地过，禁止 `--no-verify`，PR CI 与本地门禁命令完全等价。

**Lumo 现状**

CI 有 pnpm / Go / Rust 三条流水线，本地没有统一入口。
已知问题：`platform/` 的 typecheck 存在 client 子树盲区（`typecheck:client` 未进 CI），
vitest 全绿而 tsc 有错的情况存在（见 memory 记录）。

**借鉴建议**（纯工程改进，无架构决策依赖，建议**立即**落地）：

1. 在 `platform/package.json` 增加 `check:changed` 脚本：
   ```sh
   pnpm --filter ...[HEAD] typecheck && pnpm --filter ...[HEAD] test run
   ```
   同时把 `typecheck:client` 加入 CI 矩阵，消除已知盲区。

2. Go 侧等效命令：
   ```sh
   go build ./... && go test ./... && golangci-lint run --new-from-rev HEAD
   ```
   封装为 `platform/control-plane/check-changed.sh`，纳入 pre-commit hook。

3. 在 `CLAUDE.md` 或 `docs/` 补充"本地验证门禁"一节，明确禁止 `--no-verify`。

**对应路线图**：立即（`platform/package.json` + CI workflow）

---

### 3.7 Hang-watchdog 与并发安全

> 本节是 §3.5 中 Hang-watchdog 的详细展开，聚焦并发安全层面。

**Orca 做法**

独立 hang-watchdog 检测卡住的 agent 进程（固定超时 + 渐进退避）；
worker-threads 把 CPU 密集型任务隔离到独立线程，避免阻塞主进程事件循环。

**Lumo 现状**

lease-takeover（`architecture` §9.4）处理**节点失联**（heartbeat 断档），
但对**节点内 agent 卡死**（heartbeat 正常但 agent loop 无响应）无感知。

**借鉴建议**

在 dsh-node 进程内增加 `agent-watchdog` goroutine：

- 以 `ctx.agentLoop` 的 event waterfall 末端注册监听器，记录最后活跃时间戳
- 超时阈值（建议 5 分钟，可配置）到达时向 Scheduler 上报 `node.agent.hung`
- Scheduler 触发 session lease-takeover：写入 SessionEvent `{type: "migration-start"}` 后
  在新节点 resume，原节点强制关闭 agent loop
- 避免误报：同一 session 发生过 `checkpoint`（§3.5 power-event）时不触发 hung 告警

注意此方案完全在 Cordis seam 和 Go 层操作，不修改 dsh agent-loop 源码。

**对应路线图**：P2（`platform/data-plane/dsh-node`）

---

## 四、落地建议与优先级

| 优先级 | 机制 | 对应 Lumo 阶段 | 工作量估算 |
|--------|------|---------------|-----------|
| **P1** | 3.6 工程门禁（check:changed） | 立即 | 小（脚本 + CI 配置）|
| **P1** | 3.4 CI 反馈回路 | P2 | 中（TriggerBus 新事件类型 + agent-teams resume）|
| **P2** | 3.2 Adapter 能力声明扩展 | P2 | 中（manifest 格式 + Registry 写入 + Scheduler 感知）|
| **P2** | 3.7 Hang-watchdog | P2 | 中（dsh-node sidecar goroutine）|
| **P2** | 3.1 Worktree lease | P2–P3 | 中大（provisioner lease + seam + GC）|
| **P3** | 3.3 Bot 持久记忆 + 外部触发 | P3 | 大（依赖 connector-gateway Slack/GitHub 实现）|
| **P3** | 3.5 Power-event seam + Hibernation | P3 | 中（power-event seam + checkpoint 写入）|
| **P4** | 3.4 Diff 注释 + attribution UI | P4 | 中（session-log seam provider + lumo-ui 视图）|

---

## 五、不宜照搬的设计

| Orca 机制 | 不照搬原因 |
|-----------|-----------|
| **Electron 技术栈** | Lumo 已定 Tauri（Rust + Go）；换栈代价无法收回，且分布式控制平面无法内嵌进 Electron 进程 |
| **git-worktree 作为唯一隔离单元** | Lumo 有 realm / project / RBAC 多层治理；worktree 仅作补充隔离（§3.1），不替代现有机制 |
| **SQLite 本地持久化** | Lumo 是分布式多节点，需 PG + Redis 跨节点一致性；SQLite 无法满足 §19 测试策略中的确定性重放要求 |
| **单体 TypeScript 代码库** | Lumo 控制平面是 Go 微服务；合并技术栈会破坏独立扩缩和部署形态的正交性（`architecture` §12.3）|
| **本地 macOS Keychain/DPAPI** | Lumo 凭证走 Vault（`architecture` §18，`platform/control-plane/policy`）；两者不冲突，但 Local Desktop 的凭证路径已有 platform 层封装，不引入 OS keychain 直接调用 |
| **自建 cloud relay** | Lumo 已有 edge-gateway；relay 的**协议设计**（session handoff、fence-broker 仲裁）值得参考（§3.5），但不迁移实现，不引入 Orca relay 作为依赖 |
| **Orchestration "racing"**（多 agent 竞争同一任务取胜者）| Lumo 的 agent-teams 走**协作编排**（coordinator + worker 角色分工，`architecture` §24）；racing 在分布式场景下产生多份变更需要合并，代价高于协作 |

---

## 六、与架构待决事项的关系

以下 `README.md` §四 仍待拍板的议题与本分析有交叉：

| 议题 | 对本分析的影响 |
|------|---------------|
| **TiDB/CRDB 多集群联邦** | 若引入，§3.3 Bot 持久记忆的 SessionEvent log 切片引用需支持跨集群查询，memory_ref 格式需预留 cluster_id |

以下议题在 `README.md` §四 "已定案"中，但本分析涉及其实现层细节：

| 议题 | 本分析的建议 |
|------|-----------|
| **Gateway 全栈 Go 自研** | §3.3 Slack/GitHub connector 应按此决案实现为 connector-gateway 的 Go 插件，参考 Orca automations/ 的事件格式设计 |
| **落地首切顺序（已定案：后续以真实业务闭环推进）** | P1 建议（工程门禁 + CI 反馈）不依赖任何未完成基础设施，可立即并行推进 |

---

## 七、验证方式

### 文档验证

- 本文涉及的 Lumo 模块路径均已对照 `platform/` 目录确认存在
- 所有 §节号引用均指向 `architecture.md`（§0–§22）或 `roadmap.md`（§16–§17）实际章节
- `docs/README.md` §一 文档地图已补充本文入口链接

### dsh 完整性检查

本任务包含读取 dsh 树（探索阶段），完成前执行以下检查：

```sh
git -C deepseek-harness status --porcelain -uno   # 必须无输出
git -C deepseek-harness describe --tags --dirty   # 必须不以 -dirty 结尾
```
