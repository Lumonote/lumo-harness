# 工具当前模型：为什么组件显示的模型跟 cc-switch 不一致

日期：2026-12-05 · 范围：`acp-engines`（引擎宿主）+ `lumo-ui`（会话 / 群组界面）

## 结论先说

不是缓存问题，是**引擎根本没拿到 cc-switch 写的模型**。

cc-switch 把 Claude Code 的选择写进 `~/.claude/settings.json` 的 `env` 块（`ANTHROPIC_MODEL`）。
实测 Claude Code 的 ACP 适配器（`@agentclientprotocol/claude-agent-acp`）**不读设置文件里的 `env` 块**，
只认进程环境变量和顶层 `model` 键。于是：

| 位置 | 值 |
| --- | --- |
| cc-switch 当前选择（`env.ANTHROPIC_MODEL`） | `claude-opus-5-5[1M]` |
| 设置文件顶层 `model` 键（历史遗留） | `fable` |
| 修复前 Lumo 会话实际使用 / 界面显示 | `fable` |
| 修复后 | `opus`（= `claude-opus-5-5[1M]`） |

实测证据（同一台机器、同一份配置，只改子进程环境）：

| 子进程环境 | 适配器握手返回的当前模型 |
| --- | --- |
| 不注入（修复前） | `fable` |
| `ANTHROPIC_MODEL=claude-opus-5-5[1M]` | `opus` |
| `ANTHROPIC_MODEL=claude-sonnet-5-5[1M]` | `sonnet` |

Codex 不受影响：它自己读 `~/.codex/config.toml`，握手返回 `gpt-6-astra`，与 cc-switch 一致。

## 改了什么

### 1. 引擎继承工具自己配置的模型

`toolConfigEnv()` 只从工具配置里取「选模型」相关的键，交给引擎子进程：

- `ANTHROPIC_MODEL`、`ANTHROPIC_DEFAULT_MODEL`
- `ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU,FABLE}_MODEL`（别名指向的具体模型）
- `ANTHROPIC_REASONING_MODEL`、`CLAUDE_CODE_SUBAGENT_MODEL`

**不碰**鉴权与网关（`ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_BASE_URL` 等）：那些键工具自己会读，Lumo 不代为注入。
只在工具确实声明了这些键时才注入；Codex / Gemini 等有自己读取约定的引擎返回空对象。

### 2. 界面默认展示工具自己的当前模型

- 引擎握手返回的是别名（`opus` / `fable` …）时，按工具配置翻译成具体模型 id 再显示。
- 会话、角色或 Agent 档案固定了别的模型时，标成偏离：会话列表、消息头、对话模型按钮、群组成员、
  委派卡片、模型选择器都会同时给出「工具当前模型」与「本会话仍在用 X」。
- 会话设置里给一键「切换到工具当前模型」：只有引擎当前列表里真有可选项时才给；否则如实说明
  「重连会话后才会生效」，不假装能切。
- 引擎列表在窗口聚焦时重新读取，避免切换工具后界面还停在旧的配置值上。

## 边界与诚实声明

- **不读 cc-switch 的数据库**。它把状态存在 `~/.cc-switch/cc-switch.db`（SQLite + WAL，私有表结构），
  读它既脆弱又越界。Lumo 读的是工具自己的配置文件——那才是工具实际会用的值。
- **优先级依据官方文档**：命令行 > `ANTHROPIC_MODEL` 环境变量 > 设置文件 `model` 键。
  所以 `env.ANTHROPIC_MODEL` 与顶层 `model` 不一致时，取前者。
- **已经建立的会话不会自动换模型**：进程启动时模型就定了。界面只如实标注偏离并提供切换/重连，
  不静默改写正在运行的会话。
- **增删的键是「模型选择」类**。如果工具以后引入新的选模型键，这里不会自动跟上，需要补。

## 顺带发现（未改）

- cc-switch 当前 Gemini 供应商**没有声明模型**，而 `~/.gemini/.env` 里留着 2026-05-20 写入的
  `GEMINI_MODEL=gemini-3.1-pro-high`。Lumo 如实显示这个值并带上来源与更新时间，但它不是 cc-switch
  这次切换写出来的。
- 本机 `gemini --experimental-acp` 握手 60 秒超时（`initialize 超时`），与模型显示无关，但意味着
  Gemini 引擎当前连不上；`~/.gemini/config/config.json` 的 gateway 指向 `https://anyrouter.top`。

## 验证

- `acp-engines` 369 项通过（新增 12 项：配置解析与别名、环境注入、偏离判定）。
- `lumo-ui` 1503 项通过（新增 2 项：模型选择器来源说明、群组回复的具体模型展示）。
- 前后端类型检查通过。
- 真实引擎实测：注入后 claude-code 握手返回 `opus`，与 cc-switch 当前选择一致；codex 仍为 `gpt-6-astra`。
