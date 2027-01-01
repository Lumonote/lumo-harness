<p align="center">
  <img src="./platform/desktop-assets/lumo-logo.png" width="76" alt="Lumo">
</p>

<h1 align="center">Lumo Harness</h1>

<p align="center"><strong>从本机对话、命令行工具到多智能体协作与项目交付</strong></p>
<p align="center">
  <a href="https://github.com/Lumonote/lumo-harness/releases">下载桌面版</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="./docs/guide/README.md">图文操作手册</a> ·
  <a href="./docs/guide/README.md#截图导览">截图导览</a> ·
  <a href="./platform/deploy/README.md">部署与运维</a> ·
  <a href="./CHANGELOG.md">版本记录</a>
</p>
<p align="center">
  <a href="./LICENSE"><img src="./docs/assets/badges/license-mitnc-1.1.svg" alt="MITNC-1.1 许可证"></a>
  <a href="./.github/workflows/ci.yml"><img src="./docs/assets/badges/ci.svg" alt="GitHub Actions CI 工作流"></a>
  <a href="https://v2.tauri.app/"><img src="https://img.shields.io/badge/Tauri-2-FFC131?logo=tauri&logoColor=black" alt="Tauri 2"></a>
  <a href="https://go.dev/"><img src="https://img.shields.io/badge/Go-1.25%2B-00ADD8?logo=go&logoColor=white" alt="Go 1.25+"></a>
  <a href="./platform/package.json"><img src="https://img.shields.io/badge/Node.js-24-417E38?logo=nodedotjs&logoColor=white" alt="Node.js 24 构建基线"></a>
</p>

Lumo 把内置的 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)、本机终端和 Codex、Claude Code 等工具放在同一个工作台里。个人可以在项目目录中对话、改代码、查资料、做演示。团队可以把群组草稿转成项目计划，分配给成员或 Agent，跟踪每次运行，审核文件和交付结果。

[![订单导出发布复核，左侧选择项目和历史，中间核对三位成员的回复，右侧管理工具与发言顺序](./docs/guide/assets/workbench/group.png)](./docs/guide/assets/workbench/group.png)

*图为 v2.0.1 工作台的「角色接力」。三位成员分别使用 Claude Code、Codex 和 Gemini CLI。截图来自当前源码在 Chromium 中渲染的界面，使用隔离演示数据。点击图片查看原图。*

在本地用浏览器打开 [docs/guide/index.html](./docs/guide/index.html) 可以翻阅全部 18 张截图和操作步骤。无需安装依赖或启动服务。

## 快速开始

### 在自己的电脑上使用

1. 在 [GitHub Releases](https://github.com/Lumonote/lumo-harness/releases) 选择有安装包的稳定版本。macOS 按芯片选 arm64 或 x64 的 DMG，Windows x64 选 NSIS 安装器。对照同版 `LUMO-SHA256SUMS` 和 `*.release.json` 检查文件与签名。Linux 另见[独立构建与验收](./docs/linux-desktop.md)。
2. 安装并启动 Lumo，在 **环境与连接** 确认「本地单机」。按引导或在 **设置 → 模型** 配置自己的模型提供商和凭据，点 **新会话** 发送一条测试消息。安装包内置 DSH，无需另装 Docker。调用在线模型仍需网络和可用额度。
3. 要操作项目，打开 **对话与群组 → 工具与模型**，完成外部工具安装和登录。点 **新建对话**，选 **聊天** 或 **终端**，核对项目文件夹。只想使用 Shell 时可直接选择 **本机 Shell**。

[![智能体打开方式，在同一个项目中选择聊天或终端](./docs/guide/assets/workbench/chat-mode.png)](./docs/guide/assets/workbench/chat-mode.png)

**已有用户升级前**先保存编辑内容和终端任务结果，完全退出 Lumo，备份应用数据目录和项目文件。调试版与安装版可能使用相同数据目录。[桌面安装、备份和回退](./platform/desktop/README.md) · [第一次对话与工具配置](./docs/guide/local-agent-workbench.md)

### 选择部署方式

| 使用场景 | 形态 | 运行与存储 | 入口 |
| --- | --- | --- | --- |
| 个人对话、项目 CLI、群组协作 | 本地单机 `local` | Tauri 2、本机 DSH Web 进程、SQLite 与本机文件 | [桌面应用](./platform/desktop/README.md) |
| 在一台服务器上管理成员、项目和流程 | 服务器单例 `standalone` | Compose、PostgreSQL、Redis、MinIO、RocketMQ、Nacos | [单例部署](./platform/deploy/README.md#部署与日常操作) |
| 跨节点调度、设备接单、分布式协作 | 服务器集群 `cluster` | Compose 或 Helm，按拓扑部署控制面、执行节点和存储 | [集群部署](./platform/deploy/README.md#启动和验收) · [设备接入](./docs/desktop-devices.md) |
| 在对话里使用浏览器、项目或 GPU 沙箱，跨节点恢复工作区 | 本机或集群 | 独立 Docker 或 Kubernetes 网关，按需配置共享卷 | [环境、权限和部署](./docs/guide/cluster-sandboxes.md) |
| 向另一台已注册电脑转接对话、收发任务 | 服务器集群 `cluster` | 设备网关、PostgreSQL，按需部署专用执行池 | [跨电脑协作](./docs/guide/machine-handoffs.md) · [集群沙箱](./docs/guide/cluster-sandboxes.md) |

**连接已有服务器**时，点 **环境与连接 → 切换到服务器模式**，添加服务器来源并 **登录并连接**。仅登录不会开放本机目录或自动接单。要让团队调用本机工具，还需[绑定项目、授权并激活设备](./platform/desktop/README.md#本机接入分布式服务器)。

### 准备固定上游源码

以下命令供源码构建和服务器部署使用，均从本仓库根目录执行。桌面安装包用户可跳过。本分支的 [v2.3.0（待发布）](./CHANGELOG.md) 固定到 [DSH v0.3.0-rc.4](./platform/dsh-pin.json)。已有 `deepseek-harness/` 时只核对提交和状态，保留未提交的工作。

```sh
# 仅在目录不存在时克隆并检出固定提交
if [ ! -e deepseek-harness ]; then
  git clone https://github.com/deepseek-ai/deepseek-harness.git deepseek-harness &&
    git -C deepseek-harness checkout --detach "$(node platform/tools/resolve-upstream-ref.mjs)"
fi

# 前两行输出应相同，最后一条应无输出
node platform/tools/resolve-upstream-ref.mjs
git -C deepseek-harness rev-parse HEAD
git -C deepseek-harness status --porcelain -uno
```

若提交不符或有本地修改，在独立工作目录准备正确版本。详见[兼容矩阵](./docs/dsh-compat.md)。

<details>
<summary><strong>从源码预览 macOS 桌面版</strong></summary>

先按[桌面构建手册](./platform/desktop/README.md#构建)准备 Xcode、Node 24.22.3 与 Corepack、Rust stable、Tauri CLI 2、Go 和 uv。两个工作区使用各自的 pnpm 版本。组件脚本会为平台安装依赖。

```sh
(cd deepseek-harness && corepack pnpm install --frozen-lockfile)
uv python install 3.13
export LUMO_PPT_BOOTSTRAP_PYTHON="$(uv python find 3.13)"
bash platform/upstream/install-components.sh
node platform/tools/doctor.mjs
```

确认必要检查通过并完成数据备份后，构建并打开预览。

```sh
(cd platform/desktop && cargo tauri build --debug --bundles app && ./preview-local.sh)
```

</details>

### 在开发机试用团队服务

先准备固定上游、Docker Engine 和 Compose，核对[测试栈的端口与凭据](./platform/deploy/README.md#隔离的服务器开发栈)。使用隔离网络及未继承正式部署变量的终端，部分中间件端口会发布到其他网卡。首次执行会生成本机开发凭据文件。

```sh
./platform/deploy/dev-stack.sh config --quiet &&
  ./platform/deploy/dev-stack.sh up -d --build &&
  ./platform/deploy/dev-stack.sh ps &&
  ./platform/deploy/dev-stack.sh smoke
```

检查通过后打开 [开发栈登录页](http://127.0.0.1:14173/auth/login)，按手册登录并修改初始密码。结束试用执行 `./platform/deploy/dev-stack.sh down`，默认保留命名卷。常规服务器单例与集群默认使用 `4173`，请按[部署与日常操作](./platform/deploy/README.md#部署与日常操作)独立配置凭据、执行预检和验收。

> **服务器升级提示**　v2.1.0 的 `verify-backup` 已兼容 v2.0.1 生成的镜像清单。请对完整备份重新校验。更新共享连接器清单后需管理员核对版本并重新启用。详见[升级前核对](./docs/release-rollback.md#升级前)。

## 界面与功能

### 从工单到协作

| 想完成的工作 | 操作入口 | 操作手册 |
| --- | --- | --- |
| 继续上次的项目 | 左侧 **项目 / 最近对话**，打开记录，发送或切换模型时恢复 | [历史与草稿](./docs/guide/local-agent-workbench.md#从历史记录继续) |
| 引入禅道、Jira、GitHub、GitLab、Linear 工单，查看流水线和资源状态 | **设置 → 管理工作台 → 项目与任务来源**，按实例读取并写入对话草稿 | [自定义任务与运维来源](./docs/guide/task-sources.md) |
| 创建、指派或修改禅道任务，执行 GitLab、Zadig 发布与回滚，管理 Kubernetes 和 Docker | 在 **来源设置** 中配置实例权限，点击 **执行操作**，核对预览后输入确认短语 | [执行权限与二次确认](./docs/guide/task-sources.md#执行权限与二次确认) |
| 直接在对话里查询或操作，追踪谁执行了变更 | 说出目标与操作，在对话弹窗中核对并确认。进入 **项目与任务来源 → 操作审计** 查询记录 | [在对话中调用](./docs/guide/task-sources.md#在对话中调用) |
| 组织多工具协作 | **新建群组**，选择场景、角色和工具，核对第一条消息再发送 | [创建群组](./docs/guide/local-agent-workbench.md#创建群组并分工) |
| 组织并行开发和验收 | 在群组 **项目流程** 拆解目标、配置验证命令、核对证据并定向返工 | [自主协作与恢复](./docs/guide/autonomous-workflow.md) |
| 按任务选择 Agent 和模型 | 打开 **智能调度**，比较职责、完成率、速度、费用和额度，确认后应用 | [智能调度与费用分析](./docs/guide/smart-routing.md) |
| 找出一次操作由谁执行 | 在 **轨迹** 查工具调用，在 **上下文** 看窗口占用，在 **使用量** 看账户额度 | [轨迹与用量](./docs/guide/local-agent-workbench.md#追踪执行与查看用量) |

### 从资料到成果

在 **资料库** 核对来源版本，选中片段或全文后生成报告、PPT 或设计稿。支持对符合格式要求的 Word、Excel、Markdown 和 HTML 文件进行版本化编辑。通过 **技能中心** 安装技能和配置专家，在 **技能管理** 确认运行时权限。

| [资料检索与创作](./docs/guide/knowledge-and-creation.md#检索与核对引用) | [开放设计与演示文稿](./docs/guide/knowledge-and-creation.md#生成与核对成果) |
| --- | --- |
| [![按空间检索资料并选择创作来源](./docs/guide/assets/workbench/library.png)](./docs/guide/assets/workbench/library.png) | [![开放设计界面原型与工作区选择](./docs/guide/assets/workbench/design.png)](./docs/guide/assets/workbench/design.png) |

### 从计划到交付

在服务器打开 **管理工作台 → 项目与任务 → 项目资产**。可新建计划或从本机移交群组流程。检查负责人、依赖、工期与验收条款，再启动派单。项目成员从看板和甘特图查阻塞，评审人回到当前运行，核对交付物和独立审核记录。

[![搜索功能发布的甘特图，关键路径从搜索页面到跨节点联调](./docs/guide/assets/workbench/schedule.png)](./docs/guide/assets/workbench/schedule.png)

[建立计划](./docs/guide/project-delivery.md#建立计划) · [任务看板](./docs/guide/project-delivery.md#启动派单与看板) · [问答与自动化](./docs/guide/project-delivery.md#问答与自动化) · [多仓与交付验收](./docs/guide/project-delivery.md#审阅与交付) · [回执核查与恢复](./docs/guide/project-delivery.md#断线与异常恢复)

## 架构与仓库结构

工作台运行在 DSH 原生界面里。桌面版在本机加载插件和存储。服务器通过身份、项目与空间授权控制访问，控制面负责派单、流程、计量和审核，节点执行任务并写回结果。部署形态和已启用的服务决定可用能力。

| 路径 | 职责 |
| --- | --- |
| [platform/desktop](./platform/desktop/) · [desktop-assets](./platform/desktop-assets/) | Rust/Tauri 桌面壳、运行时装配、启动页、桌面伙伴和设备接入 |
| [platform/dsh-plugins](./platform/dsh-plugins/) | Cordis 插件，包括 [Lumo UI](./platform/dsh-plugins/lumo-ui/README.md)、[CLI 引擎](./platform/dsh-plugins/acp-engines/README.md)、Agent 团队、知识库、技能、创作、连接器和[电脑操作](./platform/dsh-plugins/computer-use/README.md) |
| [platform/control-plane](./platform/control-plane/) | Go 服务，包含项目与治理、协作、调度、流程、注册表、用量账本、模型与连接器网关、终端及会话控制 |
| [platform/data-plane/dsh-node](./platform/data-plane/dsh-node/) | DSH 执行节点和运行环境 |
| [platform/shared](./platform/shared/) · [platform/deploy](./platform/deploy/) | 共享接口与契约、连接器示例、Compose、Helm、数据库迁移和运维脚本 |
| [platform/upstream](./platform/upstream/README.md) · [dsh-overrides](./platform/dsh-overrides/README.md) | 固定依赖和构建覆盖层。上游源码单独检出到 `deepseek-harness/`，保持只读，覆盖层应用在隔离副本 |
| [platform/console](./platform/console/README.md) | 已退役的静态迁移页。当前服务器工作台通过 DSH Web 与 `/lumo/ops` 访问 |

**数据与权限。** 本地模式把会话与运行数据保存在本机，外部模型、CLI 和连接器仍按配置传输数据。服务器可按租户、项目与知识空间授权。模型网关和用量账本用于路由、计量与预算。凭据、工具审批、托管制品和设备信任需分别配置。电脑操作属于可选能力，需要受支持的发行包和显式授权。

[架构设计](./docs/architecture.md) · [配置说明](./docs/configuration.md) · [权限判定](./docs/authorization-contract.md) · [企业身份](./docs/enterprise-identity-2026-12-03.md) · [集群管理](./docs/cluster-management.md) · [全部文档](./docs/README.md)

## 构建与发布

准备固定上游和对应目标的工具链后，从仓库根目录选择构建目标。

```sh
./platform/build.sh --dry-run --targets all    # 查看本机将执行的步骤
./platform/build.sh --targets images           # control-plane、provisioner、console、dsh-node
./platform/build.sh --targets darwin-arm64     # Apple Silicon，Intel 使用 darwin-x64
./platform/build.sh --targets win-x64          # Windows x64 NSIS
```

桌面包在目标平台与架构上构建。`all` 包含镜像和宿主机桌面包。多个 Go 服务共用 `control-plane` 镜像。发布前同步平台、DSH 固定版本清单、桌面与 Helm 版本，更新 [CHANGELOG](./CHANGELOG.md)。推送正式 `v*` 标签触发[发布工作流](./.github/workflows/release.yml)，版本校验、升级演练、基础 CI、集群验收及服务端和桌面打包结果共同决定能否公开发行。

[发布与签名](./docs/ci-release-contract.md) · [升级与回滚](./docs/release-rollback.md) · [升级验收](./platform/deploy/upgrade-acceptance.md) · [执行环境与证据](./docs/production-evidence-contract.md)

## 测试与贡献

先按 [CI 准备步骤](./docs/ci-release-contract.md#全新-checkout-的准备与依赖就绪)准备两个工作区及上游构建产物，再按改动范围执行检查。以下使用项目服务作为 Go 模块示例。

```sh
node platform/tools/doctor.mjs
(cd platform && pnpm run typecheck && pnpm run typecheck:client && pnpm run guard)
(cd platform && pnpm run test)
(cd platform/control-plane/projects && go build ./... && go vet ./... && go test ./...)
```

提交前阅读[开发约定](./platform/CONTRIBUTING.md)。保留上游源码不变，拓扑差异由装配层和部署清单处理，缺少能力时明确返回 `CapabilityUnavailable`。共享接口变更需补充本地和服务器实现的[契约测试](./platform/shared/seam-contracts/)。PR 请附复现步骤、验证结果与未覆盖环境。

[浏览器验收与截图](./docs/workbench-verification.md) · [打包后桌面验收](./docs/desktop-packaged-acceptance.md) · [上游候选验证](./docs/upstream-candidate.md) · [历史回归记录](./docs/review-evidence/2026-12-25-docker.md)

## 合作与支持

提供 AI 软件定制、智能体开发与业务自动化服务，包括企业知识库、客服、数据分析、文档生成、工具集成和流程审批。咨询时请备注「AI 定制 + 需求简述」。自愿赞赏用于补贴模型推理、构建、签名与分发成本，不影响功能或授权。

| 合作咨询 | 捐赠一点 token |
| :---: | :---: |
| <img src="./docs/assets/wechat_contact_qr.png" width="180" alt="合作咨询微信二维码"> | <img src="./docs/assets/wechat_appreciation_qr.jpg" width="180" alt="微信赞赏码"> |

[产品导览与宣传素材](./docs/guide/README.md#早期导览与宣传素材)

## 许可与使用边界

Lumo 自有代码和文档采用 [MIT + No Capture（MITNC-1.1）](./LICENSE) 源码可见许可，Copyright © 2026 Lumonote。未经另行授权，第 2 条所界定的排除方不得抓取或使用这些内容进行训练、蒸馏或评测。独立用户使用第三方 AI 工具的条件见第 2(d) 条。再分发时请保留完整许可和版权声明。

已发布版本以对应标签中的许可为准。第三方内容保留各自的许可。上游 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 使用 MIT，[OpenDesign 插件](./platform/dsh-plugins/open-design/) 保留上游 [OpenDesign](https://github.com/nexu-io/open-design) 的 Apache-2.0 许可。技能快照按各自的[来源和许可](./platform/upstream/skill-sources.json)分发。

项目本身不提供模型服务、数据源或云资源。请自行准备所需凭据，核验模型输出，并遵守服务条款。部署方负责凭据管理、数据合规、访问审计和容量规划。上线前按[部署手册](./platform/deploy/README.md)在目标环境验收。本项目不构成商业承诺或专业建议。
