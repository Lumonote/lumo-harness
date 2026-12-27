# 工作台诊断与验收

[操作手册](./guide/README.md) · [会话恢复](./guide/local-agent-workbench.md#从历史记录继续) · [任务回执与改派](./guide/project-delivery.md#断线与异常恢复) · [环境诊断](./doctor.md)

## 查看任务进度

在管理工作台的「协作执行」中，按项目、状态、执行者或已经上报的模型缩小任务列表。展开一项执行可查看上级、下级与变更记录。取消、重试和改派只在相应状态与权限允许时显示，执行前需要确认。重试前先检查工具是否已经产生外部结果。

进入 ACP 会话的执行概览，可以查看会话已加载部分的回合、工具状态、持续时间和上下文使用量。上下文快照不能累加成计费量，费用沿用现有用量报表。加载更早消息后统计会更新。大段工具调用和文件变更按页展示，详见[历史记录说明](scale-performance.md)。

## 排查服务异常

在服务器单例或集群中以平台管理员身份进入「管理工作台 → 环境与连接 → 运行诊断」，点击「重新检测」。访问结果受当前租户和角色限制。

[![运行诊断中的服务探测、项目存储和 Agent 队列](./guide/assets/workbench/diagnostics.png)](./guide/assets/workbench/diagnostics.png)

*图中连接器的「探测失败」来自隔离示例。先核对采样时间，再检查具体服务，必要时点「下载脱敏报告」。*

- 服务探活反映指定端点能否响应。项目库状态取自项目读取请求，对象存储仅检查桶是否存在。
- 集群队列统计使用最近 200 条可见委派，最多显示最近 5 条异常委派。查看任务详情需进入任务页。
- 运行时没有提供提交号时只显示能验证的包版本。内存数值是当前 Node 进程采样。
- 「下载脱敏报告」按照固定字段导出状态、版本、时间和汇总计数。任务正文、连接地址、身份和上游错误原文不进入报告。

## 本地运行

按 [CI 的准备步骤](./ci-release-contract.md#全新-checkout-的准备与依赖就绪)构建固定版本的 Host、客户端声明和原生 UI 模块，再运行[环境诊断](doctor.md)。以下命令从 `platform/` 执行。使用临时目录隔离 Playwright 与项目依赖，输出路径需要是新目录。

```sh
set -eu
run="$(mktemp -d)"
npm install --prefix "$run/runtime" --no-save --package-lock=false playwright@1.58.2 esbuild@0.28.2
export NODE_PATH="$run/runtime/node_modules"
export LUMO_PLAYWRIGHT_MODULE="$NODE_PATH/playwright/index.mjs"
node "$NODE_PATH/playwright/cli.js" install --only-shell chromium
node tools/ui-acceptance-fixture.mjs --headless --output "$run/workbench"
LUMO_PLAYWRIGHT_MODULE="$NODE_PATH/playwright/index.js" node tools/project-ui-acceptance.mjs "$run/projects"
node tools/group-ui-acceptance.mjs --output "$run/groups"
```

可用 `LUMO_CHROMIUM_EXECUTABLE` 指向已安装的兼容 Chromium。自选浏览器应同时记录版本。隔离数据覆盖工作台、项目和协作交互，不执行真实模型调用、系统输入或生产写入。

## 手册截图与验收范围

本轮使用 v2.0.1 源码与固定上游 `dsh-v0.3.0-rc.4`，Chromium 145.0.7632.6。下表是三次独立的运行结果，截图数量与断言数分列理解。

| 脚本与结果文件 | 本轮验证 | 用途 |
| --- | --- | --- |
| [工作台](../platform/tools/ui-acceptance-fixture.mjs) · `workbench/report.json` | 104 项检查通过 | 服务器工作台、权限菜单、诊断、资料库、创作和窄窗口操作 |
| [群组](../platform/tools/group-ui-acceptance.mjs) · `groups/group-ui-acceptance.json` | 68 项检查通过 | 工具摘要、协作消息、成员、轨迹和上下文 |
| [项目](../platform/tools/project-ui-acceptance.mjs) · `projects/project-ui.json` | 1440、900、600、390 像素四档宽度各 34 张，共 136 张 | 计划、排期、交付、回执、恢复和群组配置 |

[手册图片](./guide/assets/workbench/)单独选取便于阅读的页面状态。项目图在离线 `project.html` 选择深色主题后截取计划面板。工作台及群组图使用同一套前端组件，演示中替换了工具列表、示例会话、角色与资料等测试数据，并给打开方式选择器提供只读的终端接口。上面的标准命令复核功能和布局，示例文案、时间和取景会有差异。

更新图片时使用隔离数据，避免带入真实账号、服务器凭据、私有目录、聊天与工单原文。待字体和内容就绪后核对按钮、选中状态与配图步骤，再替换对应 PNG。真实模型、终端进程、桌面原生权限、生产写入和故障恢复需要单独验证。

## CI 排查顺序

1. 核对 `build-client` 的上游提交和原生模块。其余任务下载同次构建的产物，校验摘要并分别安装冻结依赖。
2. 查看 `acceptance-summary`。浏览器的 `source`、`projects`、`groups` 与静态检查、平台测试、归档恢复分别运行。失败或跳过都会阻止发布。
3. 如果 `source` 失败，下载对应的 `ui-source-acceptance-运行编号-尝试次数`。先看 `report.json` 的当前检查、视口、异常和最近控制台记录。若页面和 Trace 已启动，查看 `failure.png`，并用本地 Playwright 的 `show-trace failure-trace.zip` 检查当前路由。Trace 仅在隔离数据下启用，真实部署不录制。
4. macOS 作业没有获得托管运行器时，默认分支上启用的恢复工作流只会对同仓库推送的首次失败尝试重派一次。已执行步骤的失败继续留给开发者排查。禁止通过跳过检查或放宽断言推进发布。
5. 需要验证完整发布时，继续执行[集群与桌面演练](recovery-acceptance.md)及[回滚验证](release-rollback.md)。升级上游前单独检查[候选版本](upstream-candidate.md)。
