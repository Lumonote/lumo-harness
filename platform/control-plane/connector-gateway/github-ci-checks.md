# GitHub 交付检查连接器

`github-ci-checks` 只读操作 `get_ci_checks` 支持两种候选。默认读取原 PR 分支上的 `push` 工作流。显式指定 `candidate_kind=merge_group` 时，读取当前 PR 在 GitHub 合并队列中的组合提交及对应的独立工作流。两种结果不能互换。

## 配置

1. 使用[注册模板](../../shared/connectors/github.ci-checks.example.json)。授权范围限目标仓库，使用受控凭据和 GitHub Actions、Contents、Pull requests 及仓库元数据的读取能力。使用前确认凭据能读取该仓的合并队列。若队列或请求字段不可见，保留未验证状态。
2. 旧模板 `allowedQuery=["workflow_id"]` 继续支持原调用。启用合并队列需注册含 `["workflow_id","candidate_kind"]` 的模板，已有注册项按实际版本递增。同步更新治理策略绑定的连接器版本和受信工作流数字 ID。仅旧注册项时，含新参数的请求会被拒绝。
3. 在受保护基线启用独立 [GitHub Actions 合并队列触发器](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue)。流水线应检出事件提交，校验工作副本 HEAD 与 `GITHUB_SHA` 一致，并执行策略指定的必需作业。队列策略、受保护工作流、依赖与 runner 归仓库管理员维护。平台从 GitHub 取得工作流和作业声明的被测提交，无法探查 runner 内任意脚本是否另行切换工作副本。

## 调用合同

下列内容是发给已注册连接器调用入口的 JSON 请求体。仓库、拉取请求号、工作流与候选类型由受信服务从冻结策略和发布记录推导。示例数字不代表实际部署。

```json
{
  "operation": "get_ci_checks",
  "expectedAdapter": "github-ci-checks",
  "expectedConnectorVersion": 1,
  "pathParams": {"owner": "example", "repo": "project", "pull_number": "12"},
  "query": {"workflow_id": "45", "candidate_kind": "merge_group"}
}
```

调用方不可提供 CI 运行号、分支、提交、作业结果、GraphQL 文档、自定义正文、请求头或幂等重放键。注册操作仍为 `GET` 和 `write=false`。网关只向 `api.github.com` 发出受控读取。GitHub GraphQL 使用 `POST /graphql` 传输固定的查询文档，变量只有 owner、repo 和 PR 号。该请求与其他子请求共用现有凭据、权限复查、限流、禁止重定向和超时限制。每次操作最多 40 次子请求，累计响应最多 2 MiB，配置更严时取更低值。

结果保留 `operationContract`。`body` 中的 `repository_id`、`pull_number`、`workflow_id`、`run_id` 和 `jobs[].id` 使用十进制字符串。`run_attempt` 为整数。`files` 是 **原 PR** 的冻结范围，记录 `path`、`before_sha256`、`after_sha256`。旧调用不传 `candidate_kind` 时保持原输出。显式使用新参数时回传该字段。

| 组合模式字段 | 含义 |
|---|---|
| `base_branch`、`base_sha` | 受保护目标分支和当前基线 |
| `head_branch`、`head_sha` | 受控 PR 源分支与原始头提交 |
| `candidate_kind` | 固定为 `merge_group` |
| `queue_entry_id` | 当前 PR 的 GitHub 活动队列条目 ID |
| `merge_group_ref` | 完整临时引用 `refs/heads/gh-readonly-queue/{base_branch}/pr-{pull_number}-{40位小写十六进制}` |
| `merge_group_sha` | 从当前队列条目与真实临时引用共同取得的组合提交，独立于运行记录 |
| `tested_sha` | 所选工作流运行的头提交，存在运行时必须等于 `merge_group_sha` |
| `status`、`conclusion`、`jobs` | 本工作流最新一次运行、最新尝试的状态与作业列表 |

**无符合条件的运行**时，仍返回当前组合身份，`tested_sha`、`run_id`、`status`、`conclusion` 为空字符串，`run_attempt` 为 0，`jobs` 为空数组。上层必须保持未验证。HTTP 200 只表示读到了完整快照。作业缺失、待运行、失败、未满足策略时均不能作为通过证据。连接器错误时不返回可复用的旧结论。

## 组合候选约束

- 保持原同仓、开放 PR、`lumo/review-` 分支和单提交基线要求。原 PR 只接受 1 至 8 个已有普通文本文件的受控修改，每个文件最多 3072 字节。必须同时匹配发布记录与治理层冻结清单。
- [GitHub GraphQL 队列条目](https://docs.github.com/en/graphql/reference/pulls#mergequeueentry)须指向当前仓库、本 PR 及当前头。草稿、离队、排队未生成候选、不可合并、元数据缺失及 GraphQL 部分失败均拒绝。只接受 `AWAITING_CHECKS`、`MERGEABLE` 或 `LOCKED` 且已有明确组合提交的条目。
- [Git 引用](https://docs.github.com/en/rest/git/refs#list-matching-references)必须唯一并与队列头一致。上述临时引用格式是当前适配器支持范围。若托管方改变格式，保持未验证。分支末尾的十六进制串不用于推断被测提交。
- 组合提交第一父提交必须与队列条目基线相符。前序 PR 生成的预测基线还需证明继承当前受保护基线。组合树中原 PR 各受控文件的模式和 Git blob 必须完全一致，`.github` 子树须与受保护基线一致。此限制防止将其他排队 PR 改动的工作流定义视作同一检查。
- 仅查询指定数字工作流、`merge_group` 事件、精确临时分支及组合 SHA 的[运行列表](https://docs.github.com/en/rest/actions/workflow-runs#list-workflow-runs-for-a-workflow)。排除入队前的旧运行，按最高 `run_number` 选择当前运行，通过[尝试级作业接口](https://docs.github.com/en/rest/actions/workflow-jobs#list-jobs-for-a-workflow-run-attempt)核对最新尝试。拒绝同名重复作业、错误仓库、错误事件、旧 SHA 和截断列表。每次最多 100 份运行与 100 个作业，超出时拒绝推断。
- 取证后复读最新运行、PR、队列条目与活动引用。若运行或尝试、位置、条目、基线、组合 SHA 或引用发生变化，本次结果无效。快照无法锁定 GitHub 外部状态，最终验收前仍须重新读取。跨仓组合由治理层分别核验各仓并绑定整组结果。

## 换机后执行

本轮只交付代码和回归用例。以下操作留到验证机器运行。Go 版本按模块 `go.mod`。第一组只使用本地模拟传输，第二组需先提供可独占的空 PostgreSQL 测试库，不使用生产库或前一台机器的临时 socket。

```sh
cd platform/control-plane/connector-gateway
go test -p 1 -count=1 ./internal/gateway ./internal/registry \
  -run 'Test(GitHubChecks|QueueCandidate|QueuePredictiveBase)'
```

```sh
# 在相同模块目录，通过受控环境注入 LUMO_TEST_PG_DSN 后执行
test -n "$LUMO_TEST_PG_DSN" && go test -p 1 -count=1 ./...
```

另在受权的隔离仓库由仓库负责人准备受控 PR，分别保留未入队、已入队且无运行、组合检查通过、重跑进行中、撤队和重新入队各状态的脱敏快照。将同一 PR 的 `push` 成功结果与组合结果交叉比对。更换队列条目、工作流、仓库、分支、候选 SHA 或最新尝试后，旧成功记录不得继续放行。本地回归不替代真实 GitHub 合并队列演练。
