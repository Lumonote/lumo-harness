# 2026-12-02 · 团队执行正确性与技能对话入口修复

本轮承接 [12 月 1 日差距复核](./ai-automation-collaboration-gap-review-2026-12-01.md)，实现优先指定的 F02、F03、F04、F07，并修复专家/技能图标与安装后的“用于对话”入口。其余 18 项仍按原清单推进，本记录不代表整个路线图完成。

## 交付行为

| 范围 | 实际变化 |
|---|---|
| F02 · 运行完成与验收分离 | 上游默认须经可信船长会话审核才能解锁下游。审核绑定 attempt、产出、证据引用及验收条件的摘要；缺判据、缺证据、旧摘要、执行者自审均被拒绝。要求修改必须附原因，重新执行会清理旧证据。仅显式 `dependencyPolicy: completed` 可放宽依赖门槛。 |
| F03 · 取消与改派 | 每次执行先通过 CAS 登记唯一 dispatch，再启动成员。取消持久化停止请求并触发 AbortSignal 和句柄 dispose；其他服务实例的请求由持有执行的实例轮询接收。dispose 成功仅表示命令已发出，实际执行结果到达才确认停止；未确认时阻止重派、移除成员和删除团队。 |
| F04 · 耐久结果恢复 | 成功和失败都生成带 team/task/attempt/dispatch/run 身份的结果信封，先记执行日志，再写 mailbox，再收尾任务板。任一耐久结果副本可供 reconcile 重入收尾；重复恢复不再次启动成员；错配结果拒绝。通道过期归为 unknown，禁止据此盲目重跑。 |
| F07 · 协作者并发冲突 | 协作者集合增加 revision。GET 返回同一事务快照，PUT 必须携带 expected_revision；持锁比对后才替换授权并递增版本。陈旧写返回 409，UI 保留失败草稿、暂停修改，刷新后供人工核对。 |
| 专家与技能图标 | 为 SVG 设置自身尺寸；侧栏遵循宿主传入的尺寸，专家和技能标签各有对应图标。 |
| 安装后用于对话 | 主面板切换会卸载原输入框，不能据此判定“没有会话”。点击后返回原生对话，输入框重新挂载时一次性带入技能命令；存在输入框时直接追加。保留原草稿、去重、不自动发送；切换连接后不携带旧命令。无选中会话时调用宿主新建会话入口。 |

## 数据与接口兼容

- Governance 初始化以幂等 DDL 添加 `collaborators_revision BIGINT NOT NULL DEFAULT 0`。更新后的 UI 与服务端需一起部署；旧客户端缺少 expected_revision 会收到 400，避免覆盖他人授权。
- 团队工具新增 `agent_teams_review_task`。完成执行不再意味着团队已验收收敛；已有完成任务也不会自动获批。没有验收条件的历史任务需要明确判据并重新组织任务，不能绕过审核。
- `reconcile.requeued` 保留为空数组以兼容响应结构，新增 `finalized`、`unknown`。旧的纯文本 mailbox 值缺少可信执行身份，保持待核对状态，不自动重跑。
- 执行结果与审核字段随现有团队存储记录持久化，不引入新的业务数据库直连路径。

## 验证

最终结果记录在 [测试证据](./review-evidence/2026-12-02-collaboration-correctness.json)。测试使用 `/tmp` 下隔离 PostgreSQL；Go 测试为各用例创建独立 schema，未使用已有业务数据库。

主要回归文件：

- `platform/dsh-plugins/agent-teams/__tests__/execution-recovery.spec.ts`：拒收/旧批准、取消确认、跨实例停止、启动前取消、单次派发、改派/移除保护、日志和 mailbox 故障、身份错配、失联不重放。
- `platform/dsh-plugins/agent-teams/__tests__/execution-recovery.pg.spec.ts`：真实 PostgreSQL 存储与 mailbox；关闭后重新打开存储和服务，从日志或 mailbox 恢复成功/失败结果，持久审核重新加载。
- `platform/control-plane/governance/internal/server/task_collaborators_revision_test.go`：真实并发 HTTP handler 和事务；同版本一胜一冲突、撤权后陈旧写不能复活授权、失败不产生审计写入。
- `platform/dsh-plugins/lumo-ui/__tests__/skillhub-conversation-integration.spec.tsx`：通过注册的真实页面和输入框桥组件完成“安装 → 立即用于对话 → 输入框带入命令”，覆盖单技能与专家包。
- `platform/dsh-plugins/lumo-ui/__tests__/task-collaborators-panel.spec.tsx`：409 后保留草稿，刷新并按新版本提交。

## 验证边界

结果恢复通过故障注入和真实数据库连接重开验证，没有对运行中的生产进程执行 kill。取消路径验证了 AbortSignal、dispose、跨服务实例控制与结果确认；未进行远端生产集群断网及真实第三方写操作演练。已提交的外部操作不能靠取消撤销，仍属于 F13 的效果核对范围。

UI 使用 jsdom 组件交互验证并完成插件打包；没有在用户当前已安装桌面应用上执行升级或重启。若宿主还没有工作区，会进入其原生工作区选择流程，待输入框可用时带入命令。

`deepseek-harness/` 的跟踪文件保持未修改；改动均在平台插件、治理服务及文档中。
