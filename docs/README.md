# Lumo Harness 文档

[项目首页](../README.md) · [图文操作手册](./guide/README.md) · [界面截图](./guide/README.md#截图导览) · [版本变更](../CHANGELOG.md)

## v2.0.1 使用与维护

| 使用场景 | 推荐阅读 |
| --- | --- |
| 安装桌面应用或升级原有电脑 | [快速开始](../README.md#快速开始) · [桌面安装、备份与回退](../platform/desktop/README.md) · [Linux](./linux-desktop.md) |
| 选模型、开终端、恢复会话和组建 Agent 群 | [本地工作台指南](./guide/local-agent-workbench.md) · [工具支持与接入](../platform/dsh-plugins/acp-engines/README.md) |
| 并行开发、验收、定向返工和恢复 | [群组项目流程与自主协作](./guide/autonomous-workflow.md) |
| 按任务选择 Agent、核对额度和费用 | [智能调度与费用分析](./guide/smart-routing.md) · [模型网关路由](./configuration.md#模型网关路由) |
| 检索资料、编辑文件、使用技能和生成成果 | [资料与创作](./guide/knowledge-and-creation.md) · [编辑器与草稿](./editor-performance.md) |
| 移交项目、分派任务、审核交付与恢复运行 | [团队项目手册](./guide/project-delivery.md) · [多仓任务](./project-repositories-2026-12-22.md) · [单次澄清](./runtime-clarification.md) |
| 部署服务器、接入设备、管理权限 | [部署手册](../platform/deploy/README.md) · [配置](./configuration.md) · [集群](./cluster-management.md) · [设备](./desktop-devices.md) · [授权](./authorization-contract.md) |
| 排查故障和升级 | [运行诊断](./workbench-verification.md) · [恢复演练](./recovery-acceptance.md) · [升级与回滚](./release-rollback.md) · [升级验收](../platform/deploy/upgrade-acceptance.md) |
| 从源码开发与发布 | [开发约定](../platform/CONTRIBUTING.md) · [开发环境](./doctor.md) · [兼容矩阵](./dsh-compat.md) · [CI 与正式发布](./ci-release-contract.md) |

Lumo 的普通对话由 DeepSeek Harness 提供。平台插件、服务及[构建覆盖层](../platform/dsh-overrides/README.md)放在 `platform/`，上游源码目录保持只读。正式构建使用[固定提交](../platform/dsh-pin.json)，在隔离副本应用覆盖层。历史设计和测试记录描述各自日期的版本，升级时请优先核对当前发布说明和兼容矩阵。

## 一、核心文档地图（共 3 篇）

| 文档 | 内容 | 何时读 |
|------|------|--------|
| **[`architecture.md`](./architecture.md)** | **唯一权威技术规范**（§0–§22）：决策快照、约束、dsh 原生机制、分层与三平面、三大核心机制、数据层（含向量检索 §5.4 与知识库共享编辑 §5.4.7）、控制面、调度面（含多集群调度监控 §7.4）、协同面（含共享执行控制 §8.4）、连接器与 RBAC、**项目与协作工作区（§11.1，产品三入口：项目/专家·技能·连接器/自动化）**、网关与语言、选型总表、术语字典、20 条硬规矩、安全模型（§18）、测试与验证策略（§19）、故障模式目录与降级预案（§20）、SLO 与容量模型（§21）、迁移与回滚（§22） | 需要任何设计结论时 —— **以本篇为准** |
| **[`roadmap.md`](./roadmap.md)** | 实施蓝图与端到端流程（§16–§17）：仓库布局、P0–P4 构建顺序、MVP 建议、五类端到端流程串联验证（含共享编辑 + 多集群监控） | 规划排期与验收时 |
| **[`design-review.md`](./design-review.md)** | 独立评审意见：架构 / 技术选型 / 业务产品三维度，**5 条 P0 风险** + 对新增章节的评审 + 替代落地顺序 + 待补章节 | **实施前必读** |

### 按日期归档的开发与验收记录

工作台与项目变化见[版本更新说明](../CHANGELOG.md)。以下各批次的环境、版本与验收结果仅适用于相应记录。

- [v2.3.0 自主协作回归记录](./v2.3.0-regression.md) 包含真实 Git 工作区、逐条验收、恢复、返工、预算和浏览器验证。
- [v2.2.0 智能调度回归记录](./v2.2.0-regression.md) 包含推荐、模型路由、额度、费用归因、历史搜索及未覆盖环境。
- [v2.1.0 稳定性回归记录](./v2.1.0-regression.md) 包含升级回滚、共享连接器、沙箱和跨电脑交接。

- [2026-12-22 升级换机验收 Checklist](./upgrade-checklist-2026-12-22.md) 按源码交接、Docker 本地回归、平台专项和 11 项发布证据分层。[12 月 25 日单机回归记录](./review-evidence/2026-12-25-docker.md)已按环境区分本地验证和发布复核。
- [2026-12-22 Lumo 升级开发与验证记录](./orca-upgrade-implementation-2026-12-22.md) 对照[原升级方案](./orca-upgrade-plan-2026-12-22.md)逐项列出交付范围、使用入口、部署顺序、测试与未验证项。另见[回执故障修复前后对照](./review-evidence/2026-12-22-thread-dispatch.md)、[多仓任务与工作树](./project-repositories-2026-12-22.md)和[升级验收门禁](../platform/deploy/upgrade-acceptance.md)。
- [2026-12-19 工作台、项目交付与运行恢复](./workbench-and-recovery-2026-12-19.md) 包含功能入口、费用口径、分包与升级顺序。
- [2026-12-18 项目工作台与运行升级说明](./project-operations-2026-12-18.md) 涵盖排期、交付、站内报告、恢复审批、迁移和上线前验证。

- [2026-12-15 分布式项目管理交付说明](./distributed-project-management-delivery-2026-12-15.md)：群组移交、计划审批与派单、跨节点轨迹、项目配置、迁移和验证范围。
- [2026-12-15 分布式项目管理缺口与交付顺序](./distributed-project-management-review-2026-12-15.md)：群组计划转入项目、跨节点恢复、交付验收与工作台联动的优先级，附双账号双节点验收剧本。
- [2026-12-10 当前完成状态与发布验收清单](./current-readiness-2026-12-10.md)：当前工作区回归、固定版本构建、Diff 评论数据库迁移，以及 GitHub、ACP、群组、多节点、PITR 和跨平台桌面实机验收步骤。
- [2026-12-09 审阅评论处理流程](./orca-review-lifecycle-2026-12-09.md)：标记已处理/重新打开、版本绑定与处理历史、并发和幂等；116 项相关回归及真实数据库/全量门禁阻塞记录。
- [2026-12-09 群组与待补功能续开发验证](./continuation-verification-2026-12-09.md)：创作成果、群组能力匹配、远程 ACP 续跑与权限修复；固定版本全量回归、真实 PostgreSQL、Go 门禁及剩余验收边界。
- [2026-12-11 本轮闭环验收记录](./verification-2026-12-11.md)：部署前置检查修复、全量回归结果、环境阻塞和仍需真实验收的边界。
- [2026-12-08 自动化管理、CI 诊断与 Bot 记忆](./automation-gap-completion-2026-12-08.md)、[工作区成果与代码审阅](./worktree-review-completion-2026-12-08.md)、[共享容量](./shared-capacity-completion-2026-12-08.md)：各功能的实现、配置与范围。
- [2026-12-08 当前开发完成度与补充功能复核](./current-development-gap-review-2026-12-08.md)：对照最近 Orca 和场景交付核对实际代码，列出成果审阅交付、自动化运维、CI 上下文、创作成果登记等后续功能，以及本轮群组布局修复与验证边界。
- [2026-12-08 Orca 借鉴分析](./orca-reference-analysis.md)：stablyai/orca（ADE，~30 种 CLI agent 并发）与 Lumo 的架构对比、7 项可借鉴机制（worktree lease、adapter manifest、Bot 持久记忆、CI 反馈回路、hang-watchdog、check:changed 工程门禁等）及 P1–P4 落地优先级。
- [2026-12-08 Orca 功能交付（P1–P4）](./orca-implementation-2026-12-08.md)：统一门禁、CI/Bot 持久触发、Adapter 调度执行、worktree、watchdog/休眠和 Diff 归因审阅的配置与验证边界。
- [2026-12-08 桌面构建与验收](./desktop-acceptance-2026-12-08.md)：macOS Intel 验收包、实际运行证据、255 项工作台检查及可选组件限制；[复现方法](./desktop-packaged-acceptance.md)。

- [2026-12-02 团队执行正确性与技能对话入口修复](./collaboration-correctness-delivery-2026-12-02.md)：F02/F03/F04/F07 的交付、取消确认、耐久恢复、授权版本冲突，以及专家/技能图标与”用于对话”修复。

- [2026-12-01 多用户、多智能体 AI 自动化功能差距复核](./ai-automation-collaboration-gap-review-2026-12-01.md)：当前代码的 22 项补充任务、六项 P0、三个行为复现、232 项定向回归，以及分阶段交付和真实业务验收条件。
- [未完成任务（2026-11-29 历史基线）](./unfinished-tasks.md)保留旧任务编号和验收定义。判断当前可用范围时，请核对[更新日志](../CHANGELOG.md)与目标版本的[验收证据](../platform/deploy/upgrade-acceptance.md)。
- [2026-11-29 单机与服务器协作修复实施记录](./distributed-collaboration-implementation-2026-11-28.md)：D1–D7 修复、项目绑定、本机执行审批、产物/记忆链路、数据库迁移和正式验收边界。
- [2026-11-28 单机接入正式分布式服务器审计](./distributed-collaboration-audit-2026-11-28.md)：组织/个人、项目、角色与 Agent 协作链路；记忆隔离和并发、远端取消/失联、安装回滚的复现，以及分阶段开发和验收条件。
- [2026-11-28 项目到工具到多 Bot 全链路实测](./project-tool-bot-chain-acceptance-2026-11-28.md)：真实并行开发、独立评审、显式合并、重启恢复，三处兼容修复及跨工具账号限制。
- [2026-11-28 原生工作台融合与样式修复](./native-integration-acceptance-2026-11-28.md)：统一会话目录、共享工具与审批、多引擎群组、侧栏样式、回归证据和完整壳验收边界。
- [2026-11-24 大文件拆分](./large-file-refactor-2026-11-24.md)：三处入口的前后大小、收紧后的基线和回归命令。
- [2026-11-24 工具权限判定](./tool-permission-decision-2026-11-24.md)：Governance 服务间接口、两个只读工具的授权条件及撤权测试。

- [2026-11-10 发布、附件、评测与生产验收能力](./platform-development-delivery-2026-11-09.md)：八项开发、迁移045–046、正式发行门禁、恢复参考 Provider、UI 验收、最终验证清单和真实环境边界。

- [2026-11-09 桌面安装体积排查](./desktop-installation-size-audit-2026-11-09.md)：Mac/Windows 压缩、离线运行时、小文件占用、历史冗余与首启/扩展增长，以及只读统计工具。

- [2026-11-09 剩余实现收尾](./remaining-delivery-2026-11-09.md)：Windows/远程电脑操作、会话迁移与文档预览、受控仓库审核发布、任务产物与冷日志生命周期，以及最终回归边界。

- [2026-11-08 功能协同与交互完整性](./feature-coordination-polish-2026-11-08.md)：项目/任务连续导航、权限更新、进度草稿恢复、知识空间筛选与来源确认，以及电脑操作授权状态隔离。
- [2026-11-08 本机电脑操作](./computer-use-2026-11-08.md)：官方 Computer Use 接入、当前对话授权、桌面互斥与停止、原生 helper 打包及实际验收边界。
- [2026-11-07 会话应用流程与文件审核续开发](./remaining-applications-2026-11-07.md)：动态 owner 附件、连接器一次审批、受控文本文件的独立完整读取与异构审核，以及页面配置和验收范围。
- [2026-11-07 剩余能力续开发与验收](./remaining-completion-2026-11-07.md)：托管内容、持久恢复审批、动态执行租约与跨副本路由、批准模型选择、附件 Provider 及真实依赖验收；准确待办见[剩余功能复核](./remaining-development-2026-11-07.md)。
- [2026-11-07 管理能力交付](./management-optimization-2026-11-07.md)：知识整理、用户分页、项目预算、角色策略与 Space grant/实例隔离。
- [2026-11-07 原生模型配置与 Docker 双节点验收](./model-and-docker-acceptance-2026-11-07.md)：沿用 DeepSeek Harness 配置、部署隔离修复、真实 Docker 故障结果及外部供应商拒绝边界。
- [2026-11-07 Thread 舰队、动态归属、Bot 授权与异构审核](./thread-fleet-delivery-2026-11-07.md)：五项剩余能力、迁移 016–019、配置、最终验证结果与生产验收边界。
- [2026-11-06 动态会话归属与认证文本入口](./dynamic-session-owner-2026-11-06.md)：不可抢占归属、独立 `/lumo/chat`、非 owner Peer 与 Gateway、纯文本执行及原生共享 owner 入口关闭。

- [2026-11-06 Thread 固定节点与稳定会话执行](./thread-stable-execution-2026-11-06.md)：显式文本轮次、当前治理授权、持久准入/回执、Agent 并发槽与逐轮计量；含配置、迁移前提、真实进程重启验证及未完成能力。
- [2026-11-06 团队迁移、流程委派与分页](./team-migration-and-governed-flows-2026-11-06.md)：旧团队显式迁移、持久委派回执、`delegation.create`、实际 Run 计量、Go/TS 同矩阵与分页；含真实进程验证和剩余边界。
- [2026-11-06 团队隔离与线程看板](./team-isolation-and-thread-fleet-2026-11-06.md)：`codex/v1.2.1` 的跨实例 CAS、租户/captain 隔离、控制态批量读与线程聚合；含兼容变化和剩余功能。
- [2026-11-06 页面、Bot 与智能体团队](./ui-and-agent-capability-2026-11-06.md)：实际交付、验证结果与尚未完成的设计项。
- [Bot 事件接入](./bot-ingress.md)：签名、持久去重、流程绑定与可选 Compose 接线。
- [2026-11-06 集群整改与验收](./cluster-remediation-2026-11-06.md)：前阶段本机多节点故障演练的证据与边界。

### 专题设计（实现相关能力时并读）

| 文档 | 内容 |
|------|------|
| **[`2026-08-28-cluster-organization-desktop-and-artifact-distribution-design.md`](./superpowers/specs/2026-08-28-cluster-organization-desktop-and-artifact-distribution-design.md)** | Cluster 专属功能门禁、PC 桌面节点注册与运营、用户/角色/部门、技能分发与自定义技能、不可变 Bundle、Nacos 期望态与多 Agent 委派权限交集 |
| **[`cluster-gap-analysis.md`](./cluster-gap-analysis.md)** | **集群模式功能缺口清单**（首版 2026-09-08 / **2026-09-14 复核 / 2026-09-15 再复核与第三轮**）：34 项中 21 项已闭合、2 项部分闭合、3 项判为非缺口。**首版的 A 组（静默 P0）与 B 组（装配缺口）已全部闭合**；E2/E3 经再复核**改判为误读**（首版断言抄了 doc comment、只查了函数调用方而没查表的消费者），单独成节留下「怎么误判的」这个证据。D5（验收链路）同日**全部闭合**——修掉了「步骤全跳过却报通过」的假绿缺陷、补上了端口暴露覆盖文件，并顺带发现 `up.sh` 从未真正启动过拓扑（警告函数在 `set -e` 下返回非 0）。D2/D3（Helm Secret 契约与集群 profile）同日闭合，并顺带发现 `replicaCount: 2` 会让两个 scheduler 以同一 holder 拿到同一个 fencing token（**双 leader 且互相无 fencing**）。**D 组现只剩 D1**（Nebula 进编排，已降为产品决策）。当前剩下的几乎全是 C 组（设计能力零命中）与 E 组两处有意保留的取舍，逐条带 file:line 与建议补齐顺序。排期前请以再复核版为准——首版清单已不反映现状 |
| **[`2026-09-20-cluster-multi-agent-coordinator-fleet-design.md`](./superpowers/specs/2026-09-20-cluster-multi-agent-coordinator-fleet-design.md)** | **集群模式多智能体协同 §24**（**P6a–P6f 已落地**，另有第二轮五路并行收尾）：协调者一等角色（只收汇报/不执行/低 effort）、两档成员（Worker 一次性 / Thread 可续跑）、Fork 前缀复用与工作目录隔离、项目决策记忆（append-only + supersede）、动作放行三档（AUTO/REVIEW/DENY，分类器**只收窄**）、注意力路由看板、组合正确性闸门、异构审查者。含与文章的**偏离清单**（云沙盒、PR 工作流、厂商配额、`Workflow` DSL 等显式不采纳） |
| **[`2026-08-29-task-control-and-dispatch-design.md`](./superpowers/specs/2026-08-29-task-control-and-dispatch-design.md)** | **业务控制面 §23**（P5a–P5e 已落地）：统一 Worker（人/Agent 同尺）、五维归一化派单与置信度分档、任务/Run 拆分与评审闸门、证据链汇报（stale fail-closed）、集群派单与本机多智能体入口。含**外部研究稿的选型映射护栏**（§1：Kafka/NATS/LiteLLM/Volcano 等一律不采纳）与 Agent 授权死路径缺陷（§2.3） |

### 集群正确性与部署验收记录

| 文档 | 内容 |
|------|------|
| [`cluster-assessment-2026-11-05.md`](./cluster-assessment-2026-11-05.md) | 基线 `bf105cd` 的整改前评估，保留问题证据与验收判据 |
| [`cluster-remediation-2026-11-06.md`](./cluster-remediation-2026-11-06.md) | 本轮调度、执行恢复、日志、协作存储与部署整改，实际验证结果及生产边界；升级前并读部署回滚说明 |

## 二、阅读路径

| 目的 | 路径 |
|------|------|
| **快速对齐全局**（30 分钟） | `architecture` §0 决策快照 → §3 分层与三平面 → §15 二十条硬规矩 |
| **实施前风险对齐** | `design-review` 第一章（5 条 P0），再回看 `architecture` 对应章节 |
| **准备落地排期** | `roadmap` §16 **并读** `design-review` §5.2（两种顺序，见下方决策状态） |
| **查名词边界** | `architecture` §14 术语精确定义 |
| **查选型理由** | `architecture` §13 选型总表（含已否决备选） |
| **理解 dsh 能给什么** | `architecture` §2 dsh 原生机制 → 上游 `deepseek-harness/docs/architecture.md`、`capability-seams.md`、`cordis-primer.md`（**只读**） |

## 三、最终技术栈一览

```text
内核:        dsh (Cordis) — 零侵入
注册/配置:   Nacos（收敛 etcd + NATS + ConfigDistributor）
消息/A2A:    RocketMQ（事务/延时/幂等）
策略/凭证:   OPA (Rego) / Vault
可观测:      OTel + Prometheus + Grafana + Loki
编排:        Kubernetes + Helm
数据:        PostgreSQL(OLTP/主库) · Doris(OLAP) · Nebula(图/血缘) · Milvus(向量/RAG 召回)
             · MinIO(对象存储:日志冷层/制品/Milvus 后端) · Redis Cluster(热/限流) · TiDB/CRDB(联邦,待决)
知识库:      图 + 向量双 seam —— ctx.knowledge.graph(Nebula) + ctx.knowledge.vector(Milvus)
推理:        dsh 原生 ctx.llm + 批处理网关
网关:        全栈 Go 自研（边缘/LLM/连接器/终端 + 东西向 Seam Proxy），无 APISIX/Envoy
语言:        统一 Go 1.22+（Rust 仅局部热点）
协同多端:    React/TS 终端 + 复制式 SessionEvent 日志事件汇
```

## 三·补、部署形态

| 形态 | 载体 | 组成 | 用途 |
|------|------|------|------|
| **Local Desktop** | Rust/Tauri 桌面包 | SQLite + 本地 DSH worker；不启动任何网络中间件 | 个人工作台、本机 Agent、离线技能 |
| **Standalone** | 本地 Docker / 生产单机 | 同引擎单节点：PG·Redis·MinIO·Milvus·RocketMQ·Nacos | 私有化小规模、POC 转正 |
| **Cluster** | 本地 Docker（缩微）/ 生产 K8s | 完整分布式；**本地缩微 = 自研服务多实例 + 中间件单实例** | 生产；**本地用于调试分布式行为与故障注入** |
| **Legacy Local-lite** | `compose.local.yml` | PG + Redis + Embedding | 仅开发/CI 集成测试，不是产品发行形态 |

- **形态 × 载体是两轴**：本地可以运行服务器 Standalone/Cluster 拓扑，但那是开发验收，不等于本地单机产品；本地单机必须走 `platform/desktop`。
- **迁移界线**：Local Desktop → Standalone 是**导出/重装**（不承诺 SQLite 数据在线迁移）；Standalone → Cluster 是**单向在线升级**（`architecture` §13.2.7）。
- **能力缺失显式拒绝**：Local Desktop 无向量、OLAP、图能力时 seam 返回 `CapabilityUnavailable`，**不得用 SQLite 模拟**。

详见 `architecture` §13.2。

## 四、决策状态

### 已定案（不再讨论替代方案）

> 评审中原有的「改用其它产品／先用小的顶一顶」类建议已按决策清除，仅保留「怎么做好」的要求。

| 议题 | 决策 | 随之而来的义务 |
|------|------|---------------|
| 向量检索 | **Milvus**（`ctx.knowledge.vector`） | `architecture` §5.4 完整设计；`review` T6 四项义务（依赖边界封死 / Provider 层 realm 强制过滤 / 向量–源一致性 / embedding 版本化） |
| 对象存储 | **MinIO**（`ctx.datastore.object`） | 桶按 realm 隔离、生命周期分级、纠删码多节点部署；**对象存储 seam + 附件 + storage→sql KV 已落地（P2b 项 10/11/12，2026-08-26）**——`@lumo/object-store` 插件注册 `ctx.objectStore`（realm 前缀隔离 / 内容寻址 sha256 / 缺对象 undefined / 不可达 fail-closed）+ `ctx.spillStore` 收敛（溢出内容对象化，跨节点 resume 任意节点取回）；**附件后端（项 10）**：`@lumo/attachments` 的 MinIO 版 `AttachmentStore`（save→ref 是 `<realm>/content/<sha256>` 对象键、同内容同键幂等、读回 digest 校验、NOT_FOUND/CORRUPT/INVALID/fail-closed，键规则锁在 `shared/seam-contracts/attachment.ts`）；**storage→sql KV（项 12）**：`@lumo/storage` 的 PG KV 后端（`PgStorageBackend implements StorageBackend`，`ctx.storage` 收敛到 `ctx.datastore.sql`，与 sqlite 跑同一份 dsh 契约套件，真 PG 全绿）（[`specs/2026-08-26-object-store-design.md`](./superpowers/specs/2026-08-26-object-store-design.md)） |
| 网关 | **全栈 Go 自研**（边缘/LLM/连接器/终端 + Seam Proxy） | `review` R3 的能力清单（抗攻击/弹性/证书/热加载原子性）+ **压测、SLO、故障演练三项上线门槛**；**LLM 网关首切片已落地（P2a 起始项，2026-08-26）**——OpenAI 兼容流式/非流式、provider+费率表、计量单截面跨网（emitter=llm-gateway，与 RocketMQ 计量流全链联测真 broker 收账）、双树执法 Go 镜像（[`specs/2026-08-26-llm-gateway-design.md`](./superpowers/specs/2026-08-26-llm-gateway-design.md)）；限流/batch/路由链/集群形态显式外 |
| 数据层构成 | **PG + Doris + Nebula + Milvus + MinIO + Redis** | `review` T3 的运维准入条件（专职人力 / 容量基线 / 备份恢复演练 / schema 演进 / 降级预案） |
| 制品注册表 | **职责三分：原始字节→内容寻址对象存储、元数据/签名/依赖图→PG、灰度规则→Nacos**。硬约束是 **PG 是索引不是真相源**——执法只认按 digest 取回的原始字节，PG 元数据不得作为任何执法判断的输入 | `architecture` §6.1 已修订；实现见 `platform/control-plane/registry`；**Provisioner 已落地**（plan → digest blob → 二次校验 → 原子安装 → install-state），OPA/Vault/Nacos 适配面已接入；实现边界与验证见 [`implementation-status.md`](./implementation-status.md) |
| Seam 可远程化边界 | **分级表是准入判据的唯一真相源，未定级即拒绝**。§4.1 原文「任意 seam 可远程化」已收窄：杠杆来自平台新增的能力 seam，不来自搬迁 dsh 原有 seam——白名单里没有一个 dsh 原生 seam，这是结论不是遗漏 | `architecture` §4.1.1–§4.1.2；实现见 `platform/shared/seam-contracts/remotability.ts` + 三道闸，设计说明 [`specs/2026-08-24-seam-remotability-design.md`](./superpowers/specs/2026-08-24-seam-remotability-design.md)，含实现顺序 P2a–P3；**行 5（`ctx.subagents` 跨节点委派）已落地（2026-08-27）**：one-shot spawn 切片——承载节点 `@lumo/subagent-host`（HTTP 放置面）+ 父节点 `@lumo/subagent-remote`（Scheduler 放置 → 承载 start → 回调结集 → 终态上报），真 dsh 双进程冒烟全绿（`dsh-plugins/subagent-remote/smoke-parent.ts`）；fork/continuable seed 传输、预算联动放置随后续切片（P2c）；**行 6（`ctx.jobs` 句柄虚拟化）已落地（2026-08-27）**：`@lumo/job-control` 把 `JobRef=(sessionRef,node,jobId)` 的授权/幂等 dispatch 落进共享 PG command mailbox，目标节点才消费并调用本地 `ctx.jobs.kill`；`job/started|finished` 同库 append-only 事件流是跨节点读侧真相，`status` 不触发本地动作。恢复的重派/resume 决策仍归 R2；**行 13 的扇出接线已落地（2026-08-27）**：agent 角色用 id-targeted patch 把既有 worker-thread FlowEngine 的 provider 改为 `lumo-remote`，真实 `agent()` 经 `ctx.subagents` 路由到 Scheduler/承载节点；独立 Go FlowEngine 已补齐 DAG 拓扑执行、事件 outbox/TriggerBus 和运行幂等记录，断点续跑与跨服务 RocketMQ 仍是生产增强项；**行 9 本地快照切片已落地（2026-08-27）**：`@lumo/skill-local` 仅注册启动时路径/allow-list/frontmatter/digest 均校验通过的本地 SKILL.md 正文；启用快照后 `dsh-node` 关闭可变 filesystem provider，重放不读取远端或项目/用户目录。Provisioner 已补齐计划下载、digest 复核、原子安装和 install-state；签名策略、reconcile/心跳与发布环境接入仍待完成；**行 3/行 4 已收口（2026-08-27）**：复制日志读面 staleness 信封（`ctx.sessionLogQuery.queryWithStaleness`——显式 stale 不返半截）+ 辅助标题调用经 `ctx.llm` 与主循环同一路由面（title-route.spec 四断言），P2a 读面侧收官（行 2 全量 / 行 3 / 行 4 验证切片 / 行 5 切片一形态 / 行 6 实现） |
| 成本归因与预算策略 | **单截面只保留为 token 截面**（B2 明确要求保留）；成本走并行事件流：`cost_type` 闭集 + trace 归因 + 单一写入者。预算树三档行为（软限额/透支/硬停），默认退化与今天一致 | `architecture` §6.4；实现见 `platform/shared/seam-contracts/{cost-events,budget-policy,metering}.ts` + `platform/dsh-plugins/metering`；PG 双树预算、outbox、台账列单源化、RocketMQ 发布/消费均已落地；查询面为 `control-plane/usage-ledger/internal/analytics` 的**只读 PG 日聚合**（`GET /v1/usage/aggregate`），原「PG → Doris cube → 查询」链路已于 2026-09-14 按决策移除 |

| 第五类制品·用户自定义流程 | 用户在项目内定义私有流程（DAG + 防环护栏），FlowReview 审核提升（manager/admin 且非作者——职责分离），audience 定向分发（roles/depts/users，空集恒假），版本快照与回滚（approve 同事务快照，回滚=重指不改写） | `architecture` §11 后半；实现见 `platform/control-plane/flows` + 契约 `shared/seam-contracts/flows.ts`；**制品层与最小执行层已落地**（FlowEngine 拓扑执行、已发布快照运行 API、TriggerBus），LLM 流程生成与编辑器仍属于前端产品增强 |
| 项目与预算树（N3 拍板） | **项目 = 并行预算树**（2026-08-26 定案）：一次调用同时扣用户树与项目树，任一超限即拒；双树同事务扣减为 TS metering 既有已测行为（口径升格），项目树治理面（创建即种子 `budget_trees kind='project'`）由 projects 服务承担 | `architecture` §6.4/§11.1/§22；实现见 `platform/control-plane/projects` + 契约 `shared/seam-contracts/projects.ts`，设计说明 [`specs/2026-08-26-project-workspace-design.md`](./superpowers/specs/2026-08-26-project-workspace-design.md)；**§11.1 首切片已落地**（项目实体/生命周期/成员角色/用量聚合，真 PG 全绿） |

### 仍待拍板

> 2026-08-27 实现补充：FlowEngine 已包含已发布快照执行、事件入口、持久 outbox worker、自动化绑定和运行幂等记录；Provisioner、Vault/OPA、Nacos、Milvus/Nebula、项目控制面、yrs CRDT 内核、Helm/Cluster compose 与统一基础 Prometheus 指标也已进入仓库。生产级跨节点联合演练、Scheduler 高级公平/抢占策略、OTel 业务指标、供应商级 MCP/OAuth 和完整前端验收仍见 [`implementation-status.md`](./implementation-status.md)。

| # | 议题 | 待决内容 | 出处 |
|---|------|---------|------|
| 1 | **落地首切顺序** | **基础设施顺序已完成，后续按垂直闭环组织**。Nacos、网关、连接器、DAG 均已建成；后续以真实业务闭环推进，不再把两种顺序作为未决分歧。 | `roadmap` §16.3 vs `review` §5.2 |
| 2 | **是否引入 TiDB/CRDB** | 规范自标待决；视多集群联邦需求。**后加远比先加后拆便宜**，建议保持待决 | `architecture` §13.3 |


## 五、评审缺口补齐记录

`design-review` §5.3 曾列出 5 项规范缺口；以下记录保留原始评审出处，同时标明当前补齐状态：**安全模型/威胁模型**（尤其提示注入）、**测试与验证策略**、**故障模式目录与降级预案**、**SLO 与容量模型**、**迁移与回滚**。

> **进度（2026-08-24）**：第 1 项**安全模型/威胁模型**已补为 [`architecture.md`](./architecture.md) **§18**（资产与信任边界、提示注入结构性防护三件套、明确不做的事、未覆盖清单），实现见 `platform/dsh-plugins/provenance`。
> **进度（2026-08-26）**：其余 4 项已全部补齐——**§19 测试与验证策略**（契约双实现、会话日志确定性重放、混沌注入清单、压测规范）、**§20 故障模式目录与降级预案**（D-Refuse / D-Degrade / D-Continue 三姿态 × 18 行目录）、**§21 SLO 与容量模型**（首个数字化章节：并发/延迟/可用性/计量/恢复目标 + 三形态容量模型，目标值以压测与演练为校准）、**§22 迁移与回滚**（dsh 升级、形态迁移、schema 演进规范、不可逆清单）。原始清单保留不删，以便追溯评审出处。

## 六、历史文档

早期 15 篇 addendum 已于重构时删除——其内容 **100% 已并入 `architecture.md`**，保留只会造成口径冲突（早期几篇仍含 `etcd/NATS/ConfigDistributor/APISIX/Envoy` 等**已被推翻**的写法）。

如需查阅原文，从 git 历史取回：`git show 798c37c:docs/<原文件名>`

| 原文档 | 主题 | 现对应章节 |
|--------|------|-----------|
| `deepseek_harness_distributed_design.md` | 总体架构 | `architecture` §1–§4 |
| `deepseek_harness_data_layer.md` | 数据层 | §5 |
| `deepseek_harness_agent_scheduling.md` | 调度面 | §6.2、§7 |
| `deepseek_harness_async_multiterminal.md` | 异步 + 多端 | §8.1、§8.2 |
| `deepseek_harness_registry_bigdata_flow.md` | 注册 + 流程化 | §6.1、§9 |
| `deepseek_harness_connectors_rbac_distribution.md` | 连接器 + RBAC + 分发 | §10 |
| `deepseek_harness_tech_architecture.md` | 技术架构总纲 | 全文整合 |
| `deepseek_harness_nacos_rocketmq_a2a.md` | Nacos + 自动安装 + RocketMQ | §6.1、§6.5、§8.3 |
| `deepseek_harness_token_metering.md` | Token 计量·归因·配额 | §6.4 |
| `deepseek_harness_user_flow_distribution.md` | 用户流程 + 定向分发 | §11 |
| `deepseek_harness_tech_definitions.md` | 术语精确定义 | §14 |
| `deepseek_harness_tech_selection.md` | 技术架构选型 | §13 |
| `deepseek_harness_gateway_tech_selection.md` | 网关技术选型（原含 APISIX/Envoy） | §12（已修订为全自研） |
| `deepseek_harness_lang_selection.md` | 自研语言选型 | §12.3 |
| `deepseek_harness_gateway_no_apisix.md` | 网关全自研修订 | §12 |

## 七、产品导览与物料

[当前图文手册与截图](./guide/README.md)按本地工作、资料创作、团队交付和运维组织。[早期单机导览与推广素材](./guide/README.md#早期导览与宣传素材)单独保留。
