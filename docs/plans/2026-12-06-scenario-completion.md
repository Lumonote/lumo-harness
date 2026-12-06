# 场景链路优化实施记录

目标：完成已授权的六项场景优化，复用现有项目、会话、知识来源、交付、流程和调度能力。

## 已实现的六项功能

| 场景 | 当前行为 | 主要实现 |
| --- | --- | --- |
| 在真实项目中创作 | 创作页读取当前项目、原生会话与工作区，显示成果相对目录；保护已有草稿，并在工作区切换完成后交接任务 | `creative-context.tsx`、`creative-handoff.ts`、`project-selection.ts` |
| 从资料生成报告、PPT、设计 | 从检索片段、来源或文件选择版本化资料；发送前复核权限、版本及原检索空间；提示保存 `sources.json`，保留按身份隔离的创作会话入口 | `knowledge-creation.tsx`、`knowledge-creative-routes.ts`、`knowledge-surface.tsx` |
| 审批、验收和异常处理 | 交付证据选择器替代手填证据引用；按数据契约生成业务表单；我的待办显示指定复核、补充材料、恢复及外部效果核查 | `trusted_delivery_evidence.go`、`flow_inbox.go`、`flow-input-form.tsx`、`flow-effect-panel.tsx` |
| 场景化协作 | 调研报告、内容制作、研发交付模板先收集目标、资料和交付要求，再匹配真实可用引擎与已安装技能；场景说明持久化到成员任务与接力草稿 | `room-scenarios.ts`、`role-room-create.tsx`、`role-rooms.ts` |
| 业务自动化模板 | 周报汇总、资料更新审批、客户需求分派通过真实目录选择业务系统、操作、复核人和负责人；展示实际步骤，生成可编辑草稿并沿用发布审核 | `draft_creation.go`、`flow-template-fields.tsx`、`flow-create-panel.tsx` |
| 定期任务 | 提供频率、时区、停止日期、提醒及输出位置说明；预览复用实际 cron 解析；执行入口重新检查停止边界；展示最近结果，调度配置错误进入待办并可打开对应项目处理 | `automation-schedule.tsx`、`automation_inbox.go`、`automation_status.go`、`056_automation_schedule_policy.sql` |

前端文件位于 `platform/dsh-plugins/lumo-ui/src/client`，业务接口和存储位于相应控制面模块。

## 本轮集成修复

- 保留检索空间，防止发送前重新检索时扩大到全部空间而漏掉已选片段。
- 增加尚未产生运行记录的调度异常待办，按当前项目成员权限、启用状态、停止时间和静默策略过滤，并分页。
- 切换身份时重新挂载流程与调度待办，丢弃旧请求的响应。
- 定期任务向导按需打开，避免项目详情加载时提前读取流程、请求调度预览。
- 拆出创作样式和测试共享数据，修正新测试的依赖导入；文件体积和上游边界守卫通过。
- 补齐页面验收夹具中的资料身份、流程待办和调度待办接口；项目仪表板、预算及父级刷新回归通过。

## 2026-12-06 验证结果

| 检查 | 结果与范围 |
| --- | --- |
| UI、ACP、项目插件回归 | 222 个文件通过、2 个文件整组跳过；1891 项通过、9 项跳过、0 失败。另有 3 个需要监听端口或 socket 的文件（35 项）因沙箱限制排除 |
| 流程 Go 单元测试 | cron、调度、领域，以及本次模板、待办投影、预览与外部核查测试：167 项通过（含子用例），无跳过 |
| 项目 Go 模块测试 | 38 项通过、64 项因未配置测试数据库跳过（均含子用例） |
| Go 编译 | flows、projects、governance 的全部包和测试代码通过 `go test -run '^$' ./...`；此项只证明编译成功 |
| 客户端 | `pnpm typecheck:client` 和 Lumo UI 服务端/浏览器 bundle 均通过 |
| 验收工具 | 页面数据夹具、浏览器构建和资源装配共 10 项通过 |
| 工程守卫 | `pnpm guard`、`git diff --check` 通过；保留既有警告，没有提高文件体积或边界基线 |

Vitest 使用 `env -u ANTHROPIC_MODEL` 清除宿主模型变量对引擎配置测试的影响。9 项跳过中，8 项需要 PostgreSQL，1 项是默认不运行的大会话规模评测。

可运行的回归命令（在 `platform` 执行）：

```sh
env -u ANTHROPIC_MODEL pnpm exec vitest run \
  dsh-plugins/lumo-ui/__tests__ dsh-plugins/acp-engines/__tests__ dsh-plugins/project/__tests__ \
  --exclude dsh-plugins/lumo-ui/__tests__/connected-http.spec.ts \
  --exclude dsh-plugins/lumo-ui/__tests__/connected-task-runner.spec.ts \
  --exclude dsh-plugins/lumo-ui/__tests__/mcp-relay-artifact.spec.ts \
  --maxWorkers=4
pnpm typecheck:client
pnpm guard
pnpm --dir dsh-plugins/lumo-ui run bundle
```

结构化证据见 `docs/review-evidence/2026-12-06-scenario-validation.json`。

## 尚未完成的验收与部署步骤

1. **真实 PostgreSQL 和监听端口的测试未完成。** 沙箱拒绝 HTTP/socket 监听及 PostgreSQL 共享内存；启动临时隔离数据库的提权请求又因自动审批服务 404（审批模型不可用）而未执行。没有绕过审批，也没有把跳过项记为通过。需要在允许本地监听及共享内存的环境，用独立测试库补跑 flows、projects、governance 全部测试，以及上述三个 Vitest 文件和数据库用例。现有 `platform/deploy/test-local-pg.sh flows projects governance` 可用于具备 Docker/Go 的本地活库验证。
2. **桌面实机链路尚未验收。** 仍需实际操作“选资料 → 生成报告/PPT → 修改与保存”，确认原生引擎产物和会话回链；以及真实连接器审批、自动化触发和停止边界。
3. **数据库迁移尚未部署。** 本次新增 `056_automation_schedule_policy.sql`，加入 `stop_at` 和 `notification_policy`；projects 服务及项目插件的初始化 DDL 同步更新。迁移守卫目前提示 053–056 尚未登记哈希，合入时需按现有流程登记。

当前状态：六项功能的代码实现与可运行回归已完成；完整活库和实机验收仍受上述条件限制。改动保留在工作区，未提交或部署；上游 `deepseek-harness` 未修改。
