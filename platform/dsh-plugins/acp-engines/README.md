# 本地 ACP 引擎会话

工作台按可信的 realm、用户、项目隔离记录。左侧项目和最近对话提供搜索、重命名、置顶、归档、导出与删除；最近项只显示标题和时间。输入区支持加号附件、项目、`/`、`@` 和 Skill；右栏展示文件、工具、Diff、计划、附件容量和远程任务。

## 历史、草稿与进程

完整事件、消息受理记录、续接请求和元数据保存在状态目录的 `acp-conversations.sqlite`，通过 SQLite 事务、WAL 和 FULL 同步在执行前保存用户消息及稳定 `clientMessageId`。分页接口为 `GET /sessions/:id/history?before=N&limit=200`，全文检索为 `GET /sessions?q=...`，丢失发送响应后可查询 `GET /sessions/:id/receipt?clientMessageId=...`；重复发送相同标识不会再派发，不同正文复用标识会被拒绝。

“释放进程”保留聊天和引擎恢复句柄，“删除记录”才删除历史并释放附件引用；运行中必须先停止并等待引擎确认。引擎意外退出、运行时重启会将未确认回合标成中断，绝不自动重新执行。原 `acp-sessions.json` 的旧记录会迁移，但原本未存储的正文无法补造，仍显示历史不完整。SQLite 不受旧 JSON 索引的 128 项上限限制。

恢复原生上下文使用 `session/load`，失败保留历史与重试入口，不回退到 `session/new`。加载时的历史转写和权限请求不会作为新消息或新审批执行。SSE 使用事件序号去重、断线补发和分页补齐；慢客户端会关闭订阅并从持久日志重连，不无限缓存。

草稿按环境、身份、项目、会话保存文字、Skill、引用和视图状态；附件二进制放入 IndexedDB。切换身份不混用草稿；取消或发送失败保留未确认内容。上下文加载已有独立取消信号，停止和浏览器断开可立即释放准备阶段的工作区；已发出的回合则等待引擎终态再释放。同一真实目录通过租约避免独立会话与群组并发修改。

ACP 本机进程仅在本地部署启用，`LUMO_ACP_ENGINES=off` 可关闭，`LUMO_ACP_MAX_SESSIONS` 默认 8。支持恢复的空闲进程可回收，历史继续保留。独立插件可用 `recoveryIndexPath` 指定状态目录，默认 `.lumo/acp-sessions.json`，SQLite 保存于相邻路径。

## 角色协作

群组支持 2–6 个跨引擎角色、通讯录、Logo 和颜色，以及指定成员、顺序协作和讨论汇总。团队与话题续接保存可见交接摘要，归档不占活跃话题容量；执行前先预检并连接本轮所需成员，避免运行一半才发现容量不足。

房间采用 v2 摘要索引与独立话题快照，兼容旧数据；群组通过增量 SSE 订阅当前回合，历史另行分页。角色上下文只共享公开答复。跨引擎续接不会声称转移供应商的隐藏会话状态，而是在新对话首轮使用用户确认的摘要。

## 项目协作流程

在群组右侧选择「项目流程」或输入 `/workflow`。选择已提交且干净的 Git 项目根目录，填写目标与验收命令，创建计划后可由协调成员进行真实 AI 拆解。任务支持依赖、能力标签、自动分配或指定 Bot，最多 8 个任务、同时执行 1–3 个；工具来自现有引擎注册表，不限 Claude Code 和 Codex。自动分配依据成员明确能力及职责，界面显示分配理由，并预留未参与实现的独立评审成员。

项目根目录的 `AGENTS.md`、`CLAUDE.md` 和 `.lumo/project.md` 作为有来源、内容与摘要的统一规则快照，带入普通引擎会话、群组与项目流程。规则冲突会显示提示，规则变化需要新建流程；引擎自己的原生配置和权限继续有效。当前选中的项目文件与 Skill 也可带入流程。

每个任务使用 `.git/lumo-workflows/` 下的独立工作树与 `codex/lumo-*` 分支，依赖任务先集成前序提交。平台采集真实 diff 和提交，在独立集成工作区运行用户配置的验收命令，每行使用 JSON 参数数组，例如 `["npm", "test"]`。命令不经过额外 shell 解释，结果绑定提交、退出码、输出和时间。独立评审检查同一提交；测试或评审失败均不能合并。

完成后点击「合并到分支」才会快进原始项目；原分支或 HEAD 改变、有未提交改动时拒绝合并。冲突、停止与重启保留工作区和证据，不自动重放。已完成实现的流程可重新验收；合并回执中断时可只读核对实际 Git 状态。停止无响应时可显式结束成员进程。历史保留原始会话与此前验收结果，旧记录可沿用配置新建。

项目成员连接时，若继承了 `auto` 模式且引擎声明支持 `default`，则选择该原生手动审批模式；其他原生模式保持不变；不修改用户全局配置，也不选择跳过权限的模式。原生工具产生的运行目录应事先由项目的 `.gitignore` 明确排除，未忽略的生成文件会作为真实改动检查。

此流程当前执行本机工作区，真实跨服务器调度仍使用原有远程执行入口。Git 工作树用于隔离改动，不替代引擎沙箱。项目流程每条最多 2 MB、每话题最多 16 条；命令配置共 32 KiB，超限会明确报错并保留已有记录。

附件有持久引用、容量统计和清理入口。未被引用的上传超过 24 小时宽限期可回收，历史存在时保留附件。文件预览限制在所属工作区，安全显示文本与支持的位图；PDF/Office 等不支持的格式明确提示，不执行活动内容。远程执行复用治理项目、执行者和集群的任务链，显示实际分配节点、控制状态、结果和产物；本机目录和附件不会被伪装成远端已有文件。

## 工具与模型

Agent 工作台的「开发工具与模型」展示 19 个注册入口，优先选择已检测到的工具；未安装的工具也可搜索，并显示安装方式、登录提示与接入文档。检测到入口与完成登录是不同状态。选择项目目录后，点击「选择模型」建立临时会话读取真实能力后关闭，不派发任务；读取失败可直接重试。ACP 使用 `configOptions`（兼容省略分类的 `model` 选项），兼容旧版 `models` 和模型更新通知；Codex 桥接使用 `model/list` 并把选择传给 `turn/start`。模型名称旁显示真实 ID，默认模型说明使用引擎返回值，没有静态模型名单。

独立对话的输入栏可直接切换工具返回的模型；运行或切换期间禁用控件。工具、目录或身份改变会取消旧模型读取，晚返回的目录不会覆盖当前选择。未返回模型目录的工具保留原因说明及自身配置入口。

原有 Claude Code、Codex、Codex ACP、Gemini、WorkBuddy、CodeBuddy、TRAE、Kiro、GitHub Copilot、OpenCode、Qwen Code 继续保留。新增入口如下；文档与命令集中维护于 `src/additional-engines.ts`。

| 工具 | 本机启动入口 | 接入方式 |
| --- | --- | --- |
| DeepSeek Harness | `dsh --profile acp` | 原生 ACP profile |
| Qoder | `qoder --acp`，兼容 `qodercli --acp` | 原生 ACP |
| ZCode | `zcode-acp-server`，兼容 `zcode-acp` | 社区适配器，另需安装并登录 ZCode 桌面应用 |
| Grok Build | `grok agent stdio` | 原生 ACP |
| MiniMax Code | `mcode acp` | 原生 ACP |
| Kimi Code | `kimi acp` | 原生 ACP；受管安装使用 Moonshot 官方 Node 包 |
| Kilo Code | `kilo acp` | 原生 ACP |
| Muse | `muse acp` | 原生 ACP；需本机安装并执行 `muse login` |

桌面启动会把当前宿主 Node 所在目录补入引擎 PATH，确保 WorkBuddy 等 Node CLI 可在未加载 shell 配置时启动。WorkBuddy 的 lite bundle 使用 `--acp --serve` 启动，避免仅传 `--acp` 时直接退出；服务由供应商 CLI 绑定本机回环地址。Grok Build 同时检测官方安装目录 `~/.grok/bin/grok`，无需桌面进程加载 shell 配置。Cursor 已从内置可选目录移除，旧历史保留原工具标识。Claude ACP 适配器优先使用本机已安装并配置的 Claude CLI；显式 `CLAUDE_CODE_EXECUTABLE` 设置继续生效。启动失败显示脱敏后的 stderr，并在群组中标明失败成员；因其他成员失败而未开始的步骤显示「未执行」。

群组回复通过 SSE 持续更新；慢连接等待缓冲排空后补发最新快照，重连优先采用浏览器的事件游标。发送响应和轮询返回的旧版本不会覆盖较新的流式内容。

群组成员使用真实引擎会话，文件、终端等原生能力仍由各 CLI 执行，其审批和工具详情可从「查看成员会话」检查。平台工具通过每成员独立凭证的 MCP 下发。安装本机 Computer Use 插件后，可在群组右栏「共享工具」选择「授权某成员操作电脑」，再发送任务；授权只属于该成员。成员先调用 `computer_use_reference` 读取本机驱动实际注册的工具、参数和说明，再用 `computer_use_call` 执行，支持原生 CUA、程序模式和隔离 Windows 驱动，截图按驱动实际坐标尺寸返回。未就绪的驱动会明确报错。

电脑操作保留本机独占租约、每次调用确认和原生应用访问确认；应用确认原样回到对应成员的审批卡片。停止、回合结束和进程关闭会取消共享工具等待及待审批请求，等待电脑驱动退出后释放租约，不自动重试。OS 辅助功能与录屏权限仍需用户在系统中授予。此接入仅适用于支持并实际加载 MCP 的引擎；某个 CLI 可启动，不等于它的全部原生能力已完成实机验收。

Grok Build 的原生提问、计划确认回调接入现有 Ask：用户明确回答后返回供应商格式，停止、过期或会话结束会取消等待。多选按选项逐项确认；计划展示完整正文，空计划或超过 64 KiB 的计划明确拒绝，不提供截断后的批准入口。初始化和恢复期间不重放这些交互。

`POST /engines/:id/models` 读取目录，`POST /sessions/:id/model` 切换独立会话模型。`GET/POST /agents` 和 `POST /agents/:id/delete` 管理按身份范围隔离的通讯录；`POST /rooms/:id/connect`、`POST /rooms/:id/model` 连接成员或切换模型。全部路径以 `/lumo/api/acp` 为前缀。

群组会话在列表与连接响应中带 `room` 归属，独立会话 API 拒绝直接修改其生命周期和模型。成员详情只读；回合和审批继续使用现有引擎链路。模型配置和成员句柄写入失败时保留控制入口，不伪报成功或自动重复发送。

### 页面管理 CLI 安装

在「工具与模型」选择工具并展开「CLI 安装」，可在线安装、指定版本、重新安装、取消及重试，查看安装阶段、日志和位置。版本留空时，「在线安装／安装新版本」解析最新版；「重新安装」沿用已受管版本，没有受管版本时解析最新版。重试保留失败任务的版本参数。

支持 Codex、Claude Code（ACP 适配器与 Claude CLI）、Codex ACP、Gemini、CodeBuddy、GitHub Copilot、OpenCode、Qwen Code、DeepSeek Harness、Qoder、ZCode 适配器、MiniMax Code、Kimi Code、Kilo Code 和 TRAE CLI 共 15 个注册入口。除 TRAE 外使用固定 npm 包名与官方 registry，需本机 Node.js/npm；TRAE 使用官方安装器，当前支持 macOS/Linux。其余工具保留本机检测与接入说明。ZCode 的社区适配器安装成功仍需准备其桌面应用。真实安装验收目前覆盖 macOS 上的 Codex 和 TRAE；新增工具已通过模拟协议与安装生命周期回归，尚未逐一完成供应商账户和真实安装验收。

Codex ACP 的新安装使用维护中的 `@agentclientprotocol/codex-acp`；已有 `@zed-industries/codex-acp` 目录仍可检测，Windows 启动器兼容旧路径。macOS/Linux 的 stdio 引擎独占进程组，关闭或启动器提前退出时清理整组；3 秒后强制清理抗拒退出的后代，避免原生子进程继续占用协议管道。Windows 使用有界 `taskkill /T /F`，失败或超时会回退到终止直属进程；启动器已退出后的孤儿后代不具备等价进程组保证，尚未做 Windows 真机验收。

安装目录默认为会话状态目录旁的 `cli-tools/`，无自定义状态路径时为 `.lumo/cli-tools/`，可通过 `LUMO_CLI_HOME` 指定。同一目录一次只运行一个安装任务；磁盘不足在下载前报错。每次安装写入独立版本目录，成功校验入口后才切换启用版本；失败或取消保留原版本，已有引擎进程继续使用原路径。普通对话、Agent 群组及项目流程通过同一个引擎注册表优先使用受管入口，禁用引擎配置仍生效。

状态保存已启用版本与最近一次任务，重启后可查看日志；未完成任务显示中断并允许手动重试，不自动重放。旧版本目录保留用于已有进程，目前没有版本清理或回滚页面。安装完成不代表登录成功；连接时继续使用工具原生账户配置，页面会显示实际认证结果。安装器使用独立缓存和临时 HOME，不更改全局 npm 前缀或 shell 配置。

安装 API 为 `GET /engines/:id/installation`、`POST /engines/:id/installation/install` 和 `POST /engines/:id/installation/cancel`，同样使用 `/lumo/api/acp` 前缀。安装请求包含 UUID `requestId`、`action: install | reinstall` 和 `version: latest | semver`，取消请求包含 `jobId`。接口限本机同源页面访问；不接收自定义包、命令或下载地址，远程浏览器不能直接安装服务器工具。

实际安装、页面控制及模型连接结果见 [CLI 安装验收](../../../docs/cli-installation-acceptance-2026-11-28.md)；后续启动修复、模型入口隔离及本机工具复验见 [工具连接复验](../../../docs/cli-engine-acceptance-2026-12-03.md)。

## 真实本机 Claude 验收

默认启动优先寻找 `claude-agent-acp`，兼容 `claude-code-acp`，按需安装固定为 `@agentclientprotocol/claude-agent-acp@0.113.0`。能力、命令、模式和模型来自握手及原生事件。可用以下显式开关运行真实调用（会使用本机登录和模型额度）：

```sh
LUMO_REAL_CLAUDE_SMOKE=1 \
LUMO_CLAUDE_ACP_BIN=/absolute/path/to/claude-agent-acp \
CLAUDE_CODE_EXECUTABLE=/absolute/path/to/claude \
node --experimental-transform-types platform/dsh-plugins/acp-engines/tools/claude-local-smoke.mjs
```

脚本在新的系统临时目录中读取随机标记、写固定内容，并验证原生工具事件、一次性权限、消息幂等、持久历史、释放/重启/恢复和取消。仅批准 fixture 文件的指定操作；结果保存在该目录 `report.json`。该脚本验证真实引擎和存储，浏览器及真实分布式服务器应另行验收。
