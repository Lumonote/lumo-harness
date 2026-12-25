# 分布式 Thread 在回执传输失败时的行为

2026-12-22 · Lumo `fe16ad1aaaa1c0c6377745c6d20b258187caf44d` · [返回升级方案](../orca-upgrade-plan-2026-12-22.md)

> 第 1 至 3 节记录基线提交的行为和脚本，行号对应这次基线。第 5 节记录修改后对同一脚本的复测。

## 1. 修改前的验证

在 Node.js 22.23.2 加载仓库的 [createThreadDispatch](../../platform/dsh-plugins/agent-teams/src/thread-dispatch.ts#L112) 和 [threadRoundRunId](../../platform/dsh-plugins/agent-teams/src/thread-runner.ts#L102)，让每种场景各走一次真实的 `tick()`。仅验证客户端会发出哪些请求。模拟注册表、执行器和 HTTP 端点，未启动模型、服务、数据库或真实连接器。未装配计量插件，也没有第二个轮询者。模拟端点只实现与这个实验相关的终态冲突规则。

| 注入条件 | 实际 start 次数 | 客户端实际尝试发送的状态 | 模拟命令终态或停留状态 | 解释 |
|---|---:|---|---|---|
| 正常 | 1 | completed | completed | 对照 |
| 成功请求在模拟存储写入前抛错 | 1 | completed → failed | failed | 执行已返回成功，错误分支又请求登记失败 |
| 模拟存储写入成功后响应丢失 | 1 | completed → failed | completed | 第二次写入被模拟端点以 409 拒绝 |
| 执行器抛出带 uncertain 回执的异常 | 1 | 无 | claimed | 原有保护生效，保留不确定态 |
| 领取后读取注册表失败 | 0 | 无 | claimed | 本次未启动执行器，仍需核查领取情况 |

**结论限于请求序列。** 故障注入复现了相反终态的请求，五个场景中均未观察到二次执行。模拟端点中出现的 failed 不能当作线上数据损坏证据，也没有测得实际故障率。

## 2. 生产路径为何值得优先核验

- [装配分支](../../platform/dsh-plugins/agent-teams/src/index.ts#L328) 仅在分布式 Thread 路径启用 dispatch。普通本机执行器不经过这条命令发送链。
- [执行器](../../platform/dsh-plugins/agent-teams/src/thread-runner.ts#L304) 尝试先保存回合结果、完成计量清理与终结，之后才返回。回合终态返回与命令终态投递之间存在时间差。
- [分派器](../../platform/dsh-plugins/agent-teams/src/thread-dispatch.ts#L132) 将执行和成功回执网络请求放在同一段异常处理中。对没有 `receipt.state=uncertain` 或 `cleanupPending` 的普通网络错误，异常路径会尝试提交 failed。
- [服务端完成处理](../../platform/control-plane/collaborator/internal/store/thread_commands.go#L309) 对匹配身份和令牌的 claimed 命令允许写入终态，已终结的命令只接受相同结果。在该更新语句中未核查同一回合的已存终态。[查询对账](../../platform/control-plane/collaborator/internal/store/thread_commands.go#L159) 从匹配的已清理回合恢复 **claimed** 命令。若 GET 抢先对账，命令可先变成 completed。若失败请求先写成 failed，后续该 GET 分支就不会选中它。
- [领取与活跃约束](../../platform/control-plane/collaborator/internal/store/thread_commands.go#L20) 每线程只有一个活动命令。[ClaimThreadCommand](../../platform/control-plane/collaborator/internal/store/thread_commands.go#L288) 特意避免超时抢占。注册表异常应产生有负责人和期限的核查事项，不能用强制释放解决。

## 3. 可复跑脚本

在仓库根目录、依赖已装就绪时运行。脚本通过依赖注入接管全部请求。下列命令只打印本次实验的模式、启动次数、尝试提交的状态序列、模拟状态及告警数。

```sh
node --experimental-transform-types --input-type=module <<'JS'
import { createThreadDispatch } from './platform/dsh-plugins/agent-teams/src/thread-dispatch.ts'
import { threadRoundRunId } from './platform/dsh-plugins/agent-teams/src/thread-runner.ts'
const thread = { id: 't', realm: 'test', task_id: 'job', node_id: 'node', coordinator_session_ref: 's' }
const id = threadRoundRunId(thread.id, {task_id: 'job', attempt: 1}, 'test')
for (const mode of ['ok', 'beforeSend', 'afterWrite', 'uncertain', 'registryOffline']) {
  const sent = []
  let stored = 'claimed', starts = 0, warnings = 0
  const dispatch = createThreadDispatch({
    baseUrl: 'https://fixture.invalid', token: 'fixture', realm: 'test', userId: 'u', nodeId: 'node',
    warn: () => warnings++, authorize: async () => {},
    registry: {get: async () => {
      if (mode === 'registryOffline') throw Error('fixture')
      return thread
    }},
    local: {start: async () => {
      starts++
      if (mode === 'uncertain') throw Object.assign(Error('fixture'), {receipt:{state:'uncertain'}})
      return {runId: id, summary: 'done'}
    }},
    fetch: async (url, init) => {
      if (url.endsWith('/claim')) return Response.json({command:{
        ...thread, id, thread_id: thread.id, owner_user_id: 'u', prompt: 'test', attempt: 1,
        claim_token: 'a'.repeat(64), state: 'claimed', summary: ''
      }})
      if (!url.endsWith('/finish')) throw Error('unexpected URL')
      const {state} = JSON.parse(init.body)
      sent.push(state)
      if (state === 'completed' && mode === 'beforeSend') throw Error('fixture')
      if (stored !== 'claimed' && stored !== state) return new Response(null, {status:409})
      stored = state
      if (state === 'completed' && mode === 'afterWrite') throw Error('fixture')
      return Response.json({})
    }
  })
  await dispatch.tick()
  await dispatch.close()
  console.log(mode, starts, sent.join('→') || '-', stored, warnings)
}
JS
```

本次标准输出如下，省略 Node 实验特性提示。

```text
ok 1 completed completed 0
beforeSend 1 completed→failed failed 1
afterWrite 1 completed→failed completed 2
uncertain 1 - claimed 1
registryOffline 0 - claimed 1
```

## 4. 转为回归用例的判据

1. 在 [分派器](../../platform/dsh-plugins/agent-teams/src/thread-dispatch.ts) 的单元测试中检查两个网络错误分支。成功返回后只允许查询或重送同一 completed，禁止改写 failed。回合确实失败、取消、清理未完成和未准入拒绝要各有独立断言。
2. 扩展 [Collaborator 存储测试](../../platform/control-plane/collaborator/internal/store/thread_commands_test.go)。在隔离 PostgreSQL 中创建同一身份的真实命令与回合，用事务屏障固定 GET 和 finish 两种先后顺序，并用旧客户端补发冲突终态。两种顺序最终均须与回合一致。重送相同结果幂等，错 run、错节点、错尝试、已撤权、错令牌均不得变更结果。
3. 在第二个进程停止命令领取后的宿主，分别保留未准入、已准入无结果、已写检查点未清理、回合已终结四种现场。重启、换实例、重复事件后检查实际执行次数、外部效果次数、预算扣减和审计。缺失证据时待核查，有最终证据时仅补投影。
4. 对历史 failed 与 completed 冲突先做只读清点。存在新尝试、人工处置或外部效果时单独复核。任何更正都保留原始结论、修正依据、操作者与时间，禁止通过批量回填触发新执行或业务验收。

## 5. 修改后复测

2026-12-22 在同一工作区使用第 3 节原脚本复跑。五行输出依次为模式、执行次数、尝试提交的回执、模拟存储状态和告警数。

```text
ok 1 completed completed 0
beforeSend 1 completed claimed 2
afterWrite 1 completed completed 2
uncertain 1 - claimed 1
registryOffline 0 - claimed 1
```

两种网络异常下均只尝试发送成功回执。原模拟端点没有实现重新查询命令的 GET，发送前失败时命令停在 `claimed`，可以核查，不能视为自动恢复成功。响应丢失时模拟存储保留成功。无论哪种故障都没有第二次启动执行器。

完整的重新查询、同值限次补发、身份变化及不可确认等路径见[回执回归](../../platform/dsh-plugins/agent-teams/__tests__/thread-receipts.spec.ts)。[服务端回归](../../platform/control-plane/collaborator/internal/store/thread_command_audit_test.go)在临时 PostgreSQL 运行，覆盖终态冲突、原回合对账和受限查询。两层测试独立执行，真实双主机故障演练仍需单独取证。
