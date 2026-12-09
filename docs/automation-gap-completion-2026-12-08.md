# 自动化管理、CI 诊断与 Bot 记忆补齐

日期：2026-12-08。对应当前开发复核中的 P1-1、P1-4、P2-4（同项目 Bot 记忆与持久执行恢复视图）。

## 已实现

- `agent-teams/src/automation-management.ts` 提供持久 binding 列表、版本化管理、审计原因、累计预算调整、归档、后继创建、回执核对和准入前取消。后继继承已消耗预算、CI 成功状态和记忆范围；旧 generation 的事件回执仍参与防重。先冻结并 CAS 保留后继 ID，再创建新记录，中途重启可恢复；未物化后继不能接收事件。
- 已准入的不确定执行只能读取 Thread 的终态回执核对，不能重跑工具；未写 admission hash 的占用可取消，CAS 撤销所有权后迟到的 admission callback 必须失败。预算不因取消退还。界面显示异常待办、剩余额度、容量、恢复动作、历史回执与审计。
- 同项目记忆登记必须提供会话、闭区间记录范围和说明，经现有 session owner 校验及 freshness 校验后持久保存。触发时自动引用未撤销的范围并重新校验授权，只投影 user/assistant 文本，最多每范围 200 条、总文本 32k。每次回执记录实际来源；撤销后重启仍生效，外部事件不能用旧 `memory_ref` 绕过已管理范围。
- `automationManagement` Cordis 服务供已认证 BFF 使用；`/lumo/api/automation-bindings` 及详情 POST 校验 realm/user/project 精确归属，不向浏览器暴露 service token。独立 UI 为 `AutomationManagementPanel`，由主工作台收件箱挂载。运行时另保留 `/lumo/runtime/automation-bindings` 的 service token 管理接口。
- GitHub 签名 webhook 提取 repository/run/head SHA/PR 关联。Flow 的 `agent.ci-repair` 可配置已审核 CI 诊断连接器；读取前检查操作为 GET/read 和固定版本，读取后检查网关生成的 `operationContract`、repo/run/head/current head、失败 job/step/logs，再传给持久 Thread。权限、日志、版本或提交核对失败时不发起修复。
- 新增 Connector `adapter: github-ci-context`：复用现有 Vault/managed OAuth、当前注册表、调用者策略、熔断和计量。逐次 API/下载请求重新核对 connector 版本、策略及额度。读取 workflow、当前分支、job/step、实际日志，末尾再次核对分支 SHA。当前支持同仓库 workflow_run；fork workflow 拒绝并要求独立审核绑定。
- GitHub 下载跳转只能来自已授权 API 响应，允许官方 Actions 日志域 `results-receiver.actions.githubusercontent.com` 或单层 `*.blob.core.windows.net`，并要求 connector egress 同时允许。只接受 HTTPS，无用户信息/端口/片段；新下载请求不携带 Authorization/Cookie，不跟随第二次跳转，保留实际拨号 DNS/私网防护。每次诊断最多 30 秒、24 请求、300 个 job、8 个失败 job、2 MiB 总响应和 24k 日志字符；日志始终经过现有脱敏器。

## 配置与 API

现有 `github.oauth.example.json` 已增加只读 `get_ci_context` 操作及官方日志域。由管理员注册连接器后，将实际登记版本填入审核 Flow；不猜测版本、不读取浏览器提供的 URL。

```json
{
  "operator": "agent.ci-repair",
  "config": {
    "bindingId": "reviewed-binding",
    "projectId": "reviewed-project",
    "ciContext": {
      "connectorId": "github",
      "operation": "get_ci_context",
      "connectorVersion": 1,
      "repository": "owner/repo"
    }
  }
}
```

`connectorVersion: 1` 仅是示例，实际需取连接器目录登记值。Bot 的 assignee/team/captain 及身份授权仍按既有 Flow 要求配置。未设置 `ciContext` 的历史 Flow 保持原行为；要自动抓取日志必须明确配置它。

管理 GET 返回 `items` 或详情 `{id,threadId,version,status,maxRepairAttempts,remainingRepairs,receiptCount,capacityReached,pending,successorReady,state}`。详情 POST 均提交 `{action,version,reason}`：

| action | 附加参数 | 行为 |
| --- | --- | --- |
| archive | 无 | 停止接收新事件，旧回执可读 |
| rotate | successorId | 要求已归档且无未决执行，继承预算与来源 |
| budget | maxRepairAttempts | 1–10，不能低于已消耗额度，追加审计 |
| reconcile | eventId | 仅查询持久 Thread 终态 |
| dismiss-unadmitted | eventId | 取消尚未持久准入的占用并阻止迟到执行 |
| memory-add | memoryId、label、reference | 校验同项目来源并登记 |
| memory-revoke | memoryId | 撤销后续引用，历史回执保留来源 |

## 验证

- 自动化生命周期、旧触发器、UI、BFF 四个目标文件：26 项通过。
- 加入 agent-teams/index 回归：五个文件 43 项通过。额外 thread-runner 回归在收集阶段受本机上游 testkit 缺少 `@deepseek-ai/dsh-tool-executor-native` 阻塞；未修改上游以绕过问题。
- `flows` 的 `internal/bot`、`internal/engine` 全包通过；覆盖签名 CI 身份、登记版本、写操作拒绝、伪造 contract、过期 SHA、缺失日志时不派发。
- `connector-gateway` 的 `internal/gateway`、`internal/registry` 全包通过；覆盖下载无凭证、API origin、恶意跳转、二次跳转、体积限制、读取中撤销、错 job、当前 SHA 变化。
- 平台 Node TypeScript 与 UI 独立 typecheck 通过；`git diff --check` 通过。
- 上游只读检查：`git -C deepseek-harness status --porcelain -uno` 空，`describe` 为 `dsh-v0.2.3-alpha.4` 无 dirty。

测试通过证明实现和模拟协议行为；真实 GitHub OAuth/Vault、外部账户、跨节点部署以及真实系统休眠需要在部署环境验收。本文不把 Bot 的持久回执管理等同于任意原生/ACP 工作负载的自动恢复。

## 官方协议核对

2026-12-08 实际读取 GitHub 官方文档：

- https://docs.github.com/en/rest/actions/workflow-jobs ：job 日志返回 302 Location，短时下载地址；job 含 run_id/head_sha/steps。
- https://docs.github.com/en/actions/reference/runners/self-hosted-runners ：日志、summary、artifact 的通信域包括 results-receiver.actions.githubusercontent.com 与 *.blob.core.windows.net。

适配器固定 API 版本 `2026-03-10`（官方页面当前示例），无通用重定向放宽。
