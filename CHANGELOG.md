# 更新日志

本文件记录本项目所有值得注意的变更。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循[语义化版本](https://semver.org/lang/zh-CN/)。

## [未发布]

## [2.3.0] - 待发布

- **自主协作**　项目流程支持多仓任务拆解、按依赖并行实施和一次跨成员求助。评审成员与实施成员分离，系统提示同仓同路径改动并保留真实 Git 冲突现场。
- **验收与返工**　支持逐条绑定同仓验收命令、定向重做和可选的自动返工。保留已核验的独立任务和旧轮次证据，重跑受影响的下游以及整套验收和评审。合入仍需手动确认。
- **长任务恢复**　重启后可从未完成任务继续。复用提交前检查工作区、项目规范和参考资料。新增返工次数、运行时间和 Token 预算，可查看成员用量和下载交付报告。
- **修复**　拒绝有重复 JSON 字段或自相矛盾的评审结论，修复重命名文件漏报、旧工作区误用和规划中断后无法继续编辑草稿的问题。

## [2.2.0] - 待发布

- **智能调度**　新建对话、独立会话、群组和 Agent 通讯录支持智能均衡、质量优先、速度优先和成本优先。系统结合工具能力、成员职责、已上报的历史数据和账号额度推荐方案，用户确认后应用。GPU 需求可匹配授权沙箱。
- **模型路由**　模型网关与原生适配器新增均衡与质量策略，价格排序按请求的输入输出比例估算。修复账号冷却时产生未派发的待核对记录等问题。升级所有网关副本后再启用新增策略。
- **用量与费用**　增加 Agent 维度和费用排行，项目交付报告可逐项核对任务、运行与执行者的用量归属。群组显示工具上报的单步费用与用量，缺失数据单独标明。
- **群组历史**　修复重排成员后旧回合无法保存，以及切换模型时改用提示未持久化的问题。
- **工作台**　修复切换自动化绑定时输入内容被延迟重置、文档预览受新版 PyMuPDF 导入提示影响的问题。

## [2.1.0] - 待发布

- **升级前检查**　修复备份校验器拒绝 `runtime-images.txt` 的问题，兼容早期不含镜像清单的 v1 备份。保留原始备份并使用本版校验器重新核对。
- **共享连接器**　新增独立校验。保存新清单或更新现有清单后均为停用状态，管理员核对版本后显式启用。修改已启用的清单会中断后续调用，请先安排变更窗口。先升级所有连接器网关，再升级工作台和自动化客户端。
- **沙箱管理**　可按模板查看、恢复和经确认删除项目快照。工作台显示空闲回收倒计时、快照临期提示及剩余配额。为模板配置小时单价后，可按常驻实例的占用时长估算费用。管理员和使用者均开启后，空闲回收前可尝试保存项目文件。
- **交接与隐私**　跨电脑交接可填写结构化摘要、选择早期消息并检查常见敏感内容。管理员可设置已结束交接的正文保留天数，默认不清理。
- **远程任务**　修复最终回执尚未写入磁盘就显示已完成的问题。设备重新注册时清除旧证书和执行器状态。

- **跨电脑协作**　同一组织域的已激活电脑可双向收发任务和转接可见对话文本，支持预览、离线投递、接收、拒绝、撤回和回传结果。详见[交接流程](./docs/guide/machine-handoffs.md)。

- **对话沙箱**　新增交互式浏览器、多文件项目开发、GPU 计算和 Kubernetes 原生调度。可在对话中按上下文推荐资源池与模板，确认后执行。项目与 GPU 工作区支持快照和跨节点恢复。集群默认限制管理员与显式授权用户，本机可逐池设置免角色检查。

- **执行环境**　提供脚本执行、静态检查、SQLite 和 WebAssembly 等[七种模板](./platform/deploy/sandbox-profiles.example.json)，可选 runc、gVisor 和 Kata 运行时。按角色、组织域和项目限制动作、网络与文件权限，支持临时运行、常驻复用、暂停恢复、预热和自动回收。详见[部署与性能测量](./docs/guide/cluster-sandboxes.md)。

- **对话运维与审计**　原生对话和支持共享工具的 ACP 会话可按上下文匹配平台、实例和操作。变更请求在对话中弹出一次性确认，读取、配置、审批、执行和拒绝等事件可在 **操作审计** 中按会话和请求编号追踪。

- **任务与运维来源**　工作台支持禅道任务创建、指派和修改，支持公司 GitLab 与 Zadig 的流水线、发布和回滚，以及 Kubernetes 和 Docker 的启停、重启与扩缩容。可分别保存多个实例，自定义地址、读取范围、执行权限和角色。写操作默认关闭，每次执行前都要二次确认。详见[配置与共享网关模板说明](./docs/guide/task-sources.md)。

- **许可**　Lumo 自有代码和文档从 MIT 改为 [MIT + No Capture（MITNC-1.1）](./LICENSE)。已发布版本及第三方组件的许可保持不变。

## [2.0.1] - 2026-12-26

本版包含 [v2.0.0 的工作台、终端和群组更新](https://github.com/Lumonote/lumo-harness/blob/v2.0.1/CHANGELOG.md#200---2026-12-26)。桌面用户升级前请保存终端任务并退出 Lumo。服务器用户请先备份，按[升级与回滚说明](https://github.com/Lumonote/lumo-harness/blob/v2.0.1/docs/release-rollback.md)执行迁移。

- **发布与回退**　回退目标选用最近提供安装包的稳定版。遇到仅有元数据的版本，仍会验证最新稳定版的数据库升级和独立还原。校验和缺失或安装包上传不完整会阻止发布。
- **PDF 预览**　沿用 DeepSeek Harness 的 PDF 状态和操作接口，兼容现有发布版和新版的页码、阅读位置与缩放处理。
- **内嵌终端**　使用工作台的按需加载组件。加载失败时可以在当前页重试，打包时检查终端模块是否随应用发布。
- **群组验收**　更新通讯录人数和工具进度的检查。运行中的工具显示摘要，点击可查看详情，失败项自动展开。
- **集群验收**　根据控制面各模块的 Go 依赖清单恢复缓存。

## [2.0.0] - 2026-12-26

本版汇总自 v1.2.3 以来的变更。Lumo 普通对话继续使用内置的 DeepSeek Harness，正式构建固定到 `dsh-v0.3.0-rc.4`。

### 本机对话与终端

- **项目和历史记录**　左侧项目列表取消分页，支持连续浏览、搜索和打开最近对话。重新打开可恢复的记录就能输入，发送消息或切换模型时再连接原引擎。恢复失败会保留历史与草稿。
- **聊天与终端**　在「对话与群组 → 新建对话」选择打开方式。终端在主内容区运行本机 CLI 或 Shell，左侧项目菜单保持可用。切换视图保留草稿和终端进程，支持多标签。聊天记录与终端输入相互独立。
- **工具与模型**　扩展可检测的工具和受支持的安装方式。修复 WorkBuddy 模型读取和模型名称重复显示。macOS 本机模式下，TRAE CLI 未登录时可按最近使用情况尝试沿用国内版或国际版桌面登录。
- **群组协作**　可保存和复用 Agent，调整角色、工具、模型与发言顺序。群组对话显示工具活动，使用量面板按工具显示可读取的账户配额和重置时间。未提供数据的工具明确标为不可用。
- **外部任务**　接入 GitHub、GitLab、Linear 和 Jira。可筛选项目及工单，把选中的任务带入对话草稿，确认后再发送。

### 项目与交付

- **项目计划**　增加甘特图、依赖图、关键路径、执行者建议、延期推演和跨项目资源比较。自动化支持调度策略、执行回执、个人收件箱与提醒。
- **任务审阅**　按项目、状态和已上报模型筛选，查看父子任务、工具调用、会话用量与文件归因。支持多仓库工作树、交付清单、版本对比和复盘导出。差异评论可标为已处理、重新打开或查看修订历史。
- **资料库**　支持从知识库取材、生成文档和演示文稿，增加在线编辑、加载重试、版本冲突提示和标签页草稿恢复。恢复前校验身份与文件版本。
- **桌面与远程执行**　统一服务器连接入口，支持桌面设备接单、运行证据查看与受权限控制的项目记忆交接。精简技能中心、通讯录和本机任务页，改善窄窗口下的布局。

### 修复与运维

- 修复退出 Lumo 后历史消息中残留「会话已关闭」提示的问题。Codex 未保存空线程时，仅在完整记录能确认从未发起过回合的情况下重建空线程，沿用原 Lumo 记录、项目和模型。
- ACP 会话恢复沿用子会话标识和执行回执，避免迟到的事件重新打开已结束的任务。
- 改进并发调度、租约失效保护、退避重试、取消与恢复审批。管理员可检查服务、存储和 Agent 队列并下载脱敏报告，开发环境可运行 `node platform/tools/doctor.mjs`。
- 桌面打包排除测试、回放快照与压力测试目录。发布流程校验版本、执行数据库升级与还原演练，核对安装包、服务端包和上版回退清单。

### 升级说明

- 桌面用户请先结束需要保留结果的终端任务，再退出旧版并安装。详见[本机对话与工具指南](https://github.com/Lumonote/lumo-harness/blob/v2.0.0/docs/guide/local-agent-workbench.md)。
- 服务器升级前备份数据库、文件和配置，按[升级与回滚说明](https://github.com/Lumonote/lumo-harness/blob/v2.0.0/docs/release-rollback.md)执行 `platform/deploy/migrate.sh`。迁移 058 将评论状态历史与原始评论、Agent 编辑事件分开保存。切换调度服务时避免新旧投递进程并行，参见[项目运行说明](https://github.com/Lumonote/lumo-harness/blob/v2.0.0/docs/project-operations-2026-12-18.md)。
- 桌面服务器连接默认限制私网地址。需要访问内网时，在服务进程的 `LUMO_PRIVATE_SERVER_ORIGINS` 中按逗号分隔配置完整 HTTPS 来源，包含非默认端口。

## [1.2.3] - 2026-11-19

改进调度器并发放置与故障接管、终端事件续传，并修复新版 DSH 兼容和桌面打包问题。
电脑操作作为可选插件处理：原生组件打包失败时跳过该插件，桌面主程序仍可完成构建。

### 新功能与改进

- **scheduler**: 不同节点的任务支持并发放置，同一任务保留去重、节点容量与任期围栏；
  合并任务和 attempt 的集群信息写入，减少放置路径的数据库往返。
- **scheduler**: follower 根据广播地址转发到有效的全局 leader；运行期事务按租约期限设置
  数据库超时，使主进程冻结后其他副本仍可接管，并改进跨集群重新派发。
- **scheduler**: deadline 排序限定在同一队列内，抢占释放的槽位为发起者预留；
  节点丢失判定改用目录缺席时间，新增默认 10 分钟、需两次直连健康探测失败的快速收割通道。
- **terminal-gateway**: 会话事件按页回放，支持用十进制字符串游标精确保存和恢复 64 位序号，
  可续传超过 50,000 条的历史；回放与实时订阅共享边界，避免交接丢事件。
- **terminal-gateway**: 心跳和业务帧可续期在线状态，慢消费者或投递失败时关闭连接以便重连；
  收到 `SIGTERM` 后停止接受新的 WebSocket 连接，并在统一期限内排空请求和订阅。

### 修复

- **usage-ledger**: 固定 RocketMQ Go SDK 到包含配置快照修复的上游提交，修复 producer
  同步配置时的并发读写，保留集群验收的 `-race` 检测。
- **desktop**: Computer Use 原生组件缺失或编译失败时，清理该插件及其配套包并记录不可用原因，
  运行时跳过加载、移除残留配置，界面提示「此版本未安装电脑操作插件，其他功能可正常使用」。
  有 helper 的签名与完整性校验继续生效，核心依赖缺失仍会阻止打包。
- **build**: 对齐新版 DSH 启动、电脑操作 provider 命名、Windows 品牌类型与子代理错误接口；
  隔离打包快照中的工作区源码引用，并修复桌面客户端打包入口。
- **ui**: 适配上游拆分后的浏览器认证模块，恢复有效签名浏览器 Cookie 的校验，
  补齐打包后认证代码的直接运行时依赖。
- **ui**: 桌宠桥接改为等工作区与会话服务进入就绪态后再安装，应用启动期间不再提示
  「读取失败」；服务未就绪时提示具体服务与状态，便于定位重启或查看日志。
  侧边导航展示全部可用面板，不再裁剪为主集合。
- **deploy**: Compact 与 Full 执行节点正确继承身份断言密钥，修正调度器广播地址、探针与监控配置；
  Compact node 和 agent 共享 10 分钟冷启动期限，并复用构建阶段的 Corepack 缓存。
- **ci**: 稳定项目打开与终端实时事件交接用例，适配新版查询、配置及工具接口；
  调度器负载和多进程压力测试通过 `scheduler_stress` 构建标签单独启用。

### 升级须知

- 数据库按部署流程应用 `047_scheduler_leader_forwarding.sql`，补齐 leader 广播地址、
  节点目击时间、抢占预留字段及查询索引。
- 调度器新旧版本混跑存在任期交接窗口。要避免该窗口，先将调度器缩至 0，再启动所有新版副本；
  此期间新任务放置不可用，已放置任务继续运行。详见
  [`platform/deploy/README.md`](platform/deploy/README.md)「调度器放置并发与升级」。
- 若发行包跳过了电脑操作插件，该包不提供电脑操作能力；其他功能可正常使用。

## [1.2.2] - 2026-11-10

桌面发行同时支持有证书和无证书打包，并修复 v1.2.1 发布验收中发现的测试竞态与诊断缺失。

### 新功能

- **release**: 新增 `auto`、`signed`、`unsigned` 三种打包模式。`auto` 按 macOS、Windows
  分别判断：没有签名输入时生成无证书包，凭据完整时签名，部分或无效配置明确失败。
  GitHub Actions 支持手动选择模式，tag 构建可通过仓库变量 `LUMO_RELEASE_SIGNING_MODE` 配置。
- **desktop**: 无证书安装器的文件名和 artifact 名带 `unsigned`，仍生成 SHA-256、下载大小、
  runtime 测量和平台/upstream 提交身份记录。macOS 保留 ad-hoc 签名且不执行 Apple 公证，
  Windows 不执行 Authenticode 签名；有证书模式保留原有签名、公证和验证流程。

### 修复

- **build**: 显式无证书模式清除继承的 Apple/CUA 签名、公证及 Keychain 配置；签名模式冲突
  在准备依赖前失败。两种模式均保留正式 tag 的完整 CI、集群验收与桌面构建门禁。
- **ci**: RocketMQ 集成测试在启动客户端前统一初始化 TLS 开关，避免与 SDK 后台连接产生数据竞态。
- **ui tests**: 项目详情测试等待概览和目录均完成加载后再同步点击当前按钮，避免目录刷新替换旧节点。
- **ci**: 平台测试报告校验失败时输出具体文件、用例名和原始错误，继续拒绝失败、跳过和不完整执行。

本地签名/打包及相关回归共 120 项通过；三平台原生安装器、正式凭据与完整集群发行验收以
GitHub Actions 实际运行结果为准。

## [1.2.1] - 2026-11-10

自 v1.1.1 起的 49 条变更（未单独发布 1.2.0，版本号直接对齐分支 `v1.2.1`）：平台侧补齐受治理的
分布式执行、管理工作流与持久恢复，桌面端加入受治理的电脑操作与原生鲸鱼伙伴，发布流水线
改为「标签与产品版本一致 + 基础 CI + 集群验收 + 桌面包」全部通过才发布。

### 版本亮点

- **受治理的分布式执行与管理工作流**：governance / scheduler / collaborator 与
  `@lumo/agent-teams` 补齐受治理分布式执行与原生模型部署；新增知识组织、项目预算与资源、
  用户目录分页、受管 Space 授权和可配置的任务角色继承；自有会话支持历史分叉与当前用户
  只读知识查询，并收紧事务期撤权与 Space 复用边界、补内容引用审计。
- **持久恢复与会话 fencing**：持久恢复与带 fencing 的会话工作流、已校验的文件评审、
  配额与质量评测、恢复验收；恢复协议 v2 携带期限，新增冻结快照克隆 Provider 与 Vault
  只读核对（**冻结快照克隆不是 PITR；新 Provider 默认不部署**）。
- **会话附件改为活跃名额制**：100 项限制改为「活跃可发送附件」，退役释放名额并保留历史与
  逻辑配额，提供状态筛选、分页、容量和历史下载；仓库交付对账与评审草稿同步落地。
- **桌面端**：受治理的电脑操作（Windows 与远程控制需本地显式同意，停止控制可靠生效）、
  原生鲸鱼伙伴与更稳的弹窗定位、桌面宠物消息与回执加固；运行时按组件记录字节/文件数/
  链接并执行绝对预算与 10% 增长限制；完整暂存 dsh-node 运行时依赖图并适配 Windows
  路径长度限制。
- **发布门禁**：正式标签必须与 `package.json`、Tauri、Chart `version`/`appVersion` 一致；
  基础 CI、集群验收、桌面包共用一次解析的 upstream SHA，全部成功后才发布。Go 活依赖测试
  接通 PG/Redis/MinIO/RocketMQ，逐包 JSONL 校验拒绝 skip、重复终态与缺包，关键模块开启 race。
- **Lumo UI**：按账户、知识、目录、导航、请求和共享 shell 拆分；加入宽窄屏、键盘焦点、
  命令菜单与读取失败恢复的 Chromium 验收；工作工具与原生「更多」菜单区分开。

> **升级须知**：在线升级需按部署流程应用迁移 `045_session_attachment_inventory.sql` 与
> `046_recovery_provider_protocol.sql`；046 为旧记录保留 v1 回执核对，未执行的旧批准不会
> 自动升级为 v2 执行。
>
> **未验收边界（勿当作已通过）**：真实模型/TEI 与业务语料的质量分数尚未产出；Mac/Windows
> 正式证书、公证及安装后的原生交互未以正式凭据验证；独立物理主机/卷、生产 HA/PITR、
> IdP/KMS 与容量演练未在生产执行；新工作流的 GitHub hosted run 与完整集群发行验收以
> 远端实际运行结果为准。详见
> [`docs/platform-development-delivery-2026-11-09.md`](docs/platform-development-delivery-2026-11-09.md)。

### 新功能（11）

- **platform**: 补齐受治理的分布式执行与原生模型部署 (`43366c7b`)
- **platform**: 补齐管理工作流与按范围的角色策略 (`62a43a72`)
- **platform**: 补齐持久恢复与带 fencing 的会话工作流 (`47427222`)
- **platform**: 新增自有会话工作流与已校验的文件评审 (`932672d9`)
- **platform**: 新增配额、质量评测与恢复验收 (`0b932dd9`)
- **desktop**: 新增原生鲸鱼伙伴与更稳的弹窗定位 (`cdf59a86`)
- **desktop**: 新增受治理的电脑操作与可靠的停止控制 (`f29f1a62`)
- **platform**: 改进管理协作与桌面宠物消息 (`d15c4850`)
- **platform**: 补齐受治理交付与桌面执行 —— Windows/远程电脑控制、会话迁移、有界文档预览与仓库评审草稿 (`972bc713`)
- **platform**: 仓库交付对账并退役会话附件 (`a0a8c202`)
- **release**: 加固发布门禁并完成平台交付 (`aa17da51`)

### 修复（33）

- **desktop**: 兼容上游移除 invariant 后的 tsdown 入口 (`ca32ffc6`)
- **desktop**: SkillHub 归档下载加同源备用地址与换源诊断 (`12390b21`)
- **desktop**: 流韧性补丁只锚 send() 骨架，不再依赖上游回调体 (`15dc6d18`)
- **desktop**: @types/react 改从 registry 取，不再 link 上游 ui-jobs 的副本 (`e01fae95`)
- **desktop**: 先出 typert 投影再编 host，修全新克隆的 remote 子路径 TS2307 (`0d818200`)
- **desktop**: 类型编译堆上限提到 8 GiB，修全新克隆的 V8 堆耗尽 (`74a884cb`)
- **desktop**: git() 给足输出缓冲区，修 copyTrackedTree 的 ENOBUFS (`280d3daf`)
- **desktop**: 修复上游 overlay 并默认打包固定版本的 Superagent (`b2743082`)
- **desktop**: 保留相互冲突的运行时依赖版本 (`d751de11`)
- **desktop**: 输出共享插件的传递运行时依赖 (`0c74a27c`)
- **desktop**: 完整暂存 dsh-node 运行时依赖图 (`f80fff52`)
- **desktop**: 在 Windows 路径长度限制内安全提升依赖 (`a3f897ec`)
- **desktop**: 瞬时 NSIS 下载失败可重试，无需重建桌面包 (`b1d999c9`)
- **desktop**: 收紧桌面伙伴体积并过滤运行时目标 (`920116fa`)
- **desktop**: 固定源码拉取可重试，并缓存完整的插件构建 (`70124438`)
- **plugins**: 隔离 Superagent 源码依赖安装 (`34057a88`)
- **plugins**: PPT 依赖限定为可移植的二进制 wheel (`6c079bc6`)
- **deploy**: 分体形态避开 api-bundle 的宿主端口并让探针派生认识 profile (`10cf1738`)
- **deploy**: 修 rocketmq 入口顺序反例 (`831ed7b5`)
- **scheduler**: 注册时间戳只在数据库采样一次 (`024a2f9a`)
- **platform**: 协调项目、员工与知识管理流程 (`67183ab6`)
- **shared**: 登记任务进度 DDL 的归属合同 (`04f4968e`)
- **ui**: 区分工作工具与原生「更多」菜单 (`bf105cdb`)
- **ci**: 共享宿主前置依赖，RocketMQ fixture 改在 dash 下运行 (`83a27f7e`)
- **ci**: 对齐平台 API 并保留已暂存的 Typert 产物 (`3653974a`)
- **ci**: 隔离技能 fixture 并推导原生 composer 草稿类型 (`a5bfefde`)
- **ci**: 用 Python 调用 Corepack 版本固定门禁 (`59094ef4`)
- **ci**: 平台测试前先构建宿主原生 flock 插件 (`9008360d`)
- **ci**: 为知识集成测试提供 pgvector (`a01182ee`)
- **ci**: 归档测试改用可移植的临时路径 (`de9011a1`)
- **ci**: 预备固定版本的技能并重试 MinIO 启动期连接重置 (`320274f8`)
- **ci**: 构建 overlay 客户端类型并校准运行时预算 (`7940db46`)
- **ci**: 浏览器验收 runner 固定为 Ubuntu 24.04 (`94a3cbf8`)

### 文档（2）

- **platform**: 记录 GitHub 平台构建验收通过 (`fc2a7399`)
- **desktop**: 桌面安装体积审计 (`7a19bec1`)

### 工程与杂项（3）

- **release**: dev 分支 push 自动出测试包 (`61ff582b`)
- **release**: arm64 桌面包改用 macos-15，macos-14 镜像已进 brownout (`09bcb2d3`)
- **observability**: 格式化 alerts-verify 的指标契约映射 (`4c00ef88`)

## [1.1.1] - 2026-10-01

自 v1.1.0 起的 2 条变更：集群协同把节点失联判定换成真实存活来源，并补齐线程重派谱系；
README 补充 AI 定制服务与联系方式。

### 版本亮点

- **节点失联判定换用真实存活来源**：新增 `heartbeat.NacosLiveness`，从 Nacos 查询
  `lumo-dsh-node`，候选节点取自活跃 `threads`——临时实例被 Nacos 摘除后仍能定位失联节点
  （原先读的 `lumo_service_heartbeats` 按设计就不承载节点，等于永远看不到失联）。
  只比较本观察者的单调时钟，**不跨主机比时间**；持续缺席 30s 判 suspect、90s 判 down，
  且**读取失败或不完整响应会重置缺席计时**（注册表故障不是节点失联的证据），
  健康但 `enabled=false` 的节点保留已有线程。collaborator 启动时挂载该观察循环，
  按库里的节点归属逐 realm 处理，复用 `FailThreadsOnNodeLoss` 的事务把 `failed`
  与协调者通知一起落库。
- **线程重派谱系落库**：`threads.replaces` 可空列 + 单后继唯一索引（同一前身只有一个直接
  后继）。服务端锁定真实前身，并校验失败状态、realm/project/task/coordinator 归属、
  新节点与新会话；并发用不同新 id 重派也只有一次成功。旧行保持终态，旧库加列幂等。
- **失联通知与部署接线补齐**：`GET /threads/node-loss-notices` 增加 `thread_id` 过滤
  （否则较新的通知会被第一页的历史通知遮住），TS 轮询改用该过滤，注册表客户端携带
  Bearer 控制面令牌；节点启动器补齐 `collaboratorUrl`、调用者、节点与工作区根
  （可用 `LUMO_THREAD_WORKSPACE_ROOT` 覆盖），Compose 与 Helm 下发
  `LUMO_COLLABORATOR_URL`。

> **未验收边界（勿当作已通过）**：真实 Nacos 与多节点故障演练尚未运行——本轮 Nacos 走的是
> 真实 HTTP 传输的**协议替身**，数据库是真实 PostgreSQL，因此**不能据此声称已通过真实集群
> 端到端验收**；`startThreadRound` 仍复用 one-shot 成员执行面，当前只在 `label` 上写线程与
> 轮次，注册表 `node_id`/`session_ref` 与实际执行节点、稳定会话的强绑定仍需补齐。
> 详见 [`docs/implementation-status.md`](docs/implementation-status.md)。

### 新功能（1）

- **cluster**: 完善节点失联判定与协同线程重派 —— Nacos 存活来源、重派谱系、按线程过滤的失联通知与部署接线 (`4ff64146`)

### 文档（1）

- **readme**: 添加 AI 定制服务广告与微信二维码 (`a8150159`)

## [1.1.0] - 2026-09-30

自 v1.0.0 起的 26 条变更：集群形态补齐最后一段，桌面端基线随 dsh 0.2 升版，
受治理执行开放连接器与受控提示引用。

### 版本亮点

- **集群形态收尾**：edge-gateway / terminal-gateway / session-control 三个控制面服务落地；
  多集群联邦调度（两段式失联判定、放置闸门、down 后任务漂移、跨集群偏好与版本前置、
  集群本地降级）；设备结果通道（`execute_task` / `task_result` / `cancel_task`，重启后无回执的
  run 上报 FAILED）与协作空间视图（员工上下游图、任务流向图）。修掉一处 P0：
  `persistTaskInbox` 与 `persistTaskReceipt` 写同一路径，`task_result` 在生产上从未被发出过。
- **多智能体协调器 fleet**：collaborator 线程域、governance 协调者域、flows 唤醒域、
  projects 决策与合并域、session-control 发布复核、heartbeat 节点失联判定，配套
  `@lumo/agent-teams` 线程注册/工具/唤醒与 lumo-ui 线程看板、会话控制面板。
- **受治理执行放开两档**：连接器按预设白名单、按执行会话执法（开跑前核对固定身份与
  可见目录）；预设 `system_prompt_ref` 只作查找键，内容取自节点上受保护的文件
  （绝对路径、非符号链接、权限收敛、≤64 KiB），执行与心跳都先校验。Helm 以只读 Secret
  挂载，Compose 透传环境变量。**该接线尚未做集成验证，参见 `docs/cluster-management.md`。**
- **控制面单镜像 + 会话单 owner**：12 份逐服务 Dockerfile 合并为一份装 12 个二进制的镜像，
  入口归部署形态（缺 command 即刻报错）；`006_session_control_single_owner.sql` 收敛插件时代
  遗留的异构同名表，含幽灵状态 `stopping` → `stopped`。
- **集群控制面收敛为 platform-cluster 单实例**：不再起第二组 scheduler/collaborator
  （8184/8182 不再监听），api-bundle 补健康检查与网络别名，dsh-node 等其健康；
  端口门禁与集群探针随拓扑更新。
- **桌面端**：插件基线随 dsh 0.2 升版（dshmarket 1.66.6、modlens 3.26.5、dsh-context 0.60.0、
  cost-meter 1.7.45、dream-skin 9.29.0）；客户端插件改为按 Loader 最终激活状态隔离失败，
  一个社区插件不再把整块工作台拖停摆；构建期校验 dsh 声明依赖并刷新 Host/Client 类型产物。
- **Lumo UI**：平台团队服务改名 `lumoAgentTeams`，与 DSH 原生 `ctx.agentTeams` 并存；
  开放设计与 PPT 创作页共用工具栏与主题控件；样例画廊图片失败可重试，OpenDesign 改用公开
  图片源；会话契约改用上游投影类型。

### 新功能（10）

- **cluster**: 集群模式剩余功能收尾 —— 三个控制面服务、多集群调度、设备结果通道、协作空间视图与镜像构建修复 (`46726949`)
- **cluster**: 多智能体协调器 fleet —— 线程/协调/唤醒/决策/发布与节点失联 (`b407127d`)
- **control-plane**: 控制面合并单镜像、会话单 owner 收敛，并补三条 CI 门禁 (`0459d5d4`)
- **agent-teams**: 平台团队服务改用 lumoAgentTeams，与原生团队并存 (`6488eea1`)
- **subagent-host**: 受治理执行放开连接器作用域与受保护的系统提示引用 (`e3bf7ca3`)
- **deploy**: 集群控制面收敛为 platform-cluster 单实例并补齐探针 (`1ad7c494`)
- **lumo-ui**: 开放设计与 PPT 创作页共用工具栏与主题控件 (`eac65948`)
- **platform**: 部署合并、运维、协作与登录体验改进 (`64030dc9`)
- **兼容与样式**: 优化升级最新版本兼容 (`55efa2c8`)、更多模块样式优化 (`ca99ac6f`)

### 修复（11）

- **deploy**: minio 换源、两处解析门禁 fail-open、rocketmq topic 预建并入容器 (`c9b96b56`)
- **dsh-overrides**: 客户端插件按最终激活状态隔离失败 (`54f66224`)
- **dsh-overrides**: 模型目录补丁适配 groups 形状并补 typert 新鲜度探针 (`f77ddef6`)
- **desktop**: 构建期校验 dsh 声明依赖并刷新 Host/Client 类型产物 (`db87973d`)
- **lumo-ui**: 样例画廊图片失败可重试，OpenDesign 改用公开图片源 (`8bf429b4`)
- **lumo-ui**: 资料库参数校验与文件访问能力登记 (`a00dcea4`)
- **lumo-ui**: 任务运行 ID 支持 attempt 段并校验解码值 (`c38ca2a8`)
- **job-control**: 适配当前 DSH Job registry 的会话作用域 API (`a66c431d`)
- **control**: 唤醒消息改用宿主 ContextFormed 来源 (`4e263095`)
- **shared**: DDL 收敛用例支持 DO 块并纳入 session-control (`c457266c`)
- **llm-gateway**: 禁用汇聚的负例改判排队与成批计数 (`23fde1d7`)

### 重构（1）

- **lumo-ui**: 客户端会话契约改用上游投影，隔离编译与测试依赖 (`20179098`)

### 测试（3）

- **subagent-remote**: 用例迁移到 workflow-ptc 引擎 (`30732add`)
- **user-auth**: 对齐登录页文案与主题断言 (`43f956a3`)
- **lumo-ui**: 对齐工作工具导航与用例超时 (`d5d79281`)

### 工程与杂项（1）

- **plugins**: 桌面基线插件升版到与 dsh 0.2 兼容的版本 (`9c685ef8`)

## [1.0.0] - 2026-09-13

首个正式版本，收录 2026-08-23 起的全部 204 条变更。

### 版本亮点

- **分布式调度底座**：PostgreSQL fencing 租约选主（acquire/release、过期接管、并发抢占恰一胜）、
  放置事务与 outbox 原子派发、FIFO + `SKIP LOCKED` 排队认领，no-leader 时降级快速失败（503）。
- **复制式会话日志**：强一致写路径与单写者 fencing、租约生命周期、冷热分层（冷转 MinIO 段归档 +
  Redis 尾部窗口）、resume 不产生分叉、NUL 字节保真。
- **制品注册表**：内容寻址对象存储（写校验/读重校验/同 digest 幂等）、ed25519 验签与发布者 scope 上限、
  依赖闭包与安装计划（重解析原始字节执法）、MinIO/S3 适配。
- **可远程化 seam**：分级表（未定级即拒绝）与三道闸（加载期 / 服务端 / 每 turn 调用预算），
  跨节点子代理委派、`ctx.jobs` 句柄虚拟化与远程取消。
- **成本计量与台账**：`cost_type` 闭集单源化、预算三态与四态（含透支与期中调整）、
  outbox 异步削峰、RocketMQ 传输接线、Go 版 usage-ledger 服务与 Doris 聚合设计。
- **安全**：提示注入结构性防护（来源分级、工具副作用分类、污点从会话日志重算、敏感写 HITL）。
- **平台业务面**：项目工作区（并行预算树）、第五类制品 flows（状态机 + 审阅职责分离 + audience 定向）、
  知识库召回重排与离线评测、OpenAI 兼容 llm-gateway（流式背压 + 双树执法）。
- **桌面端**：Tauri 2 壳 + 自带 Node/Python 运行时，macOS（arm64/x64）与 Windows（x64）安装包，
  SkillHub 技能中心、单机版知识库（Obsidian Vault 源 + FTS5）。
- **Lumo UI**：专家 / 技能 / 市场 / 集群等 Surface，主题体系与字号刻度对齐宿主 dsh。
- **治理与部署**：control-plane（MFA/WebAuthn/破窗流程、企业 OIDC、连接器托管 OAuth）、
  Helm 模板、standalone 拓扑与 compose 冒烟、一键构建与集群验收脚本。


### 新功能（101）

- 初始化技术设计文档 (`ec0dfed3`)
- 技术架构业务产品升级 (`690b3d52`)
- scaffold platform workspace (`0c225d06`)
- **plugins**: 知识库与计量两个实际功能插件 (`c294f62d`)
- **dsh-node**: 垂直切片挂载链路打通 (`57498d2a`)
- **plugins**: embedding 接入 + 共享执行控制 + 项目工作区 (`07e2aeed`)
- **collaborator**: 知识库文档实时协作服务（§5.4.7） (`984df504`)
- **seam/connector**: SeamProxy 网络化 + 连接器网关 + GraphRAG (`2f2d3fdd`)
- **recovery**: Turn 级恢复契约与工具幂等（评审 R2） (`ba5355d0`)
- **session-log**: 复制式 SessionEvent 日志——强一致写路径 + 单写者 fencing（评审 A1） (`e3cb0dfd`)
- **mailbox**: 持久信箱与 Future/Promise seam——强制 TTL + 死信 + 对账（评审 A3） (`46b512f0`)
- **scheduler**: 设计说明——PG fencing 租约选主 + 最小放置（评审 N1） (`4a7f486c`)
- **scheduler**: 模块骨架与领域模型（domain + DDL + dispatch seam） (`08afaae2`)
- **scheduler**: PG 租约选主（acquire/release + 竞态/接管/零等待释放测试） (`79689019`)
- **scheduler**: 节点目录与过滤式放置（catalog + planner） (`52893a5a`)
- **scheduler**: 放置事务与 fencing（attempt 单飞 + outbox 原子 + 幂等重交） (`09d3cf0e`)
- **scheduler**: 排队读取与派发认领（FIFO + SKIP LOCKED） (`eee5026e`)
- **scheduler**: HTTP API 与降级快速失败（no-leader 503 + 对账占位） (`d174cd3a`)
- **scheduler**: 服务装配与双实例热备（main + Dockerfile + compose） (`caa8a5c8`)
- **provenance**: 来源分级契约与纯判决函数（评审 R5） (`1f7950fc`)
- **provenance**: 工具来源与副作用分类器（未声明 fail closed） (`b7491fca`)
- **provenance**: 污点从会话日志重算（resume 不洗白） (`530e0721`)
- **provenance**: 插件装配——tools/pre-execute 能力封闭闸 (`bec12eeb`)
- **registry**: 五类 manifest schema 与严格解析（JSON 规范格式，拒未知字段） (`9ec00144`)
- **registry**: 内容寻址对象存储——写校验、读重校验、同 digest 幂等 (`da7d33b1`)
- **registry**: ed25519 验签与发布者 scope 上限——信任根在配置不在库 (`2639ae03`)
- **registry**: PG 索引、发布事务与依赖闭包——先字节后元数据、冲突判定只留事务内一处 (`ac4f8130`)
- **registry**: 安装计划——重解析原始字节执法、身份断言、形态前移校验 (`5a994721`)
- **registry**: MinIO/S3 对象存储适配——取回时重新校验内容寻址 (`977c51e3`)
- **registry**: HTTP API 与装配——发布信封传 base64 原始字节，不重序列化 (`6d9c38fd`)
- **seam**: 可远程化分级表——未定级即拒绝，幂等性并入单一真相源 (`7ec61abf`)
- **seam-proxy**: 加载期可远程化闸——local 模式同样校验，配置放宽给运行时闸 (`1ca6aae6`)
- **seam-host**: 服务端可远程化闸——准入判据不交给调用方 (`35394282`)
- **seam-proxy**: 每 turn 调用预算——粗粒度硬规矩的执法点，默认告警可配拒绝 (`dd1c186d`)
- **metering**: cost_type 闭集与单位自洽——自由文本列撑不起「解释一次尖峰」 (`b9fce892`)
- **metering**: 成本事件单一写入者——发出方跨语言，schema 不能有第二份 (`f435f17a`)
- **metering**: 预算三态与透支——只有硬停时运维会把预算设成无穷大 (`3a23920c`)
- **metering**: 四态与期中调整进共享契约——stub 与 PG 被同一把尺子量（场景6/7） (`1b3d9ac7`)
- **metering**: PG 总额模型——旧行两态不变，新行四态可达（B2 偏离收账） (`208db789`)
- **metering**: 事件先入 usage_event_outbox——扣减与事件同事务，台账从请求路径拿掉 (`154df8a2`)
- **metering**: drainOnce 批量入账——event_key 幂等、事件时刻保真、seq 序稳定 (`cc4f0f3a`)
- **metering**: 搬运输不变式进共享契约——D1/D2 对第二个实现就位尺子 (`a268b1cf`)
- **metering**: 进程内调度器——轮询 drainOnce，失败下轮重放（sink 用例接 outbox 语义） (`baf895f7`)
- **deploy**: standalone 拓扑可启动——rocketmq namesrv+broker 单容器、nacos/minio/redis/pg + 平台服务单实例；台账列清单单源化（usage-ledger.schema.json，DDL/INSERT 同源生成） (`2cdb37a6`)
- **usage-ledger**: Go 骨架 + ledger 核心——embed 清单生成 DDL/INSERT、幂等、校验（真 PG 55432 实测 5/5 绿） (`5ce57bd6`)
- **usage-ledger**: rmq publisher+consumer——四不变式落地并真 broker 实测（e2e 3/3 绿：发布/消费/时刻保真/重放幂等/毒丸拒收）；compose 接 mqproxy gRPC；设计说明 §8 实测补记 (`1968b39b`)
- **metering**: ledgerTransport 装配开关 + usage-ledger 进 standalone 清单——published_at 列/互斥裁决/Dockerfile/topic 预建；publisher 对未建 outbox 优雅待命；e2e TestMain 清 topic（历史累积致超时的实测修正） (`9ae15b9d`)
- **contracts**: 项目工作区契约——状态机/角色能力矩阵（§11.1，N3 拍板 B） (`548f1815`)
- **projects**: §11.1 项目工作区服务——生命周期/成员角色/并行预算树种子/用量聚合；判据 1-6 真 PG 全绿（非成员 404 存在性不可泄露、最后 owner 保护、删除两层闸、台账 append-only 不因删除破例） (`7c66b9e9`)
- **deploy**: projects 进 standalone 清单（compose 冒烟全链过）；N3 拍板 B 写入 §6.4/§22/README 已定案——项目=并行预算树；metering 未初始化时创建 503（装配顺序如实暴露，不造第二 DDL） (`733a2528`)
- **contracts**: 第五类制品契约——流程状态机/DAG 防环护栏/audience 匹配（§11 后半） (`fd7da26a`)
- **flows**: 第五类制品服务——生命周期状态机/FlowReview 职责分离/audience 定向分发/版本快照回滚；防环入库护栏；面板过滤三路径 Go 统一裁决（判据 1-7 全绿） (`89772b32`)
- **deploy**: flows 进 standalone 清单（compose 冒烟全链过：建→提审→审核 v1→定向→面板过滤→自审 403）；§11 第五类制品实现注记 + README 已定案行 (`3353ce8d`)
- **llm-gateway**: 模型访问面+计量单截面跨网——OpenAI 兼容流式/非流式、费率入 provider 表、双树执法 Go 镜像（reserve 四态 402 / commit 同事务扣减+outbox）、stream_options 注入；判据 1-6 真 PG 全绿 (`e69c0247`)
- **deploy**: 网关进 standalone 清单；全链联测收账（网关→outbox→RocketMQ→台账 emitter=llm-gateway，真 broker 实测 qty=150 cost=费率精确）；§12/README 实现注记 (`72c797b5`)
- **contracts**: 对象存储 seam 契约——realm 前缀键规则(越狱拒绝)/内容寻址派生(sha256)/缺对象 undefined/能力缺失 fail-closed（§5.1） (`591f86c2`)
- **object-store**: MinIO Provider + spillStore 收敛——跨节点取回的溢出对象化（P2b 项 11）；判据 1-6 真 MinIO 全绿 (`1333f971`)
- **storage**: PG KV 后端——ctx.storage 收敛到 ctx.datastore.sql（P2b 项 12） (`3d07a3a4`)
- **attachments**: 附件 seam 契约 + MinIO Provider——ctx.attachments 对象化（P2b 项 10） (`714a79ea`)
- **session-log**: 复制日志冷链+热层——冷转 MinIO 段归档 + Redis 尾部窗口（P2a §4.2 收口，含上片滞留冷层代码） (`763ac879`)
- **web-gateway**: ctx.web 出向经连接器网关 + connector.call 计量（P2b 行 8 收口） (`4ffafb10`)
- **contracts**: 跨节点子代理委派契约——父描述/回执闭集/运行键(行 5) (`7c39a727`)
- **subagent-host**: 承载节点子代理面——公开件建子代理+单 turn 驱动+回执结集(行 5) (`4ddfe9a9`)
- **subagent-remote**: 跨节点委派 provider——Scheduler 放置+承载回执+句柄接驳(行 5) (`1ddef8a0`)
- **subagent-remote**: 行 5 切片装配与双进程冒烟——dsh-node 双角色 + 冒烟脚本(判据全绿) (`03f86f31`)
- **contracts**: ctx.jobs 句柄虚拟化契约——JobRef 映射/控制闭集/结果事件闭集(行 6) (`3b0540fc`)
- **session-log**: 构造期事件回填——session/created 补拷至 attach 边界(终审 I1) (`a3669f21`)
- **session-log**: 复制日志读面 staleness 信封——queryWithStaleness 显式 stale 不返半截(行 3) (`0632ee59`)
- **job-control**: 控制通道落地并接入远程子代理取消 (`39d413fb`)
- **workflow**: 路由 FlowEngine 扇出至远程子代理 (`e2d7211f`)
- **skills**: 校验并装配本地技能快照 (`e5c197fc`)
- **platform**: integrate clustered runtime and DSH plugins (`e26db64a`)
- **knowledge**: 兑现 §5.4.5 重排与 §5.4.4 离线召回评测 (`8b081562`)
- **platform**: Lumo 功能层落地 —— 治理鉴权、桌面壳、上游技能与 DSH 覆盖机制 (`be61708c`)
- **dsh-overrides**: 补齐上游改动的落点,并给覆盖层加回归护栏 (`b53b8b7b`)
- **control-plane**: 治理侧 MFA/WebAuthn/破窗流程、注册中心制品运行时与签名发布、观测 OTel/mTLS、连接器审批与调度抢占 (`067e006b`)
- **dsh-plugins**: 身份与 mTLS 缝合约、桌面 handoff、技能发布/灰度/流程回放代理，覆盖层与上游组件安装脚本同步 (`b4899390`)
- **deploy,desktop**: 一键构建脚本、集群验收与预检脚本、Helm mTLS/生产控制模板，桌面壳图标/DMG 打包与启动页 (`a950e8bf`)
- PPT及设计功能 (`a14430e6`)
- PPT及设计功能 (`140af3a9`)
- **desktop**: 知识库单机版（vault 源 + FTS5）与打包后启动崩溃修复 (`8ed12a24`)
- **desktop**: 单机版状态落盘修复、插件基线扩展、DeepSeek Harness 品牌与 SkillHub 真分页 (`3be60d0d`)
- **desktop**: SkillHub 安装健壮性与桌面 runtime 收尾 (`f3e9a4ab`)
- **desktop**: 完成 SkillHub 与 runtime 构建改进 (`c6aeb316`)
- **governance**: 集群设备节点治理、企业 OIDC 与连接器托管 OAuth (`2b70ae8a`)
- **cluster**: 受治理任务执行链与桌面 runtime 打包修复 (`c583cf4d`)
- 构建windows包报错 (`72f318ae`)
- 提交相关logo信息 (`3de355a1`)
- 打包功能优化 (`c81c1821`)
- 技能相关优化 (`13869df9`)
- 技能相关优化 (`f1e4e484`)
- 技能中心相关控制修改 (`7ddfe6b7`)
- 技能相关优化 (`2c90b6f6`)
- 插件市场显示错误问题 (`6911fa6a`)
- 技能相关优化 (`1cf684a2`)
- 打包处理优化 (`a747ec48`)
- windows打包失败处理 (`b7a5bb53`)
- 优化项目说明 (`47faddf7`)
- 文档说明修改 (`e558410b`)
- 集群化相关功能补充及桌面端样式优化 (`c853dabf`)
- windos构建失败处理 (`522b6534`)

### 修复（37）

- **contracts**: 控制契约断言按 correlationId 过滤——按 command 过滤会数到被拒记录 (`c36111d9`)
- **recovery**: turn 号改用 dsh 原生 turn/start——inject 会让旧计数错位致幂等键失配 (`bb392478`)
- **gitignore**: MANIFEST 锚定到根——不锚定会连带吞掉 internal/manifest 目录 (`51ce78e5`)
- **metering**: 预算扣减不再在超限时静默跳过——封顶恰在最该生效时失效 (`edb9538d`)
- **deploy**: Local-lite 换 TEI CPU 镜像、骨架补隔离项目名与 Nacos (`5cabe64c`)
- **metering**: 装配层默认预算只做种子——不再把运维配置冲回 1e9（注释与实现不符） (`7055119b`)
- **deploy**: RocketMQ topic 命名修正——真实 broker 联调发现点号非法（usage.event.* → usage-events-<cost_type>），全部引用同步；standalone 首启 chown 修复记录（卷属主 root 致 broker init 失败/日志 NPE 假象） (`22cb610d`)
- **contracts**: assert 预检 childId 运行键分隔符——runKeyOf 双封对称(评审 Important) (`4ded71fe`)
- **subagent-host**: 已结集会话重放显式 invalid + 发布前窗口语义注释锁定(评审 Important) (`48c3735f`)
- **scheduler**: domain.Placement 补 json 标签——放置回执按 API 约定输出 task_id/node_id(行 5 父侧消费面) (`f6671cd8`)
- **subagent-remote**: 回调面 per-run secret 能力段——非回环部署前的最小鉴权(评审 Important) (`04ccb811`)
- **subagent-remote**: 收账自洽——§4.1 注记不依赖在途核验 + SMOKE_KEEP 语义修正(评审 Important/Minor) (`05a875b1`)
- **subagent-remote**: 失败路径终态信号闭合(provider 回报 FAILED + host ok:false 回执)+ remote-forms 行5 收账句入格(终审 must-fix) (`3bdf52e4`)
- **contracts**: R2 turn 口径修正(turn/start 不得数 user/message)+ ctx.jobs belongsTo 重判 (`01046dd7`)
- **object-store**: spill 装配互斥显式拒绝——本地 spill 共存 fail-loud(评审遗留闭合) (`e95c7c0a`)
- **contracts**: callbackUrl 形态校验/descriptor null 拒绝/assertValidRealm 提取/空串政策统一(评审 Minor 收口) (`178678e3`)
- **subagent-host/remote**: 回执 2s 超时 + EADDRINUSE fail-fast + 测试竞态三处 + 双族注释(评审 Minor 收口) (`2d095223`)
- **subagent-remote**: smoke-parent await registerSubagentRemote——async 化回归(评审 T7 引入) (`4ec146ee`)
- **subagent-remote**: 回填写法消除 readonly 赋值 + listen 后常驻 error 监听(终审 M1/M2) (`10578347`)
- **session-log**: 首 sight 兜底补缺——firehose 首个发布事件收敛 created 时序竞态(终审 I1,冒烟判据 03 确定性 3/3)+ §4.2 注记 (`e9c127b3`)
- **session-log**: 恢复路径触发事实修正(I-1 措辞)+ created 复用 backfill() + dispose 清理 sightSeen(终审 round3) (`8756be08`)
- **session-query**: NUL 字节转义(blob 复 binary)+ stale 臂 records 夹带拒绝 + seam 守卫穿透用例 + README 枚举消歧(评审 Important/Minor) (`6c6130b6`)
- **platform**: 修平台测试套件的 19 个失败与类型检查 (`87224516`)
- **desktop**: 修复打包 runtime 插件装配并接入 fake-ip 感知 web_fetch (`6f07a577`)
- **desktop**: 注入 WKWebView toString shim 修复 dsh 内建构造函数断言 (`a2c22116`)
- **desktop**: prepare-runtime 对全新 dsh 克隆自愈构建（否则 CI 桌面 job 直接炸） (`22d74c2f`)
- **desktop**: increase dsh staging tsc heap (`96a4b76f`)
- **desktop**: 快照补齐 native/system flock binding (`60e00b7b`)
- **desktop**: Client 面类型名单补上 packages/client 之外的叶子包 (`6445b583`)
- **desktop**: 冷 dsh 树自动安装工作区依赖 (`e3b85320`)
- **desktop**: 依赖缺失时按工作区自愈重装 (`2c19a466`)
- **desktop**: 依赖自愈补上工作区状态文件 (`a06035c0`)
- **desktop**: harden Windows runtime build (`6fb6952c`)
- **desktop**: harden Windows runtime build (`8df464d2`)
- **desktop**: harden Windows runtime build (`43a64688`)
- **desktop**: harden Windows runtime build (`5ac6d37c`)
- **desktop**: harden Windows runtime build (`3375cdf6`)

### 重构（4）

- **seam**: 幂等白名单并入分级表——两张表必然漂移 (`e2f93c28`)
- **budget-policy**: limits 校验抽为 resolveLimits——判态与配置写入共用同一份 (`b15d5cb9`)
- **cost-events**: 闭集单源化——数值入 cost-types.manifest.json，TS 派生（Go 消费侧将 embed 同一文件） (`aa91cdcb`)
- **lumo-ui**: remove plugin tab from SkillHub, widen market grid (`b6d19a73`)

### 测试（3）

- **session-log**: 复制日志对真 PG 18 用例——租约生命周期(建租/续租不变 token/过期接管+1/并发抢占恰一胜)、fencing(旧持有者醒来拒/伪造 token 拒/超容差拒)、幂等与分叉(跨代重投/键序归一化)、NUL 字节保真往返、resume 端到端无分叉；raw() 测试窄口（同 pg-meter 先例） (`a589dc7c`)
- **object-store**: compose 冒烟脚本——put/get/spill 取回全链（tsx 直跑真 MinIO 19000） (`fe16b8b8`)
- **session-title**: 辅助标题调用路由收口验证——与主循环同一 ctx.llm 面(行 4) (`92678f41`)

### 文档（51）

- 分布式平台设计规范与评审意见快照 (`25e04806`)
- **scheduler**: 实现计划——8 任务 TDD 分解（评审 N1） (`28519d18`)
- **scheduler**: 选举底座决策记录与 N1 状态（§7.4.1） (`377afcba`)
- **review**: N1 落地状态——选举+fencing 闭环，降级部分闭环 (`8de112e3`)
- **security**: 提示注入防护设计——来源标记+每turn能力封闭+敏感写 HITL（评审 R5） (`006b2b7d`)
- **security**: 提示注入防护实现计划——6 任务 TDD 分解（评审 R5） (`516365b6`)
- **security**: 安全模型章节与 R5 状态（提示注入结构性防护） (`73a2d4c6`)
- **registry**: 制品注册表设计——内容寻址+签名覆盖原始字节+闭包 fail closed（评审 T1/B1） (`5b12efd6`)
- **registry**: 制品注册表 TDD 实现计划——9 个任务，核心断言是篡改 PG 不改变执法 (`29d630c2`)
- **registry**: §4.3 判定树、§6.1 职责三分修订、评审 T1/B1 落地与 Nacos 偏离记账 (`ff5175a5`)
- **registry**: 计划 9 个任务全部勾完——判据 3/4 已在活 PG 与活 MinIO 上实跑 (`cc5fffc5`)
- **seam**: 可远程化分级设计说明——未定级即拒绝，粗粒度以每 turn 预算量化（评审 R1） (`ac221455`)
- **seam**: 分级表 TDD 实现计划——三道闸，白名单里没有 dsh 原生 seam 是结论不是遗漏 (`6ef31182`)
- **seam**: §4.1 分级表与两条硬规矩、评审 R1 落地状态 (`ac8e5866`)
- **seam**: R1 计划全部勾选——三道闸与分级表已交付并核验 (`9b315e35`)
- **metering**: 成本归因设计说明与 TDD 计划——单截面是 token 的正确设计，不是成本模型 (`f1ff5c3f`)
- **metering**: §6.4 成本类型闭集与预算三态、评审 B2 落地状态 (`59672353`)
- **metering**: 总额模型设计说明与 TDD 计划——旧行两态不变，新行四态可达 (`c72591da`)
- **metering**: 总额模型落地状态——B2 偏离收账，PG 四态在执法点可达 (`230a8b97`)
- **metering**: 总额模型计划全部勾选——双模式/期初重配/期中调整已交付并核验 (`77170b22`)
- **metering**: 异步削峰设计说明 + TDD 计划——outbox 削峰、四跨传输不变式入尺子 (`9f790110`)
- **metering**: 异步削峰本地等价落地——B2 偏离①记账更新（传输仍待拓扑） (`c0dcbf66`)
- 补 §19–§22——测试验证策略/故障模式目录/SLO与容量/迁移回滚（评审 §5.3 五项待补全部收账） (`38872ee7`)
- registry 治理三件套 + seam 13 项远程形态设计——义务清单收账为设计说明 (`58ad850a`)
- **metering**: Doris 聚合设计——日分区列式 cube、PG 单向重建、桶级幂等、缺能力显式拒绝 (`f3781a13`)
- **metering**: usage-ledger Go 服务设计 + 计划——RocketMQ 传输接线（B2 偏离①收账） (`1bfe45b7`)
- **metering**: RocketMQ 传输已接线——B2 偏离①收账（Standalone 形态实测，e2e 判据 1-6 全绿；cluster HA 随 helm） (`8f846010`)
- **projects**: §11.1 项目工作区设计+计划——N3 拍板 B（项目=并行预算树）落地为项目实体/状态机/成员角色/用量聚合 (`80a73d5d`)
- **flows**: 第五类制品设计+计划——状态机/FlowReview/audience 定向分发（§11 后半，制品层不含执行） (`aea0ab5d`)
- **llm-gateway**: P2a 起始项设计+计划——模型访问面/计量单截面跨网/费率/双树执法镜像/流式背压；与 RocketMQ 计量流联测为验收判据 (`de988afd`)
- **object-store**: P2b 项 10/11 地基设计+计划——ctx.datastore.object 契约/MinIO Provider/spillStore 收敛；附件后端与 KV 收敛显式外 (`d0db7b73`)
- **object-store**: P2b 项 11 收账——spillStore 对象化 + ctx.datastore.object 落地 (`c28cb0e5`)
- **storage-pg-attachments**: P2b 项 12/10 设计+计划——PG KV 后端镜像 storage-sqlite；附件 seam 契约+MinIO Provider（真依赖 DSN 用 standalone 15432） (`e4a169ae`)
- **storage-pg-attachments**: P2b 项 10/12 收账——附件+PG KV 落地状态三处对齐 (`01cf2bdf`)
- **session-log**: P2a §4.2 冷层设计+计划——复制日志主体已落地，收冷转 MinIO 段归档 (`c7763c41`)
- **session-log/web-gateway**: 收账——architecture §4.2/§5.1/§12 + seam 远程形态行 2/8 + 冷链计划勾选 (`6a923947`)
- **subagent-remote**: 行 5 切片 1 实现计划——父描述/承载面/回执结集 (`7d6ea793`)
- **subagent-remote**: 行 5 收账——装配/冒烟/状态三处对齐 (`55a185dc`)
- **subagent-remote**: §2.2 引用补文档名(评审 Minor 5 收口) (`e8b7736e`)
- **seam-remote**: 行 6 收账——R2 状态块/A5 fork 审计/§7.1 句柄型语义/README 行 6 对齐(2026-08-27) (`712d0fe6`)
- **seam-remote**: 行 6 句管道符转义——GFM 表格裂格修复(与行 5 start|stop 同源教训) (`ced23def`)
- **session-log**: 回填切片计划——构造期事件转正(终审 I1) (`9c345dd0`)
- **p2a**: 尾巴双切片计划——行 3 staleness 信封 + 行 4 title 路由验证 (`185db7d7`)
- **seam-remote**: 行 3/行 4 收账——P2a 读面侧收官(信封装配 + title 路由验证) (`dad43ddb`)
- **knowledge**: 知识库召回质量设计 —— rerank(§5.4.5) 与离线评测(§5.4.4) (`73bbe614`)
- **build**: 一键构建入口设计 —— 12 个镜像与双架构 macOS 桌面包 (`e8eedbe7`)
- 补授权契约与插件功能成熟度审计，同步架构/配置/实施状态文档 (`f578620d`)
- **specs**: 项目切换器、左侧菜单重构与技能市场分页设计 (`a68e572e`)
- **specs**: 资料库面板缺口补齐与单机版 Obsidian Vault 知识源设计 (`405681c8`)
- **readme**: 按开源项目标准重写 README，补充赞助、许可与截图说明 (`842e0c81`)
- **readme**: 恢复六张产品推广图展示 (`0d1b3629`)

### 工程与杂项（8）

- **gitignore**: 忽略可复现装配物,未跟踪文件 13176 → 54 (`78e8154b`)
- **repo**: CI 增加生产门禁与镜像标签校验，忽略 .venv-* 目录 (`8d2e01a3`)
- **deploy**: 提交部署源脚本与 .env，修正 lib/ 误忽略 (`942b7425`)
- **repo**: README 重写、统一 MIT 协议与 push 触发自动打包 (`29703e8a`)
- build desktop packages only (`ed2f1586`)
- build desktop packages only (`40ad4537`)
- **lumo-ui**: 放大 SkillHub 市场字号与控件尺寸 (`c6d963d0`)
- Initial commit (`41dbf440`)

[2.0.1]: https://github.com/Lumonote/lumo-harness/releases/tag/v2.0.1
[2.0.0]: https://github.com/Lumonote/lumo-harness/tree/v2.0.0
[1.2.3]: https://github.com/Lumonote/lumo-harness/releases/tag/v1.2.3
[1.2.2]: https://github.com/Lumonote/lumo-harness/releases/tag/v1.2.2
[1.2.1]: https://github.com/Lumonote/lumo-harness/releases/tag/v1.2.1
[1.1.1]: https://github.com/Lumonote/lumo-harness/releases/tag/v1.1.1
[1.1.0]: https://github.com/Lumonote/lumo-harness/releases/tag/v1.1.0
[1.0.0]: https://github.com/Lumonote/lumo-harness/releases/tag/v1.0.0
