# Lumo Desktop 桌面操作与构建手册

Lumo 桌面安装包自带 DeepSeek Harness、Node 和本机存储。日常使用无需自行编译，也无需启动 Docker。在线推理、下载技能和连接服务器仍需相应的网络与账号。

[下载安装](#下载安装与首次运行) · [备份与回退](#备份升级与回退) · [连接团队服务器](#本机与服务器模式切换) · [本机接单](#本机接入分布式服务器) · [启动排障](#启动排障) · [源码构建](#构建) · [桌面伙伴](#lumo-桌面伙伴)

## 下载安装与首次运行

1. macOS 和 Windows 用户打开 [GitHub Releases](https://github.com/Lumonote/lumo-harness/releases)，选有对应安装包的版本。若只有版本说明和元数据，换用有完整资产的稳定版。
2. 下载对应安装包、同版 `LUMO-SHA256SUMS` 与安装器旁的 `*.release.json`。把下表中的示例文件名替换为实际名称，在下载目录运行校验。对照清单中**同名文件**的 SHA-256，不一致时停止安装。名称带 `unsigned` 的包缺少发行证书签名，核对[签名状态](../../docs/ci-release-contract.md#桌面签名模式与凭据)后再决定是否使用。

| 系统 | 选包和校验 | 安装方式 |
| --- | --- | --- |
| macOS | 从「关于本机」确认芯片，Apple Silicon 选 arm64，Intel 选 x64。终端执行 `shasum -a 256 "Lumo.dmg"` | 打开 DMG，将 `Lumo.app` 拖入「应用程序」，再从那里启动 |
| Windows x64 | 选 NSIS 安装器。PowerShell 执行 `Get-FileHash -Algorithm SHA256 -LiteralPath '.\Lumo.exe'` | 运行 EXE，按向导完成安装并启动 |
| Linux x86_64 | 独立的 Ubuntu 24.04 构建与验收流程，使用 `.deb` 和旁附的 `.deb.sha256` | 见 [Linux 构建、验证及限制](../../docs/linux-desktop.md)。常规桌面发布工作流只包含上两行的三种架构 |

**首次运行**

1. 启动 Lumo，等启动页进入工作台。从侧栏打开 **环境与连接**，确认当前环境为 **本地单机**。在 **新会话** 中按提示配置模型服务或登录账号，发送一句简短的测试消息。查看回复后重启，确认能从历史中再次打开这条记录。
2. 需要操作项目时，在 **对话与群组** 里检查本机工具、登录状态和项目目录。普通对话与外部命令行工具分别配置身份，详见[本地工作台指南](../../docs/guide/local-agent-workbench.md)。

[![本机聊天与终端选择、执行工具和项目文件夹](../../docs/guide/assets/workbench/chat-mode.png)](../../docs/guide/assets/workbench/chat-mode.png)

*图中是独立 Agent 工作台的演示数据。选择「聊天」或「终端」后，先核对项目文件夹，再启动工具。[两种布局的菜单对照](../../docs/guide/local-agent-workbench.md#找到正确入口)*

## 备份升级与回退

**升级安装版、运行同标识的调试版前都应备份。** 先阅读[版本说明](../../CHANGELOG.md)，记录现用版本并保留对应的可信安装器。已经接入团队任务的设备先在「本机接入」暂停接单，确认执行中任务归零。保存编辑内容和终端任务结果，从菜单栏或系统托盘选择 **退出 Lumo**。退出会结束本地运行时和受管设备进程。

| 系统 | 默认应用数据目录 |
| --- | --- |
| macOS | `~/Library/Application Support/io.lumo.desktop/` |
| Windows | `%APPDATA%\io.lumo.desktop` |
| Linux | `$XDG_DATA_HOME/io.lumo.desktop/`，未设置时通常是 `~/.local/share/io.lumo.desktop/` |

1. **备份。** 完全退出后，用系统备份工具将整个目录保存为单独的加密副本并保留权限。检查副本中的 `lumo.sqlite`、`dsh/` 和 `runtime/`，以及使用过的 `development-memory/`、`desktop-pet.json`、`server-book.json` 等。目录可能包含私钥、凭据与会话原文。请勿将副本放入公开仓库、工单或共享盘。项目源文件、外部 CLI 自有数据和服务器数据需分别备份。
2. **升级。** 安装同平台、同架构的新包，核对本机环境、已有会话、技能和项目绑定。先做只读检查，确认工具与授权仍正确后再恢复接单。切回服务器前核对账号和目标项目。
3. **回退。** 若新版本无法启动或旧数据异常，先退出应用，把升级后的数据目录另存。恢复相匹配的旧安装包和升级前的完整副本，避免新旧数据库、会话和配置混用。重启后重复上述检查。升级后新增的文件和会话需另行核对。换机时请联系管理员重新激活设备，避免将同一 `managed-device/` 私钥用于多台设备。服务器数据库按[服务端回退流程](../../docs/release-rollback.md)处理。

## 本机与服务器模式切换

在侧栏打开 **环境与连接**，也可从 **设置 → 管理工作台 → 服务器连接** 进入。按目标选择入口。

[![当前环境、切换到服务器模式和协作账号分别位于服务器连接面板的上中下三个区域](../../docs/guide/assets/workbench/servers.png)](../../docs/guide/assets/workbench/servers.png)

*回环地址只表示本次演示的本机服务。团队地址由服务器管理员提供。*

| 目标 | 操作与结果 |
| --- | --- |
| 打开团队工作台 | 点 **切换到服务器模式**，添加名称和地址并保存。对相应地址点 **登录并连接**，在隔离的服务器窗口进入团队账号。浏览器版使用新标签页 |
| 回到本机 | 点远端侧栏的 **服务器模式 · 返回本地**，或在 **工作模式** 菜单选择 **返回本地模式**。快捷键为 macOS `⌘⇧L`、Windows `Ctrl+Shift+L`。本机数据和进程保留，暂时切换会隐藏服务器窗口 |
| 切换账号 | 服务器窗口可通过 **工作模式 → 退出此服务器账号** 注销，企业登录可选 **使用系统浏览器企业登录**。关闭服务器窗口或退出应用后需重新登录 |
| 让服务器使用本机工具 | 在本地窗口进入 **协作账号**，按[本机接入步骤](#本机接入分布式服务器)单独登录、绑定、授权和激活。仅打开团队工作台不会开启接单 |

服务器地址只填协议、主机和必要的端口，如 `https://lumo.example.com:8443`。不要附加路径、账号或令牌。只有本机回环允许 HTTP，例如 SSH 隧道的 `http://127.0.0.1:4173`。服务器窗口使用隔离的登录 Cookie，无本机文件、桌宠和原生 IPC 权限。

本地协作连接默认限制访问私网地址。内网部署需让本机服务进程读取 `LUMO_PRIVATE_SERVER_ORIGINS`，按逗号列出获准的完整 HTTPS 来源，包含非默认端口。配置后重启应用。确认目标主机解析与证书有效，详见[服务器部署说明](../deploy/README.md)。

## 启动排障

从菜单栏或系统托盘点 **查看运行时日志**，在应用数据目录查看 `runtime.log` 的最近一次启动记录。分享日志前删去凭据、URL 参数、个人路径和对话内容，切勿上传 `runtime/web-url`。

| 现象 | 处理方法 |
| --- | --- |
| 启动页长时间等待、白屏或报错 | 核对安装包架构、日志中的运行时路径和失败阶段。完成修复后点 **重试启动**。本机优先使用回环端口 3080，被占用时自动换端口 |
| 工作台可打开，模型没有回复 | 先区分内置普通会话与外部工具。前者检查模型配置和凭据，后者在 **工具与模型** 重新检测并检查 CLI 登录 |
| 终端组件加载失败 | 在当前页重试。仍失败时核对安装包与版本，源码构建同时检查 `node-pty` 对应的宿主架构和组件安装日志 |
| 「运行时退出，请重启应用」 | 保存未发送的内容，完全退出后重启。看到「本机服务暂时离线」时先等重连，核对结果后再决定是否重发 |
| 已登录但设备不接单 | 检查项目授权、接单开关、执行账号与 Realm，以及设备通道和运行器两项状态，详见[本机接入](#本机接入分布式服务器) |

## 运行边界

Rust/Tauri 壳启动本地 DSH Web worker。`lumo.sqlite` 保存平台状态，`dsh/` 保存 DSH 配置和会话，`runtime/skills` 保存安装的技能。桌面壳设置 `LUMO_DEPLOYMENT_MODE=local`，并从子进程环境中移除 PostgreSQL、Redis、Nacos、MinIO 和连接器网关地址。本机工作台独立运行，服务器模式使用远端服务。

启动页等待 Loader 装配完成后，由平台 UI 插件通过上游 `webserver/entry-url` 事件取得
允许自动打开的浏览器登录入口，再以 `0600` 权限原子写入壳指定的 `web-url` 握手文件。
入口由鉴权插件提供；没有浏览器入口或装配失败时不发布握手文件。升级 DSH 后需验证
这条握手链路；新版已将入口发布从 `connection.authenticatedUrl()` 移至上述事件。

**工作台打开后只有原生菜单。** 如果插件页点名 `@lumo/dsh-platform-ui`，并提示
`cannot get property "root" without inject`，失败的是当前页面的客户端激活。旧版 UI 用
`ctx.root ?? ctx` 取得根上下文，新版 Cordis 在读取左侧时就会抛错，后面的导航、工作台和主题都没有注册。
重新启用服务端插件或清理 SQLite 不会更新这个脚本。安装包含修复的新构建，完全退出旧进程后重新打开。
排查重复安装时，对照实际启动路径下 `runtime/node_modules/@lumo/dsh-platform-ui/lib/client.js`；
新构建的 `runtime-manifest.json` 记录 `workbenchClient.sha256`。生成安装包前会执行已复制的客户端脚本，检查导航、工作台、主题和样式。

| 形态 | 打包入口 | 存储 | 中间件 | 适用范围 |
| --- | --- | --- | --- | --- |
| 本地单机 | 本目录 Tauri | SQLite | 无 | 个人工作台、本机 Agent、离线技能 |
| 服务器单例 | [单例 Compose](../deploy/compose.standalone.yml) | PostgreSQL | Redis / MinIO / RocketMQ / Nacos | 单服务器团队服务 |
| 服务器集群 | [集群 Compose](../deploy/compose.cluster.yml) + [Helm](../deploy/helm/lumo-platform) | PostgreSQL | Redis / MinIO / RocketMQ / Nacos | 跨用户委派、桌面节点、弹性调度 |

## 构建

### macOS 源码预览

以下命令均从仓库根目录执行。首次构建需要网络。参考[桌面发布工作流](../../.github/workflows/release.yml)准备 Git、Xcode、Rust stable、Tauri CLI `2.11.2`、Go `1.25.x`、uv 和完整 Node `24.22.3`（含 Corepack 与 `include/node`）。确保 `pnpm` 可用，并由 Corepack 根据所在工作区选择版本。需要安装 Tauri CLI 时运行 `cargo install tauri-cli --version "=2.11.2" --locked`。

**第一步，准备固定的上游源码。** 仅在仓库根目录没有 `deepseek-harness/` 时执行下面两行。已有检出时跳过此段，保留原有修改。

```sh
git clone https://github.com/deepseek-ai/deepseek-harness.git deepseek-harness
git -C deepseek-harness checkout --detach "$(node platform/tools/resolve-upstream-ref.mjs)"
```

核对以下两条 SHA 相同，最后一条命令无输出。若不符，先在新的工作目录准备所需提交，见[兼容矩阵](../../docs/dsh-compat.md)和[固定版本](../dsh-pin.json)。

```sh
node platform/tools/resolve-upstream-ref.mjs
git -C deepseek-harness rev-parse HEAD
git -C deepseek-harness status --porcelain -uno
```

**第二步，安装依赖和组件。** 上游使用 pnpm `11.28.5`，平台使用 `11.7.0`。在上游工作区内安装依赖，随后由[组件脚本](../upstream/install-components.sh)在平台工作区执行冻结安装、准备技能快照、PPT 虚拟环境和原生依赖。选用 uv 管理的 Python，避免将本机绝对动态库路径写入包中。

```sh
(cd deepseek-harness && corepack pnpm install --frozen-lockfile)
uv python install 3.13
export LUMO_PPT_BOOTSTRAP_PYTHON="$(uv python find 3.13)"
bash platform/upstream/install-components.sh
node platform/tools/doctor.mjs
```

确认[环境诊断](../../docs/doctor.md)的必要检查通过。纯桌面开发无需启动 PostgreSQL、Redis、MinIO 或 Docker，服务探测警告可按目标判断。若编译机切换了架构，重新运行组件脚本并核对原生依赖警告。

**第三步，构建并预览。** 先关闭已安装的 Lumo，并完成[备份](#备份升级与回退)。

```sh
(cd platform/desktop && cargo tauri build --debug --bundles app && ./preview-local.sh)
```

[预览脚本](./preview-local.sh)用调试应用加载当前仓库的 `local-runtime.sh`。已有调试应用时可直接运行 `./platform/desktop/preview-local.sh`，改过 Rust 壳或打包资源则重新构建。预览脚本打印的 SQLite 路径只反映脚本环境。[桌面壳](./src/main.rs)启动子进程时会用 `app_data_dir()` 重设 `LUMO_SQLITE_PATH`、`DSH_HOME` 和运行状态目录。调试包和安装包使用相同应用标识时会共享数据。需要独立验收时使用[专用标识的打包验收流程](../../docs/desktop-packaged-acceptance.md)。

### macOS 产物与缓存

macOS 调试应用位于 `platform/desktop/target/debug/bundle/macos/Lumo.app`。Tauri 构建前会自动执行
`platform/desktop/build-runtime.mjs`，把自包含 Node、DSH CLI、Web 前端、SQLite 后端和 Lumo 本地
插件放进 `Lumo.app/Contents/Resources/runtime`；因此解压后双击应用即可看到实际工作台，
不依赖当前 checkout、pnpm 或开发机上的 Node。应用数据和 SQLite 文件仍保存在系统应用
数据目录，且不连接服务器中间件。

预览和正式打包共用 `platform/desktop/build-upstream.mjs`：在 Lumo 暂存目录执行上游原生
`pnpm run build --scope artifacts --serial`，由上游决定 Native、Typert、Host、Desktop、Client
和 Web 的依赖顺序。Lumo 不再自行拼装一套基础包编译步骤。构建机 Node 必须满足上游
`package.json` 的 engines，并包含 `include/node` 开发头文件；当前基线为 Node 24.22.3。

成功构建后写入 `platform/.build/deepseek-harness/.lumo-upstream-build.json`，以原生版本、覆盖层、
Node/系统架构、公开客户端环境和全部基础产物的摘要校验复用。只改 Lumo 插件、启动页或图片，
会跳过基础构建，刷新插件与品牌资源后打包；原生输入变化、产物缺失或内容被改动时重新构建。
失败不写成功记录。依赖目录独立，复用已安装的上游依赖，并关闭 pnpm 在构建前自动重复安装。
`deepseek-harness/` 的源码和锁文件保持原样，仅将生成的 `lib/` 和 Web `dist/` 投影回去，
供平台插件及仓库预览读取。更新图片后再次构建即可，无需清空基础缓存。

Docker 同样调用上游原生 artifacts 构建入口。基础层只接收上游源码、锁文件和既有覆盖层；
Lumo 插件、配置、启动图片在后续层构建与覆盖。本机 `lib/`、桌面暂存目录和 Python 虚拟环境
被 `.dockerignore` 排除，避免一次桌面构建让 Docker 基础层失效。缓存回归测试已纳入
`(cd platform && node --test tools/__tests__/*.test.mjs)`。

打包时会使用内置 Node 打开 SQLite 内存数据库，校验原生扩展 ABI。若开发机依赖来自旧
Node，使用该依赖自带的官方 `prebuild-install` 在 Lumo 暂存副本中下载目标扩展，并再次
执行查询验证。旧间接依赖没有预编译包时，沿用它的 `node-gyp rebuild` 回退路径。通过验证的
二进制按包版本、Node 版本、系统和架构缓存，不修改上游安装目录。

同一 checkout 的 runtime 构建共用 `platform/.build/desktop-runtime.lock`，从准备快照到
产物落盘期间只允许一个构建进程运行。重复启动会显示持锁进程的 PID 并退出，避免同时
清理、复制 `lumo-runtime/` 导致 `ENOTEMPTY` 或产物缺失。正常退出及可处理的中断会
释放锁；强制结束进程后若有残留锁，确认所有构建已停止，再删除该锁目录并重新构建。

### 发行安装器

在与目标匹配的宿主上执行对应命令。macOS 先准备上述工具链、固定上游源码及可重定位的 Python。Windows x64 需安装 Git Bash、Rust MSVC 工具链、Visual Studio C++ 构建工具、WebView2，以及上述 Node、Corepack、Go、Tauri CLI 和 uv。总入口会按目标安装组件，手动安装 Windows 组件时需传 `--target win-x64`。

```sh
# macOS Apple Silicon
./platform/build.sh --targets darwin-arm64
# macOS Intel
./platform/build.sh --targets darwin-x64
```

DMG 输出至 `platform/desktop/target/release/bundle/dmg/`。Windows x64 在 Git Bash 中执行下列命令。

```sh
./platform/build.sh --targets win-x64
```

依赖与组件已准备好时，也可在 Windows 构建机的 `platform` 目录执行 `pnpm run desktop:win`。安装器位于 `platform/desktop/target/release/bundle/nsis/`。Windows 仅生成 NSIS 安装器，避免 WiX 在生成大体积 CAB 时失败。
这两个 Windows 入口共用 `build-windows.mjs`：先由 `tauri build --no-bundle` 准备
runtime 并编译，再由 `tauri bundle --bundles nsis` 生成安装包。官方下载遇到
HTTP 408/429/500/502/503/504 时，仅重试打包，最多三次，间隔 5 秒和 15 秒；
编译错误、摘要校验失败及 NSIS 脚本错误直接退出。工具仍由 Tauri 官方下载和校验，
保存在 `target/.tauri/`，release 按 Windows 架构及实际 Tauri CLI 版本缓存该目录。
Windows 包内使用 `runtime/lumo-runtime.cmd`、`node.exe` 和 `python/python.exe`，运行时不依赖
当前 checkout 或开发机上的 Node。

下载体积与安装占用需分开核对：DMG/NSIS 压缩运行时，展开后还包含 Node、Python、插件与技能素材，
大量小文件也会产生额外分配开销。可用 `python3 platform/desktop/audit-runtime-size.py /path/to/runtime`
从仓库根目录只读统计；加 `--hash-duplicates` 核对大文件副本。跨平台原因、历史样本和优化边界见
[安装体积排查](../../docs/desktop-installation-size-audit-2026-11-09.md)。

### 有证书与无证书打包

两种方式均可生成完整桌面安装器。无发行证书包的文件名及 artifact 名带 `unsigned`；
macOS 使用本地 ad-hoc 签名，若包含 CUA helper 则一并签名，不执行 Developer ID 签名或 Apple 公证；
Windows 不执行 Authenticode 签名。系统可能提示无法验证开发者或未识别的发行者。

本机构建默认 `LUMO_RELEASE_SIGNING_REQUIRED=0`，不要求发行凭据。
要明确生成无证书包并隔离继承的 Apple/CUA 签名配置，在仓库根目录指定：

```sh
LUMO_RELEASE_SIGNING_MODE=unsigned LUMO_RELEASE_SIGNING_REQUIRED=0 ./platform/build.sh --targets darwin-arm64
# Windows 构建机的 Git Bash 使用相同入口
LUMO_RELEASE_SIGNING_MODE=unsigned LUMO_RELEASE_SIGNING_REQUIRED=0 ./platform/build.sh --targets win-x64
```

GitHub Actions 的 `release` 工作流提供 `signing_mode`：`auto`（默认）按每个平台的输入独立选择，
没有该平台的任何签名输入时构建无证书包，全部完整且有效时签名，只配置部分或输入无效时失败；
`signed` 强制完整凭据；`unsigned` 明确忽略证书并构建无证书包。
推送正式 tag 时通过 Repository variable `LUMO_RELEASE_SIGNING_MODE` 选择相同三种模式，未配置时为 `auto`。
无证书模式同样执行正式 tag 的完整基础 CI、集群验收和三平台桌面构建，统一使用本次选定的 upstream SHA。
CI 的证书获取方式、Secret 字段和临时凭据清理见[CI 发布合同](../../docs/ci-release-contract.md#桌面签名模式与凭据)。

### 有证书签名与公证

本机有证书构建设置 `LUMO_RELEASE_SIGNING_MODE=signed` 和 `LUMO_RELEASE_SIGNING_REQUIRED=1`，
`before-build.mjs` 在昂贵构建前校验凭据，缺失时明确失败。

Mac 使用已有、已解锁 Keychain 内的 Developer ID Application 证书与 notarytool profile：

```sh
export LUMO_RELEASE_SIGNING_MODE=signed
export LUMO_RELEASE_SIGNING_REQUIRED=1
export LUMO_MACOS_SIGNING_IDENTITY='Developer ID Application: Your Company (TEAMID1234)'
export LUMO_CUA_SIGNING_IDENTITY="$LUMO_MACOS_SIGNING_IDENTITY"
export LUMO_MACOS_NOTARY_PROFILE='lumo-release'
# 使用独立 keychain 时，两处必须指向同一个绝对路径
export LUMO_MACOS_SIGNING_KEYCHAIN='/absolute/path/release.keychain-db'
export LUMO_CUA_SIGNING_KEYCHAIN="$LUMO_MACOS_SIGNING_KEYCHAIN"
./platform/build.sh --targets darwin-arm64
```

`make-dmg.sh` 自动从内到外签名 Mach-O 与嵌套 bundle，验证 helper 的 Developer ID、Team ID、
hardened runtime 和时间戳；helper 已在其官方构建器中签名，不再改动内容寻址包。
随后提交应用 ZIP 公证、只接受明确 `Accepted` 回执、staple 应用并做 Gatekeeper 校验，
生成 DMG 后再签名、公证、staple 和校验。Node 的 JIT/原生扩展所需 entitlements 单独提供，
没有给所有宿主二进制统一放宽。失败的命令不会输出签名/公证凭据诊断。

Windows 使用 `CurrentUser\\My` 内已导入、有效且含私钥和代码签名用途的证书：
设置 `LUMO_RELEASE_SIGNING_MODE=signed`、`LUMO_RELEASE_SIGNING_REQUIRED=1`、`LUMO_WINDOWS_CERT_THUMBPRINT` 和
`LUMO_WINDOWS_TIMESTAMP_URL`，可通过 `LUMO_WINDOWS_SIGNTOOL` 指定工具路径。
构建验证唯一当前 NSIS 产物，使用 SHA-256 摘要与 RFC3161 时间戳签名，再运行 Authenticode
验证。不接受 argv 上的 PFX 密码，也不会把本机证书导出到仓库。

有证书构建的应用公证/尺寸证据输出至 `target/release/release-evidence/<target>.json`。
两种安装器旁均有 `*.release.json`，记录实际签名状态、最终 SHA-256、下载字节、runtime 大小与版本，
以及平台/upstream 提交身份。无证书包记录 `signing.status: "unsigned"`、`signing.certificate: false`；
Mac 另记录 `notarization.status: "not-performed"`。有证书构建包含公证或签名回执。
这些脚本提供发行门禁；没有真实证书、Apple 服务及全新系统安装的成功证据时，不能宣称已完成实机验收。

### 运行时尺寸门禁与 Python 去重

桌面安装包、DSH 运行镜像和服务端压缩包共用[测试文件过滤规则](../tools/runtime-files.mjs)。
构建保留 SwiftPM 等编译器需要的测试目标，交付前从暂存树移除测试目录、用例、夹具及其工作区链接。
服务端同时排除上游仓库的回放快照、压力测试和基准测试，保留业务模块自己的快照和基准命令。
桌面插件的正式代码如果引用了测试文件，编译会直接报出依赖路径。
文件数、体积和服务端哈希均按过滤后的实际交付内容计算。

每次 runtime 构建都会生成 `target/runtime-size/<target>.json`，记录版本、当前仓库与上游 SHA、
文件数、链接数、内容/独占 inode 字节、可用时分配字节和顶层组件占用。它不跟随链接统计，
也不把 APFS clone 共享块当作已证实的可回收空间。
`runtime-size-budgets.json` 提供三平台的 2 GiB内容上限和组件上限；文件上限按2026-11-10
首次暂存产物各加10%余量校准：Windows 99,561、Mac ARM64 98,626、Mac Intel 97,911。
来源与原始报告见[CI合同](../../docs/ci-release-contract.md#三平台文件数预算的实测校准2026-11-10)。
该测量不证明安装器成功，也不承诺瘦身。设置 `LUMO_RUNTIME_SIZE_BASELINE=/path/previous.json`
可对同平台历史报告执行内容和文件数至多增长 10% 的门禁；目标不一致或报告畸形会失败。
需要调整绝对预算时，显式指定 `LUMO_RUNTIME_SIZE_BUDGET` 或审阅提交默认预算修改。
失败报告仍保留，CI 应上传，不以删除报告消除失败。

Python 复制只在 Mac 保留目标仍在包内、会被复制的相对文件链接；包内绝对链接和目录链接
实体化，包外链接、循环和包外残留链接拒绝。复制工具仅在调用者显式提供 `externalRoots` 时允许对应
外部树并实体化；桌面构建不开放任何外部树，嵌套链接仍检查边界。Windows 为 NSIS 兼容继续实体化。复制结果验证相对链接可重定位，
搬迁后执行入口已用独立进程 fixture 验证；实际 Tauri/DMG 搬迁保留链接、PPT/PDF 导入与签名仍需
三平台安装产物核对。PPT 图标和本地推理继续完整交付，未在没有消费支持时自动归档或删除。

## 桌面基础插件

### 电脑操作

电脑操作是可选插件。若打包时未能准备原生组件，界面会提示「此版本未安装电脑操作插件，其他功能可正常使用」。此时需更换包含该插件的构建，修改系统权限无法补装缺失的组件。

本地侧边栏「电脑操作」管理当前对话的桌面控制授权、占用状态和立即停止。先在插件页面
启用官方 Computer Use，使用 PTC 对话，再允许当前对话操作电脑。系统权限和逐应用授权
继续使用官方界面；打开状态面板不会触发系统授权。授权默认关闭，重启后重新确认。

macOS 原生 Provider 需要 macOS 14 及以上。macOS 构建会使用官方 Swift 脚本准备 release helper，并验证
架构、内容摘要和签名；构建机需要 Xcode/Swift 和 Python 3，最终用户无需安装开发工具。
默认 ad-hoc 签名，可设置 `LUMO_CUA_SIGNING_IDENTITY` 和可选的
`LUMO_CUA_SIGNING_KEYCHAIN`；有证书发行模式完成 Developer ID 签名与公证，
无证书发行模式保留 ad-hoc。系统权限与实际电脑操作仍须各自验收。
Windows 可通过 `LUMO_WINDOWS_CUA=1` 显式加载隔离 Provider，仍需在面板授权当前会话；
构建使用 Rust Job Object supervisor 与固定版本原生 SDK，跳过 Swift。原生桌面输入与截图
仍需在已登录的 Windows 设备上按[验收说明](../dsh-plugins/computer-use/README.md#windows-原生桌面验收)实测。

同一轮 Agent 独占桌面，停止时等待原生调用结束后才释放，不自动重放动作。详细配置、
验证范围与远程 Bot 边界见 [本机电脑操作记录](../../docs/computer-use-2026-11-08.md)。

### Lumo 桌面伙伴

光球直径上限 88 逻辑像素，收起窗口为 `168×160`；球体边界和位置固定，内部神经连线、细线与光点持续流动。点击动画只增强内部信号亮度，不缩放或移动整张图片。隐藏、拖动、操作忙碌及减少动态效果时停止帧循环。

桌面伙伴是与主窗口同时运行的独立透明悬浮窗，显示在操作系统桌面上。主窗口最小化后，
仍可点击 Lumo 图标打开助手、拖动改变位置；菜单栏／系统托盘的「显示桌面伙伴」可找回隐藏的桌宠。
默认置顶并在应用启动时显示，可在桌宠设置中调整；这里的「启动时显示」指随应用启动，
不修改操作系统的登录启动项。关闭整个应用会同时退出桌宠和本地 runtime。

收起时显示 Lumo 图标，轻盈浮动并响应点击。
遵循系统的减少动态效果偏好。助手提供新建对话、
查看任务、打开工作台和消息草稿入口。草稿交接会创建独立会话，不覆盖已有会话的输入；
工作台确认接收后才清空桌宠输入框，失败则保留。发送仍在工作台中完成。

桌宠资源通过壳内置的 `lumo-pet` 协议加载，不依赖本地 Web 服务先启动。状态标签展示本地
runtime 的启动、就绪或失败；运行失败时可定位日志。位置与显示偏好保存在应用数据目录的
`desktop-pet.json`，重新连接显示器后会把窗口约束到可见工作区。

桌宠命令仅接受本地桌宠窗口调用，工作台无需远程 IPC 权限；草稿通过壳内存中的交接协议
传递，不写入 URL、桌宠偏好文件或日志。任务入口读取本机会话运行状态，支持搜索和继续对话，
不要求集群服务。开发与验收记录见
[桌面伙伴开发记录](../../docs/desktop-pet-2026-11-08.md)。

**自建云工作台。** 在「桌宠 → 设置 → 云工作台」保存团队已部署的 HTTPS 地址，例如
`https://lumo.example.com:8443`。每台机器最多保存 12 个入口，支持改名和移除。选择后点
「在浏览器打开」，使用该服务器自己的账户登录。这个入口不依赖本地 runtime 就绪，
也不转发本机的登录令牌、工作区或项目记忆；实际部署步骤见[集群部署说明](../deploy/README.md)。

**开发工具与项目记忆。** 展开桌宠，选择工作空间，进入「开发工具」。macOS 可以在系统终端
新建或继续本机已安装的 Claude Code、Codex 和 Gemini CLI。Claude Code 新建时自动关联 ID；
Codex 用 `/status`、Gemini CLI 用 `/stats` 查看完整会话 UUID，再点「关联已有会话」。同一项目可关联多个
会话，恢复时按工具和所选 UUID 打开；首次输入、工具审批及原生对话历史均由相应 CLI 管理。
终端接受打开请求不代表 CLI 已登录或开发任务已完成。

进入面板会检查本机标准安装目录，也可点「重新检测工具」。未找到程序或当前平台不支持时，
只禁用对应启动操作，仍可关联会话、保存目标和导入记录。「筛选关联会话」可按备注名或部分 UUID 查找，
也可查看已归档会话。置顶和归档仅作用于此项目下所选工具的会话；归档保留导入历史，不停止原生终端，恢复后可继续同一 UUID。

项目目标、补记、会话关联和工具操作历史都保存在应用数据目录的 `development-memory` 下，
按工作区 ID 分开，重启后可继续读取。选择一个已关联会话，可导入它的 UTF-8 `.md` 或 `.txt`
记录（单文件最多 256 KiB）；全文及其来源会保留，重复导入相同版本不会增加条目。Lumo 不自动扫描
原生 CLI 的私有对话。「复制项目上下文」包含当前目标、全部长期记忆、最近 12 条记录摘要、最近一次开发笔记全文，
以及每个编码助手各自最近导入的一份交接全文。更早的记录仍可在项目历史中查看。

需要只带出部分内容时，展开「选择内容并交接」，勾选已保存的目标、长期记忆条目，或当前
所选会话最近一次导入的记录。点击「预览交接内容」核对完整 Markdown，再点「复制已预览内容」。
复制时会重新核对所选内容；目标、记忆或导入记录有变化时需重新预览。改变选择或切换项目会
清空预览。未勾选的记忆、补记、编辑器笔记和其他会话记录不会被带入这个交接内容。

「长期记忆」按项目保存协作偏好、反馈、项目约定和参考资料。每条可改名、编辑或移除；
下次复制上下文或向编辑器交接时使用当前内容。每个项目最多 64 条，每条正文最多 4000 字节。
「会话备注名」只改变 Lumo 的显示名称，清空即可恢复显示 UUID；搜索项目历史可匹配正文、
工具名和会话备注名，包括尚未展开的旧记录。分类和命名交互参考了 Gugu 的
[`assistantMemory.ts`](https://github.com/GUYI-AI/gugu/blob/474319f38d9bc0cb80e90c08833d38c3f81f479b/packages/core/src/shared/assistantMemory.ts)
和 [`renameSession.ts`](https://github.com/GUYI-AI/gugu/blob/474319f38d9bc0cb80e90c08833d38c3f81f479b/apps/desktop/electron/session/main/core/sessions/renameSession.ts)。

编辑器支持打开工作区、交接开发笔记或定位项目内已有文件的行号。可选 VS Code、VS Code Insiders、Cursor，
macOS 还可选择 Trae CN 和 Zed。编辑器保存的「开发笔记.md」会在下次读取或刷新项目记忆时导入；
同目录的「项目上下文.md」由 Lumo 在交接时生成。工具需安装在本机标准位置。

**跨设备长期记忆同步。** 在「开发工具 → 跨设备同步」填写云工作台地址、该账户的访问令牌，
并启用同步。每个本机工作区都有可复制的 64 位「同步项目标识」；在另一台设备选择对应工作区，
填写相同标识，并使用同一云端账户，即可合并两端的长期记忆卡片。本机工作区 UUID 和磁盘路径
可以不同。标识用于配对项目，不代替账户授权；目标、补记和原生 CLI 对话记录暂不参与同步。

每轮同步先通过服务器的 `/v1/memory-sync/identity` 核验账户。服务器、realm、账户、项目标识
分别隔离卡片正文、来源、同步进度、冲突及待接收队列；同一账户换发令牌不会清空基线。
离线记忆和各已验证范围分别保存。切换凭据、服务器、项目或停用同步后立即显示离线库；验证成功
后显示该账号和项目的库，重新登录原账号可恢复原卡片。需要上传离线内容时，展开「导入离线记忆」，
逐条勾选并点击「导入所选」。导入校验所选版本及目标范围，保留来源和原离线记录。更换服务器且未重新填写令牌时会清除旧令牌，
避免把它自动发往新地址。旧服务器缺少账户验证接口时会明确要求升级。

卡片的新建、编辑、移除和选择性交接同时校验界面读取时的账户范围与条目版本。其他窗口切换账号后，
旧编辑草稿和旧交接选择不能写入或读取新账号，即使两边具有相同的卡片 ID 与版本也会要求刷新。

收到身份、拉取或推送接口的 401/403 后，清除已验证范围，界面切回离线库；对应账号正文保留在
隔离存储，重新验证后恢复。临时断网或服务不可用会保留当前账号的离线修改队列。

本机最多保存 64 条卡片；超出容量或暂时不能解析的云端内容会进入持久待接收队列，界面显示
「待接收」，释放容量后下一轮会重试。重启保留队列，新版本和删除墓碑优先于旧排队内容。
同步期间修改配置会终止旧轮次，已发出的远端请求可能已完成，但迟到响应不会写入新范围。

普通同步采用增量游标；首次验证的新范围会完整对齐，其后每 24 小时在下一次成功同步时再次完整
对齐，也可点击「完整对齐」立即发起。界面显示上次完整对齐时间。此机制可以发现同一服务器地址
恢复旧数据库后丢失的记录，不依赖序号是否降低：缺失的本机卡片会重新提交，删除意图会重建墓碑；
同 ID 的不同内容保留为冲突，不自动覆盖本机。原冲突或待接收记录与恢复后的云端不同时，旧内容
转存为冲突中的「已保留版本」，可选择本机、当前云端或某个已保留版本；选择后需再次同步提交。
待提交的选择和已确认的云端内容指纹会持久保存；重启、增量重拉或完整对齐不会撤回已作出的选择，
云端内容再次变化时才会要求重新处理冲突。

完整对齐从游标 0 分页读取，单次最多 20 页（服务器每页上限 500 条）；未收齐时本轮不应用内容、
不判定记录缺失，也不更新完整对齐时间。达到上限需缩小云端项目数据量后重试。服务器恢复后的
修复保证发生在下一次成功的完整对齐，前提是应用运行且服务器可访问；关闭应用、网络故障或扫描
未完成时不会检测恢复。正常令牌换发不会触发额外全量扫描。
旧版 `library.json` 的卡片没有可靠账号来源，升级后移入 `card-vault-v2.json` 的离线区，需明确
选择才会上传。原 `sync.json` 和 `sync-states/` 原样保留供恢复，新的 `sync-states-v2/` 从零核对
云端；旧基线不会让新账号自动上传旧内容或生成删除。已有旧版冲突和删除意图仍保存在原状态文件，
不会自动套用到升级后首先登录的账号。账号库中的正文和历史导入来源不会被序列化给其他账号的页面。

### 原生扩展、会话与技能

原生「自动化任务」来自 `@deepseek-ai/dsh-experimental-schedule-bundle`，随 DSH 打包，
在「扩展」中启用后由 `ui-schedule` 注册侧边栏菜单；它是可选扩展，默认关闭。
原生「智能体团队」同样可按需启用。平台团队使用 `lumoAgentTeams` 服务，
原生团队使用 `agentTeams` 服务；两者分别注册，平台协作页面读取前者。

在「项目」或「最近对话」中继续本机历史，也可通过「全部对话」按项目或对话搜索。切换工作区或视图不会移动、删除会话文件。旧版 `session.jsonl.zstd`
和新版 `session.v2.jsonl.zstd` 可以并存，读取时由 DSH 格式迁移链恢复；诊断日志必须读取
完整的多帧 Zstandard 数据，单次解压得到的首帧只有会话头部，不能据此判断内容丢失。

专家包安装后只提供一个「用于对话」命令。入口保留专家名称、职责和构成技能路径，
按任务选择相关技能。打开技能中心时会从本地已安装技能自动修复旧版多命令安装记录，
不要求重新下载；所有构成技能安装失败时，不再显示专家包安装成功。

可选插件装配失败时，启动器隔离出错插件后重试，并清除上一进程的工作台入口。
桌面启动页等待本次装配完成后取得鉴权入口；等待期间显示进度，失败时显示原因与日志位置，
不会再因入口等待超时跳到未鉴权页面。

技能中心依赖的 SkillHub CLI 在每次桌面构建中自动准备并打入应用包，用户无需另外安装
CLI 或设置 `LUMO_SKILLHUB_COMMAND`。构建从 [SkillHub 官方安装源](https://skillhub.cn/install/skillhub.md)
下载 `skillhub-pin.json` 固定的版本归档，校验预期 SHA-256 后缓存到
`platform/.build/skillhub/skillhub-<sha256>.tar.gz`，将 CLI 文件和
`runtime/bin/skillhub.mjs` 一起打包，复用包内 Node 和 Python。构建会在裁剪完成后执行
`--version` 和 `install --help` 校验；缺少任一依赖即构建失败。

归档默认依次尝试两个同源地址（`cos.ap-guangzhou` 与 `cos.accelerate`）：只试一个地址时，
共享 CI runner 偶发的 DNS 解析超时会直接判成构建失败。对应的连接类重试预算约 4 分钟，
404 一类永久性错误则立即换下一个地址。可用 `LUMO_SKILLHUB_ARCHIVE_URLS`（逗号分隔，
优先在前）整体替换源列表。

离线构建可以设置 `LUMO_SKILLHUB_ARCHIVE` 指向预先下载的同版本归档，仍执行摘要校验。
升级应同时更新 `skillhub-pin.json` 的版本、地址和经过核实的摘要；删除缓存不会自动升级。
自建归档需显式提供 `LUMO_SKILLHUB_ARCHIVE_SHA256`（64 位十六进制），缓存与解包前均校验。
实际打入的 CLI 版本、归档 SHA-256 和**真正取到归档的地址**
记录在 `runtime/runtime-manifest.json` 的 `skillhub` 字段。技能下载仍需联网，安装目录继续使用
应用的数据目录。旧安装包缺少 CLI 时需要重新构建并替换应用，修改源码不会修复已安装的副本。

### 插件清单与测试

桌面 Rust 单测使用 `node platform/desktop/test.mjs`（仓库根目录）；离线可追加 `--offline`。
该入口加载 `tauri.test.conf.json`，使用受版本控制的静态资源并移除仅打包需要的 runtime 资源。
macOS/Windows 的普通 CI 都执行此入口；测试配置不参与正式打包。

桌面版在构建阶段按[插件基线清单](../shared/manifests/plugin-baseline.manifest.json)打包以下 DSH 插件，启动时可从包内 runtime 加载。

未发布 npm 的源码插件由 `platform/tools/prepare-source-plugins.mjs` 在独立暂存目录构建。
Git DNS、连接中断和临时 HTTP 故障最多尝试三次，间隔 5 秒、15 秒；每次仍拉取同一
完整提交号，检出后再次核对 SHA。认证、缺失提交和编译错误直接失败。
release 按系统、架构、完整 Node 版本及构建输入缓存完整产物；命中后仍检查 fingerprint、
入口、生产依赖和资源目录，缺件则重建，失败不会将暂存目录标记为成功产物。

| 中文入口 | 上游包 | 版本 | 用途 |
| --- | --- | --- | --- |
| 插件市场 | `dshmarket` | `1.66.6` | 浏览和管理 DSH 插件 |
| 视觉理解 | `@liustack/modlens` | `3.26.5` | 图片读取、OCR 与视觉证据 |
| 上下文洞察 | `dsh-context` | `0.60.0` | 上下文组成、趋势与事件 |
| 费用统计 | `dsh-cost-meter` | `1.7.45` | 会话、预算、价格和历史费用 |
| 梦幻皮肤 | `dsh-dream-skin` | `9.29.0` | 主题、弥散光壁纸与每用户强调色（原生 `--dsw-*` 实现） |
| Superagent 研究原型 | `dsh-superagent` | `0.1.0` | 从固定提交编译，GitHub 账号和仓库需自行配置。Windows 和无界面环境停用依赖 POSIX 与 Web 的入口 |

以下社区插件已排除在默认基线之外。手工安装前先核对上游版本的兼容性。

| 社区插件 | 移出基线的原因 |
| --- | --- |
| `@nanmicoder/dsh-agent-teams` | 0.1.15 依赖已移除的 `registerContinuableSetup`。平台的群组协作由 `@lumo/agent-teams` 提供 |
| `@anweat/dsh-browser` | 0.1.10 依赖旧版 `dsh-settings` 导出 |
| `dsh-univer-office` | 0.2.14 曾因浏览器客户端不兼容阻塞启动 |
| `@linxin666/dsh-client-ui-task-board` | 旧版客户端一直等待 `settingsScope`，外置版更新后仍需单独验证 |

客户端遇到单个社区插件加载失败或一直等待依赖时，按 Loader 的最终状态记录诊断并继续装配可用界面。服务恢复后可重试激活。关键引导或渲染服务缺失仍会报告启动错误。

## 创作与多智能体组件

下列上游能力同样固定进项目，运行时使用中文名称，不会执行上游的全局初始化命令：

| 中文入口 | 上游组件 | 固定版本 | Lumo 内的边界 |
| --- | --- | --- | --- |
| 图像风格库 | `awesome-gpt-image-2` | Skill `1.0.4` | 在当前项目/空间内选择风格、模板和提示词结构 |
| 演示文稿生成 | `ppt-master` | Skill `5.1.0` | 生成、编辑和增强原生 PPTX；仓库预览使用隔离 Python 环境 |
| 多智能体编排 | `ruflo` | npm `3.38.20` | 仅编排单次 Lumo TaskRun 内的子智能体，不接管业务任务状态 |
| 架构与调度图 | `archify` | Skill `2.16.0` | 导出可验证任务、执行者、节点和运行状态图；图是只读视图 |

仓库运行时从 `platform/upstream/skills` 读取固定 Skill，并将 PPT 解释器指向
`platform/upstream/skills/ppt-master/.venv-darwin-<架构>/bin/python`（macOS 预览，架构为 `arm64` 或 `x64`）。桌面发布包会复制 Skill、Ruflo
依赖以及可重定位的 Python/PPT 依赖。macOS 包内使用 `runtime/python/bin/python3`，Windows 包内使用 `runtime/python/python.exe`。若缺少对应目标的 `.venv-<target>`，打包会失败。组件来源、固定提交和许可证见[技能快照清单](../upstream/skill-sources.json)。

OpenDesign 的创作面板使用当前选中的项目和空间。浏览器自动化依赖另行启用的兼容插件及本机浏览器，构建桌面包时默认不下载 Chromium。

## 主题

界面皮肤优先由标准换肤插件 `dsh-dream-skin`（`9.29.0`）提供：高质感主题、弥散光壁纸与每用户强调色，走 DSH 原生 `--dsw-*` token 系统。
工作台右上角的界面主题选择器读取**主题服务当前注册的全部主题**（含该插件），因此
切到它的任何一个主题都会驱动整套 Lumo 工作台外观。

工作台自身另内置四套 Lumo 产品主题（`Obsidian Signal`、`Ember Foundry`、
`Orbital Glass`、`Infrared Grid`）作为兜底，它们都以深色中性底为基础，分别使用
信号橙、炉芯橙、冰蓝和红珊瑚作为单一强调色。这些主题与 `dsh-dream-skin` 共用同一
token 契约，可并存而不冲突；不依赖服务器中间件，也不会把本地模式变成集群模式。

## 本机接入分布式服务器

接单需要管理员在就绪的集群中启用[设备网关](../../docs/desktop-devices.md)，并为本机准备设备 ID、Realm、一次激活码、发布者信任文件和相应权限。仅使用远程工作台可跳过本节。

1. **登录协作账号。** 回到本地窗口，打开 **环境与连接 → 协作账号 → 登录服务器**。从地址簿选择已保存的服务器，输入账号、密码和必要的动态验证码，点 **获取验证**，按题目完成验证后点 **登录并连接**。核对服务器地址、Realm 和账号。
2. **授权指定项目。** 展开 **项目与本机执行**，选择授权项目、本地 Git 目录、仓库身份（如 `owner/repository`）和已安装的开发工具。需要时展开 **模型与任务上下文**，指定模型、技能和文件引用。勾选「允许此服务器项目通过本机工具执行任务」，点 **保存绑定**，检查仓库和记录的提交版本。
3. **启动运行器。** 点 **开启接单**，等本机执行状态显示「已就绪」。若开关不可用，先核对是否存在启用的项目绑定。
4. **激活设备。** 在 **本机接入** 点加号，选择就绪的执行账号，填写设备网关的 HTTPS 来源、Realm、设备 ID、一次激活码与本机发布者信任文件的绝对路径。信任文件须由管理员通过独立渠道提供，格式与 Registry 的 `publishers` 信任表相同。按需配置「运行器与证书」，再点 **激活并连接** 并完成本机确认。
5. **确认可用。** 刷新「本机接入」，同时检查「设备通道已连接」和「受管运行器已就绪」，再由管理员核对设备策略和获准运行的制品。处理任务时在详情中核对工具审批和运行回执。任务在隔离 worktree 中执行，切账号或撤权后旧审批失效。普通 CLI 显示完成后，仍需可信执行证明才能进入最终交付与稳定记忆发布流程。

### 运行器与设备状态

选择已登录的服务器连接后，桌面从本机 runtime 的私有 `connected-runners.json` 自动发现对应账号和 Realm
的受管运行器，传给设备代理。注册需在 15 秒内更新、所属进程存活、文件与 socket 归当前用户且权限为
0600、socket 父目录为 0700，并与所选连接唯一匹配。多个服务器或账号不会自动猜选；设备连接和任务运行器
就绪分别显示。运行器启动晚于设备时，点「重新连接」可应用新运行器，已有任务期间不会重启设备进程。

设备代理每次心跳与接单前重查私有 socket 可连接性；缺少或关闭运行器时不可接新任务。
当前桌面执行槽为 1，排空/暂停时活连接仍用于存活对账。服务端升级包含
`052_desktop_runner_readiness.sql`；旧客户端缺少就绪证明时保持不可调度。

「运行器与证书」保留私有网关 CA、手动任务运行器 Unix socket 高级覆盖、策略批准的客户端版本，以及
允许启动的精确 `sha256:` 制品摘要。摘要列表默认为空；未绑定或尚未就绪的运行器不会接受 `execute_task`。
连接后，通过服务器工作台「协作执行」的受管任务委派使用设备；执行器继续校验项目、工具和授权上下文。

激活由现有可信本地桥调用桌面原生确认框（macOS/Windows），受管 `desktop-agent` 使用出站 HTTPS/WSS 和设备证书连接网关。浏览器不会得到设备私钥、证书正文或桥接 token。桌面服务器模式使用单独的 WebView，企业登录可调用系统浏览器。网关地址与工作台地址可以不同。

状态由受管进程、匹配 PID 的状态文件、30 秒内的网关回报与有效证书共同判定。进程刚启动不会显示已连接；断线、过期证书、应用重启遗留的状态也不会显示在线。证书续签由现有 agent 执行。激活失败后可在进程停止时「更新激活码」重试同一设备。

- 「暂停接单」先写私有控制文件，设备立即拒绝新的执行类命令；下一次心跳（最多约 10 秒）撤下可调度状态。已接任务继续完成，取消命令仍可处理。
- 「恢复接单」恢复控制文件；进程停止时重新启动，等待网关确认后才显示在线。
- 「退出本机接入」经本机确认后停止进程并删除本机设备私钥与接入配置，保留任务回执。服务器设备记录仍需管理员在设备管理中撤销。
- 关闭桌面应用也会停止受管设备进程。重开应用后从环境页明确重新连接。

接入配置在应用数据目录 `managed-device/connection.json`；每个网关/Realm/设备组合使用独立目录保存私有身份、状态和日志。一次激活码仅作为私有输入文件交给 agent，身份加载完成后删除，不写入持久配置或日志。

环境页与桌宠统一读写应用数据目录 `server-book.json`。首次使用时合并原浏览器地址簿与旧桌宠地址；相同 origin 保留原生记录，保存成功后才清理浏览器旧记录。普通浏览器仍使用自己的 localStorage。地址簿仅保存名称与 origin，HTTPS 或回环 HTTP，损坏文件不会被空列表覆盖。

桌面打包会由 `build-device-agent.mjs` 将已有 Registry `cmd/desktop-agent` 编译进 `runtime/bin/lumo-desktop-agent`（Windows 为 `.exe`），构建机需要 Go 1.25，用户机器无需 Go。开发模式可先运行：

```sh
node platform/desktop/build-device-agent.mjs
```

开发输出在 `platform/.build/lumo-desktop-agent`；可用 `LUMO_GO_BINARY` 指定构建工具链绝对路径。发布打包按 `darwin-arm64`、`darwin-x64`、`win-x64` 选择目标。代码和本机故障测试不代表真实服务器已部署或批准该设备；远端验收需要实际网关证书、设备策略与一次激活码。

## 启动过程与菜单栏

桌面壳优先使用显式指定的 `LUMO_LOCAL_RUNTIME`，未指定时查找包内 `runtime/lumo-runtime.sh` 或 `runtime/lumo-runtime.cmd`，再尝试仓库入口。开发预览会设置该变量。排查安装版异常时，先确认日志中的实际 runtime 路径。

桌面壳先显示内置启动页（`desktop-assets/boot.html`），后台启动本地运行时。启动页显示已等待秒数和各阶段耗时。
在本地进程启动后的 120 秒内，桌面壳依次等待 Web 服务、插件装配、工作台入口和本次进程的就绪响应。
任一步骤失败都会在原页显示原因，可以打开运行时日志或点击「重试启动」。`runtime.log` 还记录工作台页面加载耗时。

恢复焦点、系统唤醒和定时检查时，桌面壳仅向启动时选择的回环端口发送 `HEAD /lumo/desktop-ready`。
本次启动的公开标识由 `LUMO_DESKTOP_PROBE_ID` 传递给插件。插件完成装配、写出工作台入口后，
才返回 204 和匹配的 `X-Lumo-Runtime`。使用自定义 `LUMO_LOCAL_RUNTIME` 时须同步更新桌面插件。
失联后工作台保留当前页面，恢复后才刷新只读状态。若本地进程已退出，请保存草稿并重启桌面应用。

`lumo-runtime.sh` 启用了 Node 的磁盘编译缓存（`NODE_COMPILE_CACHE`，落在应用数据目录的
`runtime/compile-cache`），第二次以后的启动直接复用字节码。

菜单栏或系统托盘提供「显示 Lumo」「返回本地模式」「显示桌面伙伴」「隐藏桌面伙伴」「查看运行时日志」和「退出 Lumo」。关闭本地主窗口、选择「退出 Lumo」或按 macOS 的 ⌘Q，都会退出应用并结束本地 runtime。只想暂时收起窗口时，请使用最小化。

## 图标

图标源是一张原创无文字的神经网络光球 PNG，不含品牌标志，
`icons/lumo-neural.png` 是唯一图片源：既画应用图标也画菜单栏图片与启动页徽章。

macOS 的 `make-icons.sh`（`beforeBuildCommand` 里会先跑它）用宿主自带的 `swiftc` 与 `iconutil` 生成。
Windows 直接使用仓库中的 PNG 图标，不依赖 bash、Swift 或 macOS 工具。
生成器用 ImageIO 读取同一张 PNG，按应用、菜单栏和网页所需尺寸裁切。
原图可通过 `create-artwork.py` 重现：

- `icons/icon.png`：1024×1024，内容占 824×824 的圆角矩形（圆角约 22.5%），四周透明，
  与 macOS 系统图标同一规范——直接拿方图当图标就是 Dock 里那个“太正方体”的效果；
- `icons/Lumo.icns`：完整尺寸集，bundler 原样使用；
- `icons/icon.ico`：Windows NSIS 使用的 ICO，构建前由 `before-build.mjs` 从同一 PNG 源生成；
- `icons/tray.png`：44×44 神经网络图片，供菜单栏使用；
- `desktop-assets/lumo-logo.png`：512×512 神经网络圆形图片，供启动页 `boot.html` 使用，
  同时被 `dsh-overrides/brand-web.mjs` 拷成 `/branding/logo.png`（favicon 与工作台品牌标）。

## 构建期护栏

平台团队服务使用 `ctx.lumoAgentTeams`，原生 DSH 团队插件独占 `ctx.agentTeams`。
旧安装包若在发送对话后新建会话时报 `ctx.agentTeams.tryMembership is not a function`，
需重新构建并替换应用；工作区源码的改名不会更新 `/Applications` 内的 runtime。
`agent-teams/__tests__/runtime-compat.spec.ts` 使用真实 DSH AgentLoop、原生团队插件和
本地模拟回复，覆盖两种插件加载顺序下「回复完成后连续新建会话」。
PPT 和开放设计页面共用创作工具栏及主题控件样式，示例分类栏与内容网格分别布局。

上游构建保留原生 `index/startup` 入口；缓存命中前与最终裁剪后均检查必需的 Web 启动产物。缺少 `@deepseek-ai/dsh-web-app/startup` 时构建直接失败，不会继续生成无法打开工作台的安装包。

`build-runtime.mjs` 在准备依赖时处理以下容易在运行期间暴露的问题。

- `@deepseek-ai/*` 只能来自本地 dsh 快照。上游 npm 插件（如 `dsh-cost-meter`）会把
  `@deepseek-ai/dsh-credentials` 声明成普通依赖，pnpm 便从 registry 拉一份只导出两个符号的
  老版本；一旦它混进闭包，dsh-credentials-local、dsh-llm-pi-ai 等包会在 import 时直接失败。
- 体积裁剪只在包根一层删 `doc/docs/test/tests/example(s)`；`dist`、`lib` 里的同名目录往往是
  真代码（`yaml/dist/doc` 是 Document 的实现）。
- 第三方依赖按来源目录分别遍历，冲突版本放在使用方自己的 `node_modules` 中，保留其
  传递依赖和循环引用。例如 `proper-lockfile@4` 必须使用 `signal-exit@3`，不能被其他包
  需要的 `signal-exit@4` 覆盖，否则安装后会报 `onExit is not a function`。旧安装包需
  重新构建并替换应用，修改源码不会更新已安装的副本。
