# Lumo Harness 本轮闭环验收记录

日期：2026-12-11（Asia/Shanghai）。本记录覆盖当前工作区的部署辅助改动、生产前置检查修复和本轮可重复执行的工程门禁。它不把外部服务缺失、真实账号联调或桌面实机条件写成已通过。

## 本轮修改

- `platform/deploy/production-preflight.py` 将 PyYAML 改为延迟可选依赖。带 PyYAML 时继续解析 Helm YAML；最小 Python 环境只接受 JSON fixture，遇到真正 YAML 会 fail-closed 并给出安装 PyYAML 6.x 的提示。
- `platform/deploy/tests/test_production_preflight.py` 增加无 PyYAML 的 JSON 解析和真实 YAML 拒绝回归。
- 保留工作区原有的 Standalone/Cluster Compose、探针、端口、开发栈及其测试改动，未覆盖或重置用户已有修改。

## 可重复验证

执行环境：macOS、Node 22.22.2、Vitest 4.1.11；本轮未修改只读上游源码。

| 检查 | 结果 |
| --- | --- |
| 部署 Python 测试 | 57/57 通过 |
| 全量 Vitest | 482 个文件通过、55 个显式跳过；4214 通过、389 跳过、0 失败 |
| P0 定向 Vitest（chat-remote-api/control/session-log/user-auth/knowledge） | 49 个文件通过、23 跳过；394 通过、157 跳过、0 失败 |
| 工具门禁 `node --test tools/__tests__/*.test.mjs` | 108 通过、1 显式跳过、0 失败 |
| Guard 单测 | 18/18 通过 |
| TypeScript 服务端类型检查 | 通过 |
| Lumo UI client 类型检查 | 通过 |
| 插件基线、SkillHub 种子 | 均通过 |
| `check-changed --scope=ts --static` | 通过 |
| Shell 语法检查 | 通过 |
| Python `py_compile` | 通过 |
| `git diff --check` | 通过 |

工具门禁第一次运行因磁盘只剩约 159 MiB，临时 UI bundle 写盘返回 `ENOSPC`；仅清理 `.gitignore` 忽略的旧构建产物和缓存后复跑通过，没有删除源码、用户改动或验收日志。

## 当前仍需外部验收

以下项目需要服务、凭据或平台条件，不能用本机 fixture 替代：

1. 按 `platform/dsh-pin.json` 的正式 SHA 做干净依赖安装、完整构建和桌面发行包。
2. PostgreSQL、Redis、MinIO 下的并发、重启、权限隔离、迁移 058 和恢复演练。
3. 真实 GitHub OAuth/Vault 的失败 workflow → 受限修复 → 新 SHA 检查通过链路。
4. 真实声明 `loadSession` 的 ACP 引擎持续会话、审批、取消和服务重启恢复。
5. 真实多成员群组、Worktree/Diff 评论、成果归档及跨设备继续编辑。
6. 多主机 HA/PITR、节点故障、租约围栏、限流和 SIGTERM 排空。
7. macOS、Windows、Linux 桌面安装、升级、卸载和系统休眠恢复。
8. 真实供应商模型、TEI 和企业语料的质量与用量验收。

本机全量测试期间仍观察到 GitHub/Docker/外部网络不可达信息；这些是环境限制，不是通过或失败的产品断言。

## 分布式与多智能体可靠性续验

本轮进一步修复了可复现的乱序/并发问题：

- ACP 续接使用请求内容派生稳定 child ID，并通过持久放置清理表原子认领同一 ID。竞争 provider 不再取消相同 Scheduler task，而是等待并接回持久回执；续接配置缺少 durable receipt 或 placement recovery 时会拒绝启动。新增跨 provider 并发回归，以及 PostgreSQL 原子认领集成用例。
- 放置恢复记录改用 owner token 围栏：setup owner 将 Scheduler 的 attempt/node 写入清理行时必须仍持有 token；handoff 完成只能由该 owner 删除 setup 行。若 sweeper 已接管取消，迟到 owner 的 `finish`、`recordPlacement` 和 `cancel` 都无法覆盖新 claim；provider 不会把已失去围栏的启动报告为成功。若调用方取消恰好发生在 `finish` 的数据库等待期间，provider 会重建清理 claim 并持久化取消。插件启动会为旧版清理表补齐 `claim_token` 列。
- 运行树的终态合并同时应用到控制面链接和 dsh 生命周期事件；迟到 start/旧终态不再重开节点。Ask resolved tombstone 阻止反序 pending 复活。SSE 在事件对服务端状态无变化时发布当前节点快照，避免重连客户端依据缺失的 tombstone 重放旧事件。容量裁剪只删终态叶节点、清理会话别名，并保护当前事件节点，避免运行中的后代失去父节点。

本地验证：subagent-remote、ACP 能力匹配/房间生命周期/适配器执行/会话生命周期、运行树 reducer/API 共 15 个文件通过，136 项通过；PostgreSQL 集成用例 47 项显式跳过。TypeScript `tsc --noEmit` 和 `git diff --check` 通过。PostgreSQL 的 receipts、placement recovery、host boot lease、durable start guard、governed dispatch 集成测试因 `LUMO_TEST_PG_DSN` 未配置而未执行；数据库锁与跨进程行为尚未获得真实 PG 验收。本机 Docker daemon 检查未能及时返回，未启动额外服务。

本次增量复验：subagent-remote 与运行树 reducer/API 共 11 个测试文件通过，98 项通过；placement recovery 与 receipts 的 PostgreSQL 集成用例 11 项因 `LUMO_TEST_PG_DSN` 缺失显式跳过。`pnpm exec tsc -p tsconfig.json --noEmit` 和 `git diff --check` 通过。新增 PG 回归覆盖 sweeper 接管后旧 owner 无法删除/改写取消行、assignment attempt/node 持久化以及旧表补列；这些 SQL 回归仍待配置 PostgreSQL 后实际执行。

能力匹配与容量路径本轮复核并未发现新的可复现竞态：角色能力由服务器端场景规则强制并在实际 ACP 握手后复核；Governed Dispatch 在 PostgreSQL 事务中锁定 worker 心跳并按持久执行记录计算并发容量；ACP 进程内会话容量检查与会话登记之间没有 `await`，工作区租约获取是同步原子操作。共享数据库部署、多主机节点失效转移和真实 Scheduler/Host 并发仍需在集成环境演练。

## 上游只读检查

`deepseek-harness` 保持 tracked 工作树干净，版本为 `dsh-v0.2.3-alpha.4`。本轮没有对上游执行 checkout、reset、clean 或源文件编辑。
