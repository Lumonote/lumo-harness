# 工作台诊断与验收

## 查看任务进度

在管理工作台的「协作执行」中，按项目、状态、执行者或已经上报的模型缩小任务列表。展开一项执行可查看上级、下级与变更记录。取消、重试和改派只在相应状态与权限允许时显示，执行前需要确认。重试前先检查工具是否已经产生外部结果。

进入 ACP 会话的执行概览，可以查看会话已加载部分的回合、工具状态、持续时间和上下文使用量。上下文快照不能累加成计费量，费用沿用现有用量报表。加载更早消息后统计会更新。大段工具调用和文件变更按页展示，详见[历史记录说明](scale-performance.md)。

## 排查服务异常

在服务器单例或集群中以平台管理员身份进入「管理工作台 → 环境与连接 → 运行诊断」，点击「重新检测」。访问结果受当前租户和角色限制。

- 服务探活反映指定端点能否响应。项目库状态取自项目读取请求，对象存储仅检查桶是否存在。
- 集群队列统计使用最近 200 条可见委派，最多显示最近 5 条异常委派。查看任务详情需进入任务页。
- 运行时没有提供提交号时只显示能验证的包版本。内存数值是当前 Node 进程采样。
- 「下载脱敏报告」按照固定字段导出状态、版本、时间和汇总计数。任务正文、连接地址、身份和上游错误原文不进入报告。

## 本地运行

先运行[环境诊断](doctor.md)，按 [CI 的构建顺序](../.github/workflows/ci.yml) 准备固定版本的 Host、客户端声明和原生 UI 模块。以下命令从 `platform/` 执行。使用临时目录隔离 Playwright 与项目依赖，输出路径需要是新目录。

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

## CI 排查顺序

1. 核对 `build-client` 的上游提交和原生模块。其余任务下载同次构建的产物，校验摘要并分别安装冻结依赖。
2. 查看 `acceptance-summary`。浏览器的 `source`、`projects`、`groups` 与静态检查、平台测试、归档恢复分别运行。失败或跳过都会阻止发布。
3. 如果 `source` 失败，下载对应的 `ui-source-acceptance-运行编号-尝试次数`。先看 `report.json` 的当前检查、视口、异常和最近控制台记录。若页面和 Trace 已启动，查看 `failure.png`，并用本地 Playwright 的 `show-trace failure-trace.zip` 检查当前路由。Trace 仅在隔离数据下启用，真实部署不录制。
4. macOS 作业没有获得托管运行器时，默认分支上启用的恢复工作流只会对同仓库推送的首次失败尝试重派一次。已执行步骤的失败继续留给开发者排查。禁止通过跳过检查或放宽断言推进发布。
5. 需要验证完整发布时，继续执行[集群与桌面演练](recovery-acceptance.md)及[回滚验证](release-rollback.md)。升级上游前单独检查[候选版本](upstream-candidate.md)。
