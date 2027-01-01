# 任务与运维来源

本机打开 **设置 → 管理工作台 → 项目与任务来源 → 来源设置**。现有 Jira、GitHub、GitLab 和 Linear 配置可以继续用。点击 **验证并读取** 或 **刷新** 获取最新数据，选中条目后可写入对话草稿，核对敏感信息后再发送。**所有写操作默认关闭**，需要在实例上单独授权，执行前还要二次确认。

## 新增或修改实例

1. 展开平台，点击 **新增实例**。给实例取一个能区分环境的名称，例如“研发中心”或“测试集群”。同一平台可添加多次，每个本机用户在一个租户下最多保存 32 个自定义实例。
2. 按表单填入服务地址、令牌和业务范围。HTTPS 服务地址可含端口和部署子目录。API 路径前缀接在服务地址后面，留空使用平台默认值，填 `/` 表示直接使用服务地址。请勿在地址里放账号、令牌、查询参数或片段。
3. 点击 **保存实例**，选择 **读取内容**，再点 **验证并读取**。只配置禅道产品 ID 时，面板会自动选中可用的缺陷列表。未配置的能力会显示所缺的设置。
4. 点击 **查看工单**、**查看流水线** 等进入列表。筛选和搜索仅覆盖本次返回的结果。切换来源和读取内容可回看各自的结果。
5. 在自定义实例下点 **编辑实例** 可修改地址或范围。令牌留空可保留当前令牌。更换服务地址、API 前缀、版本或 Jira 邮箱时需要重新填入令牌。**移除实例** 会在确认后删除本机保存的配置，外部账号和令牌仍需到对应平台管理。

内置来源使用启动进程的环境变量和 CLI，自定义实例单独保存。可隐藏不用的来源，至少保留一个。**重新检测** 会清空当前面板的读取结果并重新检查本机配置。修改启动环境变量后要重启 Lumo。

### 示例

| 场景 | 服务地址 | API 路径前缀 | 其他字段 |
| --- | --- | --- | --- |
| 公司 GitLab 部署在子目录 | `https://scm.example.com:8443/gitlab` | 留空，默认 `/api/v4` | 访问令牌，CI 项目填 `team/app` 或项目编号 |
| 禅道通过反向代理访问 | `https://pm.example.com/zentao` | 留空，v2 默认 `/api.php/v2` | 对应版本的 Token，产品 ID 和执行 ID 按需填写 |
| Zadig 自定义 OpenAPI 入口 | `https://ci.example.com` | `/proxy/openapi` | 访问令牌、项目标识，可填工作流标识 |
| 集群由 kubectl 管理 | 留空 | 留空 | 上下文填 `staging`，命名空间填 `orders`，不填令牌 |
| Kubernetes API | `https://cluster.example.com:6443` | 留空 | Bearer 令牌和命名空间，上下文留空 |
| Docker 只读代理 | `https://containers.example.com` | 按代理配置，例如 `/v1.45` | Bearer 令牌，上下文留空 |

以第一行为例，项目编号为 `42` 时，流水线请求路径为 `/gitlab/api/v4/projects/42/pipelines`。如果代理已把根地址映射到 API v4，前缀填 `/`，避免重复拼接。

## 本机读取范围与环境变量

下表列出内置来源的配置方式。使用表单时，访问令牌字段只填令牌本身，认证头由适配器生成。HTTPS 站点使用本机受信任的证书，支持受信任的公司内网地址。服务端拒绝重定向、回环地址和链路本地地址，浏览器不能在读取请求中临时指定目标或命令。

| 来源 | 所需配置 | 可读取内容 |
| --- | --- | --- |
| 禅道 | `ZENTAO_BASE_URL`、`ZENTAO_TOKEN`，并至少设置一项范围 | 执行 ID `ZENTAO_EXECUTION_ID` 对应分配给我的任务，产品 ID `ZENTAO_PRODUCT_ID` 对应分配给我的缺陷、需求。可用 `ZENTAO_API_VERSION` 选 `v2`（默认）或 `v1`。v1 任务和缺陷会读取当前账号并在首批结果中匹配，可能漏掉后续页面 |
| 公司 GitLab | `GITLAB_BASE_URL`、`GITLAB_SELF_HOSTED_TOKEN`，建议给只读 API 权限 | 加入的项目、分配给我的开放议题和合并请求。另填 `GITLAB_PROJECT` 可读指定项目的流水线、作业，该字段只限制 CI 范围 |
| gitlab.com | `glab auth login` 或 `GITLAB_TOKEN` | 同上。公司站点不会回退使用公网账号 |
| Zadig | `ZADIG_BASE_URL`、`ZADIG_TOKEN`、`ZADIG_PROJECT` | 工作流、测试环境和生产环境。另填 `ZADIG_WORKFLOW` 可读指定自定义工作流的执行记录，使用标识而非显示名 |
| Kubernetes | `kubectl` 当前连接，可用 `KUBECONFIG`、`K8S_CONTEXT`、`K8S_NAMESPACE`。或设置 `K8S_BASE_URL`、`K8S_TOKEN`、`K8S_NAMESPACE` | 指定命名空间内的 Pod 状态和就绪数、Deployment 副本数、Service 类型和端口。只需要相应资源的列表权限 |
| Docker | Docker CLI 当前连接，可选 `DOCKER_CONTEXT`。或设置 `DOCKER_BASE_URL`、`DOCKER_TOKEN` | 容器列表和镜像标签、大小。HTTPS 方式要求代理验证 Bearer 令牌，只开放所需的容器和镜像查询。请勿向外暴露 Docker socket |
| Jira | Cloud 用 `JIRA_BASE_URL`、`JIRA_EMAIL` 和 `JIRA_API_TOKEN`。自托管用 `JIRA_BASE_URL` 和 `JIRA_PERSONAL_ACCESS_TOKEN` | 项目及分配给我的未完成工单。Cloud 使用 `https://团队名.atlassian.net` 形式的站点根地址 |
| GitHub | `gh auth login` 登录 github.com，或使用 `GH_TOKEN`、`GITHUB_TOKEN` 之一。企业实例用 `GITHUB_BASE_URL` 和 `GH_ENTERPRISE_TOKEN` | 仓库及分配给我的开放议题，排除拉取请求 |
| Linear | `LINEAR_API_KEY`。自定义 API 代理用 `LINEAR_BASE_URL` 和 `LINEAR_SERVER_API_KEY` | 项目和分配给我的工单 |

每个平台可单独覆盖 API 前缀。环境变量为 `ZENTAO_API_PATH`、`GITLAB_API_PATH`、`ZADIG_API_PATH`、`K8S_API_PATH`、`DOCKER_API_PATH`、`JIRA_API_PATH`、`GITHUB_API_PATH`、`LINEAR_API_PATH`。GitHub 与 GitLab 使用自定义 API 前缀时需要令牌。Kubernetes 和 Docker 选择 HTTPS 时请清空对应 CLI 上下文设置，缺少令牌或地址时不会自动切回 CLI。只使用可信的本机 CLI 和配置文件。

单次默认最多显示 50 条，超时 15 秒。内置来源可通过 `LUMO_TASK_SOURCE_LIMIT`（1 到 50）和 `LUMO_TASK_SOURCE_TIMEOUT`（1 到 60 秒）设置，自定义实例在表单内分别调整。部分上游或 CLI 在获取列表后才截取条数，每个响应或 CLI 输出上限 4 MiB。列表不会自动翻页。

**凭据与内容**　实例由本机 DSH 凭据服务按租户和用户保存。令牌不会随配置清单返回，也不会放入浏览器存储。默认本机凭据文件依赖操作系统文件权限，同一系统用户运行的进程可能有权读取。未挂载凭据服务时仅提供环境变量和 CLI 来源。工作台只提取显示所需字段，工单标题和正文仍可能包含业务信息。请在发送草稿前核对。

## 在对话中调用

本机原生对话和支持共享工具的 ACP 引擎会话都可以调用已配置的来源。群组中的操作归属到发起请求的成员会话。使用前按上文配置实例和所需权限。需启用共享工具，ACP 还需启用 MCP 下发。若设置了 `LUMO_DUAL_PLUGINS=off` 或 `LUMO_DUAL_ACP_MCP=off`，对应入口将不可用。已经启动的外部引擎若没有看到新增工具，请重新启动该会话。

| 可以这样说 | 工作台会做什么 |
| --- | --- |
| “查看公司 GitLab 里 team/orders 的最近流水线。” | 定位 GitLab 项目，读取并返回流水线信息 |
| “在研发禅道创建任务『补充订单回归测试』，指派给 li.ming。” | 根据已授权的执行 ID 生成创建表单，弹窗展示任务名、指派账号与目标 |
| “把刚才的 TASK-24 指派给 wang.li。” | 在同一会话中沿用上次的禅道实例，需要再次确认 |
| “用 Zadig 把预发布环境回滚到 v1.2.3。” | 按已配置的回滚工作流和环境生成变更请求 |
| “查测试集群的 Deployment。”随后说“把 orders 扩到 3 个副本。” | 沿用该会话已成功访问的实例，核对副本上限并请求确认 |
| “重启测试机 Docker 的 orders 容器。” | 弹窗列明 Docker 目标及容器名称 |
| “这次对话刚才执行了什么？” | 返回本会话最近的审计记录 |

模型根据对话提出结构化参数，服务端结合平台别名、实例名称或 ID、项目、环境、命名空间、可用操作以及当前会话上次成功使用的实例进行匹配。目标冲突、权限不足或存在多个候选时会要求澄清，不能通过切换到另一个可写实例继续执行。上下文选择保存在本机内存中，重启后需重新识别。

**确认只在对话弹窗内完成。** 核对发起成员、实例、目标、操作和参数后，手动输入短语并点击 **确认执行**。在聊天框中发送“同意”不会执行变更。模型无法通过来源工具获取确认编号或短语。可以点击 **拒绝** 或按 Esc 取消。停止回合会撤销仍待确认的请求，已经提交给外部平台的变更可能继续执行。

用户确认前不会发送上游写请求。对话确认期限会给工具调用预留上游执行时间，默认约 100 秒，以弹窗时间为准。切换到其他会话不显示原会话的确认。外部工具返回的工单、日志、标题和描述可能包含业务信息，授权读取后相关内容会进入对话模型的上下文。

### 对话工具

| 工具 | 用途 |
| --- | --- |
| `task_source_list` | 发现可用实例、读取能力、已授权操作及字段，排除凭据和完整连接配置 |
| `task_source_read` | 使用 `provider`、`instance`、`capability` 或 `query` 查询数据 |
| `task_source_request` | 给出用户原话 `query`、操作名 `action`、字符串字段对象 `input`，可附平台或实例。只发起预览，等待人工决定并返回结果 |
| `task_source_audit` | 查询当前用户、项目、引擎通道及会话最近 50 条事件 |

### 操作审计

打开 **设置 → 管理工作台 → 项目与任务来源 → 操作审计**，可查看当前租户和用户最近 200 条记录，按来源和结果筛选，按资源、实例、会话或请求 ID 搜索。展开记录查看操作者和结果代码。同一次变更的预览、确认、执行及回执通过同一个请求 ID 关联。提交成功只代表上游已接收请求。

审计覆盖来源清单与数据读取、实例保存和移除、变更预览、审批、执行、拒绝、取消、超时、无效请求和审计查询。空闲时检查待确认列表不产生操作记录。记录按字段白名单保存，不写入访问令牌、确认编号、确认短语、完整请求、任务正文或原始错误。审计无法写入时会阻止新的外部操作。

日志保存在工作台状态目录的 `task-source-audit/events.sqlite`，按租户和用户隔离，重启后保留，当前不会自动删除历史。请按公司的留存要求管理该目录。此处记录经本机来源适配器发出的操作，团队连接器由网关独立审批和审计。直接在外部平台、Shell 或其他工具中进行的变更不属于这份本机日志。

## 执行权限与二次确认

1. 在 **新增实例** 或 **编辑实例** 中配置目标和具有所需权限的凭据。在 **实例权限** 下分别勾选 **可读取**、**可执行**。验证或刷新只读取数据。允许执行操作时可以关闭全部列表读取权限，操作本身用于校验目标的查询仍需要上游授权。
2. **执行角色** 留空时仅限本机所有者。填写多个角色用逗号隔开，当前身份还需匹配其中至少一个。此处填写的是工作台当前身份已有的角色名，填写角色不会给账号授予该角色。
3. **保存实例** 后，展开该实例，点击 **执行操作**。选择操作，填写表单，点击 **预览变更**。预览只做本机校验，不写入上游。没有可用操作时先核对配置、勾选项、身份角色和主机策略。
4. 核对站点或上下文、项目或命名空间、操作和全部参数。手动输入本次显示的确认短语，点击 **确认执行**。确认有效期 120 秒，只能使用一次。取消、过期、输错短语、修改或删除实例后需要重新预览。该实例开始执行时，其他窗口中该实例的旧预览也会失效。
5. 提交后到目标系统确认实际结果。发布和回滚返回的是提交回执，作业完成情况以 CI 平台为准。超时或网络中断后，先核对外部记录，工作台不会自动重试。撤销权限时取消勾选并保存，已发出的请求仍可能完成。

### 各平台的写操作

自定义实例直接填写表单。下表中的环境变量用于配置内置来源。各平台还需要对应的连接和认证设置，见上文。

| 来源 | 操作 ID | 范围和前提 |
| --- | --- | --- |
| 禅道 | `create-task`、`assign-task`、`update-task` | 必须设置 `ZENTAO_EXECUTION_ID`。创建填写任务名，v1 还需类型、指派账号、开始和截止日期。指派填写任务编号和登录账号。修改可选名称、类型、日期、优先级、工时和 v2 描述，仅提交填写的字段。指派与修改前校验任务所属执行，无法核实则拒绝 |
| GitLab | `trigger` | 使用 API 令牌并设置 `GITLAB_PROJECT`。`GITLAB_TRIGGER_REFS` 是允许触发的分支或标签，用英文逗号分隔。只加入不会绕过发布审批的流水线 |
| GitLab | `release`、`rollback` | 填写 `GITLAB_DEPLOY_JOB` 和 `GITLAB_ENVIRONMENT`。发布还需 `GITLAB_DEPLOY_REF`，执行时输入手动作业 ID 和完整提交 SHA。回滚输入历史成功部署 ID 和完整 SHA，核对环境、作业、状态和版本后重新执行该部署作业 |
| Zadig | `trigger`、`release`、`rollback` | 分别指定 `ZADIG_WORKFLOW`、`ZADIG_RELEASE_WORKFLOW`、`ZADIG_ROLLBACK_WORKFLOW`，用到的工作流标识需互不相同。触发使用默认参数。发布、回滚还要指定 `ZADIG_ENVIRONMENT` 并在执行时填写目标版本。参数名 `ZADIG_ENVIRONMENT_PARAM` 和 `ZADIG_VERSION_PARAM` 默认分别为 `ENVIRONMENT`、`VERSION` |
| Kubernetes | `start`、`stop`、`restart`、`scale` | 必填 `K8S_NAMESPACE`。CLI 还需显式设置 `K8S_CONTEXT`。目标是 Deployment。启动仅允许将期望副本数从 0 改为 1，停止缩至 0，重启更新 Pod 模板触发滚动重启，扩缩容填写正整数。`K8S_MAX_REPLICAS` 控制上限 |
| Docker | `start`、`stop`、`restart`、`scale` | CLI 需显式设置 `DOCKER_CONTEXT`。HTTPS 需配置受限代理。启停和重启使用容器名或 ID。扩缩容只支持 Swarm replicated 服务，填写服务名或完整 ID，副本数为正整数。`DOCKER_MAX_REPLICAS` 控制上限 |

两种副本数上限默认均为 100，可设为 1 至 10000。缩至 0 请使用 Kubernetes 的停止权限。给出扩缩容权限也允许从 0 扩到正数。HPA 等控制器可能随后调整副本数。

GitLab 的作业详情可能缺少环境字段。请在受保护的 CI 配置中固定发布作业与环境的关系，限制可操作的分支、作业和环境。回滚要求历史作业支持重试，部署脚本能安全重跑，所需制品仍然可用。Zadig 需要提前配置处理目标环境和版本参数的发布、回滚工作流。工作台不会生成部署脚本或推断上一个版本。

### 主机权限策略

本机所有者可编辑自定义实例，包括实例权限。管理员可在启动进程中设置 `LUMO_TASK_SOURCE_POLICY`，使用 JSON 限定最大权限。以下示例仅允许内置 GitLab 触发流水线和发布，以及指定的 Kubernetes 自定义实例滚动重启、扩缩容。使用时将示例实例 ID 和角色替换为实际值。

```json
{
  "gitlab": {
    "instances": ["gitlab"],
    "enableBuiltin": true,
    "reads": ["pipelines", "jobs"],
    "actions": ["trigger", "release"],
    "roles": ["operator", "publisher"],
    "actionRoles": { "release": ["publisher"] }
  },
  "k8s": {
    "instances": ["instance-01234567-89ab-4cde-8123-456789abcdef"],
    "reads": ["deployments"],
    "actions": ["restart", "scale"],
    "roles": ["operator"]
  }
}
```

- 未设置策略时，内置来源只能读取，自定义实例按保存的权限生效。设置策略后，所有写操作都要列入平台的 `actions`，内置来源还需 `enableBuiltin: true`，自定义实例还需勾选对应操作。`{}` 可关闭全部写操作。
- `instances` 限制允许读写的实例 ID，省略时涵盖该平台所有实例。`reads` 限制列表读取能力，省略时不额外限制读取。`reads: []` 禁用该平台列表读取。在 **编辑实例** 的名称下方可复制实例 ID，清单中可查到能力 ID。策略中的平台、读取能力或操作名无效时，服务端会拒绝加载来源，请更正策略后重启。
- `roles` 与 `actionRoles` 只影响执行。实例角色、主机平台角色和单项角色逐层检查，每层需匹配其中一个。主机策略中角色列表设为 `[]` 会禁止相应操作。浏览器不能通过请求传入角色或扩大主机许可。
- 实例 ID 用于选择配置，所有者仍可编辑其目标。需要固定目标时仅开放受管的内置实例，并在上游通过项目级令牌、受保护环境、Kubernetes RBAC 和 Docker 代理限制资源。需要独立审批人时使用团队网关。本机二次确认由同一人完成。

## 通用读写协议

本机工作台仅允许当前本机所有者经同源接口访问。清单版本为 1。接口沿用 `/lumo/api/task-sources`，写请求使用工作台已有的同源请求校验。

| 操作 | 方法和路径 | 数据 |
| --- | --- | --- |
| 发现 | `GET /lumo/api/task-sources` | `version` 和 `sources`。来源含实例 `id`、平台 `provider`、`label`、`description`、`setup`、`configured`、`capabilities` 和 `actions`。可编辑时还有表单 `fields`，自定义实例的 `profile` 含公开值、`hasSecret` 及已保存的 `permissions` |
| 保存 | `POST /lumo/api/task-sources/profiles` | 提交 `provider`、`label`、`values` 和 `permissions`，编辑时附 `id`。权限示例 `{"reads":["deployments"],"actions":["restart"],"roles":["operator"]}`。按清单提交完整表单，返回 `id`。保存不访问上游 |
| 移除 | `DELETE /lumo/api/task-sources/profiles/{id}` | 只能删除已保存的自定义实例 |
| 读取 | `POST /lumo/api/task-sources/{id}/read` | 仅接受 `{"capability":"pipelines"}` 这类已声明能力，旧请求 `{}` 选择首个已配置能力。返回 `projects` 和 `tasks` |
| 预览 | `POST /lumo/api/task-sources/{id}/prepare` | 例如 `{"action":"scale","input":{"name":"checkout","replicas":"3"}}`。参数值为字符串。返回 `confirmationId`、`action`、`label`、`target`、`input`、`expiresAt`（毫秒时间戳）和 `phrase` |
| 确认 | `POST /lumo/api/task-sources/{id}/execute` | 只接受 `confirmationId` 和用户输入的 `phrase`，服务端复核身份、权限、目标配置和原始参数，成功返回 `message` |
| 取消 | `POST /lumo/api/task-sources/{id}/cancel` | 只接受 `confirmationId`，撤销未提交的预览 |
| 对话确认 | `POST /lumo/api/task-sources/chat/pending` 和 `POST /lumo/api/task-sources/chat/answer` | 仅供本机对话界面在当前会话查询待确认项和提交人工决定。工作台确认与对话确认不能互相代用 |
| 操作审计 | `GET /lumo/api/task-sources/audit` | 返回 `entries`，按写入顺序从新到旧排列，最多 200 条 |

每项能力有独立的 `id`、`configured`、`label`、可选的 `setup`、分组名称 `groupLabel`、条目名称 `itemLabel` 和用途 `kind`（`work` 或 `ops`）。`configured` 表示本机配置齐备，实际权限由手动读取验证。分组和条目共用 `id`、`title`、可选的 `url`。条目可通过 `projectId` 关联分组，并提供 `state`、`description`。界面按实例与能力分别保存当前窗口内的读取结果。

`actions` 中每项含 `id`、`label`、`allowed`、`configured`、参数 `fields` 和可选的 `setup`。仅在 `allowed`、`configured` 均为真时允许执行。确认保存在本机服务进程内存中，进程重启后失效。客户端要向人展示目标和参数，等待用户输入短语，不能自动回填或重放确认。

扩展平台时，在[来源注册表](../../platform/dsh-plugins/lumo-ui/src/task-source-providers.ts)声明字段和配置映射，实现[读取适配器](../../platform/dsh-plugins/lumo-ui/src/task-source-core.ts)和可选的[写操作接口](../../platform/dsh-plugins/lumo-ui/src/task-action-core.ts)。HTTP、GraphQL 和 CLI 共用相同的表单与展示协议。路径、方法和命令参数由服务端适配器构造。

## 团队共享连接器

管理员可在[共享模板目录](../../platform/shared/connectors/)按需复制 `*.readonly.example.json` 或 `*.operations.example.json`。团队使用已有的 `connector_list` 和 `connector_invoke`，本机实例不会自动同步到网关。

| 模板 | 需调整的资源和权限 |
| --- | --- |
| [禅道](../../platform/shared/connectors/zentao.readonly.example.json) | 替换执行 123、产品 456，授权任务与缺陷列表 |
| [公司 GitLab](../../platform/shared/connectors/gitlab-self-managed.readonly.example.json) | 替换项目 123，授权议题、合并请求和流水线查询 |
| [Zadig](../../platform/shared/connectors/zadig.readonly.example.json) | 工作流和测试环境列表使用 `query.projectKey`，限制令牌可读项目 |
| [Kubernetes](../../platform/shared/connectors/k8s.readonly.example.json) | 替换命名空间 `team-a`，按集群提供的 Metrics API 版本配置 Pod 指标和资源配额查询 |
| [Docker](../../platform/shared/connectors/docker.readonly.example.json) | 指向验证并移除 Bearer 令牌的受限 HTTPS 代理，模板只开放健康和版本查询 |

操作模板的写请求均标记为 `write: true`、`sensitivity: high`、`retry: never`，走网关已有的人工审批流程。按需删除操作并修改各项 `roles` 和 `inputSchema`。模板把资源和参数限制在具体示例内，注册前请逐项替换并验证审批流程。

| 操作模板 | 网关示例的范围 |
| --- | --- |
| [禅道](../../platform/shared/connectors/zentao.operations.example.json) | 在指定执行中创建任务，对指定任务改名或指派给允许的账号 |
| [公司 GitLab](../../platform/shared/connectors/gitlab-self-managed.operations.example.json) | 通过固定的受保护分支或标签分别触发构建、发布和回滚，需预先配置对应的流水线规则 |
| [Zadig](../../platform/shared/connectors/zadig.operations.example.json) | 在指定项目触发独立的构建、发布和回滚工作流，环境与版本在工作流中预先固定 |
| [Kubernetes](../../platform/shared/connectors/k8s.operations.example.json) | 查询指定 Deployment 的 Scale，使用当前 `resourceVersion` 设置 1 到 8 个副本或单独审批停止。滚动重启可使用本机适配器 |
| [Docker](../../platform/shared/connectors/docker.operations.example.json) | 经受限代理对固定容器执行启停和重启。Swarm 服务扩缩容可使用本机适配器 |

### 校验、保存草稿和启用

1. 先升级全部连接器网关，再升级工作台。集群管理员打开 **连接器配置**，输入 ID 并粘贴模板。编辑现有连接器时，先点 **读取配置**。单例管理员可审核和启停，编辑与保存需要就绪集群。
2. 替换 `realm`、`baseUrl`、`egress.allowedHosts`、资源路径、角色和 `auth.credentialRef`，为读取和变更分别使用最小权限凭据。确需内网访问时按公司的出站策略配置 `allowPrivateNetwork`。共享网关可能向调用方返回上游业务原文，请检查返回字段和访问范围。
3. **校验清单** 只检查配置，不写入数据库，也不调用上游。**保存停用草稿** 才会持久化。手动修改 `enabled` 无法直接启用。**保存更新会替换并停用现有版本，依赖它的流程会暂停调用**，请安排变更窗口。升级本身保留原有启用状态。
4. 点 **审核清单**，核对网关返回的版本、站点、凭据引用、操作和角色，勾选确认后点 **确认启用 vN**。若其他人已经更新，请重新读取并审核。清单启用和每次高敏感写操作审批相互独立。详见[网关协议](../cluster-management.md#连接器清单版本)。

接口参考包括禅道的[任务列表](https://www.zentao.net/book/api/get-executions-executionid-tasks-2209.html)、[创建](https://www.zentao.net/book/api/post-tasks-2207.html)和[修改](https://www.zentao.net/book/api/put-tasks-taskid-2208.html)，GitLab 的[流水线](https://docs.gitlab.com/api/pipelines/)、[作业](https://docs.gitlab.com/api/jobs/)和[部署回滚](https://docs.gitlab.com/ci/environments/deployments/#deployment-rollback)，以及 [Zadig 工作流](https://docs.koderover.com/zadig/cn/Zadig%20v4.2/api/workflow/)、[kubectl scale](https://kubernetes.io/docs/reference/kubectl/generated/kubectl_scale/) 和 [Docker service scale](https://docs.docker.com/reference/cli/docker/service/scale/)。
