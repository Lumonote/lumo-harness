# CLI 安装、工具选择和模型连接复验

验证日期：2026-12-03。修改保留在当前工作区，尚未部署到正在运行的应用。

## 修复内容

- Claude Code 安装：安装请求和状态查询设置超时；查询失败显示恢复入口并退避重试；超时沿用请求 ID 查询原安装任务，避免重复安装。npm 输出下载和脚本进度。取消、卸载组件或更换查询范围后，迟到响应不覆盖当前状态。
- 群组成员和独立会话：模型选择只读取当前工具真实返回的目录；更换执行工具使用独立入口。身份、工具或工作目录改变后取消旧读取并重新加载；失败不会自动无限重试。
- WorkBuddy：应用内 lite bundle 必须以 `--acp --serve` 启动。仅传 `--acp` 时进程以 code=0 退出，未返回 initialize，已实际复现。新增参数后通过生产 `EngineHost` 的握手、空会话创建和模型读取。未修改 WorkBuddy 应用文件。
- Cursor 从内置工具目录移除；Grok Build 保留独立 ID `grok-build`，使用 `grok agent stdio`，并检测官方安装目录 `~/.grok/bin/grok`。历史会话继续保留原工具 ID，不迁移为 Grok Build。

## 真实安装和连接结果

Claude Code 安装使用独立临时目录和生产安装器：ACP 适配器 0.113.0、Claude CLI 2.1.335 安装成功，耗时 314.253 秒，其中原生二进制下载约 302–306 秒。安装未替换全局 CLI。

连接测试使用生产注册表、`EngineHost` 和真实子进程，仅执行 initialize 与 session/new；未发送模型任务、未执行登录或更改账户。先使用隔离 HOME，随后用本机已有登录复验。Codex 与 TRAE 采用现有受管安装，Claude 使用本轮独立安装出的适配器。

| 工具 | 握手 | 本机已有登录下的空会话与模型目录 |
| --- | --- | --- |
| Claude Code（ACP 0.113.0） | 通过 | 会话 idle；返回 5 个原生模型项，包括 default |
| Codex | 通过 | 会话 idle；返回当前 CLI 配置的 5 个模型项 |
| WorkBuddy（应用 CLI 2.176.0） | 通过 | 会话 idle；返回原生模型目录，包括 auto（目录由供应商动态提供） |
| Kiro CLI | 通过 | 会话 idle；未返回标准模型目录，不填充其他工具名或虚构模型 |
| Gemini CLI 0.71.1 | 通过 | 当前配置缺少 API Key，session/new 明确拒绝 |
| TRAE CLI 0.217.0 | 通过 | session/new 明确要求认证 |
| Grok Build 1.0.100（独立临时二进制） | 通过 | 隔离 HOME 下 session/new 明确要求认证；未修改系统安装 |

上述 6 个已安装入口及额外下载到临时目录的 Grok Build 已实际启动。随后又在独立临时目录安装并启动了以下工具；固定版本安装使用官方 npm 仓库，连接仍走生产 `EngineRegistry` 与 `EngineHost`。临时安装没有替换系统 CLI，各工具使用独立 HOME，只执行 initialize 和 session/new。

| 工具与版本 | 握手 | 隔离配置下的空会话 |
| --- | --- | --- |
| Codex ACP 0.16.0（旧包）/ 2.13.0（新包） | 均通过 | 均明确要求认证 |
| CodeBuddy 2.188.1 | 通过 | 明确要求认证 |
| Qoder 1.1.104 | 通过 | 明确要求认证 |
| ZCode 适配器 0.103.1 | 通过 | idle，返回 1 项原生模型 |
| GitHub Copilot 1.0.119 | 通过 | 明确要求认证 |
| OpenCode 1.19.6 | 通过 | idle，返回 12 项原生模型 |
| Qwen Code 0.29.3 | 通过 | 明确要求认证 |
| DeepSeek Harness CLI 0.2.2-rc.5 | 通过 | idle，返回 1 项原生模型 |
| MiniMax Code 0.8.2 | 通过 | 明确要求认证 |
| Kimi Code 2.8.1 | 通过 | 明确要求认证 |
| Kilo Code 7.8.40 | 通过 | idle，宿主接受 256 项原生模型 |
| Muse 1.4.25-R9361.1（官方安装器） | 通过 | 明确要求登录 |

DeepSeek 包声明 Node >=24.9.0，本轮 Node 22.22.2 下安装只发出 EBADENGINE 警告，握手和空会话实际成功；不能由此宣称其所有功能受 Node 22 支持。上表中的模型数量是当次供应商响应与宿主接受的结果，不是硬编码目录，也不保证未经认证即可推理。

旧 Codex ACP npm 包已弃用，官方旧仓库要求新安装改用 `@agentclientprotocol/codex-acp`（`https://github.com/agentclientprotocol/codex-acp`）。新安装已迁移，Windows 旧受管安装仍兼容旧包入口。另实际复现旧包 JS launcher 退出后两个原生子进程遗留、持续持有管道的问题，现已修复：POSIX 原生启动使用独立进程组，关闭或 launcher 退出后清理整组，并有超时升级；注入 spawner 不取得系统进程组所有权。真实旧 Codex ACP 经无注入生产宿主关闭后自然退出，精确检查未见测试后代遗留。

上述两批固定版本安装不是生产在线安装器的成功证据：生产安装探针此前自动权限审批超时而未启动，本轮改用明确固定版本的 npm 临时安装后验证生产连接链路。Muse 使用官方安装器安装到临时目录，禁用登录与 shell PATH 修改，完成握手后明确要求登录。至此 19 个内置入口均已实际握手；原始证据位于 `/tmp/lumo-cli-acceptance-fixed/handshake-report.json`、`/tmp/lumo-cli-acceptance-next/handshake-report.json`、`/tmp/lumo-muse-acceptance/handshake-report.json`。Grok Build 等工具的系统安装和账户配置没有改变。

Grok Build 的安装目录及命令依据官方仓库和官方安装器核对：`xai-org/grok-build` 的 README、用户认证指南，以及 `https://x.ai/cli/install.sh`。不使用与 Grok Build 无关的 npm 包或通用 `agent` 别名作为启动入口。

## 回归证据与边界

- ACP 全模块最终复跑：34 个文件、343 项通过；1 项需显式启用的真实模型测试跳过。日志 `/tmp/lumo-acp-engines-final.log`。
- 安装、模型目录、群组控件、会话恢复及受管 CLI 最新定向回归：5 个文件、52 项通过（与 ACP 全模块有重叠，不累加为唯一测试数）。
- 工具目录和 WorkBuddy 参数两项回归先失败后通过；Grok 官方安装目录检测也先失败后通过。
- 全平台和客户端 TypeScript、全部 guards 通过，未调整 baseline。
- 安装与模型界面此前的独立复验已批准：独立 7 项及仓库 18 项通过。工作目录切换、失败重试、取消与迟到响应均有行为回归。
- WorkBuddy/Cursor/Grok 启动变更的独立复核通过：47 项相关回归通过，未发现已确认 P1/P2；旧 Cursor 历史不会迁移成 Grok Build。临时报告 `/tmp/lumo-tools-launch-review.md`。
- Codex 包迁移与进程清理追加需求复验、fresh 质量审均批准。质量审亲自运行仓库回归 38 项、独立边界 7 项；需求审另覆盖真实 abort/timeout 和 Windows taskkill 非零、error、超时、同步抛错回退。报告 `/tmp/lumo-tools-final-quality.md`；父真实旧适配器关闭证据 `/tmp/lumo-cli-native-close/report.json`。Windows 仅静态和模拟验证，未作实机后代清理保证，也不宣称根进程先退出后 `taskkill /T` 与 POSIX 组清理等价。
- UI 前后端 bundle 构建通过；上游覆盖层 8 个文件、71 项测试通过，上游目录保持无改动。
- 临时原始证据：`/tmp/lumo-claude-install-check-result.json`、`/tmp/lumo-engine-catalog-probe-result.json`、`/tmp/lumo-engine-native-probe-result.json`、`/tmp/lumo-codex-isolated-probe.json`、`/tmp/lumo-grok-isolated-probe.json`、`/tmp/lumo-acp-engines-20261203.log`。

空会话握手和模型读取通过不代表付费推理、全部原生工具、所有操作系统或供应商账户场景已验收。没有返回标准模型目录的 CLI 保留自身模型配置入口；认证失败显示实际原因。
