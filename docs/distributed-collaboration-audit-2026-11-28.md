# 单机接入正式分布式服务器：协作与记忆审计

审计日期：2026-11-28（Asia/Shanghai）。代码基线：`021a8ee`，分支 `v1.3.1`。

本轮是分析与验证，没有修复业务代码。重点是桌面连接正式服务器以后，组织、个人、项目、角色、Agent/Bot、开发工具、任务产物和记忆能否形成连续工作流。结论依据当前调用链和隔离复现；架构原则仍以 `architecture.md` 为准。

**结论：控制面和受管执行已有相当完整的基础，但“个人桌面作为组织项目的协作终端与执行节点”尚未统一。连接服务器、设备登记、本机多 Bot 开发、云端受管任务、个人记忆同步目前是不同链路。新增页面或显示“已连接”不足以完成融合。另有已经复现的记忆隔离、并发一致性和执行生命周期缺陷，需要先修。**

## 1. 当前真实链路与边界

| 用户操作 | 当前行为 | 距离目标的差距 |
|---|---|---|
| 添加/连接正式服务器 | 地址簿保存 origin，点击后新窗口打开服务器工作台，在服务器登录 | 本机工作台没有因此切换成服务器身份，也没有自动加载服务器的项目、成员和 Agent 目录 |
| 激活本机设备 | 原生壳启动 desktop-agent，通过网关、设备证书与心跳接入，支持暂停/恢复/退出 | 设备身份和人的登录身份不同；没有配置任务运行器 socket 时明确拒绝 `execute_task`，不等于本机 CLI 已能接受组织任务 |
| 本机项目与多 Bot | 选本机目录；角色配置和会话本地保存；按工具能力创建 CLI 会话和 Git worktree | 还没有与服务器项目、组织授权角色、受管 worker 的稳定映射 |
| 右侧远程执行 | 调用当前 origin 的治理委派接口，选择项目、worker、集群，查询运行结果和产物 | 没有完整传送本机 workflow、engine/model、仓库版本、附件和已选 Skill 快照；关联角色主要是文本上下文 |
| 桌面记忆同步 | 同一验证账号下，以项目配对码同步长期卡片，有增量、完整对齐、冲突与删除墓碑 | 配对码是 64 位十六进制命名空间，不是正式 Project ID；没有组织/项目共享记忆与 Agent 使用授权 |
| 项目产出 | 本机流程有 Git 证据、独立检查与合并；云端受管任务有结果、产物、受控文件/仓库与审核 | 缺少连接两侧的同一 task/run/artifact 标识，以及审核通过后沉淀项目记忆的统一流程 |

关键证据：

- 地址簿是导航链接：`platform/dsh-plugins/lumo-ui/src/client/environment-panel.tsx:68–81`。
- 本地 `clusterReady` 不会因地址簿或设备接入变为 true：`platform/dsh-plugins/lumo-ui/src/index.ts:712–716`；远程表单先要求该值为 true：`client/chat-remote-api.ts:38–43`。
- 当前正式 lumo-ui 装配仅在 local 模式创建 ACP 宿主：`platform/dsh-plugins/lumo-ui/src/index.ts:2475`。不能推导为服务器上永远不能手工装 ACP 插件，但现有产品装配没有统一此链路。
- 本机流程读取 `room.cwd`、本地规则/文件，并调用本地 `host.createSession`：`platform/dsh-plugins/acp-engines/src/project-workflow-runner.ts:26–31,64–79`；CLI 实际在 `engine-host.ts:487–490` 生成本机 spawn 参数。
- 本机 Agent、群组按 `realm/userId/projectId` 严格同域过滤，存储为本地文件：`acp-engines/src/session-scope.ts:1–5`、`role-room-store.ts:85–135`。这里的 Bot 职责不是服务器 RBAC 权限角色。
- 远端 payload 与关联角色：`lumo-ui/src/client/chat-remote-api.ts:16–20,60–63`、`chat-remote-execution.tsx:30–45`。
- 记忆个人隔离和配对码：`platform/control-plane/projects/internal/memsync/model.go:1–5,51–67`、`store.go:45–47`；桌面范围明确限于长期卡片：`platform/desktop/src/memory_sync.rs:1–7`。

这不是要求把 Local SQLite 原地升级为集群数据库。应补充“桌面作为服务器协作客户端”的契约，保留离线个人工作与服务器权威数据的边界；不要通过把 local 配置伪装成 cluster 来绕过能力检查。

## 2. 已确认缺陷

P1 表示正式多人协作前应优先修复；P2 表示明确的接入/运维可靠性问题。未把单纯缺少远端验收列作代码缺陷。

### D1 · P1：切换同步账号/组织后，旧账号卡片被上传给新账号

**触发：**同一本机工作区先以 Alice 同步并下载卡片，再将同步 token 改成 Bob，执行同步。新账号服务端无同 ID 卡片时，旧卡片被当作新建内容推送。

**复现：**用未改动的桌面同步实现的临时副本、现有 HTTP 测试服务和合成卡片验证：Bob 的服务端命名空间出现 `Alice private fixture`。另以存储级测试切换 `org-a/alice → org-b/bob`，也得到一条待推送旧卡片。这里证明的是客户端错误跨域传播，并非服务器允许伪造另一账号。

**原因：**同步游标/冲突状态按 server、identity、project 隔离，但卡片正文仍共用本机 workspace 的 `library.json`。新 scope 得到空基线，`prepare` 遍历原有全部卡片并以 `baseSeq=0` 推送。`full_pull` 对新 scope 也没有来源隔离。

证据：`platform/desktop/src/dev_memory.rs:521–529`；`memory_sync/storage.rs:243–280,302,375–401`；`memory_sync.rs:171–199`；`memory_sync/runner.rs:159–177`。

**修复方向：**卡片正文、来源和同步基线采用一致的作用域。切换账号、组织或服务器时默认隔离；跨 scope 导入要显式选择并保留来源和授权。补“下载 A → 切 B → 自动同步”“切组织”“切服务器”“退出再登录”回归。不能只清游标。

### D2 · P1：并发首次写入同一卡片，冲突检测被 UPSERT 绕过

**触发：**两设备均以 `baseSeq=0` 提交此前不存在的同 ID 卡片，内容不同。

**复现：**在隔离 PostgreSQL 16.16 中执行当前源码原始 SQL：事务 A/B 的 `SELECT … FOR UPDATE` 都得到空行；A 写入 seq=1 并提交，B 随后 UPSERT 返回 seq=2；两次均进入 accepted 写入路径，最终只剩 B 的正文，没有 conflict。

证据：`platform/control-plane/projects/internal/memsync/store.go:65–102`。首次不存在时没有行可锁；`ON CONFLICT … DO UPDATE` 又没有以读取版本作为更新条件。现有 `memsync_test.go` 的内存后端用全局 mutex 串行操作，未模拟此数据库交错。

**修复方向：**将不存在时的创建和已有版本的更新都纳入原子 CAS；冲突后重新读取并判定，或在相应 scope 内串行提交。需要真实 PG 并发测试，验证两个不同内容不会同时被当作无冲突成功。仅修改 `Decide()` 无法补齐这个窗口。

### D3 · P1：序号分配顺序与提交顺序不同，增量同步漏记录

**触发：**同一同步 scope 内 A 分配 seq=1 但未提交，B 分配 seq=2 并提交；客户端拉取后游标到 2；A 再提交。

**复现：**当前 SQL 的下一次 `seq > 2` 返回空，完整扫描才能看到 seq=1。证据见 `docs/evidence/distributed-collaboration-audit-2026-11-28.json`。

证据：`memsync/store.go:45–59,87–91`。拉取使用最大可见 seq 推进游标，写入在事务内调用 `nextval`，两侧没有提交边界协调。

**实际影响：**不能称为永久丢失，客户端已有每日完整对齐机制；但常规增量无法补回，需手工完整对齐或下一次达到 24 小时条件的同步：`platform/desktop/src/memory_sync/runner.rs:11,165–171`。团队协作期间可能持续使用陈旧记忆。

**修复方向：**使用与提交协调的变更日志/游标，或按同步 scope 在事务锁内分配序号并维持提交顺序。全量对齐保留为修复机制，不能承担增量正确性。新增“先取号后迟提交”的真实 PG 回归。

### D4 · P1：远端子代理首次执行前取消，仍调用模型

**复现：**真实 DSH AgentLoop + mock LLM；在 job-control 注册阶段取消，最终仍出现 `generations=1`、`stopReason=completed`。

证据：`platform/dsh-plugins/subagent-host/src/run.ts:63–79,113–123` 在 Agent 创建后调用 idle cancel，随后无条件 `followup`；`platform/dsh-plugins/job-control/src/executor.ts:105–110` 已确认取消命令。现有 DSH idle cancel 不阻止未来 followup。

**修复方向：**取消意图贯穿创建、启动 guard 和首轮入队，入队前再次检查并生成 aborted 回执；不修改上游 Agent。补创建期和 guard 等待期取消测试。

### D5 · P1：节点永久消失后，父会话可能无限等待

Scheduler 可以把失联任务变为 FAILED/死信，但远端 provider 的结果 Promise 只等 callback/持久化回执正文。没有同 nodeId 后继进程时，启动恢复产生 `HOST_PROCESS_LOST` 的路径也不会运行。

**复现：**真实 RemoteSubagentProvider + Scheduler HTTP fixture；恢复无正文回执的运行后，dispose 得到 FAILED，结果仍未 settle，pending 保留 1 项。

证据：`platform/dsh-plugins/subagent-remote/src/provider.ts:219–245`、`platform/control-plane/scheduler/internal/server/stall.go:314–321`、`platform/dsh-plugins/subagent-host/src/durable-start-guard.ts:206`。

**修复方向：**以 task/attempt/node 身份对账调度器终态与持久回执，明确失联、取消、失效 attempt 的一次性结算；恢复不能盲目重放。真实验收要包含永久撤除节点，而不只是同身份重启。

### D6 · P2：通用远端子代理原样使用父机绝对目录

证据：`platform/dsh-plugins/subagent-remote/src/provider.ts:269–281`、`client.ts:40`、`platform/dsh-plugins/subagent-host/src/run.ts:88–99`、`platform/shared/seam-contracts/subagent-host.ts:42`。通用契约没有项目/仓库 revision/工作区映射，放置请求的 `requires` 为空。

macOS `/Users/...` 通常不能直接作为 Linux 服务器项目；同名目录存在也不能证明仓库或提交相同。需按稳定 Project ID、仓库身份、base commit 解析授权工作区，并检查节点能力。

**范围限定：**受管任务路径已经有 project binding、私有仓库快照和受控工具：`subagent-host/src/governed-run.ts:19–38`。应复用这些能力，不能将通用路径问题泛化为“所有远端执行均无隔离”。本项为代码证实的契约缺口，未在真实异构远端执行。

### D7 · P2：SSH 安装/回滚会错误报告成功；回滚重试不幂等

本机临时目录中直接执行未改动的安装脚本，得到：

- 缺少 `bin/lumo-node` 的旧格式包仍返回 `result=installed`、退出 0。新格式正常打包不一定触发，但当前兼容分支允许此状态。
- 回滚目标健康检查失败，仍返回 `result=rolled-back`、退出 0。
- 连续执行两次 rollback，current 从 new 到 old，再回 new。宿主对 SSH 255 最多重试三次，若第一次实际成功但回包丢失，重试存在反向切回风险；本轮未模拟真实 SSH 丢包。

证据：`platform/tools/remote/lumo-remote.sh:150–167,208–217,283–294`；`platform/dsh-plugins/lumo-ui/src/remote-hosts-api.ts:254–264`。安装后 probe 主要看版本标记，不能纠正上述错误成功。

另：`lumo-node.sh:22–28` 与 `remote-ssh.ts:26–30` 的就绪判断接受 404 等响应，未核对 Lumo 身份与服务依赖。

**修复方向：**入口缺失和健康失败必须失败；回滚固定目标 release 与 operation ID；探活验证服务身份、版本和执行能力，保留可诊断错误。

## 3. 需要补齐的产品与架构能力

这些是达到本轮用户目标的开发工作，不应混成上节代码缺陷。

### 3.1 正式服务器连接和统一身份（大）

桌面应有可选择的“个人本机/组织服务器”工作上下文。登录、续期、退出、服务器身份、realm、个人账号、设备登记、同步状态分别有明确状态和权限。保持服务端验证身份，不把控制面服务令牌发给桌面，也不把本机 userId 直接视为组织用户。

连接完成后从服务器查询实际可访问的组织/部门、项目、角色、Agent 和知识空间。区分“网络可达、账号有效、项目可访问、运行器可用、内容已同步”；仅 WebSocket 或 SSH 在线不能代表全部就绪。

### 3.2 稳定项目绑定和角色/Agent 映射（大）

建议新增绑定：`serverId + realm + projectId ↔ local workspace/repository + base revision`。路径只是设备上的定位信息；同名文件夹、相同配对码或相同角色名称都不能替代权威身份。

区分三类角色：组织权限角色、项目成员职责、Bot 执行职责。Bot prompt 不授予权限。复用服务器 worker/Agent preset，显式记录 owner、可用项目、版本、允许工具/模型/知识空间、预算和审批策略。本机 CLI 作为执行适配器报告版本、登录和工作区能力。

`desktop-agent` 缺省任务 socket 为空并拒绝执行（`main.go:1050–1057`），现有 artifact-runtime socket 提供的是制品生命周期 HTTP 接口，不能直接当成 `execute_task` JSON 协议运行器。应提供与项目内 CLI/ACP 管控衔接的受管执行适配器和健康检查，保留本机授权。

### 3.3 连续任务流、协同产出和审核（大）

统一 task/run/attempt、workflow step、Agent/角色、executor node、project 和 artifact 身份，执行前固化角色、Skill、规则、附件、仓库 revision 与授权快照；执行时持续报告工具进度、审批、取消和预算。节点迁移前检查目的节点是否有对应工具与数据。

复用现有受管任务、任务产物、受控仓库审核与本机 Git 验证。产物记录来源任务、作者 Agent、执行节点、模型/工具版本、输入版本、检查结果与审核状态；远端代码以受控 patch/commit 交回，校验基线后显式合并。

当前对话到远端任务的关联只存浏览器草稿、最多 50 条（`chat-remote-execution.tsx:48–52,116–118`）；换设备不能从该关联恢复完整工作流。应将关联写入服务端，浏览器仅缓存视图。任务本身已在服务器，不能把这一点误写成“任务没有持久化”。

### 3.4 分层记忆和知识复用（大）

| 层级 | 权威归属 | 使用与写入条件 |
|---|---|---|
| 个人记忆 | 已验证个人主体 | 默认本人；分享产生明确授权和新来源记录 |
| 项目记忆 | 项目 | 按项目成员、Agent 委派与知识空间权限读取；发布有来源/审核 |
| 组织知识/规范 | 组织/realm | 受组织角色与项目授权约束，跨 realm 不自动传播 |
| Agent 工作记忆 | 指定任务/运行 | 保存计划、交接与上下文；按任务生命周期和保留策略管理 |

现有私有 memsync 应保留个人隔离；共享内容接入现有知识空间/权限与受管内容能力，不能简单移除 user_id 过滤。桌宠已有选择记忆交接入口（`platform/desktop/src/pet.rs:1147–1156`），但与本机工作台多 Bot/服务器委派仍需统一授权、引用和同步协议。

为记忆加入来源 task/run/artifact、作者、scope、版本、可见性、有效期、撤回/取代关系与证据。Agent 输出先成为候选，审核后的事实再进入项目记忆；任务过程记录和稳定知识分开管理。通过现有 seam/MCP 共享工具让获授权的 Claude/Codex/Trae 等使用同一知识入口，每次检索重新校验权限，撤权后停止读取。

跨端同步需覆盖断线队列、CAS、删除、账号/组织切换、撤权、服务端恢复及审计；UI 显示使用了哪些记忆及其来源、版本。不能把“文件已同步”直接显示为“所有 Agent 已共享记忆”。

### 3.5 正式部署交付与界面（中）

服务端安装包已有打包器，但当前 release job 仅选取 dmg/exe/release.json，没有自动发布远端 tar 包和 SHA256SUMS：`.github/workflows/release.yml:396–405`、`platform/tools/remote/README.md:23–24`。在线安装默认指向 release 目录（`remote-bundle.ts:24–33`），所以需要人工发布或自定义来源。本轮没有查询远端 release 资产，结论限定为仓库发布流程缺失。

SSH 安装服务入口本身不部署正式集群中间件。应提供“连接已有正式服务器”和“部署/管理服务器”两个有清晰能力说明的流程，并完成服务端包发布、版本协商与连接诊断。

界面主入口围绕服务器上下文、个人/组织、项目、协作会话排列；右侧显示当前流程参与者、执行位置、产物、审批与相关记忆。技术配置放在连接/管理详情，普通任务流沿用原生 `/`、`@`、附件与紧凑输入框。

补齐远程项目查询的分页/搜索：当前只取最近 100 个项目（`chat-remote-api.ts:42`），旧项目可能无法选择。

## 4. 建议的目标链路与开发顺序

```mermaid
flowchart LR
  A[桌面登录正式服务器] --> B[服务器验证个人与组织身份]
  B --> C[选择授权项目并绑定本地仓库]
  C --> D[分配角色与 Agent / Bot]
  D --> E[统一任务流程与授权上下文]
  E --> F[本机 CLI 执行]
  E --> G[集群节点执行]
  F --> H[版本化产物与检查证据]
  G --> H
  H --> I[审核与显式发布或合并]
  I --> J[个人或项目记忆]
  J --> E
```

1. **先修正确性（D1–D5）**：记忆正文作用域、并发 CAS、提交有序游标、首轮取消、节点永久丢失收敛。工作量中到大；必须包含持久层和故障交错测试。
2. **完成最小正式协作链**：一台桌面登录一个正式 realm，绑定一个服务器项目，选择一个已授权 Agent，通过项目内管控 CLI 执行，产出上传、审核、回收。身份/绑定/执行贯通，工作量大。
3. **扩展多 Bot 和共享记忆**：本机与服务器两个执行位置、跨工具接力、统一审批、产物血缘、项目记忆检索和发布。继承现有能力而不新建一套审批和任务系统，工作量大。
4. **扩大运维与规模验收**：修 D6/D7，补发布、分页、诊断，执行断网/换主/撤权/重启/升级回滚矩阵。工作量中到大，正式环境验证单列。

## 5. 验收条件

| 场景 | 完成判据 |
|---|---|
| 同人两设备 | 同一服务器项目可见，路径可以不同，任务/产物一致；个人记忆无重复与丢失 |
| 两人同项目 | 按项目权限共同参与；个人记忆不会因为同项目被共享；项目记忆能按授权复用 |
| 切账号/组织/服务器 | 缓存、卡片正文、待上传、审批和事件订阅全部按 scope 隔离 |
| 本机 + 集群 + 多工具 | 同一流程跨执行位置与工具，输入快照可核对，独立审核与结果归档完整 |
| 取消与永久撤机 | 创建期取消不调用模型；已运行任务的取消有明确回执；失联后父流程可终结 |
| 断网、重复提交、换主 | 无盲目重放、无重复外部副作用，未知提交结果可查询，旧 attempt 不覆盖新结果 |
| 撤权与退出 | 不再获取项目任务、产物与记忆；已缓存数据按保留策略处理，不能只隐藏菜单 |
| 并发与恢复 | 真 PG 覆盖同 ID 首建、版本冲突、迟提交、删除、分页及备份恢复 |
| 产出到记忆 | 能从记忆追到审核、产物、run、执行者和输入版本，支持纠正与撤回 |

## 6. 本轮证据与验证边界

- 现有回归 **123 项通过**：UI/远程/记忆代理 5 文件 38 项；runtime 5 文件 38 项；Rust memory_sync 41 项；安装脚本静态契约 6 项。并非全平台回归。
- 新增诊断在临时目录运行：账号切换的存储/真实本机 HTTP fixture；真实 DSH AgentLoop + mock LLM 的取消窗口；真实 provider + mock Scheduler 的丢回执；未改安装脚本的缺入口/健康失败/重复回滚。
- PostgreSQL 验证使用源码提取的 SQL 与真实 PostgreSQL 16.16、两个独立事务；不是完整 Go 服务 HTTP 验收。无宿主端口、无真实数据，容器已停止并删除。
- Rust/运行时的回环 HTTP 测试最初受沙箱监听限制，获准后重跑通过。Go 可执行文件未在环境中找到；未声称 Go 测试通过。
- [结构化证据](./evidence/distributed-collaboration-audit-2026-11-28.json)保存复现结果及测试边界。
- 历史上已有 Docker 多调度器换主、跨集群重派与 Compact 冷启动验证，见 `implementation-status.md` 的 2026-11-18 条目；不能说“分布式从未测试”。
- 本轮未连接用户正式分布式服务器，未完成真实多账号/组织登录、真实跨机 CLI/模型接力、生产证书/撤权、网络分区验收。上述验收矩阵仍是交付门槛。
- 上游只读检查通过：`git -C deepseek-harness status --porcelain -uno` 无输出，`describe --tags --dirty` 为 `dsh-v0.2.3-alpha.2`，无 dirty。业务源码未修改。

## 7. 后续修复验证：记忆一致性与协作记录（2026-11-29）

以上是 2026-11-28 审计时的发现与证据，保留原始失败条件。本节记录后续已经落地的修复，不将历史诊断或本机测试当作正式环境验收。

### 7.1 D2 / D3 已修复并通过真实持久层回归

`projects/internal/memsync/store.go` 的 `PG.Push` 现在显式使用 READ COMMITTED，并在读取版本和分配序号前取得 `(realm,user,workspace)` 作用域事务锁，持锁到提交/回滚。同作用域的首次创建、CAS 和增量游标因而按实际提交顺序串行；其他作用域仍可并行。

已在隔离 PostgreSQL 16.16 和 Go 1.24.8 执行生产代码的 `go test ./internal/memsync -count=1 -race -v`，全部通过且 PG 用例没有跳过。七个 PG 用例覆盖两个默认事务隔离级别下的首次创建冲突、触发器控制的迟提交与分页、跨作用域并发、真实 HTTP handler、幂等/删除/重连、等待取消和整批回滚；修复前已观察到两个首次写入都成功以及更大序号抢先提交的红灯。这里使用真实 Go 持久层，替代了审计阶段只提取 SQL 的验证范围。

上线必须先排空旧写入进程及事务，再启用遵守新锁协议的副本；升级后进行一次完整对齐，以补回旧游标可能已经跳过的记录。详见 `platform/control-plane/projects/internal/memsync/README.md`。

### 7.2 持久会话关联与受审项目记忆已实现

- 会话/角色与任务的关联写入服务端，支持幂等保存、私有/显式项目共享、游标分页；每次读取重查当前用户、任务、项目与策略，关联本身不扩大权限。
- 项目记忆保留 task/run/artifact、服务端来源摘要、证据作者与节点、候选提交者、审核者、修订、到期、撤回及取代信息。候选来源必须是最新已完成运行，发布前任务必须通过现有验收到 DONE；证据作者不能审核自己的证据。
- 候选提交支持持久 `request_key`，同主体同键的重复/并发请求返回同一记录，同键不同正文返回 409。客户端需在未知响应后沿用保存的键和正文；重试不绕过当前授权。
- 创建/发布/读取复用项目绑定、任务权限和当前 Space read/edit/publish。每次检索重新授权；来源撤回、旧 attempt、过期或权限撤销都使内容退出可读集合。替代记忆在创建与发布时重新检查旧记忆来源任务权限，发布新记录与停用旧记录在同一事务提交。
- `051_collaboration_records.sql` 与启动 DDL 一致；没有放宽个人 memsync 的用户隔离，也没有直接写入一个无法实时撤权的向量知识投影。

新增 API 先验证 404 红灯后实现。治理服务完整 `go test ./... -count=1 -race` 已在真实隔离 PG 上通过；之后补充“新任务有权限、旧任务已撤权”的替代回归，先复现 201 越权创建，再通过全部协作/项目记忆/Space 定向回归。Space 授权响应使用独立 HTTP fixture，未冒充正式 Collaborator 多服务登录测试。API 与部署条件见 `platform/control-plane/governance/internal/server/collaboration-records.md`。

### 7.3 保留的验证与能力边界

记忆正文是人或 Agent 编写的待审摘要；来源 SHA256 用于确认引用证据身份，不能自动证明摘要正确。发布检查隔离证据作者与审核者，不等同于所有候选摘要都由第二个人编写和审核。正文搜索是授权文本检索，尚未投影为向量库。

现有 `RunExecutionSnapshot` 已固化 preset 版本、运行/节点/会话与受控仓库基线，应继续作为执行权威。Skill 正文版本与附件的统一授权冻结输入尚需沿此快照契约补齐，不能仅向 IntentContract 加客户端字段便声称完成。当前 MCP 记忆工具面向已绑定工作区的 ACP 引擎；原生受管 DSH 的工具允许列表要单独接入和验收。正式服务器、多账号/多机器、真实模型链路与网络分区仍按第 5 节验收矩阵独立验证。
