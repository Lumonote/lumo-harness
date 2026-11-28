# platform/tools/remote — SSH 一键接入的远端侧工具

| 文件 | 作用 |
|---|---|
| `lumo-remote.sh` | 远端安装器（POSIX sh，经 `ssh host sh -s --` 从 stdin 送达）：probe / status / install / upgrade / rollback |
| `lumo-node.sh` | 安装包入口，打包时复制为 `bin/lumo-node`：`run` / `--version` / `--healthcheck` |
| `pack-server.mjs` | 打包脚本：运行树 → `lumo-server-<V>-<os>-<arch>.tar.gz` + `.sha256`；`--sums <dir>` 生成 `SHA256SUMS` |

## 服务端安装包格式（schema 1）

```
lumo-server-<version>-<os>-<arch>.tar.gz        os ∈ linux|darwin，arch ∈ x64|arm64
└── lumo-server-<version>-<os>-<arch>/
    ├── VERSION            version= / dsh_sha= / dsh_tag= / os= / arch=（远端 sh 直接 sed 读取）
    ├── manifest.json      schema, name, version, os, arch, dsh{repository,tag,sha}, node.engines,
    │                      entry=bin/lumo-node, fileCount, filesSha256(=sha256(files.sha256)), createdAt
    ├── files.sha256       包内全部普通文件的 sha256（sha256sum -c 格式）
    ├── bin/lumo-node
    ├── systemd/lumo-server.service.example
    └── app/               Linux: deepseek-harness（按 pin 构建）+ platform（含 node_modules）
                           macOS: runtime/（同架构桌面构建的可移植运行时）
```

正式 tag 的 release 工作流自动产出 Linux/macOS × x64/arm64 四种服务端包；Linux 复用集群镜像的运行树，macOS 复用已经构建的同架构桌面运行时。只有基础 CI、完整集群验收、桌面包和 Linux 服务端包均通过，才发布桌面安装包、服务端 tar、各包 `.sha256` 与合并的 `SHA256SUMS`。默认在线安装地址与该 Release 目录一致。

自定义下载目录也必须提供 `SHA256SUMS`，可选 `SHA256SUMS.sig`（`openssl dgst -sha256 -sign`）。当前自动发布提供 SHA256 校验，未自动生成发布签名。

远端探测要求：node `^22.19 || >=24`、tar、curl、sha256sum 或 shasum；macOS 包的服务启动使用随包 Node。Linux 原生模块/系统工具沿用 Debian bookworm 镜像构建，部署主机需兼容其 libc/运行库。可选技能的 Python/OCR 等依赖需按实际使用配置。有 `systemd --user` 时注册 `lumo-server.service`，否则 nohup 兜底。

这是 **DSH 执行节点安装包**，不会部署 PostgreSQL、Redis、MinIO、RocketMQ、Nacos 或控制面。默认 `standalone` 形态需在 `lumo.env` 配置已部署服务；正式集群请按 `platform/deploy/` 的部署配置接入。仅远程个人使用可显式设置 `LUMO_DEPLOYMENT_MODE=local`。不要把节点安装成功显示为整个正式集群已经部署。

## 健康与操作重试

`/lumo/healthz` 是唯一公开的只读就绪入口；认证代理只转发固定本机上游，不携带调用者 cookie、身份断言或令牌，也不返回服务地址与账号。响应包含协议版本、Lumo 服务名、产品版本、DSH SHA、部署形态、执行就绪和依赖布尔状态。非本机形态同时检查控制面健康，依赖缺失返回 503。安装后的入口健康检查和 SSH 隧道都校验这一契约；404、登录页、其他 HTTP 服务和错误版本不会被视为成功。

安装/升级缺入口、自检失败或健康失败均返回非零，首次安装不会留下假成功的 current。`--health-timeout` 最少 1 秒，不再允许跳过验收。

回滚由 `--operation-id` 记录第一次选定的源和目标版本；BFF 对 SSH 255 的重试沿用同一个 ID。回执写入 `<root>/operations/<id>`。成功回滚不交换 previous，因此手动重复回滚也不会来回切换。可使用 `--target-release <version>-<sha12>` 指定保留的版本；同一操作 ID 不能更改目标。失败会恢复之前的 current 并返回失败；后续升级已改变 current 时，旧回执不能重新切回。失败后需查看日志，再以新的操作 ID 发起新的回滚。

## 手动使用

```sh
# 打包（运行树可取自 docker build --target dsh-node 的 /workspace）
node platform/tools/remote/pack-server.mjs --tree /tmp/server-tree --os linux --arch x64 --out dist-server
# macOS 复用同架构桌面构建的 runtime
node platform/tools/remote/pack-server.mjs --runtime platform/desktop/lumo-runtime --os darwin --arch arm64 --out dist-server
node platform/tools/remote/pack-server.mjs --sums dist-server

# 在线安装（先将服务端包与 SHA256SUMS 上传到下载目录；可加 --sig-pubkey ~/.lumo-release.pem）
ssh host sh -s -- install --root ~/.lumo-remote --version 1.2.3 --dsh-sha <40hex> --dsh-tag <tag> \
  --bundle-url https://github.com/Lumonote/lumo-harness/releases/download/v1.2.3/ < platform/tools/remote/lumo-remote.sh

# 离线安装：先推包，再不带 --bundle-url 安装
ssh host mkdir -p .lumo-remote/incoming
scp dist-server/lumo-server-1.2.3-linux-x64.tar.gz{,.sha256} host:.lumo-remote/incoming/

# 回滚；网络重试必须沿用相同 operation-id
ssh host sh -s -- rollback --root ~/.lumo-remote --operation-id rollback-20261129-1 < platform/tools/remote/lumo-remote.sh
```

本机 Lumo 中：设置 `LUMO_REMOTE_BUNDLE_DIR=<目录>` 后，安装/升级会先自动 scp 推送对应包；
`LUMO_REMOTE_BUNDLE_BASE=<https 目录>` 改下载源，`=off` 关闭在线下载。

## 定向回归

```sh
node --test platform/tools/__tests__/remote-installer.test.mjs platform/tools/__tests__/remote-installer-execution.test.mjs platform/tools/__tests__/server-bundle.test.mjs
LUMO_REMOTE_HEALTH_TEST=1 node --test platform/tools/__tests__/remote-health-execution.test.mjs
cd platform
LUMO_AUTH_PROXY_TEST=1 node node_modules/vitest/vitest.mjs run dsh-plugins/user-auth/__tests__/public-health.spec.ts dsh-plugins/lumo-ui/__tests__/server-health.spec.ts dsh-plugins/lumo-ui/__tests__/remote-ssh-forward.spec.ts dsh-plugins/lumo-ui/__tests__/remote-hosts-api.spec.ts
```

HTTP 用例只监听 127.0.0.1；shell 用例在临时目录实际执行安装器，覆盖缺入口、回滚失败、重复请求和旧操作不能覆盖新升级。完整原生服务端产物构建与正式服务器安装仍由 release CI 和正式环境验收，不由 fixture 通过替代。
