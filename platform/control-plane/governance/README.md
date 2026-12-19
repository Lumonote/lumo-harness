# Governance 进度查询与投递运维

## 验证进度分页

`GET /v1/workforce/progress` 接受 `scope=mine|department|all`、`worker_kind`、`project_id`、`risk`、`q`、`limit` 和 `cursor`。每页默认 50 条，最大 200 条。翻页时原样传回 `next_cursor`，保持用户、Realm、范围和过滤条件不变。当前页面没有更多任务时，`next_cursor` 为空。

- `summary` 和 `by_worker_kind` 统计当前请求内全部可见且匹配的任务，`summary_scope` 为 `filtered_scope`。下一次请求会重新判断授权、计划和时效，撤权后不会沿用旧统计。
- PostgreSQL 在同一只读、可重复读事务里检查任务 ACL 和项目成员关系，计算统计、按创建时间和 ID 倒序取下一页，再读取这一页的任务详情与检查点。活跃项目或成员表不可用时，带项目的任务不会进入结果。
- 配置外部 OPA 后，每条匹配的任务都要通过独立授权。服务按顺序读取轻量字段，累计统计时只保留一页外加一个候选 ID。外部策略调用次数仍随匹配任务数增长。文本搜索保留 Go 的 Unicode 大小写处理和字面子串语义。
- 迁移 `069_progress_facts.sql` 对已有最新执行记录回填执行开始、检查点时间、状态和截止时间。后续在写入当前执行或进度时同步维护这些字段。新尝试会清空旧检查点。过期、停滞和计划截止日按查询时点计算，无需刷新缓存。首次升级需预留回填和表锁时间。

## 调度与恢复

迁移 `068_governance_delivery.sql` 维护各 Realm 最近一次领取时间。领取时先选择等待最久且有到期任务的 Realm，再在每个 Realm 最早的 128 个候选中按项目轮转。单个深队列不会遮住其他 Realm。同一 Realm 内超过候选窗口的项目仍需等待前面任务被领取。

- `LUMO_GOVERNANCE_DELIVERY_MAX` 是每个 Governance 进程的最大并发投递数，取值为 1 至 32，默认 4。初始并发取上限与 4 的较小者。遇到错误每 5 秒最多减半一次，最低 1。冷却结束后，满负载下每完成一个窗口的成功投递增加 1，调整过程保留已发出的租约。
- 入队事务提交后，PostgreSQL 通过 `lumo_governance_run_ready` 发送空通知。监听使用独立数据库连接，需为每个投递进程额外预留一个连接。连接故障时按 1 至 30 秒退避重连，并保持每 2 秒轮询。通知只提示重新检查持久化队列。
- 调度决策对账独立运行。每批最多 32 条，每轮最多 8 批或在累计耗时达到 1 秒后停止追加批次。整批处理后间隔 200 毫秒继续，空闲或发生错误时等待 3 秒。
- 通过 `lumo_governance_delivery_window`、`lumo_governance_delivery_active`、`lumo_governance_delivery_wakes_total` 和 `lumo_governance_delivery_listen_errors_total` 观察并发和监听。积压排查可查看 `lumo_governance_delivery_pending`、`lumo_governance_delivery_oldest_seconds`、`lumo_governance_delivery_expired_leases`、`lumo_governance_delivery_fenced_total`。对账使用 `lumo_governance_reconciled_runs_total`、`lumo_governance_reconcile_errors_total` 和 `lumo_governance_reconcile_last_seconds`。

## 测试与基准

在本目录运行。指定独立的 PostgreSQL 测试数据库，并授予测试用户创建和清理隔离 schema 的权限。未设置 `LUMO_TEST_PG_DSN` 时，依赖 PostgreSQL 的用例会跳过。

```sh
go test -count=1 ./...
go test -run '^$' -bench '^BenchmarkWorkforceStream$' -benchmem ./internal/store
go test -run '^$' -bench '^BenchmarkWorkforcePostgres$' -benchmem -benchtime=1x -timeout=30m ./internal/store
(cd ../.. && node_modules/.bin/vitest run shared/__tests__/ddl-ownership.spec.ts)
```

两组基准都覆盖 1 万、10 万和 100 万条任务。第一组只测策略放行后在 Go 中累计统计和保留分页键的开销。第二组在隔离 schema 中写入任务，每十条有一次执行及一个检查点，完成统计信息收集后开始计时。计时包含 SQL 全量分组、排序分页、查询并解码首页 50 条详情，不含测试数据写入、外部策略或 HTTP 网络耗时。`B/op` 只统计 Go 进程的分配。对比吞吐或延迟时，应在相同资源条件下重复测量，并记录 PostgreSQL 版本、并发负载和数据分布。

一次本地隔离库验证使用 `-benchtime=1x`，记录如下。

| 任务数 | SQL 汇总和首页详情耗时 | SQL 查询及解码的 Go 分配 | 纯 Go 统计累计的堆分配 |
| ---: | ---: | ---: | ---: |
| 10,000 | 412 ms | 351,200 B/op | 0 B/op |
| 100,000 | 3,473 ms | 329,120 B/op | 0 B/op |
| 1,000,000 | 2,917 ms | 329,584 B/op | 0 B/op |

测试期间机器负载明显变化。每档仅采样一次，结果可用于复核查询是否完成和内存分配规模，无法推断生产延迟分位数或不同数据量的性能趋势。
