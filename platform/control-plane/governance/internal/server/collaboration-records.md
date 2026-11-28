# 协作会话关联与项目记忆 API

这些 API 使用现有网关身份和治理服务认证。客户端不能在正文中指定 realm、用户、角色权限或产物作者。个人记忆同步仍独立使用 `projects/internal/memsync`，不会因项目协作自动共享。

## 会话任务关联

- `POST /v1/collaboration/links`：`conversation_kind` 为 `session` 或 `room`，加 `conversation_id`、可选 `role_id`、`task_id`。`visibility` 默认 `private`，显式 `project` 才出现在项目共享视图。同人、同会话、同角色、同任务重复提交更新共享设置，保留同一 ID 和创建时间。
- `GET /v1/collaboration/links`：支持上述会话过滤及 `project_id`、`limit`（1–200）、`cursor`，返回 `{links,next_cursor}`。默认只查询本人记录；传 `project_id` 查询明确共享给项目的记录。
- 记录只建立关联，不授予会话或任务权限。每次返回前重查当前用户与角色、任务参与/协作者权限、项目成员和既有 OPA 策略。项目共享不代表全部项目成员自动可读私有任务。
- 游标按 realm、用户和筛选项绑定，使用不可变创建时间及 ID 分页。撤权后可能返回空页但仍有 `next_cursor`，客户端应继续加载游标，不能用当前页长度判断结束。

## 项目记忆

`POST /v1/projects/{projectID}/memories` 创建候选：

```json
{
  "request_key": "candidate-draft-uuid",
  "task_id": "task-id",
  "run_id": "run-id",
  "artifact_id": "optional-ready-artifact-id",
  "space_id": "project-space-id",
  "title": "事实摘要",
  "text": "待审核的事实与适用条件",
  "expires_at": "2027-01-01T00:00:00Z",
  "supersedes_id": "optional-published-memory-id"
}
```

省略 `artifact_id` 时引用不可变执行结果的 SHA256；指定时引用当前 ready 且未撤回的产物 SHA256。来源必须是本项目最新的已完成 Run。候选作者和节点从服务端源记录推导，`created_by` 标识提交候选的人。标题最大 240 Unicode 码点，正文最大 UTF-8 16 KiB；候选创建需要任务 contributor 和知识 Space 的 read/edit 权限。

客户端应为候选草稿生成并持久保存 `request_key`（最长 200 字节），直至收到成功响应。响应未知时使用原正文与原键重试；同 realm/提交者下相同键与归一化正文返回同一记录，相同键改动正文返回 409，并发重试也只产生一条记录。键不替代权限：重试仍要求当前任务、Space 与来源有效。省略键保留旧调用兼容，但不保证请求去重。

- `GET /v1/projects/{projectID}/memories`：支持 `state`、`space_id`、`q`、`limit`、`cursor`；默认仅 published，返回 `{memories,next_cursor}`。搜索为来源受控的文本匹配，不伪装成已进入向量库。
- `POST /v1/projects/{projectID}/memories/{memoryID}/publish`：`{"expected_revision":1}`。任务必须通过现有业务验收达到 DONE；当前 Space 必须具有 read/publish 权限；源作者不能批准自身证据。更新使用版本检查，同时写审核者和任务审计。
- `POST /v1/projects/{projectID}/memories/{memoryID}/withdraw`：`{"expected_revision":2,"reason":"事实已修正"}`，需当前 read/publish 权限。保留墓碑与审计；来源已经撤回或记忆到期时仍能撤回记录。
- `supersedes_id` 必须是同项目、同 Space 的已发布记录；创建候选及发布时都重查旧记忆来源任务的当前访问权，不能利用一个有权限的新任务替代无权访问的旧任务证据。发布替代内容和停用旧内容在同一事务完成。

检索每次重查当前项目、任务和 Space read 授权；候选/历史列表另外需要 edit。记忆发布不会扩大来源任务权限。源产物撤回、Run 被新 attempt 取代、已发布记录任务不再 DONE、到期和记忆撤回都会阻止下次检索。Space 授权不可用时失败，不使用过期授权缓存。记忆正文不复制进一个无法实时撤权的知识投影；工作台及 CLI 的共享工具使用此授权入口。

记忆还绑定服务端读取的 `project_spaces.incarnation`，客户端不能指定或修改。授权调用前后均核对该实例，创建、重放与发布事务再次验证并锁定当前 Space。删除后以同 ID 重建会产生新的实例，即使重新授予 read/edit/publish，旧候选与已发布记录也不会复活；旧请求键不能绑定到新实例，跨实例替代和撤回同样被拒绝。

## 本机执行产物与业务验收边界

受管本机执行可以在 Run 仍可写时通过既有产物 API 预留并完成补丁归档：治理服务预留 `task-artifact`，对象存储按预留写入原始字节，治理服务核对对象归属、SHA256、长度及最新 Run 后原子写入引用和配额。完成操作重新检查当前角色、项目和任务 contributor 权限。必须先完成上传，再上报终态 TaskResult；终态 Run 不再接受新产物。BFF 的原始字节上传入口为 `POST /lumo/api/tasks/{taskID}/runs/{runID}/artifacts`，补丁使用 `text/x-diff` 和 `X-Lumo-File-Name`。

`COMPLETED` 执行结果和 ready 补丁可作为记忆候选的来源，不意味着业务任务已经 `DONE`。现有验收检查整个执行历史：任意上传产物、缺少执行前可信快照或不属于封闭输出 profile 的执行，都不能靠执行者自报 `verified`、通过测试、审批结论或后续封闭 Run 获得验收。候选保持未发布，默认检索不可见。

现有 `platform-closed-repository-v1` 仅允许预批准 Git 基线中 1–8 个普通非可执行文件的受限内存读写，不授予 shell、网络或真实工作树写入。治理服务由当前 Agent preset 选择 profile，并绑定 Scheduler 的 Run、节点、会话、版本、模型与实时 heartbeat；设备结果入口不会给予可信执行器权限。因此任意本机 CLI 工作树执行不能直接声明该 profile，独立 reviewer 也不能补证其未记录的外部影响。

本机代码执行要进入既有业务验收，需要服务器认可的受限执行能力、运行前身份与能力快照、由可信执行器封存的完整输出及其来源证明，再由绑定精确清单的独立执行审核；当前补丁归档接口不提供这些契约。`collaboration_artifacts_test.go` 验证归档→结果→候选，以及伪审批拒绝、撤权、旧 attempt 和错误对象预留均不能绕过检查。

## 部署与验证

`051_collaboration_records.sql` 和治理服务启动 DDL 幂等创建两张治理归属表，不改 Projects/Collaborator 表结构。复用它们的权威项目绑定与 Space 授权 API，需配置治理服务的 `LUMO_COLLABORATOR_URL` 和既有控制面认证。

部署需已应用 `022_project_space_incarnation.sql`。本次为记忆表新增可空 `space_incarnation`：升级前的记录保持 NULL，不能按当前同 ID 的 Space 猜测并回填。它们保留原文与审计，但从检索和业务变更入口隔离；旧请求键重放也不会解除隔离。需要继续使用的内容应核查来源后，以新请求键创建当前 Space 的候选并重新审核。迁移文件与启动 DDL 均覆盖该策略，重复执行不会给历史记录赋予当前实例。滚动升级期间应先停用旧版记忆写入入口，再切换到新版服务，避免旧服务继续创建缺少实例绑定的记录。

2026-11-28/29 本机隔离 PostgreSQL 16、Go 1.24.8：先验证新 API 404 的回归红灯，再通过新增 HTTP/PG 回归及治理服务完整 `go test ./... -count=1 -race`。Space 授权使用 HTTP fixture，不代表正式多服务部署、真实用户登录或远端 CLI 已验收。
