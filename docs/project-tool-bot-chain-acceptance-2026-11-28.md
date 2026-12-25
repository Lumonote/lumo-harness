# 项目 → 开发工具 → 多 Bot 全链路实测

2026 年 11 月 28 日（Asia/Shanghai），在完整 DSH 装配的本地 Lumo 页面和 BFF 中完成真实执行：项目规范 → AI 规划 → 能力分配 → 两个 Bot 并行开发 → Git 集成 → 实际命令验收 → 独立 Bot 评审 → 页面显式合并 → 宿主重启恢复。

**三个 Kiro Bot 的完整链路已通过；跨不同工具的成功执行尚未通过。** Codex、Claude、Trae 等均从本项目的 EngineHost 调用，实际服务或登录失败见下表。成功链路使用已注册的本机 Kiro CLI，不代表项目托管的 Codex／Trae 已完成开发任务。

## 测试过程与真实结果

隔离项目为 `/private/tmp/lumo-chain-XS4bwq/chain-project`，初始分支 `smoke`。页面创建群组并选择该项目；初次 Codex 规划失败后，通过 BFF 复制群组配置并将三个成员切换到 Kiro，后续规划、编辑计划、运行、审批、重新验收和合并均通过页面完成。

| 环节 | 实际证据 |
| --- | --- |
| 项目上下文 | 平台读取 `AGENTS.md` 并保存内容和 SHA-256。随机规则值 `daf3420f402752a4` 传播到两个任务的验收条件和真实产物；它是测试数据，不是凭据。 |
| AI 规划 | 真实 Kiro 返回任务；多生成的一项评审任务在页面删除后保存，因为平台已经单独执行评审。本次不能称为完全无人干预规划。 |
| 自动分配 | 两项任务均未指定 `roleId`，平台按 `backend`／`frontend` 能力分别分配给 `assistant`／`engineer`，`assignment=auto`，保留分配理由。 |
| 并行开发 | 两个原生会话同时在不同 worktree 执行。各自仅新增 `left.txt` 或 `right.txt`，通过原生文件工具真实写入；原项目在合并前保持原始 HEAD 且干净。 |
| 权限 | 核对确切路径、内容或只读命令后，在页面逐次选择 `Allow`（`allow_once`）。没有选择持久允许。修复后页面可展示原生审批省略的工具输入和操作种类。 |
| Git 与验收 | 实现提交分别为 `9c8de6667a7a1783192d0be01d6679a0b5a0b107`、`45e26a58eda204c0e79e7a43b6dd2fbadc800a80`。集成提交 `5bf18b30b75cfd4fbb69a2f84f164b78c5856f38` 上实际运行 `node verify.mjs`，退出码 0。 |
| 独立评审 | `reviewer` 不承担实现，使用独立会话和 worktree，真实读取 `AGENTS.md` 与两个交付文件，并执行只读 `xxd`。最终返回 `approved`，无 findings；评审工作区没有修改，结论绑定相同提交。 |
| 重新验收 | 第一轮因评审回复格式被拒绝。修复后点击“重新验收”，保留原来的开发结果及失败证据，只重跑命令和独立评审，成功进入“可合并”。 |
| 显式合并 | 页面点击“合并到 smoke”后原分支快进到上述集成提交。原项目再次执行 `verify.mjs` 通过，工作区干净。合并时间为 2026-11-28 23:02:23（UTC+8）。 |
| 重启恢复 | 重启本地宿主并重新加载页面，仍显示“已合并”和独立评审通过；流程对象、五个原生会话的事件数量和末尾序号与重启前完全相同，无新增 prompt 或待处理审批。 |

文件内容由程序逐字节断言，包括单个 LF 和目录中没有额外文件。最终实际长度为 `left.txt` **22 字节**、`right.txt` **23 字节**。模型报告的字节计数存在错误（第二次评审写成 21 和 22）；本记录以独立文件检查为准，不以模型自述代替验收。两个开发 Bot 最初使用的 `cat -A` 在 macOS 失败，随后自行改用 `cat … | xxd` 完成只读检查。

## 实测发现及修复

1. **Codex 原始错误丢失**：失败的 `turn/completed` 先前只投影成 `refusal`，项目流程无法展示服务端原因。桥接层现在将原始错误传给 EngineHost，保存为带错误详情的 `turn.ended`。修复后真实重试，页面和持久事件均显示具体 403，流程保持草稿，未进入实现。
2. **稀疏审批缺少目标与操作详情**：Kiro 的权限请求省略 `kind`、`rawInput`，但此前同工具通知含这些字段。现在仅从当前会话、当前回合、同一工具调用补齐缺失展示信息，原生请求的显式值优先；不沿用旧回合，不修改审批选项。真实重新评审的页面已显示完整只读命令和参数。
3. **评审说明文字导致解析失败**：现在接受完整 JSON，或说明文字之后唯一且位于结尾的 JSON 代码块。多份结果、额外 JSON、尾随内容、无效格式仍拒绝；原有结构验证、截断检查、只读检查、提交绑定和 findings 门禁继续执行。真实重新评审返回单个 fenced JSON 并通过；“说明文字＋最终 JSON”的原始故障形态由集成回归覆盖。

## 不同开发工具的实际状态

| 工具 | 本轮通过项目宿主实际调用的结果 |
| --- | --- |
| Kiro | 原生 ACP 握手和实际回复通过；三 Bot 完整流程、合并和重启通过。 |
| Codex 0.172.0（项目托管） | 进程、握手和模型列表可用；配置的模型服务返回 HTTP 403：`This account only allows Codex official clients`。修复后再次实际重试仍失败。 |
| Claude Code（ACP adapter 0.113.0） | 握手通过；实际请求返回 HTTP 402 / Usage limit。服务给出的恢复时间为 **2026-11-30 14:13（UTC+8）**。 |
| Trae 0.217.0（项目托管） | ACP 探测通过；创建执行会话返回 `Authentication required`。 |
| Gemini 0.71.1 | ACP 探测通过；创建会话提示缺少 API key。 |
| WorkBuddy | 能找到本机程序，但 ACP 握手时进程以 code 0 退出，未形成可执行会话。 |

以上不代表全部注册工具已验收，也不代表跨不同引擎成功协作或远端分布式执行已通过。账号登录、额度和供应商准入条件满足后，需要再执行相同流程验证跨工具链路。

## 可复核证据与回归

- [可移植验收摘要](evidence/project-tool-bot-chain-2026-11-28.json)：实际提交、自动分配、检查结果、文件长度、重启比对与已知边界。
- 本机完整现场：`/private/tmp/lumo-chain-XS4bwq/evidence.json`、`plan-history.json`、`left-history.json`、`right-history.json`、`review-history.json`、`restart-evidence.json`、`codex-recheck.json`。临时目录不随仓库分发。
- 页面保留群组“项目到多 Bot 全链路 daf342 · Kiro”，流程 `workflow-add381bef4`；可查看任务 diff、规划和评审记录、此前失败验收证据。

最终定向回归 **8 个文件、116 项通过、0 失败**，覆盖原生审批补齐与跨回合隔离、Codex 失败通知时序、评审回复兼容与歧义拒绝、真实 Git 集成和失败门禁、规划分配、验收命令与项目流程页面。命令在 `platform/` 中执行：

```sh
node node_modules/vitest/vitest.mjs run \
  dsh-plugins/acp-engines/__tests__/acp-engines.spec.ts \
  dsh-plugins/acp-engines/__tests__/codex-recovery.spec.ts \
  dsh-plugins/acp-engines/__tests__/project-workflow-review.spec.ts \
  dsh-plugins/acp-engines/__tests__/project-workflow-integration.spec.ts \
  dsh-plugins/acp-engines/__tests__/project-workflow-planner.spec.ts \
  dsh-plugins/acp-engines/__tests__/project-workflow-checks.spec.ts \
  dsh-plugins/acp-engines/__tests__/role-rooms.spec.ts \
  dsh-plugins/lumo-ui/__tests__/project-workflow-panel.spec.tsx
node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit
node tools/guards/run.mjs
```

平台类型检查、插件宿主和客户端 bundle 均通过。架构守卫通过，只有已有体积收紧及颜色警告。`deepseek-harness/` 的 tracked source 检查为空，版本描述无 `-dirty`。测试修复只改动平台插件。
