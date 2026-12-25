# Lumo Harness 全量深度审计与按优先级优化实施总览（2026-11-29）

> 审计基线：分支 `v1.3.1`（HEAD `1907116`，领先 `v1.2.3` 11 个提交）；上游 `deepseek-harness` 钉版 `dsh-v0.2.3-alpha.2`（`4b399c39a6d1479cd84ca591b4d7c88e24d38a96`，工作区洁净无本地源码修改）。
> 审计范围：Go 控制面（16 个模块 / 329 生产文件 / 76,923 LOC）、TS 插件与契约（32 个 DSH 插件 + 42 份 seam 契约 + 数据面 `dsh-node`）、Rust/Tauri 桌面壳（25 文件 / 10,969 LOC）、前端工作台 `lumo-ui`、构建/打包/部署清单、CI/CD 工作流及架构规范一致性。
> 实测基线：`tsc -b --noEmit`、`typecheck:client`、`check:plugin-baseline`、`check:skillhub-seed`、`dsh-overrides/check-compatibility.mjs`、`actionlint` 通过；**`pnpm guard` 失败（2 Error / 8 Warning）**；`cargo clippy` 报 9 条告警；实测桌面 `lumo-runtime` 逻辑体积 `1.82 GiB` / 磁盘占用 `2.06 GiB` / `89,747` 文件（占预算上限 90.9%）。

---

## 目录与总览

- [一、核心结论与优先级定义](#一核心结论与优先级定义)
- [二、P0 阻断级：必须立即修复（闭环断点 / 越权安全 / 节点与容量致死）](#二p0-阻断级必须立即修复闭环断点--越权安全--节点与容量致死)
  - [P0-A. 单机连服务器与多用户上下级任务协同闭环断点](#p0-a-单机连服务器与多用户上下级任务协同闭环断点)
  - [P0-B. 分布式控制面安全越权、门禁旁路与可用性致命缺陷](#p0-b-分布式控制面安全越权门禁旁路与可用性致命缺陷)
  - [P0-C. 多工具技能、知识库与项目流程越权缺陷](#p0-c-多工具技能知识库与项目流程越权缺陷)
  - [P0-D. 生产凭证泄露、工程守卫红灯与连接池死锁](#p0-d-生产凭证泄露工程守卫红灯与连接池死锁)
- [三、P1 高优先级：核心产品体验打通与分布式稳定性加固](#三p1-高优先级核心产品体验打通与分布式稳定性加固)
  - [P1-A. 单机 ↔ 分布式模式切换、认证、迁移与桌面执行可靠性](#p1-a-单机--分布式模式切换认证迁移与桌面执行可靠性)
  - [P1-B. 分布式调度器、网关、Seam Proxy 与跨节点恢复](#p1-b-分布式调度器网关seam-proxy-与跨节点恢复)
  - [P1-C. 技能市场、多引擎、连接器 OAuth、项目权限与计量计费](#p1-c-技能市场多引擎连接器-oauth项目权限与计量计费)
  - [P1-D. 运营面（Lumo Ops）信息架构、Web 安全与 Go 服务生产加固](#p1-d-运营面lumo-ops信息架构web-安全与-go-服务生产加固)
- [四、P2 中优先级：性能瘦身、巨石解耦、上游债务与 CI/部署治理](#四p2-中优先级性能瘦身巨石解耦上游债务与-ci部署治理)
  - [P2-A. 桌面 Runtime 瘦身（立减 ~450–550 MiB）与构建链路收敛](#p2-a-桌面-runtime-瘦身立减-450550-mib与构建链路收敛)
  - [P2-B. 前端 1.99 MB 包体优化、后台轮询治理与巨石文件拆分](#p2-b-前端-199-mb-包体优化后台轮询治理与巨石文件拆分)
  - [P2-C. 上游覆盖层退出、规范对齐、版本治理与 CI 提速](#p2-c-上游覆盖层退出规范对齐版本治理与-ci-提速)
  - [P2-D. GA 上线前实机验收门禁与未决产品决策](#p2-d-ga-上线前实机验收门禁与未决产品决策)
- [五、按优先级执行的分批次实施路线图（执行清单）](#五按优先级执行的分批次实施路线图执行清单)

---

## 一、核心结论与优先级定义

Lumo Harness 已经建立了清晰的三面分层（Go 控制面 / DSH 数据面 / 协同面）、严守第一铁律（上游只读）和可审计的契约体系。但**各子系统在“单点可用”之后，跨端联调与全链路闭环上暴露出大量结构性断点**：

1. **单机连接服务器 → 桌面执行 → 多用户上下级协同**主链路存在三处 P0 级断点：聊天远程执行无法命中桌面节点、桌面/人工/带产物/带工具任务数学上无法进入 `DONE` 并沉淀项目记忆、部门经理（`dept_manager`）看部门进度被静默清零且点进下属任务 404/403。
2. **分布式安全与稳定性**存在多处红线隐患：`@lumo/control` 工具门禁传参错位静默旁路、单次 `FencedOutError` 永久摘除执行节点、`user-auth` 会话表只增不删跑满 64/512 即永久拒服、`knowledge_graph_query` 跨项目/空间泄露、`flows` 跨项目以作者身份提权触发、`registry` 跨租户全局灰度越权且服务端 Provisioner 跳过验签。
3. **运营面与多工具生态**存在鉴权断层与能力割裂：`governance/permission/decide.go` 写死 2 工具白名单导致双通道共享工具在强制模式下全灭；`project_artifacts` 与 `collab_space_grants` 在运行时未接入知识库与连接器网关；`llm-gateway` 流式断连逃单且绕过 `budget_scope_caps`；`usage_ledger` 无 `realm` 列导致租户管理员看不到本租户账单。
4. **交付与可维护性**债项集中：桌面 `lumo-runtime` 膨胀至 `2.06 GiB`（约 `500 MiB` 为重复/失效裁剪废物）；`lumo-ui` 产出 `1.99 MB` 未压缩客户端包且 4 个文件超 `119–288 KB`；`platform/deploy/.env` 误入 Git 仓库；`pnpm guard` 当前失败。

### 优先级分级标准

| 级别 | 判定标准 | 对应处理策略 |
|---|---|---|
| **P0（阻断级）** | 核心闭环不可走通、跨租户/跨项目越权、门禁旁路、凭证泄露、服务死锁/永久不可用、CI 守卫失败 | **第一批立即修复**，每项配最小复现与回归测试 |
| **P1（高优先级）** | 断连丢回执、单机↔服务器切换体验阻断、脑裂/回放丢事件、逃单、产品信息架构割裂、容器/网关安全加固 | **第二批集中收敛**，打通单机/单例/集群三档一致体验 |
| **P2（中优先级）** | 桌面包体与前端首屏瘦身、巨石文件与重复胶水拆解、上游覆盖层 P0 退役、CI 加速、文档/版本卫生与 GA 实机压测 | **第三批持续演进**，作为 `v1.3.1` 发版与 GA 前置收口 |

---

## 二、P0 阻断级：必须立即修复（闭环断点 / 越权安全 / 节点与容量致死）

### P0-A. 单机连服务器与多用户上下级任务协同闭环断点

#### P0-01：聊天远程执行向 `user:*` 桌面节点硬编码 `requires: [{ key: 'subagent' }]`，任务永久 `PENDING`
- **现象与影响**：从工作台对话派发任务给人类员工的桌面节点时，任务永远停在 `PENDING/QUEUED`，无法落地执行。
- **代码依据**：
  - `platform/control-plane/governance/internal/store/runtime_devices.go:45`：桌面设备注册能力仅为 `Capabilities = []string{"desktop-task"}`。
  - `platform/control-plane/governance/internal/server/server.go:696,703-705,718-720`：仅当 `schedule == nil || len(schedule.Requires) == 0` 时，才将 `user:*` 任务的需求改写为 `desktop-task`。
  - `platform/dsh-plugins/lumo-ui/src/client/chat-remote-api.ts:77-81`：`executionPayload()` 无条件发送 `requires: [{ key: 'subagent' }]`。
- **修复方案**：
  1. 前端 `chat-remote-api.ts` 在目标为 `user:*`（或非 Agent 节点）时不传 `subagent` 能力，改为由后端默认推导或显式传 `desktop-task`。
  2. 服务端 `placeRun`（`governance/internal/server/server.go:718`）对 `user:*` worker 做兜底校验：拒绝/纠正非法 `subagent` 能力或明确返回 400，避免静默永久排队。
- **验收标准**：对话工作台向已在线 `user:*` 桌面设备派发任务后，Scheduler 立即命中桌面节点进入 `RUNNING`。

#### P0-02：桌面任务、人工任务、带产物任务及带工具 Agent 任务永远无法结案（`DONE`）并发布项目记忆
- **现象与影响**：所有本机 CLI 执行、人工协作上传产物、以及配了知识库/连接器/自定义 Prompt 的 Agent 任务均卡死在 `VERIFYING`，无法流转到 `IN_REVIEW` / `DONE`，进而无法通过 `TransitionProjectMemory(..., "publish")` 沉淀项目记忆，父任务也无法汇总 `Accepted` 子任务。
- **代码依据**：
  - `platform/dsh-plugins/lumo-ui/src/connected-task-runner.ts:184-187`：桌面运行器每次执行都会上传产物写入 `governance_task_artifacts`，并通过 `RecordDeviceTaskResult` 以 `trusted=false` 进入 `VERIFYING`。
  - `platform/control-plane/governance/internal/store/run_review.go:85,119-121`：`PrepareRunExecution` 拒绝非 `agent:` worker，并对带连接器/KB/自定义 Prompt 的 Agent 强制置 `OutputProfile = "unknown"`。
  - `platform/control-plane/governance/internal/store/run_review.go:388-410` + `store.go:2429-2455`：`requireProvenTaskHistoryTx` 既要求存在封闭无工具 `agent:*` 快照，又用 `EXISTS(SELECT 1 FROM governance_task_artifacts ...)` 拒绝任何带产物（哪怕已撤回 `revoked_at IS NOT NULL`）的任务。
  - `platform/control-plane/governance/internal/store/collaboration_records.go:327,472`：发布项目记忆硬要求 `t.business_state == 'DONE'`。
  - `platform/dsh-plugins/lumo-ui/src/index.ts`：未暴露 `POST /v1/tasks/{taskID}/transition` BFF 代理路由，前端无验收/结案按钮。
- **修复方案**：
  1. 在 `run_review.go` 中引入分轨验收策略（`verification_mode`）：区分 **封闭自动证明（`platform-closed-*`）** 与 **受治理人工/上级审核验收（`human-reviewed` / `desktop-attested`）**；允许带有有效证据产物、经非执行本人（如任务发起人/项目 Owner/部门经理）显式 `approve/complete` 签收的任务流转到 `DONE`，并在 `requireProvenTaskHistoryTx` 中排除 `revoked_at IS NOT NULL` 产物。
  2. 为桌面运行器补齐设备证书签名回执证明（device attestation digest），使平台可区分“未签收本地结果”与“已认证桌面运行器结果”。
  3. 在 `lumo-ui/src/index.ts` 代理 `POST /lumo/api/tasks/{taskID}/transition`，并在任务详情页提供 `提交复核 / 验收完成(DONE) / 驳回重派 / 取消` 操作流。
- **验收标准**：桌面运行器完成代码任务上传补丁后，任务发起人或上级可在 UI 审核证据并流转至 `DONE`，随后成功发布项目稳定记忆。

#### P0-03：部门经理（`dept_manager`）上下级视野断裂、详情 404/403、协作编辑无法建子任务
- **现象与影响**：
  1. `dept_manager` 在“人力/协同进度”页切换“我的部门”时被静默返回“仅自己”。
  2. `dept_manager` 在派单列表能看到下属任务，点进详情/运行/进度/产物立即报错 `404` 或 `403`。
  3. 任务协作者（`contributor`）UI 提示“可创建子任务”，实际提交被 403 拒绝；且 UI 无下级子任务创建入口。
  4. `createDelegation` 未校验汇报线/部门边界，任意带 `task:delegate` 角色的用户可越级向高管或跨部门平级派单。
- **代码依据**：
  - `platform/control-plane/governance/internal/server/task_progress.go:104-109` vs `store/workforce_progress.go:39-41`（`if !admin { all, department = false, false }`）。
  - `platform/control-plane/governance/internal/server/server.go:1067-1147`、`store/store.go:2743-2785` vs `store/task_collaboration.go:28-83`（`TaskAccess` 漏查 `managed.manager_user_id`）。
  - `platform/control-plane/governance/internal/store/task_intent.go:32`（只允许 `requester/assignee`，忽略 `contributor`）与 `cluster-panels.tsx:844`。
  - `store/store.go:2779`、`task_collaboration.go:52,65`（`ud.path LIKE gd.path || '%'` 存在 `_` 通配符误匹配风险）。
- **修复方案**：
  1. 修复 `workforce_progress.go:39-41`：当非 admin 但具备 `dept_manager` 角色时保留 `department` 作用域并按其管辖部门子树过滤。
  2. 统一 `TaskAccess` 与 `delegationVisibilityQuery`：为活跃 `dept_manager` 对其管辖部门子树内下属任务授予监督查看权限，所有路径前缀匹配统一改为 `left(ud.path, length(gd.path)) = gd.path`。
  3. 修正 `task_intent.go:32` 允许 `contributor` 创建子任务；在工作台任务详情页补齐“拆分子任务”表单（透传 `intent_contract.parent_task_id`）。
  4. 为 `createDelegation` 增加可配置的组织层级/项目边界策略（默认：项目内成员或本人管辖部门子树，跨部门/向上级派单需显式权限或 OPA 策略放行）。
- **验收标准**：`dept_manager` 切换“我的部门”可完整看到下属任务及详情/运行/产物；`contributor` 可在 UI 拆分子任务并形成父子进度汇总。

---

### P0-B. 分布式控制面安全越权、门禁旁路与可用性致命缺陷

#### P0-04：`@lumo/control` 在 `tools/pre-execute` 传错对象导致工具级暂停/终止/审批门禁静默旁路
- **现象与影响**：会话被暂停、终止或触发高危工具审批时，`agent/pre-step` 正常生效，但工具执行截面 `tools/pre-execute` 因取不到 `sessionRef` 直接 `return next()` 放行。
- **代码依据**：`platform/dsh-plugins/control/src/index.ts:215-219,260-262` 将 `exec` 传给 `refOf(exec)`，而 DSH `tools/pre-execute` 上下文为 `exec.agent.session.id`（对比 `session-log/src/index.ts:289` 与 `recovery/src/index.ts:87`）。
- **修复方案**：将 `refOf(exec)` 修正为 `refOf(exec.agent ?? exec)`，并补充 `tools/pre-execute` 在真实 DSH payload 结构下的拦截单测。
- **验收标准**：会话处于 paused/aborted 状态时，在工具执行瞬间立即拦截，不再执行底层工具。

#### P0-05：`session-log` 单次 `FencedOutError` 写盘 `.fenced` 永久废掉整台执行节点（跨重启不恢复）
- **现象与影响**：跨节点故障转移时，旧节点上单个会话触发正常的 `FencedOutError`，会导致 `DiskReplicationSpool` 写盘 `<hash>.fenced` 且永不清理；节点重启也会重载 `.fenced`，导致 `sessionLogReplication.health().ready = false`，整台 `subagent-host` 被永久摘出 Nacos 调度池直至人工删文件。
- **代码依据**：
  - `platform/dsh-plugins/session-log/src/replication-queue.ts:77-81,111-119,144-146`
  - `platform/dsh-plugins/session-log/src/index.ts:245-248,298-307`
  - `platform/dsh-plugins/subagent-host/src/index.ts:159-162`
- **修复方案**：
  1. 严格区分**会话级 fence**与**节点级存储致命故障**：`FencedOutError` 仅中止并隔离该单个 `sessionRef` 的本地写入与 spool 队列，释放/清理对应状态并上报指标与告警，**绝不将整台节点的 `/readyz` 置为不健康**。
  2. `.fenced` 归档文件应作为审计诊断留痕或带 TTL 清理，重启时不再触发节点级 `onFatal`。
- **验收标准**：模拟会话跨节点接管触发 `FencedOutError` 后，旧节点 `/readyz` 保持健康、可继续承接其他新会话，重启后不复发。

#### P0-06：`user-auth` 的 `session-transport.ts` 会话表只增不删，满 64/512 后节点永久拒服
- **现象与影响**：生产节点在累计创建 64 个会话句柄或接触 512 个不同 `sessionRef` 后，永久返回 `403 session_request_denied`（`Authenticated Session active/identity capacity reached`），必须重启进程。
- **代码依据**：`platform/dsh-plugins/user-auth/src/session-transport.ts:185-186,275,288,300,312`（`known` 从未调用 `delete()`；`handles` 仅在创建失败或迁移关闭时删除，从不回收已释放/空闲会话）。
- **修复方案**：监听会话 dispose/idle 事件及时清理 `handles`，将 `known` 改为有界 LRU + TTL 缓存（未命中时回源 `session-control` 校验归属），确保内存与容量恒定有界。
- **验收标准**：压力测试连续创建并释放 1,000 个会话后，`known.size` 与 `handles.size` 保持稳定，不出现 403 容量拒服。

#### P0-07：Registry 跨租户灰度越权 + 服务端 Provisioner 跳过验签 + 灰度回滚反转
- **现象与影响**：
  1. 任意租户的 `realm_admin` 可修改全局 `(channel, name)` 灰度策略，影响全平台其他租户。
  2. 服务端 `cmd/provisioner` 未接入 `TrustFile`，跳过 Ed25519 签名与发布者作用域校验。
  3. 灰度从故障版 `v2`（10%）直接切到热修版 `v3`（10%）时，`UpsertRollout` 把故障版 `v2` 覆盖进 `previous_version`，直接把坏版本推给 90% 存量节点。
- **代码依据**：
  - `platform/control-plane/registry/internal/server/server.go:357-370,442-465`、`store/store.go:67-75,308-317`
  - `platform/control-plane/registry/cmd/provisioner/main.go:18-36`、`internal/provisioner/provisioner.go:45,468-471`
- **修复方案**：
  1. `registry_rollouts` 明确区分平台级通道（仅 `platform_admin` 可写）与租户级覆盖（增加 `realm` 列并做租户隔离）；对 `POST /v1/blobs`、`/v1/artifacts`、`/v1/installations` 补齐身份/管理员权限校验。
  2. 在 `cmd/provisioner` 强制接入 `-trust-file` / `PROVISIONER_TRUST_FILE`（非开发模式缺省 fail-closed）。
  3. 修正 `UpsertRollout`：仅当原版本曾达到稳定基线（`percent == 100`）时才更新 `previous_version`，切热修灰度时保留原稳定基线，并新增显式 `POST /v1/rollouts/{channel}/{name}/rollback`。
- **验收标准**：租户管理员无法修改全局 rollout；服务端 provisioner 拒绝篡改签名；`v1(100%) -> v2(10%) -> v3(10%)` 后 90% 存量节点仍稳在 `v1`。

---

### P0-C. 多工具技能、知识库与项目流程越权缺陷

#### P0-08：`governance/permission/decide.go` 写死 2 工具白名单，阻断所有其他双通道共享工具
- **现象与影响**：服务端只要将 `LUMO_DUAL_AUTHZ` 从 `shadow` 切到 `enforce`，除 `project_context` 与 `acp_engines_list` 之外的所有双通道工具（`project_collaboration_context`、`project_memory_query/propose`、`knowledge_query`、`connector_*`）全部被拒（`unknown_tool_action`）。
- **代码依据**：`platform/control-plane/governance/permission/decide.go:74-76`、`platform/dsh-plugins/dual-plugins/src/gateway.ts:63-67`。
- **修复方案**：将双通道工具动作校验改为**声明式 action 映射 + RBAC/OPA 策略判定**（而非硬编码两个工具 ID），补全全部内置共享工具的 action 契约，并建立回归矩阵测试覆盖 `enforce` 模式。
- **验收标准**：服务端 `LUMO_DUAL_AUTHZ=enforce` 下，有权限用户可正常调用记忆/知识库/连接器共享工具，无权限用户被精准拒绝。

#### P0-09：`knowledge_graph_query` 存在同租户跨项目/越权 Space 知识泄露
- **现象与影响**：同租户内只要文档间存在 `references` 图边，`knowledge_graph_query` 会越过项目成员与 Space 授权边界返回受限文档内容。
- **代码依据**：`platform/dsh-plugins/knowledge/src/graph-rag.ts:142-182`（`graph.neighborhood()` 只传 `realm/roles`，不传 `spaces/projectId/userId`；后置过滤忽略非 `libraryFile` 文档，且在远程 proxy 模式下完全跳过）。
- **修复方案**：
  1. 扩展 `GraphSeam.neighborhood()` 契约支持 `allowedSpaces` / `projectId` / `principal` 过滤，并在 `PgGraphProvider` 与 `NebulaGraphProvider` 查询阶段下推 `space` 过滤（无授权空间节点不可穿越/返回）。
  2. 在 `PgKnowledgeProvider` 的空间可见性查询中同步接入 `collab_space_grants`（见 P1-11）。
- **验收标准**：撤销用户对某项目 Space 的权限后，通过 `knowledge_query` 和 `knowledge_graph_query`（含 2 跳引用）均无法召回该 Space 内任何节点或关系。

#### P0-10：`flows` 自动化存在跨项目提权触发与私有流程定义泄露
- **现象与影响**：
  1. 同租户任意普通成员调用 `POST /v1/events/{name}` 可触发其他项目下的自动化流程，并以**流程作者的身份与高权限角色**执行。
  2. `GET /v1/flows/{id}` 的 `canSee()` 放行所有非草稿流程，无视 `visibility=private`、定向投放和项目成员限制。
- **代码依据**：`platform/control-plane/flows/internal/server/server.go:111-118,156-180,317-337`、`store/execution.go:86-97`。
- **修复方案**：
  1. `POST /v1/events/{name}` 绑定 `project_id`（或要求显式事件作用域签权），触发器仅匹配调用者有权限/已显式订阅该事件的源项目；执行身份受限于最小权限服务账号/显式授权，并在触发时校验作者角色未过期。
  2. 修复 `canSee()`：对 `private` / `targeted` / 项目内流程严格校验项目成员身份与目标受众，与 `getVersion`/`listRuns` 保持一致。
- **验收标准**：非项目成员调用 `GET /v1/flows/{id}` 返回 404/403；向无权项目发射事件不会触发其自动化。

---

### P0-D. 生产凭证泄露、工程守卫红灯与连接池死锁

#### P0-11：移除 Git 中提交的 `platform/deploy/.env` 明文 Token 并加固 `.gitignore`
- **代码依据**：`platform/deploy/.env` 已纳入 Git 跟踪（含 `LUMO_CONTROL_PLANE_TOKEN`），`.gitignore` 未忽略 `.env`。
- **修复方案**：`git rm --cached platform/deploy/.env`、保留脱敏 `.env.example`、在 `.gitignore` 加入 `.env` / `.env.*`（例外 `!.env.example`），并轮换泄露凭证。

#### P0-12：修复 `pnpm guard` 两条红灯（`carrier-plugin.spec.ts` 越界导入 + `lumo.css` 超 baseline）
- **代码依据**：
  - `platform/dsh-plugins/user-auth/__tests__/carrier-plugin.spec.ts:4-7`（4 处 `../../../../deepseek-harness/...` 相对路径导入）。
  - `platform/dsh-plugins/lumo-ui/src/client/lumo.css`（`287,648 B` > baseline `287,475 B`）。
- **修复方案**：改用 `@deepseek-ai/*` 公开包或测试桩修复 `carrier-plugin.spec.ts`；将 `lumo.css` 拆分出基础 token/子面板样式文件（严禁放宽 baseline 棘轮），确保 `pnpm guard` 全绿。

#### P0-13：修复 Go 控制面 PG 连接池嵌套游标死锁与热路径每请求重建 mTLS Client
- **现象与影响**：
  1. `governance/internal/store/store.go:896-970`（`ListWorkers`）和 `registry/internal/store/store.go:560-585`（`ListLatest`）持有外层 `pgx.Rows` 期间循环向同一 pool 借连接查子表，小连接池并发必死锁；`ListUserProfiles`（`store.go:715-747`）单请求触发高达 ~2,000 次 SQL。
  2. `observability.ConfiguredHTTPClient`（`observability/tls.go:86-118`）在 7 处热路径按请求读盘加载证书、新建 `http.Transport`（泄漏连接）且失败直接 `panic`。
  3. 13 个 HTTP handler 缺 `http.MaxBytesReader`，5 处出站解码缺 `io.LimitReader`。
- **修复方案**：
  1. 所有 `ListWorkers` / `ListLatest` 先收集完外层切片并 `rows.Close()` 后再批量查关联数据；`ListUserProfiles` 将 `tags`/`grants`/`revocations`/`stats` 改为按 `ANY($1)` 一次批量查询（~2,000 次降为 ≤6 次）。
  2. 在 `Server` 初始化阶段创建共享且支持热重载证书的 `*http.Client`，将 `ConfiguredHTTPClient` 改为返回 `(*http.Client, error)` 消除 `panic`；对全部 13 处入站与 5 处出站解码加大小上限。

---

## 三、P1 高优先级：核心产品体验打通与分布式稳定性加固

### P1-A. 单机 ↔ 分布式模式切换、认证、迁移与桌面执行可靠性

#### P1-01：统一“本地模式 ↔ 服务器模式”连接体系，修复 OIDC/OAuth 拦截与会话丢失
- **现状缺陷**：
  - 三套连接入口（`server_workspace.rs`、`ConnectedServers`、`pet.rs` 外链）各自为政；Server Mode 用 `.incognito(true)` 导致关闭/重启即丢登录态；macOS Dock Reopen / Tray Show（`main.rs:703,837`）强行把服务器模式用户踢回本地；Server Mode 无法切换另一个服务器。
  - `server_workspace.rs:119-123` 的 `on_navigation` 拦截所有跨 origin 跳转，导致 **OIDC SSO 登录**和 **Connector OAuth 授权**在桌面 Server Mode 下完全瘫痪；`ConnectedServers`（`connected-servers.ts:79-112`）仅支持密码+验证码+TOTP，不支持 OIDC/Passkey 企服。
  - 企业自签/私有 CA 仅在 `desktop-agent` 生效，`ConnectedServers`、WebView 和 `memory_sync` 均不支持。
- **优化方案**：
  1. 以 `server-book.json` 为唯一服务器地址簿真相源，统一 `EnvironmentPanel`、`ConnectedServerPanel` 与 `pet.rs`（桌宠点击云端工作台直接切入 App Server Mode）。
  2. 为每个服务器配置独立持久化 WebView 数据目录（按 server origin hash 隔离 `data_directory` 替代 `.incognito(true)`），保留登录态与隔离边界；修复 macOS Reopen / Tray Show 聚焦“最后活跃窗口”而非强回本地；允许在 Server Mode 顶部直接切换其他服务器或回本地。
  3. OIDC / Connector OAuth 跳转改走系统浏览器 + loopback/自定义协议回调，或基于服务端声明的 IdP 白名单放行导航；`ConnectedServers` 复用桌面 OAuth/OIDC 会话登录流程。
  4. 为 `ConnectedServers` 与 `memory_sync/http.rs` 补齐 `server_ca` 自定义根证书配置，移除 `ConnectedServers.forward()` 每次请求前多余的 `GET /auth/account` 探测及 3xx 即销毁本地 Cookie 的逻辑。

#### P1-02：修复 `desktop-agent` 断连/证书轮换丢回执死锁、本地仓库误杀与 Windows 不可执行
- **现状缺陷**：
  - `desktop-agent/main.go:350-362,428-439` 先写 `.receipt.json` 后单次发 WS，失败不重传且重连后跳过已有 `.receipt.json`；服务端 `task_results.go:239-240` 绑定旧 `connection_id`，导致 24h 证书轮换（`devices.go:300`）或网络闪断后任务永久卡死 `RUNNING`。
  - `connected-projects.ts:35-38,78-79` 与 `connected-task-runner.ts:138-147` 每 5s 校验主工作区快照，开发者改一行代码即 409 杀掉隔离 worktree 里的远程任务。
  - DSH 重启更换随机 socket `generation`（`connected-runners.ts:28,77`）后，`desktop-agent` 持续连旧路径直至手动暂停恢复；App 启动不自动拉起已启用设备连接。
  - `desktop_runner.rs:94-97` 仅支持 Unix Socket，Windows 端彻底不能跑桌面任务；Linux `device_exec.rs:121-125` 无确认框永远拒绝。
  - `TaskArtifactsPanel`（`cluster-panels.tsx:870`）裸调 `fetch('/lumo/api/tasks/...')`，代理连接远程服务器时上传/下载失败。
- **优化方案**：
  1. 回执投递改为持久化状态机（`receipt.json` vs `delivered.ack`），重连后自动补发所有未 ACK 回执；服务端 `RecordDeviceTaskResult` 围栏改为 `(realm, node_id, run_id, attempt, active_device_owner)` 而非易失 `connection_id`。
  2. `ConnectedProjects` 改为在派发时锚定目标 Git commit SHA 创建独立 worktree，不再因开发者主工作区未提交改动而中止任务。
  3. 桌面运行器通信改为支持 Unix Socket + Windows Named Pipe（或带一次性 token 的 `127.0.0.1` loopback），固定发现文件热重连；App 启动自动恢复已启用的 `desktop-agent`。
  4. 修复 `TaskArtifactsPanel` 统一走 `request(...)` 与签名下载代理；`lumo-runtime.cmd` 补齐 `corepack install --global pnpm@11.7.0` 并将 `.cmd` 纳入 `check-corepack-pin.py`。

#### P1-03：打通下属待办/审批通知与桌宠联动，补齐单机→服务器数据迁移与 Memory Sync 路由
- **现状缺陷**：
  - 上级派给下属桌面的任务触发本地 ACP 审批时，下属无待办收件箱，桌宠（`pet.rs:751-766`）完全不接收服务器任务、审批与升级事件。
  - 单机 SQLite 对话/附件/技能升迁到服务器无导出导入工具；`memory-sync-proxy.ts:19-39` 缺少 `/lumo/api/memory-sync/identity` 路由且需手贴 Bearer Token；桌面 `dev_memory`、项目 `project_decisions`、治理 `governance_project_memories` 三套记忆割裂。
  - `user-auth/src/proxy.ts:291-320` 的 WebSocket `proxyUpgrade` 遇上游 401 未调 `carrierRejected()`，会导致缓存过期 carrier cookie 持续失败。
- **优化方案**：
  1. 在工作台顶栏/侧栏新增**“指派给我 / 待本地审批”统一收件箱**，并通过本地事件总线向桌宠推送新派单、待工具审批、待审核验收与远程桌面请求提醒。
  2. 在 `memory-sync-proxy.ts` 补齐 `/lumo/api/memory-sync/identity`，允许直接复用已登录的 `ConnectedServers` 会话；规划单机 SQLite 会话/知识库批量导入服务器的 CLI/UI 迁移向导。
  3. 修复 `proxyUpgrade` 的 401 刷新回调，及 `desktop-handoff.ts` 启动异常快速失败上报（避免空等 120s 超时）。

---

### P1-B. 分布式调度器、网关、Seam Proxy 与跨节点恢复

#### P1-04：Scheduler 补齐 PG 围栏、按能力隔离排队、降级排空与多租户节点 Token
- **现状缺陷**：
  - `DeadLetter`（`stall.go:114`）与 `MigrateTask`（`migration.go:156`）缺 `checkFencing()`，旧 Leader 恢复后可误杀活任务；滚动升级存在新旧副本并发放行窗口（`admission.go:53-66`）。
  - `CapacityWaiterAhead`（`scheduler/internal/server/server.go:300-303`）未按 `requires`/`worker_id` 过滤，导致单个 GPU 排队拖慢全租户普通任务；`SlotReservations`（`preemption.go:38-64`）跨租户比较优先级。
  - 降级本地集群模式不跑 `Drain`（`cmd/scheduler/main.go:238-246`）；`DeferPending`（`pending.go:178-182`）扣减 `virtual_finish` 无下界；全局单 `LUMO_SUBAGENT_HOST_TOKEN` 在多租户下取消/抢占报 403。
- **修复方案**：为 `DeadLetter` / `MigrateTask` 强制传入 `*domain.Lease` 并执行 PG 围栏校验；`CapacityWaiterAhead` 按能力集合与目标 worker 过滤；`SlotReservations` 隔离 `realm`；降级集群 Leader 独立运行局部 `Drain`；支持按 realm/node 解析 `subagent-host` 控制 Token。

#### P1-05：Edge Gateway 与 Terminal Gateway 安全/协议修复
- **Edge Gateway**：
  - `gate.go:221-227` 增加可信代理 CIDR 列表（`LUMO_TRUSTED_PROXIES`），仅信任来自可信反代的 `X-Forwarded-For`，否则取 `r.RemoteAddr`。
  - `edge-gateway/internal/server/server.go:109` 将 `ConnLimit` 提升为网关级全局单例，SIGHUP 重载不归零计数器。
  - `proxy.go:38-46` 先保存原始 `r.Host` 再写入 `X-Forwarded-Host`，避免发送上游内部域名；修正 `waf.go` 拒绝 `\r`/`\n` 并正确区分路径穿越与合法文件名中的 `..`。
- **Terminal Gateway**：
  - `events/pg.go:113-138` 修复 `cursor` 语义（区分“从头开始 `cursor=-1`/未传”与“已消费到 `seq=0`”），避免每次重连永久丢失 `seq=0`。
  - `terminal-gateway/internal/server/server.go:83-156` 补齐 `X-Lumo-Realm` / `X-Lumo-User` 与会话归属校验；将 `presence.Store` 迁至 Redis（带 TTL）支持多副本；支持 RFC 6455 分片帧重组；为 `claim_control` 增加时间戳/nonce 防重放并真实接入 `session-control`。

#### P1-06：打通跨节点恢复、取消竞态、迁移超时回滚与 Seam Proxy 上下文隔离
- **跨节点取消与恢复**：
  - `subagent-host/src/server.ts:167-169` 在返回 200 前确保 `jobRuntime.register()` 完成；`subagent-remote/src/provider.ts:407` 不缓存失败的 `disposal` Promise，并在 host 不可达时降级调用 Scheduler `/cancel`；节点重启清理残留的 `job_execution.status='running'`。
  - 将 `ctx.sessionRestore` 与 `ctx.remoteSubagentRuns.recover` 真正接入 `dsh-node` / `subagent-remote` 启动恢复流程，并在 `session_log` 首帧持久化会话头元信息（`agentPreset`/`delegationDepth`/`cwd`）。
  - 修复 `dsh-node/src/index.ts:796` 优雅下线地址使用实际绑定的 `hostBind`（当为 `0.0.0.0` 时才回落 `127.0.0.1`）；支持子智能体回调与节点通信启用 TLS/mTLS。
- **Session Control 与 Recovery**：
  - `session-control/internal/server/server.go:320-351` 的写入接口强制从网关头提取 `realm/actor/role`，禁止客户端 body 自报身份；为 `session_migrations` 的 `checkpointed` 增加 TTL 超时自动回滚与显式 `POST /abort` 接口；打通 `session_controllers` 与 Go OPA 授权。
  - `@lumo/recovery` 改为同步等待 `journal.init()`，调整 `tools/pre-execute` 在所有鉴权/控制钩子之后落 WAL 意图并在抛异常时回滚未执行意图，补齐运维确认接口与 `confirmed_by` 单次消费机制。
- **Seam Proxy**：
  - 用 Node `AsyncLocalStorage` 替代共享可变 `this.turn`，真正接入 Turn 生命周期钩子使 Gate C 可安全开启 `enforce`。
  - 为 mTLS 复用持久化 `https.Agent`、透传 `AbortSignal`（含 backoff `sleep`）、重试时剔除本轮已失败节点、对 `GET /seams` 鉴权，并支持 HMAC 双密钥（`kid`）无损轮换；接入 Nacos 动态刷新 `setEndpoints()`。

---

### P1-C. 技能市场、多引擎、连接器 OAuth、项目权限与计量计费

#### P1-07：SkillHub 全生命周期补齐 & 治理技能运行时生效
- 补齐 SkillHub **卸载、升级、版本锁定**与安装后 `snapshotFile` 写入 + SHA-256 校验；修复 Standalone 模式未启用本地安装却展示可用安装按钮导致 502（[lumo-ui/src/index.ts](file:///Users/palmer/IdeaProjects/projectSync/AI/project/lumo-harness/platform/dsh-plugins/lumo-ui/src/index.ts#L2431-L2486)）；移除已隐藏插件 Tab 的无效拉取。
- 为 Registry 面板补齐**节点下发状态追踪、一键回滚与重试**；将 `governance_skill_grants/revocations` 接入运行时节点可见性过滤，而不仅限于任务派发匹配。

#### P1-08：ACP 多引擎、Agent-Teams 与连接器 OAuth 稳定性修复
- **ACP 引擎**：查询模型列表（`acp-engines/src/routes.ts:166-176`）不走用户会话配额、不驱逐活跃/空闲用户会话；为 `session/prompt` 设置可配置超时与心跳保活；`dual-plugins/src/routes.ts:49` 透传 HTTP `req.on('close')` 触发 `AbortSignal`。
- **Agent-Teams**：解决耐久线程 `restrict({ allow: [] })` 导致无法用工具的限制（改为按项目/任务权限策略授予受控工具集）；修复 `service.ts:551-582` `reconcile()` 跳过已结算通道导致崩溃后重跑；为 `mailbox` 工具增加 `(realm, owner/team)` 命名空间与 ACL 隔离，并统一 `MemoryCourier.await` 与 `PgMailbox.wait` 超时语义。
- **连接器 OAuth**：将 Vault HTTP 读取/刷新移出 PG `FOR UPDATE` 事务（改用进程内 `singleflight` 或轻量 advisory lock + 短事务写回）；先检查缓存 token 有效期再评 OPA `oauth.refresh`；向前端透传结构化错误码（`oauth_reauth_required` / `oauth_disconnected`）而非统一折叠为 `502 credential_error`。

#### P1-09：项目级角色、空间授权与项目制品真正落地到运行时
- **`collab_space_grants` 接入知识库**：`PgKnowledgeProvider` 与 GraphRAG 检索同时校验 `project_members` + `collab_space_grants`，撤销 Space 授权立即生效。
- **`project_artifacts` 与 `viewer/editor` 运行时执法**：在 `connector-gateway`、`flows`、`dual-plugins` 调用路径校验项目角色（`viewer` 只读禁写）及 `project_artifacts` 绑定关系。
- **项目预算与仓库发布**：修复新建项目 `budget_total = NULL` 导致 `unconfigured` 却能跑 10 亿 token 的矛盾；放宽并流式化 `repository-publication.ts` 的 8 文件 / 3KB 限制；规划 `dev_memory` → 候选记忆 → `governance_project_memories` 晋升通道。

#### P1-10：计量计费封堵逃单、支持 `budget_scope_caps` 与租户级用量分析
- `llm-gateway/internal/gateway/gateway.go:158-166` 使用 `context.WithoutCancel(ctx)` 执行 `store.Commit`，彻底封堵流式断连逃单，并在 `llm-gateway/internal/store/store.go` 补齐 `budget_scope_caps` 扣减校验。
- 为 `usage_ledger`（及归档聚合表）追加 `realm` 列（遵循 append-only migration 守卫），开放 `realm_admin` 查看本租户用量分析；逐步将 ACP 引擎与 TEI 向量/重排调用纳入统一计量埋点。
- `governance/internal/server/server.go:246-253` 对管理操作回库核验 `governance_user_roles.expires_at > now()`（或依赖极短 TTL 的已校验身份断言），堵住过期管理员权限窗口。

---

### P1-D. 运营面（Lumo Ops）信息架构、Web 安全与 Go 服务生产加固

#### P1-11：修复 Lumo Ops 导航死胡同与 Standalone 误锁
- 为 `/lumo/chat` 补齐统一工作台导航条（项目、知识库、运营面、账号中心），消除登录后“只有退出登录”的死胡同。
- 修正 `DashboardSheet`（`lumo-ui/src/client/index.tsx:2439`）：项目编辑权应基于 `capabilities.projects` 而非 `clusterReady`，恢复 Standalone 模式下 Owner/Editor 编辑项目空间/制品/自动化/预算的能力。
- 删除生产代码中的硬编码演示项目 `studioProjects`（`index.tsx:193-213`）；理顺 `operations` / `market` 命名与左侧导航入口；用统一的 `CapabilityUnavailable` 引导组件替换静默隐藏 Tab 和 `30+` 处 `deploymentMode === 'local'` 业务分支。

#### P1-12：Web/BFF 安全加固与 Tauri/Rust 桌面安全
- **BFF CSRF 与预览沙箱**：为 `lumo-ui/src/index.ts` 的 94 个写路由补齐 `Origin` / `Sec-Fetch-Site` / `Content-Type` 校验（并保留 `user-auth/src/proxy.ts` 原始 `Origin` 校验，统一 `POST /auth/logout` 校验）；为资料库 PDF/图片预览及任务产物下载补齐 `Content-Security-Policy: default-src 'none'; sandbox`；为 `/lumo/api` 补顶层异步异常兜底，消除 77 处静默 `catch {}` 中吞掉业务/配额释放错误的分支；限制 `ConnectedServers.connectedOrigin()` 默认禁止探测 RFC1918 / 链路本地地址（需显式配置放行）。
- **Tauri / Rust 安全**：替换全局 `"withGlobalTauri": true` 与空 `capabilities.json`，按窗口配置显式 Tauri v2 `capabilities/` 白名单，并同步动态端口 CSP；为 `device_server.rs` 增加连接并发上限、单行 header 长度限制与写超时；修复 `device_exec.rs:138` Windows 反斜杠路径穿越校验（改用 `Path::components()` 检查 `Component::ParentDir`）；清理 `pet.rs` 等 8 处生产 `unwrap/expect` 与 9 条 `cargo clippy` 告警；为 Windows/macOS 增加父进程异常崩溃的子进程树回收（Windows Job Object `KILL_ON_JOB_CLOSE` + Unix watchdog pipe）。

#### P1-13：Go 控制面生产可靠性与容器/Helm 安全基线
- **Go 统一生命周期**：为缺失优雅停机的 6 个服务（`edge-gateway`、`llm-gateway`、`projects`、`session-control`、`usage-ledger`、`registry`）补齐 `srv.Shutdown(ctx)`；为 10 个服务补齐 `shutdownOTel(ctx)`；为 12 个主 `http.Server` 补齐 `IdleTimeout` 与 `MaxHeaderBytes`；为全部 13 处 `pgxpool.New` 配置 `MaxConns`/`MaxConnLifetime`/`MaxConnIdleTime` 及 `connector-gateway` Redis 超时。
- **高频性能热点**：
  - `collaborator` WebSocket 广播（`server.go:200-211`）停止每条 CRDT 帧查一次 PG 权限（改用 5s 缓存 + 变更失效）；`hub.go:Open` 加 `singleflight`，`EvictIdle` 释放 DB 租约。
  - `governance/internal/auth/oidc.go` 缓存 OIDC Discovery 与 JWKS；`auth.go` 对 `last_seen_at` 写放大做 60s 防抖并将过期会话/验证码清理迁入后台定时器。
  - `connector-gateway` 的 `CachingStore` 增加容量上限与淘汰；`observability/metrics.go` 启动时读取一次 `LUMO_CORS_ORIGIN` 而非每请求 `os.Getenv`。
- **容器、Helm 与迁移安全**：
  - `dsh-node` / `provisioner` / `console` 改为非 root 运行并从 `dsh-node` 生产镜像剥离 `build-essential`/`.git`/测试/Go 源码；Helm 所有模板补齐 `securityContext`（`runAsNonRoot`、`allowPrivilegeEscalation: false`、`capabilities.drop: [ALL]`），为 `dsh-node` / `dsh-web` 补齐 `startupProbe` 防冷启 CrashLoop，开放资源配额与 CoreDNS 标签配置。
  - Compose 所有非网关端口（PG/Redis/MinIO/RocketMQ/Nacos/Prometheus/内部服务）默认绑定 `127.0.0.1` 并加资源上限。
  - `platform/deploy/migrate.sh` 改为单事务 `psql --single-transaction` + `-v version=...` 参数化执行，不再吞掉查询错误。

---

## 四、P2 中优先级：性能瘦身、巨石解耦、上游债务与 CI/部署治理

### P2-A. 桌面 Runtime 瘦身（立减 ~450–550 MiB）与构建链路收敛
实测 `platform/desktop/lumo-runtime` 逻辑体积 `1,819.3 MiB`（APFS 占用 `2,059.4 MiB`，`89,747` 文件，其中 `66,315` 个 `<4 KiB` 小文件，已达预算上限 90.9%）：
1. **修复 ONNX 裁剪盲区（-145+ MiB）**：`build-runtime.mjs:692-714` 递归清理嵌套 `@xenova/node_modules/onnxruntime-web` 与 `@xenova/transformers/dist/ort-wasm*.wasm` 重复文件（SHA-256 完全重复 36.6 MiB）。
2. **去除双份 LibreOfficeKit（-145.3 MiB）**：当目标原生 `@deepseek-ai/libreoffice-kit-<platform>-<arch>` 存在时，剔除 `145.3 MiB` 的 `@deepseek-ai/libreoffice-kit-wasm`。
3. **清理未启用与构建期残留（-115+ MiB）**：`computerUse.available === false` 时同步裁剪 `50.7 MiB` `@trycua/cua-driver-*`；剔除构建期 `esbuild`（`20.3 MiB`）；合并 4 份重复 `libvips/sharp`（省 ~45 MiB）；修复 `runtime-dependencies.mjs` 拦截跨平台 `@ruvector/*` 包并把 O(N²) 提升循环降为 O(N)。
4. **构建链路收敛**：拆解 1,244 行巨石 `build-runtime.mjs`，统一 `prepare-runtime.mjs` 与 `build-upstream.mjs` 的上游构建逻辑，替换 `prepare-runtime.mjs:390` 的忙等待为 `Atomics.wait`，并对 `dsh-node` 启动图预打包缩短冷启耗时。

### P2-B. 前端 1.99 MB 包体优化、后台轮询治理与巨石文件拆分
1. **前端首屏瘦身（预计降幅 >60%）**：在 `lumo-ui/tsdown.config.ts` 开启 `minify: true`；对 Operations/Cluster/Knowledge/Design/Presentation/SkillHub 等 Surface 改为 `React.lazy` 按需加载；合并 25 个 `<style>` 注入为单一压缩样式资产。
2. **治理轮询风暴与状态爆炸**：为 9 个无条件 `setInterval` 补 `document.visibilityState === 'hidden'` 暂停与指数退避；提取共享 `overview`/`capabilities` Store 消除重复拉取；修复 `LumoOverlay` 依赖 `[commandOpen]` 导致每次 `Cmd+K` 重绑全局监听；修复 `run-tree-panel.tsx:38-39` 3 个未定义 `--lumo-*` 变量并将 `tools/guards/css-vars.mjs` 扩展至扫描 `.tsx`。
3. **拆解巨石文件与共享胶水**：
   - TS 侧拆分 `lumo-ui/src/index.ts`（2,535L）、`src/client/index.tsx`（3,134L）、`cluster-panels.tsx`（1,312L）、`lumo.css`（3,044L）；抽离 `@lumo/http-utils` 消除 11 份 `json()` / 6 份 `readBody()` / 4 份 `constantTimeEqual()` 拷贝；删除废弃的 `platform/console/styles.css`（25 KB）并归档 `platform/console/`；清理 2 处生产 `dsh-boundary` 深引（`lumo-ui/src/computer-use-api.ts:6`、`subagent-host/src/run.ts:31`）；补齐 14 个核心 seam 契约的可执行单测（`tasks.ts`、`recovery.ts`、`tool-caller.ts`、`remote.ts`、`model-billing.ts` 等）。
   - Go 侧拆分 `governance/internal/store/store.go`（2,786L）、`governance/internal/server/server.go`（2,527L）、`scheduler/internal/store/store.go`（1,551L）、`desktop-agent/main.go`（1,210L）；提取共享 `httpx/servicekit` 消除 12 份 `writeJSON` / 16 份 `envOr*` / 10 份硬编码 DSN；为 80 处无 `LIMIT` 列表查询补分页上限；统一 16 个 `go.mod` 到 `go 1.25.0` 并齐升 `golang.org/x/crypto`（`governance` 从 `v0.31.0` 升至 `v0.55.0`）与 `golang.org/x/net`。

### P2-C. 上游覆盖层退出、规范对齐、版本治理与 CI 提速
1. **退役 2 个已零改动的 P0 上游覆盖包**：从 `platform/dsh-overrides/apply.mjs`、`overriddenPackageDirectories` 与 `inventory.json` 移除 `packages/client/modules` 和 `packages/client/web`（删减 ~150 行脆弱多行锚点代码与 2 个包重建范围），保留黑盒启动回归测试。
2. **版本与发布一致性**：发 `v1.3.1` 前同步更新 `platform/package.json`、`tauri.conf.json`、`Chart.yaml`、`values.yaml`（改为 `default .Chart.AppVersion`）、`Cargo.toml`、`dsh-pin.json` 和 `CHANGELOG.md`，并在 `verify-release-version.mjs` 与 `build.sh` 纳入全量校验；合并 `changelog-release.yml` 与 `release.yml` 的并发创建 Release 竞态；补齐 GHCR 镜像与 Helm Chart 发布流程。
3. **CI 效率与门禁补全**：在 `ci.yml` 增加 `concurrency` 取消陈旧构建；接入 `check:plugin-baseline`、`check:skillhub-seed`、`cargo clippy`、`cargo fmt --check` 及 PR 级 Docker 构建验证；将 4 处 `deepseek-harness` 检出改为 `fetch-depth: 1`；按 pinned SHA 缓存上游 DSH 编译产物、Playwright Chromium、pip wheels、Docker BuildKit 层；优化 16 路 Go 矩阵避免无 DB 模块空起 PG/Redis。
4. **仓库卫生与文档收口**：删除根目录零引用的 `debug-desktop-pet.js`、`DESKTOP_PET_DEBUG.md`；加固 `.dockerignore` 排除 `.lumo/`（1.2 GB）、`.omc/`、`.superpowers/`、`.pnpm-store/`、`docs/guide/`（60 MB）、`__pycache__`、`*.tsbuildinfo`；归档 `docs/` 下 50 篇日期交付日志到 `docs/archive/`，同步修正 `docs/ci-release-contract.md`、`docs/dsh-compat.md`、`docs/README.md` 与 `CLAUDE.md` 的过时描述。

### P2-D. GA 上线前实机验收门禁与未决产品决策
1. **必过实机门禁**：
   - Edge Gateway 压测（含慢速攻击/畸形报文）、SLO 标定与故障演练（原评审 R3）。
   - 跨节点会话恢复与子智能体故障接管真实双机 E2E（原评审 R2）。
   - 多宿主机 PostgreSQL HA / PITR、Istio STRICT mTLS、Terminal Gateway 50,000+ 事件压测与 `SIGTERM` 排空实测（原评审 N1）。
   - 三平台（macOS arm64/x64、Windows x64）当前提交真实安装包体积/文件数审计与代码签名公证决策。
2. **待拍板架构/产品决策**：
   - 桌面设备发现正式以 Governance 租约表为准并修订 `docs/architecture.md` §6.1，或补齐 Gateway → Nacos 投影。
   - `docs/architecture.md` / `docs/README.md` 明确移除已废弃的 Doris 宣传；明确 Nebula 图数据库、TiDB/CRDB 多集群联邦及 `goals`/`notes` 跨设备同步的产品去留。

---

## 五、按优先级执行的分批次实施路线图（执行清单）

为便于逐步推进与可验证交付，按依赖关系划分为 **5 个迭代波次（Wave）**：

| 波次 | 范围 | 包含条目 | 退出验证门禁 |
|---|---|---|---|
| **Wave 1（P0 立即止血 · 工程与安全红线）** | 仓库凭证清理 + 守卫修绿 + 越权/旁路/死锁/容量泄漏修复 | P0-04, P0-05, P0-06, P0-07, P0-08, P0-09, P0-10, P0-11, P0-12, P0-13 | `pnpm guard` 全绿；新增安全/并发单测全绿；`go test ./...` 全绿 |
| **Wave 2（P0 立即止血 · 多用户桌面与上下级闭环）** | 聊天→桌面路由 + 桌面/人工任务 `DONE` 与记忆沉淀 + `dept_manager` 视野/子任务 | P0-01, P0-02, P0-03 | 端到端集成测试跑通：`dept_manager` 派单 → 员工桌面执行 → 审核转 `DONE` → 发布项目记忆 |
| **Wave 3（P1 核心体验 · 单机切分布式 & 桌面运行器）** | Server Mode OIDC/持久化/窗口 + `desktop-agent` 断连补发 + 本地审批收件箱/桌宠 + Windows 运行器 | P1-01, P1-02, P1-03 | 桌面端本地↔服务器双向切换、断网/证书轮换续传、下属审批闭环验证通过 |
| **Wave 4（P1 平台加固 · 控制面/多工具/运营/计费）** | Scheduler/Edge/Terminal/SessionControl/SeamProxy + SkillHub/ACP/OAuth/Project权限/Metering + Lumo Ops IA & 容器安全 | P1-04 ~ P1-13 | 集群冒烟 + 权限矩阵回归 + 计费防逃单测试 + 容器/Helm 静态预检全绿 |
| **Wave 5（P2 瘦身与发版收口）** | 桌面包体减重 500 MB + 前端压缩懒加载拆巨石 + Go 依赖/拆解 + 退役 2 个 P0 覆盖包 + CI 加速 + 版本统一与 GA 实机验收 | P2-A ~ P2-D | 桌面包体预算 <1.4 GiB；前端包体降 >60%；`v1.3.1` 全链路发布门禁通过 |

---

## 六、本轮（2026-11-29）已落地修复记录与验证状态

### 已完成落地项

1. **Wave 1（P0 安全、守卫与凭证止血）**：
   - **P0-11 凭证与忽略规则**：从 Git 取消跟踪 `platform/deploy/.env`，新增脱敏模板 `platform/deploy/.env.example`，在 `.gitignore` 屏蔽 `.env` / `.env.*`（例外 `.env.example`）。
   - **P0-12 工程守卫修绿并收紧基线**：将 `platform/dsh-plugins/user-auth/__tests__/carrier-plugin.spec.ts` 改为公开 `@deepseek-ai/*` 入口；将 `lumo.css` 尾部扩展样式抽离至 `management-extensions.css`；`pnpm guard` 0 错误并通过 `file-size.json` 单向收紧全部 8 处基线。
   - **P0-04 工具门禁旁路修复**：`platform/dsh-plugins/control/src/index.ts:261` 修正为 `refOf(exec.agent ?? exec)`，修复 `tools/pre-execute` 静默绕过暂停/终止/审批门禁的问题。
   - **P0-05 会话级 Fence 恢复**：`platform/dsh-plugins/session-log/src/replication-queue.ts` 与 `src/index.ts` 增加 `removeFence` / `clearQuarantine`，在被 fence 会话 `session/disposed` 时清理本地隔离标记，防止单次正常切换永久废掉执行节点。
   - **P0-06 会话容量泄漏修复**：`platform/dsh-plugins/user-auth/src/session-transport.ts` 为 `known` 增加非活跃条目淘汰、为 `handles` 绑定 dispose 回收与空闲会话驱逐，消除跑满 64/512 后永久 403 拒服。
   - **P0-07 Registry 安全与灰度修复**：全局通道 `requireRolloutAdmin` 收紧为 `platform_admin`（同步更新 `server_test.go`）；`cmd/provisioner/main.go` 接入 `-trust-file` / `PROVISIONER_TRUST_FILE` 验签；`registry/internal/store/store.go` 修正 `UpsertRollout` 仅在原版本达到 100% 稳定基线时更新 `previous_version`。
   - **P0-08 双通道工具权限白名单**：`platform/control-plane/governance/permission/decide.go` 与 `internal/server/tool_permission.go` 补全全部内置双通道共享工具（`knowledge-shared/knowledge_query`、`connectors-shared/connector_{list,invoke}`、`project-memory/*`）映射与授权。
   - **P0-09 知识图谱跨空间泄露**：`platform/shared/seam-contracts/graph.ts`、`knowledge/src/graph-provider.ts` 与 `graph-rag.ts` 增加 `spaces` 空间过滤下推与未授权连通片段屏蔽。
   - **P0-10 Flows 跨项目提权与私有流程泄露**：`platform/control-plane/flows/internal/server/server.go` 对 `POST /v1/events/{name}` 补齐项目成员/管理员鉴权，对 `GET /v1/flows/{id}` 补齐 `private`/`targeted` 可见性校验。
   - **P0-13 PG 连接池嵌套游标死锁与热路径 mTLS Client**：修复 `governance/internal/store/store.go`（`ListWorkers`）和 `registry/internal/store/store.go`（`ListLatest`）先收尾关闭 `rows` 再查关联数据；`observability/tls.go` 改为按证书路径与 mtime 缓存复用共享 `http.Transport`。
   - **DDL 归属自测同步**：在 `platform/shared/__tests__/ddl-ownership.spec.ts` 补齐 `051_collaboration_records.sql` 形状比对与 `devices.go` 已存在的 `UPDATE scheduler_control_commands` 认领。

2. **Wave 2（P0 多用户桌面与上下级协同闭环）**：
   - **P0-01 聊天派发桌面节点**：`chat-remote-api.ts` 对 `user:*` 自动生成 `requires: [{ key: 'desktop-task' }]`，`governance/internal/server/server.go` 同步兜底纠正对 `user:*` 误传 `subagent` 的调度请求。
   - **P0-02 桌面任务结案（`DONE`）与 BFF 暴露（部分实现）**：`run_review.go` 排除 `revoked_at IS NOT NULL` 已撤回产物；`lumo-ui/src/index.ts` 暴露 `POST /lumo/api/tasks/:id/transition`（同时抽离 `skillhub-routes.ts` 缩小 `index.ts`）。首批 `user:*` 独立签收分支在 CI 中被证实绕过不可变执行/审核证明，已移除并恢复统一 `requireRunReviewTx` 校验；显式人工/桌面证明模型仍属未完成范围，不能只凭完成回执和不同签收人进入 `DONE`。
   - **P0-03 `dept_manager` 上下级视野与子任务**：修复 `workforce_progress.go` 保留 `dept_manager` 的部门视野；在 `task_collaboration.go` 的 `TaskAccess` 补齐活跃 `dept_manager` 的部门子树监督权限；统一将路径前缀匹配改为 `left(path, length(prefix)) = prefix`；修复 `task_intent.go` 允许 `contributor` 创建子任务。

3. **Wave 3 & Wave 4（P1 桌面可靠投递、网关安全、计费防逃单与 Standalone 修复）**：
   - **桌面断连补发与围栏解耦**：`desktop-agent/main.go` 区分 `.receipt.json` 与 `.delivered`，重连自动补发未送达回执；`governance/internal/store/task_results.go` 解耦易失 `q.connection_id` 强绑定，同时保留 `d.revision=q.revision` 授权修订围栏。已补同修订换连接/换证书、旧连接拒绝和重复回执幂等回归。
   - **桌面模式切换与安全**：`server_workspace.rs` 与 `main.rs` 改为 `show_active_workspace`（不再强行把服务器模式踢回本地）；`device_exec.rs` 补齐 Windows `\` 路径穿越检查；`lumo-runtime.cmd` 补齐 `corepack install --global pnpm@11.7.0` 并扩展 `check-corepack-pin.py` 覆盖 `.cmd`；清理 7 条 `cargo clippy` 告警。
   - **Proxy / BFF / Standalone**：`memory-sync-proxy.ts` 补齐 `/lumo/api/memory-sync/identity`；`cluster-panels.tsx` 修复 `TaskArtifactsPanel` 上传改走 `request()`；`user-auth/src/proxy.ts` 在 `proxyUpgrade` 遇 401 时调用 `carrierRejected()`；`lumo-ui/src/index.ts` 为资料预览和任务产物下载补齐 `Content-Security-Policy: default-src 'none'; sandbox` 及 `/lumo/api` 顶层异步异常兜底；`skillhub-routes.ts` 修复 Standalone `canInstall` 与 501 `capability_unavailable`；`lumo-ui/src/client/index.tsx` 解锁 Standalone 项目编辑能力。
   - **分布式网关与计费**：`llm-gateway/internal/gateway/gateway.go` 使用 `context.WithoutCancel(ctx)` 封堵流式断连逃单；`edge-gateway/internal/proxy/proxy.go` 修正 `X-Forwarded-Host` 发送客户端原始 Host；`edge-gateway/internal/server/server.go` 将 `ConnLimit` 提升为网关级全局共享；`dsh-node/src/index.ts` 优雅下线改用实际 `hostBind`。

4. **Wave 5（P2 瘦身、迁移原子性与 CI/仓库卫生）**：
   - `platform/deploy/migrate.sh` 改为 `--single-transaction` + `-v version=...` 参数化执行并消除了 `shellcheck` 告警。
   - `platform/desktop/build-runtime.mjs` 增加嵌套 `@xenova/node_modules/onnxruntime-web` 裁剪、原生存在时移除 145 MiB `libreoffice-kit-wasm`、以及未启用 CUA 时移除 `@trycua`。
   - `platform/dsh-plugins/lumo-ui/tsdown.config.ts` 开启客户端 `minify: true`。
   - `.github/workflows/ci.yml` 增加 PR `concurrency` 取消、接入 `check:plugin-baseline` 与 `check:skillhub-seed`、并把 `deepseek-harness/pnpm-lock.yaml` 纳入缓存键。
   - `.dockerignore` 排除 `.lumo/`、`docs/guide/`、`.omc/`、`.superpowers/`、`.pnpm-store/`、`__pycache__`、`*.tsbuildinfo`；删除仓库根目录零引用调试文件 `debug-desktop-pet.js`、`DESKTOP_PET_DEBUG.md` 及废弃 `platform/console/styles.css`。

### 本机实测验证结果

- **工程守卫 & 契约检查**：`node tools/guards/run.mjs`（0 error）、`node --test tools/guards/__tests__/*.test.mjs`（18/18 通过）、`corepack pnpm run typecheck`（通过）、`corepack pnpm run typecheck:client`（通过）、`check:plugin-baseline` & `check:skillhub-seed`（通过）、`ddl-ownership.spec.ts`（13/13 常跑通过）。
- **上游第一铁律复核**：`git -C deepseek-harness status --porcelain -uno` 无输出，`git -C deepseek-harness describe --tags --dirty` 输出 `dsh-v0.2.3-alpha.2`（无 `-dirty`），`assert-pristine.mjs` 通过。
- **脚本与工作流检查**：`actionlint .github/workflows/*.yml`、`python3 platform/tools/check-corepack-pin.py`、`shellcheck -S warning platform/deploy/migrate.sh` 全部 0 错误。
- **Rust 桌面测试**：`cargo test --locked` 106/106 全部通过；`cargo clippy` 告警由 9 条降至 2 条（均为存量 `dead_code`）。
- **受影响 TS 单测**：`control` / `session-log` / `user-auth` / `knowledge` / `lumo-ui` 定向套件（含 `LUMO_AUTH_PROXY_TEST=1 carrier-plugin.spec.ts`）全部通过。
- **Go 回归补证**：`b8d7e37` 的 CI 运行 `46268704638` 已通过全部 16 个 Go 模块的测试、零跳过/包覆盖门禁及 `go vet`。本机另用 Docker Go 1.25.14 和隔离 PG/Redis/MinIO 验证 `governance` 514 项、`registry` 135 项（含子测试），`-race` 下失败/跳过均为 0。曾失败的治理测试揭示了 `user:*` 签收绕过证明和设备授权修订缺失，已在 `97fcaf1` 恢复校验；Registry 测试按实际回执投递和管理员角色契约修正。
- **完整 TS 回归补证**：`management-workbench.spec.tsx`、`release-desktop.spec.ts` 的连接目录和签名工具桩前提已修正，定向 23/23 通过。`b8d7e37` 对应代码在 macOS arm64 / Node 24.22.3 / 隔离 Python 与真实 PG/Redis/MinIO 下开启全部活依赖门控和性能验收，全量 Vitest 423 个文件、3792 通过、0 失败/跳过/TODO；报告校验器通过。日志保存在忽略提交的 `platform/.build/ci-46256264502/platform-vitest-full.{json,log}`。
- **跨平台与浏览器补证**：修复 Windows 测试缺 ICO 及 Unix 路径断言，CI `46268704638` 的 Windows/macOS 桌面单元任务通过。源码 fixture 修复 CSS 包路径解析后，10 项宽窄屏、键盘焦点和失败恢复检查通过，无页面错误。未启动 Lumo 桌面应用，真实安装与协作验收仍保留。
- **发布打包修复**：`46269140212` 的两个 Linux 架构缺少被 Git 忽略的 PPT Master 快照，Docker `COPY requirements.txt` 失败。`4d47cdd` 在构建前复用 `install-components.sh --snapshots-only`；发布契约测试 11/11 与 actionlint 通过，全新临时目录实际下载三个固定技能成功。该运行的 macOS Intel Runner 还命中了缓存 Node 24.19.0，低于上游 `^24.22.3 || >=26.13.1` 要求；`10d0565` 将三个桌面平台的构建 Node 固定为打包运行时基线 24.22.3，并增加版本一致性回归。完整安装包构建结果另按最终运行证据记录。

- **全新 CI 样式产物补证**：Linux `46268704638` 的 35 个 UI 套件均因缺少 `UserMessageBubble.module.css` 无法收集；本机原有 bundle 掩盖了差异。已复现该状态，`820c45e` 复用上游 `ui-primitives/tsdown.config.ts` 补齐样式编译，失败套件和构建回归共 36 文件、305 项通过。Linux CI `46270589289`（`820c45e`）最终 21/21 项成功，423 个文件、3792 项测试全部通过，失败/跳过/TODO 均为 0；10 项浏览器验收通过，无页面错误。

- **最新代码完整 CI**：`46271227892` 对应 `10d0565`，21/21 项成功；Linux 全量 Vitest 423 个文件、3792 项通过、0 失败/跳过/TODO，10 项浏览器验收通过、无页面错误和被拦请求。最新平台日志已保存到 `platform/.build/ci-46256264502/release-141374295442.log`。
- **可选功能缺口**：运行 `46269140212` 的 macOS arm64 日志显示上游 Computer Use helper 在 Xcode 16.4 下遇到 Swift actor 隔离编译错误，打包器按既有策略跳过该可选插件。此项已列入未完成任务 D05；不能因 DMG 成功生成而认定 Computer Use 可用。

### 下一轮待续项（仍按原优先级推进）

本轮交付后的可执行待办统一维护在[未完成任务](../unfinished-tasks.md)，代码基线为 `10d0565`。该清单按 P0 验证与闭环复核 → P1 桌面/分布式续开发 → P2 性能/发布验收排列，区分待开发、待复核和待验证，并逐项保留完成条件。

Go 回归和全量 Vitest 复核已有实际证据；继续完成多用户桌面端到端验证及 P0 剩余范围复核，随后推进服务器 OIDC/持久登录、Windows 运行器、审批通知、调度/终端/Seam Proxy、权限计费和部署加固。性能、覆盖包退役、版本对齐及 GA 实机门禁均保留为未完成。上文“已完成落地项”仅说明已提交的实现范围，不表示整个 Wave 或发布验收已经结束。
