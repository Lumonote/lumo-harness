# 本机开发环境诊断

在仓库根目录直接运行 Node 命令，即使 pnpm 尚未配置也能得到诊断。在 `platform/` 下也可使用 `pnpm run doctor`。

```sh
node platform/tools/doctor.mjs
node platform/tools/doctor.mjs --json
node platform/tools/doctor.mjs --strict
```

默认只读检查。退出码 `0` 代表必要检查通过，`1` 代表检查未通过，`2` 代表命令参数或执行异常。`--strict` 将所有警告视作失败。`--json` 的诊断结果包含 `schema`、`ok`、`strict` 和 `checks`，每个检查项提供 `id`、`status` 和 `detail`。

| 检查 | 判据 |
|---|---|
| 必要 · 上游 | `platform/dsh-pin.json` 中的完整 SHA 与独立上游工作区 HEAD 相符，受控文件没有改动 |
| 必要 · 工具链 | 当前 Node 满足两个工作区各自的 `engines.node`，工作区离线执行的 pnpm 版本、安装记录与各自的 `packageManager` 相符 |
| 必要 · 依赖 | 平台、上游根包与 Lumo UI 的直接依赖可读，常规版本号符合声明，`link:` 指向声明目录。缺少上游 semver 时无法校验版本 |
| 警告 · 空间和端口 | 工作区可用空间不足 10 GiB 或本机回环端口 3080、4173 无法绑定。已运行的应用也会占用端口 |
| 警告 · 服务 | Docker 服务端版本、PostgreSQL SSLRequest、Redis PING、MinIO 就绪端点 |
| 警告 · 浏览器 | 使用验收脚本的 `LUMO_PLAYWRIGHT_MODULE` 或平台安装的 Playwright，检查 Chromium 可执行文件，支持通过 `LUMO_CHROMIUM_EXECUTABLE` 指定本机路径。不会启动浏览器 |
| 警告 · 桌面 | Rust、Cargo、cargo-tauri 2.x，及本机的 macOS Clang、Linux WebKitGTK/GTK 或 Windows MSVC 开发命令行 |

服务检查默认探测本机 5432、6379、19000。使用自定义测试端口时，沿用 CI 的 `LUMO_TEST_PG_DSN`、`SESSION_LOG_TEST_REDIS`（或 `LUMO_TEST_REDIS_DSN`）及 `OBJECT_STORE_TEST_ENDPOINT`（或 `LUMO_TEST_S3_ENDPOINT`）。这三种服务仅连接 IPv4 回环地址，忽略凭据，跳过远程及显式 TLS 地址。需要认证的 Redis 可能返回警告。Docker 使用本机 CLI 已选上下文。协议检查通过后仍需执行真实依赖回归和桌面验收。

若 pnpm 的安装记录匹配但离线执行失败，请先按对应工作区 `package.json` 预装指定版本并确认在该目录执行 `pnpm --version` 可用。依赖缺失时按项目安装步骤先准备上游再安装平台依赖。诊断命令不会自动安装依赖或修改上游。

## 统计与可选清理

```sh
node platform/tools/doctor.mjs --cache
node platform/tools/doctor.mjs --clean vite
# 先核对预览路径与大小，再使用本次返回的 token
node platform/tools/doctor.mjs --clean vite --confirm <token>
```

以上三种模式均可加 `--json`。统计只累加普通文件的逻辑大小，不跟随符号链接，实际能释放的空间可能不同。`platform/.build` 中的验收证据只统计，不能清理。只接受以下单个缓存名称。

| 名称 | 相对 platform 的清理范围 |
|---|---|
| `vite` | `node_modules/.vite` |
| `tsbuildinfo` | `tsconfig.tsbuildinfo` |
| `rust-incremental` | `desktop/target/debug/incremental` |

先停止相关构建和测试。预览不会改动文件。确认指纹绑定当前路径与文件元数据，缓存改变时需要重新预览。检测到符号链接、硬链接、跨设备目录或特殊文件会拒绝清理。执行中发生并发改动时可能只完成部分清理，命令会报错停止。不会清理 pnpm 全局存储、桌面发行物、项目数据或上游源码。
