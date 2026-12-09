# dsh 兼容矩阵

Lumo Harness 不 fork、不修改 dsh（第一铁律）。为了让发布可以复现，正式发版、CI 和手动验收都**钉在一个不可变的 dsh commit 上**，只有夜间的 `cluster-acceptance`（schedule 触发）会跟着 `master` 跑，用来提前发现兼容问题。

- 唯一的钉版来源：[`platform/dsh-pin.json`](../platform/dsh-pin.json)
- 解析与升级入口：[`platform/tools/resolve-upstream-ref.mjs`](../platform/tools/resolve-upstream-ref.mjs)
- 发版产物会记录实际使用的上游 SHA：`source-evidence/upstream-commit.txt`、`dsh-commit.txt`

## 矩阵

| Lumo Harness | dsh tag | dsh commit | 验证状态 | 已知问题 |
|---|---|---|---|---|
| 1.2.3（2026-11-19）/ 当前 dev | `dsh-v0.2.3-alpha.2` | `4b399c39a6d1479cd84ca591b4d7c88e24d38a96` | ⚠️ 部分验证：2026-12-03 只读 overlay 兼容检查通过；覆盖层 8 文件、71 项测试通过 | 本轮未重跑完整 CI、集群验收和桌面打包；1.2.3 的历史限制见 CHANGELOG |
| 当前 dev（2026-12-03 兼容修复，未改 pin） | — | `841f76d3c51966375ebed9b25512ebce4ac02079` | ⚠️ 部分验证：对应源码归档的只读 overlay 检查通过；同一套覆盖层 8 文件、71 项测试通过 | 已修复用户报告的三个锚点失配；完整 CI 与该版本桌面产物仍待验收 |
| ≤1.2.2 | 跟随 `master`（没有钉版） | 不可考 | — | 2026-10：本地停在 `dsh-v0.2.1-alpha.1`，CI 拉到的 master 改了 `stream-server.ts`，导致 Windows 打包时锚点失配 |

验证状态的含义：✅ 全量 CI、集群验收和桌面打包都通过；⚠️ 部分验证；❌ 已知不兼容。

2026-12-09 补充：当前 dev 在固定 alpha.2 的本地隔离目录完成平台全量回归（4187 通过、0 失败、387 跳过）、工具测试与客户端声明/装配检查。复用了本机依赖和 Host 产物，没有完成空缓存发行构建、真实集群与桌面包验收，因此仍为“部分验证”。具体输入与边界见[续开发验证](./continuation-verification-2026-12-09.md)。工作区 alpha.4 源码保持只读，不能由本轮结果推断其兼容性。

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
git -C deepseek-harness fetch --tags && git -C deepseek-harness checkout <sha>
# 2. 只读兼容检查，再跑平台测试
node platform/dsh-overrides/check-compatibility.mjs deepseek-harness
corepack pnpm -C deepseek-harness install && corepack pnpm -C deepseek-harness run build
corepack pnpm -C platform typecheck   # 以 platform/package.json 实际脚本为准
corepack pnpm -C platform test
# 3. 改写 pin，在上面的矩阵里加一行，然后提 PR（CI 会在新的 pin 上跑）
node platform/tools/resolve-upstream-ref.mjs --bump <sha> <tag>
# 4. 确认 dsh 树是干净的
git -C deepseek-harness status --porcelain -uno     # 必须没有输出
```

想临时用某个 commit 跑 CI：手动触发 workflow，在 `upstream_ref` 里填 `master` 或完整的 40 位 SHA。
