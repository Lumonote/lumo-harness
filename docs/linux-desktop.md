# 在 Linux x86_64 上构建和验收 Lumo 桌面包

独立工作流 [Linux desktop cold build](../.github/workflows/linux-desktop.yml) 只允许手动触发，权限为读取仓库。它读取 `platform/dsh-pin.json` 的 SHA，使用新的 Ubuntu 24.04 x86_64 glibc 运行器，不恢复构建缓存。该工作流不创建发布，不替换服务器归档，也不更改 macOS、Windows 发布流程。

## 本机准备

使用普通用户和同一份可信的源码。在仓库根目录将 DeepSeek Harness 检出到 `deepseek-harness`，其提交须与 `node platform/tools/resolve-upstream-ref.mjs` 一致。使用完整 Node.js 24.22.3（含 Corepack 和头文件）、Rust stable、Tauri CLI 2.11.2、Go 1.25、uv 0.12.13、Git、curl、tar、dpkg。Linux 原生库和 Xvfb 依赖请按工作流的 apt 步骤安装，另见 [Tauri Debian 打包指南](https://v2.tauri.app/distribute/debian/)。

```sh
# 联网，获取固定快照、冻结依赖、受管 CPython 3.13 与 wheels，编译桌面程序和运行时
bash platform/desktop/build-linux.sh prepare

# 同一台机器与目录，以下两步可断网
bash platform/desktop/build-linux.sh package
bash platform/desktop/build-linux.sh verify
```

也可执行 `bash platform/desktop/build-linux.sh all`。准备阶段需要网络和空闲磁盘空间。打包阶段检查本地桌面二进制、Tauri 配置、锁文件、上游 pin 和运行时文件的 SHA-256，再执行 Tauri 的离线打包。配置或文件改变时须重新准备。首次启动从包内归档加载 pnpm。系统图形栈仍由目标发行版提供，离线安装前应预先安装 deb 声明的系统依赖。推理服务、在线技能下载和插件更新仍需要相应的网络连接。

## 验收与产物

- 安装包和校验文件位于 `platform/desktop/target/release/bundle/deb/`，体积报告位于 `platform/desktop/target/runtime-size/linux-x64.json`。首次验收暂用 2 GiB 和 100,000 文件上限，后续以真实运行数据校准。
- 本机检查其他同版本可信构建时，传入 `bash platform/desktop/build-linux.sh verify /absolute/path/Lumo_VERSION_amd64.deb`，并在旁边放置同名的 `.deb.sha256` 文件。验收会执行包内代码，校验文件不能代替可信来源。
- 验收先检查校验和和 Debian 元数据。以普通用户解包到临时目录，验证 ELF 架构和依赖、原生文件锁、SQLite、内置 Node、Python、设备代理、SkillHub、离线 pnpm 及工作台模块，再通过 Xvfb 和独立 D-Bus 会话启动实际 Tauri 桌面程序，等待本次启动的本地服务完成握手。按需检查 PTY、ONNX、better-sqlite3。工作流额外使用仅开放回环设备的网络命名空间执行打包与验收。本地命令不改变主机网络设置。
- 成功结果写入 `platform/desktop/target/linux-desktop/verification.json`。不上传用户配置、启动 URL 或令牌。未通过验收不上传 deb。
- 验收不向系统安装软件包。真实图形桌面上的安装、升级、回滚、托盘和密钥环交互仍须单独验收。该目标不包含 Linux 原生 Computer Use 驱动，也不承诺兼容 musl、ARM 或比构建宿主更旧的系统。
