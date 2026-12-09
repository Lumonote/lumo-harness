# 群组与待补功能续开发验证

日期：2026-12-09。承接 [12 月 8 日缺口复核](./current-development-gap-review-2026-12-08.md)。本记录覆盖当前未提交工作区；没有创建提交、发布应用或向外部仓库发出 PR。

## 当前功能状态

| 原缺口 | 当前实现 | 剩余边界 |
| --- | --- | --- |
| P1-1 自动化运维、P1-4 CI 上下文、P2-4 Bot 记忆 | binding 归档/轮换/预算/回执核对、同项目记忆登记与撤销、受控 GitHub CI 诊断已接线；见[专项记录](./automation-gap-completion-2026-12-08.md) | 真实 GitHub/Vault/外部账户联调未执行；不承诺任意工具任务自动恢复 |
| P1-2 工作区成果、P1-3 Diff 审阅 | 原生/ACP 工作区成果清单、版本快照、多个差异块、评论及任务提案归档已接线；见[专项记录](./worktree-review-completion-2026-12-08.md) | 提案归档不等于代码合入或发布授权；未向真实 GitHub/GitLab 发布 |
| P1-5 创作成果 | 服务端状态、文件版本、内容摘要、附件归档、历史读取和原生会话恢复入口已实现 | 本地目录捕获需要执行节点可读；跨设备真实生成/编辑尚待验收 |
| P2-1 群组能力匹配 | 场景必需/优选能力参与默认引擎选择，前后端校验与实际会话握手衔接 | 以引擎明确声明与握手为准；仍需真实第三方引擎验收 |
| P2-2 远程 ACP 续跑 | 保存会话标识与回执，通过 `loadSession` 继续，权限请求回传父会话用户 | 不支持把原生 sandbox、persona、toolFilter、恢复种子直接映射到 ACP；系统休眠恢复未验收 |
| P2-3 共享容量 | PostgreSQL Provider 冷却及 Adapter 并发/RPM 准入、固定节点约束已实现；见[专项记录](./shared-capacity-completion-2026-12-08.md) | 仍需真实多节点部署与供应商限流演练 |
| 群组布局 | 输入区、成员面板、工具与委派展开、窄窗口布局已修复 | 浏览器验收使用真实组件与确定性数据；不等同于桌面壳内真实模型协作 |

## 本轮修复

1. **并发续跑不能终止正在执行的 ACP 会话。** 原实现首次请求按 child ID 加锁，续跑按会话 ID 加锁，竞争请求失败后的清理会终止原会话。现在先校验会话身份、工作区、父会话和运行状态，再取得按归属与会话划分的锁；新会话创建后也登记会话锁，只有取得所有权的调用执行清理。
2. **缓存审批仍须核对当前权限。** 同 ID 的重复权限回调在复用结果前重新授权，检查父任务取消和请求过期。撤权或取消之后不能复用先前的允许结果。
3. **更新六处过时测试输入。** 可编辑引擎明确声明 `codeEdit`；创作交接等待服务端登记后提交；菜单验收补充创作历史/自动化接口；宿主替身只在声明的依赖存在时执行注入。保留实际组件、断言及生产端的能力/持久化校验。
4. **拆分 Scheduler 任务准入。** `PlaceTask` 和 `QueueTask` 移至 `internal/store/task-admission.go`，保留事务与错误行为。`store.go` 从 72026 字节降到 60343 字节，修复大文件守卫超限，没有提高 baseline。

前两项均先复现失败再修改：同一组回归从 3 项失败变为全部通过。并发用例检查原会话持续运行、仅执行一次 prompt 且最终正常结束；审批用例检查已答复后撤权与取消。

## 创作与续跑实现说明

`creative-lifecycle.ts` 通过现有 Storage KV 和 Attachments 保存记录，不以浏览器缓存作为权威状态。创作登记为 preparing；服务端核对匹配的会话消息、轮次、成功工具事件及清单后读取真实文件，形成 source/preview/export 分组的不可变版本。文件摘要、大小及附件引用随版本保存，失败编辑保留已有版本。路径越界、符号链接、读取期间变化、空文件、超限与归档失败均拒绝完成登记。

`/lumo/api/creative-history` 及 reconcile/resume/content 接口逐次检查会话归属。未加载的原生会话经持久化读句柄打开并关闭；历史恢复接入原生会话加载器。集群要求 KV 的原子 CAS。PostgreSQL 专项使用真实文件附件，关闭并重建服务/存储实例后再次读取，验证版本保留、用户隔离及两个写入者只有一个 CAS 成功。

`room-adapter-capabilities.ts` 只消费明确能力，不从角色文案或 Skill 名称推断工具权限。场景必需能力由服务端补全，执行时再检查对应会话握手。远程 ACP 用 `LUMO_ADAPTER_STATE_PATH` 保存恢复索引，续跑绑定原父会话、引擎及工作区；已完成 request ID 返回已完成提示，不能重放工具。测试覆盖重新创建 EngineHost 后加载相同会话，以及权限原选项的回传与过期拒绝。

## 验证结果

| 检查 | 实际结果 |
| --- | --- |
| 全平台 Vitest，固定 DSH 输入 | **479 文件通过、55 文件跳过；4187 项通过、0 失败、387 跳过** |
| 工具门禁 | **108 通过、0 失败、1 显式跳过**；再设 `LUMO_REMOTE_HEALTH_TEST=1` 单独补跑健康检查，**1/1 通过**，109 项均已有执行证据 |
| `check-changed --scope=ts --static` | 通过：guards、服务端类型、客户端类型、agent-teams/knowledge 评测类型 |
| UI 声明及浏览器 bundle 装配 | 通过：真实声明产物、实际打包客户端的 VM 激活 |
| 群组浏览器验收 | **21/21 通过**；1440×1000、900×760、390×844；页面异常、缺失 fixture 读取和意外请求均为 0 |
| 创作成果与 Diff 评论 PostgreSQL 专项 | **2/2 通过**，0 跳过；独立本机 PostgreSQL 16.4 |
| Connector gateway / Flows / LLM gateway | 各模块 gofmt、build、vet、`go test ./...` 通过，配置专用 PG |
| Scheduler | gofmt、build、vet、`go test ./...` 通过，包括真实 PG 集成测试及固定节点/共享容量回归 |
| 工作区 guards、空白和上游只读检查 | 通过；原有迁移登记/颜色等警告保留；上游 tracked 文件无修改 |

全量之后仅补正创作测试回执的字段形状（`baseSeq/versions`），对应 `client.spec.tsx` 再跑 **25/25 通过**；未再修改生产 TypeScript。Scheduler 文件拆分在其最终 Go 门禁中验证。

387 项跳过未计为通过，其中创作与 Diff 的 2 项另在有 PG 的专项中实际执行。其余外部服务、真实模型及系统平台条件未在本轮补齐。Go 测试未输出逐项跳过清单，不将模块通过推断为所有可选外部服务均已验证。

### 构建输入与复现

本机原 `deepseek-harness/` 是干净的 `dsh-v0.2.3-alpha.4`，平台依赖却指向此前的 alpha.2 临时构建；其预览组件声明缺少平台导出，工作区直接跑桌面声明门禁仍会失败。本轮没有修改上游源码或切换其 checkout。

验证使用 `/private/tmp/lumo-pinned-validation-20261209`：真实 Git checkout 固定到 `platform/dsh-pin.json` 的 `4b399c39a6d1479cd84ca591b4d7c88e24d38a96`（`dsh-v0.2.3-alpha.2`）；复制平台工作区、根文档及 CI 配置，并将工作区包链接统一到该固定版本。复用本机已安装第三方依赖及 Host 构建产物，通过现有 `buildLumoClientArtifacts` 在独立 stage 重新生成 224 个客户端声明项目；工作区上游与验证用上游均保持 tracked 文件干净。

这是固定版本的本地回归，**不是从空缓存安装依赖并完成发行打包的证明**。执行环境为 macOS、Node 22.22.2、Vitest 4.1.11；没有据此升级 alpha.4 兼容矩阵或宣称满足上游全部发行环境要求。

```sh
# 在上述隔离目录 platform/ 执行
node node_modules/vitest/vitest.mjs run --maxWorkers=2 --testTimeout=30000 --hookTimeout=30000
node --test tools/__tests__/*.test.mjs
node tools/check-changed.mjs --scope=ts --static
# 配置独立测试 PostgreSQL 后
node node_modules/vitest/vitest.mjs run \
  dsh-plugins/lumo-ui/__tests__/creative-lifecycle.pg.spec.ts \
  dsh-plugins/session-log/__tests__/diff-comments.pg.spec.ts
```

原工作区的 Go 门禁通过 `check-changed --scope=go` 跑到 Scheduler 时遇到依赖下载 EOF；从镜像补齐锁定的 `x/text@v0.29.0` 和 `x/sync@v0.17.0` 后，单独重跑 Scheduler 完整门禁通过。没有改 Go 版本约束或依赖版本来绕过失败。

本机详细日志与截图归档至忽略目录 [`platform/desktop/target/acceptance/2026-12-09/continuation`](../platform/desktop/target/acceptance/2026-12-09/continuation/)：`lumo-pin-full-vitest-final-20261209.log`、`lumo-pin-tool-tests-20261209.log`、`lumo-pin-static-gate-20261209.log`、`lumo-continue-pg-tests-20261209.log`、`lumo-scheduler-final-gate-20261209.log`、`lumo-health-final-20261209.log`、`lumo-client-final-20261209.log`、`group-ui/group-ui-acceptance.json`。初次隔离全量遗漏根文档/CI 配置导致的 7 项失败及 1 个收集失败，在补齐原始输入后的全量结果中已消失。

## 后续验收

剩余工作主要是部署环境证据：固定发行工具链与完整桌面打包；真实 GitHub 失败到修复再到检查通过；第三方 ACP 的持续会话与人工审批；真实多成员群组产物与跨设备编辑；多节点限流/恢复；macOS、Linux、Windows 电源事件。上述验收不能用本轮 fixture 或协议替身的通过结果替代。
