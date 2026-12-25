# 2026-12-08 工作台浏览器验收

本次使用实际工作台 React 源码和隔离 API fixture，在本机无头 Chromium 中执行自动化。所有请求限定为同源读取，不访问既有用户数据、真实模型或外部服务。

| 部署形态 | 检查 | 截图 | 结果 |
| --- | ---: | ---: | --- |
| local | 77 | 76 | 通过 |
| standalone | 77 | 76 | 通过 |
| cluster | 101 | 100 | 通过 |

合计 255 项检查通过，252 张截图。三轮均未出现未处理的页面异常、缺失 fixture API 响应、写请求或跨域请求。fixture 数据契约与源工作台编译测试另有 10 项通过。

覆盖 1440×1000、1024×768、390×844 三种视口的页面边界与横向溢出；工作台导航、管理分类、专家/技能页面、键盘焦点和命令菜单；知识来源请求失败后的刷新恢复；关闭工作台后焦点返回。

本次新增 Diff 浏览器验收：实际入口可达、读取变更、增删代码行、Agent/Provider/模型归因、切换会话后清理旧记录、无记录空态。三个部署形态的三种视口均完成这些检查。桌面与窄屏 Diff 截图已人工查看。

证据保存在 Git 忽略的构建目录：

- [汇总 JSON](../../platform/desktop/target/acceptance/2026-12-08/workbench-summary.json)
- [local 报告](../../platform/desktop/target/acceptance/2026-12-08/workbench-local/report.json)
- [standalone 报告](../../platform/desktop/target/acceptance/2026-12-08/workbench-standalone/report.json)
- [cluster 报告](../../platform/desktop/target/acceptance/2026-12-08/workbench-cluster/report.json)
- [桌面 Diff 截图](../../platform/desktop/target/acceptance/2026-12-08/workbench-local/desktop-diff-review.png)
- [窄屏 Diff 截图](../../platform/desktop/target/acceptance/2026-12-08/workbench-local/narrow-diff-review.png)
- [本机复现入口](../../platform/desktop/target/acceptance/2026-12-08/run-workbench-fixture.mjs)

标准入口为 `node platform/tools/ui-acceptance-fixture.mjs --fixture-mode local --output <新证据目录> --headless`，可用 `LUMO_PLAYWRIGHT_MODULE` 指向已安装的 Playwright。此次 bundled Playwright 默认查找的 Chromium 1234 不存在，而本机已有 Chromium 1255，因此通过现有依赖注入显式指定已安装浏览器，不下载或替换依赖。保存的本机入口接收 `<local|standalone|cluster> <新证据目录>`。

验收范围是共享工作台源码与确定性读取数据。原生 macOS 外壳、实际应用 sidecar、活服务和模型执行、写操作、原生设备动作、PDF/Excel 渲染需分别验证；这些结果不能替代桌面应用运行证据。

## 桌面打包范围复核

早期打包闭包审计阶段未运行 `build-runtime.mjs`，也未改写产品 bundle；当时使用实际工作台入口及对应 external、alias、插件配置，在内存生成 Host/Client bundle 并检查模块图：Host 937 个模块包含 Diff 采集器、Diff API 路由、ACP 发现、清单契约和 EngineHost；Client 351 个模块包含 Diff 面板、样式和真实 HTTP 读取代码。该阶段仅有已有的依赖 `import.meta` 及打包选项弃用警告。之后已完成实际桌面构建，生成 `darwin-x64`、runtime `1.2.3` 的 `Lumo Acceptance.app`；构建限制及实际包运行验收结果见[桌面构建与验收记录](../desktop-acceptance-2026-12-08.md)。

`agent-teams` 已处于桌面 TypeScript 打包清单，本次为真实源码编译测试增加 automation 插件、触发器、持久存储及路由输出断言。启动器测试验证 runtime-resilience 入口与跨包 control 依赖进入独立暂存目录。两组测试共 16 项通过。

桌面 local 装配 ACP 交互与目录发现；远程 `adapterExecution` 由服务器承载节点的 `subagent-host` 装配，不属于 local 桌面的执行角色。automation 源码进入桌面包，但执行仍需已配置的 Thread、owner registry、存储及控制面凭证。没有发现上述新增功能的打包遗漏。

Diff 浏览器检查使用实际工作台入口导航，在浏览器中填写会话 ID 并点击“读取变更”，由客户端请求隔离 HTTP 服务，再验证真实增删行、模型归因与切换会话行为；fixture 只替代 API 数据。它不验证真实采集器持久化和服务端权限，这两部分由独立测试覆盖。

内存打包审计与回归日志位于同一证据目录的 `bundle-closure-audit.log`、`bundle-closure-audit.mjs` 和 `orca-packaging-tests.log`。
