# 候选提交与独立 CI 检查

适用于 Governance 托管的 `platform-closed-repository-v1` 交付。系统分别记录独立审核、每仓 CI、跨仓联测与人工验收。SCM 分支保护及实际合并权限仍由仓库维护者控制。

## 部署与权限

1. 按顺序应用 [071](../../deploy/migrations/071_candidate_checks.sql) 和 [075](../../deploy/migrations/075_candidate_combinations.sql)。启动时也会幂等建表。先升级所有治理副本和连接器网关，再开启强制检查。治理进程使用内部 `LUMO_CONNECTOR_GATEWAY_URL` 和已有 `LUMO_CONTROL_PLANE_TOKEN`，浏览器和执行者无需服务凭据。
2. 按 [GitHub 只读连接器](../../shared/connectors/github.ci-checks.example.json) 在目标租户登记 `get_ci_checks` 操作。核对实际版本、允许的角色、仓库授权和出站规则。每个仓库可单独配置连接器。令牌仅授予所需仓库的 Actions、Contents、Pull requests 读取权限，并按[网关说明](../connector-gateway/github-ci-checks.md)配置合并队列查询所需能力。与发布写凭据分开。旧模板仅适用于普通 push，队列模式需要允许 `candidate_kind` 查询参数和网关内置的固定 GraphQL 查询。
3. 审核各仓工作流和受信脚本。对同仓开放 PR 的 `lumo/review-<发布许可 ID>` 分支检查当前基线、单父提交、1–8 项已有普通文本文件和修改前后的内容摘要。合并候选可包含其他队列成员，原 PR 仍须独立匹配授权清单。工作流必须核对实际检出提交与事件 SHA，防止脚本自行切回默认分支。API 元数据无法证明工作流中的业务断言质量。
4. 下表配置由可信运维角色追加。请限制策略表的更新、删除和自填时间权限。普通客户端无写策略接口。策略变更时暂停试点项目新建任务，避免多副本切换期间的时间歧义。

### 普通单仓示例

```sql
INSERT INTO governance_candidate_policies
  (realm, project_id, repository, repository_id, connector_id,
   connector_version, workflow_id, required_jobs, enforce)
VALUES
  ('default', 'pilot', 'example/portal', '123456',
   'github-ci-checks', 1, '789', ARRAY['build', 'contract'], false)
RETURNING revision, issued_at;
```

`repository_id` 和 `workflow_id` 使用 GitHub 的数字 ID，`required_jobs` 填写审批过的精确 job 名称，1–32 个且不能重复。`lumo-combination-` 前缀保留给独立联测。连接器升级后需重新审核并追加与新版本一致的策略。

### 合并队列与跨仓示例

以下示例在同一计划中将 `example/portal` 设为验收锚点，要求队列候选和 `example/api` 的独立分支提交一起通过联测。将仓库、ID、版本、工作流和任务名改为部署实际值。先将两行的 `enforce` 都设为 `false` 观察，确认角色、配额、工作流和实际授权后再为新任务追加下述强制修订。仅需单仓合并队列时把相应成员列设为空数组。

```sql
INSERT INTO governance_candidate_policies
 (realm, project_id, repository, repository_id, connector_id, connector_version,
  workflow_id, required_jobs, enforce, candidate_kind, peer_repository_ids)
VALUES
 ('default','pilot','example/api','2351','github-ci-checks',1,
  '790',ARRAY['build','contract'],true,'push',ARRAY[]::text[]),
 ('default','pilot','example/portal','123456','github-ci-checks',1,
  '789',ARRAY['build','smoke'],true,'merge_group',ARRAY['2351'])
RETURNING revision, repository, issued_at;
```

- `candidate_kind=push` 对应 `scope=github_push_head`，要求 `current_head_sha == tested_sha`，`combination_state=unsupported` 指该工作流未验证 GitHub 合并队列。跨仓联测有单独结论。
- `candidate_kind=merge_group` 对应 `scope=github_merge_group`，要求存在当前队列条目、对应基线及 PR 的队列引用，`merge_group_sha == tested_sha`，且队列 SHA 不同于原 PR 的 `current_head_sha`。网关须返回该队列事件对应的运行及重跑。旧网关、原 PR 的 push 成功、缺少队列候选或已退队均无法放行。发布草稿后由有权限的人按仓库规则转为可审查状态并入队，Governance 不执行入队或合并。
- `peer_repository_ids` 仅列其他成员的稳定仓库 ID。一个组合包含一个锚点和 1–3 个伙伴。每仓须恰好对应同一租户、项目、计划下的一个当前交付。缺失、重复、嵌套组合、跨计划借用结果或伙伴被撤权均阻止组合通过。伙伴须处在审核中或已验收，具备本轮成功结果、有效的独立审核、受控发布和自己的 CI。锚点验收不会代替其他任务的业务验收。
- 首次创建任务时的修订决定是否强制。查询和验收重新读取最新的工作流、连接器与必需任务。已强制的队列模式不能降级为普通 push，已冻结的伙伴名单也不能通过改策略移除。受强制约束的仓库 ID 变化会返回冲突。变更锚点或伙伴名单后，按新计划创建新的受控任务。

## 独立联测如何绑定版本

联测由锚点批准的同一次工作流、同一 `run_attempt` 内的独立 job 执行。受信任的准备步骤读取已批准的仓库集合，逐仓核实 PR 头、队列条目和实际要检出的候选，从这些事实生成固定清单。按十进制仓库 ID **字符串的字典序** 升序排列。每仓一行 `repository_id:current_head_sha:tested_sha`，包括最后一行在内均以单字节 LF 结尾。两个 SHA 使用 40 位小写十六进制。对完整 UTF-8 字节串计算 SHA-256 小写十六进制。以下函数可用于已审核工作流的准备步骤。

```python
import hashlib
import re

def combination_digest(rows):
    if not 2 <= len(rows) <= 4 or len({repo for repo, _, _ in rows}) != len(rows):
        raise ValueError("repository set")
    lines = []
    for repo, head, tested in sorted(rows, key=lambda r: r[0]):
        if not re.fullmatch(r"[1-9][0-9]{0,19}", repo):
            raise ValueError("repository_id")
        if not all(re.fullmatch(r"[a-f0-9]{40}", sha) for sha in (head, tested)):
            raise ValueError("sha")
        lines.append(f"{repo}:{head}:{tested}\n")
    return hashlib.sha256("".join(lines).encode("utf-8")).hexdigest()
```

锚点工作流将准备步骤的摘要暴露为 `needs.prepare.outputs.digest`。独立 job 的显示名称使用 `lumo-combination-${{ needs.prepare.outputs.digest }}`，保留前缀只允许一个匹配项。job 逐仓按准备步骤的不可变清单检出并核对 `git rev-parse HEAD`，再跑契约和联测。不要从可修改的 PR 文本、Agent 回复或页面参数读取摘要。保护工作流和脚本，防止候选变更重写联测逻辑。工作流必须保留准备步骤与实际检出的对应关系。

治理服务独立读取各仓，重算摘要。只有所有单仓检查和上述名称完全匹配的联测 job 同时成功，`verification.cross_repository.state` 才为 `passed`。返回 `job_id`、`digest` 和每仓任务、清单、CI 运行、次数、策略、PR 头与被测 SHA。成员变动产生的新摘要无法匹配旧联测。重跑或策略变动会重新读取各仓，重新绑定运行和审计，即使提交相同也不复用旧的任务结论。Web UI 使用 HTTPS 安全上下文或 localhost 上的 Web Crypto 复算摘要，能力缺失时仅显示单仓结论，跨仓显示未验证。

## 读取、验收与历史

- 单份计划 `?id=<计划>&delivery=1` 会核验配置了策略的已发布候选。每批最多并发三项外部读取，预算 12 秒。列表 `?delivery=page` 只返回适用性和策略。普通报告标记 `not_applicable`，未配置检查、未发布或无有效运行的仓库标记 `unverified`。失败、过期、排队与无权分别显示，不能沿用旧通过。
- 完成请求再次读取各仓，逐仓核对可见性、角色与连接器授权。获取外部证据后，验收事务锁定任务并重新比对计划、各成员尝试、清单、审核及策略。强制策略无当前有效证据时返回冲突。没有跨 GitHub 和本地数据库的原子提交，SCM 合并时仍需其原生门禁。
- `governance_task_audit` 中的 `candidate_observed` 按证据摘要去重，观察到不同重跑或结论时保留新行。验收记录保存在 `complete` 的 `detail.candidate_verification`。通用审计隐藏成员明细和任务标签。仅当有相应授权并观察到有效候选身份时，内部表 `governance_candidate_combination_history` 按 `evidence_ref` 保留队列和联测成员快照。仅允许具备所有成员读取权限的运维审计角色访问此表，按项目保留策略归档。审计不补录未被读取的中间运行，也不能作为未来放行凭据。
- 回退时追加 `enforce=false` 的修订以影响新任务。旧强制任务继续受保护，故障时暂停这些验收并恢复可信服务。保留 071 与 075 表结构、既往策略和历史，不切换到忽略门禁的旧实例。
- 换机后在专用数据库设置 `LUMO_TEST_PG_DSN`，本目录执行 `go test -p 1 ./internal/domain ./internal/store ./internal/server -run '^Test(Candidate|ProjectPlanDelivery|RepositoryReview|RunReviewForcesExact)' -count=1 -v`。核实 PG 用例未跳过。模拟网关测试以外，另在隔离仓验证权限撤销、入队退队、重跑、伙伴换头、错误摘要和实际工作流。不得用生产令牌试验。
