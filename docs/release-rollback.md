# 发布、升级预检与回滚

[升级前核对](#升级前) · [服务器升级顺序](#服务器升级顺序) · [回滚顺序](#回滚顺序) · [部署与日常操作](../platform/deploy/README.md#部署与日常操作)

正式版本使用 `vX.Y.Z` 标签。回退安装包来自低于当前版本、版本号最高且带有安装包的已公开稳定版。草稿、预发布和只有 Git 标签的版本不参与选择。已公开的版本不能覆盖，修复请使用新标签。

## 正式发布会验证什么

1. 按语义版本从高到低检查 GitHub Release 的附件。只含发布说明、`*.release.json` 或自动生成源码归档的版本没有可用安装包，记录到 `previous.skippedTags`。遇到 `.dmg`、`.exe` 或 `.tar.gz` 安装资产后停止查找。附件缺少摘要、未上传完成、重名或身份无效均会停止发布。没有可用的稳定版本也会停止。
2. 在禁用网络的临时 PostgreSQL 容器中用 `migrate.sh` 建立旧版结构，写入样本、备份，执行两次迁移验证幂等性，并将备份还原到空库，核对旧版迁移、样本和结构。`drill` 对应回退安装包的版本。如果最新稳定版缺少安装包，`upgradeDrill` 另外验证该版本到当前版本的数据库升级和还原。两个结果都会在打包后复核。
3. 通过基础 CI、集群验收、桌面和服务端打包后，复核 SQL 清单及上版资产是否变化。三个桌面安装程序必须具备匹配的版本、平台、源码提交、上游 SHA、文件大小、摘要和签名状态。四个服务端压缩包与 Helm 包必须具备匹配的校验和。
4. 先上传草稿，再逐一核对 GitHub 返回的文件名、大小、上传状态和摘要。缺失、多余、重复或摘要不符时保持草稿状态。重跑只能覆盖尚未公开的草稿。上一稳定版继续保留在原 Release，禁止将其当作临时构建缓存清理。

每个正式 Release 增加两个文件。

- `lumo-release.json` 记录平台及上游 SHA、工作流运行编号、版本说明、各目标使用的 Node、pnpm、Go、Rust、Tauri、uv 和 Python 版本、锁文件校验值、迁移清单、恢复验证摘要、本版及上版资产清单。上版迁移数为 `drill.previousCount`，新增项从 `drill.migrations.slice(drill.previousCount)` 读取。
- `LUMO-SHA256SUMS` 覆盖公开的其他全部文件，包括清单。原服务端 `SHA256SUMS` 和单文件校验和继续兼容。

## 本地演练

以下示例从仓库根目录运行，需要本地存在对应 Git 标签。以 v2.0.1 为例，v1.1.1 有安装包，v1.2.3 只有安装包的元数据，因此分别验证这两条升级路径。脚本只能使用本地已有镜像，无宿主数据库连接参数，不挂载运行中的数据目录。

```bash
docker pull pgvector/pgvector:pg16
node platform/tools/release-drill.mjs v1.1.1
node platform/tools/release-drill.mjs v1.2.3
node --test platform/tools/__tests__/release-rollback.test.mjs
```

本地另支持在命令末尾指定 `postgres:17-alpine` 做兼容检查。正式门禁只接受 `pgvector/pgvector:pg16` 的实际演练结果，保留运行时镜像 ID。服务依赖的表结构由 `platform/tools/release-drill-bootstrap.sql` 提供，仅用于空库演练，切勿在业务库执行。演练覆盖版本化 SQL 和样本数据。仍需为真实环境另行处理用户文件、对象存储、密钥、权限、业务记录及切换期间新增写入。

## 升级前

从可信渠道核对本次发布的清单与校验文件。在有足够空间的外部存储预留上版资产和环境备份。下列示例建议使用项目构建所用的 Node.js 24，另需已登录的 GitHub CLI 和 `shasum`。使用自有发布仓库时，同步修改 `--repo` 指向受信来源。从仓库根目录执行，按实际部署设置以下变量。

| 变量 | 执行前核对 |
| --- | --- |
| `CANDIDATE_DIR` | 已下载候选版本的全部附件，含清单和校验文件 |
| `PREVIOUS_DIR` | 专用于下载上版资产的空目录 |
| `BACKUP_DIR` | 安全存储上尚不存在的新路径 |
| `COMPOSE_PROJECT_NAME`、`SHAPE` | 当前实际项目名和源形态，`SHAPE` 取 `standalone` 或 `cluster`。集群还需明确导出 `LUMO_CLUSTER_TOPOLOGY` |

```bash
set -euo pipefail
: "${CANDIDATE_DIR:?}" "${PREVIOUS_DIR:?}" "${BACKUP_DIR:?}" "${COMPOSE_PROJECT_NAME:?}" "${SHAPE:?}"
export COMPOSE_PROJECT_NAME
(cd "$CANDIDATE_DIR" && shasum -a 256 -c LUMO-SHA256SUMS)
manifest="$CANDIDATE_DIR/lumo-release.json"
previous="$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).previous.tag' "$manifest")"
gh release download "$previous" --repo Lumonote/lumo-harness --dir "$PREVIOUS_DIR"
node platform/tools/release-rollback.mjs verify-previous "$manifest" "$PREVIOUS_DIR"
```

在维护窗口先暂停外部写入和派单，等待在途投递结束。下面的命令适用于使用内置 PostgreSQL 的 Compose 单例或 compact/full 集群。先按[备份与迁移](../platform/deploy/README.md#一键备份与迁移)核对环境变量和备份范围。脚本会暂停本项目除 PostgreSQL 外的运行容器，结束时尝试重启。保留维护状态，避免旧进程再次接单。外置数据库、Kubernetes 持久卷和外部对象存储按目标环境的恢复方案另行备份和验收。

> **2.0.1 的备份校验限制**　[`backup.sh`](../platform/deploy/backup.sh) 会在清单中登记 `runtime-images.txt`，而 [`verify-backup`](../platform/tools/release-rollback.mjs) 仅接受 `postgres.sql.zst` 和匹配文件名规则的 `*.tar.zst`。若因该条目被拒绝，请保留整套备份、清单和报错，暂停升级，待校验器与备份格式兼容后复核。不要删除条目、重写校验和或跳过校验。

```bash
bash platform/deploy/backup.sh "$SHAPE" "$BACKUP_DIR"
(cd "$BACKUP_DIR" && zstd -tq backup-manifest.jsonl.zst && shasum -a 256 -c SHA256SUMS)
node platform/tools/release-rollback.mjs verify-backup "$BACKUP_DIR" "$SHAPE"
```

`zstd` 和 `shasum` 仅检查压缩清单和已列文件的摘要。`verify-backup` 还会核对备份拓扑、完整标记、文件列表、大小和 PostgreSQL 逻辑备份。校验通过后在隔离恢复环境试还原，检查关键业务数据和附件，再开始实际升级。将受信清单、校验结果和备份分开保存。另存升级前的镜像、DSH home、工作区、配置、密钥及数据库角色与授权。

## 服务器升级顺序

1. **确认可以回退。** 记录当前平台提交、上游提交、数据库版本、未决任务及所用镜像。核对备份和试还原结果。暂停自动化触发、巡检和新派单，排空在途操作，停止全部旧版 Governance 投递进程。对仍处于结果未知状态的外部写入保留回执，先核对实际效果。详见[投递升级顺序](./project-operations-2026-12-18.md)。
2. **迁移业务库。** 用受控方式为当前终端注入目标库的 `DATABASE_URL`，准备 `psql`，确认数据库身份、可用空间、DDL 权限及维护窗口。以新版本仓库中的 SQL 为准。在专用 Bash 脚本或终端中执行下列命令。遇到错误即停。

   ```bash
   set -euo pipefail
   : "${DATABASE_URL:?}"
   export DATABASE_URL
   psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -c 'SELECT current_database(), current_user;'
   ```

   确认查询结果与目标相符后继续。

   ```bash
   bash platform/deploy/migrate.sh
   psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 \
     -c 'SELECT version, applied_at FROM lumo_schema_migrations ORDER BY version;'
   ```

   [迁移脚本](../platform/deploy/migrate.sh)逐文件加锁、执行并登记。失败前已提交的文件会保留，修复原因后重跑会跳过已登记项。对照[迁移目录](../platform/deploy/migrations/)逐项核查，不能只看最大的编号。2.0.1 中 069 涉及历史回填，070、071、072、073 和 075 分别涉及线程审计、候选策略、问题收据、运行时澄清和组合候选。该批没有 074。还需核对[共享计量结构](../platform/control-plane/metering-schema/settlement.sql)和各服务启动时维护的表。
3. **按依赖更新。** 先更新协作、治理、连接器、计量和模型网关，在所有网关副本就绪后再升级 Flows。使用 `api-bundle` 时按容器整体切换，等待相关进程全部健康后再放开流量。随后更新执行节点和 Web，入口、资源清单及异步脚本应同版，最后更新客户端。旧调度器跨版本接管有风险，参见[调度器放置并发与升级](../platform/deploy/README.md#调度器放置并发与升级)。
4. **验证后恢复派单。** 执行[对应环境的冒烟和行为检查](../platform/deploy/README.md#启动和验收)，确认能登录、访问已授权项目并读取历史。用受控任务核对执行、回执、费用和附件，再看队列积压及到期租约。涉及问答、额度等待或多仓候选检查时，按[升级说明](./orca-upgrade-implementation-2026-12-22.md#3-部署顺序与回退)和[交付验收门禁](../platform/deploy/upgrade-acceptance.md)逐项验收。发生旧结果误放行、重复写入或越权时保持暂停，先保留审计和未决记录。

## 回滚顺序

1. 暂停流量和写入，保护升级以来产生的新增数据，明确可接受的恢复时间点。重新运行 `verify-previous` 和 `verify-backup`，核对回退资产及备份。
2. 按实际备份时的版本和原部署配置启动独立恢复环境。安装包版本对应 `drill.previousCommit`，若备份来自较新的无安装包版本，请核对 `upgradeDrill.previousCommit`。不得将较新备份直接套用到较旧的服务代码。先确认恢复环境、Docker 上下文、存储卷与旧版备份路径。仅在确认可被替换的隔离环境，使用旧版 `platform/deploy/restore.sh` 的 `--replace` 模式恢复同一拓扑。**恢复脚本会重建目标数据库、覆盖相关数据卷，并应用当前检出版本的未登记迁移**，因此务必核对恢复环境中的源码版本。
3. 核对旧库迁移记录、关键项目、会话、权限、对象及队列。使用已验证的上一版安装包恢复客户端。核对写入差异并完成必要的数据合并后再切回流量。
4. 记录切换时间、数据差异、实际恢复时长和所用提交。保留升级失败环境供排查。不要在升级后的数据库直接逆序执行迁移 SQL。
