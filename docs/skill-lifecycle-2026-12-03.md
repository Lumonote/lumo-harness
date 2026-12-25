# SkillHub 本地技能生命周期（2026-12-03）

本次实现对应 `docs/architecture.md` §6.1、§10.3 的制品身份、依赖检查和撤销要求，作用于 Lumo 已有的 SkillHub 本地安装入口。Registry 的签名发布、Provisioner 安装链路仍独立运行；SkillHub 官方 CLI 下载的包统一标记为 `skillhub-cli-unverified`，不宣称通过 Registry 或发布者签名验证。目录中的 publisher verified 标签不等于制品签名。

## 内容锁与运行时

每次安装生成技能根目录下的 `.lumo-skillhub-lock.json`。锁记录技能/专家包的标识、用户命令、全部可加载技能名称、相对文件和 bundle 目录、批准摘要、撤销摘要历史。摘要覆盖 bundle 内全部文件名、内容、目录和可执行权限，包括脚本及资源；拒绝符号链接、特殊文件和超限 bundle。绝对安装路径、设备名、时间不进入内容摘要，因此两个安装目录下的相同内容得到相同身份。

当前 SkillHub CLI 只使用已存在且已确认的 `install <slug> --dir <directory>` 协议，没有假设它支持指定远端版本。未知版本明确采用 `sha256:<digest>` 内容身份。首次安装可带 `expectedDigest`，下载内容与另一设备的锁不一致时，事务失败，旧运行时与收据不变。

运行时通过公开 `FileSystemSkillProvider` 组合实现，未修改、复制或猴子补丁上游代码。`list` 不缓存授权结论；`get` 在读取前后再次校验批准版本和完整 bundle。资源漂移、文件缺失、撤销或专家包依赖失效立即阻止后续任务加载。没有锁的旧文件不会自动成为可用技能；用户显式重新安装后才批准内容。旧专家包收据仅能从已批准的构成技能补建入口，普通目录 GET 不会重新批准漂移的已锁定包。

本地创作功能的 `LocalAssetStore` 使用同一技能目录，但走独立的持久化发布授权。`runtimeSkillAuthorization` 将实际 SKILL.md 与资产库当前版本生成的文档逐字比对，再返回版本摘要；单靠 `lumo-local-*` 目录前缀不能取得授权。本地发布、描述更新、新版本和删除均有真实公共 registry 回归测试，发布内容漂移或伪造目录仍被拒绝。

## 预览、应用、卸载与撤销

实际 BFF 接口：

| 方法与路径 | 输入或输出 |
| --- | --- |
| `GET /lumo/api/skillhub/lifecycle` | `{items,canManage}`，含批准摘要、实装摘要、内容版本、状态和命令 |
| `POST /lumo/api/skillhub/preview-upgrade` | `{id}` → `{planId,baseDigest,targetDigest,version,commands,previousCommands,dependencies,expiresAt,provenance}` |
| `POST /lumo/api/skillhub/apply-upgrade` | `{planId,baseDigest,expectedDigest}` → `{items}` |
| `POST /lumo/api/skillhub/uninstall` | `{id,kind?,expectedDigest}` → `{items}` |
| `POST /lumo/api/skillhub/revoke` | `{id,kind?,digest}` → `{items}` |
| `POST /lumo/api/skillhub/install` | 保留 `{kind,id}`，可附加 `expectedDigest` |

`kind` 默认 `skill`，卸载及撤销也支持 `pack`。专家包升级按构成技能预览，批准后同时更新涉及的专家包内容锁。升级计划有效期为 15 分钟，绑定服务器认证的 realm、用户和项目；请求正文不能指定计划所有者。应用时重查批准的基准摘要、完整本地锁/收据状态、整个暂存状态、目标摘要、撤销记录及持久化依赖。内容、收据、依赖或身份变化要求重新预览。

专家包引用从真实安装锁读取；BFF 的 `resolveSkillDependencies` 通过 `RoleRooms` 查询持久化 `RoleRoomStore`，聚合所有 scope（含已归档）的角色、工作流、待处理/运行中回合以及 `AgentProfile.skills` 引用。跨 scope 只返回不透明标识和隐去细节的名称；没有技能引用字段的治理预设不会虚构依赖。引用存在则不能卸载，升级预览呈现影响列表并在应用前复核。依赖匹配包含没有用户命令的模型专用技能名称；旧锁缺少完整名称时，先核对批准摘要，再通过公开 provider 扫描实际内容并复核摘要，不能把缺字段当作无依赖。依赖读取失败向调用者返回失败；HTTP 入口没有配置可信 resolver 时拒绝升级和卸载。集群共享运行时只允许 realm 管理员变更，本地/单机保留现有操作权限。

## 暂存、回滚与恢复

首次安装与升级都在 live root 的兄弟目录 `.<root-name>.skillhub-state/transactions/` 下工作。暂存扫描器不注册到 live registry；CLI 失败或全失败专家包不会发布内容。部分专家包维持原行为：健康技能及专家入口可以安装，同时返回失败构成技能的 notice。

事务记录保存旧收据和目录备份位置，先持久化 journal，再切换目录和收据。运行时验证期间，任务侧 provider 拒绝读取尚未提交的版本。验证失败恢复旧目录、收据和运行时；进程异常退出后，下一次读取或启动 provider 先恢复未完成事务。只有通过验证后才写入激活完成标记。进程内按根目录串行；写入与恢复共享跨进程独占权。每次操作先建立 PID 与随机标识组成的独立 claim，再排除其他活进程；死进程清理只删除其永不复用的 claim 路径，避免旧清理误删新锁。兼容操作文件保留到 claim 释放前。读取方遇到其他恢复者时保持候选不可见；取得独占权后重读 journal，已完成恢复不能再被第二个进程执行。持锁路径复用本进程授权，避免恢复自锁。

本地技能发布与 SkillHub 事务共享同一套独占权。提交前额外核对整个根目录（包含本地发布和未管理文件）及收据的指纹；预览之后的本地发布会使批准失效。CLI 不得改写已存在的本地发布目录，升级目标发现也不会把这些目录混入下载结果。

提交后的备份会清理；本实现提供失败/崩溃回滚，不保留无限历史版本。升级包改变已安装 SKILL.md 布局时拒绝自动迁移，以免专家包的相对引用悄悄失效。预览记录和暂存目录在成功应用或已过期计划被再次使用时清理；尚未使用的预览可占用本地磁盘，目前没有后台定期清理任务。

## 验证与证据范围

`skillhub-lifecycle.spec.ts` 覆盖跨目录摘要一致、资源漂移阻断、计划所有者/摘要校验、持久化依赖变化、暂存资源篡改、专家包保护、撤销与撤销后再安装、卸载、运行时激活失败回滚、journal 中断恢复、提交期间任务不可见、HTTP 权限门禁，以及本地发布与安装/升级共存、发布后计划过期和激活期间互斥。既有 `skillhub.spec.ts`、本地资产测试和对话集成测试覆盖首次安装、重启发现、专家入口、部分失败和旧收据迁移。

测试使用真实文件系统和原生公开 SkillProvider，下载端是受控 CLI fixture。没有声称已经访问真实 SkillHub 下载服务、验证发布者签名，或在两台真实设备上完成端到端测试；跨设备内容身份通过两个独立临时安装目录验证。

质量缺陷修复回归：`skillhub-recovery.spec.ts` 启动真实独立 Node 进程并经公开运行时注册入口恢复，覆盖并发读到同一备份、遗留死 PID 文件/claim，以及恢复持锁进程被 SIGKILL 后再次启动；原来的两项并发删除回归已确认先失败后通过。模型专用技能的持久依赖测试使用真实 RoleRoomStore 重启与 HTTP 卸载入口，覆盖新锁和旧锁，卸载均返回 409。该引用检查不等于 ACP 已支持执行模型专用技能；当前 ACP 加载器仍只接受用户可调用技能。
