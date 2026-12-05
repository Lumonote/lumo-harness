# 对话窗口与执行记录呈现优化（2026-12-05）

针对截图反馈「对话窗口和记录太丑」的一次呈现重做。只改呈现与提炼，不改引擎行为、不改任何协议字段。

## 问题（来自实际截图）

| 现象 | 根因 |
| --- | --- |
| 工具调用铺满整屏 | 引擎给的 `title` 就是整条 shell 命令（`执行: /bin/zsh -lc 'rg --files -g AGENTS.md -g package.json …'`），界面原样当标题渲染，一条折 6 行 |
| 消息头信息太少 | 只有工具图标 + 引擎 id，没有模型、没有时间 |
| 执行记录侧栏噪音大 | 每条都重复「工具调用」字样 + 完整命令，且没有计数与筛选 |

## 做法

### 1. 工具标题提炼（`lumo-ui/src/client/tool-title.ts`）

把标题压成「动作 + 一行目标」，只做事实性改写：

- 认出引擎自带的中文前缀（`执行:` / `工具:` / `读取:` …）作为动作；
- 剥掉 `/bin/zsh -lc '…'` 这类 shell 包装，以及 `cd <目录> &&` 前缀，只留真正执行的命令；
- 目标里已经有动作词时去掉，避免「运行 运行 pnpm test」；
- 超长时**按整词**截断，不切断单词。

动作判定优先级：引擎给的 `kind` > 标题前缀 > 标题里的真实动词；都认不出写「工具」，不猜。

**原文不丢**：完整标题保留在行内 `title` 属性（悬停可见）与展开详情里。

### 2. 对话区

- 工具调用改成一行一条：状态符 · 动作 · 一行目标 · 增删行数 · 结果或耗时。
- 连续多条工具调用收成一个分组，标题给**真实计数**（N 项完成 / 失败 / 执行中），可折叠；每项仍保留原始下标，侧栏「定位到对话」照常跳得准。
- 消息头补上工具显示名、当前模型与时间。
- 转录项补齐 `toolKind` / `startedAt` / `endedAt`（原先在 `reduceTranscript` 里被丢掉），因此单会话也能显示动作类型与真实耗时。

### 3. 执行记录侧栏

- 顶部按状态筛选，数字是真实计数（全部 / 进行中 / 失败）。
- 每条改成「动作 + 一行目标 + 状态」，去掉重复的「工具调用」字样与长命令全文。

群组侧 `toolAction` 改为委托同一个提炼模块，两条路径的判定保持一致。

## 诚实边界

- 增删行数沿用 `room-tools.ts` 的 `diffCounts`：单处改动精确，同一文件多处分散改动时是上限。
- 结果摘要只认工具输出里字面出现的 `N passed / failed / skipped / errors / warnings`，不推测测试是否通过。
- 动作认不出就写「工具」，不编造。

## 文件改动

- 新增：`lumo-ui/src/client/tool-title.ts`、`lumo-ui/__tests__/tool-title.spec.ts`、`lumo-ui/__tests__/conversation-tool-rows.spec.tsx`
- 修改：`agent-execution-content.tsx`（工具行 + 工具分组）、`acp-session-panel.tsx`（分组渲染、消息头、侧栏条目）、`agent-chat-activity.tsx`（计数与筛选）、`acp-session-state.ts`（保留 `toolKind` / 起止时间）、`room-tool-rows.tsx`（委托共享提炼）、`conversation-details.css`、`agent-chat-dock.css`

## 验证

- `lumo-ui` 1501 项通过（含新增 11 项）；前端类型检查通过。
- 旧转录事件没有 `kind` / `at` 字段时按缺省解码，历史对话不受影响。
