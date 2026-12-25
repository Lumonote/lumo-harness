# 项目验收与派单排查

在仓库根目录运行 `python3 platform/deploy/project-acceptance.py` 可查看七项检查所需的环境变量和参数。默认只列计划，不访问服务、数据库或证据文件。使用 Python 3.9 及以上版本。实际查询需要支持 `\getenv` 的 psql、只读 PostgreSQL 服务和稳定的隔离环境。

`--execute` 才会执行。可多次指定 `--only`，缺省执行全部。标准输出为单份 JSON。计划模式和所选检查全部通过返回 0，任意一项失败返回 1，其余因缺少配置未验证的情况返回 2。自动化应同时检查 `status == "passed"` 和 `checks` 的范围。只选择一项时，结果只覆盖该项。

## 准备环境

- 通过受控环境注入 `LUMO_CHECK_REALM` 和 `LUMO_CHECK_PGSERVICE`。后者是 libpq 服务名。需要时设置 `PGSERVICEFILE` 和 `PGPASSFILE`，使用最小权限的只读账号。业务表、治理表、调度表要在同一数据库可见。脚本执行只读事务，查询超时会报失败。
- 性能与双账号检查的 `LUMO_CHECK_PROGRESS_URL` 只能是同一受信任主机的 HTTPS 进度地址，路径为 `/v1/workforce/progress` 或 `/lumo/api/workforce/progress`。前者使用 `LUMO_CHECK_TOKEN` 作为 Bearer，后者使用测试账号的会话 Cookie 值。请勿将账号凭证放入 URL、参数或验收报告。
- 项目观测指定 `LUMO_CHECK_PROJECT_ID`。双账号另设 `LUMO_CHECK_PEER_TOKEN`、`LUMO_CHECK_PLAN_ID`、`LUMO_CHECK_TASK_ID`。两名不同账号都需能读取目标计划的该项交付。
- 完成当前版本全部迁移，核对 Governance 实际副本数和每实例的 `LUMO_GOVERNANCE_DELIVERY_MAX`。以下参数仅演示调用，各预算应使用部署约定值。

## 1 万、10 万、100 万可见任务

准备三个稳定测试项目。将主账号按指定范围能看到的任务数分别固定为 10000、100000、1000000，把项目 ID 写入 `LUMO_CHECK_PROJECT_ID_10000`、`LUMO_CHECK_PROJECT_ID_100000`、`LUMO_CHECK_PROJECT_ID_1000000`。脚本不写入数据，也不会自动创建百万条任务。

```sh
python3 platform/deploy/project-acceptance.py --execute --only performance \
  --scope mine --samples 50 --page-size 50 --concurrency 4 --request-timeout 20 \
  --replicas 2 --delivery-max 4 --max-p95-ms 800 --max-pending 64
```

每档执行 20 至 200 对真实 HTTPS 请求，每对先取首页，再用服务返回的游标取下一页。并发为 1 至 16 对。逐对校验可见任务总数、范围、页长、游标前进及跨页去重。记录首页和下一页 P50、P95、P99、吞吐量和测量前后共享队列变化。两页的 P95 各自受预算约束。耗时覆盖 HTTPS 建连至响应体读取，不含界面渲染，也不代表遍历全部任务所需时间。已有单项目命令 `project-readiness.py` 仍可用，加 `--matrix` 可单独运行相同三档检查。

## 排查积压和跨节点恢复

```sh
python3 platform/deploy/project-acceptance.py --execute --only operations \
  --replicas 2 --delivery-max 4 --max-pending 64 --max-deferred 2 \
  --max-age-seconds 300 --hours 24 --observations 5 --interval-seconds 10

python3 platform/deploy/project-acceptance.py --execute --only handoff --only devices --only engines \
  --hours 24 --max-resume-ms 60000
```

`operations` 连续取 2 至 10 次全库共享队列快照，间隔为 1 至 60 秒。逐点核对待投递量、退避量、有效租约、逾期租约、非法记录和最旧等待时间。有效租约上限按副本数乘单副本并发预算计算，逾期及非法记录必须为零。`delta` 为末次与首次之差。Prometheus 的 `LumoProjectDeliveryBacklog` 按副本最大值去重。最旧等待达到 300 秒、存在过期租约，或近 10 分钟待投递量增长且有退避任务，持续 2 分钟会触发 P2。

`project-observation.sql` 在指定项目近 1 至 168 小时内查找最新 20 条异常。每条包含任务和运行标识的 UTF-8 SHA-256 前 24 位十六进制、尝试次数、投递次数、原因以及后续接管耗时。获得原始 ID 的授权人员可在本地计算相同摘要，关联排查调度死信、执行回执和租约。报告不输出任务正文、节点、账号、原始 ID、会话和报错正文。可关联摘要仍按内部资料保管。

- 按[双节点验收剧本](../../docs/distributed-project-management-review-2026-12-15.md)在隔离环境完成一次失联、重新派单和交付。脚本只查询已发生的事件，不会断网、停进程或触发重试。`handoff` 要求两个不同账号读到同一计划修订、同一任务的完成回执、运行、尝试次数和清单摘要。数据库还需证明上次运行存在同节点同调度尝试的 `node_lost` 死信、无旧完成回执，下一次运行已由不同节点完成，且当前进度指针、执行者、调度状态和清单相符。
- 恢复耗时从失联运行记录的结束时间算到下一次运行开始，含等待审批与重派。它不覆盖断线到发现故障的时间。项目级结果给出符合上述数据库条件的次数和 P95，没有样本时 P95 为空。双账号检查对指定任务单独应用 `--max-resume-ms`。
- `devices` 要求至少两个不同节点有匹配已完成设备命令的可信设备交付。`engines` 要求至少两种不同的可信交付执行上下文引擎。统计只覆盖窗口内当前已完成的运行。同一设备的不同会话不重复计数。物理机器的独立性、模型效果、任意外部工具的授权需另行验收。

## 恢复证据与桌面发行包

```sh
python3 platform/deploy/project-acceptance.py --execute --only recovery --only release
```

两项共用 `LUMO_CHECK_POLICY` 指向的[生产验收策略](../../docs/production-evidence-contract.md)。策略中的 `release` 是 Helm 名称。

- `recovery` 还需要 `LUMO_CHECK_OBSERVATIONS` 观察文件和 `LUMO_CHECK_EVIDENCE_ROOT` 本地证据目录。复用完整生产证据校验，检查集群、版本、独立故障域、时间窗、证据摘要、数据库切换、PITR 的 RPO/RTO 和应用恢复等必需场景。结果只证明输入符合合同，不能替代实际恢复演练及独立审计。
- `release` 从 `LUMO_CHECK_ARTIFACT_DIR` 指定的同一目录读取 darwin-arm64、darwin-x64、win-x64 三份已签名安装包及其同名追加 `.release.json` 的回执。核对平台与上游提交、当前 `platform/package.json` 版本、运行时总尺寸及文件数预算、文件长度、SHA-256、签名回执和 macOS 公证状态。缺少目标、重复、无证书、符号链接或被改动的文件都无法通过。安装包与回执需来自可信发布渠道。工具不执行安装包，真实系统签名链、安装、升级和启动仍需在对应系统上验证。

## 离线测试

```sh
python3 -B -m unittest discover -s platform/deploy/tests -p 'test_project*.py'
bash platform/deploy/alerts-verify.sh
```

离线测试使用模拟请求、数据库结果与临时文件。它们不构成目标环境验收报告。
