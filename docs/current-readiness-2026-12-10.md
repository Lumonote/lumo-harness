# 当前完成状态与发布验收清单

复核日期：2026-12-10。范围是当前工作区、最近的 12 月 8–9 日交付记录和本轮实际验证。工作区仍有未提交的 Diff 评论状态、迁移 058 与群组执行概览改动；本文件不把历史测试结果外推为当前改动的完整验收。

## 当前状态

| 项目 | 当前证据 | 仍需完成 |
| --- | --- | --- |
| Diff 评论处理状态、群组执行概览 | 当前复跑的 8 个评论/界面/覆盖层测试文件 83 通过、2 跳过；`diff-annotator.spec.ts` 另 6 通过。数据库测试因未配置 DSN 跳过 | 在可访问的 PostgreSQL 环境执行并发、重启、权限隔离测试；执行迁移 058 并核对实际 schema |
| 上游固定版本与覆盖层 | 固定 SHA `4b399c39a6d1479cd84ca591b4d7c88e24d38a96` 的 224 个客户端声明项目已在隔离副本重新生成；固定 pin 覆盖层 34/34；alpha.4 候选兼容检查与覆盖层也通过 | 完整 pin 构建、干净依赖安装和正式桌面包尚未取得本轮证据；不得用 alpha.4 构建产物代表 alpha.2 pin |
| TypeScript 静态门禁 | 固定 alpha.2 隔离副本 `check-changed --scope=ts --all --static` 通过；当前 alpha.4 工作区 `tsc -b --noEmit` 与 Lumo UI `tsconfig.check.json` 均通过；guard 通过 | 在 CI 使用正式 pin 完整重跑；alpha.4 候选构建仍需单独记录，不可替代正式 pin 证据 |
| 全平台测试 | 最新全量 Vitest（启用规模审查）为 4,123 通过、91 失败、388 跳过；472 个文件通过、11 个文件失败、54 个文件有跳过；38 条未捕获错误指向本机 TCP 或 Unix socket `listen EPERM`。另修复两个因 alpha.4 原生工具 registry API 与缺失忽略依赖链接造成的测试加载问题，8 个用例现通过 | 在允许本机 socket 且 PostgreSQL、Redis、MinIO、代理测试依赖可用的 runner 重跑；保留真实服务用例的 skip 条件，不能把未运行改写成通过 |
| GitHub / ACP / 群组真实链路 | 代码与协议测试分别见自动化、续跑和群组交付记录 | 仍需隔离 GitHub 仓库与 OAuth/Vault、真实支持 `loadSession` 的 ACP 引擎、真实多成员工作区的端到端验收 |
| 集群 / 数据库恢复 / 桌面 | 已有 Compose 集群故障验收、逻辑恢复演练脚本和 macOS 打包冒烟流程 | 这些不等同于物理多主机故障、生产 PG HA/PITR、所有桌面平台安装及系统休眠验收 |

本轮可复核命令及结果：

```text
评论、路由、界面、恢复、会话日志重建及运行时韧性：9 文件、56 passed、3 skipped；diff annotator：包含在上述结果中
dsh 覆盖层：固定 alpha.2 34 passed；alpha.4 候选 34 passed
check-compatibility.mjs：6 个登记包、7 个变更文件；alpha.4 全部锚点匹配
固定 pin 隔离副本 check:changed --scope=ts --all --static：本轮通过
当前 alpha.4 checkout tsc -b --noEmit、Lumo UI client typecheck、guard、plugin baseline、SkillHub seed、diff check：通过
migrations-append-only：通过，058 及此前 053–057 均已登记
build-upstream、release workflow/version 与 migrations-append-only Node 测试：23/23 通过
全平台 Vitest（LUMO_RUN_SCALE_REVIEW=1）：4123 passed / 91 failed / 388 skipped；非通过结果，socket 权限阻止 11 个套件正常执行
规模审查：200 个房间、240,000 条事件，汇总、分页、搜索四项预算均通过
跳过项：主要是未配置的 PostgreSQL/Redis/MinIO 真服务与关闭的 HTTP 代理集成；会话文档另有 4 项因缺少 fitz/openpyxl/pptx 而跳过
PostgreSQL、Redis、MinIO 实库：未运行；没有配置 DSN/端点，本机 Docker socket 不可访问
真实 HTTP/socket 集成重试：自动审批服务仍返回 404，执行未获授权且没有运行
```

前瞻版本为本机只读 `deepseek-harness` 检出 `da0d9842537f4ce472691d53ad9467eaa5a0b0a8`（alpha.4）。本轮早先尝试 `git fetch origin master` 时 DNS 无法解析 `github.com`；用户手动拉取后复核，本地 `HEAD`、`origin/master` 仍同为 `da0d9842537f4ce472691d53ad9467eaa5a0b0a8`，上游工作树干净。随后只读兼容检查通过（6 个登记包、7 个变更文件），候选覆盖层 34/34。该本地 ref 状态不能单独证明远端 tip 没有更新。没有发生 checkout 或修改上游工作树。alpha.4 的 related 测试收集还会在上游包导出解析处失败：`@deepseek-ai/dsh-session` 未导出 `./fork`；因此本机针对业务测试应以固定 pin 隔离副本为发布输入，并把 alpha.4 完整构建列为候选验收。

## 必须保留的验收闭环

### 固定版本构建与覆盖层

1. 让 CI 使用 `platform/dsh-pin.json` 的完整 SHA；记录平台提交 SHA、DSH SHA、Node/pnpm/Rust 版本和 runner OS。
2. 运行 `.github/workflows/ci.yml` 的覆盖层锚点、依赖安装、Host/Client 声明构建、`check:changed --scope=ts --all --static`、全量 Vitest 和浏览器工作台验收。报告要求零失败、零 skip，不能用空报告或本机缓存冒充完成。
3. 在单独的前瞻兼容任务中将 `LUMO_UPSTREAM_REF` 设为候选完整 SHA（或 `master`），执行 `node platform/dsh-overrides/check-compatibility.mjs deepseek-harness` 及覆盖层测试。候选版本的结果不得覆盖正式 pin 的发布证据。
4. 每次构建前后检查 DSH tracked source 和 lockfile；只允许构建写入被忽略的依赖与产物。禁止在只读的 `deepseek-harness/` 中执行 checkout、reset、clean 或源文件编辑。

### Diff 评论迁移与持久化

1. 在隔离 PostgreSQL 16 数据库执行 `bash platform/deploy/migrate.sh`，确认迁移 058 出现在 `lumo_schema_migrations`，并核对 `session_diff_comment_changes` 的主键、唯一键、revision 限制和父评论外键。
2. 设置 CI 约定的 `LUMO_TEST_PG_DSN`，运行 `platform/dsh-plugins/session-log/__tests__/diff-comments.pg.spec.ts`、`platform/dsh-plugins/lumo-ui/__tests__/creative-lifecycle.pg.spec.ts` 与评论状态相关测试。
3. 验收同一评论的双连接竞争只接受一个期望修订；同 UUID、同内容重试返回原回执；更改请求内容、过期版本、跨 session/realm 或无权身份均拒绝；重建存储实例后历史仍可读；旧评论正文和 Agent 编辑事件不被改写。
4. 将 058 迁移应用到可丢弃的旧 schema，再检查应用启动 DDL 与迁移结构一致。生产迁移只通过既定迁移入口执行，不在业务数据库上做手工 schema 修改。

### GitHub CI 失败到修复

1. 使用隔离私有仓库、专用 GitHub App/OAuth 连接器和 Vault 凭据；只授予读取 workflow/job/log 与目标测试分支所需的最小权限。
2. 触发一个带固定 `head_sha` 的失败 workflow，验证 webhook 签名、repo/run/PR/SHA 关联及失败 job/step/log 上下文；日志应经过脱敏，重复投递不得增加执行轮次。
3. 在当前 SHA 已变化、读取权限撤销、fork workflow 或日志域不合规时，确认任务进入可操作待办且不启动修复。
4. 对测试分支执行受限修复后，要求新 workflow 的成功检查绑定新 SHA；保留 webhook/event、binding、Thread、connector operation 与最终 run 的关联 ID。验收不得合并 PR、发布包或触碰正式仓库。

### ACP 持续会话与人工审批

1. 选定一个明确声明 `loadSession` 的真实 ACP CLI，在一次性 worktree 内运行；不支持的 sandbox/persona/toolFilter 能力保持禁用。
2. 触发一次工具审批，确认请求回到原父会话用户；撤权后重放、过期请求和其他 session 的回调必须被拒绝。
3. 在子会话有确定 checkpoint 后重启服务端并断开浏览器，再恢复相同引擎、session ID 与工作区；检查没有新建会话、重复 prompt 或重复外部副作用。
4. 发送取消并确认 CLI 最终停止；若回执不确定，先查询执行状态再恢复，不重放工具。记录 CLI/adapter 版本、checkpoint、审批与取消回执。

### 真实群组成果与审阅

1. 在隔离项目配置至少两个能力不同的真实引擎，创建有必需能力要求的群组任务；确认不合格引擎不会被分配，手动选择在执行握手时仍受校验。
2. 让成员各自在隔离 worktree 生成真实文件；从群组任务打开对应成果和多个 Diff 区块，发表评论、处理、重新打开，再刷新或重启验证状态历史。
3. 校验来源、版本摘要、评论 author、项目/session 权限和状态修订都由服务端确认；仅将成果归档为待审阅提案，不执行合并或发布。
4. 再从另一设备读取同项目已归档成果并继续编辑，确认新版本与原 session/文件关联一致；未完成跨设备共享时，明确记录为部署限制。

### 多节点、数据库 HA/PITR 与桌面平台

1. Compose `cluster-acceptance` 和 `platform/deploy/fault-injection-cluster.py` 是单主机容器拓扑证据。生产 GA 另需至少两台独立主机或隔离 VM，验证节点失联、Leader 崩溃、迁移/租约围栏、跨节点恢复、重复事件与 SIGTERM 排空，并记录拓扑、时钟、容量、RPO/RTO 和关联请求 ID。
2. `platform/deploy/recovery-drill.py --execute` 只验证隔离逻辑快照。生产验收还需从已归档 WAL/PITR 备份恢复到新环境，核对恢复时间点、权限/密钥、schema 058、评论历史、对象存储引用及应用读写，再通过受控流量切换探针；报告实际数据规模与停机时间。
3. CI 的 macOS/Windows 单测和 Linux headless 浏览器验收不等同于已安装桌面包。按 release workflow 固定 SHA 构建 macOS arm64/x64 与 Windows x64 安装器，核验签名模式、哈希、全新用户安装、升级/卸载和恢复数据；Linux 若作为发行目标需单独登记构建矩阵。
4. 系统休眠验收分别记录 macOS 合盖/唤醒、Linux 电源总线事件、Windows suspend/resume；检查原生执行、ACP 执行、远程会话、审批过期和取消结果。桌面包启动与模型调用继续遵守现有“先构建、暂不启动”限制，除非用户另行明确解除。

每一项只有在最终提交对应的原始报告、测试计数、跳过原因、服务版本、拓扑和脱敏日志齐全后才能标记完成。既有 fixture、协议替身、类型检查和本机单节点结果不能代替上述真实链路。

## 2026-12-10 续开发补充

本轮在已有团队进度面板和隔离部署入口基础上，补上项目范围筛选及 Standalone 容器开发入口：
`GET /v1/workforce/progress` 新增经校验的 `project_id` 过滤，过滤在既有授权任务快照上执行，
并纳入游标过滤条件与范围汇总；看板新增项目 ID 搜索。`platform/deploy/dev-stack.sh` 提供独立
Compose 项目、随机本地凭据、开发端口、状态/日志/配置/停止命令，默认保留数据卷；相关说明在
[`platform/deploy/README.md`](../platform/deploy/README.md)。

本轮验证：项目进度 Vitest 30 项通过，Lumo UI client typecheck 通过；Go domain/store 与项目进度
HTTP 定向测试通过；开发栈 4 项测试通过，实际 Compose `config` 渲染验证项目名和宿主端口无冲突；
Compose 端口门禁 11 项通过，`git diff --check`、shell 语法检查及 Go 格式检查通过。部署契约整组
运行时其余 38 项通过，`test_production_preflight` 因当前 Python 缺少 CI 安装的 `PyYAML==6.0.2`
而无法导入。全量 Vitest 重试在 `subagent-host` 的 7 项测试上因本机监听 socket 返回 `EPERM`
超时；沙箱外重试审批器不支持配置模型 `codex-auto-review` 并返回 HTTP 404，故本轮没有全量通过证据。真实 PG/Redis/MinIO、跨主机 HA/PITR、
外部 ACP/GitHub 与桌面平台实机验收仍按上文保留为环境验收项。
