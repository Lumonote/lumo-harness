# 当前开发完成度与补充功能复核

复核日期：2026-12-08。代码基线：`81355012fd823ec8e83be7ea8854fdfeab551387`（`feat(platform): implement Orca P1-P4 features and desktop acceptance`）；同时检查前一提交 `27a5f71` 的六项场景串联。本报告根据本地代码和交付证据核对，不把参考项目的历史介绍作为当前产品事实，也没有验证 Orca 上游的最新状态。

**2026-12-10 当前状态以[发布验收清单](./current-readiness-2026-12-10.md)为准。** 本文保留 12 月 8 日历史分析，不是本周可直接执行的功能 backlog。

**2026-12-09 更新：下面第 1–5 节保留 12 月 8 日整改前的分析与当日证据，不再作为当前未完成清单。** 自动化管理/CI 诊断/Bot 记忆、工作区成果/Diff 评论、创作成果登记、群组能力匹配、远程 ACP 续跑和共享容量均已有后续实现。当前功能状态、4187 项全量回归及剩余真实环境验收见[续开发验证](./continuation-verification-2026-12-09.md)；不可再将下文的“待补”直接作为现状。

12 月 8 日复核认为最需要补充的是“已存在机制之间的产品闭环”：从群组/任务直接找到成果、从代码成果进入审阅和交付、从自动化异常进入可操作的恢复流程。八项 Orca 借鉴能力已经有实际实现，不能再笼统列成“尚未开发”；但现有交付也不能等同于全部生产场景已经验收。

## 1. 已实现的范围

下表的“已实现”只表示代码链路存在，实际外部环境验收另见第 4 节。行号以本次复核基线为准。

| 能力 | 已有实现与证据 | 仍有边界 |
| --- | --- | --- |
| 统一工程门禁 | `platform/tools/check-changed.mjs`、`platform/control-plane/check-changed.sh`、`.githooks/pre-commit`；配置说明见 `docs/orca-adapters-quality-2026-12-08.md:17` | 最近交付没有最终一次全平台零失败结果；活服务用例存在跳过 |
| CI 修复回路 | `platform/control-plane/flows/internal/engine/agent_trigger.go:24`；`platform/dsh-plugins/agent-teams/src/automation-trigger.ts:47`；复用持久 Thread runner | 已有去重、同会话续跑、成功停止和次数限制，缺长期运营和异常处理入口 |
| Adapter 能力注册与调度 | `platform/shared/seam-contracts/adapter-manifest.ts:4`；`platform/control-plane/scheduler/internal/catalog/adapters.go:36`；`platform/dsh-plugins/acp-engines/src/remote-executor.ts:16` | 能力可筛选，速率字段仅元数据；远程 ACP 仍为单次执行 |
| Worktree 隔离 | `platform/dsh-plugins/subagent-host/src/worktree-lease.ts:28`；`platform/dsh-plugins/subagent-host/src/run.ts:118` | 创建/复用租约与保留成果已实现，缺工作区成果管理和交付接线 |
| 卡死检测与受限恢复 | `platform/dsh-plugins/subagent-host/src/runtime-resilience.ts:88`；`platform/dsh-plugins/subagent-remote/src/provider.ts:158` | 仅能对已确认停止且无工具权限的 handoff 自动重试；不能宣称任意编码任务无损迁移 |
| 外部 Bot 与历史切片 | `platform/control-plane/flows/internal/bot/external.go:31`；`platform/dsh-plugins/agent-teams/src/automation-trigger.ts:23` | Slack/GitHub ingress 已实现；历史引用由调用方提供，尚非自动维护的 Bot 长期记忆产品 |
| 电源暂停/恢复 | `platform/dsh-plugins/subagent-host/src/runtime-resilience.ts:44` | 原生 Agent 的暂停/恢复存在；ACP 无等价恢复协议，未完成真实系统休眠验收 |
| Diff 归因与查看 | `platform/dsh-plugins/session-log/src/diff-annotator.ts:33`；`platform/dsh-plugins/lumo-ui/src/client/diff-review-panel.tsx:21` | 原生编辑工具快照可查看；不是完整仓库 diff、行内评审或 ACP 改动审计 |
| 资料到创作会话 | `platform/dsh-plugins/lumo-ui/src/client/creative-handoff.ts:17`、`:52` | 资料版本和权限复核已接入，实际成果完成状态和跨设备成果目录尚未闭环 |
| 场景化群组、业务流程和调度 | `docs/plans/2026-12-06-scenario-completion.md:7` 对应实现；群组模板见 `platform/dsh-plugins/acp-engines/src/room-scenarios.ts:8` | 场景模板已存在；群组引擎默认分配与正式能力调度仍未统一 |

## 2. 建议优先补齐的功能

这里的 P0/P1/P2 是本次后续工作的建议顺序，不覆盖历史 Orca 计划中的阶段编号。P0 表示发布前必须确认的交付证据，P1 表示直接影响日常使用的功能，P2 表示规模化和进一步完善。

### P0：补齐最终版本的真实链路证据

这是验收缺口，不是新增功能清单。最近的全平台 Vitest 记录为 4100 通过、3 失败、385 跳过；三项失败已独立复测通过，但没有再跑一次最终版本的全量零失败测试（`docs/orca-implementation-2026-12-08.md:146`）。活库、真实账户、跨节点和系统电源事件也有明确未验收记录。

下一步：固定提交后补跑完整回归；为新增 Registry TTL、Scheduler hung assignment、Collaborator 轮次读取配置独立 PostgreSQL；在隔离项目完成一次真实 GitHub 失败 → 修复 → 检查通过、一次真实第三方 ACP 执行、一次真实群组协作产物验收。系统休眠与其他平台作为独立验收项。

本轮还发现本机依赖准备不一致：`platform/dsh-pin.json` 锁定 `dsh-v0.2.3-alpha.2`，实际只读上游 checkout 为 `dsh-v0.2.3-alpha.4`，部分 `lib/` 仍是旧版静态构建。`check:changed --scope=ts` 的工具测试结果为 107 通过、1 失败、1 跳过；失败项是 `lumo-ui-build.test.mjs`，报 `GlobalStandardProps.input`、`shell.overlay`、`conversation.input.dock` 和 `ComposerDockProps` 不匹配（均位于本轮未修改的 `src/client/index.tsx`）。因此应先在隔离构建环境按 pin 准备一致的上游源码和产物，再验收桌面包；不能把当前混合环境的浏览器通过当成已兼容 alpha.4。此次未切换或修改上游源码，也未把声明降为 `any` 来绕过检查。

验收条件：每项保留执行环境、提交 SHA、命令、通过/跳过计数、请求/回执关联 ID；真实改动必须能回到对应任务和产物。fixture 浏览器通过只证明界面行为，不能替代这些证据。

### P1-1：自动化 binding 生命周期与异常待办

**状态：底层执行已实现，管理闭环待补。** binding 仍来自部署配置；服务只注册接收事件入口。`automation-trigger.ts:69` 禁止已有 binding 改绑，`:85` 拒绝 active/uncertain 时继续执行，`:86` 在 1000 条回执时拒绝新事件，`:94` 按 binding 累计修复次数（默认 3）。这些限制保护幂等，但目前没有对应的 binding 归档、轮换、预算变更及准入前中断处置产品接口。

不应直接删回执或重置计数。应增加带权限与审计的 binding 列表、运行状态、剩余预算、关联 Thread/Flow、回执核对、归档及创建后继 binding；将 `uncertain`、`limit-reached` 和容量耗尽进入现有“我的待办”。准入前中断与“工具已经执行但响应丢失”需要分别证明，不能一律提供“重试”按钮。

验收条件：覆盖准入前崩溃、执行后丢响应、重启、重复事件、并发事件、累计额度耗尽与 1000 条边界；核对不重新执行工具，轮换保留历史关联且不能靠切换 CI run ID 绕过预算。

证据：`platform/dsh-plugins/agent-teams/src/automation-plugin.ts:18`、`:51`、`:95`；`platform/dsh-plugins/agent-teams/src/automation-store.ts:15`、`:44`；`platform/dsh-plugins/agent-teams/src/automation-trigger.ts:69`、`:73`、`:85`、`:94`。

### P1-2：Worktree 成果与已有审核/草稿 PR 链路连接

**状态：隔离已实现，成果生命周期待补。** `worktree-lease.ts:73` 检查脏目录并保留，`:77` 保留提交分支；`run.ts:214` 释放工作区时只写原生会话插件记录并记录日志。ACP 分支不创建该原生 child，因此不能假定它也拥有同样的会话租约记录（`run.ts:124`、`:161`、`:216`）。当前成果不应要求用户登录承载节点翻日志寻找。

增加任务关联的 lease/branch/commit/dirty 状态与成果清单，在任务、群组和交付页直接进入；将 worktree 产物转换为已有受控仓库评审所需的清单和证据，再复用现有草稿 PR 发布流程。项目已有草稿 PR 能力，不能把它误报为完全缺失：`cluster-panels.tsx:882` 的 TaskEvidencePanel 已包含发布和回执核对。

验收条件：两个并行任务各自修改文件且互不污染；未提交成果和已提交成果都可在界面定位；ACP/原生结果一致；重启后仍可发现；审核后可发布草稿 PR，回执丢失只核对；清理须检查未提交变更及当前租约身份。

证据：`platform/dsh-plugins/subagent-host/src/worktree-lease.ts:40`、`:73`；`platform/dsh-plugins/subagent-host/src/run.ts:124`、`:214`；`platform/dsh-plugins/lumo-ui/src/client/cluster-panels.tsx:892`、`:905`、`:929`。

### P1-3：从“Diff 查看”补成可操作的审阅

**状态：归因查看已实现，评审工作流待补。** 当前手填会话 ID 后读取；整个组件没有评论、处理意见、关联任务跳转或批准/退回动作（`diff-review-panel.tsx:43`）。采集仅识别指定 edit/write 工具，不包含 shell 或 ACP 自身改动（`diff-annotator.ts:12`、`:40`）。`diffLines` 只折叠相同前后缀，中间所有内容整体视为删除和新增，多个分散的小改动容易显示成大块变化（`:9`）。

优先从当前会话、群组成员任务和交付证据自动带入 session；增加按文件/调用筛选、真正的多个 diff hunk、评论与已处理状态。ACP/shell 变更应由工作区基线和任务结束快照采集，并保留准确来源，不能伪称原生逐工具归因。将审阅决定接到已有交付审核，而非另建一套无关审批。

验收条件：从群组任务一键打开正确 diff；两个不相邻修改展示为独立块；评论绑定版本且版本变化后失效或明确提示；原生、ACP、shell 的来源范围清楚；权限切换与会话切换不显示旧数据。

证据：`platform/dsh-plugins/lumo-ui/src/client/diff-review-panel.tsx:9`、`:31`、`:46`、`:50`；`platform/dsh-plugins/session-log/src/diff-annotator.ts:12`、`:74`、`:108`。

### P1-4：CI 失败上下文自动补全及关联到具体提交

**状态：签名事件、授权和执行回路已实现，诊断上下文待补。** GitHub workflow 事件目前只带名称、结论、URL；check 事件使用 output title/summary/text。现有代码没有在 ingress 自动拉取完整 job 日志，也没有把 head SHA、PR、失败 job/step 构造成标准 CI 证据。运行器可以通过既有批准 Connector 获取日志，但这依赖预配置，不应把“收到失败事件”当成“已具备充分修复上下文”。

补充已授权仓库的 CI 日志读取和裁剪节点，固定 repo/run/head SHA 关联，明确失败 job/step，记录读取失败和过期提交；在 Flow/任务界面显示修复轮次与实际检查结果。

验收条件：以真实 workflow_run webhook 触发，不手工粘贴日志也能定位失败；提交已变化时不修复错误版本；无读取权限时进入可操作待办；事件重复投递不会新增修复轮次。

证据：`platform/control-plane/flows/internal/bot/external.go:94`、`:122`、`:153`；`platform/control-plane/flows/internal/engine/agent_trigger.go:54`；`docs/orca-implementation-2026-12-08.md:125`。

### P1-5：创作成果登记与跨设备继续编辑

**状态：资料到会话已实现，正式成果回执待补。** `creativePrompt` 通过提示要求模型保存可编辑文件、预览和 `sources.json`；`CreativeReceipt` 没有完成状态、实际文件、版本或内容摘要字段，且在发送草稿时写入 localStorage。它目前是“创作会话入口”，不是已生成产物的权威回执。打开历史还依赖当前原生会话列表中已包含该 session。

在真实工具/产物事件后登记成果清单、来源版本、状态、会话及项目；把历史索引保存到现有项目/会话服务，localStorage 仅作缓存。报告/PPT 的原文件、预览与导出应成组关联，支持失败解释、继续编辑和版本更新。

验收条件：发送后尚未生成时只标记“进行中”；生成失败不出现“已完成”；刷新、换设备仍能找回成果；打开文件和会话回链一致；修改后来源版本及文件版本同步更新。

证据：`platform/dsh-plugins/lumo-ui/src/client/creative-handoff.ts:21`、`:29`、`:35`、`:43`、`:59`；`platform/dsh-plugins/lumo-ui/src/client/knowledge-creation.tsx:30`。

### P2-1：群组角色选择真正消费 Adapter 能力

**状态：群组模板和远程能力放置各自实现，二者仍未统一。** 群组默认按可用引擎顺序轮流分配角色；提交时验证启动入口可用；场景技能按安装名称交集匹配。这比硬编码不可用工具更可靠，但不是按 `codeEdit/webSearch/computerUse`、额度和角色目标选择执行器。

为场景角色声明必要/可选能力，展示“为什么选这个引擎”和缺失能力；将创建时的选择与执行时握手结果一致校验。不要用角色提示词中的“研究员”推断引擎有网页搜索工具。

验收条件：缺少 codeEdit 的引擎不自动分配给必须编辑代码的角色；技能缺失和引擎能力不足分别显示；手动选择得到保留；能力失效时提供替代选择并阻止不满足必要能力的执行。

证据：`platform/dsh-plugins/acp-engines/src/room-scenarios.ts:26`、`:32`；`platform/dsh-plugins/lumo-ui/src/client/role-room-create.tsx:19`、`:27`、`:47`、`:81`；`platform/control-plane/scheduler/internal/catalog/adapters.go:99`。

### P2-2：远程 ACP 持续任务与暂停恢复

**状态：一次性远程 ACP 执行已实现，持续会话语义尚未实现。** `remote-executor.ts:22` 明确拒绝 handoff/recovery seed 及无法映射的原生权限配置，`:24` 拒绝 continuable/persona/toolFilter，结束后 `:69` 终止引擎。这个拒绝是正确边界，不能通过简单删除校验“补齐”。

下一步按 adapter 的真实能力提供 durable session/load-session 映射、权限确认桥接、取消回执及断线恢复；不支持的能力继续明确禁用。先选一个有稳定恢复协议的真实 CLI 做完整闭环，再扩充适配器数量。

验收条件：服务端重启和浏览器断线后只恢复同一会话；权限请求可回到授权人且不可自动批准；取消最终停止；不支持 loadSession 的引擎不能标为可恢复。

证据：`platform/dsh-plugins/acp-engines/src/remote-executor.ts:21`、`:30`、`:58`、`:69`；`docs/orca-adapters-quality-2026-12-08.md:97`。

### P2-3：共享冷却、Adapter 额度和可观测性

**状态：单进程退避已实现，跨副本协调未实现。** Provider tracker 的状态保存在进程内 Map；`Gateway.Usage` 存在，但代码检索只发现测试调用。Adapter manifest 声明 rpm/concurrentSessions，Scheduler 读取结构只包含 ID 和 capabilities，未消费 rateLimits。

复用现有 Redis/治理额度层实现跨 Gateway 的冷却与 adapter 并发约束；增加不包含凭证的 provider/adapter 状态、限流原因、重试时刻和失败趋势。仅对多副本部署启用共享协调，不要求桌面单机引入额外服务。

验收条件：两个 Gateway 副本对同一账号共享冷却；不同凭证额度隔离；重启不会立即冲破上游限流；adapter 并发声明能影响准入而不只是显示文字。

证据：`platform/control-plane/llm-gateway/internal/gateway/provider_usage.go:21`、`:28`、`:36`、`:88`；`platform/shared/seam-contracts/adapter-manifest.ts:10`；`platform/control-plane/scheduler/internal/catalog/adapters.go:77`。

### P2-4：Bot 记忆选择与恢复状态产品化

**状态：安全读取历史切片及原生恢复机制已实现，自动记忆维护和恢复入口待补。** 跨会话历史仅在事件显式携带 `memory_ref` 时读取；Slack/GitHub ingress 当前不产生它。跨集群引用明确拒绝。本轮 runtime 的恢复资格和部分重试链仍在进程内；休眠遇到不确定工具效果时暂停并写日志，而不是向用户说明下一步。

增加每个 Bot 的获准历史范围、摘要/记忆修订和可审阅来源，按触发构建 bounded memory；将挂起原因、checkpoint、未知副作用和后续处理接到现有恢复待办。跨集群记忆涉及架构待决事项，优先完成同项目/同集群，不应作为普通缺陷直接实现。

验收条件：用户能看到本次引用哪些历史、撤销后下次触发不再引用；进程重启后仍能查询恢复链；不确定外部效果必须核对后恢复；不能重复已经完成的操作。

证据：`platform/dsh-plugins/agent-teams/src/automation-trigger.ts:23`、`:98`；`platform/control-plane/flows/internal/bot/external.go:80`、`:153`；`platform/dsh-plugins/subagent-host/src/runtime-resilience.ts:27`、`:65`；`platform/dsh-plugins/subagent-remote/src/provider.ts:158`。

## 3. 群组模式本轮修复

本轮已修复生产组件与样式，保留现有群组协作协议和操作入口：

| 问题 | 修复 |
| --- | --- |
| 280px 成员侧栏把提及、会话、上下移动和设为主导挤在同一行 | 会话操作和发言顺序分行，使用原生按钮，支持长成员名和模型名换行 |
| 只按窗口宽度响应，桌面打开侧栏后聊天区变窄仍保留双列 | 按实际聊天列的 container 宽度切换委派布局、工具信息和输入控制排版 |
| 窄屏两个下拉框、附件、项目与发送按钮相互挤压 | 对话方式与成员选择成为一组，窄聊天列独占一行，发送/停止保持可见 |
| 每轮委派概览与完整回复重复占据大量空间 | 已完成的委派默认收起，保留成员数量、完成进度及展开详情 |
| 较长工具记录持续铺开，状态难以扫读 | 已完成的长记录默认收起；运行、等待、失败及未知状态保留展开，并显示真实计数 |
| 全局表单规则覆盖输入框，出现双边框和拖拽手柄 | 降低群组通用控件规则优先级，并明确聊天输入框的边框、焦点、背景和 resize 行为 |
| 项目名是 flex 文本节点，长名称无法正确省略 | 使用独立文本节点容器，保留完整路径提示与可读省略号 |
| 成员详情内嵌会话可能顶出弹层 | 明确关闭按钮行与可收缩内容行，约束内层滚动 |

主要文件：`role-room.css`、`role-room-conversation.tsx`、`room-delegation.tsx`、`room-tool-rows.tsx`、`agent-chat.css`、`chat-composer.tsx`，均位于 `platform/dsh-plugins/lumo-ui/src/client/`。工具分组测试新增手动展开保持、真实状态计数、`running` 别名和未知状态不被隐藏等行为验证。

新增 `platform/tools/group-ui-acceptance.mjs` 和多人群组 fixture，覆盖 1440×1000、900×760、390×844 的群组消息、委派展开、工具展开、接力输入、成员侧栏、群组设置、执行中状态共 21 项。验证页面/子容器无横向溢出，输入与发送/停止按钮在视口内，Esc 关闭后焦点返回，图标有实际内容，输入框 `border=0` 且 `resize=none`。验收 fixture 复用真实组件、上游已构建原生样式及图标资源，替换 API 为确定性数据；不创建真实群组或调用模型。原有手写按钮样式和缺失图标会制造不准确截图，已一并修正。

以上群组能力匹配建议仍是后续功能工作，不等同于本次样式修复；本次浏览器结果也不替代原生桌面壳和真实多模型协作验收。

本轮最终验证结果：

| 检查 | 结果 |
| --- | --- |
| 全部 `lumo-ui` Vitest | 187 个测试文件、1565 项测试通过，0 失败 |
| 群组浏览器验收 | 21/21 通过；页面异常、未实现的 fixture 读取和意外写入/外部请求均为 0 |
| fixture 编译契约与既有数据测试 | 分别 1/1、9/9 通过 |
| 客户端与平台 TypeScript `--noEmit` 检查 | 通过；不替代干净环境的桌面声明构建 |
| 工程 guards | 通过；保留已有迁移登记、文件体积和颜色规则警告 |
| `check-changed --scope=ts` | **未全部通过**：工具测试 107 通过、1 失败、1 跳过；桌面构建类型不兼容，详见 P0 |
| `git diff --check` 与上游只读检查 | 通过；上游 tracked 文件无改动，版本 `dsh-v0.2.3-alpha.4` 无 `-dirty` |

本机证据保存在忽略的构建目录，不纳入版本控制：[浏览器验收 JSON](../platform/desktop/target/acceptance/2026-12-08/group-ui-repair/group-ui-acceptance.json)、[桌面成员面板截图](../platform/desktop/target/acceptance/2026-12-08/group-ui-repair/desktop-members.png)、[手机宽度截图](../platform/desktop/target/acceptance/2026-12-08/group-ui-repair/mobile-group.png)、[UI 回归日志](../platform/desktop/target/acceptance/2026-12-08/group-ui-repair/ui-regression.log)、[工程门禁日志](../platform/desktop/target/acceptance/2026-12-08/group-ui-repair/check-changed.log)。截图中的数据与失败消息均为验收 fixture。

复现命令（工作目录 `platform/`）：

```sh
node node_modules/vitest/vitest.mjs run dsh-plugins/lumo-ui --maxWorkers=2
node node_modules/typescript/bin/tsc -p dsh-plugins/lumo-ui/tsconfig.check.json --noEmit
node node_modules/typescript/bin/tsc -b --noEmit
node --test tools/__tests__/ui-acceptance-fixture.test.mjs tools/__tests__/ui-acceptance-data.test.mjs
node tools/guards/run.mjs
node tools/group-ui-acceptance.mjs --output /tmp/lumo-group-ui-review-new
node tools/check-changed.mjs --scope=ts
```

浏览器验收要求兼容 `platform/dsh-pin.json` 的上游构建、Playwright 和 Chromium，输出目录必须尚不存在。可通过 `LUMO_PLAYWRIGHT_MODULE` 和 `LUMO_CHROMIUM_EXECUTABLE` 指定本机安装位置。脚本检查原生组件、静态样式 manifest 和图标导出；缺失时会明确报错。固定源码、声明与运行时构建一致之后，才可据完整工程门禁判定桌面包可交付。

## 4. 功能缺口与验收缺口要分开记录

| 项目 | 代码状态 | 证据状态与下一步 |
| --- | --- | --- |
| Registry TTL / Scheduler hung / Collaborator 最新轮次 | 有实现及活库测试 | 最近交付未配置测试 PG；实际执行测试，不重复开发模块 |
| Slack/GitHub CI/Bot | 有验签、持久入队、授权和 Thread 执行 | 缺真实账户联调；在隔离仓库/频道运行完整链路 |
| worktree | 有真实 Git 回归 | 仍需同一项目多任务并发、成果交付与崩溃残留验收；成果管理本身属于功能补充 |
| 系统休眠 | 有平台 helper 和事件语义测试 | 缺 macOS 合盖、Linux 总线、Windows 电源事件实机验收；ACP 恢复则确实未实现 |
| 桌面工作台 | 已有三形态 fixture 浏览器验收及真实 macOS 包冒烟 | 真实包验收未创建群组，也未调用模型或验证外部服务，不足以证明群组真实协作通过 |
| 资料 → 报告/PPT → 编辑保存 | 有会话交接及资料权限/版本复核 | 仍需真实生成和编辑保存；正式成果登记/跨设备目录属于功能补充 |
| 数据库迁移 | `056_automation_schedule_policy.sql`、`057_bot_agent_capabilities.sql` 文件存在 | 部署和迁移登记应以目标环境记录核对，本次源码审查不能证明已经上线 |

验收边界来源：`docs/orca-implementation-2026-12-08.md:137`；`docs/orca-runtime-2026-12-08.md:35`、`:62`；`docs/desktop-acceptance-2026-12-08.md:61`、`:67`；`docs/review-evidence/2026-12-08-desktop-ui-acceptance.md:29`；`docs/plans/2026-12-06-scenario-completion.md:57`。

## 5. 实施顺序建议

1. 本次群组布局修复及桌面/窄屏验证已完成；下一步统一上游构建环境，固定最终版本并补齐 P0 回归证据。
2. 优先连接“群组任务 → 实际成果 → Diff/审阅 → 已有交付/草稿 PR”，减少用户寻找会话 ID 和承载节点文件的操作。
3. 补自动化 binding 运维、异常待办及 CI 日志上下文，再做真实外部 CI 验收。
4. 补创作成果登记；随后按实际使用规模推进持续 ACP、共享额度与 Bot 记忆管理。

本次审查没有发现需要更换 Tauri/Go/DSH 架构的理由，也不建议为了对齐参考项目额外引入第二套任务、审核或发布系统。上述工作应继续使用平台插件、现有控制面与公开扩展接口，不修改 `deepseek-harness/` 源码。
