# 2026-12-08 桌面构建与验收记录

`Lumo Acceptance.app` 已构建成功，目标为 `darwin-x64`，runtime 版本为 `1.2.3`。实际包启动与 UI 冒烟的 6 项检查已通过，源码功能、Rust 和隔离工作台测试均有独立通过证据。实际包验证限于下述范围，不等于所有外部集成均已完成端到端验收。

本次测试不使用 Codex 建立产品群组或团队，不发送模型请求。工作台 fixture 中的群组、会话和 Diff 记录均为隔离测试数据；页面导航与截图不创建真实群组。

| 验证层次 | 当前结果 | 可以证明的范围 | 证据 |
| --- | --- | --- | --- |
| macOS 应用构建 | 成功 | release 可执行文件及 `.app` 生成；存在下述可选组件限制 | [构建日志](../platform/desktop/target/acceptance/2026-12-08/build.log) |
| Rust 测试 | 114 通过，0 失败、0 忽略 | 原生模块的单元和隔离集成行为 | [Rust 日志](../platform/desktop/target/acceptance/2026-12-08/rust-tests.log) |
| 功能回归 | 7 个 Vitest 文件、41 项通过 | 所选功能测试的行为与契约 | [功能测试日志](../platform/desktop/target/acceptance/2026-12-08/feature-tests.log) |
| 源码工作台浏览器验收 | 255 项通过，252 张截图 | 真实工作台源码与确定性 HTTP fixture 的交互和布局 | [浏览器汇总](../platform/desktop/target/acceptance/2026-12-08/workbench-summary.json) |
| fixture 数据与工作台编译契约 | 10 项通过 | 隔离数据和共享工作台编译入口 | [fixture 测试日志](../platform/desktop/target/acceptance/2026-12-08/fixture-tests.log) |
| 打包闭包与 staging 回归 | 16 项通过 | automation、Diff、ACP 与 runtime-resilience 相关编译产物进入对应闭包 | [打包测试日志](../platform/desktop/target/acceptance/2026-12-08/orca-packaging-tests.log) |
| 实际包验收脚本规则 | 13 项通过 | 参数、独立目录、摘要校验、请求分类和脱敏；不是应用运行结果 | [脚本测试日志](../platform/desktop/target/acceptance/2026-12-08/desktop-acceptance-tests.log) |
| 实际 `.app` 启动及 UI 冒烟 | **6 项通过** | 真实 runtime、鉴权、首次引导、分类与 Diff 入口、观察期、退出后的空会话审计 | [最终实际包报告](../platform/desktop/target/acceptance/2026-12-08/packaged-app-complete/report.json) |

这些测试来自不同层次和运行批次，数量不应相加后当作一轮完整端到端测试。

## 构建产物与限制

应用位于 [Lumo Acceptance.app](<../platform/desktop/target/release/bundle/macos/Lumo Acceptance.app>)，使用独立 identifier `io.lumo.desktop.acceptance`。runtime 清单记录 Node `v24.22.3`、1,896 个包，生成时间为 `2026-12-08T08:56:19.944Z`（北京时间 16:56:19）。

工作台 `client.js` 的 SHA-256 为 `ce582ed4917dc6a2f45afee8f7429b115b1310db3aeb41ab1edf7731fcd8c42e`。实际包验收脚本在启动前比对文件字节与清单，拒绝缺失、摘要不一致或符号链接文件。

本次产物存在以下明确限制：

- 可选 Computer Use helper 编译失败，当前 Swift 工具不支持构建命令中的 `--scratch-path`。清单标记 `computerUse.available: false`，相关可选包已省略；此包不具备已验收的 Computer Use 能力。
- `onnxruntime-node` 缺少 `darwin-x64` 原生 binding，构建保留 `onnxruntime-web` WASM fallback，并禁用原生推理。此次测试未证明实际推理性能或模型运行结果。
- 应用采用 ad-hoc 签名，未执行 Apple 公证；这是本机验收构建，不是已公证分发产物。

上述状态来自[构建日志](../platform/desktop/target/acceptance/2026-12-08/build.log)与[包内清单](<../platform/desktop/target/release/bundle/macos/Lumo Acceptance.app/Contents/Resources/runtime/runtime-manifest.json>)。

## 隔离工作台浏览器结果

| 部署形态 | 检查 | 截图 | 结果 |
| --- | ---: | ---: | --- |
| local | 77 | 76 | 通过 |
| standalone | 77 | 76 | 通过 |
| cluster | 101 | 100 | 通过 |

三种形态均覆盖 1440×1000、1024×768、390×844 视口，包含导航、管理分类、键盘焦点、命令菜单、读取失败后的恢复，以及工作台关闭后的焦点返回。Diff 检查通过真实 UI 发出请求，验证增删行、Agent/Provider/模型归因、会话切换清理与空态。每轮均为零未处理页面异常、零缺失 fixture 响应、零写请求与零跨域请求。

fixture 只替代服务端数据，前端使用实际工作台源码。它不能证明真实 Diff 采集器持久化、服务端权限、实际应用 sidecar 或原生 WKWebView 的显示效果。详细记录和截图见[工作台浏览器验收](review-evidence/2026-12-08-desktop-ui-acceptance.md)。

## 实际包最终证据

验收入口 [desktop-acceptance.mjs](../platform/tools/desktop-acceptance.mjs) 启动 `.app` 内实际二进制，等待独立目录中的握手，再让 Chromium 访问该真实回环 runtime；不替换 API 响应。正常产品 identifier 和已存在的验收数据目录会被拒绝。token 不写入报告，也不导出浏览器存储状态。

最终一轮于北京时间 **2026-12-08 17:47:13** 完成，报告状态为 `passed`，进程退出码为 0。6 项检查全部通过：

1. 真实包生成新的握手文件并提供 HTTP 服务；未鉴权访问返回 401。
2. token/cookie 交换后，真实 `/lumo/api/overview` 返回 local 模式。
3. 通过真实按钮确认预览说明、关闭账号引导和侧栏提示，没有填写凭据或开始登录。
4. 打开管理工作台并点击“本机状态”，确认当前分类与 Diff 审阅区域；未填写会话时“读取变更”按钮禁用。
5. 导航后观察 5 秒，原生壳与 runtime 仍存活，工作台无错误提示，浏览器未出现未处理脚本异常。
6. 进程退出后检查全部持久化会话投影：共 1 个空会话，无模型/工具活动、无团队任务、无排队任务，token 与成本均为 0。

最终 `pageErrors` 和未知 `blockedRequests` 均为空。按设计隔离了 3 次空会话恢复请求、1 次登录凭据地址读取和 1 次外部价格目录读取；这些请求均已中止，不属于成功接口验证。工作区默认初始化同样受门禁约束，是否触发取决于原生壳与浏览器启动时序。允许的 POST 只包括核实后的读取、内存 inspect 清单和固定版本的预览说明确认。

浏览器请求门禁不覆盖原生 WKWebView。原生启动自动初始化了独立 acceptance 目录内的默认工作区与空会话，这些元数据不代表创建产品群组。退出后的投影审计证明本轮持久化记录没有模型/工具或团队任务活动；没有通过 Codex 建立群组进行测试。外部默认工作区目录经只读检查仍为空，创建和修改时间为 2026-11-02，未发现本次新增写入。

本轮 `processCleanup: true`、`dataCleanup: true`，所属进程与新建数据目录均已清理。正式 `/Applications/Lumo.app` 和 `io.lumo.desktop` 数据未作为验收目标。此前失败轮次保留了证据：最初的 POST 规则过严，随后分别遇到预览说明和账号引导遮罩；现已修正验收脚本并通过最终重跑。失败数据归档名称为 `io.lumo.desktop.acceptance.{first,second,third,fourth}-run-20261208`，与正式数据分离。

截图：[管理工作台](../platform/desktop/target/acceptance/2026-12-08/packaged-app-complete/management.png)、[本机状态](../platform/desktop/target/acceptance/2026-12-08/packaged-app-complete/management-category.png)、[Diff 空态](../platform/desktop/target/acceptance/2026-12-08/packaged-app-complete/diff-review-empty.png)。另通过原生窗口实际点击验证了工作台、技能管理和技能中心导航；该观察没有作为 Chromium 截图的替代证据。

复现要求和命令见[实际 macOS 桌面包启动冒烟](desktop-packaged-acceptance.md)。自动化截图来自 Chromium 连接真实 runtime，原生 WKWebView 仅做上述导航观察；模型调用、真实群组协作、桌面操作权限、系统休眠恢复、活 CI 平台回调和外部数据库/对象存储仍不在本次实际包冒烟范围内。

证据存放在 Git 忽略的 `platform/desktop/target/acceptance/2026-12-08/`。失败运行的原始 runtime 日志和握手文件可能含私有配置，仅保留于独立数据目录，不作为公开验收附件。

收尾复核：`codesign --verify --deep --strict` 通过；可执行文件为 x86_64；`git diff --check` 通过；上游 `deepseek-harness` 跟踪文件无修改，仍为 `dsh-v0.2.3-alpha.2`。
