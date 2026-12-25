# 单机与正式服务器协作修复实施记录

开始日期：2026-11-28；更新日期：2026-11-29（Asia/Shanghai）。对应[原始审计](./distributed-collaboration-audit-2026-11-28.md)，设计权威为 [architecture.md](./architecture.md)。本记录区分代码修复、本机隔离验证与正式环境验收。

## 实施顺序与验收

1. **正确性修复**：D1 桌面记忆正文与来源隔离；D2/D3 PostgreSQL 同作用域首次写入冲突与提交顺序；D4 创建期间取消；D5 调度终态与回执对账；D6 项目工作区身份；D7 安装和回滚结果、幂等及健康验证。先复现失败，修复后运行定向回归。
2. **服务器工作上下文**：统一连接、人的身份、项目分页和本地仓库绑定；设备证书只用于设备，不授予人的权限。保留可达、认证、项目、运行器、同步各自状态。
3. **受管本机执行**：将 desktop-agent 的任务协议连接项目内受管 CLI，校验项目/版本/工具授权，报告进度、取消与结果，贯通任务及产物身份。
4. **协作和分层记忆**：服务端持久化会话任务关联；个人同步保持隔离；项目/组织记忆复用知识权限和审核，记录来源与撤回，向获授权工具提供统一访问。
5. **界面与交付**：原生紧凑的服务器/项目上下文和右侧执行/产物/记忆视图；发布服务端包和校验文件；整链、故障及上游只读验收。

## 模块分工

- 桌面记忆：`platform/desktop/src/{dev_memory,memory_sync}*`。
- 服务端记忆一致性：`platform/control-plane/projects/internal/memsync/` 及对应迁移/测试。
- 远程任务生命周期：`subagent-host`、`subagent-remote`、`job-control` 及共享子代理契约。
- 远端安装交付：`platform/tools/remote/`、远端安装 BFF 和 release workflow。
- 主集成：服务器身份、项目绑定、本机执行适配、协作记忆与 UI。依赖前四项的契约确定后推进联调。

## 验证边界

本机隔离测试可以验证真实数据库事务、HTTP/执行适配协议及故障交错。正式服务器多账号、多机器、证书撤销与实际模型额度需真实环境验收。每项状态以实现和测试结果更新，不把模拟环境通过记作正式环境通过。

## 实施结果

D1–D7 已实现修复并执行回归。新增服务器登录上下文、项目与本地仓库绑定、桌面任务执行、原生及共享工具审批、补丁归档、持久会话任务关联和受审项目记忆。

普通本机 CLI 当前能形成 `COMPLETED` 执行回执、ready 产物和记忆候选。它缺少现有封闭执行 profile 所需的可信证明，不能直接通过业务验收成为 `DONE` 或发布稳定项目记忆。正式多机器/多账号及真实模型验收尚未执行；不以本机测试替代。

### 审计项修复

| 项目 | 实现与行为 | 验证依据 |
|---|---|---|
| D1 跨账号卡片传播 | 正文、来源、游标、冲突、待接收队列按服务器/realm/用户/项目隔离；离线卡片显式导入；编辑、删除和交接校验读取时的 `cardScope` 与版本 | Rust 桌面完整 104 项、桌宠/同步前端 53 项，含切换账号与迟到响应 |
| D2 首次写入覆盖 | PostgreSQL 在读取版本前取得完整同步作用域事务锁，新建/更新均执行冲突判定 | 真实 PG 生产 Push 并发创建，不同正文不能同时 accepted |
| D3 游标漏记录 | 同作用域持锁分配序号到提交，显式 READ COMMITTED；其他作用域可并行 | 实际 PG 触发器控制迟提交；覆盖分页、取消、回滚、墓碑及不同默认隔离级别 |
| D4 创建期取消仍调用模型 | 取消意图覆盖创建、启动 guard 和首轮入队；关闭宿主阻断新接单并等待创建清理 | 实际 DSH AgentLoop 配测试模型、取消交错与 provider close 回归 |
| D5 永久撤机后无限等待 | 按 task/attempt/node 对账调度终态与持久回执；旧 attempt 拒绝，回调/恢复一次性结算 | 永久终态、缺回执、重复回调及真实 PG 回执回归 |
| D6 跨主机使用父机绝对路径 | 传 project/repository/base revision，目的端解析授权根并核对仓库/版本；本机任务用独立 Git worktree | 工作区身份、版本、越界路径和受控仓库回归；未冒充异构主机验收 |
| D7 假安装成功/回滚不幂等 | 缺入口与健康失败非零退出；回滚固定 operation ID/目标；健康核对服务身份、版本、依赖；release 增加服务端 tar 与校验文件 | 实际临时目录安装/回滚、回环 HTTP 健康与包结构测试；未执行完整发行发布 |

原始审计保留当时的失败条件；后续修复不覆写历史证据。

### 服务器身份、项目与任务执行

`ConnectedServers` 通过正式 captcha/login/session/logout 接口验证账户，连接按本地主体、origin、远端 realm/user 隔离。只转发明确允许的路径，不转发浏览器伪造身份头。退出、撤权及登录代际变化后丢弃旧响应；远端退出失败时本机仍结束登录。

工作台可选择本机或已登录服务器，加载授权项目与 worker，项目查询支持分页。`ConnectedProjects` 固化服务器项目、仓库身份、base commit、本地根目录、受管引擎、模型、Skill 和参考文件；文件经项目根检查。组织权限角色、服务器 worker 和本机 Bot 职责保持各自语义。

runtime 为明确启用的连接建立私有 Unix socket；桌面壳从有时效的私有注册记录选择运行器。设备代理只接受任务身份和契约，不能由服务器指定任意本机路径或 shell。执行前重查服务器任务、最新 attempt、受派用户和本地绑定，使用现有 EngineHost/ACP、项目规则与独立 worktree，保留输入摘要和启动记录。中断旧启动不自动重放；连接断开、取消、超时或授权变化会终止对应引擎。

本机会话作用域由 connection ID 和 project ID 共同派生，不同服务器的同名项目不能共享会话、审批或记忆。任务详情经保存的 task/run→session 映射读取事件，汇合原生 `SessionAskBroker` 和共享 MCP `ConversationAsks`。所有审批必须匹配 realm、用户、连接项目和 session；回答前再次校验任务授权，浏览器不能指定作用域。共享审批查询失败显示警告并保留可用的原生审批。最后一次远程校验后再次核对本地绑定，避免等待期间撤权仍放行工具或候选提交。

宿主装配集中在 `workbench-runtime.ts`，插件卸载向 Cordis 返回运行器关闭 Promise，等待待启动运行器、活动任务和最终状态落盘完成。宿主测试使用独立临时目录，并等待异步清理后再移除目录，避免退出后的迟到写入。

### 桌面调度接入与架构偏离

此前设备只有治理网关出站连接，没有 Nacos 实例，Scheduler 将 worker 目录与 Nacos 相交后得不到桌面候选。本次新增服务令牌保护的 `GET /v1/runtime/devices`，Scheduler 合并经认证设备租约后再应用集群状态、驻留和容量约束。

- 设备只声明 `desktop-task`，绑定 `user:<owner>`；其他用户、Agent 或无任务契约请求不能落到桌面，也不作为 HTTP 子代理宿主。
- 每次心跳及接单前检查私有 socket 可连接性。缺少运行器或暂停时不能接新任务；设备单槽决定容量最多 1。
- 活连接即使排空/策略对账中仍用于存活判断；不可接新任务不等于永久失联。目录故障不作为空节点列表误回收任务。
- 桌面取消通过持久 CANCELLING 和既有出站设备通道投递；控制命令在真实回执前保持 REQUESTED，不伪称设备确认，终态前继续占槽。旧 attempt/node、跨 realm/所有者和撤销连接不能收到该取消。
- 使用既有 `LUMO_GOVERNANCE_URL`、`LUMO_CONTROL_PLANE_TOKEN`；未配置治理地址时不增加设备候选，也不信任旧 PG 设备快照。

**实现偏离：**架构 §6.1 与桌面专属设计计划 Gateway→Nacos 设备投影。当前通过治理租约目录接通调度，集群服务发现继续使用 Nacos；尚未完成桌面 Naming/watch 投影。后续统一投影仍须保留设备租约、策略代际、运行器就绪和出站命令通道检查。

### 产物、关联与项目记忆

执行器先上传原始 UTF-8 patch 再上报终态；无改动时上传白名单字段组成的执行证据。只接受 task/run/realm/作者、SHA256、长度、名称、类型均匹配的 ready 回执。响应未知只查询一次唯一匹配记录，不盲目重发。

会话/角色与任务关联写入服务端，支持本人私有、明确项目共享与分页；关联不扩大原任务权限。记忆候选引用最新已完成运行或 ready 产物，保留摘要、作者/节点、修订、到期、撤回与取代。发布仍要求任务 DONE、Space publish 权限和独立证据审核；伪造 verified/审核字段不生效。

记忆绑定服务端读取的 Space incarnation。删除重建、授权调用中重建、旧键重放或跨实例替代不能恢复旧内容。读写均重查当前实例和授权；正文不复制到无法实时撤权的向量投影。

`project_collaboration_context`、`project_memory_query`、`project_memory_propose` 经既有会话绑定 MCP 提供给受管 ACP 引擎。提出候选需要共享工具审批，相同候选生成稳定请求键，也支持明确草稿键，未知响应可安全重试。个人 memsync 保持本人隔离；项目记忆界面定期重查授权并清理失效内容。

### 业务验收与未完成能力

现有 `platform-closed-repository-v1` 仅允许预批准的 1–8 个普通非可执行文件在受限内存工作区读写，不授予 shell、网络或任意真实工作树写入。执行前可信快照由当前 Agent preset、Scheduler run、节点、session、模型及 heartbeat 绑定；设备回执没有这一可信执行者资格。

因此，普通本机 CLI 的补丁可归档并创建候选，但独立 reviewer 或后续封闭 run 不能补造之前未记录的完整执行证明。进入 DONE→稳定记忆发布链仍需服务器认可的受限执行器契约与完整输入/输出证明；本次未放宽验收规则。

服务器 Agent preset 的统一 Skill 正文版本/附件授权冻结，以及原生受管 DSH 工具允许列表中的项目记忆入口，尚未完成统一验收。当前 Skill/文件绑定与 MCP 入口限定本机 ACP 引擎，不能写成所有 Agent 已共享。

## 部署与兼容

1. 先停止旧版 memsync 写入并排空事务，再启用全部遵守作用域锁的新副本；客户端做一次完整对齐，补回旧游标可能遗漏的数据。无需修改 memsync 表。
2. 确认已有 `022_project_space_incarnation.sql`，应用 `051_collaboration_records.sql`。治理启动 DDL 同样幂等支持协作表和实例字段。旧记忆 NULL 实例隔离、不回填同名 Space；核查来源后以新键创建候选并重新审核。滚动升级先停用旧版记忆写入口。
3. 应用 `052_desktop_runner_readiness.sql`，升级设备代理、治理服务与 Scheduler；旧客户端缺少 readiness 证明默认不能接新任务。配置既有治理服务地址/令牌，Space 授权查询使用 `LUMO_COLLABORATOR_URL`。
4. 构建桌面和服务器节点包。release 工作流增加 Linux/macOS × x64/arm64 tar、单包校验和及 `SHA256SUMS`；本次未创建 tag、发布 release 或部署正式服务器。

服务器 tar 仅分发执行节点，不安装整套控制面、数据库或消息中间件。设备证书与人的登录使用独立权威接口。

## 验证结果

以下是不同批次，存在重叠，不相加为独立场景总数。

| 范围 | 结果与边界 |
|---|---|
| 桌面 Rust / 桌宠同步前端 | 104 / 53 项通过，使用临时目录及回环服务 |
| PG memsync | `go test ./internal/memsync -count=1 -race -v`，13 项含子测试，PG 用例未跳过 |
| 治理服务 | 最终 `go test ./... -count=1 -race -json`，513 项含子测试、227 顶层，9 包通过；使用实际 PG，含设备目录、readiness 与取消回执，无测试项跳过 |
| Scheduler | 最终完整实际 PG/race 回归 453 项含子测试、248 顶层，7 包通过，无测试项跳过 |
| desktop-agent | 最终 `go test ./cmd/desktop-agent -race -count=1 -json`，20 项含子测试、16 顶层通过，无测试项跳过 |
| 协作记录/Space/产物 | 19 项 PG/HTTP/race 定向通过，含伪验收拒绝与旧 schema 升级 |
| 本机运行器 | 25 项通过，使用实际 Unix socket、Git worktree 和 EngineHost；远端响应与模型为测试替身 |
| 连接、绑定与证据 | 证据 helper 26 项；连接服务/运行器管理/记忆工具/绑定/证据批次 48 项；后续审批路由/管理/记忆重试 14 项通过 |
| 前端协作面板 | 六文件 57 项通过，含共享审批警告与原生审批可继续使用 |
| 远端运行时与交付 | TypeScript 两批合计覆盖 305 项：主批次 299 项通过、6 项因 HTTP auth proxy 开关跳过，启用开关后该 6 项另批全部通过；实际安装/回滚/HTTP 健康脚本 13 项通过 |
| 最终撤权/装配回归 | 运行器、记忆工具、宿主客户端、共享工具四文件 63 项通过；另实际 HTTP 登录/转发与运行器批次 32 项通过 |
| 宿主主题与生命周期 | 最终 7 项通过，退出码 0，无未处理的异步错误；覆盖使用隔离目录的宿主装配和异步清理 |
| 类型与构建 | 平台、客户端 TypeScript 及生产 lumo-ui host/client bundle 通过 |
| 仓库检查 | guards 与 `git diff --check` 通过；仅既有警告，上游 `deepseek-harness/` 无工作区改动 |

最终 Go 原始日志：`/private/tmp/lumo-desktop-directory-governance-full.log`、`/private/tmp/lumo-desktop-directory-scheduler.log`、`/private/tmp/lumo-desktop-directory-agent.log`。运行时分批日志：`/private/tmp/lumo-runtime-pg-verification.log`、`/private/tmp/lumo-public-health-verification.log`；生产构建日志：`/private/tmp/lumo-connected-final-build-20261129.log`。临时日志不作为仓库交付物，可复现测试与迁移留在仓库。

全部数据库回归结束后，已停止本轮专用 `lumo-memsync-regression-pg-20261128` 容器；既有 4199/4200 服务未停止。

浏览器工具不可用，本轮没有截图或视觉验收。只读访问已有本机服务时，4199 的 capabilities 接口返回 HTTP 200，标记 local、`clusterReady:false`、`real:true`；4200 返回 HTTP 401。这些响应仅证明本机服务状态，不代表完成正式登录或跨机链路验收。

正式服务器多账号/组织、两台真实设备、真实模型接力、生产证书吊销、网络分区和完整发布 CI 尚未执行。需要正式测试服务器与可用身份后，按原审计第 5 节验收矩阵验证。

## 相关入口

- [桌面使用与记忆隔离](../platform/desktop/README.md)
- [个人同步事务与升级](../platform/control-plane/projects/internal/memsync/README.md)
- [协作 API、Space 实例和业务验收](../platform/control-plane/governance/internal/server/collaboration-records.md)
- [远端安装、健康和回滚](../platform/tools/remote/README.md)

业务改动位于本项目 `platform/`、文档及 release workflow；上游 `deepseek-harness/` 保持只读。提交与推送状态以 Git 历史为准，本次未部署正式环境或发布 release。
