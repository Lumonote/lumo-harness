# 共享容量与会话固定节点补齐（2026-12-08）

本次补齐缺口复核中的 P2-3，并为 P2-2 持续 ACP 会话提供强制原节点调度。实现位于平台自有 Go 服务，上游 deepseek-harness 保持只读。

## Provider 冷却、用量与故障恢复

生产 `llm-gateway` 启动时初始化 PostgreSQL `llm_provider_usage`、`llm_provider_requests` 并强制注入共享状态。所有副本按“规范化尾斜杠后的 upstream base URL + 完整 credential”的 SHA-256 内部键共享冷却；同账号多个模型也共享，换凭据隔离。键、上游 URL、凭据均不出现在诊断响应中。直接调用网关库且没有注入共享存储的本地用法保留原内存实现。

- 原子准入先检查数据库时钟下的 `retry_at`，接受后增加请求数并登记唯一请求回执。已冷却请求不会发往上游。
- 429、5xx、网络失败沿用指数退避与 Retry-After，最长五分钟。并发成功不会提前清掉其他请求设置的冷却。
- 完成按账号行锁合并 token 与错误计数；删除唯一请求记录使重复完成不重复记账。
- 每个副本持有一个独立 PostgreSQL 会话级 advisory lock，所有该副本请求记录其 owner。后续准入或状态查询若能取得 owner 锁，说明原持有会话已断开，未确认请求被保守记为 `uncertain_completions` 并开启五分钟冷却。活跃 owner 的请求超过十五分钟同样回收；生产上游 HTTP 总时长上限为十分钟。
- 完成落库失败主动关闭 owner 会话，让后续请求发现未确认状态；迟到完成不会覆盖已恢复的冷却或再次记账。已送出的并发请求无法撤回，未知 token 数不猜测，计量账本仍按自己的结算协议处理。
- 数据库读写失败拒绝新准入，状态查询返回 503；启动初始化失败退出。

`GET /v1/provider-status/{model...}` 继承生产控制面 Bearer token 鉴权，返回：

```json
{
  "model": "registered-model",
  "cooling_down": true,
  "usage": {
    "requests": 5,
    "failures": 1,
    "input_tokens": 120,
    "output_tokens": 80,
    "consecutive_failures": 1,
    "retry_at": "2026-12-08T10:00:00Z",
    "pending_requests": 0,
    "uncertain_completions": 0
  }
}
```

未注册模型返回 404；已禁用模型仍可诊断。管理端点只面向持有控制面服务令牌的受信服务，不应直接暴露给浏览器。

## Adapter 并发与每分钟准入

Scheduler 从带 service token 的 Registry 新鲜握手读取 `manifest.rateLimits`，将其与 realm、node、adapter、expires_at 一起传给调度。普通节点注册 JSON 无法设置 `AdapterLimits`，原始 `adapter.*` capabilities 被剥离后由验证目录重新填充。非法/重复登记、过期、缺失登记均不能获得准入。

额度范围为 `realm + node_id + adapter_id`，与现有 Registry 登记范围一致：

- `concurrentSessions` 在调度层计占用中的执行任务（PLACED/RUNNING/CANCELLING）。任务终态释放并发槽。
- `requestsPerMinute` 计最近六十秒成功派发准入次数；终态不退还分钟额度。
- 同一任务同时要求 adapter 基础能力与多项子能力只扣一次。重放当前 attempt 不重复扣额。
- 准入记录与任务、attempt、dispatch outbox 写入同一事务，持有节点行锁；多副本竞争不能超额，派发失败整体回滚。
- 候选排序前读取共享额度，跳过额度已满节点，其他可用节点仍能被选择；最终事务再次验证额度与登记有效期，避免检查和使用之间竞争。

`GET /v1/adapter-capacity` 要求生产控制面 token 以及 `X-Lumo-Realm`、`X-Lumo-User`，只返回指定 realm 的当前登记：

```json
{"items":[{
  "node_id":"node-a","adapter_id":"custom.v1",
  "requests_per_minute":10,"concurrent_sessions":2,
  "active_sessions":1,"requests_last_minute":4,
  "expires_at":"2026-12-08T10:00:00Z","ready":true
}]}
```

分钟额度达到上限时附带最早释放时刻 `retry_at`。这里只描述调度准入状态；空闲但仍持久化的 ACP 会话不占执行槽，provider 内部工具 HTTP 请求也不算新的调度准入。同一外部账号被多个节点使用时，账号级共享限额需由 provider/gateway 明确的账号身份控制，不能把 node 范围的 manifest 当作账号身份。

## 持续会话固定原承载节点

`POST /v1/placements` 新增可选 `required_node_id`，约束为 `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`，空值保留原调度行为。非空时：

- planner 正常放置与抢占只选择此节点，并仍检查 realm、worker、能力、集群健康与容量；未知、失联或额度用尽时排队，不落到其他节点。
- PG 保存硬约束，`TakePending` 与 `PendingTasks` 读回，事务最终准入再次检查。
- 同一 task_id 不允许更改或删除该约束，冲突返回既有身份冲突 409；启动独立工作需新的 task_id。
- 自动跨集群迁移跳过固定节点任务，直接调用迁移存储路径也无法绕过。

这是原节点恢复能力，不是会话迁移实现；节点永久丢失时必须由上层明确创建新会话，调度器不会偷偷改变 ACP session/load 的宿主。

## 部署要求

1. LLM gateway 全部副本连接同一 PostgreSQL 数据库/schema。Scheduler 同理连接其共享数据库/schema；无需新增 Redis 服务。
2. 启动账号需拥有新表及索引的建表/升级权限。DDL 幂等并对多副本初始化加 advisory lock；生产迁移策略若收紧 DDL 权限，应预先执行对应升级。
3. LLM 每个进程额外保持一个原生 PostgreSQL 会话连接用于 owner lock；需直连 PG 或支持 session pooling 的代理。transaction pooling 不能提供所需的会话锁语义。
4. Scheduler 配置 `LUMO_ADAPTER_REGISTRY_URL` 与 `LUMO_CONTROL_PLANE_TOKEN`，并保持节点握手续期。未配置目录不能执行要求 `adapter.*` 的任务。
5. `scheduler_adapter_admissions` 保留准入历史供诊断，需按平台数据库维护政策清理超过六十秒且对应 attempt 已不活跃的旧行；不得删除活跃 attempt 的记录。Provider 只有当前未完成请求保留逐请求记录，完成或恢复后删除。

## 验证结果

在本机真实 PostgreSQL 运行，不以 mock 代替事务结论：

- Scheduler `go test ./...` 全通过，包括新增跨两个 Store 的十二并发竞争、RPM 滑窗、重复要求去重、重放、终态释放、失败 outbox 回滚、过期/缺失登记、realm 隔离、可用候选选择。
- 固定节点集成验证 HTTP 非法字段 400、未知节点 202 排队、改绑 409、节点恢复后 Drain 到原节点、禁止迁移；planner 另验证节点已满、跨 realm、集群 down 均不回退。
- LLM gateway `go test ./...` 全通过，覆盖跨副本/重建实例冷却、凭据隔离、三十并发计数不丢失、数据库失败无请求发出、断连 owner 恢复、落库失败后保守冷却、迟到回执围栏与完成幂等。
- 两个状态端点经过真实生产 Bearer middleware 验证未授权 401，provider 响应不包含 credential、URL 或 account key。
- 自动化管理额外修复第一百代之后生成不可达 successor 的边界；management/trigger 两文件二十一项回归通过。

尚未执行真实外部 Provider 账号流量或生产多机部署。以上跨副本验证使用独立对象/连接和同一真实 PG，证明共享事务语义；部署后的真实网络分区、代理连接模式及容量策略需按上列配置验收。
