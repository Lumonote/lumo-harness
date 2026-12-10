# Orca 对齐续开发：审阅评论处理流程

日期：2026-12-09。承接[工作区成果与代码审阅](./worktree-review-completion-2026-12-08.md)及[续开发验证](./continuation-verification-2026-12-09.md)。本轮补齐已有 Diff 评论的处理状态与审计，不重新实施已经交付的 Orca P1–P4 功能。

本文件保留 12 月 9 日的实现记录与当日测试快照。12 月 10 日的工作区复跑、上游固定版本兼容状态和未完成的实库/外部验收，以[当前完成状态与发布验收清单](./current-readiness-2026-12-10.md)为准。

## 已实现

- 审阅评论可以标记已处理、重新打开，按待处理/已处理筛选，并查看处理人、时间和递增修订号。
- 状态记录绑定原评论、会话、完整归因版本和操作 UUID；作者从已认证请求取得，浏览器不能指定作者或 realm。每次读写均先经过既有 Session Owner/项目校验。
- 状态变更追加保存，原评论和 Agent 编辑事件不被改写。桌面通过独立状态文件和原子链接竞争下一修订；集群通过锁定评论行的 PostgreSQL 事务写入状态历史。进程重启后读取持久记录。
- 客户端提交读取时的修订号。不同请求同时修改同一修订时只接受一个，其余返回 409；同 UUID、同内容重试返回原回执，修改重试内容则拒绝。重试不会撤销之后的重新打开；客户端收到成功回执后重新读取当前权威状态。
- 原归因版本已变化或不在最近记录范围内时，评论仍以历史评论展示，包含文件、调用、记录和版本来源；可以查看处理历史，但不能将它标记为当前版本的处理结论。
- 保持旧评论存储兼容：没有实现状态接口的存储仍可读写评论，界面不显示状态操作。每条评论最多保留 1000 次状态变更，到达上限拒绝新状态写入，不删除历史。

“已处理”是审阅评论状态，不授予代码合入、仓库发布或任务批准权限，也不会自动向 Agent 或外部服务发送消息。

保留了开始本轮前工作区已有的群组执行概览、工具定位和活动筛选改动，只修复其中四处可选参数的 TypeScript 类型声明。相关群组/ACP 组件回归包含在本轮测试中。

## 接口和数据库

既有 GET /lumo/api/diff-review 增加 comment_state_enabled；评论可附带 resolution（操作 ID、修订号、状态、处理人和时间）。旧评论没有 resolution 时视为待处理。

新增接口：

| 请求 | 参数/结果 |
| --- | --- |
| POST /lumo/api/diff-review/comments/state?session=… | 请求体包含 id、comment_id、version_digest、expected_revision、status（open/resolved）；返回 session_ref、comment_id、resolution |
| GET /lumo/api/diff-review/comments/state?session=…&comment=… | 返回经权限校验的追加处理历史 |

HTTP 409 表示修订、版本或幂等内容冲突，503 表示暂时不可用；请求失败后相同操作应保留 UUID 重试，或先重新读取当前状态。历史记录查询沿用当前最多 1000 条评论的可读范围，超出范围的评论返回 404。

新增迁移 [058_diff_comment_states.sql](../platform/deploy/migrations/058_diff_comment_states.sql)，为原评论表补充独立的 session_diff_comment_changes 表；服务启动通过 DIFF_COMMENTS_DDL 执行同样建表语句。已接入 shared/__tests__/ddl-ownership.spec.ts 的真实结构一致性检查，未修改任何历史迁移。迁移仅增加表，不改写既有评论。

## 验证结果与边界

| 检查 | 本轮结果 |
| --- | --- |
| 评论存储、接口、界面专项 | 6 文件、49 项通过 |
| 最终相关回归（含 Diff 归因、工作区、群组/ACP 和 DDL 契约） | 15 文件通过、1 文件跳过；116 项通过、36 项数据库条件跳过、0 失败 |
| 固定 DSH 版本静态门禁 | guards、服务端、浏览器端和两套 evaluation 类型检查通过 |
| 桌面 UI 声明与浏览器 bundle 装配 | 通过既有 lumo-ui-build.test.mjs，包含声明产物和实际打包客户端的 VM 激活 |
| 工具测试 | 106 通过、2 失败、1 跳过；两处失败均为 MinIO readiness fixture 无法监听 127.0.0.1（EPERM） |
| 全平台 Vitest | 已尝试但未完成；本机端口被禁止导致多个既有 HTTP/MCP 用例失败或等待 30 秒超时，人工中止该次运行（130）。其中发现的新增 DDL 归属登记遗漏已修复，并单独复测通过 |
| 真实 PostgreSQL | 未执行成功。沙箱禁止共享内存；启动本机隔离测试库的提权申请因自动审批服务模型不可用（404）未执行，不是安全判定拒绝 |
| 空白与上游检查 | git diff --check 通过；原工作区 DSH tracked 文件无修改，版本 dsh-v0.2.3-alpha.4 无 dirty 标记 |

本轮增加了 PostgreSQL 双连接竞争、重复请求、重启读取与跨 realm/session 隔离回归，以及迁移/服务 DDL 实际结构对照；这些活库测试因无可用 DSN 跳过，不能计为通过。没有执行真实浏览器交互、完整桌面打包、第三方账户联调、提交、推送或部署。

原工作区直接运行客户端类型检查仍受此前已记录的 DSH 源码/声明不一致影响，缺少 ExcelDataPreview/PdfDataPreview 导出。本轮使用既有 /private/tmp/lumo-pinned-validation-20261209 固定验证环境，将当前仓库源码完整同步进去并保留原有依赖和构建产物；未修改上游源码或放宽类型检查。固定输入和复现限制见[上轮说明](./continuation-verification-2026-12-09.md#构建输入与复现)。

最终相关回归同时验证了：本地独立存储实例并发、原评论内容保持、失联后使用同 UUID 重试、旧回执不覆盖新状态、403 前不读代码或评论、归因变更拒绝写入、历史评论不重复显示、切换会话后忽略迟到回执。

本机日志归档于 [review-lifecycle](../platform/desktop/target/acceptance/2026-12-09/review-lifecycle/)（Git 忽略目录）：专项、最终回归、原工作区/固定环境静态门禁、工具门禁、受阻全量和 PostgreSQL 启动日志均保留。后续应在允许本机端口和共享内存的环境中补跑活库及完整门禁。
