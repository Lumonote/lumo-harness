# Thread 回执跨进程故障演练

**2026-12-25 本机 10/10 场景通过。** 版本、运行环境与原始报告位置见[本次记录](./2026-12-25-docker.md)。[旧版复现记录](./2026-12-22-thread-dispatch.md) 保留原问题的观测值。

[Go 用例](../../platform/control-plane/collaborator/internal/store/thread_dispatch_http_test.go) 启动协作服务的 HTTP 路由和 PostgreSQL 存储。[Node 进程](../../platform/dsh-plugins/agent-teams/__tests__/thread-dispatch-http.ts) 使用正式的 Thread 注册表、分派器、回合客户端、LocalThreadRunner、AgentLoop 和 JSONL 会话。前一进程退出并关闭监听器后，用新端口和新进程核对同一份持久数据。

服务只监听本机回环地址。故障注入在服务端关闭 HTTP 连接，分别发生在业务处理前、事务提交后和后续查询时。认证身份、授权策略、进程内计量和模型响应使用测试夹具。此项不衡量模型性能，不验证真实账单、外部工具副作用、生产代理、跨机器网络分区或服务器整机掉电。

## 换机前提

- [x] 使用同一份工作区源码，保留 `platform/` 和 `deepseek-harness/` 的相邻目录结构。
- [x] 安装 Go 1.24 或与工作区要求兼容的更新版本。若从源码准备两个 Node 工程，建议使用 Node 24.22.3 或更新的 24.x，分别按各自 `packageManager` 安装依赖。先完成 Harness 主机库编译，确保 AgentLoop、AgentLoop TestKit、LLM、JSONL 和 Cordis 的导出可用，保留 agent-teams 的开发依赖和 `tsx`。
- [x] 启动独立、可丢弃的本机 PostgreSQL 测试库。用例只接受回环地址或本机 Unix socket，账号需要在测试库创建和删除自己 schema 的权限。每例使用唯一 schema，并在结束时清理。不要传生产 DSN。
- [x] 允许在回环地址监听随机端口，允许 Go 启动 Node 子进程并读写测试临时目录。无需配置真实服务令牌、模型账号、Redis 或浏览器。

## 单独运行

从仓库根目录进入协作服务。若换机总脚本已导出 `LUMO_TEST_PG_DSN`，直接复用。手工运行时先将变量设为刚建立的本机测试库连接串。凭证不要写入验收日志。

```bash
cd platform/control-plane/collaborator
: "${LUMO_TEST_PG_DSN:?请先设置本机独立 PostgreSQL 测试库}"
export LUMO_TEST_PG_DSN
go test -p 1 -tags=thread_http -count=1 -timeout=180s -v \
  -run '^TestThreadDispatchNetworkFaults$' ./internal/store
```

普通 Go 测试不加载此专项。运行时必须带 `-tags=thread_http`，并确认下列 10 个子用例各出现一次且全部通过。没有匹配测试、跳过、缺少环境或只跑完部分用例，均不能记作通过。

## 验收清单

下表为本机实测和预期一致的值。10 例的旧端补报均返回 409，新进程均未再次调用模型。`starts` 是分派器调用本地执行器的次数，`model_calls` 是固定响应适配器实际收到的流请求数。两者均按原进程及新进程分别计数。投影数来自 `thread_command_audit.event = 'projected'` 的真实行数，前值在第一次进程退出后通过 SQL 读取，避免观察用的 GET 先行补写。

| 子用例 | 故障或时序 | starts | model_calls | 命令状态 | 投影数 |
|---|---|---|---|---|---|
| healthy | 无故障 | 1+0 | 1+0 | completed → completed | 1 → 1 |
| read-first | 协调者先读到最终回合，分派器后发回执 | 1+0 | 1+0 | completed → completed | 1 → 1 |
| finish-request | 命令回执未进入处理器，回读补写 | 1+0 | 1+0 | completed → completed | 1 → 1 |
| finish-reply | 命令回执已提交，响应丢失 | 1+0 | 1+0 | completed → completed | 1 → 1 |
| finish-outage | 回执和首次回读都断开，新进程补写 | 1+0 | 1+0 | claimed → completed | 0 → 1 |
| round-reply | 回合已完成，执行器未收到响应 | 1+0 | 1+0 | claimed → completed | 0 → 1 |
| legacy-first | 旧端错误失败回执抢先抵达，按已存成功回合投影 | 1+0 | 1+0 | claimed → completed | 0 → 1 |
| checkpoint-reply | 只有检查点，清理完成尚未确认 | 1+0 | 1+0 | claimed → claimed | 0 → 0 |
| admission-reply | 准入已落库，执行器未收到许可 | 1+0 | 0+0 | claimed → claimed | 0 → 0 |
| claim-reply | 领取已落库，分派器未收到命令 | 0+0 | 0+0 | claimed → claimed | 0 → 0 |

- [x] 每例只有一次领取，后续轮询无重领。新进程执行两次显式核对，第二次不增加投影。已完成命令的运行 ID 和摘要必须与原回合一致。
- [x] 新进程可看到 `projection_pending` 并仅补写已终结且完成清理的回合。`cleanup_pending` 仍要求处理清理。准入或领取响应丢失时保留待核查状态，不重派。后两项在默认五分钟提醒窗口内立即核对，本用例不等待提醒阈值。
- [x] 每例用该次真实领取令牌模拟旧端晚到的 `failed`，HTTP 必须返回 409，且持久结论保持原样。`legacy-first` 还在新进程核对前发送一次。令牌只保存在测试内存中。
- [x] 记录被测提交、工作区未提交修改范围、Go、Node 和 PostgreSQL 版本、完整子用例列表、退出码及日志中的 `dropped`、`finish`、`reads`、`starts`、`model_calls`、`round`、`command`、`projections`、`legacy`。有异常时保留诊断并停在人工核查阶段。

另见 [回执单测](../../platform/dsh-plugins/agent-teams/__tests__/thread-receipts.spec.ts)，覆盖错误的 HTTP 200 确认、回读身份不符和有限重试。单测与这里的跨进程演练需要分别记录。
