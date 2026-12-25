# 外部操作回执、核查与类型契约（2026-12-03）

本次交付覆盖 F05/F11/F13 的持久幂等执行、供应商幂等与查询适配、未知效果人工核查、独立授权补偿，以及 Component 的类型契约、stdio-json 运行边界和本地开发工具。支持范围与明确限制如下。

## 外部执行的实际保证

通用 `POST /connectors/{id}/invoke` 接受 `idempotencyKey`。该键与 realm、用户、项目、会话、agent、component、连接器、操作组成持久执行身份；参数摘要另外绑定连接器版本、路径参数、query、headers、JSON body、原补偿目标。对象键顺序和等值 JSON 数字不会造成不同摘要；重复 JSON 键、超限数字或过深 JSON 会被拒绝。`correlationId` 仅关联审计，不是幂等键。

- 同一身份首次请求用 PostgreSQL 唯一键认领执行。并发请求及跨进程请求只允许一个认领者调用上游。
- 相同键配不同参数或新连接器版本会产生冲突，升级不会开放第二个执行名额。
- 完成后返回已保存且脱敏的结果；读取前重新检查当前连接器及操作权限。审批已消费时仍可读取结果，不会再次消费审批。
- `running` 超过执行期限后展示为 `unknown`；网络中断、输出契约失败或最终结果无法可靠保存也返回未知结果。未知状态不可重新认领，即使调查认定外部没有产生效果。
- owned 写操作自动使用新同意回执派生的 `owned:<receiptID>`。消费同意与预留 execution 在同一个 PG 事务提交；仅返回给当前进程的一次性 dispatch token 可认领派发，数据库只存 token 的摘要。即使进程在 Consume 后、Claim 前退出，回执到期仍留下 unknown 和待核查记录。初始化还会为旧版本未关联 execution 的 consumed/unknown 回执补建恢复记录：优先关联已有执行，否则保守记 unknown；不生成派发 token、不覆写既有结果。原同意回执仍为一次性，执行后删除请求正文；通过 `inspect` 读取执行信息。

通用入口的幂等键保持可选，未提供键的旧调用没有上述持久幂等保证。声明 `idempotency` 的写操作必须提供键，网关注入作用域 hash 形式的供应商幂等头，不发送业务原始键；支持 `Idempotency-Key`、`X-Idempotency-Key`，要求声明 retentionSeconds（1–604800）。认证自定义头不得与供应商幂等头重名（忽略大小写）；注册拒绝冲突，旧持久配置在运行时也会于认领、凭据解析和出站之前拒绝。供应商保留窗口不构成网关自动重试许可。HTTP 客户端的隐式写重发也已关闭，包括空正文和复用连接。系统不承诺供应商内部没有重复效果。崩溃发生在认领与实际发送之间会留下未知结果，系统选择保留不确定性，不能据此推断写入成功。

## 读取、核查与补偿

审批恢复使用 `GET /approvals/{id}` 精确读取原申请，不受最近 100 条列表限制。权限与审批列表相同：申请人可读自己的记录，管理员可读同 realm 记录；未知或无权记录返回 404。pending/approved 逾期投影为 expired，读取不改写审计状态。

通用接口：

| 接口 | 行为 |
|---|---|
| `GET /executions/{id}` | 当前身份范围内读取回执、结果与调查记录 |
| `GET /executions?cursor=&limit=` | 当前身份的待核查队列，limit 为 1–100；返回前逐项检查当前策略 |
| `POST /executions/{id}/investigate` | 追加人工核查证据，服务端填写 actor 和时间 |
| `POST /executions/{id}/query` | 调用当前仍获授权、同版本 manifest 声明的只读结果查询操作 |

队列包括 unknown 和过期 running；最后一条调查为 `inconclusive` 时继续保留，`effect_confirmed` 或 `effect_absent` 时离开队列。分页 cursor 为身份约束的 opaque hash，不暴露被策略过滤的执行 ID。权限过滤可能得到空页且仍有下一页，调用方应按 `nextCursor` 继续。

`resultQuery` 指定只读 GET operation、白名单 keyParameter 和 resourceIdPointer。查询复用原执行的供应商作用域键；只有 2xx JSON 指针得到非空字符串资源 ID 才确认 `effect_confirmed`。404、空结果或缺资源 ID 继续 `inconclusive`；查询不能推断 `effect_absent`，不会重发原写入。原 connector 升级后拒绝自动查询，人工证据核查仍可用。查询操作也执行当前策略、owned grant、限速、出站和响应契约。

人工调查需要 `outcome`、`evidence`、`note`，可提供 `resourceId`。证据是人工提供的外部核查引用，不是系统自动验证过的供应商结果。历史调查追加保存，原执行状态和结果不改写。模型工具只提供 `connector_inspect` 与 `connector_unresolved` 读取能力，没有自动提交调查的工具。

补偿操作必须在 Connector manifest 声明 `compensates`，指向同连接器的另一个原始写操作。调用提供原执行 ID；原执行需要结束或已过期，且最近调查必须确认效果存在。通用补偿需要新幂等身份和新的独立管理员审批；owned 补偿需要新 owner 同意回执。审批绑定精确请求和连接器版本，执行前重新核对版本和权限。补偿不会解锁旧回执，也不会将原 unknown 改写为 succeeded。

owned 的 `POST /owned/sessions/{ref}/inspect`、`/query` 和 `/investigate` 走现有登录身份、会话 owner、项目授权、执行 lease 与操作 grant。返回前再解析一次当前授权，并重新验证回执可见性。执行围栏和登录凭据仍来自可信 host 路径。

## 契约格式和执行边界

Connector operation 可声明 `inputSchema`、`outputSchema`、examples、HTTP 状态码对应的 errorSchemas、操作级 roles（连接器角色的子集）、retry、idempotency、resultQuery 与 compensates。注册拒绝不支持的 schema；调用前验证请求正文，返回前验证脱敏后的响应正文。没有 schema 的旧操作继续沿用原行为。声明 errorSchemas 后，未声明的错误状态或错误正文不符合契约会使有键写操作进入 unknown。retry 仅声明 never/same_identity，不会开启自动重试。成功返回的顶层 operationContract 由网关用于本次派发的 manifest 填充 connectorId、operation、connectorVersion（整数）和 effect；上游 body 不可覆写。受治理执行可用匹配调用身份的 read 合同证据确认无写效果；写操作仍需 durable completed 回执。

`lumo.io/v1` 是有界 JSON Schema 子集：支持 object/array/string/number/integer/boolean/null、properties、required、布尔 additionalProperties、items、enum、字符串和数组长度、数值上下界。单个 schema 最大 64 KiB、深度最多 16、节点最多 512；不支持 `$ref`、正则、组合 schema 或远程引用。数值精确解析，不使用 float64 处理业务标识。未知关键字、null 关键字、字符串形式的数值界限以及不满足自身 schema 的 enum 会被拒绝。

Component 可以添加签名的 `contract`：

```json
{
  "version": "lumo.io/v1",
  "operations": {
    "lookup": {
      "inputSchema": {"type": "string", "minLength": 1, "maxLength": 100},
      "outputSchema": {"type": "boolean"},
      "scopes": ["kb:query"],
      "effect": "read",
      "retry": "same_identity",
      "examples": [{"input": "item-1", "output": true}]
    }
  }
}
```

每个操作必须声明输入、输出、权限、effect（read/write）和 retry（never/same_identity）。操作权限必须是顶层 scopes 的无重复子集；`errors` 以错误码映射详情 schema；可选 `compensates` 引用原始写操作，`resultQuery` 引用只读操作；示例必须满足对应 schema。Registry 的发布、安装等原始清单解析路径执行这些验证，严格拒绝未知字段、重复 JSON 键与尾随 JSON。共享实现位于独立、只依赖 Go 标准库的 `connector-gateway/contract` module，两个服务引用同一份代码；Provisioner 构建也复制该 module。

### Component 支持的运行形态

`runtime.type=process`、`runtime.protocol=stdio-json` 使用已安装并重新验证签名/摘要的 payload entrypoint。每次调用向 stdin 写入一个 `{operation,input}` JSON；stdout 必须仅返回 `{output}` 或 `{error:{code,details}}`。输入在启动子进程前校验，输出和声明错误在返回前用同一公共契约模块校验；重复键、尾随 JSON、同时存在 output/error 均拒绝。

- 通过已有 mode-0600 Unix controller 执行本机 operator 操作；不新增远程匿名执行接口。
- 只传固定 manifest args，环境仅有固定 PATH/LANG，不继承控制进程的凭据环境。单次最长 30 秒，stdout 1 MiB、stderr 64 KiB；stderr 不进入调用结果。
- 写操作启动后超时、进程失败或输出契约异常返回 `outcome=unknown`、`retryable=false`。本机 adapter 不提供 Connector 的 PG 幂等身份；用户主动再次执行会创建新进程，不能用 retry 元数据推断 exactly-once。
- stdio-json 禁止用 background start；`test-connection` 只接受有示例的声明 read 操作。传统无 protocol 的后台进程继续使用原管理方式。

```sh
artifact-runtime invoke -name sample-component -version 0.1.0 -operation lookup -input '"item-1"'
artifact-runtime test-connection -name sample-component -version 0.1.0 -operation lookup
```

### Component 开发工具

`component-contract` 随 Provisioner 镜像打包，也可从 `registry/cmd/component-contract` 构建：

```sh
component-contract scaffold sample-component ./sample-component
cd sample-component
go build -o payload/component component.go
component-contract check manifest.json
component-contract test manifest.json payload
component-contract diff previous.json manifest.json
component-contract import-openapi api.json sample-component
```

scaffold 创建新目录、严格 manifest、可编译 Go stdio-json 示例和使用说明；不覆盖已有目录。publisher 和全零 payload_digest 是明确的开发占位，发布前替换为实际发布者与构建 payload 摘要，再沿原有签名/发布/安装链处理。仅 `scaffold NAME` 时输出 manifest JSON。

check 验证 schemas、权限、引用与样例；test 要求每个操作至少一个样例。指定 payload 目录后，test 实际执行同一 runtime 并比较规范化的完整输出；含写操作需显式 `--allow-writes`，开发者应使用隔离测试资源。diff 按输入逆变、输出协变、权限新增、效果/重试/查询/补偿和错误合同检查兼容性；无法证明的数值边界变化保守报告需审核，返回非零。

OpenAPI 导入支持本地 OpenAPI 3 JSON、显式 operationId 与 x-lumo-scopes、单一 JSON 请求正文、单一 2xx JSON 输出（204→null）及明确 4xx/5xx JSON 错误（映射 `http_<status>`）；x-lumo-examples 保留并验证。拒绝引用、参数/路径占位、多成功响应、未审核 security、默认/通配状态和不支持的 schema。导入只生成组件契约，不执行 servers URL，不生成外部认证实现。声明权限与签名仍走原有 Registry 审核链。

## 验证记录

2026-12-03 使用 Go 1.25.5、临时 PostgreSQL 16.4（本机 55473）：

- connector-gateway：完整 `go test -race ./... -count=1`、`go vet ./...`、生产入口 build 通过。真实 PG 覆盖并发认领、摘要冲突、升级后不重复派发、跨身份不可见、撤权、队列分页、未知效果调查、通用独立审批补偿和 owned 新同意补偿；额外覆盖消费至认领崩溃、一次性派发 token/事务回滚、旧回执升级恢复、队列可见、供应商响应丢失后只查不写，以及带供应商幂等头的空/非空写均无隐式重发、认证头重名拒绝。独立 provider header overlay 与 owned Consume→Claim crash overlay 均通过；精确审批历史查询覆盖队列之外、过期投影和 requester/admin/跨 realm 隔离。
- registry：完整 `go test -race ./... -count=1`、`go vet ./...` 通过；registry/provisioner/artifact-runtime/component-contract 生产入口 build 通过。脚手架实际构建并执行、签名安装后 controller I/O、只读连接测试、输出异常写 unknown 均覆盖。独立公共 contract module 的 race/vet 通过。PG 集成测试实际运行；S3 活对象存储测试因未配置 endpoint 跳过。
- connector-gateway、registry、provisioner、artifact-runtime、component-contract 的 `GOOS=linux GOARCH=amd64 CGO_ENABLED=0` 构建通过；未新增第三方 Go 依赖。
- Connector 插件：4 文件、16 项 Vitest 通过；全平台 `tsc -b --noEmit` 与 UI `tsconfig.check.json` 检查通过。
- 实际 HTTP SSE 测试确认 `id:` 与 data.id 一致，同一事件重复发布保持同一 ID。稳定 ID 用于失效通知去重；broker 没有持久重放日志，断流后仍需 GET 重取状态。

以上结果不包括真实第三方账号、完整容器镜像打包或真实分布式故障注入验收。

## 管理界面与调用入口

通用连接器管理页提供当前用户/项目范围的待核查分页、按执行回执读取、提供方只读查询、人工附证据调查。确认已有外部效果后，仅填入独立补偿表单；用户选择已声明的补偿操作、提交并取得新审批后才能执行。原回执不被重新打开。会话或流程的精确作用域回执须从原入口核查。

管理页同一打开期间保留业务请求键，只有显式新业务请求或独立补偿更换键；重载后的未知结果应先按原回执核查。owned会话真实Agent入口和跨节点恢复路由已接通，模型不暴露人工调查裁决。身份切换、权限失败和迟到响应清空旧结果。

2026-12-03 需求复核通过，独立质量复核已批准。整合 UI/user-auth 共1528项通过，另启用34项HTTP认证回归全部通过；文档解析22项通过、2项因依赖不可用跳过。以上是本地测试，未据此宣称真实第三方业务验收完成。
