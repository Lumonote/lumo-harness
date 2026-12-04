# 模型路由、预算预留与持久计量（2026-12-03）

本次把 F06/F17/F18 接入 Go `/v1/chat/completions` 与原生 `llm/stream`。上游 `deepseek-harness/` 源码保持只读。

## 预算语义与启用

Go 和 TypeScript 都检查用户/项目 token 树与 `governed-run` 金额上限。修复 Go 漏查、漏累加金额 cap，以及 `soft_limit=NULL` 没有按总预算补齐的问题。原有 `reserve` 是非严格预检：可有单次越界，已花达到 cap 后拒绝；这个行为仍是默认。

Go 配置 `LUMO_LLM_STRICT_MAX_TOKENS` / `--strict-max-tokens`，TS 配置 `strictMaxTokens` 可启用严格预留。它表示每次调用预留的总 token 上界，并按输入/输出较高费率预留金额。启用后要求已知费率、显式输出上限、可界定的文本请求；输入序列化字节数的保守界与输出上限必须能装进预留。多模态暂拒，Go `n>1` 暂拒。提供方必须遵守输出上限；本地预留不能强制一个不守协议的外部模型停止收费。

预留与双树/cap 检查在同一 PG 事务，锁顺序为 user→project→scope；并发不会重复消费同一可用预留。正常结算原子释放预留、扣真实预算、写 outbox。只允许 `prepared` 阶段的安全取消/失败释放。该阶段有两分钟租期；初始化后的重试和下一次准入都会回收超期预留，重启不会永久占住额度。派发先锁定同一 intent，再用数据库当前时钟检查同一租期，超期预留无法再派发。`dispatched` / `pending` 的未知结果保持 liability，不因租期过期释放。

远程子 Agent 通过可信父进程的 `meteringScope.delegate()` 取得一次性 opaque grant。`subagent-remote` 在每次 start 同步取得当前计量服务，服务缺失时拒绝；放置及 grant 签发等待期间服务被替换也拒绝。放置完成后重新校验原会话绑定，把 grant ID 交给 `subagent-host.runChild()`；承载进程在创建 Agent 前原子采用该 grant，继承 owner、project、批准模型路由、trace 和根 `budgetScopeRef`，调用结束释放绑定。wire 不接受调用方选择的 pool 或 owner。grant 绑定 realm、parent session、child session，十分钟内一次采用；采用后最长二十四小时有效，父绑定撤权会阻止后代再次调用。数据库/撤权校验失败时不退回宿主身份。未绑定治理身份的旧远程调用保持既有兼容行为。

同一根任务下的父/子请求共用金额池行锁和 `scope_ref` 预留汇总；子任务结算累加到根任务 cap，用户/项目 token 树仍保留原身份。Go 从数据库中的已采用 grant 解析 child→root，校验 realm 与 user/project，忽略请求里任何自行指定的 pool。独立治理 Thread 的默认 pool 仍是自己的 session；需要参与父任务的执行方必须通过可信绑定继承根 pool，不能使用任意 HTTP header 指定它。

## 部署路由

Go `/v1/deployments/{id}` 的 PUT 管理入口配置逻辑模型下的部署：actualModel、URL、密钥、费率、tenantAllowlist、capabilities、enabled、healthy、approvedFallback、priority、routingPolicy。`routingPolicy` 是同一逻辑模型共用的策略；PUT 省略时保留原值，GET 在每个部署返回它与只读 `latencyMs`。它沿用外层 control-plane token，并额外要求 admin 身份头；响应不回传密钥。配置部署集后，以部署集为准；不能退回 legacy provider 绕过租户/能力限制。空 allowlist 拒绝全部租户。旧 `llm_providers` 单路由保持兼容。

候选仅包含主部署及明确批准的 fallback。策略 `priority` 按 priority/id，`price` 按输入/输出较高费率，`latency` 按成功请求实测耗时的 EWMA（新样本权重 0.2，未知延迟排后）排序；价格/延迟相同时以 priority/id 保持确定性。若原主部署未批准为 fallback，它不能在另一部署先失败后被当作备选。请求能力由 stream/tools、`response_format` 的 json_schema/json_object 和实际消息中的 image/audio 类型决定，健康标志和共享 PG 熔断过滤候选；连续 3 次失败打开 30 秒，后续成功重置。429/5xx、连接失败、首字节前失败可选择已批准 fallback；已回传任何响应字节/响应头后禁止拼接另一部署的结果。每次尝试分别持久计量，失败尝试缺 usage 不会变成免费调用。

TS `MeteringConfig.nativeRoutes` 定义逻辑 provider/model 到 native deployments，另需可信 `tenantId` 与 session 绑定的 `modelRoutes`。候选必须同时在三处被允许：部署 tenant allowlist、所需 capability、可信 session 的 provider/model/billingModel。`nativeRoutes[].policy` 同样支持 priority/price/latency，价格来自当次启用的报价注册表，延迟来自持久测量。过滤所有允许列表之后才排序，便宜或快速的未批准部署不能加入候选。实际候选重新走原生 `llm/stream`，因此每次都有预算和计量。所有候选保持原始会话绑定的对象身份；异步报价/准入之后、派发之前重新检查，撤权或同名重新绑定都会拒绝，不能改用 host 默认用户。通过 waterfall 的 `this` runtime 调用公开 `stream()`，未改动上游或私有调度。原生错误 finish 可在首 chunk 前触发 fallback；任意 chunk 已传给消费者就不再切换。

## 持久计量和核对

`platform/control-plane/metering-schema/settlement.sql` 是 `llm_meter_intents` 的唯一 DDL 来源：Go 的共享模块通过 `go:embed` 携带，网关 `Store.Init()` 自行初始化；TS 直接读取同一文件并由 `init()` 初始化。新表不依赖两种进程的启动顺序，无生成副本。原有 budget/outbox 表仍使用既有 metering 初始化流程；缺基础预算表时请求拒绝而非无账派发。

生命周期：`prepared → dispatched → pending → settled`；只有未派发请求可转 `released`。派发前已写入归因、trace、逻辑模型、实际模型/部署、费率快照、预留；用量观测先单独持久化，再做结算事务。已知完整用量可结算，包括明确的 0；缺 usage/缺费率为 unknown 待结算，异常终止时收到的用量为 estimated 待核对。空 `{}` usage 不是已知零。

缺费率不会阻止已知 token 进入双树：`accounted_tokens` 与双树扣减同事务记录，金额保持 pending，不发零价 outbox。后来补价或 Go/TS 重试结算按“最终 token − 已扣 token”扣差额，不会重扣。兼容 commit 只有总 token、没有输入/输出拆分时也先扣已知总量，价格与拆分继续待核对。首次非严格调用允许越界后，下一次会按真实负余额被拒绝。

结算事务锁 intent，原子更新预算/cap、写固定 `llm:<intent-id>` outbox key、标记 settled；重复核对与后台重试不会再次扣款。已知 observation 在写账事务故障后仍可重试；整个数据库不可用时，派发前 intent 仍存在，需恢复后结合提供方证据核对。进程中的内存 usage 不能在完全数据库故障后承诺一定保存。

Go 管理入口：

- `GET /v1/metering/pending`：返回最早 100 条未结算 intent（处理一批后继续查询）。
- `POST /v1/metering/{id}/reconcile`：要求 control-plane token、`X-Lumo-Role: admin`、`X-Lumo-User`；body 带 `usage.state="known"`、显式 inputTokens/outputTokens、非空 evidence，必要时带 upstreamRequestId。
- 历史未定价 intent 可通过 evidence-backed `usage.rateIn/rateOut` 补价；已有派发报价不可覆盖。
- actor/evidence 保存在 intent；既有 settled 记录不能二次更改。这里支持待结算的最终调整，不提供已出账记录的退款/改账系统。

后台每 5 秒重试已知待结算记录，Go 与 TS 都以数据库锁和相同事件键保证幂等。usage-ledger 既有单写入者不变，部署/费率/上游 request ID 详单保存在 intent 与 outbox payload；既有汇总 ledger 不增加这些列。原生 provider request ID 只有适配器公开元数据或错误提供时才能记录；没有就保持空，不伪造。

## 本地验证与范围

已先复现 Go cap 放行和缺 usage 零账两个真实 PG 红灯，再改实现。回归覆盖：并发金额预留、派发前释放/派发后保留、已知零/缺 usage/中断、写账故障恢复、重复核对、固定报价、租户隔离、未批准 fallback、输出后不切换及实际 Cordis adapter 流。

使用任务隔离 PostgreSQL 16.4（127.0.0.1:55473）、Go 1.25.5 与 Node 22.22.2。Go `go test -race ./...`、`go vet ./...`、平台 TypeScript 类型检查通过。扩展 TS 回归 28 文件 / 159 项通过，覆盖 metering 全套、真实远程 `runChild`、远程 provider 全套、宿主计量及 Thread 计量 fixture。独立审查复现的失败测试已作为永久回归保留，另外覆盖预留到期派发拒绝、已派发责任保留、realm/child 替换和重复 grant 拒绝、祖先撤权、同名重新绑定、异步准入期间撤权、价格/延迟选择、服务重载后的权限捕获、缺少价格时的 token 记账、持久撤权重试与重启恢复。

没有调用真实商业模型/账单 API；没有验证真实提供方计费对账、网关多副本故障注入或生产管理 UI。远程任务采用后的 grant 有二十四小时上限；超过该上限的任务会被拒绝后续模型请求，需要重新取得有效授权。父释放器同步撤销本地绑定，持久撤权是可等待的 Promise；失败后再次调用同一 release 会重试，并发调用共用当次 Promise，成功后幂等。可信恢复流程可调用 `meteringScope.revoke(sessionRef)`，即使本地绑定未从重启中恢复也会执行持久撤销；它与 release 共用相同操作。未完成持久撤权时同 session 不可重新绑定，避免旧撤权误伤新授权。可信执行者应保留结果并重试撤权，数据库中断会延迟远端看见撤权，不能宣称跨进程零时延撤权。严格预算是按批准部署/请求边界预留，不代替外部供应商的信用额度。保留的未知 liability 需要明确核对与运维处理，不自动假定免费。
