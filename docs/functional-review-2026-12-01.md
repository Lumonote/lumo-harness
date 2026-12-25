# 功能深度核验记录

日期：2026-12-01（Asia/Shanghai）。范围：现有全平台测试、控制面 Go 模块、桌面 Rust、部署配置与浏览器关键写入交互。

## 本轮修复

1. **异步保存关闭错误的专家编辑表单。** 保存 A 后切换到 B，A 的响应曾无条件关闭 B 的表单，丢失 B 的草稿。现在按提交时的实际表单实例判断是否关闭；关闭后重新打开 A 时保留新草稿，并同步已保存的修订号，避免下一次提交使用旧修订。新增两个回归用例，修复前均失败、修复后通过。
2. **异步删除关闭错误的专家编辑表单。** 删除 A 期间转去编辑 B，删除响应曾读取旧闭包中的编辑对象并关闭 B。现在根据响应到达时的当前编辑对象决定是否关闭。新增回归用例，修复前失败、修复后通过。
3. **打包加载测试夹具依赖遗漏。** computer-use 的依赖已在 package.json 声明，但打包测试手工维护的依赖子集漏掉了 session、llm 等新增导入。测试现在从声明读取依赖根，和实际打包器的方式一致。首轮全量测试复现失败，修复后在禁用 TypeScript 支持的独立 Node 进程中成功加载并验证权限状态。未修改插件的实际依赖或上游源码。

实现位于 `platform/dsh-plugins/lumo-ui/src/client/index.tsx`；回归位于 `platform/dsh-plugins/lumo-ui/__tests__/expert-skills-menu.spec.tsx` 与 `platform/desktop/__tests__/packaged-computer-use.spec.ts`。

## 最终验证结果

| 检查 | 结果 | 证据 |
| --- | --- | --- |
| 全平台 Vitest | **440 个文件，3,967 项通过，0 失败、0 跳过** | `/tmp/lumo-functional-20261201-final-vitest.json` |
| 全平台证据门禁 | 通过；核对实际执行、失败、跳过、报告一致性 | `/tmp/lumo-functional-20261201-final-evidence.log` |
| 其中 UI 套件 | 144 个文件、1,271 项通过 | 同全平台报告，按 `lumo-ui/` 路径筛选 |
| Go 控制面 | **16 个模块、125 个包，2,352 项通过（含子测试），0 失败、0 用例跳过** | `/tmp/lumo-functional-20261201-go-summary.json` |
| 桌面 Rust | **106 项通过，0 失败、0 忽略** | `/tmp/lumo-functional-20261201-rust-2.log` |
| 构建、安装器、守卫与归档 Node 测试 | 111 个不同用例通过；初轮 109 通过、1 跳过，随后启用实际 HTTP 健康检查并补跑 PG 归档共 2 项通过 | `/tmp/lumo-functional-20261201-node.log`；补跑终端输出 |
| 部署门禁 | 10 个 `deploy/*-verify.sh` 全部通过 | `/tmp/lumo-functional-20261201-*-verify.sh.log`；Helm 组合以 `/tmp/lumo-functional-20261201-helm-combinations-final.log` 为准 |
| 浏览器功能 | **12 组交互通过**，0 未处理页面异常、0 意外外部/写入请求 | `/tmp/lumo-functional-20261201-browser-final/report.json` |
| 类型检查与工程守卫 | `typecheck`、`typecheck:client`、`guard`、`git diff --check` 均通过 | 最终命令退出码 0；守卫仍有既有体积/颜色警告 |
| 上游只读约束 | porcelain 无输出，版本为 `dsh-v0.2.3-alpha.2`，无 dirty 后缀 | 最终 Git 检查 |

全量 Vitest 启用了 PostgreSQL、Redis、MinIO、鉴权 HTTP 代理、规模检查及 PDF/Office 解析器。覆盖内容包括聊天与会话、Agent 与协作、专家与技能、知识库与附件、鉴权与权限、项目与预算、任务与恢复、连接器、桌面打包和 computer-use 的软件边界。真实模型推理及真实操作系统控制不包含在上述通过结论中。

Go 覆盖 collaborator、connector-gateway、edge-gateway、flows、governance、heartbeat、llm-gateway、observability、projects、ratelimit、registry、scheduler、session-control、storageledger、terminal-gateway、usage-ledger。每个模块的原始 JSONL 均保留；通过 `go list ./...` 获取预期包集合，并使用仓库 `verifyGoTestReport` 校验全部包完成且无用例跳过。两个补跑报告中仅把 `go: downloading` 诊断行从校验输入移出，原始日志未改写；无测试文件的包与跳过测试分别处理。本轮 Go 使用 `-count=1`，未启用 race detector。

部署检查覆盖告警、集群注册、镜像、端口、CORS、网关路由、Helm 组合、Helm 基础结构、集群探针与 RocketMQ 启动恢复。Helm 组合检查包含渲染结果结构和反例；本机无 kubeconform，未执行其 Kubernetes schema 校验。未向 Kubernetes 部署。

## 浏览器操作

使用实际工作台源码和可见 Chromium，接口边界由隔离内存状态模拟；默认只读夹具仍拒绝真实写入。检查：

- 空表单必填验证、并发数范围验证。
- 创建失败保留输入，重试成功更新列表。
- 编辑失败保留输入，重试提交正确修订并更新列表。
- 保存响应延迟时切换专家，当前草稿保留。
- 二次确认删除、删除响应延迟时切换专家，当前草稿保留。
- 真实 IntersectionObserver 自动分页、分页失败保留旧结果、重试下一页。
- 搜索收窄、安装失败重试与安装状态、空结果与清空恢复。
- 390px 窄屏完成创建，页面无横向溢出。

脚本：`/tmp/playwright-test-lumo-functional.js`，通过 `TARGET_URL` 配置目标。最终截图：`/tmp/lumo-functional-20261201-browser-final/mobile-created.png`。此前三尺寸只读布局验收也已核对原始报告：local 71 项、cluster 92 项通过，分别位于 `/tmp/lumo-style-review-20261201-local-browser-4/` 和 `/tmp/lumo-style-review-20261201-cluster-browser-2/`。

早期浏览器脚本两次超时分别来自错误提示包含重试按钮而精确匹配失效、空状态文案未包含 `SkillHub` 前缀。请求记录和截图证明 UI 已正确显示，修正定位器后通过，没有为这些测试错误修改产品代码。

## 环境问题与处理

- 首轮无依赖运行：3,603 通过、1 失败、342 跳过。为避免把跳过当作通过，使用已有镜像启动了任务专属 PostgreSQL（含 pgvector）、Redis、MinIO 和 RocketMQ，数据放在临时内存目录。
- 首次带依赖运行：3,960 通过、4 跳过。跳过项缺少 PDF/Office Python 库，改用项目现有 `.build/ci-46256264502/python/bin/python3` 后补测通过；最终全量报告已包含它们，零跳过。
- 3 个 Go 模块初次缺少缓存依赖。下载并校验 go.mod/go.sum 已锁定版本后补跑通过，未更改模块清单。
- RocketMQ 临时容器随机映射端口，但 proxy 返回 `127.0.0.1:8081` 广播地址；gRPC 日志明确显示该地址连接拒绝。增加仅回环的临时转发到任务容器后，发布、消费、重复投递去重、批次失败不标记、异常消息拒收等测试通过。未修改消息客户端或放宽测试断言。
- Helm 组合测试缺少 PyYAML；在项目测试虚拟环境补充 CI 固定的 `PyYAML==6.0.2` 后通过。

复现全平台测试的核心参数（端口取各自隔离实例实际映射）：

```sh
LUMO_TEST_PG_DSN='<isolated-postgres-dsn>' \
SESSION_LOG_TEST_REDIS='<isolated-redis-url>' \
OBJECT_STORE_TEST_ENDPOINT='<isolated-minio-endpoint>' \
OBJECT_STORE_TEST_CREDS='<test-only-access:secret>' \
LUMO_AUTH_PROXY_TEST=1 LUMO_RUN_SCALE_REVIEW=1 \
LUMO_PPT_PYTHON='<python-with-fitz-openpyxl-pptx>' \
pnpm exec vitest run --maxWorkers=2 --testTimeout=30000 --hookTimeout=30000 \
  --reporter=default --reporter=json --outputFile=/tmp/new-platform-vitest.json
node tools/verify-platform-test-report.mjs /tmp/new-platform-vitest.json
```

## 尚未通过真实部署核验的范围

现有 `lumo-platform-*` 部署仍不健康：检查时 PostgreSQL、Redis、MinIO、RocketMQ、Nacos、OPA 处于停止状态，API bundle 与两个 DSH 容器持续重启。日志显示 PostgreSQL/Redis 连接失败；另有可选 `@yejiming/dsh-data-agent@0.1.3` 与 DSH `0.2.3-alpha.2` 不兼容、`dsh-superagent` bundle 无法解析。可选插件安装失败会被跳过，不能据此把它当作主进程重启的唯一原因。

本轮保留该部署原状，未执行风险豁免、恢复真实任务、调用付费模型或访问第三方业务账号。要完成真实部署端到端验收，仍需恢复其依赖并确认兼容插件、宿主入口、模型配置和实际账号。

隔离 UI 没有原生宿主完整运行时；primitive 按钮样式为近似夹具样式，部分宿主图标资源缺失。真实宿主的主题、原生侧栏、OS 权限和电脑操作、Windows 行为、PDF/Excel 浏览器查看器，以及外部 OAuth/模型/业务服务联动仍需单独实机验证。单元/集成测试通过不等于这些功能已经完成真实环境认证。

本轮临时容器和回环服务在记录完成后清理，仅移除本轮测试数据；原有部署及用户数据保持原状。临时目录证据由系统管理，长期保存时应归档上述报告和截图。
