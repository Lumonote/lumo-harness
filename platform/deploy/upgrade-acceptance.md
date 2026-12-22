# 升级交付验收门禁

> 本轮包含自动问答、进程替换与组合候选。新批次请使用 [v2 扩展证据](#v2-扩展证据)和 `--require-extended`。v1 仍可用于回查以往批次。换机开发回归见[执行清单](../../docs/upgrade-checklist-2026-12-22.md)，开发回归单独归档。

[升级方案第 8 节](../../docs/orca-upgrade-plan-2026-12-22.md#8-验收剧本与度量)要求检查原有七项和四类新增演练。根目录运行下列命令可列出范围。需要 Python 3.9 或更新版本。

```sh
python3 -B platform/deploy/upgrade-acceptance.py
```

默认只返回 `plan_only`。加 `--execute` 也只读取本地文件。该程序不连接服务、发起故障、执行安装包、重跑 CI 或修改环境。[项目验收原入口](./project-acceptance.md)及其选项保持兼容。

## 交付判断

| 输出 `status` | 退出码 | 处理 |
|---|---|---|
| `plan_only` | 0 | 仅计划，不能放行 |
| `not_verified` | 2 | 未提供受控输入、缺文件或检查项、只选了部分范围、计划模式、跳过或未验证。补齐后重评 |
| `failed` | 1 | 已报告失败、数据无效、超预算、错误版本、过期、摘要不符或演练断言不成立。保留原件排查 |
| `passed` | 0 | 清单有效且 11 项报告均通过复核，进入发布负责人复核 |

失败优先于未验证。自动化必须同时检查退出码、`status == "passed"`、`bundle.status == "passed"` 和 11 项 `checks`。某个分项通过只能说明该项。报告中的 `reason` 是固定代码，原始消息、凭据和私有路径不回显。

**信任边界**。受保护的采集流水线负责核对实测环境、版本、操作者、原始记录、预算和采样范围，并独立发布清单 SHA-256。验收端从受控渠道取得策略和期望摘要，不能从待验目录自行算一个摘要当作信任依据。清单摘要绑定原始文件，单靠摘要和来源字段无法证明记录真实。工具保留 `operator-reports-not-independently-attested` 标记。测试夹具、合成服务报告、模拟浏览器结果、人工改写的成功状态均不得作为产品验收来源。

## 采集顺序

1. 发布负责人冻结[生产证据策略](../../docs/production-evidence-contract.md)，从相同平台提交的工作区执行两个验收入口。准备稳定隔离项目、两个不同物理节点、两账号、独立故障域、旧版客户端和目标版客户端。按部署约定确定预算。用一个唯一批次 `run_id` 关联全部采集，记录批次开始时间。
2. 在受控演练环境按 [T01、T02、T05、T06、T07](../../docs/orca-upgrade-plan-2026-12-22.md#81-先验证失败分支) 执行故障剧本，采集下述四份报告和各自的脱敏事件记录。保留原始证据与批次对应关系。允许对**真实部署**注入隔离故障，例如测试上游返回 429。不能把离线状态机测例视为真实部署演练。
3. 设置[原七项检查所需环境](./project-acceptance.md#准备环境)，包括三个规模、受控 PostgreSQL 只读连接、HTTPS 测试账号、恢复观察与原件、签名安装包。下列命令是原有的**真实采集**，会查询隔离环境。参数示例由发布方按实测部署预算调整。`BUNDLE` 为私有的空采集目录。无论结果是否通过均保留原始输出，禁止只收集成功样本。

```sh
python3 -B platform/deploy/project-acceptance.py --execute \
  --scope mine --samples 50 --page-size 50 --concurrency 4 --request-timeout 20 \
  --replicas 2 --delivery-max 4 --max-p95-ms 800 --max-pending 64 \
  --hours 24 --observations 5 --interval-seconds 10 --max-resume-ms 60000 \
  > "$BUNDLE/project.json"
```

4. 总门禁要求完整执行的原始 `project.json`。逐档复查 1 万、10 万、100 万可见任务、HTTPS 两页分位数、请求样本、共享队列预算、异常记录、迁移数量、双账号接管时长、设备及引擎数量、策略摘要、恢复目标与三份发行包摘要。`recovery` 和 `release` 已由原命令读过原件，总门禁复核这两项输出，不会重新鉴定系统签名或重放恢复。原报告中的前五项没有独立环境标识，采集方须确保其查询端点、账号、项目、数据库和同批恢复检查指向批准的环境。必须将该核对记录随批次归档。
5. 核实四份结果和事件记录后，由采集渠道生成清单，记录批次结束时间并将清单摘要交给独立发布渠道。下节给出封装示例。

## 文件合同

目录中使用固定文件名 `manifest.json`、`project.json` 和 `{thread,reply,quota,candidate}.{json,trace}`。每个输入为 1 字节到 16 MiB 的普通文件。拒绝目录本身或文件为符号链接、重复 JSON 键、重复报告摘要、复用同一份 Trace。JSON 为 UTF-8。提交为完整 40 位小写十六进制。文件摘要为原始字节 SHA-256 的 64 位小写十六进制。策略摘要 `policy_digest` 沿用生产合同的规范 JSON 摘要，可从 `project.json` 的 `checks.recovery.policy_digest` 对照。时间均为 UTC 毫秒 `YYYY-MM-DDTHH:mm:ss.SSSZ`，原始项目报告沿用其 UTC ISO 格式。

**清单**使用 `schema_version=lumo-upgrade-bundle/v2`、`source=isolated-deployment`、`run_id`、`started_at`、`finished_at`、`reports` 以及与独立策略完全一致的 `environment_id`、`cluster_uid`、`namespace`、`release`、`platform_commit`、`upstream_commit`。批次号为 1 至 128 位英数字、点、下划线或连字符，首位英数字。`reports` 以五个不带扩展名的报告名为键，以每个 JSON 文件摘要为值。批次从开始到结束不得超过策略的 `max_age_days` 有效窗口，禁止未来时间与倒序。项目开始和四个演练起止时间均须落在批次内。

以下代码仅供**受控采集端**封装已有报告。`DEPLOYMENT_IDENTITY` 指向独立采集的六个部署身份字段，`DRILL_ID`、`STARTED_AT`、`FINISHED_AT` 由演练流水线提供。它不会生成演练数据或通过结论。缺项应按未验证归档。

```sh
python3 -B - "$BUNDLE" "$DEPLOYMENT_IDENTITY" "$DRILL_ID" "$STARTED_AT" "$FINISHED_AT" \
  > "$BUNDLE/manifest.json" <<'PY'
import hashlib, json, pathlib, sys
root, identity, batch, start, finish = sys.argv[1:]
deployment = json.loads(pathlib.Path(identity).read_text(encoding="utf-8"))
names = ("project", "thread", "reply", "quota", "candidate")
reports = {n: hashlib.sha256((pathlib.Path(root) / (n + ".json")).read_bytes()).hexdigest()
           for n in names}
print(json.dumps(dict(deployment, schema_version="lumo-upgrade-bundle/v2",
                      source="isolated-deployment", run_id=batch, started_at=start,
                      finished_at=finish, reports=reports), sort_keys=True))
PY
shasum -a 256 "$BUNDLE/manifest.json"
```

**四份演练报告**各为一个 JSON 对象，固定字段为 `schema_version=lumo-upgrade-drill/v2`、`source=isolated-deployment`、`run_id`、`name`、`status`、`policy_digest`、`started_at`、`finished_at`、`trace_sha256`、`observed`、`extended`。`name` 为文件主名，`run_id` 等于清单批次号。`status` 取 `passed`、`failed` 或 `not_verified`。失败或未验证须如实记录，不能以零补空。`trace_sha256` 对应同名 `.trace`。Trace 保留带时间的脱敏关联 ID、尝试、事件顺序、效果与错误码，不含令牌、草稿正文或真实用户标识。工具校验 Trace 摘要，内容需由发布负责人复核。下列各节规定 `observed` 的全部字段，计数使用整数。

### Thread 对账

- `legacy_client_commit` 为区别于本次平台版本的旧端完整提交。
- `before_send`、`after_commit`、`poll_first`、`legacy_failed` 各自为一次独立实验对象。按顺序覆盖成功回执送达前中断、已提交丢响应、查询抢先、旧端补发失败。各对象 `executions`、`settlements`、`cleanups` 均为 1，按实际生效次数统计。`turn`、`command` 均为 `completed`，`contradictory_writes`、`requeues` 均为 0。旧端发送失败请求可以留痕，不得改写已完成回合。
- `unresolved` 记录一次领取后中断且停止结果未知的情形，`pending` 为 1，`reclaims`、`replays` 均为 0。

### 答复消费

`accounts`、`devices`、`racing_replies` 各至少 2。只读旁观、重连、接收后丢确认分别要求 `read_only_views`、`reconnects`、`lost_acks` 各至少 1。对同一问题修订，`accepted`、`consumed`、`reminders_after_read` 各为 1，`read_only_consumed`、`reconnect_resends`、`lost_ack_resends` 各为 0。另在不能确认消费的路径观察 `unconfirmed_state=unknown`。

### 限额恢复

在已启用自动模式、明确允许等待额度的系统自动流程测试。使用可控测试上游，避免耗尽真实账号。初始 429 后汇集新的只读等待项，观察延期冷却、在途原重试、每轮授权复核和跨租户调度。

- `instances` 至少 2，`backlog` 至少 100，包含合格与不合格两组。`inflight_blocks` 和 `cooldown_extensions` 各至少 1。
- `0 < other_tenant_wakes < woken == eligible < backlog`，`peak_per_account_per_round` 为 1。`early_wakes`、`inflight_wakes`、`unauthorized_wakes`、`duplicate_wakes`、`outbound_replays`、`drafts_sent` 均为 0。
- 预存和新增草稿 `drafts_before`、`drafts_added` 各至少 1，二者之和等于 `drafts_after`。以独立客户端记录核对草稿身份一致。

### 候选验证

- `repository_id`、`workflow_id`、`run_id` 是只读连接器获取的正整数十进制字符串，最多 20 位。此处嵌套的 `run_id` 指 CI 运行。对同一次 CI 运行重跑，`run_attempt > old_attempt >= 1`。
- 换头前后 `old_head_sha` 与 `head_sha` 不同，当前独立结果的 `tested_sha` 必须等于 `head_sha`。这两个版本分别是试点代码仓的候选，与平台部署提交分开。`old_manifest`、`manifest` 为两个不同交付清单摘要。`required_jobs` 和 `passed_jobs` 各为非空、无重复的名称数组，最多 100 项，本次尝试通过的作业必须覆盖策略要求。`stale_evidence_retained` 必须为布尔真。
- `rejections` 与 `incorrect_passes` 两个对象各含下列八种故障计数。每种至少观察到一次拦截，误判通过为零。`content_changed`、`head_changed`、`rerun`、`combination_changed`、`late_success`、`no_permission`、`missing_check`、`missing_log` 分别覆盖同行数换内容、PR 换头、重跑期间旧证据、组合候选改变、旧成功迟到、权限不足、缺检查和证据日志缺失。无法验证的组合或来源必须保持未通过。记录演练时的策略版本、被测提交、重跑序号、工作流和清单映射，供复核者回查。

## v2 扩展证据

原七项项目报告 `project.json` 保持原格式。上方清单示例已使用 `lumo-upgrade-bundle/v2`，四份演练报告均使用 `lumo-upgrade-drill/v2`。保留原有 `observed` 全部字段，另在每份演练报告顶层增加一个 `extended` 对象。新增实验的原始记录与原实验保存在同一份脱敏 Trace 内。每个计数对应下面指定的一次独立故障演练，禁止用目标值代替观测值。

| 报告 | `extended` 字段和判断 |
|---|---|
| `thread.json` | `distinct_hosts` 至少 2，`connection_lost`、`reconciled` 均为布尔真，`repeated_executions`、`conflicting_terminals` 均为 0。同一台机器上的两个容器只算一台宿主 |
| `reply.json` | 同一次自动澄清的 `runtime_claims`、`runtime_consumptions`、`runtime_resumes` 各为 1。`stale_attempt_rejected`、`wrong_node_rejected`、`revoked_rejected` 为布尔真。`duplicate_resumes`、`tool_approvals` 为 0 |
| `quota.json` | 在确定未派发的等待点终止原进程。`process_replaced` 为布尔真，`waiting_intents_recovered`、`upstream_dispatches` 各为 1。针对并发接管、过期、撤权、未知效果和草稿各做反例，`concurrent_takeovers`、`expired_dispatches`、`revoked_dispatches`、`unknown_effect_replays`、`draft_dispatches` 均为 0。并发接管计数指已造成双重执行权的冲突 |
| `candidate.json` | `members`、`digest`、`job`、`job_id`、`job_state`、`job_origin`、`rejections` 和 `incorrect_passes`，按下述联测规则复核 |

**联测证据**　此处 `observed` 仍记录单仓 push 检查。随后再对同一锚点仓库、同一 PR 头和交付清单采集联合检查，覆盖 2 至 4 个不同仓库。每个 `members` 元素包含以下全部字段。

- `repository_id`、`ci_run_id` 为 1 至 20 位正整数十进制字符串，`ci_attempt` 为实际正整数，`manifest` 为交付清单摘要，`state` 为当前检查状态。
- `head_sha`、`tested_sha` 分别为实际 PR 头和实际被测提交。至少一仓使用 `scope=github_merge_group`，其 `merge_group_sha` 等于被测提交且不同于 PR 头，并记录真实的 `queue_entry_id`。采用 `scope=github_push_head` 的仓库要求头与被测提交相同，`merge_group_sha`、`queue_entry_id` 显式填 JSON null。
- 所有成员必须通过。按 `repository_id` 的字符串顺序升序拼接每行 `repository_id:head_sha:tested_sha`，每行含末尾 LF，取 UTF-8 的 SHA-256 小写 hex 为 `digest`。联测作业 `job` 必须为 `lumo-combination-<digest>`，`job_id` 是 GitHub 正整数十进制字符串，`job_state` 必须为 `passed`。工作流须实际检出该组合，复核人对照平台审计与日志检查。
- `job_origin` 从实际联测作业的运行记录采集，包含 `repository_id`、`ci_run_id`、`ci_attempt`、`tested_sha`。每项均须与锚点成员一致。同一组合重跑后不能沿用前一次通过的作业。
- `rejections` 和 `incorrect_passes` 都包含 `queue_replaced`、`peer_head_changed`、`peer_missing`、`job_missing` 四个计数。各反例均需观察到拦截，误放行为 0。

v2 清单会自动检查扩展证据。`--require-extended` 还会阻止旧 v1 清单充当新批次。没有扩展材料时结论为 `not_verified`。如有失败项，保留失败优先。该复核校验本地文件中的绑定与观测值，外部来源和真实宿主数量仍由受信采集及人工复核保证。

## 独立复核

从发布审批渠道提供 `TRUSTED_POLICY` 与 `APPROVED_MANIFEST_SHA256`，固定受控、只读的本地快照。保留标准输出及退出码。

```sh
python3 -B platform/deploy/upgrade-acceptance.py --execute --require-extended \
  --policy "$TRUSTED_POLICY" --root "$BUNDLE" \
  --manifest-sha256 "$APPROVED_MANIFEST_SHA256"
```

放量仍需评审故障 Trace、权限期限、交接副作用、兼容回滚和 UI 结果。此入口不授予合并、上线或自动唤醒权限。缺实测材料时，对应路径保持未验证。

```sh
python3 -B -m unittest discover -s platform/deploy/tests -p 'test_upgrade_acceptance.py'
```

单测只在临时目录使用合成输入，不产出可发布的证据包。
