# 发布、升级预检与回滚

正式版本采用 `vX.Y.Z` 标签。工作流读取 GitHub 上比当前版本低、版本号最大的已公开稳定版本，并核对该版本标签关联的提交。草稿、预发布版本和未成功发布的标签均不作为回滚目标。发布使用已有 CHANGELOG 小节生成正文，缺失时在版本校验阶段停止。

## 正式发布会验证什么

1. `source-identity` 校验标签、平台、桌面、Helm 与上游锁定版本。拉取上版文件名、资产 ID、大小及 GitHub SHA-256。上一版缺失、没有可安装文件或缺少摘要时停止。已经发布的标签不能覆盖，修复版使用新标签。
2. 在禁用网络的临时 PostgreSQL 容器中，使用最小服务表结构和原有 `deploy/migrate.sh` 执行上版迁移，写入带时间戳的心跳记录并运行 `pg_dump`。随后执行本版迁移两遍，核对记录、迁移顺序与 schema。最后将升级前的备份用 `pg_restore` 还原到空库，检查旧版迁移列表、心跳记录和 schema 指纹。每次演练只清理自己创建的资源。发行报告仅留存校验信息。
3. 通过基础 CI、集群验收、桌面和服务端打包后，复核 SQL 清单及上版资产是否变化。三个桌面安装程序必须具备匹配的版本、平台、源码提交、上游 SHA、文件大小、摘要和签名状态。四个服务端压缩包与 Helm 包必须具备匹配的校验和。
4. 先上传草稿，再逐一核对 GitHub 返回的文件名、大小、上传状态和摘要。缺失、多余、重复或摘要不符时保持草稿状态。重跑只能覆盖尚未公开的草稿。上一稳定版继续保留在原 Release，禁止将其当作临时构建缓存清理。

每个正式 Release 增加两个文件。

- `lumo-release.json` 记录平台及上游 SHA、工作流运行编号、版本说明、各目标使用的 Node、pnpm、Go、Rust、Tauri、uv 和 Python 版本、锁文件校验值、迁移清单、恢复验证摘要、本版及上版资产清单。上版迁移数为 `drill.previousCount`，新增项从 `drill.migrations.slice(drill.previousCount)` 读取。
- `LUMO-SHA256SUMS` 覆盖公开的其他全部文件，包括清单。原服务端 `SHA256SUMS` 和单文件校验和继续兼容。

## 本地演练

在仓库根目录、具有历史标签的检出中运行。将示例标签替换成实际上一稳定版本。脚本只能使用本地已有镜像，无宿主数据库连接参数，不挂载运行中的数据目录。

```bash
docker pull pgvector/pgvector:pg16
node platform/tools/release-drill.mjs v1.2.3
node --test platform/tools/__tests__/release-rollback.test.mjs
```

本地另支持在命令末尾指定 `postgres:17-alpine` 做兼容检查。正式门禁只接受 `pgvector/pgvector:pg16` 的实际演练结果，保留运行时镜像 ID。服务依赖的表结构由 `platform/tools/release-drill-bootstrap.sql` 提供，仅用于空库演练，切勿在业务库执行。演练覆盖版本化 SQL 和样本数据。仍需为真实环境另行处理用户文件、对象存储、密钥、权限、业务记录及切换期间新增写入。

## 升级前

从可信渠道核对本次发布的清单与校验文件。在有足够空间的外部存储预留上版资产和环境备份，按部署类型选择 `cluster` 或 `standalone`。下列示例假定已经下载候选版本的全部文件，并将路径变量指向单独的安全目录。

```bash
set -euo pipefail
: "${CANDIDATE_DIR:?}" "${PREVIOUS_DIR:?}" "${BACKUP_DIR:?}" "${COMPOSE_PROJECT_NAME:?}"
export COMPOSE_PROJECT_NAME
(cd "$CANDIDATE_DIR" && shasum -a 256 -c LUMO-SHA256SUMS)
manifest="$CANDIDATE_DIR/lumo-release.json"
previous="$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).previous.tag' "$manifest")"
gh release download "$previous" --dir "$PREVIOUS_DIR"
node platform/tools/release-rollback.mjs verify-previous "$manifest" "$PREVIOUS_DIR"
```

在维护窗口先暂停外部写入。确认当前 Compose 项目、数据位置和空间，`BACKUP_DIR` 必须是新路径。下列备份脚本会暂时停用本项目的应用容器并在结束时恢复运行。

```bash
bash platform/deploy/backup.sh cluster "$BACKUP_DIR"
node platform/tools/release-rollback.mjs verify-backup "$BACKUP_DIR" cluster
```

只读预检会核对备份拓扑、完整标记、文件列表、大小、摘要及 PostgreSQL 逻辑备份是否存在。先在隔离恢复环境试还原，检查关键业务数据和附件，再开始实际升级。将受信清单、校验结果和备份分开保存。保留升级前镜像与配置，避免在线存储成为唯一回滚来源。

## 回滚顺序

1. 暂停流量和写入，保护升级以来产生的新增数据，明确可接受的恢复时间点。重新运行上面的两个只读校验命令。
2. 以 `drill.previousCommit` 对应的旧代码和旧部署配置启动独立恢复环境。先确认恢复环境、Docker 上下文、存储卷与旧版备份路径。仅在确认可被替换的隔离环境，使用旧版 `platform/deploy/restore.sh` 的 `--replace` 模式恢复同一拓扑。该操作会替换目标数据，不能直接对线上项目试跑。
3. 核对旧库迁移记录、关键项目、会话、权限、对象及队列。使用已验证的上一版安装包恢复客户端。核对写入差异并完成必要的数据合并后再切回流量。
4. 记录切换时间、数据差异、实际恢复时长和所用提交。保留升级失败环境供排查。不要在升级后的数据库直接逆序执行迁移 SQL。
