# CI 与正式发布

## 发布前检查

正式标签采用 `v` 加规范语义版本号，例如 `v2.0.1`。[版本检查脚本](../platform/tools/verify-release-version.mjs)会核对以下六个文件。版本不一致，或 [CHANGELOG](../CHANGELOG.md) 中缺少唯一且非空的对应小节，都会阻止正式构建。

| 范围 | 核对字段 |
| --- | --- |
| 平台 | `platform/package.json` 的 `version` 和 `platform/dsh-pin.json` 的 `lumoVersion` |
| 桌面 | `platform/desktop/tauri.conf.json` 的 `version`，以及该目录 `Cargo.toml`、`Cargo.lock` 中 `lumo-desktop` 的版本 |
| Helm | `platform/deploy/helm/lumo-platform/Chart.yaml` 的 `version` 和 `appVersion` |

从仓库根目录校验版本并预览发布正文。下次发布时只需调整第一行的版本号。

```sh
version=2.0.1
GITHUB_REF="refs/tags/v$version" node platform/tools/verify-release-version.mjs
bash .github/scripts/release-notes.sh "$version"
```

## 从标签到安装包

1. 推送正式标签后，[正文同步](../.github/workflows/changelog-release.yml)会提取该版本的更新日志，创建发布草稿或更新已有正文。
2. [发布工作流](../.github/workflows/release.yml)检查版本，选取带安装包的最近稳定版并验证升级与还原流程。若最新稳定版仅发布了说明或元数据，还会单独验证该版本的数据库升级与还原。基础 CI、集群验收、服务端与桌面构建共用 [dsh-pin.json](../platform/dsh-pin.json) 中的上游 SHA。仅定时的集群兼容性检查跟踪上游 `master`。
3. 四组任务全部成功后，发布任务汇总服务端产物与三种桌面安装包，生成 `lumo-release.json` 和 `LUMO-SHA256SUMS`，上传并核验后才公开 Release。看到 Git 标签或草稿时，仍需检查对应的 Actions 运行结果。

切换上游版本见[兼容矩阵](./dsh-compat.md)。恢复上一版本见[升级与回滚](./release-rollback.md)。

## 桌面签名模式与凭据

桌面安装包支持有发行证书和无发行证书两种构建。手动运行 `release` 工作流时，
`signing_mode` 可选 `auto`（默认）、`signed` 或 `unsigned`；推送正式 `v*` tag 时读取
Repository variable `LUMO_RELEASE_SIGNING_MODE`，未配置时使用 `auto`。

| 模式 | 每个平台的行为 |
| --- | --- |
| `auto` | 该平台全部签名输入均未配置时生成无发行证书包；输入完整且有效时签名；只配置部分或输入无效时失败 |
| `signed` | 要求该平台完整且有效的签名输入，缺失或无效即失败 |
| `unsigned` | 明确生成无发行证书包，忽略已配置的签名输入 |

`auto` 对 macOS 和 Windows 独立判断，因此可同时产出已签名的 Mac 包和无证书的 Windows 包。
模式只选择桌面签名方式；正式 tag 仍须通过完整基础 CI、集群验收和三平台桌面构建，
且全部使用本次解析的同一个 upstream SHA。

无发行证书安装器的文件名及 artifact 名带 `unsigned`，旁附的 `*.release.json` 仍记录
最终 SHA-256、下载字节、runtime 测量和平台/upstream 提交身份；
`signing.status` 为 `unsigned`，`signing.certificate` 为 `false`。
macOS 使用本地 ad-hoc 签名，包含 CUA helper，不执行 Developer ID 签名或 Apple 公证；
Windows 不执行 Authenticode 签名。系统可能提示无法验证开发者或未识别的发行者。

`signed` 模式或 `auto` 检测到签名输入时，需要以下对应平台的配置：

| 配置 | 类型 | 内容 |
| --- | --- | --- |
| `LUMO_MACOS_SIGNING_P12` | Secret | Developer ID Application 证书及私钥的 P12，单行 base64 |
| `LUMO_MACOS_SIGNING_P12_PASSWORD` | Secret | P12 密码 |
| `LUMO_MACOS_SIGNING_IDENTITY` | Secret | `Developer ID Application: 名称 (TEAMID)` |
| `LUMO_MACOS_NOTARY_API_KEY` | Secret | App Store Connect `.p8` 正文，保留换行 |
| `LUMO_MACOS_NOTARY_KEY_ID` | Secret | App Store Connect Key ID |
| `LUMO_MACOS_NOTARY_ISSUER` | Secret | App Store Connect Issuer UUID |
| `LUMO_WINDOWS_SIGNING_PFX` | Secret | Windows Code Signing 证书及私钥的 PFX，单行 base64 |
| `LUMO_WINDOWS_SIGNING_PFX_PASSWORD` | Secret | PFX 密码 |
| `LUMO_WINDOWS_TIMESTAMP_URL` | Repository variable | RFC 3161 时间戳 HTTP(S) 服务 |

Mac 的 Developer ID Application 证书通过 Apple Developer 获取，并与对应私钥一起导出为 P12；
公证 API Key 从 App Store Connect 获取。Windows 使用代码签名证书及对应私钥导出的 PFX。
证书、私钥和密码保存为上表的 Repository secrets，不提交到仓库。

选择签名后，`prepare-release-signing.mjs` 在 runner 临时目录创建隔离 Keychain 或导入 `CurrentUser\My`。P12/PFX 密码由子进程环境读取，不写入命令参数；`.p8` 只通过私有临时文件提供。原始文件在 setup 的 finally 中删除，构建后的 always 步骤删除 Keychain/证书。工具错误不回显可能含凭据的输出。

Windows 先以 `EphemeralKeySet` 解析 PFX，拒绝预存同指纹证书、已有私钥公钥复用和非唯一 signer。
完整证书集合与受保护的预存指纹先写入公开回执；修改证书仓库前再次检查碰撞，原子更新导入状态。
部分导入或返回值异常会立即按完整计划清理本次证书，带私钥时显式 `-DeleteKey`。
清理失败保留回执供 always 步骤重试；不会删除回执中受保护的预存证书。
真实 Windows Certificate Provider、证书导入和私钥删除，以及 Mac ACL、签名、公证和时间戳服务，
仍须在对应 runner 验证，故障 fixture 不提供该原生证明。

有发行证书的产物另外保留签名/公证回执。两种产物均保留 runtime 体积、安装器 SHA-256 及平台/upstream 提交身份。体积缓存只来自成功构建的实测报告；没有旧报告时明确 bootstrap，仍执行绝对预算。已有基线时执行同目标平台增长预算。

## Go 活依赖与执行证据

每个 Go 模块使用独立 CI runner 的 PostgreSQL 与 Redis；Registry 启动固定源码构建的 MinIO，Usage Ledger 启动仓库约定的 RocketMQ 5.3.1 broker/proxy。依赖变量分别为 `LUMO_TEST_PG_DSN`、`LUMO_TEST_REDIS_DSN`、`LUMO_TEST_REDIS_ADDR`、三项 `LUMO_TEST_S3_*` 和 `LUMO_TEST_RMQ_ENDPOINT`。

测试用 `go list ./...` 冻结包集合，`go test -count=1 -json` 产生逐事件证据。验证器要求每个发现的包完成，拒绝测试 skip、失败、空执行、重复执行或终态、不完整报告和包集合不匹配。Go 的“包无测试文件”只在该包确实输出 `[no test files]`、未执行测试时单列，不能冒充测试通过。Governance、Session Control、Scheduler、Flows、Registry、Collaborator 和 Rate Limit 开启 race。

集群精选验收同样使用严格 Go JSONL 和 Vitest JSON 验证，不再用 PASS 文本行或“至少一个用例通过”作为完成判据；增加 Session Control 和 Rate Limit，并要求 Redis 两种地址形式。环境模板为 `platform/deploy/acceptance.env.example`。

## 本地验证入口

```sh
node --test platform/tools/__tests__/*.test.mjs
node platform/tools/verify-go-test-report.mjs /path/go-tests.jsonl --packages /path/go-list.txt
bash -n platform/deploy/acceptance-cluster.sh
```

正反例覆盖发布依赖缺失、SHA 漂移、失败旁路、报告造假、包遗漏、测试跳过、重复终态及签名凭据清理。GitHub hosted run、正式证书与全拓扑环境的实际执行结果另行记录，不能由这些合同测试推断。

基础 CI 同时编译 Node、浏览器及两套 eval 入口，执行全部 deploy Python 合同测试，
并以固定 `playwright@1.58.2` 与匹配 Chromium 运行 headless 源码工作台验收。
平台任务固定在该版本支持的 `ubuntu-24.04`；`ubuntu-latest` 切换到26.04后，
Playwright 的浏览器与系统依赖安装器会拒绝执行，因此不使用浮动 OS 标签。
该浏览器证据标识为源码 fixture，与目标部署、模型、原生系统验收分别记录。

## 全新 checkout 的准备与依赖就绪

从仓库根目录按[固定上游步骤](../README.md#准备固定上游源码)准备干净的检出。使用 Node 24.22.3、Corepack、原生编译工具链及对应工作区的 pnpm。以下按 [CI 的 build-client 作业](../.github/workflows/ci.yml)列出平台类型检查与浏览器验收前的准备命令。进入正确的工作目录后再启动 pnpm，确保上游使用 11.28.5、平台使用 11.7.0。

```sh
(
  set -e
  (cd deepseek-harness && corepack pnpm install --frozen-lockfile)
  cd platform
  corepack pnpm install --frozen-lockfile
  node dsh-overrides/build-host.mjs ../deepseek-harness
  node dsh-overrides/build-client.mjs ../deepseek-harness
  cd ../deepseek-harness
  corepack pnpm --dir packages/client/ui-primitives exec tsdown
  corepack pnpm --dir packages/client/ui-theme exec tsdown
  corepack pnpm --dir packages/client/ui-slots exec tsdown
  corepack pnpm --filter @deepseek-ai/dsh-client-ui-renderer run bundle
)
```

接下来按目标运行[平台检查](../README.md#测试与贡献)或[浏览器验收](./workbench-verification.md#本地运行)。完整 CI 还需准备技能快照、文档依赖和相应的测试服务。桌面包按[桌面构建手册](../platform/desktop/README.md#构建)准备原生依赖。

`platform/upstream/skills/` 是忽略提交的快照目录。基础 CI 在安装文档 Python 依赖前，
先执行 `upstream/install-components.sh --snapshots-only`，按 `skill-sources.json` 的固定
提交重建快照及 PPT Master 的 `requirements.txt`；此模式不创建桌面 venv 或安装原生组件。
之后仍使用隔离 venv、平台 constraints、wheel-only 安装、`pip check` 和必要模块导入检查。

Host与Client是不同的 TypeScript 编译图。基础 CI 在Host构建之后调用
`dsh-overrides/build-client.mjs`，在独立暂存树应用现有 Lumo 覆盖层，按Client聚合配置的
项目引用及桌面客户端发现规则生成声明，再仅将各包的 `lib/types` 产物投影到依赖解析目录。
这样平台浏览器及评测入口可读取 sidebar、conversation 和文档预览的实际覆盖层 API。
工具不编译聚合中的测试/脚本，不用类型断言或忽略诊断绕过缺失声明；生成前后都核对上游
源码洁净，已有 Host bundle 保留。

平台与 Registry 的 MinIO 就绪探针绕过代理，并在120秒重试预算内接受启动期连接重置后重试；
持续不健康仍失败。回归从空快照目录执行实际引导脚本，校验固定提交，并用本机 HTTP 服务
验证连接重置后的恢复和持续503的有界失败。

## 三平台文件数预算的实测校准（2026-11-10）

首次三平台报告来自[发行运行42655744891](https://github.com/Lumonote/lumo-harness/actions/runs/42655744891)。
以下原始 JSON 保留下载内容；三个构建均因文件数超过初始80,000上限而失败。
源码为 `aa17da51ad72eb05059f940c1da1dc8919d2e414`，上游为
`fcc0ad462172522aaf5c93a7b2e01f6b9f0b0159`。

| 目标及原始报告 | artifact ID | 文件数 | 内容字节 | 校准上限 |
| --- | ---: | ---: | ---: | ---: |
| [Windows x64](verification/runtime-size-win-x64-2026-11-10.json) | 13691809215 | 90,510 | 1,801,629,977 | 99,561 |
| [macOS ARM64](verification/runtime-size-darwin-arm64-2026-11-10.json) | 13693928151 | 89,660 | 1,734,024,459 | 98,626 |
| [macOS Intel](verification/runtime-size-darwin-x64-2026-11-10.json) | 13694171870 | 89,010 | 1,769,954,201 | 97,911 |

原先统一的80,000文件初始上限未经三平台实测；各目标仅 Node 依赖和技能就超过它。
各目标绝对文件数预算分别按实测值加10%余量校准。2 GiB总字节、各组件字节上限和
已有成功基线的10%增长限制均继续执行。
这些报告来自运行时暂存完成、预算拒绝之后的失败构建，不证明安装器构建、签名或安装验收成功；
顶层组件计数也不能证明某个依赖包可安全删除。
