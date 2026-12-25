# Orca 借鉴：运行时隔离、恢复与事件接线

日期：2026-12-08。对应《Orca 借鉴分析》P2 的 worktree / watchdog、P3 的电源恢复，并连接 P1/P3 的外部事件与 P2 Adapter 执行。

## 工作区租约

`ctx.worktreeLease` 根据部署配置的 realm、projectId、repository、完整 Git revision 解析本机仓库。任务只携带稳定项目引用，不得传入可执行命令、分支名或任意路径。`LUMO_HOST_PROJECT_BINDINGS` 在承载节点配置，`LUMO_REMOTE_PROJECT_BINDINGS` 在父节点配置，均为 JSON 数组：

```json
[{"realm":"dev","projectId":"demo","repository":"example/demo","revision":"0123456789012345678901234567890123456789","workspaceRoot":"/workspace/demo"}]
```

路径须已挂载，仓库须对应上述 revision。父侧设置 `LUMO_TASK_ISOLATION=worktree` 后，调度要求项目工作区能力和 `isolation:worktree`，宿主创建 `.lumo-worktrees/<任务哈希>`，将路径注入原生 DSH child 的 cwd 或 ACP executor 的 cwd。每个任务独立 Git worktree，租约清单可在进程重启后重新识别。

完成与取消均进入租约清理。干净目录会回收，任务分支保留供审阅；未提交或未跟踪的工作成果保留，宿主日志给出路径。身份被改写、符号链接容器、丢失清单而工作目录仍存在时拒绝删除。worktree 负责文件隔离，现有 realm、owner、授权和沙箱仍负责访问控制。

## Watchdog 与恢复

节点 supervisor 独立于 Agent 事件循环检查仅监听 127.0.0.1 的健康接口，接口使用每次启动随机生成的 bearer secret。默认 `LUMO_AGENT_HUNG_TIMEOUT_MS=300000`、`LUMO_AGENT_WATCHDOG_INTERVAL_MS=10000`。流式输出、会话事件、状态与工具执行更新活动时间。休眠状态不计为卡死。

超时后写入 `plugin:lumo/runtime-checkpoint`，请求原生取消并保留 inbox；存在 Scheduler assignment 时，POST `/v1/nodes/{nodeId}/agent-hung` 写入 `scheduler_agent_hung`。数据库只接受匹配 realm / task / node / attempt 的活动 assignment，重复报告幂等。该观察不自行释放槽位，不宣称工具已经停止。

原生 `whenIdle()` 确认停止后，只有 **handoff 的 deny-all 工具配置**可返回有界 session seed。父 provider 建立新任务身份，并以 `avoid_nodes` 避开此前失败节点。`LUMO_HUNG_RETRY_LIMIT` 默认 1，可设 0–3。恢复仍重新验证 handoff 时效与继承的 metering owner 权限，取消可在新任务 admission 期间和执行期间生效。普通具备工具权限的运行、过大历史或不确定外部副作用需要审阅，不自动重放。

Agent 取消仍不收敛，或整个进程健康接口持续无响应时，supervisor 终止其进程树。POSIX child 使用独立进程组，Windows 使用 taskkill /T。容器/服务管理器负责进程重新启动；本实现不承诺对任意任务实现无损自动迁移，也不在父 provider 重启后自动延续一条尚未记录的重试链。`LUMO_RUNTIME_HEALTH_PORT` 可覆盖健康端口；compact bundle 已分别指定 node=8101、agent=8102，避免同容器冲突。

## 休眠与唤醒

`ctx.powerEvent` 在 Local Desktop 与分布式 dsh-node 装配中都会安装，Local 不依赖 subagent-host。事件源为 macOS NSWorkspace（系统 Swift helper）、Linux login1 D-Bus（dbus-monitor）、Windows PowerModeChanged（PowerShell）；helper 不可用会告警，平台仍可通过 supervisor 的 SIGUSR1 / SIGUSR2 转发 suspend / resume。

动态 Cordis 入口位于 dsh-node 自身的 `runtime-resilience-plugin.ts`，源码环境使用该入口，桌面包使用 staging 生成的 `.js`。staging 会同时编译 runtime-resilience 与 control 的相对依赖，避免安装包依赖开发机源码路径。

休眠前写 checkpoint、取消当前原生 turn 并保留已领取 inbox，flush 持久化/复制；休眠期间 pre-step 会恢复已领取消息并拒绝执行。唤醒事件顺序处理且合并重复通知。恢复先等待原执行静止，再检查 recovery journal；存在 orphan effect，或休眠打断工具但没有 journal 可以证明结果时，任务保持暂停。其余原生 Agent 在原会话内继续。ACP 执行使用独立超时和取消，不宣称支持原生 Session 的电源 checkpoint 重放。

自动化测试验证事件/取消/并发恢复语义。本次未执行实际合盖、系统休眠、Windows 电源事件或 Linux 系统总线验收；部署需具备对应系统 helper。

## Adapter 与自动化入口

父端 `LUMO_REMOTE_ADAPTER_ID` 指定 adapter，`LUMO_REMOTE_ADAPTER_CAPABILITIES` 为逗号分隔的能力列表。placement 要求 `adapter.<id>` 和 `adapter.<id>.<capability>`。宿主通过 adapterExecution seam 执行，同时保留工作区租约、admission fence、取消、计量委派及终态回执；请求不能选择任意 executable。详细握手/manifest配置见 `orca-adapters-quality-2026-12-08.md`。

Compose 与 Helm `dshExecution` 已暴露工作区、watchdog、重试、Adapter 和 `automationTriggers` 配置。Adapter Registry URL 同时传入 DSH 与 Scheduler，默认空值。自动化绑定默认关闭；Helm 空对象不会注入触发器配置。

Flows `agent.trigger` / `agent.ci-repair` / `agent.ci-result` 使用审核过的 bindingId 和 projectId。Bot 驱动还须满足现有 team、captain、assignee 和冻结授权。`LUMO_AGENT_TEAMS_URL` 指向固定运行时；`LUMO_AGENT_TRIGGER_TIMEOUT` 默认 `10m`，最多 `30m`，避免通用 60s HTTP 超时截断有效 Agent 回执。未知响应、错误类型、错误 session/event/attempt、缺失已完成 run ID、超时均保持 unknown，不盲目重试。预览只展示权限、成本及外部副作用，不执行 Agent。

Slack 验证原始 body 和请求时间戳签名；GitHub 验证原始 body HMAC。realm、外部 scope、CI session 绑定来自部署配置，sender 需通过 governance subject 映射。GitHub 用签名 body 的 SHA-256 去重，更换未签名 delivery header 不会得到新的执行身份。CI success 使用单独配置的 success_event；无匹配绑定不发起执行。

Compose 使用 `LUMO_BOT_CHANNELS_PATH=/absolute/path/channels.json` 指定实际渠道文件，再将 `platform/deploy/compose.bot.yml` 加入 `LUMO_COMPOSE_EXTRA_FILES`（已有多个覆盖文件时用冒号追加）。该覆盖文件为 Flows 单独透传 `SLACK_SIGNING_SECRET`、`GITHUB_WEBHOOK_SECRET` 与通用 `LUMO_BOT_ALERTS_KEY`。只需设置渠道文件实际引用的密钥；其他密钥可以为空。Flows 的 ParseConfig 仍在启动时拒绝所选渠道缺密钥或密钥不足 32 字节。

## Diff 审阅接线复核

已对照固定上游工具实现确认 `write` / `edit` 的 `file_path` 参数，以及 `tools/execute` → `tools/post-execute` → `tools/result` 生命周期。仅最终成功的编辑生成归因记录；执行开始时冻结 Agent 所选模型身份。原生同 Agent 的 edit/write 为独占调用，多个 Agent 在同一进程共享文件时仍可能重叠；检测到重叠会省略这两次快照，避免把合并结果归给某一调用。不同进程或终端产生的并发修改不属于该审阅能力的完整审计范围。

新文件可以同时创建此前不存在的父目录。采样会逐层拒绝符号链接、`.git`、越界路径、二进制和超限文件。分布式读取先执行现有请求身份验证，再检查会话 owner / realm / project；权限服务不可用时拒绝读取。Local 模式沿用本地身份边界。UI 的 React 文本渲染、回执会话匹配和过期响应处理均通过组件测试；本次未做真实浏览器人工验收。

## 验证记录

- TypeScript 服务端 `tsc --noEmit`：通过。
- runtime / watchdog / worktree / host result / remote provider / listener-fence：6 个 Vitest 文件，45 项通过，包含真实 Git worktree、真实 DSH loop 和回环 HTTP。
- Flows 完整 `check-changed.sh --module=flows`：通过（gofmt、build、vet、`go test ./...`），覆盖签名、篡改、scope、subject授权、GitHub去重、回执形态、超时及纯预览。
- Diff collector / API owner 边界 / UI / 实际桌面 staging：4 个 Vitest 文件，20 项通过。新增嵌套目录、祖先符号链接、重叠调用和模型切换回归验证。
- 全平台 guard、服务端与客户端 TypeScript：收尾修改后再次通过。
- Scheduler server / store / domain：通过。新增 `TestHungObservationFencesAssignmentWithoutReleasingExecution` 活库测试已编译；未设置 `LUMO_TEST_PG_DSN`，本次跳过活库执行。
- Helm lint 与开启 DSH node/web 的模板渲染：通过。
- Compose standalone、compact 合并 `config --quiet`：通过，未启动或修改运行中部署。
- `git -C deepseek-harness status --porcelain -uno`：无输出；tag 为 `dsh-v0.2.3-alpha.2`，无 dirty。
