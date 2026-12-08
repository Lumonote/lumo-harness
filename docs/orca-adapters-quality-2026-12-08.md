# Orca 适配器与工程门禁落地说明

本文对应《Orca 借鉴分析》的统一工程门禁、适配器能力注册、CLI Agent 连接器与 Provider 退避。实施日期：2026-12-08。其他阶段的运行时隔离、自动化触发与可观测性见本次总交付文档。

## 统一工程门禁

在 `platform/` 执行：

```sh
pnpm check:changed
pnpm check:changed --base=origin/main --dry-run
pnpm check:changed --scope=go
pnpm check:all
pnpm hooks:install
```

依赖安装完成后，也可直接使用 `node tools/check-changed.mjs`，参数相同。门禁通过当前 Node 调用已安装的 TypeScript、Vitest 与工程守卫，不会在检查过程中重新下载包管理器或依赖。

默认比较 `HEAD`，包括已暂存、未暂存和未跟踪文件。`--base=REF` 或 `LUMO_CHECK_BASE` 可指定比较基线；`--dry-run` 只列出将运行的命令；`--static` 跳过测试。

- TypeScript：工程守卫、Host 类型检查、浏览器类型检查、两个 evaluation 工程类型检查，以及受影响的 Vitest 测试。公共契约、全局配置、删除文件或 `--all` 触发全量 Vitest。
- 工具脚本：工具目录或全局配置变更运行 `tools/__tests__` 的 Node 测试。
- Go：定位变更模块及通过本地 `replace` 引用它们的传递依赖，运行 `gofmt` 检查、`go build`、`go vet`、`go test`。已安装 `golangci-lint` 时再运行增量 lint。
- CI 复用同一静态入口，原有全量测试与验收证据步骤保留。`pre-commit` 调用同一门禁；`hooks:install` 仅为当前 Git 仓库设置 `core.hooksPath`。

门禁失败应修复原因并重跑，禁止使用 `--no-verify` 绕过。上游依赖需先按照现有构建说明准备，门禁不会自动修改 `deepseek-harness/` 源码。当前交付未替用户执行 `hooks:install`，未提交代码。

## 适配器注册与调度

`AdapterManifest` 声明 `id`、`version`、`protocol`、支持的 ACP 版本、显式能力与可选速率元数据。能力枚举为 `codeEdit`、`webSearch`、`computerUse`、`mcp`、`loadSession`、`image`、`embeddedContext`。

节点实际握手后向 Registry 的 `POST /v1/adapters` 上报。该接口使用控制面 Bearer 验证，记录按 `realm / node_id / adapter_id` 隔离，服务端设置 5 分钟有效期。`GET /v1/adapters?realm=...` 只返回未过期记录。适配器事实不等价于签名制品安装授权。

Scheduler 使用相同 Registry 配置读入事实，剔除节点自报的保留 `adapter.*` 键，再按 realm、node 和有效期追加：

```text
adapter.custom
adapter.custom.codeEdit
adapter.custom.webSearch
```

需求必须绑定同一个适配器 ID，不能将适配器 A 的代码能力和 B 的浏览器能力合成一个执行器。`loadSession`、图像和嵌入上下文使用握手结果；代码修改、网页搜索、电脑使用等额外能力来自部署声明，不按 CLI 名称猜测。速率字段目前为注册元数据；全局配额继续由既有治理层执行。

配置了适配器目录而 Registry 不可读时，Scheduler 拒绝使用无法验证的目录。未配置时保持原有节点目录路径。

## CLI Agent 连接器

使用现有 Connector 管理接口，以管理员身份注册以下类型的清单：

```json
{
  "id": "custom-agent",
  "realm": "team",
  "name": "Custom ACP Agent",
  "protocol": "cli-agent",
  "auth": { "kind": "none", "credentialRef": "" },
  "roles": ["developer"],
  "cliAgent": {
    "label": "Custom ACP Agent",
    "command": "/opt/agents/custom-agent",
    "args": ["acp"],
    "manifest": {
      "id": "custom",
      "version": "1.0",
      "protocol": "acp",
      "acpVersions": [1],
      "capabilities": { "codeEdit": true, "webSearch": true },
      "rateLimits": { "concurrentSessions": 2 }
    }
  }
}
```

`GET /cli-agents` 只向管理员返回当前 realm 启用的清单。Gateway 保存命令声明，承载节点执行；任务请求只能指定适配器 ID，不能提供可执行文件、参数或本地工作区路径。该协议不接受 HTTP `baseUrl`、操作或网关凭证。CLI 的凭证和本机沙箱需由节点部署提供。

节点刷新目录时原子替换自定义适配器，禁止覆盖内建引擎；删除或失效的适配器停止续报，Registry 记录随 TTL 过期。后台每 60 秒探测已安装 CLI，不自动安装或执行 `npx` 下载路径。

## 配置与实际执行

| 环境变量 | 作用 |
| --- | --- |
| `LUMO_ADAPTER_REGISTRY_URL` | 节点上报及 Scheduler 读取的 Registry 地址；为空时关闭此扩展 |
| `LUMO_CLI_AGENT_GATEWAY_URL` | 节点读取自定义 CLI 清单的 Connector Gateway 地址 |
| `LUMO_CONTROL_PLANE_TOKEN` | 既有控制面服务凭证 |
| `LUMO_REALM`、`LUMO_NODE_ID` | 节点上报身份 |
| `LUMO_HOST_PROJECT_BINDINGS` | 部署配置的 realm/project/repository/revision/workspaceRoot 映射；目录探测和执行均依赖它 |
| `LUMO_REMOTE_ADAPTER_ID` | 远程任务选定的适配器 ID，例如 `custom` |
| `LUMO_REMOTE_ADAPTER_CAPABILITIES` | 逗号分隔的必需能力，例如 `codeEdit,webSearch` |
| `LUMO_ADAPTER_TIMEOUT_MS` | ACP 执行期限，默认 300000；允许 1000–86400000 |
| `LUMO_ADAPTER_STATE_PATH` | 可选的 ACP 会话索引路径；相关日志存于同目录 |
| `LUMO_TASK_ISOLATION` | 设为 `worktree` 时，ACP 与原生执行共用项目 worktree 隔离 |

Compose 和 Helm `dshExecution` 提供对应配置。适配器必须预装在实际执行容器或主机中；默认容器镜像不会自动携带任意外部 CLI。`LUMO_ACP_DISABLED_ENGINES`、`LUMO_ACP_MAX_SESSIONS` 等已有 ACP 配置继续有效。

承载节点先接纳既有 owner 计量委派、解析项目工作区/隔离目录，再调用 `adapterExecution` seam。执行前再次校验真实握手能力，ACP 输出转换为标准子任务回执，单次文本输出限制为 1 MiB。取消会终止引擎；超过期限返回 `ADAPTER_TIMEOUT`，执行错误返回 `ADAPTER_FAILED`。

远程 ACP 当前支持一次性任务。原生 DSH 的恢复种子、上下文交接、沙箱/审批/Token 限制，以及可继续描述符、persona、toolFilter 无法等价映射时直接拒绝。原生工具审批请求会被取消，不代替 owner 批准。已授权的 CLI 仍需依赖部署好的本机权限与沙箱；不把提示文字当权限控制。

## Provider 用量与退避

LLM Gateway 按 Provider endpoint 与凭证的内部 SHA-256 组合键记录请求、失败、输入/输出 Token 与下一次可用时间。429、5xx 或连接失败触发指数退避，尊重 `Retry-After` 秒数或 HTTP 日期，上限 5 分钟。冷却期间在发起上游调用前拒绝；不同凭证分别计算；并发成功请求不会清除仍生效的退避。

未收到响应前的调用方取消不计 Provider 故障。此实现不自动重放请求，继续遵守既有 `Retryable && !Started` 才能选择受准许 fallback 的边界。统计与冷却当前保存在单个 Gateway 进程内，重启会清空；不是跨副本配额系统。`Gateway.Usage` 返回统计快照，不暴露凭证明文或摘要。

## 验证记录

- 新增适配器声明、发现、执行及恢复回归：46 项通过；包含真实 Cordis 注册、各会话握手能力隔离、错误回执及同步占位边界。
- 工程门禁文件选择、Go 传递依赖与已安装 CLI 解析测试：3 项通过。
- Registry、Connector Gateway、LLM Gateway、Scheduler：完整模块格式、编译、vet 与 `go test ./...` 通过。
- Host、浏览器及两个 evaluation 工程 TypeScript 类型检查通过；CI 构建顺序契约已适配共享门禁并通过。
- 未配置 `LUMO_TEST_PG_DSN` 和 S3 测试端点，活库与活对象存储用例按既有规则跳过。新增 Registry 活库测试覆盖 realm 隔离、替换能力与服务端 TTL，需在有测试数据库的 CI 执行。
- 平台全量测试结果由本次总交付记录汇总；本文件中的通过范围不代表活服务联调或生产上线完成。
