# 集群会话恢复和桌面升级验收

## 集群

在隔离环境中运行 [cluster-acceptance](../.github/workflows/cluster-acceptance.yml)。手动触发使用 `platform/dsh-pin.json` 中的上游提交。正式发布沿用发布任务传入的提交，夜间兼容性检查继续跟踪 master。报告目录分别保留平台和上游提交号。

本地使用 [验收环境模板](../platform/deploy/acceptance.env.example) 配置一次性拓扑及其测试账号。除 PostgreSQL 和 Redis 外，必须同时指定 `OBJECT_STORE_TEST_ENDPOINT`（主机和端口）和 `OBJECT_STORE_TEST_CREDS`（访问密钥和私有密钥用英文冒号隔开）。测试会创建和清空专用 schema，并向测试对象存储写入独立 realm。不要配置为生产环境。

```bash
set -a
. platform/deploy/acceptance.env
set +a
export LUMO_ACCEPTANCE_REPORT_DIR="$(mktemp -d)"
platform/deploy/acceptance-cluster.sh
```

| 文件 | 验收条件 |
| --- | --- |
| `vitest-session-log-resume.json` | 真实 PostgreSQL 写者租约、令牌、顺序、重复投递和分叉检测 |
| `vitest-session-data-takeover.json` | 原会话容器退出后，在新的 SessionStore 中恢复历史并追加事件，遇到空记录和缺口时拒绝伪造历史 |
| `vitest-session-cold-archive.json` | PostgreSQL 日志分段归档至 MinIO，由独立读取器从归档恢复继承边界，拒绝过期写者，续写后再次归档保持幂等 |
| `fault-injection.json` | 工作流在独立 Compose 项目中中断调度节点和执行节点，暂停 PostgreSQL、Nacos 并验证恢复，清理失败也会判定失败 |

验收逐份检查实际执行数、失败数和跳过数。归档回读需要可用的 PostgreSQL 元数据。会话接管测试模拟租约失效，集群容器故障测试独立执行，二者均无需调用外部模型。

## 桌面安装和回退

在 Actions 中手动运行 [desktop-recovery](../.github/workflows/desktop-recovery.yml)，选择候选提交，填写早于候选版本的已发布正式标签 `previous_tag`（格式为 `vX.Y.Z`）。该版本必须包含对应平台的原生安装包及 `*.release.json` 回执，并提供 GitHub 资产 SHA-256。缺失回执、哈希不符、版本相同或平台不匹配都会中止演练。

每个任务运行在一次性 GitHub 托管机器上。工作流关闭依赖和项目构建缓存恢复，拒绝复用已有构建输出。候选通过现有发行脚本在该架构上从源码构建，显式使用 unsigned 模式，工作流没有发布权限。旧版本可有发行签名，也可带明确的 unsigned 标识。工作流不会把下载凭据传给安装器。

- macOS arm64 和 x64 以只读方式挂载 DMG，复制并验证应用签名，整体替换临时目录中的应用。
- Windows x64 将 NSIS 静默安装到同一临时路径，依次执行全新安装、升级和回退。
- 每一步验证应用数据目录标记、运行时版本和架构、启动脚本、工作台文件及模块校验值。回退后还会对比首次安装的清单摘要和客户端摘要。
- 只上传 `desktop-recovery.json` 及候选安装包回执，保留 14 天。失败时查看 `phase`、已完成的 `checks` 和失败步骤。安装器产生的注册表、用户目录及应用文件随临时机器一起销毁。

该工作流验收安装包和内置运行时。真实图形界面操作、正式证书签名、公证、用户数据库迁移需要各自的独立验收。Linux x64 的 Debian 桌面包采用[独立冷构建与离线验收](linux-desktop.md)，目前未加入三种正式桌面安装包的上版覆盖升级矩阵。

本地运行控制流程测试不会安装应用。

```bash
node --test platform/tools/__tests__/desktop-recovery.test.mjs
```
