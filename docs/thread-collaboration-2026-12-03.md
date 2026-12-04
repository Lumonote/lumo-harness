# Thread、质量采集与上下文交接

2026-12-03。本次实现对应 F10、F19、F20；`docs/architecture.md` 为架构依据。

## Thread 固定工具与恢复

`threadExecution.toolActions` 由节点可信配置列出连接器 ID、操作名与 manifest 版本，并与当前 Governance preset 的 connector_ids 取授权交集。模型只能调用两个局部工具：固定操作调用与动作日志查询。每次调用、等待人工审批后的重试以及每次模型调用均重新核对当前授权。凭据由 Connector Gateway 解析，不写进交接包。

请求将固定 manifest 版本传入网关；manifest 升级后，Validate、Invoke 与已持久动作回放均拒绝版本不符的请求。审批 hash 也绑定版本。动作幂等键绑定 Thread run 和工具 call ID；发生未知结果时只查询原动作，不重新发起写操作。

模型产出先等 Agent 和持久会话写入器关闭，再持久保存不可改写的 outcome。撤销计量授权成功后，才把回合转换为终态。若撤权或终态响应失败，后续只撤权并恢复已保存的 outcome，不启动第二次模型执行。即使业务授权已经撤销，服务身份仍可以清理精确匹配的原回合；清理接口不返回产物给未授权调用方。会话关闭失败保持 uncertain，不允许自动接管或重跑。

本地 Thread 继承当前父会话真实 budgetScopeRef。跨节点邮箱携带计量服务签发的一次性不透明授权和接收会话标识；目标节点 adopt 后再解析相同预算根。当前授权的有效期仍由已有计量委派协议规定。等待过期、父会话撤权或已消费的授权一律拒绝，不能自动新开预算池；超出授权有效期的长时休眠需要协调方重新明确授权后建立新命令。

新增部署迁移 `053_thread_round_cleanup_delegation.sql` 与 Store 初始化 DDL 使用相同字段，保留旧迁移不变。

## 真实质量采集

可信服务 `ctx.agentTeamsQuality` 提供 `scope/catalog/start/collect/cancel/list/report/recommend/dispose`。它不注册为模型工具。管理 BFF 依据已验证身份和服务 `scope()` 核验管理员角色、realm、ownerUserId，projectId 固定来自服务装配，不能接受浏览器自报身份或执行配置。

`qualityExecution` 必须固定 Governance 地址、taskId、projectId；每个成员固定 presetId、presetRevision、provider、model、systemPrompt 与技能 id/version/content。实际配置摘要绑定上述全部内容；公开配置 ID 附带摘要，变更技能内容或角色配置会成为另一份实验配置。当前 Governance 对用户、任务贡献权限、项目、角色和 preset 的授权在模型调用前及运行中重查。独立 preset 金额上限或知识库权限尚不在这个无工具采集配置内，因此明确拒绝。

三个拓扑均通过公开 `agents.create` 创建新持久会话：planner-worker 的规划与执行、pipeline 各阶段、deliberation 的独立候选与协调员，以及独立 reviewer。所有成员都不能调用工具。worker 和 reviewer 只收到公开任务和输入证据，不收到 expected。自动评分在服务端与隐藏参考答案对照，模型的批准不等于通过。

采集 ID 必须是 UUID，持久 CAS 准入。重复请求返回已有结果，不再次花费模型调用。`start` 在持久准入后返回 running；`collect` 等到终态；`cancel` 取消当前会话并等待证据保存。运行记录带有有限租期，跨实例不能把仍在租期内的任务当成中断；过期的未完成记录明确标为 failed，不自动重跑。插件卸载会取消并等待当前采集。

保存内容包含原始 Session events、每个角色的最终输出、固定版本摘要、独立审核结果、时间戳和真实计量引用。计量查询从 `llm_meter_intents` 读取精确 realm 命名空间、用户、项目、trace 和 session；只有全部调用已结算且用量、金额已知时才返回金额，否则是 null。费用包含该实验所有角色和审核调用。没有费用或完整会话证据时，建议不能 eligible。

`recommend` 只输出建议和 gate 检查，不修改生产路由。测试中的 mock provider、test-only 引用和合成结果是验证采集实现的夹具，不能充当真实业务质量基线。目前未在仓库中伪造或填充外部模型实测结果；实际结果由部署配置下启动采集后产生。

### 管理入口与接口

管理员可从「管理工作台 → 项目与任务 → 团队质量评测」选择服务端套件、配置和 1 至 20 次重复；页面显示角色/模型/版本、固定项目、会话数量与费用说明。只有点击「启动真实评测」才执行。浏览器重复启动沿用同一个 UUID；响应丢失、409 或 500 后冻结参数并只允许人工重试原请求。明确 400 拒绝后允许修正表单，但仍沿用原 UUID；即使旧请求实际上已被准入，服务端的不可变输入校验也会阻止第二次收费执行。可以通过「查看原请求记录」恢复已准入回执，404 不会释放原 UUID。打开页面、刷新、查看报告和轮询均不启动模型。

同源接口统一使用 `/lumo/api/team-quality`：

| 接口 | 行为 |
| --- | --- |
| `GET /catalog` | 固定套件、配置和服务范围；不暴露角色提示或技能正文 |
| `GET /collections` | 当前服务范围中的持久化记录 |
| `POST /collections` | 仅接受 id、suiteId、configurationId、repetitions；持久准入返回 202 和 Location，已有终态返回 200 |
| `GET /collections/:id` | 实时状态、质量指标、原始会话与计量证据，以及准确的政策绑定摘要 |
| `POST /collections/:id/cancel` | 明确取消原评测并保存终态回执；不创建替代执行 |
| `POST /recommendations` | candidateId、可选 baselineId 与严格 `parseQualityPolicy` 政策；只返回建议 |

所有接口拒绝查询参数及未知 JSON 字段。管理员身份、owner 或 realm 不匹配会在读取记录或执行前拒绝；未装配服务返回 503。页面在运行时轮询，终态停止；身份切换或权限拒绝清除旧报告。未知费用始终显示「尚未结算」，不会显示零成本。政策配置摘要与内部执行配置摘要不同，页面提供服务端计算的 `policyBinding`，避免混用。

政策 JSON 使用 `lumo-team-quality-policy/v1`，必须包含 `suite_digest`、`configuration_id`、`configuration_digest`、`min_repetitions`、`min_success_rate`、`max_defective_approval_fraction`、`max_rework_rate`、`max_p95_ms`、`max_microusd_per_success` 和 `baseline`。前三个绑定字段取报告中的 `policyBinding`；阈值由管理员明确填写。无基线时 `baseline` 为 null；有基线时同时选择对应记录并提供严格基线政策。

## 最小上下文交接

交接包具有严格闭合字段：目标、验收条件、决策、未完成项、版本化产物摘要、权限范围、来源、摘要字节上限、过期时间和内容摘要。只带已发布的必要产物，默认不带完整父会话。常见字面凭据（私钥、Bearer、password/api-key/access-token/secret 等）会脱敏，覆盖 JSON 双引号键、单引号键及含空格/转义字符的引号值；这属于限定模式的过滤，不宣称能识别任意自然语言中的秘密。

团队持久化原交接包，在发送前、执行中的状态检查、结果日志与原子任务收尾中重新比对任务验收、依赖政策、来源产物摘要和有效期。收尾会停止新轮询并等待在途授权检查；重启后的 reconcile 和邮箱结果读取也复核原绑定，过期或来源撤回的结果不能成为已完成任务。接收端验证包结构、摘要、字节上限和有效期，并通过父级或 adopted 计量授权重新确认 owner。recipient 是逻辑成员名，不能自行授予任何权限。远程 host 和本地交接均创建新会话并拒绝全部工具；Thread 自身只获得前述固定工具清单，且从 Governance 权威任务合同生成目标与验收部分。模型提示中的额外内容不会覆盖结构包。

## 验证

已验证固定连接器版本在 dispatch 前拒绝，Ask 批准后再次撤权检查，本地/远程独立会话交接，真实 Agent 工具循环、质量采集和隐藏参考答案隔离，结果清理失败后不二次执行，以及真实 PostgreSQL 计量证据与 Thread 会话恢复。平台类型检查和六类 guard 通过；未扩展 guard baseline。独立需求与 fresh 质量审核均已批准。

F19 管理接线先通过失败测试确认原入口返回 404 且页面缺席，再实现路由和页面。最终 7 个相关文件共 125 项测试通过，覆盖签名身份、管理员/owner/realm 越权、固定配置输入、持久准入后立即返回 202、重复请求与终态回放、明确取消、严格政策、页面只读加载、丢响应重试、运行中轮询、终态停止、身份切换与撤权后的晚响应丢弃。全 platform 类型检查与 UI host/browser 两侧不落盘打包检查通过。host 入口体积 166131 字节，低于既有 166310 字节上限。

### 2026-12-03 收尾回归

评测在途授权轮询撤权后必须清除 completed 标记，包括迟到于模型结束的拒绝。独立需求审的四个运行时用例已由失败复验通过；本地 67 项定向回归通过，覆盖明确拒绝后的表单修正、原请求恢复、取消执行结束确认，以及交接包在重启恢复和邮箱读取时过期。此记录说明实现者验证，独立复验仍以评审报告为准。

最终需求审同时验证：已在有效期内原子完成、且身份和完整结果精确匹配的历史回执在 TTL 之后仍可读取；未确认结果继续受当前来源和 TTL 约束。质量审新增并修复两个问题：任务板 journal 暂时失败时，健康邮箱仍保存原始结果供后续对账；评测记录所有已启动的失败或取消试验及其已发生费用，不统计尚未启动的题目。部分结算时总费用保持 null，并单独保留已知金额，成功试验也遵循相同规则。

fresh 质量审独立复验 11/11、仓库定向回归 35/35 通过。新增邮箱恢复场景验证了未 finalized 不直接成功，以及 TTL 到期、来源撤回、取消后均不误交付。最终报告为 `/tmp/lumo-thread-quality-review/report.md`；未执行外部付费推理或真实多机验收。

已启动的失败或取消试验现在也持久化为质量样本，保留已产出的候选与已发生费用；未开始的题目仍列为未覆盖。参与者开始后立即写入 uncertain 检查点，每个会话结束后更新费用与证据。部分费用未结算时总费用仍为 null，但已知部分计入 total_known_microusd。原子收尾曾经接纳的交接结果允许按 finalizedAt 回放；未接纳的历史信封仍需重新检查当前 TTL 和来源。
