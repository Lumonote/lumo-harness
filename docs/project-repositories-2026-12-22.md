# 群组项目的多仓任务与工作树试验

本说明对应[升级方案 P2-1 与 P2-2](./orca-upgrade-plan-2026-12-22.md)。默认沿用单仓与普通 Git 检出。需要跨仓开发时，由执行宿主的管理员登记目录，再由用户在群组项目流程中选仓。每个流程在同一台宿主上运行。

## 宿主配置

给 ACP 引擎宿主设置稳定且唯一的 `LUMO_NODE_ID`。未配置时使用系统主机名。设置 `LUMO_PROJECT_REPOSITORIES` 为下列形式的 JSON 数组，随后重启宿主服务。使用实际项目及身份标识，目录必须为已存在的 Git 工作目录的规范绝对路径。

```json
[
  {
    "realm": "local",
    "userId": "developer",
    "projectId": "receiving",
    "hostId": "build-1",
    "revision": 1,
    "primary": "/srv/receiving/web",
    "peers": [
      { "id": "api", "root": "/srv/receiving/api" },
      { "id": "contracts", "root": "/srv/receiving/contracts" }
    ]
  }
]
```

- 授权按域、用户、项目、宿主及主目录精确匹配。同一范围仅允许一条有效映射，最多登记 32 个关联仓。主仓标识固定为 `main`，单次可多选 3 个关联仓。关联仓 ID 使用英文字母开头的 1–48 位字母、数字、下划线或短横线，保留 `main`、`prototype`、`constructor`。
- 主仓与关联仓必须独立，拒绝共享 Git 公共目录、嵌套仓库、未提交修改和分离 HEAD。主机许可列表仅供宿主解析。客户端只能选择已授权的 ID，不能指定路径。给宿主账号授予必要目录访问权限。工作树共享进程环境和 Git 对象库，不能隔离不可信程序。验收命令与 Agent 应在受控开发环境运行。
- 同一项目可在不同节点登记各自的目录。变更授权或路径时递增 `revision`。切换主机、撤销授权或更改映射后，原多仓流程会从当前视图隐藏并拒绝执行。要恢复原流程，请核对原宿主和原授权。需要在其他宿主继续时，请先独立同步所需提交并新建流程。平台不会复制目录、凭据、未提交内容或运行中的会话。

## 操作与恢复

1. 在群组的项目流程中选定关联仓并创建草稿。为每个任务指定目标仓库。未指定时默认使用主仓。任务可依赖其他仓库的任务，跨仓只传递公开结论与提交标识。同一仓库的依赖会合入该任务的隔离基线。
2. 为**每个已选仓**至少配置一条命令。主仓每行使用 JSON 参数数组，关联仓每行使用带 `repositoryId` 和 `argv` 的对象。以下示例假设前端仓提供契约测试脚本。

   ```jsonl
   ["npm","test"]
   {"repositoryId":"api","argv":["go","test","./..."]}
   ["node","scripts/check-api-contract.mjs"]
   ```

   命令在相应仓库的集成工作树中运行。多仓检查进程会收到 `LUMO_PROJECT_CANDIDATES`，可用 `JSON.parse(process.env.LUMO_PROJECT_CANDIDATES).api.path` 读取 API 候选目录。每个条目包含 `path`、`base`、`commit`。只向检查命令传入本次选中仓库的候选清单。每仓有命令只能证明覆盖了各仓，实际接口兼容性由项目配置的契约测试决定。
3. 运行后，查看各仓基线与候选提交、任务改动、真实命令退出码和独立评审意见。候选变脏、缺少检查、检查失败、评审未通过或仍有问题均阻止合入。复验只重做集成、命令和评审，保留此前的验收记录。当前项目托管接口只能表示单仓，因此多仓流程关闭计划移交入口。
4. 按预先确认的兼容顺序，逐一点击「合入」按钮。每次操作均核对整组候选与各原目录状态，只对选定分支尝试本地快进。不会自动推送、发布、回滚或代为保存个人修改。若发生部分失败，停止后续发布，在各仓核对已合入清单、原分支、未提交文件和实际提交。仅持久化回执丢失时，使用核对功能按磁盘现状恢复。基线分叉时由负责人决定兼容前滚或独立回退并重建流程。多个仓库之间没有原子事务。

## 证据边界

打开「项目协作流程」里已产生差异的任务，或在子代理「工作区成果」里展开「工作树版本与范围」。两处采用[同一个只读视图](../platform/dsh-plugins/lumo-ui/src/client/worktree-evidence.tsx)，逐项列出来源、工作树标识、任务、宿主、仓库标识、工作树基线、采集时 HEAD、文件数量、遗漏及未提交改动。没有提供的字段标为未记录。群组流程 ID 与宿主计算的工作树键分别显示。租约摘要只在来源已提供时显示。该视图不会把本地目录、正文和工具凭据复制到通用记录，也不会跨端转移写入权。

「流程创建至首个本地检查结果」统计可见的同仓库、同宿主配置流程。时间从创建开始，含人工等待，以当前提交和组合版本匹配的第一个已退出检查为止。旧检查、取消、未知退出码和时间倒序均不计为有效样本，首项失败计入延迟并单独计数。满 20 条结果后按最近秩报告 P50 和 P95。汇总受当前可见历史范围限制，不能用于推断其他环境或未保留流程的表现。

| 记录 | 核验字段 |
| --- | --- |
| 主仓与关联仓 | `repository` 与 `group.peers[].repository` 各自保存 `root`、`commonDir`、`branch`、`baseCommit`。每仓另存 `rules`、`integration`、`commit`。组合保存 `hostId`、`revision`、`merged` |
| 任务工作树 | `repositoryId` 省略时指主仓。`workspace` 含 `runId`、`taskId`、`path`、`branch`、`baseCommit`，与 Git 注册记录和本地创建回执核对。`changes` 含 `head`、`status`、`stat`、`files`、`diff`、`truncated`。执行时宿主逐目录预留工作区，结束释放 |
| 组合版本 | `candidate` 是按选择顺序序列化的 JSON 字符串，内容为 `[hostId, revision, ["main", base, head], ["api", base, head], ...]`。每条命令与独立评审均绑定整组，单条检查的 `commit` 还须匹配实际目标。历史复验单独保存 `peerCommits` |
| 后续准入 | 组合证据仅覆盖群组工作区与本地命令。两类工作树共用只读展示，保留各自的持久化合同与原始证据。治理层的单仓 CI 仍需独立核验实际仓库、被测提交、运行与尝试。整组本地通过不能替代任一仓的必要检查、人工授权和分支保护 |

## 工作区准备试验

仅在测试宿主显式设置 `LUMO_WORKTREE_COW=1`。清除变量即可恢复普通检出。任务记录 `preparation.method` 与 `elapsedMs`，区分普通检出、克隆、回退、复用。该时长包括工作区创建、校验和等待，不含依赖安装、模型执行和测试。

试验只考虑 macOS 或 Linux 上与当前基线一致的普通文件，合计至少 8 MiB，最多 2048 个文件。只克隆提交内列出的文件，并在工作树注册前按每个 Git 对象的摘要验证暂存副本。存在特殊检出配置、检出钩子、稀疏检出、属性转换、子模块、符号链接或强制克隆能力不足时走 Git。`core.autocrlf` 未设置、为 `false` 或 `input` 时可进入试验。Windows 使用 Git。

### 运行时与发布

- Linux 使用 Node 的 `COPYFILE_FICLONE_FORCE` 与独占创建。macOS 上 Node 的同一接口可能返回 `ENOSYS`，因此 macOS 分支直接通过系统 `libSystem` 的 `fclonefileat` 批量强制克隆。原生调用失败时不会将普通复制计为 `clone`。
- [macOS 辅助代码](../platform/dsh-plugins/acp-engines/src/worktree-clone-darwin.ts)内联于 ACP 引擎模块，随 TypeScript 源码或编译后的 JS 发布。部署时更新完整插件，包括 `project-worktrees`、`worktree-clone` 与 `worktree-clone-darwin` 三个模块。无需另发原生二进制、编译 Node 扩展或安装 Python 包。
- macOS 试验需要同卷 APFS、已安装的 Apple Command Line Tools 或标准位置的 Xcode、Apple 签名的系统开发工具 Python 3，以及能使用 `ctypes` 的标准库。只接受 `/Library/Developer/CommandLineTools` 或 `/Applications/Xcode.app/Contents/Developer` 下经过所有者、权限、签名校验的解释器。通过隔离模式运行固定代码，文件列表从标准输入传入。不会尝试安装工具链或使用项目虚拟环境。开发工具缺失、位置不受支持、文件带扩展属性或硬链接、允许组或其他账号写入的 umask 等情况均在注册前降级。
- 原生路径逐层使用目录描述符，拒绝符号链接、越界名称和已有目标。克隆开始注册时写入 `.git/lumo-workflows/<runId>/.metadata/<taskId>.incomplete`，仅在索引刷新、工作树检查与解锁完成后清除。若注册阶段中断，后续恢复会拒绝复用该工作树。核对原仓、Git 注册与目录内容，保留现场后新建流程。切勿靠删标记强制重试。临时目录只在目录身份仍与本次创建时一致时清理。

### 换机验证

当前版本的完整验收与五轮对照留到目标电脑执行。此前普通 Git 回退耗时不能用于推断原生路径的收益。换机时携带源码和依赖锁文件，在目标机按项目流程准备对应架构的 Node 与依赖。请不要复用其他电脑的 `node_modules`、运行中流程的工作树元数据或宿主身份。确认测试用户有独立的临时目录和至少约 150 MiB 的可用空间。

进入仓库根目录，先运行通用回归。该组允许不具备强制克隆条件的宿主按预期走 Git。

```sh
cd platform
node_modules/.bin/vitest run --maxWorkers=1 --reporter=verbose --silent=false \
  dsh-plugins/acp-engines/__tests__/project-workflow-integration.spec.ts \
  dsh-plugins/acp-engines/__tests__/project-worktrees.spec.ts \
  dsh-plugins/acp-engines/__tests__/worktree-clone.spec.ts \
  -t 'project repository sets|compares normal|validates staged blobs|interrupted clone'
```

在目标 Mac 的 APFS 卷上单独运行严格验收，使用已配置的开发工具，测试进程采用 `022` 权限掩码。该命令只为测试开启严格模式。生产开关仍由宿主的 `LUMO_WORKTREE_COW` 控制。

```sh
(
  umask 022
  LUMO_REQUIRE_DARWIN_COW=1 node_modules/.bin/vitest run --maxWorkers=1 --reporter=verbose --silent=false \
    dsh-plugins/acp-engines/__tests__/project-worktrees.spec.ts \
    dsh-plugins/acp-engines/__tests__/worktree-clone.spec.ts \
    dsh-plugins/acp-engines/__tests__/worktree-darwin.native.ts
)
```

严格用例要求从真实 Git 工作树取得 `clone`、相同 APFS 克隆 ID 和不同 inode。再写入克隆文件的前 4096 字节，核对主仓与普通工作树未被改变。另覆盖目标已存在、目录链接、摘要不符、注册阶段冲突、检出钩子与未完成标记。若缺少依赖、文件系统能力不足或意外回退，严格验收应失败。

基准对同一 8 MiB 载荷按轮交替创建普通与克隆工作树。检索控制台的 `worktree-darwin-benchmark`，保存其中五对样本、环境版本、每个载荷在写入前的 APFS 私有字节数及两组 P50/P95。五次采样的 P95 即组内最大值，私有字节仅指载荷文件。上线前还需按真实仓库规模和目标卷复测完整磁盘增量及端到端耗时。没有可重复收益时保持默认关闭。
