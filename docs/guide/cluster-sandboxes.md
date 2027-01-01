# 本机和集群沙箱

在 **团队协作 → 本机沙箱** 或 **团队协作 → 集群沙箱** 选择资源池和环境，或者在 **跨电脑协作 → 收到** 中接收任务，再选择 **在沙箱处理**。任务标题和说明只读展示。使用者自行输入代码、检查目标并二次确认。结果可复制回任务，核对后手动回传。发送者不能借此选择接收者的资源池或启动代码。

## 在对话里用沙箱

原生对话、启用了共享工具的本机 ACP 会话和群组成员都能提出请求。可以直接描述任务。

- 「用交互式浏览器加载这段 HTML，点击表单按钮，给我看结果。」
- 「在 Kubernetes 上给这个项目创建开发沙箱，导入源码后跑单元测试。」
- 「用一张 GPU 跑这段 Python，在脚本里检查 CUDA 是否可用。」
- 「把刚才的项目工作区保存成快照。用同一个模板在另一台机器恢复，保留原来的实例。」

模型可调用 `sandbox_list` 查看可见池和自己的实例，调用 `sandbox_recommend` 匹配环境，调用 `sandbox_request` 提出一次操作。模型根据会话提炼任务和语言，工作台用规则匹配任务类型、指定后端、GPU 数量、可用动作和浏览器目标域名。只有工作台读取任务描述，各池仅收到库存查询。推荐优先选择权限范围合适、预热已就绪且负载低的池。缺少明确匹配时需要补充需求或手动选择。Kubernetes 的实际节点由原生调度器根据资源、节点选择器和集群策略决定，工作台选择的是资源池与模板，库存查询不会预留资源。

`create` 和临时 `run` 可带 `task` 自动选池与模板。恢复快照需提供原模板 ID 和快照 ID，带 `task` 可自动选池。需要特定节点时明确提供 `pool`。涉及已有实例的操作必须明确 `pool` 和 `id`，不会切换到其他实例。来自另一台电脑的任务仅作参考，不会自动运行。

对话中执行前会展示身份、目标、操作与参数。核对后在弹窗里输入一次性短语并批准。**不要把短语发给模型。** 只有列表和推荐免交互确认。读取文件、查看文件树、访问网页、截图和所有变更都需要确认。拒绝、超时、身份或资源池授权变化时，请求失效。模型不能提交 `confirmed`。确认后模型可收到命令输出和文件内容。ACP 可收到图片块，原生工具返回页面标题、可见控件坐标及查看指引。导出 ZIP 由确认者的浏览器接收，模型只收到导出摘要。敏感文件、网页表单和图像内容请先评估是否适合交给模型。

保持当前会话和工作台可见。确认在 90 秒后过期。多副本工作台需将对话工具和浏览器轮询固定到同一进程，重启后未确认请求作废。集群需已就绪、会话归属服务可用、治理服务已登记三项工具，并校验账号、组织域与项目。保持 `LUMO_DUAL_PLUGINS` 开启，ACP 还需要 `LUMO_DUAL_ACP_MCP` 和 `LUMO_ACP_ENGINES`。反向代理要允许 6 MiB 请求体、长任务回执和同源请求。执行超时与连接中断后先核查实例及审计记录，避免重复执行。

## 开发、浏览器与 GPU

完整配置见 [Docker 版](../../platform/deploy/sandbox-docker.example.json) 和 [Kubernetes 版](../../platform/deploy/sandbox-kubernetes.example.json)。替换示例中的镜像摘要、角色、组织域、节点标签、GPU 和目录。没有对应能力的池应删除相关模板。未配置共享存储时，删除 `snapshot_dir` 及模板中的 `snapshot`、`restore`、`delete_snapshot`，保持 `auto_snapshot_on_idle` 关闭。

| 模板 | 工作流 | 需要的运行条件 |
| --- | --- | --- |
| `browser` | 创建常驻浏览器，加载离线 HTML，点击截图、输入文字、按键、滚动及刷新截图。页面状态在该实例中保留 | [Playwright 镜像示例](../../platform/deploy/sandbox-browser.Dockerfile)，支持非 root Chromium 沙箱的运行时，256 MiB 私有可写 `/tmp` |
| `project` | 管理嵌套文件树，导入源码、编辑文件，在 `/work` 中用 Shell 编译、运行测试和打包 | [项目镜像示例](../../platform/deploy/sandbox-project.Dockerfile)，预装 Python 3、构建工具和离线依赖，允许执行工作区程序 |
| `gpu` | 用 Python 临时计算或在常驻工作区执行多文件脚本，可导入导出和保存快照 | [镜像示例](../../platform/deploy/sandbox-gpu.Dockerfile) 的 `CUDA_BASE` 由部署方提供，须包含已验证的驱动兼容计算库和 Python 3。网关会在实例交付前通过 `nvidia-smi` 核对可见设备数量 |

**浏览器。** `browser` 动作仅接受 `html`、`open`、`click`、`type`、`press`、`scroll` 和 `screenshot`。首次创建和预热会实际启动浏览器并验证画面。通过容器内 Unix 套接字保留页面，传输 1024 × 640 JPEG，无远程调试端口。每次加载 HTML 都创建独立离线上下文，页面可执行 JavaScript。默认无法打开网络地址。Docker 内网模式须同时配置受控网桥和 `browser_hosts`，例如 `["preview.dev.example.com:8443"]`。仅允许精确 DNS 名及对应端口，不支持 IP、通配符、自动重定向、WebSocket 或 Service Worker。部署方还需限制该网桥的 DNS 和可达服务。按照 [Playwright 容器部署说明](https://playwright.dev/python/docs/docker)准备用户命名空间和 seccomp 配置，Docker 可将 `LUMO_SANDBOX_BROWSER_SECCOMP` 指向经过审核的本地绝对路径。禁止通过关闭 Chromium 沙箱解决启动失败。

**项目。** `tree`、`read_file`、`write_file`、`import_zip`、`export_zip` 可分别授权。项目和 GPU 工作区支持相对路径、中文目录和覆盖同名普通文件。单文件编辑限 32 KiB UTF-8，ZIP 限 4 MiB，展开后限 16 MiB、1024 项和 24 层路径。导入合并到工作区并覆盖同名文件，请先保存原始版本。ZIP 解压在容器内进行，拒绝路径跳转、符号链接、硬链接和特殊文件。仅保留文件内容、目录和文件所有者执行位。导出和快照包含工作区内的隐藏文件，提交前清除密钥、依赖缓存和大型构建产物。常用依赖应在构建镜像时安装，避免每次任务重新下载。没有挂载宿主仓库或发布应用端口。

**GPU。** Docker 通过池级 `gpu_devices` 指定可分配的 NVIDIA 设备，使用唯一的十进制序号或完整小写十六进制 GPU UUID，不可混用。每个模板的 `gpus` 是正整数，禁止预热，以免空闲时占卡。分配和配额检查在同一锁内完成，暂停及尚未成功回收的实例继续占用设备。一个设备清单只能由一个网关独占管理，须安装并验证 NVIDIA Container Toolkit。配置方法见 [Docker GPU 访问](https://docs.docker.com/engine/containers/gpu/)。Kubernetes 池不配置 `gpu_devices`，通过设备插件和 `nvidia.com/gpu` 分配，详见 [Kubernetes GPU 调度](https://kubernetes.io/docs/tasks/manage-gpus/scheduling-gpus/)。不支持自动降级为 CPU、显存切分或跨节点分布式训练。

### 保存和跨节点恢复

1. 给源、目标网关配置同一个私有共享卷下的 `snapshot_dir`。使用相同服务 UID，目录权限 `0700`，须支持跨节点 POSIX 文件锁和原子重命名。共享目录仅供网关访问，不给沙箱挂载。共享卷管理员可访问归档，应启用存储加密并限制备份访问。
2. 两端使用相同的项目或 GPU 模板、固定 `@sha256` 镜像、相同权限和资源配置。允许节点选择器与实际 GPU 设备不同。源端需 `snapshot`，目标端需 `restore` 和 `create`。建议两侧模板都声明这三项，然后通过资源池的动作权限区分读写。
3. 停止写文件的后台任务，在常驻实例中选择 **创建快照** 并保存返回的 `snap-…` 编号。切换到另一个授权资源池，选中相同模板，填入编号并确认恢复。目标网关校验组织域、账号、项目、模板与归档校验和，创建新的实例。操作失败会清理新实例。源实例继续保留，直至销毁或到期。
4. 快照保存 `/work` 项目文件，不包含进程内存、GPU 显存、浏览器会话、网络连接或宿主文件。对正在变化的多个文件没有事务一致性保证。归档大小和路径限制与 ZIP 相同。默认保留 24 小时、每个账号跨项目 8 个、每个存储目录 256 个。池级 `snapshot_ttl_seconds` 可设置 1 秒至 30 天，`snapshot_per_user` 和 `snapshot_capacity` 可调，后者上限 4096。共享目录的所有网关须设置相同策略。过期记录在访问时及每分钟清理。

### 管理快照与自动保存

选择项目或 GPU 模板，点 **管理项目快照**。列表按创建时间倒序展示当前组织域、账号、项目和兼容模板下的快照，附大小、到期时间和剩余名额。剩余名额同时受跨项目个人配额与共享目录总容量限制。可选中一条快照预览并确认恢复。旧网关可以继续使用手动输入编号的方式。界面汇总的 CPU、内存和 GPU 是模板分配量，不代表实际使用量或账单。

| 场景 | 操作与权限 |
| --- | --- |
| 查看 | 工作台向沙箱接口发送 `list_snapshots` 并指定 `pool` 和 `profile`。模板需有 `snapshot` 或 `restore` 权限。对话可用 `sandbox_list` 指定同样的两个参数查看最近 50 条元数据 |
| 恢复 | 需要 `restore` 和 `create`。保留原快照，在目标池创建新的常驻实例 |
| 删除 | 需要显式授予 `delete_snapshot` 和 `snapshot`，并确认具体快照编号。删除后共享存储上的其他节点也无法再恢复，已恢复的实例不受影响 |
| 空闲回收前保存 | 管理员在网关配置中设置 `auto_snapshot_on_idle: true`，模板需有 `snapshot`。使用者在每次创建或恢复的确认页单独勾选，接口传 `auto_snapshot: true`。默认关闭 |

若工作台资源池配置了 `actions`，也要放行相应权限。对话中指定自动保存时，自动选池只考虑已开启此功能且用户有快照权限的环境。删除、恢复和自动保存申请均需人工确认。启用删除权限前先更新网关，添加这个权限不会使原有快照失效。

**自动保存有明确的触发条件。** 仅对已经选择自动保存、就绪且空闲到期的常驻实例尝试一次，最多用时 10 秒。暂停、主动销毁、执行超时或网关退出均不触发。空间不足或保存失败时不覆盖旧快照，按原策略回收并记录 `sandbox.auto_snapshot` 日志。临近回收或网关维护前，请手动保存重要文件并检查快照列表。

### Kubernetes 原生调度

使用 [专用命名空间和准入策略示例](../../platform/deploy/sandbox-k8s.yaml)。由集群管理员检查并部署，适用于提供 `ValidatingAdmissionPolicy` v1 的集群。配置独立网关账号、HTTPS kubeconfig、执行命名空间、受限 Pod 安全策略、双向拒绝网络和资源配额。按集群实际情况调整示例，不授予网关修改节点和准入规则的权限。

```sh
export LUMO_SANDBOX_BACKEND=kubernetes
export LUMO_SANDBOX_GATEWAY=cluster-a
export LUMO_SANDBOX_NAMESPACE=lumo-sandboxes
export LUMO_SANDBOX_KUBE_CONTEXT=sandbox
export LUMO_SANDBOX_KUBECONFIG=/etc/lumo/sandbox.kubeconfig
/tmp/lumo-sandbox-gateway -config /etc/lumo/kubernetes.json -check-config
```

网关通过 `kubectl` 在该命名空间创建独立 Pod，等待就绪，执行任务并按标签回收。使用内存型 `emptyDir`、非 root 账号、只读根目录、禁止挂载服务账号令牌。按下方 Docker 网关相同方式配好服务令牌、监听和 TLS 后，去掉 `-check-config` 启动。启动时会实际执行服务端 dry-run，验证准入策略能够拒绝挂载令牌的 Pod。

- 开启 Node authorizer 和 NodeRestriction。先在专用节点配置 kubelet 的 `podPidsLimit`，由管理员将其值标记到 `sandbox.lumo.node-restriction.kubernetes.io/pid-limit`。示例还要求 `sandbox.lumo.node-restriction.kubernetes.io/pool=cpu` 或 `gpu`。模板可按需设置 `node_selector`。参见 [节点隔离与选择器](https://kubernetes.io/docs/concepts/scheduling-eviction/assign-pod-node/)。
- 默认使用集群运行时。显式选择 `container`、`gvisor`、`kata` 时分别需要名为 `runc`、`gvisor`、`kata` 的 RuntimeClass。浏览器池需验证 `/tmp` 的 `nodev,nosuid` 挂载标志，项目池需支持可执行工作目录。
- 当前只接受离线网络，不支持 Pod 暂停与解冻。集群必须安装能实际执行 [NetworkPolicy](https://kubernetes.io/docs/concepts/services-networking/network-policies/) 的 CNI，并独立验证节点和元数据地址隔离。网关检查网络策略对象，无法替代数据面的连通性测试。

## 其他工具和隔离边界

一个环境模板同时决定输入交给哪个工具、容器使用哪个运行时、谁能操作、可执行哪些动作，以及可用的 CPU、内存、时间和文件权限。先选能完成工作的最小工具，再决定是否保留环境。可从[七种模板配置](../../platform/deploy/sandbox-profiles.example.json)中选取需要的部分，替换镜像名、组织域、角色和项目。

| 任务 | 模板工具 `language` | 输入和实际效果 | 镜像要求 |
| --- | --- | --- | --- |
| 接收同事的脚本做语法复核 | `python-check` | 只编译检查语法，报告位置，不执行脚本 | Python 3 |
| 审核网页源文件 | `html-check` | 静态提取标题、层级、链接、重复 ID 和缺少 alt 的图片。不访问链接、不运行脚本 | Python 3 |
| 验证查询或数据转换逻辑 | `sql` | 单次内存 SQLite，可连续建表、插入、查询。禁用外部数据库、扩展及文件导出，每组结果最多返回 100 行 | Python 3.11+ 和标准库 sqlite3 |
| 执行获准的 WebAssembly 示例 | `wat` | 仅接受 UTF-8 文本模块。Wasmtime 不授予宿主目录、环境变量和网络能力 | Python 3 和支持 WAT 的 Wasmtime CLI |
| 数据计算和连续调试 | `python` | 运行 Python 程序，按模板决定是否允许保留中间文件 | Python 3 |
| JavaScript 单元验证 | `node` | 运行 Node.js 脚本，依赖由镜像预装 | Node.js |
| 内部工具脚本 | `shell` | 在沙箱内运行 Shell，可调用镜像中已有的程序。仅向受信任角色开放 | POSIX Shell |

工具权限与程序本身的能力要分开考虑。授予 Python、Node.js 或 Shell 任意代码执行权限后，程序可以自行访问该容器内允许访问的文件，并可能启动镜像内其他程序。禁用工作台的文件按钮只关闭对应的文件传输接口。需要限制实际写入时，将 `workspace` 设为 `readonly`。只要检查语法时，使用 `python-check`。

| 隔离参数 `isolation` | 执行方式 | 建议使用场景 |
| --- | --- | --- |
| `default` | 网关的 `LUMO_SANDBOX_RUNTIME`，未配置时用守护进程默认值 | 执行池已按统一安全边界部署 |
| `container` | 显式选择 `runc`，共享宿主内核 | 受信任脚本、静态检查、对启动时间敏感的内部任务 |
| `gvisor` | 显式选择 `runsc`，使用用户态应用内核 | 需要更强隔离的交互式代码。先按 [gVisor 的 Docker 安装说明](https://gvisor.dev/docs/user_guide/quick_start/docker/)注册运行时 |
| `kata` | 显式选择 `io.containerd.kata.v2`，由 Kata 在轻量虚拟机内运行 | 需要独立内核边界的代码。需虚拟化支持、Kata 和对应 shim，见 [Docker 替代运行时](https://docs.docker.com/engine/daemon/alternative-runtimes/) |

网关通过 Docker 调用已安装的运行时。指定的运行时无法启动时请求失败，不会自动切换到其他运行时。模板名只表示请求的环境，管理员仍需验收节点实际运行时、镜像和限制是否符合要求。

## 选择生命周期

| 场景 | 选择 | 取舍 |
| --- | --- | --- |
| 一次性计算、验证一段转换脚本、处理来自另一台电脑的样例 | 临时沙箱 | 每次运行独占一个干净环境，结束即销毁。适合输入来源不同的任务 |
| 连续调试、生成中间数据、反复分析同一份样例 | 常驻沙箱 | 创建后按 ID 重复使用，`/work` 在本次容器生命周期内保留。每次运行启动新的解释器，内存变量不延续 |
| 请求短而频繁、首包延迟敏感 | 在常用规格上配置 `warm` | 后台预建未使用过的容器，按相同规格独占分配。首次分配后不再退回预热库存 |
| 大内存计算、CPU 密集型脚本 | 独立资源池和大规格模板 | 按角色开放，单独设 CPU、内存、进程数和工作区大小，避免长期计算占满交互池 |

**常驻只在网关和容器的当前生命周期内有效。** 一个常驻实例仅限相同组织域、账号和项目访问，同时只能处理一次执行。空闲到期、手动销毁、执行超时、执行通道错误或网关重启会清除工作区。容器最长运行 24 小时，包含预热时间。无论代码退出码如何，临时环境都要清理。常驻环境中的程序正常返回非零退出码时保留工作区，便于调试。切换任务或信任来源时请新建环境。

开启 `pause` 和 `resume` 后，空闲实例可暂停和恢复。[冻结进程](https://docs.docker.com/reference/cli/docker/container/pause/)期间依然占用内存和名额，不能运行代码或操作文件。暂停时间计入空闲回收，恢复不会自动重跑输入。请在维护前销毁常驻实例。网关异常离线时冻结状态可能延迟回收，重启时会清理本池遗留容器。

## 控制功能和权限

| 模板字段 | 网关实际检查 |
| --- | --- |
| `users`、`roles`、`realms`、`projects` | 按账号或角色授权，同时限制组织域和项目。账号和角色只需命中一项，均省略时沿用池授权，显式空列表不授予权限。没有项目身份的请求不能使用指定项目的模板。列表和每次操作均重新校验 |
| `actions` | 操作白名单。省略时为 `temporary`、`create`、`run`、`destroy`。浏览器模板默认开放创建、浏览器交互和销毁。空数组关闭模板。临时运行与常驻执行分别授权，暂停、恢复、读文件和新建文件需要额外开放 |
| `workspace` | `scratch` 允许在独立的临时工作区写入。设为 `readonly` 会把工作区以只读方式挂载，同时拒绝配置文件传输操作 |
| `read_file`、`write_file` 两个动作 | 仅对空闲常驻实例开放。使用 Python 3 在容器内读取单个普通文件或独占新建文件。普通脚本模板仅允许 `/work` 内单层 ASCII 文件名、最大 32 KiB UTF-8 文本。禁止覆盖、链接、管道和路径跳转 |
| `timeout_seconds`、`output_kb` | 单模板可缩短池的超时限制。输出上限 1–64 KiB，标准输出和错误合并计量，默认 64 KiB |
| `network` | 默认 `none`。可选运营方配置的内部网桥名，只允许一个明确组织域、非空角色列表并且 `warm` 为零。工作台只显示网络范围，不下发网桥名 |

**内部网络属于共享信任域。** 网关会核实网络为本地自定义 bridge、`Internal=true`、具有 `io.lumo.sandbox.network` 标签且值等于网关 ID，再按网络 ID 接入。此模式允许同一网络的成员互访，也可能访问宿主网关服务。须按信任域拆分网络，结合宿主防火墙和独立服务代理限制可达范围，参见 [Docker 内部网络](https://docs.docker.com/reference/cli/docker/network/create/#network-internal-mode---internal)。没有联网需求时保持默认值。当前不提供任意公网访问或域名白名单代理。

## 交互与隔离

```text
本机工作台或已登录的集群工作台
  └─ POST /lumo/api/sandboxes
       └─ DSH Web 核验身份和权限，选择已配置的资源池
            └─ HTTPS POST /v1/sandboxes
                 └─ sandbox-gateway → 专用 Linux Docker 或 Kubernetes Pod → 隔离的 /work
```

- **路由**。每个池对应一个独立网关和一个专用 Docker 守护进程或 Kubernetes 命名空间。多台执行机可配置为不同池。支持手动选择和按任务推荐，工作台的任一副本都可访问同一网关。请为同一池配置单个活跃网关和稳定地址。常驻实例保存在该网关内存中，不能在多个无状态后端间轮询，项目文件可通过快照恢复到新实例。
- **权限**。工作台根据已认证角色过滤资源池，从当前身份填入组织域、用户和项目。没有项目时使用账号下的空项目作用域。每个池使用独立凭据。浏览器只能按动作的固定字段提交请求，不能指定镜像、挂载、网络、Docker 参数和网关地址。交接编号只用于审计关联。每次创建、运行和销毁都展示目标并要求确认。
- **边界**。网关在专用执行机上运行。默认禁用网络和 IPC，根文件系统只读，使用 UID/GID 10001、清空 Linux capabilities、禁止新增权限、禁用镜像健康检查和容器日志。`/work` 使用限额内存卷。Docker 仅对项目开发模板开放工作目录的直接执行权限。没有宿主工作区、凭据、端口或 Docker 套接字挂载。输入代码由标准输入传入容器内的解释器。请将依赖预装在受信任的镜像内。
- **适用范围**。需要联网安装或访问内部依赖时，优先构建审核过的离线镜像。面对不受信任的多租户代码，请在独立执行机配置并验证隔离运行时，限制网关入口到工作台服务。请勿向 DSH Web、调度器或沙箱容器挂载 Docker 套接字。

## 部署 Docker 执行池

1. 准备隔离的 Linux 执行机、Docker CLI 与专用守护进程，启用 cgroup v2、CPU 配额、内存、交换和 PID 控制。在 rootless 模式下还须使用 systemd 和适当的控制器委派，见 [Docker rootless 资源限制](https://docs.docker.com/engine/security/rootless/tips/#limiting-resources)。网关启动会检查守护进程能力，资源限制不满足时拒绝启动。
2. 预先缓存经内部审核、无 `VOLUME` 的 Linux 镜像，包含 `/bin/sh`、`sleep` 及选用的 `python3` 或 `node`。环境变量中不要写入业务凭据。生产推荐固定 digest，以下示例里的内部镜像名需替换。网关核验本地镜像 ID 后按该 ID 启动，执行时不拉取镜像。
3. 从源码构建网关。在 Linux 执行机上由专用服务账号启动，通过 Secret 注入 `LUMO_SANDBOX_TOKEN`，至少 32 个可打印、无空格的随机 ASCII 字符。配置私有 CA 时也要让 DSH Web 信任对应的服务端 CA。

```sh
cd platform/control-plane/scheduler
go build -o /tmp/lumo-sandbox-gateway ./cmd/sandbox-gateway
/tmp/lumo-sandbox-gateway -config ../../deploy/sandbox-profiles.example.json -check-config

export DOCKER_HOST=unix:///run/user/1001/docker.sock
export LUMO_SANDBOX_GATEWAY=compute-a
export LUMO_SANDBOX_LISTEN=0.0.0.0:8691
export LUMO_SANDBOX_TLS_CERT=/etc/lumo/tls/server.crt
export LUMO_SANDBOX_TLS_KEY=/etc/lumo/tls/server.key
export LUMO_SANDBOX_RUNTIME=runsc
export LUMO_SANDBOX_CONFIG='{
  "capacity":8,"per_user":2,"idle_seconds":900,"timeout_seconds":30,
  "profiles":[
    {"id":"py-fast","image":"internal/python-tools:1","language":"python","cpus":2,"memory_mb":1024,"work_mb":256,"pids":64,"warm":2},
    {"id":"node-large","image":"internal/node-tools:1","language":"node","cpus":4,"memory_mb":4096,"work_mb":512,"pids":128,"warm":0},
    {"id":"sh","image":"internal/shell-tools:1","language":"shell","cpus":1,"memory_mb":256,"work_mb":32,"pids":32}
  ]
}'
/tmp/lumo-sandbox-gateway
```

`-check-config` 只校验模板与配额，不访问 Docker，也不监听端口。启动时可用 `-config /etc/lumo/pool.json` 替代 `LUMO_SANDBOX_CONFIG`。上面内联配置展示基础用法，生产时建议使用文件和显式动作列表。

`runsc` 需要提前安装并在专用 Docker 守护进程注册。省略 `LUMO_SANDBOX_RUNTIME` 会使用该守护进程的默认运行时。网关只使用本地 Unix 套接字。不设置监听地址时使用 `127.0.0.1:8691`。只有明确的回环 IP 可使用 HTTP，远端直连须配置 TLS 1.3。网关启动和正常停机时按网关标签清理遗留实例，**同一个守护进程上不要让两个进程共用网关标签**。

4. 给 DSH Web 注入环境变量 `LUMO_SANDBOX_POOLS`，形状如下。将 token 占位符替换为与网关匹配的 Secret。不要把实际配置提交仓库。Compose 的 cluster 配置只向 `dsh-web` 注入该变量，Helm 可将 `dshWeb.sandboxPoolsSecret` 指向含同名键的已有 Secret。所有 Web 副本须保持配置一致。

```json
[
  {
    "id": "compute-a",
    "title": "研发交互池",
    "url": "https://compute-a.example.com:8691",
    "token": "<从密钥管理服务注入>",
    "roles": ["developer", "platform_admin"],
    "hourlyUsd": { "project-dev": 0.40, "gpu-dev": 2.50 }
  }
]
```

未配置时没有可用池。每个工作台最多配置 32 个池。地址只接受 HTTPS 源站或本机回环 HTTP 地址。修改后重启工作台，先用普通用户核对可见范围。原来使用通配符的配置需改成明确名单，含通配符的配置会被拒绝。

**占用费用估算。** 可选的 `hourlyUsd` 按模板 ID 指定每个常驻实例每小时的美元单价，示例价格仅供演示。工作台刷新时，用单价乘以网关记录的占用秒数再除以 3600。计时从实例分配给用户开始，含暂停时间，排除预热等待时间。仅统计所选池中当前可见的常驻实例，缺少单价或网关未返回时长时不显示合计。此处不包含已回收实例的历史用量，也不会触发扣费。

| 模式 | 池级授权 |
| --- | --- |
| 集群 | 默认仅管理员可访问，其他账号必须在 `users` 中，或命中 `roles` 之一。可额外通过 `realms` 和 `projects` 限制整个池，管理员也受这两项约束。集群忽略 `localAccess` |
| 本机受限 | 仅允许可信回环请求和当前桌面所有者身份，且网关必须监听回环地址。`localAccess` 默认为 `restricted`，要求显式用户或角色授权 |
| 本机开放 | 仅在指定池设置 `"localAccess":"open"`，省去工作台的账号或角色名单检查。仍核验本机所有者、同源请求、回环目标、网关凭据、模板权限及确认。要免除该本机模板的角色检查，还需省略模板里的 `roles` 和 `users` |

可在同一个本机工作台配置多个池。下面第一个池只开放临时运行，第二个池只授权给指定账号。将占位符替换成各自网关的随机令牌，两个池分别使用独立凭据。

```json
[
  {"id":"quick","title":"本机临时计算","url":"http://127.0.0.1:8691","token":"<本机临时池令牌>","localAccess":"open","actions":["temporary"]},
  {"id":"dev","title":"本机项目","url":"http://127.0.0.1:8692","token":"<本机开发池令牌>","localAccess":"restricted","users":["alice"],"actions":["create","run","read_file","write_file","tree","destroy"]}
]
```

两种模式下，池级 `actions` 是额外的操作白名单，省略时沿用模板配置，空数组不允许执行。实际执行取池和模板权限的交集。每次调用都由工作台从当前身份填入组织域、账号、项目与角色，网关对实例所有权、项目范围和动作再次校验。网关凭据只能放在工作台服务端，持有它的服务可声明调用者身份，请限制网络入口并定期轮换。对话审批输出 `sandbox.chat` 日志，工作台接口输出 `sandbox.audit`，网关输出 `sandbox.start` 和 `sandbox.finish`。部署时收集进程输出并设置权限、留存和检索策略。

## 验收和性能测量

1. 选择 Python 临时沙箱，运行 `from pathlib import Path; print(Path('mark').exists()); Path('mark').touch()` 两次，应均输出 `False`。同一常驻实例连续两次运行应先输出 `False`、再输出 `True`。在不同账号或项目中应看不到原实例。完成后主动销毁。
2. 从另一台已激活电脑发送一份任务，接收后进入沙箱。确认没有任何代码被自动填入或者启动。单独输入代码并确认，复制结果，返回任务，编辑后回传。发送方应能在已发送中看到回执。
3. 在隔离测试机使用基准命令。测试镜像需有 Shell 和 `sleep`。临时组含创建、运行、销毁，常驻组只测同一实例下的重复执行。两组都会验证工作文件是否按预期保留。

```sh
cd platform/control-plane/scheduler
DOCKER_HOST=unix:///run/user/1001/docker.sock \
LUMO_SANDBOX_BENCH_IMAGE=internal/shell-tools:1 \
LUMO_SANDBOX_BENCH_RUNTIME=runsc \
go test -run '^$' -bench '^BenchmarkDockerSandbox$' -benchtime=20x -count=3 ./internal/sandbox
```

4. 用相同镜像、代码、运行时、并发和资源上限对比冷启动、预热命中、常驻复用。按网关结构化日志 `sandbox.finish` 的 `prewarmed`、`reused` 分组，统计启动、执行和总耗时的 P50、P95、P99，同时记录吞吐、429、超时、退出码和峰值内存。界面中的启动时间只计本次建箱，预热与常驻命中时为零。总耗时还包括回收等开销。审计只记录身份、任务编号、操作、耗时和状态，不记录代码或输出。生产请将标准错误中的 JSON 日志送入受控日志系统。

### 调优顺序

- **短任务先看冷启动占比**。先把依赖和常用解释器打进镜像并缓存，再给高频环境少量预热。预热库存占用总容量，按规格匹配，每 2 秒最多补一个，未分配的预热环境一小时轮换。所有规格目标之和最多为总容量的一半。按突发并发和命中率调整，防止低频环境挤占高频工作。设计参考 [Kubernetes Agent Sandbox 的预热和调优说明](https://github.com/kubernetes-sigs/agent-sandbox/blob/main/docs/performance-tuning.md)。
- **连续任务先看工作区重建成本**。同一信任域内重复处理时，常驻目录可复用中间文件。空闲超时可设 1–86,400 秒，每 5 秒检查一次，过期即禁止继续使用。用户配额跨项目累计。全池容量为 1–256，单用户上限不超过池容量。规格差距大时建议拆池，并按最大规格乘并发预留宿主资源。
- **计算和文件负载分开测**。系统调用密集的负载要单独评估运行时成本，参照 [gVisor 性能指南](https://gvisor.dev/docs/architecture_guide/performance/)。`work_mb` 必须小于 `memory_mb`，给解释器与中间数据留足空间。Docker 的内存与交换上限设为同值，参见 [Docker 资源约束](https://docs.docker.com/engine/containers/resource_constraints/) 和 [tmpfs 存储特性](https://docs.docker.com/engine/storage/tmpfs/)。
- **先处理失败再加并发**。单次执行上限可设 1–600 秒。建箱超时由 `startup_seconds` 设置为 1–120 秒，Docker 默认 12 秒，Kubernetes 默认 90 秒。执行代码最多 32 KiB，标准输出和错误合计最多 64 KiB。清理失败的实例保留配额并重试。返回 409 时核对实例占用，429 时核对个人与资源池容量，504 或连接中断时先刷新并检查日志，不自动重跑。
