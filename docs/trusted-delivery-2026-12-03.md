# 可信交付 v1（2026-12-03）

治理服务新增 `trusted-delivery` 合约，覆盖人工交付、通过 mTLS 回传的设备交付，以及带连接器/知识工具的受管 Agent。旧的 closed-text、controlled-file、repository 独立 Agent 审查仍保留；两种执行合约不能在同一个 Run 上混用。普通结果、普通附件或不同用户名均不能替代可信证据。

## 冻结合约与封存

执行前冻结 `version=1`、realm/task/run/attempt、责任人、固定审核人（当时 requester）、worker/node/session、任务输入摘要、完整 intent contract、当前授权摘要、权威能力及其修订。授权摘要覆盖当前账号、角色、权限策略、部门、继承任务授权修订及项目成员资格。设备还绑定已接受 command、引擎/模型、上下文摘要和本机声明能力；后者是需要独立核查的设备声明，不代表平台已经隔离这些能力。

人工及 Agent 结果只接收完整文本输出，另可携带受控 UTF-8 文件；设备 JSON 回执以完整规范化 JSON 作为一份文本交付物封存，保留大整数精度。封存还包含该 Run 的全部未撤回附件和全部外部效果回执。附件必须已通过 managed-content 上传完成并保留 pin；未完成上传和旧存储引用均被拒绝。相同结果重传幂等，不同输出、摘要或回执冲突。

## HTTP 合约

所有用户路径前缀均为 `/v1/tasks/{taskID}/runs/{runID}/trusted-delivery`，由现有可信网关身份、当前角色、任务参与权和项目权限保护。

| 方法/后缀 | 请求 | 行为 |
| --- | --- | --- |
| GET 基路径 | 无 | 返回 contract/contract_digest、可选 manifest/manifest_digest、resolution/resolution_digest、review |
| PUT `/prepare` | `{kind:"human",node_id,session_ref,input_digest?}` | 只有指派负责人能冻结；已有设备调度 command 必须用设备路径 |
| PUT `/device-prepare` | `{command_id,session_ref,execution_context:{engine,model,context_digest,capabilities}}` | 验证已接受设备 command/run/attempt/lease；node 从权威 command 推导；不终结执行 |
| PUT `/result` | `{contract_digest,result:TaskResult,effects_complete:false}` | 只有冻结的人工负责人能提交；原子写结果、封存和父通知 |
| POST `/resolution` | 见下文 | 独立效果补证 |
| POST `/review` | `{contract_digest,manifest_digest,verdict:"approve"\|"reject",resolution_digest?}` | 固定独立审核人批准精确版本；效果未完整观测时必须带补证摘要 |

运行时路径前缀为 `/v1/runtime/task-runs/{runID}/trusted-delivery`，必须有控制面服务 token 和 `X-Lumo-Realm`。

- PUT `/prepare`：Agent 使用 `{kind:"agent",node_id,session_ref,preset_revision,execution_context:{engine,model,context_digest,capabilities}}`，能力来自 active preset 和当前同修订 heartbeat，当前模型/供应商/预设修订必须与运行时匹配；设备仍需 command/context。
- PUT `/effects/{effectID}`：`{id?,contract_digest,capability,request_digest,state:"pending"}` 必须先于调用。完成后以同一身份提交 `state:"completed"|"failed",receipt_digest,external_id`。重复回执幂等，修改身份/请求/终态回执冲突。
- PUT `/result`：`{contract_digest,result:TaskResult,effects_complete:true,execution_stopped:true}`。COMPLETED 存在 pending effect 时拒绝封存。FAILED/CANCELLED 则单独固定 interruption，原始 pending 继续保留。runtime 为此断言提供实际工具中介，浏览器无权调用。

## Agent 真实执行入口

`subagent-host` 的 `prepareGovernedRun` 对连接器、知识空间或受保护提示词引用的预设调用新 trusted prepare，纯 closed profiles 仍使用原有严格路径。能力与执行身份逐字段校验，完整工具能力集合以及执行上下文摘要被绑定。

`runGovernedTask` 在公共 `tools/execute` around-dispatch 中、工具体调用前登记 pending；每次工具调用只执行一次。实际参数、完整规范化输出及请求/回执摘要作为独立文本证据并入不可变 result/manifest，模型最后的自述无法替代它们。知识检索覆盖所有授权空间；受保护提示词读取也先登记，并记录实际读取的完整文本。输出超界不能删减后假装完整通过。

写连接器只能由网关 durable `execution.state=completed` 回执结清。无 durable receipt 的只读连接器必须带网关可信注册表顶层 `operationContract`，connector/operation 与实际请求一致、版本为正整数且 effect=read；上游 body 伪造字段不能作为依据。unknown、取消、抛错、回执写入失败会停止 Agent，保留 pending，不重标 failed，不自动调用第二次。

结果先保存在 `lumo_governed_executions`，再投递 `/trusted-delivery/result` 的新 envelope；executor metadata 不混进 TaskResult。投递故障/进程重启只重传相同不可变结果，不重跑 Agent 或工具。只有 Agent 完全 dispose 后才上报 `execution_stopped=true`；创建未完成、dispose 失败或进程崩溃恢复均不伪造停止证明。

Agent 停止后先原子保存完整不可变结果和 `metering_cleanup_pending`，再等待计量作用域释放。持久撤权失败会上报错误，已保存结果及撤权待办继续保留；直接调用执行 API 的调用方会收到携带完整结果与原撤权重试器的 `GovernedCleanupError`。durable delivery worker（包括重启后）经公共 `meteringScope.revoke(sessionRef)` 重试撤销远程子预算授权。只有持久撤权成功、当前 delivery token 下清除 pending 后才向 Governance 发结果。无可用撤权服务、重复故障或已丢失 delivery claim 都不放行。撤权失败重试不重建本地身份、不重跑模型或工具；撤权成功后投递失败只重传原结果字节。

设备仍通过原 `task_result` mTLS 网关消息回传 `TaskResult`。`output.trusted_delivery` 携带：

```json
{
  "contract_digest": "<prepare 返回值>",
  "context_digest": "<执行前冻结值>",
  "effects_state": "unobserved",
  "effects": []
}
```

普通 native/ACP 执行不能声称完整工具观测。上述结果可被保存、展示和补证，但不能直接 approve/DONE。设备若声明 `effects_complete:true`，必须逐项匹配控制面提前登记的效果账本；并必须有 `device:execution` 完成回执，其 request_digest 是 context_digest，receipt_digest 是 `[summary, output移除trusted_delivery后的对象]` 的规范化 JSON SHA-256。设备自报不能创建这份可信中介证据。FAILED/CANCELLED 仍能保存为操作回执，不被误当成可验收交付。

## 独立效果补证

`POST /resolution` 请求：

```json
{
  "contract_digest": "<精确合约>",
  "manifest_digest": "<精确交付>",
  "observations": [
    {
      "capability": "device:execution",
      "disposition": "no_effect",
      "statement": "具体核查方法、核查范围与发现",
      "resource_refs": ["实际审计资源或版本引用"],
      "evidence": [{"task_id":"audit-task","run_id":"audit-run","artifact_id":"audit-artifact","sha256":"<已上传证据摘要>"}]
    }
  ]
}
```

`disposition` 允许 `no_effect` 或 `reconciled`。必须完整覆盖 `contract.capabilities` 中非 `deliverable:*` 的项，以及 `execution_context.capabilities` 的去重集合；每项至少一条具体观察、一项资源引用及一份独立 managed-content 证据。证据必须位于另一 task/run、属于该任务当前 attempt、由固定审核人上传、当前 ready/pinned/未撤回，且审核人仍有证据任务 contributor 权限。设备签发者、同一 Run 自己上传的文件以及空泛无文件的 sign-off 不满足要求。

补证 immutable，精确重复幂等。它是有证据支撑的独立人工判断，不把未观测执行改称平台沙箱或完整机器观测。审批必须绑定 `resolution_digest`。撤回/修改证据或撤销审核权，会在 approve、DONE、父任务聚合、记忆发布时重新阻断。组织变更锁、祖先任务共享锁和项目成员共享锁保证审批事务不能绕过并发撤权。

## 中断后独立恢复

Agent 的可信 FAILED/CANCELLED 回执返回 `interruption:{contract_digest,execution_stopped,result,effects}` 和 `interruption_digest`。这不是可验收 manifest；结果、停止证明与全部原始效果（含 pending）绑定为不可变快照。

停止证明为 true 时，固定独立审核人可 POST `/resolution`：`{contract_digest,interruption_digest,observations}`，不传 manifest_digest。仍须覆盖每个冻结能力，并引用本人在另一当前任务执行上传的 ready/pinned 审计产物。提交和新 attempt 均重新校验原责任人/审核人权限、项目成员资格、证据任务授权修订及文件、原执行身份/上下文及未更改的账本。

只有所有结论都是 `no_effect` 才能创建后续 attempt。任何 `reconciled` 表示确认有外部效果，只能记录核查，必须新业务计划或独立授权补偿，不能解锁整轮重放。原 pending 账本始终保留；后续验收继续检查独立恢复记录，撤回证据会再次阻断。无法证明已停止、未知效果无法核对、旧失败回执或崩溃恢复没有可信停止证明时继续锁定。已冻结合约的 Agent/设备 FAILED/CANCELLED 即使没有任何效果账本或 interruption，也必须进入重试检查；缺少观测不会解锁重放，原操作回执仍可读取。

记忆发布和父任务完成会重新校验来源任务及后代任务的完整可信历史与当前成功执行。后续执行切回 closed profile 也不能跳过历史恢复证据；历史核查产物撤回、当前 closed review 过期或授权变化都会重新阻断。已有效补证且当前审查仍有效的恢复任务可以正常发布和聚合。

## 验证记录

- 实际观察到红测：冻结后的设备 FAILED 操作回执原先被交付封存门禁拒绝；修正后保留 FAILED/CANCELLED 回执，同时继续阻断验收。
- PostgreSQL 行为覆盖：人工+受控文件→精确审批→DONE→父聚合；Agent 工具 pending/完成/重复/冲突；设备 command/mTLS封存；unknown效果拒绝；独立补证覆盖/漏项/伪hash/legacy存储/撤回/篡改；记忆发布当前证据检查；角色撤销和祖先授权并发。
- 独立需求复核的两组测试在修复前真实复现4个失败分支：原生 FAILED/CANCELLED 盲目重试，以及历史恢复证据撤回后的 memory/parent 放行；修复后原独立测试全部通过。永久回归另覆盖 trusted/closed 后续执行、有效证据正例、历史证据撤回与当前 closed review 过期，共12个子分支。
- 全 Governance `go test -race ./... -count=1`：582 个测试/子测试通过，9 包通过，无测试跳过、无失败；另3包无测试。日志 `/tmp/lumo-delivery-spec-review/full-governance-race.jsonl`。
- 实际 Agent 循环测试覆盖 pending/body/completed 顺序、登记失败零工具执行、未知/取消/抛错后停止、terminal 回执故障不重放、重复 call ID、知识原文、受保护提示词完整字节、网关只读合同及 body 伪造。
- 质量复核另真实复现 `finally` 撤权报错丢失完整结果：修复前模型调用1次、结果保存0次、active0；修复后独立测试转绿。永久实际 Agent/工具 + PostgreSQL 回归覆盖一次性撤权失败、持续失败/进程重启、真实子授权 revoked_at、完整证据保存、清理claim失效、清理后HTTP503再重启同字节重传；外部工具始终只执行1次。
- 实际 PostgreSQL durable dispatch 覆盖 COMPLETED/FAILED/CANCELLED 的新 envelope 故障重传和进程重启；subagent-host 的22个文件195项全部通过。全平台 TypeScript 类型检查通过，仓库guard零错误（保留现有警告）。质量修复日志位于 `/tmp/lumo-delivery-quality-review/`。
- `go vet ./...` 通过。

UI/BFF、connected runner 的验收记录由对应调用方维护。Agent runtime 已接实际调用链；失败/中断且无法证明历史影响的旧 Run 仍会阻断验收，不能通过新 attempt 擦除历史。
