# Flow 持久恢复与编排合同（2026-12-03）

## 已冻结的 API / UI 合同

现有 `GET /v1/flows/{id}/management`、`PATCH /v1/flows/{id}/management` 用同一份 definition；修改仍是可审核草稿，运行只读取已发布版本。

```ts
type Definition = {
  parallelism?: number; // 1..8，省略为 1
  nodes: FlowNode[];
  edges: {from: string; to: string; type?: string; when?: boolean}[];
};
type FlowNode = {
  id: string; operator: string; config?: Record<string, unknown>;
  inputMapping?: Record<string,{source: "input" | string; path?: string}>;
  inputSchema?: object; outputSchema?: object;
  timeoutMs?: number; // 1..300000，受整轮 4 分钟上限约束
  retry?: {maxAttempts: number}; // 1..5，仅允许目录 retrySafe=true 的算子
  subflow?: Definition; // operator=subflow，内联冻结，不读取可变引用
};
```

`inputMapping` 的 source 为流程输入或祖先节点 ID，path 使用 JSON Pointer。输出合同使用 connector-gateway/contract 的有界 JSON Schema 子集。`when` 只能来自 `condition`，config 为 `{path:"/field",equals:value}`；未选中分支持久记为 skipped。普通节点要求所有前驱都选中当前分支；未选中的控制边不能被另一条数据边绕过。join 等待所有前驱终态，再汇聚已选择分支。并行只发生在就绪节点，默认保持串行。节点 ID 不可包含保留分隔符 `::`。

新增算子：`condition`、`join`、`subflow`、`human.approval`、`human.input`、`connector.compensate`。人工节点 config：`{title:string,approverUsers:string[]}`；审批者必须是当前项目 owner/editor、属于冻结名单且独立于执行者。审批等待不占用活跃 worker。

`GET /v1/operators` 返回 `{operators:[...]}`，每项为 `{name,available,reason?,retrySafe,effect}`；effect 为 read / human / composite / external。retrySafe 表示允许显式新 attempt，不会自动重试。

`POST /v1/flows/{id}/run` 请求仍为 `{input:unknown}`，可附 `Idempotency-Key`。200 保持 `{outputs,order}`；202 返回 `{runId,status:"running"|"waiting",generation}`；422 返回 `{runId,error}`。响应头 `X-Lumo-Flow-Run` 与 `Location` 可定位回执。每次运行即使没有 Idempotency-Key 也具有服务端生成的可信效果键。

`GET /v1/flows/{id}/runs/{run}/result` 仅当前原执行者可读，手动和自动统一为：

```ts
type RunResult = {
  id:number; flowId:string; flowVersion:number; generation:number;
  executor:string; manual:boolean;
  status:"running"|"waiting"|"succeeded"|"failed";
  output?:{outputs:Record<string,unknown>;order:string[]}; error?:string;
  nodes:{nodeId:string;attempt:number;operator:string;
    status:"ready"|"running"|"waiting"|"succeeded"|"skipped"|"failed"|"unknown";
    output?:unknown;error?:string;startedAt:string;finishedAt?:string;
    decision?:{actor:string;decision:string};renewableApproval:boolean;
    recoveryReason?:string;executionRef?:string}[];
};
```

节点数组保留全部 attempt，UI 按 nodeId 取最大 attempt 显示当前状态；成功输出增量落库，部分结果可以查看。

- `GET .../runs/{run}/waiting`：原执行者或分配审批者可读，返回 `{runId,status,nodes:[{nodeId,attempt,operator,title,input,outputSchema,canDecide,renewableApproval,recoveryReason,executionRef}]}`。审批者仅得到自己待决节点的输入，不泄露其他节点输出。
- `POST .../runs/{run}/nodes/{node}/decision`：`{attempt,decision:"approve"|"reject"|"complete",value?}`；approve/reject 仅 human.approval；complete 仅 human.input，value 须通过输出合同。200 `{runId,nodeId,decision,status:"recorded"}`。只记录决定，不以审批者身份执行下游。
- `POST .../runs/{run}/resume`：`{}`；仅原执行者且具当前项目权限。成功返回与 run 相同。仅成功/跳过/明确 ready 的节点可恢复；human 等待必须先 decision。连接器审批等待可显式 resume，先以 `GET /approvals/{id}` 查询网关当前可信记录；只有当前 approved 才以原效果键和落库 approval ID 调用。pending/expired/查询暂不可用只重新持久等待，不重复提交旧审批。并发恢复只允许一个代次持锁。
- `POST .../runs/{run}/retry`：`{nodeId,attempt}`；只允许目录 safe、冻结 retry 上限内、当前 failed（不含 unknown）的最新 attempt。200 `{runId,nodeId,attempt:下一次,status:"ready"}`；然后显式 resume。旧成功节点不会重跑。
- `POST .../runs/{run}/nodes/{node}/renew-approval`：`{attempt}`；仅原执行者且具当前项目权限。重新查询可信网关记录，必须是同 realm/requester/project/connector/operation 的 expired、未消费审批。200 `{runId,nodeId,status:"ready"}`，然后显式 resume 创建新审批。续批保留原 attempt、业务输入和效果键，原审批 ID、操作者及时间写入 `flow_approval_renewals`。并发重复续批只允许一次。

非法/陈旧恢复、重复决定、超出 attempt 上限返回409；权限不足403；不可见记录404；人工输入合同不匹配422。恢复动作不接受外部 approvalId 或执行身份。

## 连接器效果与补偿

connector.invoke / tool.invoke 的 connectorId、operation、query、pathParams 取自冻结 config；动态输入只作为 body。触发 payload 中的 approvalId、idempotencyKey、compensates 不能覆盖授权或效果键。428 approval_required 将统一 Ask/approval 回执持久为 waiting。HTTP 2xx 必须包含非空 execution.id、execution.state=completed 和合法整数 provider status；空对象、null、缺字段、running/unknown 都记 unknown 并阻断下游。unknown/pending 效果不可普通重试。

审批 rejected/cancelled 终止当前节点，需要新审核计划；consumed 但没有确认效果的记录记 unknown，禁止重新提交。approved 仍被网关以 approval_invalid 拒绝时视为调用绑定不匹配，不能把查询到的审批状态当作业务效果成功。只有可信查询确认 expired 时，回执 `renewableApproval=true`；此标志不替代续批时再次校验。

`connector.compensate` 是单独新效果，config 包含目标 connectorId、operation 和 `sourceNode`。sourceNode 必须是同一冻结 DAG 的祖先 connector.invoke / tool.invoke 成功回执；且补偿必须有直接的 human.approval 前驱。运行时再次确认源节点成功及人工节点成功，从可信源回执取 execution.id 作为 compensates，使用新的补偿节点效果键；网关仍要求独立的补偿审批和当前权限。它不会把原效果的 unknown/failed 改成成功，也不会自动执行逆操作。补偿属于显式编排分支，不是自动错误回调。

补偿执行前查询 `GET /executions/{id}`，必须匹配冻结连接器、原完成效果和最新 `effect_confirmed` 调查。缺少证据持久为 waiting，节点暴露 `recoveryReason="compensation_investigation_required"` 与 `executionRef`。网关400的相同调查前置条件也保留可恢复等待。完成调查后原执行者 resume，只重新检查补偿前置条件并申请新的补偿审批，原效果不会重跑。

## 持久性与边界

历史 flow_manual_node_attempts 表原地升级为所有来源共用节点账本。run generation 防旧 worker 写回；等待不按活跃超时回收；失联活跃节点记 unknown。自动任务按每个节点重新读取作者当前角色、成员与 Bot scope。原执行者恢复读取原 flow_version 和输入，不跟随回滚目标或草稿变动。

`flow_runs.ledger_version` 区分执行协议，数据库默认始终为0，只有新手动/自动执行入口在创建时显式写入1。历史记录与升级后仍由旧程序插入的记录保持0；重复 Init 不根据节点数量、作者或结果回填协议版本。旧自动运行可能已经写入外部系统但完全没有节点记录，因此“零节点”不能证明“未派发”。版本0及未知版本的 resume/retry/decision/renew、底层节点派发与账本写入均被拒绝；HTTP恢复返回409，保留历史状态、代次和效果证据。需要先人工核查历史效果，再决定是否创建新的受审核业务运行。旧运行不会被自动标成成功，也不会推断为安全重试。

版本1在首节点派发前失败时仍可安全恢复：协议保证派发必须在节点 running 回执持久后发生；若因当前权限撤销等前置检查失败而无节点记录，恢复当前权限后可显式 resume。新协议标记和 generation 在重复初始化期间保持不变。恢复并不因此放松当前权限、unknown效果或已成功节点不重跑的约束。

深度最多 3 层、每层256节点/1024边、展开最多1024节点。并行上限以最外层 parallelism 为准。现有 replay 是新业务运行；有节点回执的新运行禁止该入口，以免重放已成功副作用，改用节点 retry/resume。

## 静态预览与纯节点试算

`POST /v1/flows/{id}/preview` 当前项目 owner/editor 可调用，草稿也可用。请求 `{definition:Definition,input?:unknown,dryRun?:boolean}`。返回：

```ts
type Preview = {
  valid:boolean; mode:"plan"|"dry_run"; effectsDispatched:false;
  parallelism:number; diagnostics:string[];
  nodes:{nodeId:string;operator:string;available:boolean;reason?:string;
    effect:string;retrySafe:boolean;permissionChecks:string[];
    approval:"required"|"policy"|"none";cost:"none"|"variable"|"unknown";
    status:"planned"|"evaluated"|"blocked"|"skipped"|"error";
    output?:unknown;error?:string}[];
};
```

plan 展示拓扑计划、当前配置可用性、运行时权限检查、审批和费用类型；不宣称已取得下游授权，也不编造金额。dry_run 只计算 identity/echo/condition/join 和子流程中的纯节点，应用映射/合同/分支选择。运行时算子不发出网络请求、不产生回执或效果；其后继标为 blocked，未选分支标为 skipped。该入口叫“纯节点试算/静态预览”，不是完整业务试运行。输入或定义无效可由 diagnostics 与每节点 error 定位。

## 自然语言草稿与业务模板

三个入口均要求当前 active 项目 owner/editor：

- `GET /v1/projects/{pid}/flow-templates` 返回 `{templates:[{id,version:1,name,description,parameters:[{name,label,type:"string"|"string[]",required:true}]}]}`。
- `POST /v1/projects/{pid}/flows/from-template` 请求 `{templateId,name,parameters}`；201 `{flow,definition,preview,source:{kind:"template",id,version:1}}`。
- `POST /v1/projects/{pid}/flows/generate` 请求 `{name,instruction,model}`；model 是当前 LLM gateway 注册的逻辑别名，必填且不硬编码。201 `{flow,definition,preview,source:{kind:"generated",model}}`。

`parallel-review-write` 参数为 leftQuery、rightQuery、connectorId、operation、approverUsers：两个 knowledge.query 并行→join→human.approval→connector.invoke，写入输入映射回已复核的检索输出。`approval-delegation` 参数为 assigneeWorkerId、intent、approverUsers：human.approval→delegation.create，项目取自受信路由，输入取自原业务输入。未知/缺失/错误类型参数和作者自审批被拒绝。

生成通过现有 LLM gateway 发起一次非流式真实模型调用，保留当前 realm/user/roles/dept/project 与 flows 组件费用归属；45秒服务端超时，不自动重试。instruction 限32,000字节、model限200字节、name与编辑面一致限160字符。模型必须返回一个 finish_reason=stop 的纯JSON Definition；拒绝重复JSON键、未知字段、环、无效schema、不可用算子、缺少业务目标、跨项目目标与伪造运行时授权字段。模型调用可产生费用，但生成的业务图不执行；权限和费用的最终执法仍由模型网关承担。

两种来源创建同一种 private/draft、version=0 的 Flow，可在 management 编辑器继续修改并提交独立发布审核。入库事务锁定当前项目及成员，在长模型调用后重新确认权限；来源写入 `flow_draft_sources`，不创建 flow_versions、flow_runs 或外部业务效果。preview 是同一 Definition 的静态预览，不能承诺业务授权、模型正确性或下游可用性。

## 验证记录

2026-12-03：flows 模块 `go test -race ./... -count=1`（真实本地 PostgreSQL，包含全部新增回归）、`go vet ./...`、`CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath ./cmd/flows` 通过。生产多服务 Dockerfile 使用 Go 1.25 并 COPY 完整 control-plane，因此新的标准库 schema 合同 replace 依赖位于同一构建上下文。

新增覆盖包括：人工等待跨 handler/engine/store 重建与重复 Init、长等待不超时、独立审批/输入合同/结果隐私、自动 event/cron 节点回执、并发 resume 单赢家、撤权后拒绝、安全新 attempt 保留旧成功、unknown 禁重试、连接器输入伪造隔离及审批持久恢复、补偿独立人工决定与网关审批、子流程输入作用域、条件/并行/汇聚、映射失败定位、纯节点试算零出站/零回执。

复查回归新增：connector/tool 12种不完整完成回执阻断；过期审批只读复核、显式续批并发单赢家、同效果键和原输入及续批审计；拒绝/取消/消费/错配审批禁止续批；补偿缺调查→持久等待→调查确认→独立新审批→成功，原写入只执行一次；真实HTTP模型归属和不同输出建不同草稿、坏JSON/重复键/环/越权配置/未知schema/缺目标/跨项目/截断输出拒绝，生成期间撤销成员禁止入库；模板草稿零调用/零运行/零发布，发布后的真实HTTP检索/复核/连接器和委派链。连接器同伴另以真实 Gateway+PG 测试补偿证据调查及独立审批；Flow侧使用真实PG和HTTP契约夹具，不宣称完整多服务部署联调。

质量复查进一步覆盖真实旧列迁移：先删除协议/代次/执行者新列，插入已经发生一次外部写入但无节点账本的历史自动/手动失败记录，再执行重复 Init；HTTP resume 返回409且效果仍为一次，代次及历史失败状态未变化。升级后用旧SQL继续插入也保持版本0。新自动/手动运行在首节点前撤权失败后均无派发，恢复成员权限及重复 Init 后可正常 resume，效果仅执行一次。独立 `TestQualityLegacyAutomaticWithoutNodeLedgerCannotResume` 从失败转为通过。
