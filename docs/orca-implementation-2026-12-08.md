# Orca 借鉴功能交付：P1–P4

实施日期：2026-12-08。本文对应 [Orca 借鉴分析](./orca-reference-analysis.md) 第四节的全部八项落地任务。实现位于平台插件、控制平面和部署配置中，使用锁定 DSH 的公开扩展接口。

## 功能与入口

| 阶段 | 功能 | 实际入口 |
| --- | --- | --- |
| P1 | 统一工程门禁 | `platform` 的 `pnpm check:changed`、CI、`.githooks/pre-commit` |
| P1 | CI 失败修复回路 | Flows 的 `agent.ci-repair` / `agent.ci-result` → AgentTeams 持久 Thread create/resume |
| P2 | Adapter 能力注册与 CLI 热插拔 | `AdapterManifest` → ACP 握手 → Registry 五分钟租期 → Scheduler 能力放置 → 承载节点 ACP 执行 |
| P2 | Agent 卡死检测 | dsh-node 独立 watchdog → runtime health → Scheduler hung 回执及受限恢复 |
| P2 | Worktree 隔离 | `LUMO_TASK_ISOLATION=worktree` → 节点租约 → 原生/ACP 工作目录注入 → 保留成果的 GC |
| P3 | Bot 记忆与外部事件 | Slack/GitHub 验签 ingress → 持久 TriggerBus → `agent.trigger`；受授权 `memory_ref` 切片 |
| P3 | 睡眠与唤醒 | 原生系统通知 → `powerEvent` → 可恢复插件 checkpoint → 原生 Agent 暂停/续跑 |
| P4 | 代码变更归因与审阅 | session-log 编辑快照 → `diffAnnotator` → `/lumo/api/diff-review` → 本地管理/交付页 |

适配器、工程门禁和 Provider 用量配置详见 [适配器与门禁说明](./orca-adapters-quality-2026-12-08.md)。运行时、隔离和休眠配置见 [运行时说明](./orca-runtime-2026-12-08.md)。

## CI / Bot 部署配置

先通过既有 Collaborator / AgentTeams 管理接口登记一个属于固定用户、项目、节点的可执行 Thread。`LUMO_THREAD_EXECUTION` 使用现有固定 Agent、preset revision、provider、model、Governance 地址与 Session Owner 服务配置。然后配置：

```json
{
  "clusterId": "cluster-a",
  "bindings": [
    {
      "id": "repo-ci",
      "threadId": "reviewed-thread-id",
      "maxRepairAttempts": 3,
      "memorySessions": ["approved-history-session"]
    }
  ]
}
```

把上面 JSON 作为 `LUMO_AUTOMATION_TRIGGERS` 传给承载 Thread 的 dsh-node。Compose 已透传该变量；Helm 使用 `dshExecution.automationTriggers`。自动化依赖既有 durable storage、Session Owner、Governance、metering 和 Thread runner；缺少必需配置时拒绝启动该功能。

Flows 配置 `LUMO_AGENT_TEAMS_URL` 为该节点的 Web 服务地址，`LUMO_AGENT_TRIGGER_TIMEOUT` 默认 `10m`，可按 Thread 的期限配置到最多 `30m`。Helm 对应 `flowAgentTriggers.runtimeUrl` / `timeout`。

已审核流程节点的配置包含 `bindingId`、`projectId`。Bot 触发还必须包含既有授权所需的 `teamId`、`captainSessionRef`、`assigneeWorkerId`，并为外部发送者授予对应的 `agent.trigger`、`agent.ci-repair` 或 `agent.ci-result` capability。授权既检查 ingress 时冻结的 grant revision，也重新检查当前治理状态。

```json
{
  "id": "repair",
  "operator": "agent.ci-repair",
  "config": {
    "bindingId": "repo-ci",
    "projectId": "project-id",
    "teamId": "team-id",
    "captainSessionRef": "captain-session",
    "assigneeWorkerId": "agent:approved-agent"
  }
}
```

原有 Thread 工具权限保持生效：修复需要预先配置并经当前 preset 批准的仓库读取、代码提交、检查执行等 Connector 操作。未配置工具时只能产生文本分析。自动化不从 webhook 输入接收命令、执行身份或权限；写操作继续走 Connector Gateway 的既有审批与动作回执。此轮新增集成测试使用实际 Agent loop、JSONL 会话持久化和受批准 Connector fixture，覆盖两次失败修复、同会话 resume、重复投递去重及 CI 通过后停止。

控制面内部入口为 `POST /lumo/runtime/automation-triggers`，要求服务 Bearer token 以及部署固定的 `x-lumo-realm`、`x-lumo-user`、`x-lumo-project`。事件形式如下：

```json
{
  "binding_id": "repo-ci",
  "event_id": "unique-delivery-id",
  "kind": "ci-failure",
  "session_ref": "thread-session-ref",
  "run_id": "workflow:12345",
  "text": "失败检查输出和相关日志",
  "memory_ref": {
    "session_id": "approved-history-session",
    "from_seq": 12,
    "to_seq": 38,
    "cluster_id": "cluster-a"
  }
}
```

`kind` 为 `bot`、`ci-failure` 或 `ci-success`。成功事件交给 `agent.ci-result`，普通外部消息交给 `agent.trigger`。事件无法重定向部署绑定的 Thread；绑定一旦有持久状态，修改其 Thread/session 会被拒绝。

## 幂等、失败与记忆

每个 binding 的准入、累计修复次数和事件回执保存到 storage KV。PG 必须提供原子 CAS。相同 event ID 和相同内容返回原回执；相同 ID 改变内容会被拒绝。并发事件不能重复获准运行。每轮都读取 Collaborator 最新已结算轮次，手动执行插入新一轮不会导致下一自动化轮次使用旧编号。

`maxRepairAttempts` 默认 3，范围 1–10，按 binding 生命周期累计，因此更换 CI run ID 不能重置预算。达到上限返回 `limit-reached`。某个 CI run 已成功后，其晚到失败事件返回 `ci-passed`。正在执行时到达的成功事件也会被保存。

在真正准入 Thread 之前，自动化保存该轮 `requestHash`。若连接中断或执行结果不确定，保留 `active`，返回 `uncertain`；重新投递同一事件只查询同一 Thread、attempt、run ID 和 requestHash 的权威回执，不重新执行工具。只有终态并且清理完成的回执可解除阻塞。真正没有终态、准入前崩溃或仍有待清理状态时，保持阻塞并要求按既有 Thread 运维流程处理。不要通过删除回执强行重跑。

每个 binding 最多保留 1000 个事件回执；达到容量时拒绝新事件，需要先归档并创建新的绑定。终态失败的 Thread 也须通过现有生命周期管理创建新的 Thread。

`memory_ref` 最多引用 200 条连续事件、32,000 字符的对话文本。来源必须是目标 Thread 自身，或部署绑定显式允许的 `memorySessions`，并通过相同 owner / realm / project 检查。读取使用 `queryWithStaleness(maxLag=0)`；有缺口、复制陈旧、越权、跨集群引用均拒绝。工具结果、参数和附件内容不注入提示。`cluster_id` 已预留；未实现跨集群读取。本地没有复制日志查询服务时，该跨会话切片功能明确不可用；同一个 Thread 的正常恢复仍由既有持久会话完成。

## Slack / GitHub 接入

复用已有 Go Flows Bot ingress `POST /v1/bot/events/{channel}` 和持久 TriggerBus，不新增第二套事件队列。将下面的 JSON 保存为渠道配置文件，并将 `LUMO_BOT_CHANNELS_FILE` 设置为 Flows 进程可读的文件路径；容器部署时把该文件只读挂载到相应路径。签名密钥从 `secret_env` 指定的环境变量加载，至少 32 字节。

```json
[
  {
    "id": "slack-team", "realm": "team", "event": "bot-message",
    "provider": "slack", "external_scope": "T012345",
    "require_subject": true, "secret_env": "SLACK_SIGNING_SECRET"
  },
  {
    "id": "github-ci", "realm": "team", "event": "ci-failure",
    "success_event": "ci-success", "provider": "github",
    "external_scope": "owner/repository", "session_ref": "thread-session-ref",
    "require_subject": true, "secret_env": "GITHUB_WEBHOOK_SECRET"
  }
]
```

Slack 使用原始请求体 HMAC，时间偏差窗口五分钟，支持签名 URL 验证，过滤 bot/subtype 消息避免回声。GitHub 使用原始请求体 HMAC，限定 repository，消费 `workflow_run` / `check_run` 的 completed failure、timed_out 和 success。GitHub delivery header 不在签名中，去重使用已签名请求体的 SHA-256，改 header 不能重放执行。发送者分别映射为 `team:user` 和 `github:<sender-id>`，未配置治理映射/授权的发送者被拒绝。

Compose 部署把上述文件保存到宿主机绝对路径，并在部署环境设置实际启用渠道的 `SLACK_SIGNING_SECRET` / `GITHUB_WEBHOOK_SECRET`：

```sh
export LUMO_BOT_CHANNELS_PATH=/absolute/path/channels.json
LUMO_COMPOSE_EXTRA_FILES="$PWD/platform/deploy/compose.bot.yml" \
  ./platform/deploy/up.sh cluster -d --build
```

Standalone 可将命令中的 `cluster` 改为 `standalone`；已有覆盖文件时用冒号把 Bot 覆盖文件追加到 `LUMO_COMPOSE_EXTRA_FILES`。覆盖文件只读挂载渠道 JSON，并通过 `LUMO_BUNDLE_FLOWS_SLACK_SIGNING_SECRET` / `LUMO_BUNDLE_FLOWS_GITHUB_WEBHOOK_SECRET` 将密钥交给 Flows。未启用通用 alerts 渠道时无须设置 `LUMO_BOT_ALERTS_KEY`；空的未使用密钥不会阻止 Compose 配置解析，已选渠道缺密钥仍由 Flows 启动校验拒绝。

Check run 把 output 的 title/summary/text 作为上下文。Workflow run 提供名称、结论和 URL；完整构建日志需由已有受批准 Connector 读取，或由可信 CI 集成明确提供 `logs`/`text`。此入口不会自动访问 webhook 中的任意 URL。外部事件接收成功只表示持久入队，执行状态继续在 Flow Run / Thread 回执中查询。

新增迁移 `057_bot_agent_capabilities.sql` 扩展既有 capability CHECK，与服务启动 DDL 一致；旧迁移保持不变。

## Diff 审阅

在本地“管理”或引擎管理页面、集群“交付”页面输入原生 DSH 会话 ID。服务端验证当前登录身份；集群查询还需 Session Owner 匹配用户、realm 和所选项目。归因记录使用 `plugin:lumo/diff-attribution` 可忽略插件事件，不添加私有核心 SessionEvent 类型。

支持 `str_replace_editor`、write/edit 类工具；在允许执行后采集 before，在 post-execute 采集实际 after，最终成功结果才提交记录。记录携带文件、会话、Agent、provider/model、tool call 和原始/新内容。视图展示编辑块的原行/新行编号，并按编辑回执标明来源；不是整个仓库的 Git blame。未启用功能时的旧历史不会补造归因。

仅采集工作目录内的普通文本文件，支持编辑工具创建多级目录及新文件，排除 `.git`、symlink（含祖先目录）、二进制和超过 128 KB 的文件。归因冻结执行时的模型；同进程中重叠编辑同一文件时省略冲突记录，避免误标。一次查询最多展示最新 200 条且总计不超过 2 MB。终端命令、外部 CLI/ACP 自身文件改动和任意工具输出不被推断为文件 diff。跨进程并发任务宜启用 worktree 隔离，避免多个执行器共享文件的交错变更。

## 验证与验收边界

已完成的本地验证：

- 统一 TypeScript 静态门禁整体通过：工程守卫、服务端、浏览器端以及 agent-teams / knowledge 两个 evaluation 工程。
- 统一 Go 门禁覆盖全部 18 个模块：`gofmt`、`go build ./...`、`go vet ./...`、`go test ./...` 均通过。需要活服务的用例仍按既有环境开关跳过。
- 工具目录 Node 测试首轮 93 项通过、1 项因回环 HTTP 开关跳过；打开开关后该项单独通过。随后新增的门禁 CLI 解析回归通过，门禁专用测试共 3 项。
- CI 自动化与真实 Thread runner 集成：45 项通过，覆盖真实 Agent loop、批准的 Connector 写文件、同会话恢复、幂等与停止条件。
- Adapter 声明、发现、执行与恢复回归：46 项通过；运行时 / watchdog / worktree 等回归：45 项通过。
- 全平台 Vitest 执行发现 521 个文件、4488 个测试：467 个文件通过、1 个文件失败、53 个文件跳过；4100 项通过、3 项失败、385 项跳过。唯一失败文件是 Diff collector：全量进程先缓存了旧实现，运行期间又读到新增的三项测试，失败结果分别对应旧版的新目录、模型归因及并发行为。代码停止修改后，Diff collector / UI API / UI 组件独立复测 17 项通过，真实桌面 staging 独立复测 3 项通过，包含全部三项原失败用例；本次没有再运行一次全量零失败测试。
- Helm lint、开启 DSH node/web 的模板渲染和 Compose standalone / compact 配置检查通过。新增 Bot 部署测试覆盖 Standalone / Cluster × Slack / GitHub 四种配置，验证可选密钥仅透传 Flows 及渠道文件只读挂载，已接入 CI production-gates。桌面 staging 验证实际包含休眠恢复入口及依赖。
- `git diff --check` 通过。上游 `deepseek-harness/` 只安装依赖并生成忽略的构建产物，源码与锁文件保持洁净；版本为 `dsh-v0.2.3-alpha.2`，无 dirty 标记。

真实 Slack/GitHub 账户、第三方 CLI、跨物理节点故障转移、宿主合盖唤醒和生产部署没有在本机演练。Docker daemon 当前未启动，未配置 PostgreSQL/S3 测试端点；385 项跳过的全平台测试以及 Go 活服务用例不能视为验收通过。新增的 Registry 适配器租期、Scheduler hung assignment 与 Collaborator 最新轮次读取活库测试需在配置测试数据库的 CI 中执行。本次未提交、推送、部署或安装 Git hooks。
