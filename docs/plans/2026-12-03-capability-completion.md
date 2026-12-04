# 全量功能补齐与上游兼容修复 Implementation Plan

> **For Codex:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task；本会话按 superpowers:subagent-driven-development 执行并复核。

**Goal:** 修复用户报告的 GitHub 上游覆盖层兼容失败，并推进最新差距清单剩余 18 项的实现、回归和验收。

**Architecture:** 沿用现有 Governance、ConnectorGateway、LLMGateway、FlowEngine 与平台插件；公共语义通过版本化合同贯通。上游 `deepseek-harness/` 只读；不新增另一套调度器、审批真相或凭据存储。现有严格授权、未知结果禁止盲重试、独立审核和执行围栏保持有效。

**Tech Stack:** TypeScript / React / Vitest、Go / PostgreSQL、Rust / Tauri。

---

基线：`1fb8faa`。用户授权全部功能优化，并追加 CI 修复。隔离 worktree 初始化因自动审批模型 404 未执行，用户已明确选择在原项目目录修改和测试。任务状态仅在实现、接线及验证完成后更新；外部账号、真实多机和原生桌面验收单独记录。

## 执行规则

每个任务：读取现有实现 → 写能复现缺口的行为回归并确认失败 → 实现最小完整链路 → 运行定向测试 → 需求复核 → 质量复核 → 记录实际结果。新能力必须接入现有调用路径；只有独立数据类型或无调用方的辅助函数不算完成。可逆的实现和测试持续执行，无需逐项等待确认。

## 任务与验收

| 状态 | 任务 | 实现入口 | 验收 |
|---|---|---|---|
| 本地验证及双重复核通过 | CI 上游兼容 | `platform/dsh-overrides/apply.mjs`、`__tests__/overlay.spec.ts`、`docs/dsh-compat.md` | 固定 SHA `4b399c39…` 与失败 SHA `841f76d3…` 均通过；保留未知布局拒绝、可选插件错误隔离和隔离域启动次序 |
| 本地验证及双重复核通过 | F01 可信交付 | `platform/control-plane/governance/internal/{domain,store,server}/run_review.go`、`task_results.go`；`platform/dsh-plugins/lumo-ui/src/connected-task-evidence.ts` | 人工/设备/工具 Agent 独立审核；输入/输出/授权版本绑定；旧证据、撤权、自审、重复提交拒绝或幂等 |
| 本地验证及双重复核通过 | F05/F11/F13 外部操作 | `platform/control-plane/connector-gateway/internal/{domain,gateway,owned,server}`；`platform/dsh-plugins/connector/src/tools.ts`；`platform/shared/manifests/component.schema.json` | 请求摘要与幂等键绑定、并发一次效果；类型化输入输出；unknown 核查与补偿独立授权，不重放旧回执 |
| 本地验证及双重复核通过 | F06/F17/F18 模型与费用 | `platform/control-plane/llm-gateway/internal/{store,server,domain}`；`platform/dsh-plugins/metering/src/pg-meter.ts` | Go/TS 同策略；可选严格预留与释放；允许列表和故障路由；未知用量持久待结算，不当作零消费 |
| 本地验证及双重复核通过 | F08/F09 业务流程 | `platform/control-plane/flows/internal/{domain,engine,store,server}`、`cmd/flows/main.go`；`platform/dsh-plugins/lumo-ui/src/client/flow-runs-panel.tsx` | 自动/手动统一回执；持久等待、断点恢复、条件/并行/汇聚/重试/补偿及可编辑流程草稿 |
| 本地验证及双重复核通过 | F10/F19/F20 持久协作 | `platform/dsh-plugins/agent-teams/src/{thread-runner,service,roster,model,tools}.ts`、`eval/` | 显式授权工具与逐次撤权；真实运行采集和版本证据；有来源及预算的结构化交接，不传凭据 |
| 本地验证及双重复核通过 | F12 技能生命周期 | `platform/dsh-plugins/lumo-ui/src/{skillhub,skillhub-routes,skillhub-runtime}.ts`、`src/client/cluster-panels.tsx` | 安装摘要/版本、锁定、升级预览、卸载依赖保护、失败回滚及运行时刷新 |
| 本地验证及双重复核通过 | F14 审核记忆检索 | `platform/control-plane/governance/internal/store/collaboration_records.go`；`platform/dsh-plugins/lumo-ui/src/connected-memory-tools.ts`；知识 seam | 混合检索且最终重新鉴权；撤回/过期即时失效；引用与冲突解释 |
| 本地验证及双重复核通过 | F15 待办与刷新 | `platform/dsh-plugins/lumo-ui/src/client/{asks-panel,ask-sources,workforce-progress-panel}.tsx`（sources 为 `.ts`）及对应 BFF | 指派/验收/协助聚合、已读、任务定位、事件去重、断流退避和重连补齐 |
| 本地验证及双重复核通过 | F16 原生企业登录 | `platform/desktop/src/server_workspace.rs`、原生命令及治理登录路由 | 一次性回调绑定服务器/窗口、安全持久会话、多服务器隔离、撤权与退出 |
| 本地验证及双重复核通过 | F21 租户身份 | `platform/control-plane/governance/internal/{auth,store,server}/oidc.go` 及企业目录 | realm 独立身份源、目录/组角色同步及撤权 |
| 本地验证及双重复核通过 | F22 临时协作授权 | `platform/control-plane/governance/internal/{store,server}/task_collaboration.go` | 临时协作到期和动作权限，每次执行复核 |
| 本地验证及双重复核通过 | 追加：资料正文在线编辑 | 资料库入口、知识 Provider、Word/工作表/Markdown/HTML 编辑组件 | 实际文件加载、编辑、保存、下载与重新打开；版本冲突、权限、格式保留及失败恢复 |

## 验证命令

- 覆盖层：`node platform/dsh-overrides/check-compatibility.mjs <对应上游 checkout>`；`cd platform && node node_modules/vitest/vitest.mjs run dsh-overrides/__tests__ --maxWorkers=2`。
- TypeScript：`cd platform && node node_modules/vitest/vitest.mjs run <变更模块> --maxWorkers=2`，随后全平台与客户端类型检查、插件构建和 `guard`。
- Go：每个受影响模块使用满足 go.mod 的 Go 执行 `go test ./...`、`go vet ./...`；需要 PG 的测试使用任务隔离数据库并明确报告未运行项。
- Desktop：相关 Rust 单元测试和格式/编译检查；真实 IdP/OS 操作只有取得可用验收环境后才标通过。
- 收尾：`git diff --check`；`git -C deepseek-harness status --porcelain -uno` 无输出；每个未验收项保留具体缺口，不能用旧报告代替当前结果。

## 结果记录

2026-12-03 续接原聊天；本次可写目录为原项目目录，保留已有未提交修改继续实现。

- CI：固定 SHA 与 `841f76d3…` 精确源码归档分别完成 8 文件 / 71 项测试，需求和质量复核均通过。详见 `docs/dsh-compat.md`；完整 GitHub CI、桌面打包仍未重跑。
- F15：新增服务端授权待办投影、筛选后分页及完整计数、跨设备持久已读与修订冲突；BFF 和 UI 已接通。真实 PG 接口验证通过；Governance 全模块 race 516 项测试/子测试通过，0 测试跳过（3 无测试文件包）。UI 1291 项通过：1257 项普通沙箱通过，34 项本机通信测试解除端口限制后补跑通过。迟到 GET 与旧修订 PUT 覆盖新已读的竞争均已修复；SSE 稳定事件 ID 已接通。独立需求与质量复核通过，四列修订主键迁移已验证。详见 `docs/personal-inbox-delivery-2026-12-03.md`。
- 验证环境：Node 22.22.2、Go 1.25.5、临时 PostgreSQL 16.4，仅监听本机 55473。原始测试报告在 `/tmp/lumo-continuation-20261203/`；临时报告不替代仓库内交付记录。
- 其余项目仍按表列状态推进，不把局部回归等同全量功能完成。

- F01：治理可信契约、设备前置绑定、人工交付与独立效果核查界面已接通；Agent工具账本真实入口在验证。
- F05/F11/F13：owned核查、提供方查询和新审批补偿已接线，服务端原子消费与组件运行时合同继续复核。
- F06/F17/F18：服务与模型管理界面已实现。独立需求复核发现预派发预留回收、结构化能力筛选、fallback撤权三个行为缺陷，以及父子共享预算、价格/延迟策略两项范围缺口，正在修复，未批准。
- F08/F09：人工等待/恢复、自动回执及编排服务已通过定向真实PG验证；管理编辑器与恢复控件接线中。

- 续接复核：F05/F11/F13认证头覆盖供应商幂等头已修复，独立红测转绿；需求复核通过。F06/F17/F18三项行为缺陷与共享预算/策略两项缺口已关闭，独立Go12项真实PG/race、TS41项通过，进入质量复核。
- F01需求复核发现设备失败重试门禁及历史核查证据撤回后父完成/记忆发布两处P1，已复现修复中。F08/F09回执严格性、审批到期及补偿调查等待三项缺陷修复中；模板/自然语言生成草稿API与UI已接，待完整复核。
- 父集成：UI/user-auth 1528项通过；34项opt-in HTTP/跨节点认证补跑全部通过；文档解析22项通过，2项依赖不可用跳过。流程配置差异比较、中断交付UI和通用恢复界面均增加行为回归。全平台与UI TypeScript通过。

- 最新续接：Connector 独立质量复核批准（供应商幂等头冲突红测修复）；Flow 三项恢复缺陷和模板/生成链通过独立需求复验（PG race 12组、UI/BFF 30项），质量复核中。
- F01 两项原P1通过独立复验，但质量审查发现预算授权持久撤销失败会丢失已完成结果，继续修复，尚未质量批准。预算质量审查确认缺费率时已知token未扣减和meteringScope重载丢失远程预算授权两个P1，继续修复。
- BFF路由抽取后9文件54项、全平台与UI类型检查通过；两项清单生成检查通过；未调整guard baseline。F12内容版本与事务模块已接真实持久角色/专家依赖检查和版本管理界面，正在集成验证。

- 本轮复验：F01 撤权清理失败先持久化完整结果，跨重启只重试清理和同一结果投递，独立 Agent 回归及 49 项撤权测试、21 项真实 PG 恢复测试通过；质量批准。F06/F17/F18 两个质量 P1 与撤权重试生命周期均通过独立复验，质量批准。F08/F09 旧运行账本版本门禁及非法编辑器输入通过独立 PG/race、UI 复验，质量批准。
- F12 已通过独立需求复核（40 项回归及真实持久依赖→HTTP→公共技能注册表验证），进入独立质量审查。持久协作、记忆检索和身份授权相关能力继续推进。
- F12 质量复验批准：双进程恢复共享操作锁、唯一进程声明及原子租约发布消除恢复误删；模型专用技能和旧锁均保护实际持久依赖。5 个独立进程/强制终止恢复场景、HTTP 409 依赖保护及仓库 22 项回归通过。外部 SkillHub、企业 IdP、付费模型、多机和原生 OS 验收仍单独记录，不视作本地验证完成。

- 工具追加问题：Claude 安装超时/查询恢复与两处模型入口隔离已修复并通过独立复验。WorkBuddy 加入 lite bundle 所需的服务启动参数，真实生产宿主已能创建会话并读取原生模型目录；Cursor 从内置目录移除，Grok Build 保留且补齐官方安装路径检测。7 个真实工具入口完成握手测试，认证/模型目录限制逐项记录在 `docs/cli-engine-acceptance-2026-12-03.md`。ACP 336 项及界面定向 52 项通过（有重叠）；未部署。
- F16/F21 独立需求审通过：修复 native 登录与刷新落地到根路径导致隔离宿主 403 的 P1，统一同源 `/auth/native/landing` 由服务器按装配选择首页；两种装配实际 HTTP 复验通过，质量审进行中。
- F22 已修复 401/403 和身份变化后的旧权限界面残留，以及部门经理祖先任务权限在列表分页中的遗漏；独立 UI 2 项、仓库 UI 9 项、真实 PG/race 7 顶层及 4 撤权子场景通过，原需求审复验中。
- F14 原批量最终授权与等待组织锁的快照时序两项 P1 已修复；新发现 Space 授权跨候选累积窗口，继续独立复现与修复，尚未批准。F19 后端已完成本地回归，管理 BFF/UI 继续接线，持久协作整体尚未收尾。
- F16/F21 fresh 质量审批准：独立真实 PG/race 16 叶子测试通过，新增同 ETag 并发原子投影、最后管理员拒绝的全事务回滚、错误 origin/window/realm/config 不消耗合法刷新凭据等回归；UI/BFF 23 项与 Rust 4 项通过，3 项 opt-in HTTP 本轮未启用（此前需求审实际 HTTP 已验）。真实企业 IdP、系统 keyring 和多窗口 WebView 验收仍未执行。
- F22 fresh 质量审批准：真实 PG/race 14 个顶层测试与 11 个子场景通过，UI 9 项通过；独立覆盖并发 revision 替换及审计一致性、等待组织锁期间撤销管理员、继承审核权限仍禁止责任人自审。
- 续接验证：ACP 工具模块再次通过 33 个文件、336 项回归，1 项真实模型测试未启用。文档依赖安装曾引入 React 19，与上游 React 18 冲突；已恢复测试运行器，正在修正依赖解析，界面验证尚未恢复。额外 CLI 下载/握手因权限自动审批超时未启动，不计为通过或工具失败。
- F10/F19/F20 独立需求审新增两个已复现 P1：评测收尾时在途授权检查迟到撤权却仍标完成，以及结构化交接遗漏 JSON 引号形式的常见凭据；另有启动明确拒绝后表单锁死的 P2。修复必须同时保留丢失响应后的请求 ID，避免目录变化后重试导致重复付费；尚未批准。
- F14 独立需求复验与 fresh 质量审均批准。质量审实际证据为 Governance 76 个叶子、Collaborator 4 项、TypeScript/真实 HTTP/PG 24 项以及依赖恢复后独立复跑的 UI 10 项，均通过且无跳过。UI、编辑器与上游现共用 React/react-dom 18.3.1；工具安装和模型选择界面另有 17 项回归通过。完整质量审报告在 `/tmp/lumo-memory-quality-review/report.md`。
- F20 需求审还复现交接来源撤回或 TTL 到期后结果仍标为完成的问题；目前 F10/F19/F20 共 3 项 P1、1 项 P2 待关闭。
- F10/F19/F20 最终需求复验与 fresh 质量审已批准。原授权收尾、JSON 凭据、来源失效与历史回执问题已关闭；质量审进一步修复 journal 暂时失败时产物无法恢复，以及失败/取消/部分结算试验漏计费用与成功率的问题。最终独立复验 11/11、仓库定向 35/35 通过，保留先前真实 PG/race 证据；邮箱备份在最终接纳时仍校验身份、来源与 TTL。报告 `/tmp/lumo-thread-quality-review/report.md`。外部模型质量收益和真实多机尚未验收。
- 新增 CLI 实测及工具收尾：19 个内置入口均完成生产宿主握手，认证需求与原生目录逐项记录；旧、新 Codex ACP 与 Muse 均已测试。旧适配器关闭后留下子进程的问题已通过 POSIX 进程组清理修复，真实旧适配器关闭自然退出；Windows taskkill 失败回退已通过模拟验证。追加需求复验与 fresh 质量审均批准。当时文档编辑仍为主要未完成实现，后续收尾见下一条。
- 2026-12-04 文档编辑收尾：在 2026-12-03 需求审和四格式真实文件往返证据基础上，fresh 独立质量审批准。Excel 共享／数组公式与内联扩展问题已复验关闭；本轮修复现代线程批注及作者元数据被 ExcelJS 静默丢失的问题，以关系类型、内容类型和 XML 命名空间识别任意合法 part 路径并明确拒绝。独立客户端/API 等 10 套件 52 项、最终格式回归 4 套件 24 项通过（覆盖重叠，不相加），两份原始批注复现均转绿。资料编辑状态更新为本地验证及双重复核通过；分日期证据见 [资料正文在线编辑验收](../library-document-editing-2026-12-03.md)，本轮全量自动化结果及未执行范围统一见 [2026-12-04 自动化验证报告](../review-evidence/2026-12-04-automated-validation.md)。真实外部依赖和原生 OS 验收仍按实际执行情况单独记录。

- 2026-12-04 全量自动化收尾：TypeScript 494 文件 / 4,331 项、Go 18 模块 / 2,520 叶子测试（race）、Rust 113 项、Python 39 项、Node 119 项均通过，最终执行结果无失败或跳过。真实 PostgreSQL、Redis、MinIO、RocketMQ 补跑完成；三种模式只读浏览器夹具共 237 项检查通过，234 张截图，无意外提示或缺失接口。类型、构建和工程门禁通过，上游目录保持 clean。计数已独立重算，细节及远端 CI、原生 OS、外部账号等未验收范围见 [自动化验证报告](../review-evidence/2026-12-04-automated-validation.md)。

## 追加：资料正文在线编辑

用户最终明确工具和文档两项都要处理，覆盖之前对文档需求的撤回。入口沿用资料库，支持 Word（DOCX）、Excel（XLSX）、Markdown 和 HTML 富文本。现有“整理”仅改名称与位置，不能作为正文编辑交付。

1. 实现真实格式编辑器及文件加载、修改、新建、保存、下载、重开。Office 使用本地运行的成熟编辑组件，验证段落/表格/样式以及多工作表/公式/单元格样式往返；不以文本提取或 PDF 预览代替编辑。
2. 使用现有知识 Provider 和对象存储作为文件权威，服务器验证身份、资料 ACL、内容摘要、revision、大小和类型。保存必须在事务内复核权限与版本；冲突保留本地草稿，不盲目覆盖。
3. 保存生成不可变文件版本并保留可读取的历史；文件内容、来源投影、存储计费与托管对象引用保持一致。浏览器编辑草稿不进入检索，显式保存发布后才更新资料来源。使用现有来源与 outbox 机制，不引入第三方 SaaS 存储。
4. 这里编辑的是已有上传文件。架构 §5.4.7 的 Space 原生协作文档仍由 Collaborator/Yjs 管理，本任务不把文件 revision 保存冒充多人 CRDT 协作，也不替换原协作协议。
5. HTML 富文本展示、粘贴及预览进行净化；超出支持范围的格式/加密文件明确报错，不静默丢失内容。文档切换、撤权、迟到响应、保存失败和未保存离开均需行为验证。
6. 定向红→绿测试、真实文件往返、Provider PG 事务回归、UI 与 BFF 接线、类型检查、生产构建及 guard；随后独立需求审与 fresh 质量审。大型入口抽模块，不修改 guard baseline。
