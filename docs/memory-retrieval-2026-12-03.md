# 已审核项目记忆混合检索

本次实现 F14，沿用 `docs/architecture.md` §5.4 的来源与投影边界。项目记忆正文、独立审核、撤回、替代及到期状态仍由 Governance 保存；检索缓存没有发布权或读取权。

## 实际调用链

非空查询进入 `GET /lumo/api/projects/{project}/memories/search?q=...&task_id=...&limit=20`。`project_memory_query` 已改为调用该入口；空查询保留已发布列表和原游标。项目界面使用同一检索 API，候选、撤回和替代记录继续走既有管理列表。

1. BFF 以当前用户身份分页读取已发布记忆。每条记录在返回正文前检查当前用户、角色、项目成员、任务参与权、空间权限与空间实例，以及当前已验收运行、产物摘要和完整可信交付审核历史。
2. 多页扫描可能跨越撤权，每批送入 embedding 前先解析一次确切引用，剔除扫描后失效的正文，再把仍获准读取的快照送到现有知识插件。该插件复用配置中的 `EmbeddingClient`（生产为 TEI），计算真实向量余弦相似度。关键词匹配和当前任务相关性参与排序，语义服务不可用时返回 `semantic_status=unavailable`，使用关键词与任务排序；没有用关键词规则伪装语义成功。
3. 排序之后调用 `POST /v1/projects/{project}/memories/resolve`，提交 `{id,revision}` 引用。Governance 再次查当前版本、状态、权限与全部来源证据。全部逐项空间权限 RPC 完成后，再向 Collaborator 发送一次整批当前读取权限复核；Collaborator 用同一条 SQL 的语句快照核对当前项目、成员、用户、空间实例与 grant，Governance 剔除缺项或不再获准的空间。随后在专用连接上先取得组织会话锁，再开启一个 Repeatable Read 事务统一复核整批的任务权限、可信交付审核、来源摘要、空间实例和当前发布修订，（避免等待组织锁之前固定快照），并在返回前再过滤已到期项；后续候选的 RPC 期间撤回前一条记录，也不能带回旧正文。BFF 的最多 200 条排序候选分批解析只用于筛选，最终展示的最多 50 条须在同一个 resolve 请求中再解析，正文只采用这次结果；若有撤回，允许少于 limit，不用早先批次的结果补位。每个最多 25 条的 embedding 批次同样先通过整批解析，BFF 另核对内容摘要和来源身份。
4. 返回来源任务、运行、产物、审核者、源 SHA256 与记忆修订；同一主题标题下不同的已审核陈述列为冲突候选，等待授权者对照来源处理。检索不自动选定真结论，也不撤回、替代或发布任何记忆。

## 派生缓存与远端边界

新增 `knowledge_memory_vectors` 表仅保存 realm、project、memory ID、修订、内容摘要、embedding 模型标识与向量。没有标题或正文，不写普通 `knowledge_sources`、`knowledge_chunks`、图或资料库，因此普通知识检索和来源管理接口不会取得这些记忆正文。

缓存按当前获准候选即时投影，失败下次查询重建；不引入新的后台同步真相或发布状态。缓存匹配同时要求租户、项目、ID、修订、实际内容摘要和模型标识；旧修订并发写不能覆盖新修订。缺失、损坏、模型或内容变化会重新嵌入。删除全部缓存可恢复。模型权重变化时部署方必须更新配置的模型标识，避免复用旧向量空间。

Collaborator 新增仅接受服务凭据的 `POST /v1/runtime/spaces/permissions`。调用者 realm/user 只取可信身份头，项目固定在本次请求中，最多 200 个唯一空间及实例引用；同一 ID 的不同实例、重复引用与非规范 UUID 均拒绝。返回结果绑定 caller、project 和 incarnation，不缓存；缺失决策默认拒绝，身份或实例错配、未知权限、响应过大、服务错误和重定向均使 Governance 关闭本次读取。旧 Collaborator 不支持批量接口时不回退到逐项旧结果；先部署支持批量接口的 Collaborator，再启用新版 Governance。

批量 SQL 快照是这批 Space grant 的明确授权时点，不构成授权租约，也不宣称它与之后的 Governance 正文快照组成跨服务分布式原子事务。此修复封闭“后续逐项 RPC 已经撤销早先允许，最终仍沿用旧 allow”的窗口；批量授权时点之后发生的独立撤权属于下一次授权判断的事实，不能据此宣称响应交付时刻具有原子撤权保证。Governance 仍在最后的组织锁与数据库快照中重新验证整批正文、来源与本地当前权限。

远端模式沿既有 `knowledge` seam 增加 `rankMemoryCandidates`，每批最多 25 个快照，只返回 ID、修订、内容摘要和分数。SeamProxy 使用本次当前用户的签名身份，SeamHost 拒绝伪造用户、跨 realm 或扩张角色；旧无签名模式不能调用。Provider 在 embedding 前后检查当前项目成员与空间绑定。此操作没有读缓存正文或枚举其他 ID 的接口，调用者提供的候选永远不能充当最终授权。

## 返回合同与边界

- `memories`：既有记忆字段，增加 `retrieval`（关键词/语义/任务命中、各分数）和 `citation`（来源与修订）。
- `conflicts`：`memory_ids`、解释及 `needs_authorized_review`，只引用最终仍可读的结果。当前冲突候选按规范化后同标题、不同陈述生成；不宣称具备通用自然语言矛盾判定能力。
- `semantic_status`：`available` 或 `unavailable`。
- `searched_candidates`、`truncated`：扫描最多 10 个治理页、200 个已授权候选；遇到空的权限过滤页继续翻页。未扫描完时显式标记截断，不能把前 200 条视为全项目完整召回。单次最多返回 50 条。

这是有界交互检索，尚未进行大规模召回率与延迟验收。向量缓存按需产生，没有持续后台全项目预热；缓存尚未增加自动过期清理，运营可删除并重建。语义阈值和混合权重为确定性初始值，尚未用真实企业语料标定。已发布正文只在当前可读后送给现有配置的 embedding 服务，服务部署与数据处理边界沿用知识库配置。

## 验证记录

- Governance：新增候选解析回归先实测失败（接口 404），实现后覆盖正常读取、版本变化、过期、撤回、产物撤销/摘要变化、任务/项目成员撤销、空间撤权/重建、新运行、用户停用；另有空间 RPC 等待期间四种变化，以及发布后可信交付授权或审核者撤销。使用真实 PostgreSQL 和 Go race。批量 P1 修复另覆盖 resolve/list 两种路径中 13 类变化（共 26 场景），含真实 human prepare→submit→独立 review→DONE→记忆发布后撤销可信审核、任务授权版本或审核者角色；两项外部独立复现与原来失败的 BFF 101 候选测试均转绿。
- 知识 Provider：真实 PostgreSQL 生产缓存 DDL（重复初始化）、同义向量排序、准确缓存复用、版本/模型/正文变化、缓存损坏、跨用户/项目拒绝、embedding 等待期间成员撤销、缓存重建与不向普通来源写正文；embedding 模型使用可控语义夹具。
- 远端：真实本机 HTTP，SeamProxy → SeamHost 签名身份校验；BFF → 签名 HTTP → 真实 PG Provider 的排序与最终来源撤销闭环。
- 本地临时 PostgreSQL 未安装 pgvector 扩展。新记忆缓存使用标准 PG 数组，不依赖该扩展；测试单独初始化其生产 DDL及权限表，没有宣称完成整个普通知识向量 Provider 启动或现有 pgvector 检索验收。真实 TEI 模型语义质量、Milvus 部署、多机故障和企业语料尚未验收。

最终测试数量和独立复核结果由续接计划记录；本文件不把上述受控模型与本机 HTTP 夹具等同真实部署验收。

批量修复的定向验证报告：`/tmp/lumo-memory-batch-final.jsonl`（Go race，含独立 overlay），`/tmp/lumo-memory-batch-ts.json`（TypeScript/HTTP/PG，83/84 通过，唯一旧 API 请求夹具已修正并在 `/tmp/lumo-memory-batch-api.json` 15/15 复跑通过）；最终需求审查由主任务继续，未将工程回归等同真实部署验收。

组织锁等待回归补充：`/tmp/lumo-memory-lock-final.jsonl` 中真实 PG + Go race 的 60 个测试节点（54 个叶子）通过、0 失败、0 跳过，含原独立锁等待复现、原两个批量撤回复现及 5 种会话锁清理路径。会话锁绑定单个独占池连接；事务提交或回滚后才解锁，清理使用不受请求取消影响的限时上下文。取消等锁、SQL 失败、连接断开或解锁失败时，无法确认干净的连接直接脱离池并关闭，不将持锁会话返回连接池。BFF 101 候选独立复现继续通过（`/tmp/lumo-memory-lock-bff.log`）。

Space grant 累积窗口补充：旧产品路径先在真实 PostgreSQL + Go race 下复现 6 个叶子失败（同/跨空间 × resolve/list 四场景及原审两个场景），失败日志 `/tmp/lumo-memory-space-red.jsonl` 均显示撤权空间的正文被返回。接入整批复核后，`/tmp/lumo-memory-space-green.jsonl` 中 86 个测试节点、78 个叶子全部通过，0 失败、0 跳过，包含上述六个原失败场景、既有组织锁清理和批量来源撤回，以及客户端作用域/异常响应边界。Collaborator 的 `/tmp/lumo-memory-space-collaborator.jsonl` 中 8 个测试全部通过，覆盖新接口的真实 PG 授权、grant 撤销、空间重建、用户/成员/项目失效、旧 grant 隔离与服务凭据校验；原有发布/替代/来源/空间实例回归另见 `/tmp/lumo-memory-space-existing.jsonl`，13 个节点、11 个叶子全部通过且无跳过。两模块 `go vet` 通过。独立需求复核由主任务继续。

最终独立复核：需求审确认三项历史 P1 全部关闭；fresh 质量审也已批准，无确认的 P1/P2。质量审单独执行 Governance 76 个叶子、Collaborator 4 项、TypeScript/HTTP/PG 24 项，全部通过。另验证了不能确认解锁时丢弃连接，以及多读者并发读取时不会混合两个授权事务。最初 10 项 UI 因 React 版本混用失败；统一为同一 React 18.3.1 实例后，独立复跑 10/10 通过、无跳过。原失败证据保留，正式报告为 `/tmp/lumo-memory-quality-review/report.md`；此结论限本地代码与测试，不扩展为真实企业语料、多机或已部署验收。
