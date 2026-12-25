# 实际 macOS 桌面包启动冒烟

`platform/tools/desktop-acceptance.mjs` 启动指定 `.app` 内的实际可执行文件，读取该包的 runtime manifest，并等待它独立数据目录中的 `runtime/web-url` 握手。随后通过 Playwright 打开同一真实 runtime，验证鉴权后的 local overview、管理工作台和只读分类切换，并保存截图及 JSON 证据。它不使用 API 夹具或模拟响应。

构建时必须把 Tauri identifier 设为 `io.lumo.desktop.acceptance` 或其点分子标识，避免读写已安装 Lumo 的用户数据。脚本拒绝正常产品 identifier，也拒绝已经存在的验收数据目录。不会修改 `HOME` 或全局环境。

```sh
LUMO_PLAYWRIGHT_MODULE=/absolute/path/to/playwright/index.mjs \
LUMO_PLAYWRIGHT_EXECUTABLE=/absolute/path/to/installed/chromium \
node platform/tools/desktop-acceptance.mjs \
  --app '/absolute/path/Lumo Acceptance.app' \
  --output /absolute/path/new-evidence-directory \
  --headless --timeout-ms 180000 --observe-ms 2000
```

Playwright 在 platform 依赖中可解析时，无须 `LUMO_PLAYWRIGHT_MODULE`；其匹配浏览器已安装时，无须 `LUMO_PLAYWRIGHT_EXECUTABLE`。输出目录必须不存在。验收启动不下载浏览器，也不执行构建。首次启动默认允许 180 秒；完成截图后保留实际窗口至少 2 秒，`--observe-ms` 可增加到最多 60 秒供观察。

报告明确标记 `actual-packaged-app`，记录 bundle 路径、identifier、manifest SHA-256、工作台构建摘要和检查结果。启动 token 只在内存用于首次页面鉴权，报告只记录回环 origin；不导出握手文件、浏览器 storage state 或原始 runtime 日志。

浏览器按精确 RPC 契约放行读取 POST，首次提示仅允许把独立验收数据中的 `ui-settings-general.welcomeNoticeVersion` 设置为固定版本 `2026-09-28.1`。账号引导点击关闭，不填写凭据、不开始登录；侧栏提示使用关闭按钮，只记录浏览器本地关闭状态。不会点击创建群组。启动时自动发出的默认工作区初始化、空会话恢复、登录凭据地址读取均被中止，单独记入 `isolatedStartupRequests`；外部价格目录读取被中止并记入 `isolatedNetworkRequests`。未知请求仍使验收失败，报告不会把已阻断请求视为成功操作。

上述网络拦截只适用于自动化 Chromium，不覆盖原生 WKWebView。原生应用首次启动会在独立数据目录中初始化默认工作区与空会话元数据，因此整个应用启动不是完全只读操作。本次不执行真实群组协作或模型调用，验收记录应区分默认初始化与测试主动执行的操作。

进程停止后，脚本检查所有持久化会话投影：字段必须完整且序列号一致，空会话、零 token/成本、无模型/工具耗时、无团队任务、无子代理、无排队工作和对话事件才算通过。缺少证据或出现活动都会使验收失败。报告仅导出计数与布尔结果，不复制会话原文。

脚本追踪本次启动进程的 PID、父子关系与启动时间，退出时先终止这些进程，再清理仍未退出的同一进程；不会按进程名终止已有 Lumo。成功后删除本次创建的独立验收数据目录。失败时导出 `runtime-diagnostics.log`，仅保留错误/告警/启动诊断，省略含凭据字段的行并清除 URL 参数；同时保留独立目录及完整原始 runtime 日志供排障，路径写入 `report.json`。原始日志可能包含敏感运行配置，不应直接发布。重新运行前应检查并清理这次验收目录，或构建新的 acceptance identifier。

这条链验证原生壳能启动其实际打包 runtime，但截图来自 Chromium 连接该 runtime。它不证明 WKWebView 的原生窗口绘制、模型调用、桌面操作权限、系统休眠或第三方 CI 集成已经通过验收。脚本的单元测试只验证参数、隔离与脱敏规则，不能替代实际 `.app` 运行产生的报告。
