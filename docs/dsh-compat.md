# dsh 兼容矩阵

Lumo Harness 不 fork、不修改 dsh（第一铁律）。为了让发布可以复现，正式发版、CI 和手动验收都**钉在一个不可变的 dsh commit 上**，只有夜间的 `cluster-acceptance`（schedule 触发）会跟着 `master` 跑，用来提前发现兼容问题。

- 唯一的钉版来源：[`platform/dsh-pin.json`](../platform/dsh-pin.json)
- 解析与升级入口：[`platform/tools/resolve-upstream-ref.mjs`](../platform/tools/resolve-upstream-ref.mjs)
- 发版产物会记录实际使用的上游 SHA：`source-evidence/upstream-commit.txt`、`dsh-commit.txt`

## 矩阵

| Lumo Harness | dsh tag | dsh commit | 验证状态 | 已知问题 |
|---|---|---|---|---|
| 2.3.0（待发布）/ 当前发布输入 | `dsh-v0.3.0-rc.4` | `22a53e17f6b4c38096bfa655da76c46f2f9887b3` | 沿用 2.0.1 的上游版本 | 正式发布前仍需完整 CI、集群和桌面打包验收 |
| 2.0.1（上游固定于 2026-12-22） | `dsh-v0.3.0-rc.4` | `22a53e17f6b4c38096bfa655da76c46f2f9887b3` | ⚠️ 部分验证，覆盖层、Host 构建、258 个客户端声明项目、TS 静态检查及浏览器验收通过 | 尚未完成全量 CI、集群和桌面打包验收 |
| 1.2.3（2026-11-19） | `dsh-v0.2.3-alpha.2` | `4b399c39a6d1479cd84ca591b4d7c88e24d38a96` | ⚠️ 部分验证：2026-12-10 固定 pin 覆盖层 34/34；隔离 pin 副本的 224 个客户端声明项目与 TS 静态门禁通过 | 未完成本轮全量 CI、空缓存发行构建、真实集群和桌面包验收；全量 Vitest 有环境错误，见下文 |
| 当前 dev（2026-12-03 兼容修复，未改 pin） | — | `841f76d3c51966375ebed9b25512ebce4ac02079` | ⚠️ 部分验证：对应源码归档的只读 overlay 检查通过；同一套覆盖层 8 文件、71 项测试通过 | 已修复用户报告的三个锚点失配；完整 CI 与该版本桌面产物仍待验收 |
| 前瞻候选（2026-12-10，本地 master） | `dsh-v0.2.3-alpha.4` | `da0d9842537f4ce472691d53ad9467eaa5a0b0a8` | ⚠️ 覆盖层兼容检查通过；候选覆盖层 34/34 | 不是发布 pin；完整平台构建、全量回归、集群与桌面验收未完成 |
| ≤1.2.2 | 跟随 `master`（没有钉版） | 不可考 | — | 2026-10：本地停在 `dsh-v0.2.1-alpha.1`，CI 拉到的 master 改了 `stream-server.ts`，导致 Windows 打包时锚点失配 |

验证状态的含义：✅ 全量 CI、集群验收和桌面打包都通过；⚠️ 部分验证；❌ 已知不兼容。

### 2026-12-22 升级至 0.3.0-rc.4

本次锁定官方候选发布标签对应的提交。上游使用 Node `24.22.3` 和 pnpm `11.28.5`，平台继续使用 pnpm `11.7.0`。两个工作区均已验证冻结安装。

- 新版将会话记录和存储拆到独立包。恢复流程先校验复制日志，再通过 `SessionData` 恢复会话并保留继承边界。使用临时 PostgreSQL 和 Redis 验证会话日志和子代理，329 项通过，15 项 MinIO 冷归档测试未运行。
- 新版通过浏览器模块加载器提供 UI 组件。完成 Host 和客户端声明构建后，按 CI 顺序打包 `ui-primitives`、`ui-theme`、`ui-slots` 和 `ui-renderer`。验收使用实际组件、样式和字体资源。
- Lumo UI 插件的 217 个测试文件共 1,871 项全部通过，工具测试 112 项通过。Playwright 主界面 101 项、群组 68 项和项目工作台验收通过。三个窗口尺寸均覆盖变更行归因提示、切换会话和空记录状态。

### 历史验证记录

2026-12-09 补充：当前 dev 在固定 alpha.2 的本地隔离目录完成平台全量回归（4187 通过、0 失败、387 跳过）、工具测试与客户端声明/装配检查。复用了本机依赖和 Host 产物，没有完成空缓存发行构建、真实集群与桌面包验收，因此仍为“部分验证”。具体输入与边界见[续开发验证](./continuation-verification-2026-12-09.md)。当日尚未验证 alpha.4；该候选于 12 月 10 日单独检查，结果见下文。

2026-12-10 补充：覆盖层测试默认从 `platform/dsh-pin.json` 读取正式输入；设置 `LUMO_UPSTREAM_REF` 才检查候选提交。固定 alpha.2 覆盖层 34/34，候选 alpha.4 覆盖层 34/34；`check-compatibility.mjs` 对 alpha.4 检查了 6 个登记包、7 个变更文件，所有锚点匹配。固定 pin 隔离副本重新生成 224 个客户端声明项目，TS 静态门禁通过。

当日全平台 Vitest 实际结束为 462 通过、82 失败、53 跳过；22 个测试文件报告失败，共有 38 个运行错误，包含沙箱禁止本地监听（`EPERM`）、GitHub/DNS/超时及 NSIS 下载 504。不能据此宣称全量通过，也不能把所有错误归因于产品代码。当前工作区直接执行 TS 静态门禁时，守卫和服务端项目类型检查通过，客户端类型检查因 alpha.4 未导出 `PdfDataPreview`、`ExcelDataPreview` 而失败；这是与发布 pin 输入不一致，固定 pin 隔离副本的门禁结果才代表正式构建输入。未设置 `LUMO_TEST_PG_DSN`，真实迁移/存储并发与重启验证、空缓存发行构建、真实集群和桌面包仍待验收。当前仍为“部分验证”；步骤见[当前完成状态与发布验收清单](./current-readiness-2026-12-10.md)。

用户手动拉取上游后再次复核：只读检出的 `HEAD` 与 `origin/master` 均为 `da0d9842537f4ce472691d53ad9467eaa5a0b0a8`，工作树干净；候选兼容检查与 34 项覆盖层测试再次通过。该结果记录的是本地拉取后的 ref，不代表远端之后没有新提交。

## 2026-12-03 覆盖层兼容修复

模型目录兼容普通会话默认值和带地址的子会话默认值两种布局；未知投影继续保留当前选择，不会把子会话的空选择替换为普通会话默认模型。原生分阶段插件启动保留上游代码，先等待隔离域提供方完成，再创建其他插件；每项创建失败仍由原生错误隔离处理。完整已知锚点仍逐个验证，缺失错误处理、改变重复创建保护或出现重复布局都会拒绝。

在 macOS、Node `v22.22.2`、Vitest `4.1.11` 上实测：

- 基线 `1fb8faa` 的覆盖层可重新复现用户报告的同三个锚点失配；修复后两个源码版本均通过 `check-compatibility.mjs`，均为 6 个登记包、7 个变更文件。
- 固定版本：`cd platform && node node_modules/vitest/vitest.mjs run dsh-overrides/__tests__ --maxWorkers=2`，8 文件、71 项通过，0 失败、0 跳过。
- 失败版本归档：同命令设置 `LUMO_DSH_SOURCE_ROOT=/private/tmp/lumo-dsh-ci-841f76d3`，8 文件、71 项通过，0 失败、0 跳过。包括执行模型选择补丁，以及实际执行保留的插件启动片段，验证等待次序、每项只创建一次和可选插件失败隔离。
- `git diff --check -- platform/dsh-overrides docs/dsh-compat.md` 通过；项目内 `deepseek-harness/` 与测试源码副本均无已跟踪变更。

失败版本的本地测试输入为已缓存的源码归档，其根目录和 PAX `comment` 都标记完整上游 SHA `841f76d3c51966375ebed9b25512ebce4ac02079`，归档 SHA-256 为 `8dc687a37941c16cbdd4e67b759feb48b616d49448f62cf3bc483f076d244ca1`。已逐项比较归档与副本的 24,539 个文件/符号链接，无差异。为了让检查脚本读取提交内容，副本使用测试提交 `9602903e209e51da23800cf0d2a6f303c42ce86e`；这是本地快照提交，不能作为上游 SHA。临时目录仅用于复现，不是发布输入或长期依赖。

## 升级流程（bump）

```sh
# 1. 拿到候选 commit（上游 master，或某个 dsh-v* tag 对应的 SHA）
node platform/tools/resolve-upstream-ref.mjs --latest
# 2. 在 deepseek-harness/ 之外准备一次性候选仓库；不得在跟踪 master 的只读检出中 checkout
git clone --filter=blob:none https://github.com/deepseek-ai/deepseek-harness.git /private/tmp/dsh-candidate
git -C /private/tmp/dsh-candidate fetch --tags origin master
git -C /private/tmp/dsh-candidate checkout --detach <sha>
# 3. 只读兼容检查与候选覆盖层测试
node platform/dsh-overrides/check-compatibility.mjs /private/tmp/dsh-candidate
LUMO_DSH_SOURCE_ROOT=/private/tmp/dsh-candidate LUMO_UPSTREAM_REF=<sha> \
  node platform/node_modules/vitest/vitest.mjs run platform/dsh-overrides/__tests__/overlay.spec.ts
# 4. 在 CI 的 upstream_ref 输入中验证完整候选构建；全部验收通过后才更新 pin 并提 PR
node platform/tools/resolve-upstream-ref.mjs --bump <sha> <tag>
# 5. 确认只读跟踪检出仍干净
git -C deepseek-harness status --porcelain -uno     # 必须没有输出
```

想临时用某个 commit 跑 CI：手动触发 workflow，在 `upstream_ref` 里填 `master` 或完整的 40 位 SHA。
