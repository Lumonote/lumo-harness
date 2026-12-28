# 部署清单

从仓库根目录执行本页命令。只在自己的电脑上使用 Lumo，请看[桌面版](../desktop/README.md)。桌面版使用 SQLite，无需 Docker。下表中的端口均为未覆盖配置时的宿主端口。

| 目的 | 选择 | 登录地址或下一步 |
| --- | --- | --- |
| 在开发机试用团队服务 | [隔离的服务器开发栈](#隔离的服务器开发栈)，项目名 `lumo-platform-dev` | <http://127.0.0.1:14173/auth/login> |
| 在一台服务器运行工作台 | [服务器单例](#部署与日常操作)，Web 服务名 `dsh-node` | <http://127.0.0.1:4173/auth/login> |
| 验证分布式任务 | [服务器集群](#部署与日常操作)，默认 `compact`，Web 服务名 `dsh-web` | 同上。单执行节点选 [single](#单节点-docker-功能体验)，独立容器故障演练选 `full` |
| 部署跨电脑交接和独立沙箱 | [设备网关与注册](../../docs/desktop-devices.md) · [沙箱网关与执行池](../../docs/guide/cluster-sandboxes.md) | [工作台收发任务](../../docs/guide/machine-handoffs.md) |
| 部署到 Kubernetes | [Helm 和 Secret](#helm-的-secret-契约) | [生产配置与预检](#集群可靠性与生产配置2026-11-05) |
| 更新已有服务 | [先备份](#一键备份与迁移)，再按[升级与回滚](../../docs/release-rollback.md)操作 | [项目验收](./project-acceptance.md) · [升级验收](./upgrade-acceptance.md) |

**启动前先确认环境。** 准备 Git、Bash、Node.js、Python 3.10+、curl、Docker Engine 和 Docker Compose。构建时需要下载上游快照和镜像。按[源码安装步骤](../../README.md#快速开始)准备 `deepseek-harness/`，用 `git -C deepseek-harness rev-parse HEAD` 对照[固定提交](../dsh-pin.json)。如果目录缺失，`up.sh` 会浅克隆上游默认分支，可能与发布输入不同。已有目录会原样使用。

Web 端口默认只绑定宿主机回环地址。请在宿主机访问，远程访问时使用受控隧道或已配置的 HTTPS 入口。**部分数据库、中间件和 API 端口会发布到宿主机其他网卡**，开发栈也一样。请在隔离网络中试用，先检查宿主机防火墙和 Docker 端口映射。不要将示例配置直接暴露到公网。

## 隔离的服务器开发栈

在没有沿用其他部署变量的终端运行。尤其检查 `COMPOSE_PROJECT_NAME`、`LUMO_ENV_FILE`、`LUMO_DEV_ENV_FILE` 和 `LUMO_COMPOSE_EXTRA_FILES`，它们会覆盖隔离栈默认值。

```sh
./platform/deploy/dev-stack.sh config --quiet
./platform/deploy/dev-stack.sh up -d --build
./platform/deploy/dev-stack.sh ps
./platform/deploy/dev-stack.sh smoke
```

首次调用脚本会在 `platform/deploy/.env.dev.local` 生成随机控制面令牌、身份断言密钥、子代理令牌及 MinIO 凭据。文件仅当前用户可读写，Git 默认忽略。不要分享完整 `config` 输出。可用 `LUMO_ENV_FILE` 指定已有文件，相对路径从当前工作目录解析。

1. 看到 `dev-stack runtime acceptance passed` 后，打开 [Web 登录页](http://127.0.0.1:14173/auth/login)。全新开发库未覆盖引导凭据时，账号为 `admin`，初始密码为 `lumo-admin-123`。按提示完成验证码，进入用户中心修改密码并重新登录。已有用户的密码不会随重启重置。
2. 打开[运营面](http://127.0.0.1:14173/lumo/ops)，检查当前用户可见的项目和服务。要验证模型调用，请先在原生设置中[配置模型](#原生模型配置的部署)，再新建会话发送一条测试消息。模型服务可能计费。冒烟检查只验证容器状态和控制面健康端点。
3. 查看最近的日志或结束本次试用时分别执行以下命令。默认 `down` 删除开发栈容器和网络，保留命名卷和凭据文件。再次执行 `up -d` 可继续使用这些数据。加 `--volumes` 会删除开发栈数据。

```sh
./platform/deploy/dev-stack.sh logs --tail=100 dsh-node api-bundle
./platform/deploy/dev-stack.sh down
```

开发栈默认使用控制面 `28080` 起、PostgreSQL `25432`、Redis `26379`、MinIO `29000/29001`、RocketMQ `29876` 和 Nacos `28848`。端口冲突时，在运行脚本前导出对应的 `LUMO_STANDALONE_*_HOST_PORT`、`LUMO_CONSOLE_PORT` 或 `LUMO_PROMETHEUS_PORT`。使用自定义端口时，后续操作须沿用相同变量。

## 部署与日常操作

### 准备配置

将 `KEY=value` 形式的配置保存在仓库外的受限文件中，例如 `/etc/lumo/runtime.env`，权限设为 `0600`。脚本优先取当前环境变量。预检和探针会直接读取部分键值，这些值请使用无需引号、转义或变量展开的格式。只把文件路径放入命令。

| 配置 | 用途 |
| --- | --- |
| `LUMO_CONTROL_PLANE_TOKEN` | Compose 必填。控制面、DSH 和 Provisioner 共用，浏览器用户使用自己的登录会话 |
| `LUMO_IDENTITY_ASSERTION_SECRET` | Web 登录后的请求身份签名，至少 32 字节，各相关服务保持一致 |
| `LUMO_AUTH_BOOTSTRAP_USERNAME`、`LUMO_AUTH_BOOTSTRAP_PASSWORD` | 首次创建管理员凭据时使用，首次启动前改掉开发默认值 |
| `LUMO_POSTGRES_*`、`LUMO_PG_DSN` | 同步设置数据库用户、密码、库名和服务连接串。已有数据卷需另行轮换数据库凭据 |
| `LUMO_MINIO_ROOT_USER`、`LUMO_MINIO_ROOT_PASSWORD`、`LUMO_SUBAGENT_HOST_TOKEN`、`LUMO_TERMINAL_SIGNING_SECRET` | 分别用于对象存储、子代理认证和终端操作签名。按用途独立生成 |
| `REGISTRY_TRUST_FILE`、`LUMO_VAULT_TOKEN` | 指向受信发布者文件，按拓扑配置 Vault。仓库自带的信任根和 Compose 的开发 Vault 仅供隔离测试 |

严格预检要求控制面令牌至少 20 个字符，管理员密码和 MinIO 密码各至少 12 个字符，身份断言密钥至少 32 个字符，信任根不能用仓库默认文件。集群 compact/full 还要求 Vault 令牌至少 20 个字符。建议使用独立的随机值，具体见[配置说明](../../docs/configuration.md)。`--strict` 只检查部分变量、长度和已知默认值，不能验证凭据有效性、网络隔离或生产高可用。生产 Helm 还需[目标环境验收](../../docs/production-evidence-contract.md)。

### 启动和验收

**单例、集群二选一。** 两者默认使用 `lumo-platform` 和相同的基础数据卷。`up.sh` 带有 `--remove-orphans`，直接切换模式可能移除旧容器。已有数据请先看[备份与迁移](#一键备份与迁移)。下例假设已准备好通过严格预检的配置，某一步失败时先排查，再继续。

服务器单例使用以下命令。

```sh
export LUMO_ENV_FILE=/etc/lumo/runtime.env
./platform/deploy/preflight-deployment.sh standalone --strict &&
  ./platform/deploy/up.sh standalone -d --build &&
  bash ./platform/deploy/smoke-standalone.sh
```

服务器集群在启动和检查时使用相同的拓扑参数。

```sh
export LUMO_ENV_FILE=/etc/lumo/runtime.env
export LUMO_CLUSTER_TOPOLOGY=compact
./platform/deploy/preflight-deployment.sh cluster --strict &&
  ./platform/deploy/up.sh cluster -d --build &&
  ./platform/deploy/smoke-cluster.sh &&
  ./platform/deploy/probes-cluster.sh
```

登录后打开 [运营面](http://127.0.0.1:4173/lumo/ops)。核对当前身份和项目访问权，集群还要核对调度器、节点、可用容量和执行回执。若自定义了 Web、Prometheus 端口或工作域，请将相同的 `LUMO_CONSOLE_PORT`、`LUMO_PROMETHEUS_PORT`、`LUMO_REALM` 导出给宿主机探针。设备加入见[设备 TLS 接入](#桌面设备-tls-接入)。

### 查看状态和停机

可以登录工作台时，平台管理员先打开 **管理工作台 → 环境与连接 → 运行诊断**，点 **重新检测**。核对采样时间、服务探测、存储和 Agent 队列。需要协助排查时可下载脱敏报告。任务异常时另查[当前运行和回执](../../docs/guide/project-delivery.md#断线与异常恢复)。

[![服务器运行诊断，展示服务探测与 Agent 队列的隔离样例](../../docs/guide/assets/workbench/diagnostics.png)](../../docs/guide/assets/workbench/diagnostics.png)

*看到「探测失败」时核对服务与网络。「未配置」表示该项未启用，「未验证」表示尚无可用的验证结果。详见[诊断范围](../../docs/workbench-verification.md#排查服务异常)。*

以下为默认 Compose 组合的 Bash 示例。在启动所用的终端设置 `shape`，单例用 `standalone`，集群用 `cluster`。如使用自定义覆盖文件或 profile，请按启动顺序追加相同的 `-f` 和 `--profile` 参数。先用 `ps` 核对项目名、容器和端口。

```bash
shape=standalone
deploy=platform/deploy
lumo_compose=(docker compose --env-file "${LUMO_ENV_FILE:?}"
  -f "$deploy/compose.shared.yml" -f "$deploy/compose.control-plane.bundle.yml"
  -f "$deploy/compose.$shape.yml")
if [[ "$shape" == cluster ]]; then
  case "${LUMO_CLUSTER_TOPOLOGY:-compact}" in
    compact) lumo_compose+=(-f "$deploy/compose.cluster.compact.yml" --profile cluster-compact) ;;
    single)  lumo_compose+=(-f "$deploy/compose.cluster.single.yml") ;;
    full)    lumo_compose+=(--profile cluster-full) ;;
  esac
fi
if [[ -z "${LUMO_MINIO_IMAGE:-}" ]]; then
  lumo_compose+=(-f "$deploy/compose.minio-source.yml")
fi
"${lumo_compose[@]}" config --services
"${lumo_compose[@]}" ps -a
"${lumo_compose[@]}" logs --tail=100 api-bundle
```

| 现场 | 下一步 |
| --- | --- |
| 预检失败 | 检查 `docker info`、配置路径、信任根和必填变量。用上面同一组参数执行 `config --quiet` 检查实际合并结果 |
| 启动超时或容器退出 | 从 `ps -a` 找到最先退出的服务，按服务名查日志。检查 [RocketMQ](#rocketmq-启动与排障)、镜像下载和 TEI 模型初始化。确认仅为冷启动耗时后再调大 `LUMO_SMOKE_TIMEOUT_SECONDS` |
| 登录后请求被拒绝 | 先核对站点、工作域、登录用户及项目授权，再检查身份断言密钥一致性和 [OPA](#opa策略引擎启动与排障)。不要向浏览器传控制面令牌 |
| 任务长时间无进展 | 在项目运行记录中核对执行节点、尝试编号、回执和租约。无法确定外部写入是否完成时暂停重派，按[派单排查](./project-acceptance.md)核查 |

计划停机前暂停派单和新写入，等待运行任务结束，确认最新备份可用。执行 `"${lumo_compose[@]}" stop` 保留原容器，恢复时执行 `"${lumo_compose[@]}" start`，再跑对应的冒烟检查。变更过镜像、挂载或环境变量时按升级流程重新创建容器。切勿用 `down -v` 排障。

## 部署文件索引

| 文件/目录 | 形态 | 载体 | 用途 |
|------|------|------|------|
| [`../desktop/`](../desktop/README.md) | 本地单机 | Rust/Tauri 桌面包 | SQLite、本机 Agent、本地技能；无 RocketMQ/Nacos/MinIO/Redis/PostgreSQL |
| `compose.shared.yml` | 服务器单例 / 集群 | Docker Compose 基础文件 | 两种形态共用 PG、Redis、MinIO、RocketMQ、Nacos、Prometheus 定义与持久化卷 |
| `compose.minio-source.yml` | 服务器单例 / 集群 | Docker Compose 构建覆盖文件 | 未指定 `LUMO_MINIO_IMAGE` 时，从固定 MinIO 源码版本构建本地镜像 |
| `compose.control-plane.bundle.yml` | 服务器单例 / 集群 | Docker Compose 基础文件 | 10 个控制面 API 进程共用一个 `api-bundle` 容器和镜像 |
| `compose.standalone.yml` | 服务器单例 | Docker Compose 形态覆盖 | 将 10 个 API、单实例调度与协作进程合并到 `api-bundle`，另运行 DSH Web |
| `dev-stack.sh` | 服务器开发 | 本地 Docker Compose 项目 | 以独立项目名、凭据文件和宿主端口运行 Standalone 开发栈 |
| `compose.cluster.yml` | 服务器集群 | Docker Compose 形态覆盖 | 声明集群专属中间件、DSH Web、策略与模型服务；共享组件只覆盖差异项 |
| `compose.cluster.compact.yml` | Cluster 默认开发 | Compose 叠加文件 | `api-bundle` 内运行 `scheduler-0` 和 `collaborator-0`，每个执行集群的 DSH bundle 另运行一个 Scheduler |
| `compose.cluster.single.yml` | Cluster 单执行节点体验 | Compose 叠加文件 | 10 个容器；一个调度器、一个协作进程、一个 Web、一个执行节点，知识向量存入 PostgreSQL |
| `compose.models.standalone.yml` / `compose.models.cluster.yml` / `compose.models.cluster.compact.yml` | 原生模型配置 | Compose 可选叠加文件 | 按形态挂载官方 home patch，并注入原生供应商凭据环境文件 |
| `compose.cluster.devices.yml` | Cluster 设备接入 | Compose 叠加文件 | 独立设备 TLS 监听、服务端证书和设备签发 CA 挂载 |
| `helm/` | Cluster | 生产 | 控制面服务 Helm chart、健康探针和依赖配置 |
| `compose.local.yml` | Legacy Local-lite | 本地 | 仅开发/CI：PG + Redis + Embedding，不作为产品发行包 |
| `migrations/` + `migrate.sh` | — | — | 版本化平台迁移记录与执行入口 |

## 单节点 Docker 功能体验

需要 Docker Compose 2.24.4 或更新版本。先[准备环境文件](#准备配置)，在隔离环境执行以下命令。

```sh
export LUMO_ENV_FILE=/etc/lumo/runtime.env
export LUMO_CLUSTER_TOPOLOGY=single
./platform/deploy/preflight-deployment.sh cluster &&
  ./platform/deploy/up.sh cluster -d --build &&
  ./platform/deploy/smoke-cluster.sh &&
  ./platform/deploy/probes-cluster.sh
```

打开 <http://127.0.0.1:4173/auth/login>，使用已配置的管理员账号登录。模型供应商仍需在原生设置中配置。
服务器 Web 统一使用 Lumo 平台登录和用户中心；启动配置关闭 Harness 账号界面、
账号通知和自动凭据引导，模型设置仍可用。内部 Host 认证由平台代理在服务端完成会话交接。

此拓扑保持 `cluster` 产品形态，所有服务单实例，API 容器内包含 10 个 API、1 个
Scheduler 和 1 个 Collaborator；Web 负责入口与路由，`cluster-a-dsh-1` 负责执行。
保留 PG/pgvector、Redis、MinIO、RocketMQ、Nacos、OPA、TEI embedding；关闭
Milvus、etcd、TEI rerank、Vault、Prometheus，向量检索使用 PG，OAuth 连接器关闭。
仍可体验集群功能，但没有多节点故障切换和独立重排。首次启动 TEI 需要下载模型，
健康检查通过前知识检索尚不可用。本机 TEI 默认每批最多 1024 tokens，超长输入自动
截断，避免 bge-m3 的默认大批次预热耗尽 8 GiB Docker VM；长文档应先切块。
切换已有 full/compact 拓扑前先停止旧容器；
本档不激活旧副本，命名数据卷继续保留。完整跨集群故障演练使用 full 拓扑。

`python3 platform/deploy/tests/test_single_cluster_deployment.py -v` 验证实际渲染的
服务集合、依赖闭包、执行节点与权限配置。

## 桌面设备 TLS 接入

设备通道仅在 `Cluster ready` 中启用。Compose 使用 `compose.cluster.devices.yml`
叠加文件；Helm 使用 `deviceGateway.enabled=true`。两种方式都把设备 TLS 流量送到
Governance 的独立 `8090` 监听，原管理 API 继续使用 `8089`。公网入口必须保留客户端
TLS 握手，使用 TCP 负载均衡或 TLS passthrough，且不注入 PROXY protocol。

设备网关就绪后，登录团队工作台，在「项目与运营 → 集群与服务 → 接入 Linux 服务器」
登记已有服务器。登记成功会打开该节点的接入详情：先由有权限的管理员保存签名制品策略，
再签发一次性激活码。用详情中列出的参数在目标服务器运行 `desktop-agent`；
激活码写入仅设备用户可读的文件。接入详情会分别显示身份激活、连接租约和策略收敛情况，
并以节点目录确认是否可调度。登记本身不会创建或启动云实例。

团队成员可在[桌宠设置](../desktop/README.md)保存这个工作台的 HTTPS 地址。打开后仍使用
目标工作台的登录身份。需要给同事授权时，在项目详情的「项目成员」里添加用户并选择角色；
保存地址不会授予项目权限，也不会将本地项目同步到云端。

「项目资产 → 项目目录」会在浏览器标签页内保存最近读取的目录页，按站点、工作域和登录用户
隔离，最多 8 页，读取时淘汰超过 24 小时的快照。网络失败或控制面暂时不可用时，仅回显同一
筛选条件的已有页，并标注读取时间；这时不能打开项目。恢复网络会重新读取当前权限。登录
身份变化或目录返回 401/403 时会清除对应快照，也可手动点击「清除目录快照」。关闭标签页
结束该缓存会话；此功能不提供离线项目文件或离线编辑。

需要预置两套材料：匹配设备入口域名的服务端 TLS 证书与私钥，以及只签发设备客户端
证书的独立 CA 证书与私钥。Helm 分别读取 `deviceGateway.tlsSecret` 和
`deviceGateway.issuerSecret`，不会生成或把私钥下发给 Agent。所有 Governance 副本
必须共享相同的设备 CA、服务端证书、公共入口和 PostgreSQL 状态。

启用 Istio 后，管理端口仍使用 STRICT workload mTLS，设备端口从 Governance sidecar
入站捕获中排除。`deviceGateway.istioIngress.enabled=true` 可为已有 ingress controller
创建专用 PASSTHROUGH Gateway/VirtualService；也可以保留默认关闭值，由外部 TCP
入口连接独立 `device-gateway` Service。设备 Service 的 DestinationRule 只关闭该路径
上的 mesh TLS 发起，原始设备 mTLS 在 Governance 内验证。

完整的 Compose/Helm 配置、Secret 权限、滚动更新、Agent 激活与恢复流程见
[`docs/desktop-devices.md`](../../docs/desktop-devices.md)。设备管理从原生 DSH Web
的 `/lumo/ops` 进入；Agent 不需要控制面 Bearer 令牌。

## 原生 DSH Web + Lumo 运营面

服务端可选动态文本会话入口通过 `LUMO_USER_SESSION_EXECUTION` JSON 显式开启，Compose
将其传给 Web，Compact 继承相同 Web 定义。Helm 使用 `dshWeb.userSessionExecution` 对象；
默认 `{}` 不启用。默认单节点；多 Web 副本必须显式配置固定节点路由、独立稳定节点身份、
StatefulSet 和持久工作目录。PG 节点/会话执行租约约束唯一有效执行代，失租后当前进程
封闭，owner 与工作区保持原节点归属。配置见[动态路由合同](../../docs/dynamic-session-routing-2026-11-07.md)，
批准模型列表与原生持久选择见[模型选择](../../docs/dynamic-session-model-selection-2026-11-07.md)。

Thread 连续文本执行使用独立的 `LUMO_THREAD_EXECUTION` JSON；Compose 各 DSH 进程和
Compact 子进程透传，Helm 分别使用 `dshNode.threadExecution` / `dshWeb.threadExecution`。
空值/空对象默认关闭；启用必须显式配置 `distributed: true`、`sessionControlUrl`、
`governanceUrl`、`projectId`、`agentId`、`presetRevision`、`provider`、`model`，并满足
运行时固定 owner、工作区和服务凭据校验。不要把 Web 的配置直接套给未授权的 Worker。
执行合同见[Thread 稳定执行](../../docs/thread-stable-execution-2026-11-06.md)。

### 原生模型配置的部署

模型配置沿用 DeepSeek Harness 的 `cordis.patch.yml`、Models/Settings 页面和原生
credential store。详细字段、API 地址及认证语义见
[配置边界](../../docs/configuration.md#模型供应商沿用-deepseek-harness-原生配置)。
默认不挂载管理员模型 patch，也不注入供应商密钥；可通过原生 Settings 配置。

Compose 提供三份可选 overlay；需要 Docker Compose **2.30.0 或更新版本**，以支持
`env_file.format: raw`。先将 `examples/dsh-models.anthropic.patch.yml` 或
`examples/dsh-models.openai-compatible.patch.yml` 复制到部署目录并按供应商修改，再准备
权限为 `0600` 的凭据文件。文件只含所需的 `KEY=value`；raw 模式保留 `$`、引号和反斜线，
不要额外给值加引号，也不要 `source` 此文件。patch 中不得写入密钥。

```sh
# 两个文件必须已经存在，路径必须为绝对路径。
export DSH_MODELS_PATCH_FILE=/etc/lumo/cordis.patch.yml
export DSH_MODEL_CREDENTIALS_FILE=/etc/lumo/model-credentials.env

# 服务器单例
LUMO_COMPOSE_EXTRA_FILES=platform/deploy/compose.models.standalone.yml \
  ./platform/deploy/up.sh standalone -d

# 集群 compact（默认）：Web 和两个 bundle 内的所有 DSH 进程
LUMO_COMPOSE_EXTRA_FILES=platform/deploy/compose.models.cluster.compact.yml \
  ./platform/deploy/up.sh cluster -d

# 集群 full：Web 和四个独立 DSH 容器
LUMO_CLUSTER_TOPOLOGY=full \
  LUMO_COMPOSE_EXTRA_FILES=platform/deploy/compose.models.cluster.yml \
  ./platform/deploy/up.sh cluster -d

# 集群 single：同一模型 overlay，仅 Web 和唯一执行节点会启动
LUMO_CLUSTER_TOPOLOGY=single \
  LUMO_COMPOSE_EXTRA_FILES=platform/deploy/compose.models.cluster.yml \
  ./platform/deploy/up.sh cluster -d
```

上述命令从仓库根目录执行；已有 `LUMO_COMPOSE_EXTRA_FILES` 时，用冒号追加对应模型
overlay。overlay 将 patch 只读挂到 Harness home 的 `cordis.patch.yml`，并将凭据
环境文件传给 DSH 容器。Compact 的凭据边界是 bundle 容器，内部的 Scheduler 也继承
容器环境；需要进程级凭据隔离时使用 full 拓扑。不同节点使用不同供应商/权限时，复制
overlay 后按 service 指向各自文件，不要给所有节点分发权限更大的统一密钥。

每个 DSH 进程均使用独立持久化卷：普通容器是 `/root/.dsh`，compact 子进程是
`/var/lib/lumo/dsh/<node-id>`；compact 生成的平台 `lumo.patch.yml` 也写入各自 home，
避免两个角色覆盖或删除同一路径。从旧 compact 版本升级前，备份原 bundle 容器内
`/root/.dsh`，只将各进程所需的 profile/凭据迁入对应新卷；新卷不会自动导入旧共享
home。切换 full/compact 也使用不同命名卷，应迁移各进程对应 home，避免误以为设置丢失。

Helm 使用已有 ConfigMap 与 Secret，下面的命令从本机文件建立对象，不将密钥正文写进
values 或 Helm release：

```sh
kubectl -n lumo create configmap lumo-dsh-models \
  --from-file=cordis.patch.yml=/etc/lumo/cordis.patch.yml
kubectl -n lumo create secret generic lumo-dsh-model-credentials \
  --from-env-file=/etc/lumo/model-credentials.env
```

在自己的 values 文件中加入：

```yaml
dshNode:
  workloadKind: StatefulSet
  harness:
    patchConfigMap: lumo-dsh-models
    patchKey: cordis.patch.yml
    credentialsSecret: lumo-dsh-model-credentials
    persistence: { enabled: true, size: 1Gi }
dshWeb:
  workloadKind: StatefulSet
  harness:
    patchConfigMap: lumo-dsh-models
    patchKey: cordis.patch.yml
    credentialsSecret: lumo-dsh-model-credentials
    persistence: { enabled: true, size: 1Gi }
```

两个 workload 可分别指定不同配置和凭据，也可只注入 Secret、由 Settings 管理模型。
未开启 home 持久化时使用每 Pod 独立的 `emptyDir`，重建 Pod 会丢失页面设置及原生
credential store；需要保留时启用 `harness.persistence`，Chart 会要求 `StatefulSet`
并为每个 Pod 创建独立 PVC。home PVC 与 session spool PVC 各自独立。

管理员 home patch 覆盖的字段优先于原生 Settings 保存值。更新 ConfigMap/Secret 后，
对相应 DSH workload 执行滚动重启；ConfigMap 的单文件 `subPath` 挂载和环境变量不会
自动更新。Compose 更新文件后，对相应 DSH 容器执行 `up -d --force-recreate`。
这些 overlay 不会自动修改 Thread、Worker 或审核策略中显式声明的 provider/model；
这些身份配置必须引用已存在且已授权的原生路由。

本地可运行 `python3 platform/deploy/tests/test_native_model_deployment.py -v` 检查三种
Compose 形态的实际渲染结果，使用临时假凭据且不启动容器。Helm 配置组合、持久卷和
非法配置拒绝已纳入 `platform/deploy/helm-combinations-verify.sh`；CI 同时运行
Kubernetes schema 校验。

### 构建镜像（发布路径）

```sh
./platform/build.sh --targets images      # 1 个控制面镜像（装 12 个服务二进制）+ provisioner + dsh-node + console
```

DSH 镜像用 Node 24 完成上游全部串行构建检查，再从共享系统工具层复制完整
`/workspace` 和 PPT Python 环境作为运行时。运行时保留安装后的 `node_modules`、
工作区链接、OCR/Python 和动态插件所需 pnpm；下载用的 pnpm store 与编译中间层只留在
构建缓存中，避免每个节点重复拉取、解压数 GB 的下载缓存。

**构建失败的两种形态，先分清再查**（2026-09-17 实测，两者都真出现过）：

1. **可修复的装配缺陷** —— 报错长这样：
   ```
   reading /heartbeat/go.mod: no such file or directory
   ERR_PNPM_PATCH_NOT_FOUND: ... patches/@electron__osx-sign@1.3.3.patch
   spawnSync cc ENOENT
   ```
   三者是同一条规则的不同实例：**下依赖/构建那一步所需的输入，必须在那一步之前就位**。
   控制面的 Go 模块用 `replace ../<兄弟模块>` 互相引用，所以每个 Dockerfile 必须把
   **它 go.mod 里 replace 的全部兄弟模块**COPY 进来、且**排在下依赖的那一步之前**、
   且**落点与模块根一致**。这三条由 `platform/tools/check-dockerfile-modules.py` 静态检查
   （秒级，无需 Docker），`build.sh` 与 CI 都会先跑它——**别等到 docker 里下完依赖才发现**。
   dsh-node 那条链上另有两条同类：`pnpm fetch` 需要 `patches/`、原生插件需要 C 工具链。

2. **网络抖动** —— 报错长这样：`E: Failed to fetch ... 502 Bad Gateway [deb.debian.org]`。
   这是镜像源的问题，**重试即可**，不是仓库里的缺陷。区分方法很直接：看错的那一行是不是
   `502`/超时；装配缺陷的报错永远指向一个具体文件或程序。

   同一个形态在**两个包管理器**上都会出现（2026-09-21 各实测一次）：

   - **Go 模块代理**：控制面镜像的 `go mod download: collaborator` 在第 61 秒报
     `read "https://proxy.golang.org/.../@v/v0.21.0.zip": unexpected EOF`。当时同一时刻
     `curl` 那个 zip 是 **200 / 9.2MB / 完整**，所以不是「被墙」而是瞬时抖动。
   - **crates.io**：`yrs-build` 阶段的 `cargo build` 是**同一个缺陷类**，而且它是整次构建的
     耗时大头（**95.8s / 104s**）。挂上 registry 与 target 两个 cache mount 后，改一位源码的
     重建是 **5.2s、只编 1 个 crate**（冷构建 36 个）。

   **注意它们被修掉的方式和上面 `deb` 那条不同**：`deb` 那条靠重跑，这两条现在是**构建脚本
   自己重试**（同一条 RUN 里 3 次）+ cache mount。所以遇到这类报错不必手动重跑：若仍失败，
   看日志里有没有 `== 重试第 N 次：`——**没有**就说明重试被删了
   （`check-dockerfile-modules.py` 有一条断言专门守这个，且对**所有会走网络的步骤**生效）。

   断网可用性分两步说清（实测）：**Go 段**在完整镜像 + `--network=none` 下整条 RUN **7.1s**
   跑通、12 个二进制齐全；**Rust 段**只能用一个「从已构建阶段镜像起步」的隔离探针来验
   （rc=0 / 12s），因为 `--network=none` 会改变 RUN 的缓存键、使 `apk add` 那两层每次重跑并
   失败——**真 Dockerfile 没法整体做断网探测**。另外 registry 挂载是承重的：去掉它、即使
   `target/` 全热，cargo 仍会先去 `Updating crates.io index` 然后失败。

### 部署前置检查

启动前运行只读预检。脚本会从当前环境或配置文件读取部分凭据，检查 Docker daemon、
基础拓扑渲染和信任根文件可读性，不启动容器。它不合并 `LUMO_COMPOSE_EXTRA_FILES`
和 MinIO 源码构建覆盖文件。严格模式额外检查已知的开发默认值及密钥长度。
以下是两种用法，按目标选择其一。

```sh
./platform/deploy/preflight-deployment.sh standalone
./platform/deploy/preflight-deployment.sh cluster --strict
```

`smoke-cluster.sh` 会自动运行基础预检。因此没有 Docker socket 权限或缺失部署变量时，会在
读取容器状态之前以具体的前置条件失败，而不是将其误报为应用故障。

Standalone 启动后可运行服务器单例验收：

```sh
bash ./platform/deploy/smoke-standalone.sh
```

该脚本使用与 `up.sh standalone` 相同的 Compose 文件和可选覆盖，检查容器健康状态以及控制面
HTTP `/healthz`。Cluster smoke 与行为探针也从 `docker compose config --format json` 读取渲染后的
宿主端口。探针服务资格由各 Compose 服务的 `lumo.probe.targets` 标签显式声明；不能仅凭端口号
推断控制面身份（例如 RocketMQ HTTP Proxy 的容器端口也是 8081）。

### 启动前自动确保 DSH 源码

优先使用包装脚本启动。根目录不存在 `deepseek-harness/` 时，它会从
`deepseek-ai/deepseek-harness` 浅克隆默认分支的最新源码；目录已存在时**绝不**执行
fetch、pull、checkout、reset 或覆盖，直接使用现有源码。

```sh
# 本地单机：不执行 docker compose
pnpm --dir platform desktop:dev

# 服务器单例
./platform/deploy/up.sh standalone -d --build

# 服务器集群
./platform/deploy/up.sh cluster -d --build
```

单例与集群通过同一组共享 Compose 文件启动，切换形态只改变形态覆盖层；数据库、对象存储、
服务发现、消息队列、监控和控制面 API 不再各建一份定义。RocketMQ 的 NameServer、Broker、Proxy
由同一个 `rocketmq` 容器启动。10 个 API、Scheduler 和 Collaborator 在单例与 Cluster compact 下
都由一个 `api-bundle` 容器托管；进程仍保留独立端口、逻辑服务名和健康检查。

Cluster 默认 compact 拓扑在 `api-bundle` 运行 10 个 API、`scheduler-0` 和 `collaborator-0`。
控制面和 DSH 执行进程应使用相同的 `LUMO_IDENTITY_ASSERTION_SECRET`（至少 32 字节）。
Compact 首次启动会依次为 node 和 agent 安装插件，两者共用从容器启动起算的 10 分钟就绪期限。
每集群的 agent 父节点、node 承载节点、本地 Scheduler 合并在 cluster-a、cluster-b 各自的
bundle 容器，内部进程身份、端口、Nacos 上报和网络 alias 保留。默认启动 16 个容器；完整
故障域拓扑启动 24 个容器；Standalone 启动 8 个容器。计数包含共享基础组件、应用和监控，
不包含未启用的 `provisioner` profile。需要逐进程容器故障隔离时使用完整拓扑：

Compose 输出的 `[+] Running 1/1` 只统计当前正在执行的步骤。若在 MinIO 镜像处理阶段失败，
启动会提前停止，不能用这个数字判断单例拓扑的容器数量。

```sh
export LUMO_CLUSTER_TOPOLOGY=full
./platform/deploy/up.sh cluster -d --build
```

Cluster 全部容器启动后执行统一冒烟验收；脚本会等待全部服务进入 running/healthy，并检查
控制面、调度器 leader 和节点、DSH Web 登录页及未登录访问边界。除 single 外还检查 Prometheus。
这里的 `LUMO_CLUSTER_TOPOLOGY` 要与启动时一致，选择 full 时请提前导出该变量。

```sh
./platform/deploy/smoke-cluster.sh
```

默认读取 `platform/deploy/.env`；可用 `LUMO_ENV_FILE` 指向其它环境文件，并通过
`LUMO_SMOKE_TIMEOUT_SECONDS` 调整容器就绪等待时间。

### 行为探针（集群）

`smoke-cluster.sh` 回答「进程活着吗」（`/healthz` 2xx），`probes-cluster.sh` 回答
「活着的进程**做的是不是它该做的事**」。两者都跑真实容器，区别只在断言对象：

```sh
./platform/deploy/probes-cluster.sh
```

- **目标端从拓扑派生，不写运行时端口名单。** Compose 服务通过 `lumo.probe.targets` 标签
  声明需要检查的逻辑服务名和容器端口；实际宿主端口从 profile 过滤后的 Compose 合并渲染结果
  读取。探针资格不再靠端口范围猜测，因此 RocketMQ HTTP Proxy 的 8081 不会误入控制面探针。
  新增控制面服务时应同步添加标签；`probes-cluster-verify.sh` 和渲染模型测试以写死的期望集合
  拦截漏配、误配或拓扑漂移。缺少所有探针声明时会报
  `probe-targets-not-derived`，而不是静默少跑一条。`probes-cluster-verify.sh` 会用
  写死的期望集合（cluster compact 14 / standalone 12）与它对照，并验证更改声明目标的容器端口
  会使对应探针消失。
- **区分「服务没起来」与「服务起来了但行为不对」。** 前者是 curl 传输错误
  （exit 7/28/6），后者是 HTTP 2xx/4xx/5xx。两者退出码都非零，所以报出来的是**分类文案**
  而不是状态码本身——这是「容器 up 但接口答得不对」这类故障唯一能被看见的地方。
- **探的是行为，不是存在性。** 终端路由的用户会话校验、
  `/v1/routes` 路由表非空、`/v1/terminals/<ref>/presence` 拒绝缺少身份的请求、以及
  三个「装配证据」指标（`lumo_flow_lineage_projector_enabled` /
  `lumo_scheduler_task_migrations_total` / `lumo_session_control_forced_releases_total`）。
  指标要断言的是**序列存在**而不是取值——取值为 0 也可能是装配好了但还没触发，而不存在
  只可能是这份二进制没带上这个特性。
- 默认探针要求 Edge 返回 `401 edge_identity`，直连终端服务仅携带控制面令牌时返回 `403 terminal_identity_required`。提供 `LUMO_PROBE_SESSION_TOKEN` 和 `LUMO_PROBE_SESSION_REF` 后，探针 1 会通过 Edge 查询该用户拥有的活动会话，核对会话 ID 和在线列表。默认结果不包含登录后的转发验收。

可用 `LUMO_PROBE_TOPOLOGY` / `LUMO_PROBE_TIMEOUT_SECONDS` / `LUMO_PROBE_METRIC_ATTEMPTS`
调整被测拓扑与等待。缺 `LUMO_CONTROL_PLANE_TOKEN` 时以退出码 64 点名缺失变量。

所有探针都带 `curl --noproxy '*'`：开发机上常设 `HTTP_PROXY=http://127.0.0.1:...`，
走代理访问 `127.0.0.1` 会被代理回一个 502，症状与「上游不可达」完全一样。

### Cluster 验收链路

`smoke-cluster.sh` 只证明「容器起来了、健康端点通了」。**多节点恢复与接管**要靠
`acceptance-cluster.sh`：它在真实依赖上串联 smoke、Scheduler 租约接管、Session
resume/fencing、RocketMQ 传输、控制面集成与 dsh-plugins 的活库用例。

```sh
set -a; . platform/deploy/acceptance.env; set +a
./platform/deploy/acceptance-cluster.sh
```

必填变量的完整清单、取值来源与注意事项见
[`acceptance.env.example`](./acceptance.env.example)。两条最容易踩的：

- **它拒绝空值**。缺任何一个 `LUMO_TEST_*` 都会立刻失败并点名该变量，而不是降级跑一半。
- **它拒绝「零证据通过」**。每一步都断言真的执行了活体用例：`it.skip` /
  `describe.skipIf` / `t.Skip` 会让退出码保持 0，所以「脚本绿了」不足以证明有证据。
  实际执行计数为 0、任何测试 skip、缺包或执行未完成均失败；Go 的 `[no test files]`
  只允许作为明确的无测试文件包记录，不能计作通过用例。

⚠️ 仓库自带的 cluster 拓扑**不发布任何基础设施端口**（只有 prometheus、dsh-web 与
15 个控制面监听端口暴露到宿主机；多个监听端口可能属于同一个 bundle 容器）。要对着 compose 跑验收，用仓库自带的验收覆盖文件把
需要的端口暴露出来——它只给已有服务加 `ports:`，不新增服务，所以 preflight / smoke
的服务集检查不受影响：

```sh
LUMO_CLUSTER_TOPOLOGY=full \
LUMO_COMPOSE_EXTRA_FILES=platform/deploy/compose.cluster.acceptance.yml \
  ./platform/deploy/up.sh cluster -d --build
```

`LUMO_COMPOSE_EXTRA_FILES` 接受冒号分隔的多个文件，追加在 `compose.<shape>.yml` 之后。
standalone 拓扑本身就发布这些端口，本地验证不需要覆盖文件。

原生 `docker compose` 本身无法运行宿主机的前置脚本；若直接运行它，仍须自行确保
`deepseek-harness/` 已存在。

集群启动后，Compose 会启动官方 DSH Web shell，并在同一 AppFrame 内挂载 Lumo 应用/运营插件。Compose 中的 DSH 节点默认
直接从当前工作区的 `deepseek-harness/` 源码构建；也可通过 `LUMO_DSH_IMAGE` 指向
已经发布的等价镜像。使用现成镜像时先核对来源、摘要和版本，避免用 `--build` 覆盖已准备好的同名镜像。

本地开发保持默认 compact 启动，bundle 镜像由同一 DSH Dockerfile 的 `cluster-bundle` target 构建。

Web profile 首次启动会自动安装固定版本的数据分析插件，以及所有本地 Lumo 插件包。
登录不再依赖第三方认证包：本地 `@lumo/user-auth` 连接 Governance 的
`governance_users` 用户源，密码摘要、一次性交互式验证码和会话都保存在 PostgreSQL。
Standalone/Cluster Compose 默认引导以下本地账号：

- 用户名：`admin`
- 初始密码：`lumo-admin-123`

启动前应通过 `LUMO_AUTH_BOOTSTRAP_USERNAME` 和 `LUMO_AUTH_BOOTSTRAP_PASSWORD` 覆盖默认值。
引导逻辑只在账号尚无凭据时写入密码，不会在容器重启时重置现有密码。登录页始终要求
3×3 点选九宫格验证码（按提示顺序点击数字），验证码只可使用一次。登录后可在“用户中心”修改密码，修改会撤销该用户
的全部现有会话。

打开 `http://127.0.0.1:4173/auth/login` 使用上述治理用户登录并验证原生 DSH 会话、模型、工具与插件交互；新建
会话后选择“数据模式”即可打开数据分析工作台。打开
`http://127.0.0.1:4173/lumo/ops` 直接进入 Lumo 运营面。Lumo API 上游地址和身份由
环境变量注入，不写死在前端；面板会读取 leader、真实 Nacos 节点、项目/流程/连接器清单，
并展示已挂载的知识库、项目、计量、连接器等插件。插件通过包名装入 profile，设置页不再
显示容器绝对路径。

OpenDesign、Archify、图像风格库、PPT Master 与 Ruflo 编排适配器会装入所有 DSH profile。
OpenDesign 提供 artifact-first 的设计/原型工作流；Archify 提供可校验 JSON IR 的架构图和
任务调度视图；图像风格库与 PPT Master 提供创作 Skill；Ruflo 只负责单次 Lumo TaskRun
内部的子智能体拓扑。Lumo 仍是任务、权限、放置、取消、审计、报告和复核的唯一事实源。
固定 Skill 位于 `/workspace/platform/upstream/skills`，来源和提交哈希见
`platform/upstream/skill-sources.json`。这些适配器不会运行 `ruflo init`、修改仓库级指令文件，
也不会在服务启动时下载上游代码。

Edge 默认用直连地址限流和转发。经过反向代理时可将 `LUMO_TRUSTED_PROXIES` 设置为逗号分隔的代理 CIDR。网关从右向左核对转发链，遇到首个非代理地址即停止，格式错误时使用直连地址。

### 终端订阅、重连与在线心跳

通过 Edge 提交用户会话，网关按 `session_owners` 的活动状态、用户和租户校验事件流与在线列表。连接 `GET /v1/terminals/{session}` 并完成 WebSocket 升级后，终端先发送能力声明。
在 `capability_negotiated` 响应中读取 `presence_heartbeat_ms`。默认在线有效期 30 秒，建议心跳间隔 10 秒。
空闲的浏览器客户端可定期发送 `{"action":"heartbeat"}`。网关回复 `heartbeat_ack`，其中
`presence_active` 表示当前连接是否仍持有这条在线记录。使用原生 WebSocket Ping 的客户端也可以续期。
多个网关共用 PostgreSQL 在线列表，同一会话中相同 `terminal_id` 以最后注册的连接为准。过期或被替换的连接必须重新登记。分片消息的累计大小受 `LUMO_WS_MAX_FRAME` 限制，默认 1 MiB。

`claim_control` 携带协商响应中的一次性 `control_challenge`、`terminal_id`、Unix 秒 `issued_at` 及原有身份和签名字段。每次尝试后使用 `control_claim_result` 返回的新挑战值，重连后重新协商。签名方按 `policy.Sign` 的 v2 JSON 数组顺序计算 HMAC-SHA256。签发时间最多早于网关 60 秒或晚 5 秒。声明人必须是该连接的会话所有者，角色须来自可信身份，OPA 仍须允许操作。

客户端在处理完每条 `session_event` 后，按会话保存外层 `cursor` 字符串，重连时原样传入 `?cursor=`。
`cursor` 是 `event.seq` 的精确十进制表示，浏览器可用它保存完整的 64 位序号。首次连接省略游标将包含序号 0，显式 `cursor=0` 只补发序号大于 0 的历史。
生产网关从 PostgreSQL 按每页 256 条补发历史，直至订阅建立时已落盘的最大序号。
超过 50,000 条的积压也能使用原游标恢复。回放期间可继续发心跳，新追加的事件在回放结束后按序推送。
滚动重启时，网关停止接受新升级并关闭当前连接；排空期间发起的握手可能收到 HTTP 503。
客户端应延迟重试，始终使用最后处理成功的游标。网关为 WebSocket 和普通 HTTP 的排空共预留 5 秒。

## 故障注入（完整 Cluster 拓扑）

以下命令会中断服务。仅在已启动的隔离 full 测试栈，使用[同一组 Compose 参数](#查看状态和停机)逐个场景执行。每次先用 `start` 恢复已停止的容器，或用 `unpause` 恢复已暂停的容器，重新检查健康状态后再进行下一项。

```bash
compose=("${lumo_compose[@]}")
"${compose[@]}" stop cluster-a-dsh-1 # R2: 任务重投 + resume 幂等
"${compose[@]}" stop scheduler-0      # N1: 备节点接管
"${compose[@]}" pause cluster-b-dsh-0 # §7.4: 两段式健康降级
"${compose[@]}" stop collaborator-0   # §5.4.7.4: CRDT 归属转移
# 网络分区用 toxiproxy/tc 注入（R1: SeamProxy 熔断 + 背压）
```

Compact 模式需要整体重启时可以停止 `cluster-a-bundle` 或 `cluster-b-bundle`；要验证某个进程单独
失效时切换到完整拓扑，因为 bundle 内进程共享容器生命周期。

## RocketMQ 启动与排障

NameServer、Broker 和 Proxy 在同一个 `rocketmq` 容器内启动，共享本地 NameServer 地址与
持久化卷。健康检查确认 9876、10911 和 8081 TCP 监听就绪；不使用 `clusterList`，避免把
Broker 注册反过来作为 NameServer 健康条件。入口会以 root 修正 `/home/rocketmq/store` 卷属主后
再降权运行，因此不需要手工 `chown`。

RocketMQ 异常退出可能留下空文件或截断的 JSON 元数据，例如 `consumerOffset.json`、
`timermetrics` 及其 `.bak`；其表象是启动日志先报 JSON EOF，随后在关机路径出现
`ScheduleMessageService.configFilePath` NPE。入口脚本会检查已知 ConfigManager 元数据的
JSON 对象边界，优先从完整备份恢复；主备都损坏时将原文件移动到卷内 `config/recovery/`
后重建，不删除 commitlog、consumequeue 或 topic 消息。偏移重建可能触发历史重放，计量
台账通过 `event_key` 幂等约束去重。

如果只需重建消息链路，使用包装脚本：

```sh
./platform/deploy/up.sh cluster -d --build --force-recreate \
  rocketmq api-bundle
```

若仍失败，用[启动时的 Compose 参数](#查看状态和停机)读取 NameServer 和 Broker 的健康检查输出与日志。

```bash
docker inspect --format '{{json .State.Health}}' "$("${lumo_compose[@]}" ps -aq rocketmq)"
"${lumo_compose[@]}" logs --tail=150 rocketmq
```

**topic 命名注意**：RocketMQ 合法字符集 `^[%|a-zA-Z0-9_-]+$`，点号非法；本项目的
usage topic 统一为 `usage-events-<cost_type>`。

## OPA（策略引擎）启动与排障

`compose.cluster.yml` 里的 OPA 必须显式绑到 `0.0.0.0`：

```yaml
    command: ["run", "--server", "--addr=0.0.0.0:8181", "/policies"]
```

**OPA 默认只监听容器内的 loopback**（`run --server` 的启动日志写着 `"addrs":["localhost:8181"]`），
而 compose 网络里兄弟容器解析到的是**容器 IP**、不是 `lo`——于是 `http://opa:8181` 一律连接失败，
宿主机侧的 `18181:8181` 端口发布也到不了。2026-09-16 实测：同一条 command 在自定义网络上做
容器间 `curl /health`，默认绑定 → `000`，加 `--addr` → `200`。

这件事的症状很有欺骗性，因为它**长得像权限问题**：三个消费方全部 fail-closed——
connector-gateway（`LUMO_OPA_ADDR`）的外部调用全拒、terminal-gateway 的 presence 全拒、
session-control 的每条控制指令都返回 `policy_unavailable`。fail-closed 是设计，所以「引擎连不上」
与「引擎说不」在别的服务里几乎同形；session-control 把两者分成了不同的 code。

排查顺序：① 用[启动时的 Compose 参数](#查看状态和停机)执行 `"${lumo_compose[@]}" logs --tail=100 opa`，看 `addrs` 是不是 `localhost:8181`；② 在另一
容器里 `curl http://opa:8181/health`（不是从宿主机）；③ 看消费方日志里的「策略引擎不可用」
是连接错误还是决策缺失。

镜像是**钉死的**（`openpolicyagent/opa:1.3.0`）而不是 `latest`：策略文件的语义跟着 OPA 主版本走
（本仓库 rego 用 1.x 的 `if` 规则体语法），而 `session-control.rego` 是用 1.3.0 逐条验过的——
浮动 tag 会让「验过的策略」与「在跑的引擎」不再对应同一件事。

## 一键备份与迁移

**版本升级**用 [`migrate.sh`](./migrate.sh) 更新数据库结构，先看[升级前检查和回滚顺序](../../docs/release-rollback.md)。
**迁移整套部署**用本节的备份和替换恢复工具。两类操作影响范围不同。

备份前核实 Docker 上下文、`COMPOSE_PROJECT_NAME` 和源形态。安装 `zstd`、`shasum`、`tar` 和 `awk`。
`backup.sh` 与 `restore.sh` 不会把 `LUMO_ENV_FILE` 作为 `--env-file` 传给 Compose，也不自动应用
`LUMO_COMPOSE_EXTRA_FILES`。请通过受控环境加载部署变量，尤其是 `LUMO_CONTROL_PLANE_TOKEN`、
`LUMO_POSTGRES_USER` 和 `LUMO_POSTGRES_DB`。这两个脚本只区分集群 full 和 compact，
single 环境不能直接照抄下面的集群恢复命令。

备份会停止目标项目中除 PostgreSQL 外的所有运行容器。导出完成或异常退出后，脚本会尝试重启原先运行的容器，请再次检查状态。输出目录权限为 `700`，清单为
`backup-manifest.jsonl.zst`，每个 payload 同时记录在 `SHA256SUMS` 中；恢复前会验证 zstd
完整性、清单格式、文件摘要和 tar 路径安全性。

以下示例备份常规单例部署，目标目录必须尚不存在。集群请将两处 `standalone` 改成 `cluster` 并导出实际的 `LUMO_CLUSTER_TOPOLOGY`。

> **2.0.1 已知限制**　备份清单会记录 `runtime-images.txt`，当前 `verify-backup` 不接受该文件名。遇到拒绝时暂停升级和替换恢复，保留完整备份与错误信息，待校验器兼容后重新验证。不得删除文件或改写清单。见[升级前检查](../../docs/release-rollback.md#升级前)。

```sh
export COMPOSE_PROJECT_NAME=lumo-platform
backup_dir="/secure/backups/lumo-$(date -u +%Y%m%dT%H%M%SZ)"
./platform/deploy/backup.sh standalone "$backup_dir" &&
  (cd "$backup_dir" && zstd -tq backup-manifest.jsonl.zst && shasum -a 256 -c SHA256SUMS) &&
  node platform/tools/release-rollback.mjs verify-backup "$backup_dir" standalone
```

覆盖范围包括 PostgreSQL 逻辑数据、MinIO、Nacos、RocketMQ、存在的 Milvus 数据、Registry 对象、Provisioner 安装目录和各服务的会话日志暂存区。Redis 热态可以重建。另行备份每个 DSH home、工作目录、宿主配置、信任根、凭据、数据库角色和授权。备份含敏感业务数据，按密钥材料同等级保管。

**替换恢复会覆盖目标数据。** 先在独立 Docker 环境准备与备份匹配的代码、镜像、凭据和空白目标。核对目标项目名、端口、组件和卷后，才可在该环境恢复。示例假设 `backup_dir` 已指向复制并校验过的单例备份。

```sh
COMPOSE_PROJECT_NAME=lumo-restore-test \
  ./platform/deploy/restore.sh standalone "${backup_dir:?}" --replace
```

恢复后使用相同项目名执行冒烟检查，并核对项目权限、历史会话和附件内容。跨形态迁移前先比对备份清单与目标服务。
例如 `dsh-node-spool.tar.zst` 需要目标有 `dsh-node`，集群使用 `dsh-web`，缺少对应服务时恢复脚本会拒绝。不要通过删除备份文件来跳过检查。
`migrate-deployment.sh` 会调用备份和替换恢复，且目标项目固定为 `lumo-platform`。源项目名不同的情况下还会先移除源容器。仅在隔离演练验证通过并确认替换范围后使用。

统一 Compose 项目名后，新部署共用 `lumo-platform_*` 卷。旧版 `lumo-platform-cluster_*`、
`lumo-platform-standalone_*` 命名卷不会自动改名或挂载；旧 Cluster 的 PostgreSQL、MinIO、
Nacos 等数据还可能留在容器可写层。已有部署请先通过 `migrate-deployment.sh` 导出并恢复到
统一项目，再执行新拓扑启动；不要直接对旧容器运行 `up --force-recreate`。Cluster 备份若包含
Milvus，不能恢复到默认未启用 Milvus 的 Standalone，脚本会明确拒绝而不是静默丢数。

## 生产 Helm 与迁移

制品发布先把 JSONL+zstd Bundle 上传到 `POST /v1/blobs`，再把返回 digest 写入签名
manifest 的 `payload_digest`。Registry 只接受结构和 entry digest 均通过校验的 Bundle，
发布 manifest 时还会校验 Bundle header 的 name/version 与 manifest 一致。
`artifact-publisher` 会在联网前重做这些校验，随后按固定顺序上传 Bundle 和原始签名
manifest；它支持 ed25519 PKCS#8 PEM、32 字节 seed、64 字节私钥，或 CI 预先生成的
64 字节签名。发布前通过受控环境注入 `LUMO_CONTROL_PLANE_TOKEN`，将示例地址换成已核验的 Registry 地址。

```sh
: "${LUMO_CONTROL_PLANE_TOKEN:?}"
export LUMO_CONTROL_PLANE_TOKEN
go -C platform/control-plane/registry run ./cmd/artifact-publisher \
  -registry https://registry.example.com \
  -manifest ./artifact.manifest.json \
  -bundle ./artifact.jsonl.zst \
  -private-key /run/secrets/publisher-ed25519.pem
```

签名覆盖 manifest 文件的原始字节，CLI 不会重排 JSON；Registry 重定向被禁用，避免
Bearer 令牌或发布内容被转发到其他地址。使用外部签名服务时改传
`-signature ./artifact.manifest.sig`。

制品节点的持续收敛器可在 Standalone 以 profile 启用；它从 Registry 拉取签名计划，
按 digest 校验 manifest 与 Bundle，原子物化 payload，并生成 DSH 使用的
`skills/` 与 `skill-snapshot.json`。DSH 与 Provisioner 共享命名卷，设置制品名后 DSH
启动会等待快照出现，超时则失败关闭。沿用[服务器单例的 Compose 参数](#查看状态和停机)，将制品名和版本替换为已核验的目标。

```bash
export PROVISIONER_ARTIFACT_NAME=my-skill
export PROVISIONER_ARTIFACT_VERSION=1.2.3
"${lumo_compose[@]}" --profile provisioner up -d --build provisioner artifact-runtime dsh-node
```

也可以把版本选择交给 Registry 的 `stable` 通道：管理员先在 Lumo 插件市场将某个
已发布制品设为 Stable 期望版本，再配置 `PROVISIONER_ARTIFACT_NAME` 与
`PROVISIONER_ROLLOUT_CHANNEL=stable`（不设置 `PROVISIONER_ARTIFACT_VERSION`）。每个
周期会读取目标版本并重新从签名字节生成计划；当前只支持 `percent=100` 的全量收敛。

Cluster 使用相同的 `provisioner` profile。沿用集群的 Compose 参数，在已有拓扑 profile 之外显式追加 `--profile provisioner`，先用 `config --services` 确认同时包含 `provisioner`、`artifact-runtime` 和所选执行节点。持续检查周期由
`PROVISIONER_INTERVAL` 配置，默认 `30s`；DSH 默认等待 `120s`，可通过
`LUMO_SKILL_SNAPSHOT_WAIT_MS` 覆盖。

### 受控 Component 本地运行时

`Component` manifest 可选地声明一个已签名的 `runtime`。当前只支持本地 `process`：
入口必须是同一份已验签 payload 内的安全相对路径，参数为固定字符串数组；不允许 shell、
环境变量、挂载、Docker 或 Kubernetes 规格。只有 Provisioner 重新校验 manifest digest、
payload digest 和所有 payload 文件后，`artifact-runtime` 才会授予入口可执行权限并启动它。

启用 `provisioner` profile 会一并启动不发布网络端口的 `artifact-runtime` 控制器。控制器
只绑定共享卷中的 mode `0600` Unix socket，且不会自动运行任何制品。使用容器内客户端显式
操作。以下命令沿用上文服务器单例的参数。

```bash
"${lumo_compose[@]}" --profile provisioner exec artifact-runtime \
  artifact-runtime start --socket /var/lib/lumo/artifacts/artifact-runtime.sock \
  --name my-component --version 1.2.3
"${lumo_compose[@]}" --profile provisioner exec artifact-runtime \
  artifact-runtime health --socket /var/lib/lumo/artifacts/artifact-runtime.sock \
  --name my-component --version 1.2.3
"${lumo_compose[@]}" --profile provisioner exec artifact-runtime \
  artifact-runtime logs --socket /var/lib/lumo/artifacts/artifact-runtime.sock \
  --name my-component --version 1.2.3
```

`stop` 会优雅终止后在超时后强制结束；`uninstall` 只允许卸载当前安装闭包的根制品。持续
Provisioner 仍以 Registry 的期望状态为真相源，因此若未清除或替换该目标，下一次 reconcile
会重新安装；控制器会明确返回这一提示。Helm 需要同时设置
`provisioner.enabled=true` 与 `provisioner.runtime.enabled=true`；操作时通过同 Pod 的
`artifact-runtime` 容器执行上述客户端命令，不开放 Service。

`helm/lumo-platform` 提供十二个控制面服务的 Deployment、Service、健康探针以及
PG/Nacos/OPA/Vault 配置绑定；设置 `dshNode.enabled=true` 后会部署可水平扩展的
DSH 承载节点池和 HPA，设置 `dshWeb.enabled=true` 后会部署原生 DSH Web + Lumo
运营面入口。每个 Pod 用自身名称作为 Nacos 节点 ID，Scheduler 会按实时
节点目录和容量接收任意数量的子代理任务，不把并发数固定成两个：

```sh
helm upgrade --install lumo platform/deploy/helm/lumo-platform -n lumo --create-namespace
```

同时设置 `provisioner.enabled=true`、`provisioner.artifactName` 以及
`provisioner.artifactVersion` 或 `provisioner.rolloutChannel` 时，每个 DSH Pod 会先通过 init container 完成首次安装，
再由 sidecar 持续校验；主容器只读挂载 Pod 内共享卷，不会读取未验证的远端内容。

`platform/console` 的旧静态直连页面已退役，只显示迁移入口；不要再把控制面 CORS、
Bearer 令牌或身份头暴露给它。运营能力统一从原生 DSH Web 的 `/lumo/ops` 进入。

扩容策略由 `dshNode.replicas`、`dshNode.hpa.minReplicas/maxReplicas` 和节点
`capacity` 控制；必须提供 `dshNode.image` 与 `dshNode.hostTokenSecret`。HPA 需要
集群已安装 metrics-server。若需要按排队任务数扩容，可在同一 HPA 接入 Prometheus
Adapter，业务侧仍只依赖 Nacos 节点发现，不改路由契约。

### Helm 的 Secret 契约

基础 chart 默认 `secrets.create: false`，请按所启用的服务准备 Secret。以下是常用引用，生产还需准备数据库、对象存储等依赖的凭据。

| Secret（值名） | key | 消费方 | 内容 |
| --- | --- | --- | --- |
| `controlPlaneAuth.tokenSecret` | `controlPlaneAuth.tokenKey` | 每个启用的控制面服务 → `LUMO_CONTROL_PLANE_TOKEN` | 随机 bearer，必填 |
| `dshNode.hostTokenSecret` | `dshNode.hostTokenKey` | dsh-node、dsh-web → `LUMO_SUBAGENT_HOST_TOKEN` | 随机 bearer，启用 dshNode/dshWeb 时必填 |
| `registry.trustSecret` | **`registry-trust.json`** | registry 只读卷 → `/etc/lumo/trust/registry-trust.json` | `{"publishers":[{"id","public_key","max_scopes"}]}`，**key 名不能推断，写错只会挂出一个空目录** |
| `terminalGateway.signingSecret` | `terminalGateway.signingKey` | terminal-gateway → `LUMO_TERMINAL_SIGNING_SECRET` | 终端操作签名密钥 |
| `vault.tokenSecret` | `vault.tokenKey` | `LUMO_VAULT_TOKEN`（`optional: true`） | 必须匹配真实 Vault；把名字设为空则整条 env 省略 |

另外三处在对应能力打开时才需要：`governance.authSecret`（`envFrom`，装 `LUMO_AUTH_*`）、
`deviceGateway.tlsSecret` / `issuerSecret`（服务器证书与设备 CA）、
`dshWeb.identityAssertion.secretName`（认证代理签名用的 HMAC）。

本地/预发集群可以 `--set secrets.create=true` 让 chart 按需生成随机 bearer、终端签名密钥、Web 身份断言密钥和
**占位信任根**（`{"publishers":[]}`：registry 起得来，但任何制品校验都 fail-closed）。
`lumo-vault-token` 与真实信任根**永远不会被生成**——前者必须匹配一个 chart 并不部署的
Vault，后者是一组发布者公钥而非凭据。生成走 `lookup` 复用集群里已有的值，所以普通
`helm upgrade` 不会轮换 token；`helm.sh/resource-policy: keep` 保证卸载不删凭据。

**不要把 values 当成 token 的入口**：chart 只接受 Secret 名，不接受明文值。
`helm get values` 与 release Secret 都可读，从 values 进来的 token 在进入的那一刻就已经泄露。

### 集群形态：`values.cluster.yaml`

`values.yaml` 是基线（引用上面的 Secret，所有可选能力关闭）；`values.cluster.yaml` 是把它
变成**集群形态**的覆盖层，与 `compose.cluster.yml` 描述同一个系统：

```sh
helm upgrade --install lumo platform/deploy/helm/lumo-platform -n lumo --create-namespace \
  -f platform/deploy/helm/lumo-platform/values.cluster.yaml
```

它开启 `dshNode` / `dshWeb` / `secrets.create`，并让 scheduler 与 collaborator 各跑两个副本
（集群的租约/热备路径只有在两个 scheduler 下才存在）。其余开关保持关闭且逐条写明所缺的
外部事实：`connectorOAuth`（需已注册的 OAuth 应用）、`deviceGateway`（需精确公网 HTTPS origin
与设备 CA）、`serviceMesh.istio`（需 mesh 的 trustDomain，chart 明确拒绝猜）、
`productionControls`（需合规引用与留存/成本数值）、`provisioner`（需已发布制品）。

一个 release 对应一个节点池。第二个集群使用另一个 release 复用已有的共享凭据，避免同时管理同名 Secret。

```sh
helm upgrade --install lumo-b platform/deploy/helm/lumo-platform -n lumo \
  -f platform/deploy/helm/lumo-platform/values.cluster.yaml \
  --set nameOverride=lumo-platform-b --set dshNode.clusterId=cluster-b --set secrets.create=false
```

### Helm 渲染门禁

```sh
./platform/deploy/helm-verify.sh
```

纯 helm、不需要集群与 Docker daemon，秒级。它断言两个 profile 都能渲染且过 `helm lint`；
每个被引用的 Secret 要么被渲染、要么在显式写死的运维自备清单里；没有 Secret 引用渲染成空名；
集群 profile 的 Secret 集合、scheduler 副本数与 `LUMO_INSTANCE` 绑定（现 **12** 个服务）符合预期。

三处 2026-09-16 补的检查：

- **chart 覆盖度**：**遍历仓库树**取 `platform/control-plane/*/Dockerfile` 得到的控制面模块全集
  （12）必须等于 chart 的 `services` 键集（12）——**没有豁免名单**。上面那些写死的期望值只防
  「值漂移」，防不住**集合缺员**：某个服务根本没进 chart 时，期望值从来没为它提高过，
  检查照样绿。这条就是为此存在的（它当场报出了 `edge-gateway` / `terminal-gateway`，
  二者当天补进 chart，豁免名单随之删除）。
- **路由表由 chart 派生**：`templates/edge-routes.yaml` 渲染出的每条路由，其上游主机与端口
  必须等于**同一次渲染**出的那个 Service 的名字与端口；路由覆盖的前缀集合**写死**比对。
  抄一份表在这里错两次：白名单要求与 `url.Host` 精确相等（写死名字在第二个 release 下全数失效），
  写死端口在有人改 `services.*.port` 后静默指向旧端口（加载与启动都成功，第一次匹配的请求 502）。
- **入口层的暴露是 per-service 的**：全局 `service.type` 保持 ClusterIP，需要对外时只覆盖那一个
  （反例断言「恰好只有一个 Service 变了类型」）。

反向用例现在共 **7 条**：四条原有的 `render_rejected`（缺 Secret 的四种形态）+ 三条
`render_rejected_saying`（指向已停用服务的路由 / 服务开着但路由表为空 / 路由条目不是 map）——
后者断言的是**报出预期的那一句**，因为「非零退出」也可能是被另一个检查拦下的。
另有 3 条非拒绝型反例自证：把一个模块从 chart 删掉必须被点名、改 `services.flows.port`
必须让路由上游跟着走、per-service 类型覆盖必须**只**影响那一个服务。只检查「好的渲染能过」的
门禁，在守卫被删掉之后照样全绿，所以反向用例不是可选项。

生产发布前按[升级顺序](../../docs/release-rollback.md#服务器升级顺序)执行版本化迁移。

Local-lite 仍保留服务自带的幂等建表；生产环境用 `lumo_schema_migrations` 记录迁移
状态。Prometheus 抓取配置分别在 `prometheus.yml`（cluster full）、
`prometheus-cluster-compact.yml`（cluster compact，不含不存在的 `scheduler-1` /
`collaborator-1`）和 `prometheus-standalone.yml`（standalone），告警规则在 `prometheus-alerts.yml`。
除 single 外的默认拓扑都会启动 Prometheus（端口可由 `LUMO_PROMETHEUS_PORT` 覆盖），服务需暴露
`/metrics` 后启用对应告警。

### 入口网关 CORS 接线门禁

```sh
./platform/deploy/edge-cors-verify.sh
```

纯静态 + `helm template`，不需要集群与 Docker daemon。它守的是 `edge-gateway` 上那**两层语义
不同的 CORS**：`gate.CORS`（边缘自己的白名单，按**请求的 Origin** 裁决）与 observability
中间件（按**配置的来源**把 ACAO 写死）。两层各自都对，错法只在**跨文件对照**上，而且
**症状是「能用」**：

> 2026-09-16 实测：`compose.cluster.yml` 与 `compose.standalone.yml` 给 edge-gateway 设的
> 正是中间件读的那个变量（`LUMO_CORS_ORIGIN`），于是**边缘白名单一直是空的、边缘层根本
> 没在管事**——中间件那一层替它把 preflight 答了。curl、浏览器手测、面板全都正常，没有任何
> 静态检查能看出来。这正是 `cluster-registry-verify.sh` 那次「判定开着却没人自报」的同一个
> 病：配置看起来对、语义是错的。

判据的两个变量名（边缘白名单、中间件来源）**从 Go 源码推导**，不是写死的字符串：
`*/cmd/*/main.go` 里含 `"cors-origins"` 的那行上的 `envOr(...)`、以及 `observability/metrics.go`
里写 `Access-Control-Allow-Origin` 的那处往上最近的 `os.Getenv(...)`。推导不出来时**报错**
（`cors-rule-not-derived`）而不是放行——「没有规则要查」与「规则全都通过」在退出码上一样。

覆盖是**遍历**而不是点名：所有 `compose*.yml` 都过一遍（定义了网关的必须满足接线规则，
没定义的必须打印「未做网关检查」——沉默的通过与核对过的通过不是一回事），Helm 面同时看
基础 profile 与配了来源的 profile。两个形态差异是刻意的：

- **compose 的 dev 拓扑**显式钉了开发来源，所以白名单必须非空；
- **Helm 基础 profile** 默认 `console.corsOrigin: ""`，渲染出的白名单是空串——那是
  「没配来源 = 不放行任何跨域」的 **fail-closed 默认，不是缺陷**（因此这一条断言的不是
  退出码，而是它把「允许为空」的理由说出来了）；一旦部署里确实配了来源，空白名单就是
  接线断了。Helm 面还多一条 `envFrom` 规则：共享 ConfigMap 会把中间件那个变量注入**每个**
  服务，容器必须用空值覆盖它——判据是「ConfigMap 非空 **且** 容器没覆盖成空」，单看容器
  会漏掉「覆盖被删掉」，单看 ConfigMap 会把正确的覆盖判成违规。

反向用例共 **15 条**，每条都断言检查器报出的是**预期的那一条**：白名单变量被换回中间件
读的名字（就是上面那个真实缺陷形态）、被清空、被整行删掉、网关被改名/被顶出 `services:`
段、Helm 侧容器把中间件那层又打开、Helm 侧空值覆盖被整块删掉、模板丢了来源回退（渲染后
才判得出来）、以及把**代码侧**三个锚点分别改掉（旗标改名 → 必须报 `cors-rule-not-derived`；
白名单变量改名 → 报出的必须是**新名字**，那才证明判据不是写死的字符串；ACAO 头改名 →
锚点漂移必须喊，否则规则会退化成「找不到变量所以没人违规」）。另有 flow mapping 形态的
正负配对，钉住「服务写成 `svc: { image: ... }` 时 env 也必须读到」——真实拓扑里就有这个
形态，而它此前会被整条漏掉。

### 告警门禁

```sh
./platform/deploy/alerts-verify.sh
```

纯 Go、不需要集群与 Prometheus，秒级。它把 `prometheus-alerts.yml` 与 Helm 里那份
记录规则中的每个指标名、标签名拿回 Go 源码核对「真的有人写」，并检查每条告警的
`class`/`tier`/`severity` 三件套是否齐全、`tier` 与 `severity` 是否自洽、§7.4.2
点名的六类是否都有覆盖。

配了**11 条必须失败**的反例（指标名拼错、标签不存在、分组标签不存在、缺 `class`、
缺 `severity`、分级不自洽、规则级出现非法键、少一类覆盖、文件格式变了导致零条规则、
网关正负两张名单漂移、名单里的服务没人抓取）。
反例不是可选项：只检查「好的输入能过」的门禁，在它保护的那个检查被删掉之后仍然是
绿的。断言到**具体文案**而不是退出码——退出码 1 可能来自任何一个检查。

两条历史教训写在该文件的注释里，改动前值得先读：`lumo_service_up == 0` 与
`lumo_http_requests_total{status=~"5.."}` 都语法合法、Prometheus 都接受，只是永远
不可能选中任何序列。**结构性死规则不会报错，它只是不响。**

> **`task_lost` / `node_down` 在 Pg 目录（local-lite）下结构性不成立。** `scheduler_nodes`
> 只 upsert、从不删行，没有任何存活信号，所以孤儿数与健康节点数恒为 0。只有 Nacos 目录
> （实例按心跳判活，停止续报即被过滤）才产生这两类告警。对着本机形态调这两个阈值是白费。

### 脚本可移植性门禁

```sh
python3 platform/deploy/shell-portability-check.py --root .
python3 platform/deploy/shell-portability-check.py --self-test
```

抓一种**在 bash 上语法完全合法**的写法：变量展开之后紧贴全角标点（`"$name：..."`）。
它不可移植的方向很具体——bash 3.2（macOS 自带的 `/bin/bash`）会把 `name：` 当成一个变量名，
`set -u` 下报 unbound variable；而当这行落在**函数内部**时，bash 3.2 既不让脚本退出、
也不置非零状态，函数静默返回、脚本继续跑并**退 0**。

2026-09-16 实测到的后果：`compose-ports-verify.sh` / `edge-routes-verify.sh` /
`cluster-registry-verify.sh` 三个「反例自证」门禁在本机打印完正向用例的 OK 之后，**一个反例都没跑**、
连汇总行都没打，而退出码是 0——即本机假绿。CI（ubuntu 的 bash 5）不受影响，所以两边结论相反。
修法一律是写成 `${name}：`。`--self-test` 断言坏样本必报、好样本不报；CI 里两者都跑，
否则一个只扫真实文件的检查在它自己失效之后仍然是绿的。
（`edge-cors-verify.sh` 也是同一类门禁，写它时又在同一个坑里踩了一次——`ok "$name（给出：…）"`
让本机在第一个正向用例上就报 `name�: unbound variable`，所以新门禁一律先过这条检查。）

### 停滞任务收割

Scheduler 的三个开关：

| 开关 | 环境变量 | 默认 | 说明 |
|---|---|---|---|
| `-max-stall-ms` | `LUMO_MAX_STALL_MS` | `28800000`（8h） | 无条件兜底：节点从目录消失超过它即收割。**负值 = 关闭收割**（连同快速通道） |
| `-node-lost-ms` | `LUMO_NODE_LOST_MS` | `600000`（10m） | 快速通道：节点从目录消失超过它**且直连探测不通**即收割。**负值 = 关闭快速通道** |
| `-stall-reap-ms` | `LUMO_STALL_REAP_MS` | `300000`（5m） | 收割周期 |

收割把「所属节点已不在目录中、且**节点消失**超过宽限期」的活跃任务转成死信
（`state = FAILED` + `scheduler_dead_letters` 台账），这样被卡住的任务才能重新提交——
在此之前，重新提交会因为「已有活跃 attempt」而被幂等地拒掉。

三道闸门缺一不可：目录快照必须新鲜、节点必须不在目录中、节点消失的时长必须超界。

**时钟量的是「节点消失多久」，不是「任务多久没动」。** 起点取「节点最后一次出现在目录里」
（`scheduler_nodes.last_seen_at`，每轮快照刷新写入）与 attempt 最近一次写入的较晚者。
控制面的 `updated_at` 只在状态跃迁时前进，长任务与卡死任务在它眼里一样，所以不能拿它当
时钟——那样一个跑了 9 小时的任务，节点在一次快照里缺席就会被判死。节点重新出现会把时钟
归零。

「在目录中」按**存活**算，不按「可放置」算：Nacos 里健康但 `enabled=false` 的节点
（就绪检查未过，或排空刚开始）不接新放置，但仍算在目录中——它还在跑已有任务。
同一个存活集合也用于任务漂移的前置判定与 `LumoTaskLost` 的孤儿计数。

两条判死路径，差别在证据：

- **`max_stall`（8h，§7.4.2 的规定值）** 只凭「目录里没有它」这一个证据，所以等得久。
  节点与 Nacos 之间断连但仍在执行时，短于断连时长的值会把还在跑的任务判死，且节点事后
  回报的结果会被丢弃——这是它不宜调小的原因。
- **节点失联快速通道（10min）** 要两个独立证据：目录里消失够久，**并且**调度器直连节点
  控制地址的 `/healthz` 探不通（探两次）。它解决的是「节点永久消失后任务要挂满 8 小时、
  期间既没有结果也无法重试」。节点只是与 Nacos 断连、自己还活着时探测是通的，不会被这条
  路径收割（日志里会有一条「节点不在目录中但直连可达」）。台账原因是 `node_lost:`，
  与 `max_stall:` 分开。

快速通道的两条启动期约束（不满足即拒绝启动）：阈值不得短于 3 × `LUMO_METRICS_MS`
（节点消失时长靠快照刷新打点量出）；集群漂移启用时必须晚于 `down + grace + 一个漂移周期`
——整个集群失联时它的节点也一起从目录消失，漂移是把任务搬走继续跑，收割是放弃它，
收割不能抢在前面。默认值下是 10min 对 7min。

快速通道有三种情况不动手、交还给 `max_stall`：节点没有目击记录（升级前的行）、
节点没有控制地址、直连探测通。探测只可能错在「把死节点当成活的」（它的地址被别的
Pod 复用），后果是退回 8 小时兜底，不会误杀。

关掉收割（`LUMO_MAX_STALL_MS=-1`）时会在启动日志里显式警告：一个静默不工作的收割循环，
会让「没有任何死信」被读成「没有卡死的任务」。关掉之后 `LumoTaskLost` 仍然会响，只是没有
自动兜底。

### 调度器放置并发与升级

放置不再全局串行。此前每个放置事务都对全局租约行取 `FOR UPDATE`，跨集群、跨 realm、落在
不同节点上的放置排成一队，吞吐 = 1 / 单个事务时长，与并发数无关。现在：

| 路径 | 准入锁（事务级咨询锁） | 还锁什么 |
|---|---|---|
| 全局 leader 的放置（`PlaceTask`） | **共享** | 该任务的单飞锁 + 任务行 + 目标节点行 |
| 集群本地租约的降级放置 | **排他** | 同上，另加租约行 |
| 取队列、排队、对账、终态清理、`CancelUnseen` | **排他** | 租约行（只为与旧版本互斥，见下） |
| 易主、过期租约重新生效（含集群本地租约） | **排他** | — |
| 续一把仍然有效的租约 | 不取 | — |

围栏的依据是一句话：**「此刻谁有权决策」的每一次变更都在排他锁内发生**，所以它一定等所有
在途的放置落定。续租不改变这件事，所以不排队——放置再忙，leader 也续得上租。
降级放置是例外：它的决策权随全局租约**到期**自动生效，不经过任何排他锁，所以由它自己取
排他档来等全局 leader 在途的那几笔，两条准入路径才不重叠。

**冻结后的接管。** PostgreSQL 将每个调度器运行期事务的单条语句和空闲等待各限制为
`LUMO_TTL_MS` 的一半（默认各 5 秒），并保留数据库已有的更短超时。进程冻结后，数据库仍能
取消阻塞语句或关闭空闲事务连接并释放锁，其他副本可在租约过期后接管。启动建表事务沿用
数据库配置的超时。

多副本启动时，建表和每条旧数据回填都先取得同一把初始化咨询锁，避免跨表回填与其他
副本的 DDL 交错发生死锁。每个阶段使用独立事务；建表提交后先释放 `ACCESS EXCLUSIVE`
表锁，再执行回填，因此扫描旧数据期间不会继续持有建表锁住的整组表。

没有采用「租约行降成 `FOR SHARE`」：PostgreSQL 的共享行锁不排在等待的排他方后面，压测里
16 并发放置就让续租和取队列 2s 超时（leader 续不上租、drain 停摆）。咨询锁的等待队列是公平的。

**压测数字**（`internal/store/admission_bench_test.go`，本机 PG 16 + 模拟 1ms 往返的转发器，
64 节点，每档 5s。11 月 16 日测量时一次放置为 11 次往返，11 月 18 日合并写入后又省去两次。这是开发机上的相对比较，不是容量承诺）：

| 并发放置 | 改前 条/秒 | 改后 条/秒 | 改前 续租最大耗时 | 改后 续租最大耗时 |
|---|---|---|---|---|
| 1 | 62 | 56 | 15ms | 9ms |
| 4 | 74 | 227 | 62ms | 6ms |
| 16 | 69 | 1049 | 392ms | 3ms |
| 64 | 58 | 4590 | 1.76s（单次期限 2s） | 4ms |
| 16，连接池 4 | 74 | 234 | 220ms | 72ms |
| 16，全落同一节点 | 70 | 81 | 385ms | 9ms |

读这张表要注意三件事：

- **受益的是并发到达的提交**（`POST /v1/placements`）。leader 的 drain 循环是顺序放置的，
  它的吞吐仍然是「1 / 单个事务时长」（表里并发 1 那一行，改前改后在噪声内）。
- **连接池是下一个上限。** pgxpool 默认 `MaxConns = max(4, CPU 数)`，续租与请求共用。
  要让并发放置真的并发，在 `LUMO_PG_DSN` 上加 `pool_max_conns=<n>`（表里「连接池 4」一行
  就是没调的结果）。调大前先核对 PG 的 `max_connections` 与副本数。
- **同一节点上的放置仍然串行**（节点行锁保容量），这是有意的。

复跑时将 `LUMO_TEST_PG_DSN` 指向**可清空的独立测试库**。这两项依赖负载或墙钟的专项测试通过
`scheduler_stress` 构建标签启用，不属于常规 `go test ./...` 的零跳过套件。多进程换主需 Unix 信号支持。

```sh
cd platform/control-plane/scheduler
go test -tags scheduler_stress ./internal/store -run '^TestAdmissionLockBench$' -v -count=1
go test -tags scheduler_stress ./internal/integration -run '^TestMultiProcessFailoverSoak$' -v -count=1
```

### Compose 与 PgBouncer 实测（2026-11-18）

正常放置先由全局 leader 处理。持有本地租约的 follower 也会转发给全局 leader，只有全局租约失效后才会
尝试按本地租约降级放置。全局租约有效但没有可用的转发地址时，调用方应按 `503` 重试。

`cluster-full` 的四个调度器容器使用 PostgreSQL 16 和 Nacos，并加载了两个合成执行节点注册。
三个 follower 并发提交 36 次，12 个任务各产生一条派发。测试租约 TTL 为 3 秒，暂停旧 leader 后
2.60 秒接管，恢复后的旧 leader 能按新任期转发。缩短集群失联和迁移阈值后，摘除 `cluster-b` 注册并
暂停心跳，在 6.22 秒内验证了向 `cluster-a` 重派。

将四个调度器的 DSN 指向 PgBouncer 1.24.0，使用 `pool_mode=transaction` 和
`max_prepared_statements=200`，仍使用 pgx 的默认协议配置。相同的转发和去重测试通过，冻结后的
接管耗时 2.52 秒。生产设置继续由部署环境提供。

`cluster-compact` 的三个调度器都可持有全局租约。使用两个由 DSH 自行注册的执行节点验证时，
三个副本都能访问 `scheduler-0:8083`、`scheduler-cluster-a:8083`、`scheduler-cluster-b:8083`。
最终镜像从空卷启动后，两个执行 bundle 均零重启。两次冻结换主耗时 3.78 秒和 2.68 秒，
跨三个任期的 26 次提交共生成 20 条派发，每个任务只有一条。

**滚动升级（新旧版本混跑）有一个已知窗口。** 旧版本只认租约行锁，不认咨询锁：

- 旧版 leader + 新版 follower：安全。新版接管要先拿排他咨询锁再改租约行，而旧版放置握着
  租约行锁，接管会等它。
- **新版 leader + 旧版 follower：有窗口。** 新版放置不再锁租约行，旧版 follower 的接管
  不会等它。触发条件是新版 leader 的租约恰好在某个放置事务**中途**过期（进程在事务里停顿
  超过一个租约 TTL，默认 10s），且旧版 follower 在该事务提交前接管——此时旧任期的这一笔
  放置会落在新任期开始之后。行锁里没有「挡住旧版的接管、又放过续租」的档位，所以无法兼容。

窗口只在混跑期间存在。要彻底避开：升级调度器时先缩到 0 再拉起新版本（期间新放置
不可用，已放置的任务不受影响），或接受上述窗口做滚动升级。全部副本升级完成后，
排他路径上保留的那把租约行锁不再有作用。

## 约定

- **同一套镜像与应用配置，只换编排清单**；禁止「本地专用镜像」或「本地专用配置项」。
- **镜像引用有两个自由度（registry 与 tag），两个都要钉**。只钉 tag 会踩「仓库整体下线」
  （2026-09-16→09-20 的 `minio/minio`：先换 tag 只撑了四天，因为整个仓库从 Docker Hub 下架）；
  只钉 registry 会踩 `latest` 漂移。**两份 compose 的同名
  服务必须同源**——否则 standalone 能起的拓扑在 cluster 里起不来，反之亦然。门禁
  `./platform/deploy/compose-images-verify.sh`（含 11 条反例/边界）。
  MinIO 默认由 `up.sh` 从官方固定源码标签构建为本地镜像；构建定义在
  `minio-source.Dockerfile` 与 `compose.minio-source.yml`，两种部署形态共用。
  首次构建需要访问 GitHub、Go 模块代理和 Docker Hub，后续使用 Docker 构建缓存。
  也可通过共享变量 `LUMO_MINIO_IMAGE` 指向组织内镜像缓存或可达的镜像仓库：
  `LUMO_MINIO_IMAGE=registry.example.com/mirror/minio:RELEASE.2025-04-22T22-12-26Z ./platform/deploy/up.sh standalone -d --build`。
  设置该变量时 `up.sh` 不加载本地构建文件；两种部署形态使用同一个变量。
- 中间件在缩微集群中一律单实例（不验证中间件自身的 HA，那是它们各自的事）。
- **计量闭集 topic 的预建在 rocketmq 入口脚本里，不在独立容器里**（2026-09-20 合并；原先是
  一次性容器 `rocketmq-topic-init`）。顺序即契约：注册断言 → 建 topic → 才 `sh mqproxy`，
  于是「8081 在监听」蕴含「topic 已就绪」，healthcheck 天然成了闸门。别把这个顺序挪掉——
  挪到 `sh mqproxy` 之后一切照常工作，只是闸门没了、竞态窗口回来（v5 producer 启动期的
  路由查询不等 `autoCreateTopicEnable`，撞上就是起不来）。门禁
  `./platform/deploy/rocketmq-entrypoint-verify.sh`（用 mqbroker / mqproxy / mqadmin 替身
  读**真实发生顺序**，并有一条把顺序倒过来的反例证明断言不是恒真）。
- **行级解析器必须把「键名后的行内注释」当一等公民**。`  postgres:   # 注释` 是合法且常见的
  写法，但 `^  ([a-z0-9-]+):\s*$` 这类正则认不出它——而后果不是「跳过该服务」，是把它**整段
  并进前一个服务**，方向 fail-open。2026-09-20 在 `compose-ports-check.py`（真端口冲突被放行，
  standalone 解析到的端口项 20→24）与 `cluster-registry-check.py`（cluster-b 缺上报方被漏掉，
  standalone 解析到的服务 14→22）各踩到一次。四处已统一成 `(?:#.*)?$`；`edge-cors-check.py`
  另有一条「看到像服务却解析不了就喊」的兜底。
- 每个 compose 的 CI 冒烟：起得来 → 跑一个 headless 任务 → 正常退出。

## 集群可靠性与生产配置（2026-11-05）

Helm 的 Pod、Service、PDB 与 mesh policy selector 现在同时使用服务名和
`app.kubernetes.io/instance`，同 namespace 中的两个 release 不会互选 Pod。
这次改变了 Deployment 的不可变 selector，旧部署不能直接原地覆盖：先停止新任务、
排空运行任务并确认持久日志/备份，再移除旧 Deployment，由新 chart 重建。
迁移窗口内应先保存 `helm get values --all`、旧 workload/Service/PVC 清单和数据库备份；
对照新 release 的 instance label 确认 Service 路由后再恢复入口。不要使用 `helm upgrade
--force` 或删除整个 namespace 来绕过 selector 不可变限制。
Cluster overlay 将 DSH node 和 Web 改为 StatefulSet，每个稳定 Pod 独享一块
`session-spool` PVC；基础 values 继续使用 Deployment，开启持久 spool 时必须选择
StatefulSet。Deployment → StatefulSet 不是滚动升级：旧 Deployment 必须先缩至 0 并确认
进程退出，才可启动新 StatefulSet。新 `volumeClaimTemplates` 会创建按 ordinal 命名的
PVC，不会自动迁移旧 emptyDir、共享卷或手工 PVC 的数据；旧 spool 必须先提交到 PG，
或按原 node ID 显式恢复到目标卷。缩容保留 PVC，扩容复用原身份的卷；更改 release 名、
StatefulSet 名、存储类或 claim 模板需单独的存储迁移方案。回滚时先排空并停止 StatefulSet，
保留所有 PVC，再验证旧版本兼容数据库迁移后启动旧 Deployment；不能让两种 workload
同时认领同一身份。不要删除 PVC，也不要把一块 spool 同时挂到两个不同 node ID。
跨节点恢复依赖共享 PostgreSQL 日志；PVC 保存数据库暂时不可用时尚未提交的尾部。
容器或节点永久丢失时的恢复范围取决于存储后端，卷存在不等于跨可用区复制或 RPO 0。

Compose 的各 DSH 进程也已有独立命名卷；compact 同容器内的 agent/worker 使用不同
node ID 子目录。备份/恢复会携带这些 spool；含节点 spool 的备份不允许静默恢复到缺少
相应节点的拓扑。迁移到不同身份/拓扑前应先将 spool 全部提交，不能把它随意归给新节点。
完整拓扑的 api-bundle 只运行 API 服务，Scheduler/Collaborator 为独立容器；compact
仍合并进程以便开发，不能据此证明独立故障域的 HA。共享镜像各保留一个构建入口：
`api-bundle`、`dsh-web`、`provisioner`、`cluster-a-bundle`，其余副本复用镜像，避免
BuildKit 对同 tag 的并发导出冲突。单独启动副本前应先构建对应入口，或提供发布镜像。
TEI 官方 CPU 镜像只提供 amd64，`LUMO_TEI_PLATFORM` 默认 `linux/amd64`；ARM 主机
依赖 Docker 模拟器，性能与原生 amd64 集群分别验收，不据此推断生产吞吐。
TEI 与 rerank 通过实际 `/health` 检查模型加载完成；首次模型下载可能很久，nightly 的
`LUMO_SMOKE_TIMEOUT_SECONDS=1200` 为它留出 20 分钟。只有进程 running 不算模型就绪。
Nightly 使用真实 `BAAI/bge-small-en-v1.5`（384 维）和
`cross-encoder/ms-marco-MiniLM-L-6-v2`，使普通 CI runner 能容纳完整故障域；通过
`LUMO_EMBEDDING_MODEL`、`LUMO_EMBEDDING_DIMENSION`、`LUMO_RERANK_MODEL` 配置。
CI 将 `LUMO_TEI_MAX_BATCH_TOKENS=512`、`LUMO_TEI_MAX_BATCH_REQUESTS=1`、
`LUMO_TEI_MAX_CONCURRENT_REQUESTS=4`，并将 `LUMO_TEI_TOKENIZATION_WORKERS` 和
`LUMO_TEI_CPU_THREADS` 设为 1，限制模型预热和并发内存。默认批次仍为 16384 tokens，
生产额度需要按模型长度和实测内存调优；`running` 后反复出现 exit 137/OOM 不算验收成功。
集群默认大模型不变；这套验收证明运行时正确性，不证明默认 BGE 的资源容量和吞吐。

共享 Compose 的单机 Nacos 使用 `NACOS_SERVER_IP=127.0.0.1` 固定内部 Raft 身份，
避免容器重建换 IP 后，持久 peer 仍指向旧地址而只读查询正常、元数据写入报无 leader。
已有卷不能仅改环境变量视作迁移完成：应停止写入并先备份，按 Nacos 恢复流程迁移原
Raft peer，确认实例元数据更新成功后再恢复服务；不要删除生产 Raft 数据绕过恢复。
本次隔离验收卷将旧 Raft 目录另名保留后重建元数据，生产多节点使用外部 HA Nacos，
不能复用单机回环配置。节点注册写者在新进程启动及 readiness 变化时同步 PUT eligibility，
覆盖上一代排空留下的禁用元数据；撤销等待在途 POST/PUT 完成后再禁用，防止迟到注册。

DSH node 的 readiness 使用 `/readyz`，liveness 使用 `/healthz`。Kubernetes preStop
以 realm token 调用 `/drain`，停止准入并等待在途执行与持久化排空；默认 drain 150 秒，
termination grace 180 秒。超时应在运行事件和日志中调查，不能把被强制终止视作已排空。
Compose DSH 容器及备份静默窗口也使用 180 秒停止期限，避免 Docker 默认 10 秒提前强杀。
PDB 与 topology spread 在 cluster overlay 开启。DSH HPA 默认仍使用 CPU；远端模型等待
占主要时长时，应通过 Metrics Adapter 提供发布与集群维度的排队/占用槽位指标：

```yaml
dshNode:
  hpa:
    targetCPUUtilizationPercentage: 0
    externalMetrics:
      - name: lumo_pending_tasks
        averageValue: "4"
```

指标名是运维 Adapter 的映射契约，示例不代表该序列已自动发布。chart 自动限定
`release` 和 `cluster_id`，禁止自定义标签覆盖这两个作用域；生产使用前必须确认
`external.metrics.k8s.io` 能返回本 release 的真实数据。缺 Adapter 时 HPA 会报告
`FailedGetExternalMetric`，不会假设队列为空。

`values.production.yaml` 是有意不完整的生产 overlay。它不安装 HA PostgreSQL、Redis、
RocketMQ、Nacos、Vault 或对象存储；必须由运维填写外部端点、现有 Secret、HA/恢复证据
引用、SLO/留存策略和网络规则。缺少这些输入时渲染失败，不能以测试 fixture 的
`.invalid` 地址替代实际环境。Redis 仍须提供应用所支持的单主访问端点，不能将 Cluster
seed 列表直接填进单地址配置。协作权威 WAL 使用 PostgreSQL，Redis 热层可重建；
不能将 Redis 默认 AOF everysec 的成功响应表述成机器故障 RPO 0。

生产数据库凭据通过 `production.databaseSecret` 的 `LUMO_PG_DSN` 和
`REGISTRY_PG_DSN` 读取，`postgres.dsn` 必须清空；数据源不再进入 Helm values 或
ConfigMap。DSN 应启用 `sslmode=verify-full` 或 `verify-ca`。外部对象存储通过
`objectStore.endpoint/port/useSSL` 指定，凭据 Secret 含 `accessKey`、`secretKey`；
DSH object store 与 Registry 使用同一配置，并分别使用 `bucket`、`registryBucket`。

生产 NetworkPolicy 默认拒绝 release 外入站与出站；运维必须显式填写 Ingress/监控来源、
外部依赖和 Istio 控制面的 `networkPolicy.ingress`、`externalEgress` 原生规则。
这些规则依赖实际 CNI 和拓扑，不能复制宽泛的 `0.0.0.0/0` 当作已隔离。
生产要求 Istio STRICT mTLS、PDB、Pod 分散和至少两个控制面副本，仍需另做可用区故障验收。
使用 `serviceMesh.istio.enabled=true` 时显式填写目标集群的 `trustDomain`，由 Istio SDS 管理证书。
启用 `productionControls.enforced=true` 并填入已批准的 SLO、留存、费用和合规策略引用。
生产 DSH Web 需设置 `dshWeb.identityAssertion.secretName/secretKey`，治理用户登录后由
`@lumo/user-auth` 签发逐请求身份。具体值与紧急吊销步骤见[配置说明](../../docs/configuration.md)。

```sh
# operator-values.yaml 由目标环境维护，不提交凭据。
python3 -m pip install PyYAML==6.0.2
python3 platform/deploy/production-preflight.py lumo lumo operator-values.yaml \
  --evidence-policy ops/evidence-policy.json \
  --evidence ops/observations.json --evidence-root ops/evidence-bundle
helm upgrade --install lumo platform/deploy/helm/lumo-platform -n lumo \
  -f platform/deploy/helm/lumo-platform/values.cluster.yaml \
  -f platform/deploy/helm/lumo-platform/values.production.yaml \
  -f operator-values.yaml
```

preflight 先验证明确版本、目标环境、时效、独立主机/卷、故障恢复场景、RPO/RTO 与证据
文件摘要，固定一次捕获的 kubectl context，并核对策略中必填的 `cluster_uid`
与目标 `kube-system` Namespace UID。通过后只读检查真实 Secret 所需键、开发默认值、Registry 信任根，并让目标 API
执行 `kubectl apply --dry-run=server`。它不打印 Secret 内容；证据来源、HA 切换和恢复
是否真的成功仍需运维验收。格式与故障矩阵见[生产证据合同](../../docs/production-evidence-contract.md)。

## 自动集群验收与故障证据

`helm-combinations-verify.sh` 对基础、集群、设备网关、mesh、制品节点、生产契约与
外部 HPA 组合解析真实 YAML，拒绝重复键和跨 release selector，并验证每 Pod PVC
与 HPA target。CI 额外强制 kubeconform v0.6.7 校验 Kubernetes 内建 API schema。
Istio CRD 由所安装 mesh 的目标 API 在 production preflight 校验。

`.github/workflows/cluster-acceptance.yml` 每晚执行，也被正式 tag 发布流程作为依赖调用。
它构建完整独立容器拓扑，运行现有真实依赖验收，再运行
`fault-injection-cluster.py`：杀掉当前 leader 并检查 fencing token 增长、重放放置与
重复终态报告收敛、杀掉真实 Nacos 执行节点并等待目录失联/重注册，以及验证 drain 的
健康、就绪和准入语义。每次保存测试报告、故障断言 JSON、容器状态/尾部日志、平台和上游
提交哈希。它不把控制面 placement 测试声称为一次真实 LLM Agent 执行；Agent 的日志、
回调和恢复由 acceptance 的对应事务测试证明。

```sh
# 仅在隔离测试环境执行；脚本会真的杀容器。
COMPOSE_PROJECT_NAME=lumo-fault-test \
  LUMO_CLUSTER_TOPOLOGY=full LUMO_ALLOW_FAULT_INJECTION=1 \
  LUMO_ACCEPTANCE_REPORT_DIR=/tmp/lumo-acceptance-report \
  python3 platform/deploy/fault-injection-cluster.py
```

正式 Release 需桌面构建和集群验收均成功才发布；changelog 快速流程只预建草稿。
本地未跑过或外部依赖未提供的验收不能记为通过，CI 工作流文件存在也不代表该次运行已绿。
