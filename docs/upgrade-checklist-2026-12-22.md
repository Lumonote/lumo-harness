# Lumo Harness 升级换机验收 Checklist

2026-12-22 建表 · 2026-12-25 回写 · `v1.3.1`，平台基线 `6b868b792f5d` 加本机修复。[实测记录与证据索引](./review-evidence/2026-12-25-docker.md)

本页勾选仅对应本次执行环境。第二、三阶段按本机自动化用例判断，第四阶段注明实测平台，第五阶段只接受正式发布证据。下方 A–F 是详细复测步骤，其中 D 要求隔离部署和人工核对，所以自动化覆盖的场景仍可能需要实机验收。换机复测请按新批次记录，不沿用本机勾选。

## 五阶段验收结果

**本机自动化已完成，27/34 项已勾选。** 待办集中在第四、五阶段。完整平台 CI 和实机演练的详细条件见 C4、D、F。

### 第一阶段　源码与环境

- [x] 核对平台基线、工作区差异、DSH 固定版本和本地工具版本。见 A1–A4。
- [x] 按锁文件安装依赖，准备固定快照并构建主机和客户端。见 A5。

### 第二阶段　Docker 本地回归

- [x] 六个 Go 服务模块测试通过。最终整轮核对 58 个包，1,722 条通过记录，包含父测试及子测试。15 个包没有测试文件，未计入通过数。
- [x] Thread 跨进程网络故障 10 个场景通过。使用真实 PostgreSQL 和本地 HTTP。
- [x] 数据库迁移与服务建表结构一致。54 项结构检查通过，另实跑 5 份迁移重入。
- [x] Agent 问答、权限及消费回执测试通过。调度组曾有一个会话用例未完成，调整测试等待后该文件连续三轮均 31/31 通过。详见实测记录。
- [x] 工作树与多仓流程测试通过。首轮 6 项超时，修复后独立复跑 9 个文件 105 项全通过。
- [x] 工作台 UI 回归通过。基础 11 个文件 113 项，合并草稿与历史后 15 个文件 158 项。
- [x] 所选测试零失败、零跳过。第 5 轮脚本退出码 0，六模块 Go 1,722 条、Thread 10 个子场景、Vitest 五组 610 项全部通过。
- [x] TypeScript、工程守卫、Helm、Compose 检查通过。详见 C1–C2。

### 第三阶段　核心业务验收

- [x] 成功回执丢失后不会重复执行。覆盖发送前断开、提交后丢响应及旧客户端补报。
- [x] 节点失联时不会自动重领未知状态的任务。覆盖失联、清理中及领取结果不确定。
- [x] 旧执行结果无法覆盖新尝试。调度回执和任务进度均核对尝试编号。
- [x] 授权过期及撤权后无法继续执行。覆盖失效授权、撤权时在途调用和重新授权竞争。
- [x] 两个账号同时答复时只接受一次。交接后两名测试用户竞争同一修订，只写入新负责人答复及一条收据，开启竞争检测后额外重复 10 次。
- [x] Agent 正确领取、消费答复并继续执行。受管文本回合使用模型夹具。
- [x] 模型额度恢复后仅唤醒符合条件的任务。模拟限流，核对网关副本和账号隔离。
- [x] 流程进程重启后不会重复派发模型请求。覆盖强制退出、已发送但结果未知、再次中断。
- [x] 个人草稿不丢失、不误发。组件级模拟 429、账号切换、窗口聚焦和摘录预览，真实设备与模型组合留在 T06b。
- [x] PR 换头、CI 重跑、队列变化后旧结果失效。使用受控 GitHub 响应。
- [x] 跨仓联测缺少任一必要证据时不能通过。验证缺联测作业、失败和伙伴版本变化。
- [x] 转交、停止、恢复和人工接管均可追溯。数据库专项核对原执行停止、独立复核、改派给人及重复接管拒绝。双机实操另见 T08。

### 第四阶段　性能及兼容性

- [x] 390、600、900、1440 CSS 像素界面正常。离线 Chromium 每档 34 张截图，共 136 张。
- [x] 万条历史记录分页、搜索和切换正常。jsdom 组件覆盖 100、1,000、10,000 条和 48 行分页。
- [x] 1 万、10 万、100 万任务规模测试。两轮数据库专项每档各 20 对分页，三档均通过正确性检查。[延迟与范围](./review-evidence/2026-12-25-docker.md#任务分页规模测试)单列，部署端到端预算待核。
- [x] 工作树克隆与普通 Git 检出性能对照。macOS APFS 五对样本，克隆更慢，维持默认关闭。
- [x] 多仓部分失败与恢复流程。两个真实临时 Git 仓库，第二仓存在用户文件时停止合入，核对第一仓结果后再恢复。
- [ ] 新旧客户端混合部署及版本回退。需要实际新旧安装包和部署。
- [ ] 双主机、双账号、跨节点恢复演练。单机容器尚不能覆盖独立主机失联。

### 第五阶段　发布验收

- [ ] 原有七项项目验收全部通过。
- [ ] Thread、问答、额度恢复、候选检查四类新增演练通过。
- [ ] 签名安装包、部署版本及独立 CI 证据一致。
- [ ] v2 验收报告中全部 11 项为 `passed`。
- [ ] 发布环境未发生重复写入、草稿误发、越权执行和旧提交误判通过。

## 换机复测步骤与环境

| 阶段 | 所需环境 | 产出 |
|---|---|---|
| A–C 单机回归 | Linux 或 macOS、Docker、本地编译工具。无需模型账号、GitHub 测试仓或生产库 | 源码记录、各模块测试报告、UI 截图 |
| D–E 功能与故障演练 | 隔离部署、测试身份、按项目启用的运行能力。APFS 专项需要 Mac | T01–T10 原始记录、人工验收与回退结果 |
| F 发布复核 | 真实双宿主、独立 CI、受控策略、签名包及实测资料 | 7 项项目检查、4 类新增演练、v2 汇总结果 |

一台电脑可先完成 A–C 及具备条件的专项。同机 Docker 多容器只能覆盖单宿主故障。若只做开发回归，在结论中记录覆盖范围即可。不要为了获得通过状态填写假身份、复制成功样例或改低门槛。

## A　带齐代码并准备环境

本机已核对 `origin/v1.3.1` 的本地跟踪引用和 DSH 固定提交。重测本次修复还需携带工作区改动，单独拉取基线不含这些改动。Go 主回归使用 1.26.5，问答竞争检测使用 1.25.0。Python 部署套件已按 CI 使用 3.12.13。

- [x] **A1** 优先拉取包含升级的 `origin/v1.3.1`。已复制本次完整工作区或已包含所需修复时直接到 A2。使用交接补丁时，在新克隆中按包内 `BASE.txt` 选择匹配的基线。12 月 25 日增量包基于 `6b868b7`，12 月 22 日原包基于 `fe16ad1`，两包不能叠加。
- [x] **A2** 记录操作系统、架构、文件系统、平台 SHA、DSH SHA 和未提交范围。使用补丁时另记补丁摘要。部署和发布取证时确保策略、安装包与运行服务指向同一受控构建提交。不能把原基线 SHA 直接填作新版。
- [x] **A3** 准备 Git、Bash、Node.js 24.22.3 或更新的 24.x、pnpm 11.7.0、Go 1.25.x、Python 3.12、C/C++ 编译工具、Docker Engine 或 Desktop 及 Compose v2、Helm。上游若声明独立 pnpm 版本，按其 `packageManager` 使用。Windows 建议在 WSL2 的 Linux 文件系统中做单机回归，另测原生桌面端。

**解压补丁到仓库外。** 以下命令在 Bash 中分段执行，`HANDOFF` 指向解压后的文件目录。使用包含原基线的全新平台克隆，不要在已有开发修改的工作区重复应用。校验失败时停止，保留原文件和报错。补丁旁的摘要仅用于检查传输完整性。

```bash
export HANDOFF="/替换为解压目录的绝对路径"
(
  set -e
  cd "$HANDOFF"
  shasum -a 256 -c SHA256SUMS
)
```

在新克隆的 `lumo-harness` 根目录执行。Linux 无 `shasum` 时可用 `sha256sum -c SHA256SUMS`。

```bash
(
  set -e
  test -z "$(git status --porcelain)"
  base="$(cat "$HANDOFF/BASE.txt")"
  case "$base" in
    6b868b792f5d889b6ceb54fbe9ef99f4a8c45752|fe16ad1aaaa1c0c6377745c6d20b258187caf44d) ;;
    *) echo '补丁基线不匹配' >&2; exit 1 ;;
  esac
  git switch -c codex/upgrade-verification "$base"
  git apply --check --binary "$HANDOFF/lumo-upgrade.patch"
  git apply --binary "$HANDOFF/lumo-upgrade.patch"
  git status --short -uall
)
```

- [x] **A4** 固定上游。`deepseek-harness/` 与 `platform/` 在同一层。若已有不同版本的开发副本，另用全新克隆，避免覆盖。后续代码块默认在平台仓库根目录、同一个 Bash 会话中执行。输出保存在仓库外，保留 `OUT` 路径。
- [x] **A5** 依照[项目 CI](../.github/workflows/ci.yml)安装锁定依赖并构建上游主机和客户端。先切入对应仓库再启动 pnpm，确保 Corepack 选用各自版本。先把交接压缩包移出 `platform/.build/`，该目录可能在构建时清理。

```bash
export OUT="$(mktemp -d "$HOME/lumo-upgrade.XXXXXXXX")"
printf 'Evidence directory %s\n' "$OUT"
set -o pipefail
(
  set -e
  pin="$(node -p 'require("./platform/dsh-pin.json").sha')"
  if [ ! -e deepseek-harness ]; then
    git clone https://github.com/deepseek-ai/deepseek-harness.git deepseek-harness
    git -C deepseek-harness checkout --detach "$pin"
  fi
  test "$(git -C deepseek-harness rev-parse HEAD)" = "$pin"
  test -z "$(git -C deepseek-harness status --porcelain --untracked-files=no)"
  git rev-parse HEAD
  git -C deepseek-harness rev-parse HEAD
  node --version
  pnpm --version
  go version
  docker compose version
  (cd deepseek-harness && pnpm --version && pnpm install --frozen-lockfile)
  cd platform
  pnpm --version
  pnpm install --frozen-lockfile
  bash upstream/install-components.sh --snapshots-only
  node dsh-overrides/build-host.mjs ../deepseek-harness
  node dsh-overrides/build-client.mjs ../deepseek-harness
  cd ../deepseek-harness
  pnpm --dir packages/client/ui-primitives exec tsdown
  pnpm --dir packages/client/ui-theme exec tsdown
  pnpm --dir packages/client/ui-slots exec tsdown
  pnpm --filter @deepseek-ai/dsh-client-ui-renderer run bundle
) 2>&1 | tee "$OUT/bootstrap.log"
```

## B　Docker 本地回归

- [x] **B1** 使用本机 Docker 和全新私有输出目录。不要加载部署环境文件或真实凭据。脚本自动拉取 `pgvector/pgvector:pg16` 与 `redis:7-alpine`，绑定本机回环随机端口，按模块分配临时库。Go 和 Node 进程在宿主机运行。脚本只在带 `--execute` 时运行，退出时尝试清理自己创建的容器和临时卷。

```bash
bash platform/deploy/upgrade-local.sh --execute "$OUT/local" 2>&1 | tee "$OUT/local.log"
```

若已缓存上述两个镜像，命令末尾可在重定向前加 `--cached-images`。该选项不会拉取镜像，缺任一镜像会退出。两种方式均以解析出的镜像 ID 启动，保留 `image.txt` 与 `redis-image.txt`。Go、pnpm 和浏览器的依赖仍须单独准备。

本次复跑使用 `--cached-images --tmpfs-postgres`。后者仅适用于内存充足的 Linux 容器引擎，将临时 PostgreSQL 数据目录放在上限 2 GiB 的 tmpfs，数据库容器停止时数据消失。默认走 Docker 卷。要验证数据库持久化和备份恢复，按 D0 在单独的持久卷上操作。

- [x] **B2** 脚本退出码为 0，`local/local-completed.txt` 存在。查看 `local/` 中的 `source.txt`、镜像 ID、Go JSONL 和 Vitest JSON。Collaborator、Governance、Connector Gateway、Flows、LLM Gateway、Observability 六个 Go 模块均有实际用例，零失败、零跳过。Redis 旧日志导入场景也应执行。
- [x] **B3** `thread-http.jsonl` 中 [Thread 跨进程专项](./review-evidence/2026-12-22-thread-http.md) 的 10 个子场景全部执行。它使用本地 HTTP、真实 PostgreSQL 和 Node 执行器，外部模型与计量使用夹具。失败前后要保留原始统计。
- [x] **B4** `schema.json`、`dispatch.json`、`runtime.json`、`worktrees.json`、`workbench.json` 均有实际执行，无失败、跳过或待办用例。检查新增迁移与服务建表一致，运行时问答、回执与界面组都在报告里。B 只覆盖改动相关套件，完整平台回归另按 CI 执行。
- [x] **B5** 退出后检查本批临时容器。若断电或进程被强杀，按 `container.txt` 和 `redis-container.txt` 的确切 ID 核对标签 `lumo.scope=upgrade-local`，仅清理本批资源。失败重跑使用新目录，例如 `"$OUT/local-2"`，保留首份日志。输出中若有临时连接串，分享前先脱敏。

## C　工程、部署与界面

- [x] **C1** 工程守卫、基线、主机及客户端类型检查、插件按需加载、部署 Python 套件全部通过。用临时环境安装 PyYAML，避免更改系统 Python。

```bash
(
  set -e
  python3 -m venv "$OUT/py"
  "$OUT/py/bin/python" -m pip install PyYAML
  "$OUT/py/bin/python" -B -m unittest discover -s platform/deploy/tests
  cd platform
  node --test tools/guards/__tests__/*.test.mjs
  node tools/guards/run.mjs
  pnpm run check:plugin-baseline
  pnpm run check:skillhub-seed
  pnpm exec tsc -p tsconfig.json --noEmit
  pnpm run typecheck:client
  node --test tools/__tests__/lumo-ui-build.test.mjs
) 2>&1 | tee "$OUT/engineering.log"
```

- [x] **C2** Helm 和 Compose 核查。默认关闭，`shadow` 和 `auto` 仅允许网关与流程服务取得专用密钥。缺引用和非法模式应被拒绝。渲染使用占位引用，不提供真实密钥。

```bash
(
  set -e
  chart=platform/deploy/helm/lumo-platform
  helm lint "$chart"
  for mode in off shadow auto; do
    args=(--set "llmCapacity.mode=$mode")
    if [ "$mode" != off ]; then args+=(--set llmCapacity.secretName=isolated-capacity); fi
    helm template lumo-test "$chart" "${args[@]}" > "$OUT/chart-$mode.yaml"
    "$OUT/py/bin/python" -B platform/deploy/check-rendered-chart.py "$OUT/chart-$mode.yaml" lumo-test
  done
  if helm template lumo-test "$chart" --set llmCapacity.mode=auto > /dev/null; then exit 1; fi
  if helm template lumo-test "$chart" --set llmCapacity.mode=invalid > /dev/null; then exit 1; fi
) 2>&1 | tee "$OUT/deploy.log"
```

- [x] **C3** 离线浏览器在 390、600、900、1440 CSS 像素逐档检查，保存截图。关注长中文、按钮、滚动、详情展开和刷新。Linux 需准备 Chromium 运行库。这里使用内存数据，真实服务交互见 D。

```bash
(
  set -e
  npm install --prefix "$OUT/ui" --no-save --package-lock=false playwright@1.58.2 esbuild@0.28.2
  node "$OUT/ui/node_modules/playwright/cli.js" install chromium
  NODE_PATH="$OUT/ui/node_modules" LUMO_PLAYWRIGHT_MODULE="$OUT/ui/node_modules/playwright" \
    node platform/tools/project-ui-acceptance.mjs "$OUT/project"
) 2>&1 | tee "$OUT/browser.log"
```

- [ ] **C4** 全量 CI 按平台原工作流运行，保留 Go 包清单、带竞争检测的模块结果、全量 Vitest 与桌面测试。全量环境还需文档运行时、对象存储等依赖。单机定向回归完成时，给此项单独记状态。

## D　隔离部署与功能演练

**本机补测**　临时 Docker 内网中五个 Linux 服务启动和重启检查通过，已复核 PostgreSQL 备份恢复、五份迁移重入及接口拒绝路径。D0 仍缺存量环境滚动升级，T01–T10 的实机记录另行采集。

- [ ] **D0** 先做数据库备份并确认能在隔离库恢复。按[部署顺序与回退](./orca-upgrade-implementation-2026-12-22.md#3-部署顺序与回退)更新。记录 070、071、072、073、075 的应用情况及计量共享结构。Flows 自管 `flow_answer_waits`，该批没有 074。先更新所有服务端和网关副本，再更新流程服务、运行节点、代理及 UI。所有可领取的节点升级完毕后才开放新澄清任务。

可选用单机 Docker 体验服务。仅在**空白隔离环境**运行下方命令。Compose 版本至少 2.24.4，`LUMO_ENV_FILE` 使用仓库外私有环境文件，准备独立账号和凭据，避免公网可达。先阅读[部署手册](../platform/deploy/README.md)。完整集群故障演练另按 `full` 拓扑准备，`compose.cluster.acceptance.yml` 会额外开放基础设施端口，勿在共享网络直接套用。

```bash
(
  set -e
  : "${LUMO_ENV_FILE:?先设置隔离环境文件绝对路径}"
  export LUMO_ENV_FILE LUMO_CLUSTER_TOPOLOGY=single
  bash platform/deploy/up.sh cluster -d --build
  bash platform/deploy/smoke-cluster.sh
  bash platform/deploy/probes-cluster.sh
)
```

- [ ] **T01　终态传输** 成功请求送达前断开、提交后丢响应、查询先到、旧客户端补发失败各做一次。核对同一轮的命令和回合，成功场景中执行、清理、结算各一次。HTTP 200 但运行编号错误时应显示未确认。
- [ ] **T02　领取中断** 领取后停止进程、注册表不可读、清理未完和丢失停止回执。在「项目工作 → 线程核查」看见原因与后续尝试。核实原回合已结束后才可补录回执，未知状态不得重领。
- [ ] **T03　旧结果晚到** 同一业务运行重放置后再新建运行，故意让旧节点和旧回合晚到。分别记录业务尝试、调度尝试和线程轮次，三者数字碰巧相同时也不能覆盖新结果、进度、费用或交付清单。
- [ ] **T04　权限期限** 用可控时钟模拟第 9 与第 11 分钟收到信号，再试撤权、关闭父会话及重复授权。仅合格的未准入命令可在原协调方确认原预算后获得一次新授权。旧授权不能沿用。
- [ ] **T05a　人工问答** 两账号从不同设备同时答复、只读查看、断线重连、接收后丢响应。一次修订只接受一次，查看不消除未消费提醒，超过 5 分钟后可核查。转交、撤回、拒绝接手和确认接手分别留痕。
- [ ] **T05b　受管 Agent** 按[单次澄清说明](./runtime-clarification.md)选择无工具根文本任务，首行写 `/clarify 使用哪个币种？`，次行写 `按确认的币种汇总预算。` 在「我的待办 → 任务问答」确认允许发送给模型后答复。观察保存、领取、确认接收、完成文本回合。修改内容应取消发送确认。撤销、过期、错节点、换实例或旧尝试均不得继续，澄清不授予工具权限或独立审核证明。
- [ ] **T06a　容量等待** 按[容量手册](../platform/control-plane/llm-gateway/flow-capacity.md)配置专用密钥和同模式副本。从 `off` 到 `shadow` 再到试点 `auto`，只给授权自动流程 `llm.answer` 设置 `config.waitForCapacity=true`。影子模式也可能计费。使用受控测试上游模拟 429、延期和原重试在途，无需耗尽真实账号额度。两个实例和至少 100 个等待项下，同一账号每轮最多唤醒一个，其他租户应有进展。
- [ ] **T06b　跨进程接管** 在网关明确返回未派发的 425 且等待已落库后停止原进程。让两个实例并发接管，原运行和截止时间不变，最多向上游发送一次。另测重复中断、撤权、过期、收据缺失、未知结果和个人草稿。不得重放不确定请求，原草稿及新增草稿内容与数量不变。
- [ ] **T07a　单仓与队列** 按[连接器手册](../platform/control-plane/connector-gateway/github-ci-checks.md)准备隔离 GitHub 仓、受保护工作流和只读凭据。先观察分支推送，再查活动 `merge_group`。在「项目计划 → 交付」重新核验。PR 换头、同行数换内容、同次 CI 重跑、换队列、退队、旧成功晚到、缺作业、无权限时均不得把旧结论用于新候选。
- [ ] **T07b　跨仓联测** 按[候选策略](../platform/control-plane/governance/candidate-checks.md)在同一计划选 2–4 仓。核对每仓独立复核、清单、基线、PR 头、被测 SHA、运行与尝试。确认锚点同一工作流的本次尝试确实检出了该组合并完成 `lumo-combination-<digest>`。伙伴换头、缺失、撤权、作业缺失或重跑时阻断。导出与审计保留历史，客户端用 HTTPS 或 localhost。
- [ ] **T08　接手与副作用** 转交问题只转移答复责任。模拟原节点失联后外部写入结果未知，人工核对效果前不得重派。核查旧负责人权限、停止证明、重新授权和新运行。手工交接仅提供选定材料。
- [ ] **T09　兼容与回退** 试用老客户端、旧节点、策略升级、网络重连与服务退版。旧版不得把成功覆盖为失败，已限制的任务不能通过退回观察策略获得放行。保留收据、未决记录和审计。按下方回退步骤再核对一次。
- [ ] **T10　容量与设备** 按[项目验收](../platform/deploy/project-acceptance.md)准备 1 万、10 万、100 万可见任务与双账号、双物理节点、两类引擎。分别记录两页延迟分位数、积压、数据库与恢复耗时。实机复看四档视口，记录实际 `innerWidth` 和浏览器版本。

## E　工作区、交互与性能专项

**可选的单机规模复测**　单独准备允许创建临时 schema 的空白 PostgreSQL 测试库，把 `LUMO_TEST_PG_DSN` 指向该库。B 的临时库已随脚本结束而清理。请勿使用业务库。以下专项会写入百万级临时数据，只有显式指定 `workforce_scale` 标签才会运行。每档必须打印 20 个 `PAIR` 和两条分页分位数，三档均需有 `PASS`。

```bash
(
  set -e
  : "${LUMO_TEST_PG_DSN:?请先设置独立临时测试库}"
  cd platform/control-plane/governance
  go test -tags=workforce_scale -count=1 -timeout=20m -v \
    -run '^TestLocalWorkforcePair$' ./internal/store
) 2>&1 | tee "$OUT/workforce-scale.log"
```

双账号答复竞争可在另一个空白临时库复测。保持 `LUMO_TEST_PG_DSN` 为测试库，在 `platform/control-plane/governance` 内运行 `go test -race -count=10 -run '^TestQuestionConcurrentAnswersAfterTransfer$' -v ./internal/store`。检查十次都为 `PASS`，没有跳过。

同一目录可执行 `go test -race -count=1 -run '^TestTrustedDeliveryInterruptedAgentIndependentNoEffectRecovery$' -v ./internal/store`，核对包括 `human-takeover` 和 `not-stopped` 在内的 12 个场景。测试程序依赖包目录下的相对路径，使用 `go test` 可自动选对目录。

- [x] **E1** 通过 `LUMO_PROJECT_REPOSITORIES` 与 `LUMO_NODE_ID` 配置[多仓工作区](./project-repositories-2026-12-22.md)。选两个仓，验证主机映射、分仓授权、组合清单、检查、逐仓快进和部分失败。第一仓已合入而第二仓失败时保留现场，逐仓处理恢复，禁止自动覆盖用户改动。本次使用真实本地 Git 与模型夹具。
- [ ] **E2** 用 100、1,000、10,000 条长历史和工具活动检查 48 行分页、跨页搜索、跳转、恢复当前会话，隐藏窗口和收起目录时检查轮询。「运行环境自检 → 本页加载耗时」满 20 个样本后查看 P50/P95，分别记录首次本地检查、独立 CI 和首次可验收结果。
- [ ] **E3** 在「话题与运行 → 继续新话题」试用本机摘录。已有草稿不能被覆盖，预览与选用均不得自动发送。分别测试页面截图和视频帧批注，核对附件、路由、提交、真实 CSS 视口、帧时间和只读权限。截图不能代替断言。
- [x] **E4** 对支持的文件系统单独测写时复制。普通 Git、缺能力回退、符号链接拒绝、注册中断、写入隔离逐项记录。Linux 必须实际获得强制 reflink 成功路径才能评价其性能。macOS 需同卷 APFS、标准安装的 Apple 开发工具及其签名 Python 3。缺平台时记录未验证，不得用模拟结果代替。

本次 E4 勾选仅对应 macOS APFS，未测 Linux reflink。仅在符合条件的 Mac 上执行下方专项。保留 `worktree-darwin-benchmark` 的五对原始样本、克隆 ID、inode、私有字节和写入隔离断言，不能把回退耗时记为克隆收益。

```bash
(
  cd platform || exit 1
  umask 022
  LUMO_REQUIRE_DARWIN_COW=1 pnpm exec vitest run --maxWorkers=1 --reporter=verbose --silent=false \
    dsh-plugins/acp-engines/__tests__/project-worktrees.spec.ts \
    dsh-plugins/acp-engines/__tests__/worktree-clone.spec.ts \
    dsh-plugins/acp-engines/__tests__/worktree-darwin.native.ts
) 2>&1 | tee "$OUT/apfs.log"
```

## F　发布证据与最终判断

- [ ] **F1** 将环境身份、受控构建 SHA、DSH SHA、版本、样本窗口、预算、复核人及策略冻结。通过受控渠道注入只读 psql 服务、HTTPS 测试身份和凭据。实际运行前可以先查看两个只读计划。`plan_only` 仅表示列出了计划。

```bash
python3 -B platform/deploy/project-acceptance.py
python3 -B platform/deploy/upgrade-acceptance.py --require-extended
```

- [ ] **F2** 按[七项采集说明](../platform/deploy/project-acceptance.md)和[验收包采集顺序](../platform/deploy/upgrade-acceptance.md#采集顺序)执行完整 `project-acceptance.py --execute`，保留原始 `project.json`。核对 `performance`、`operations`、`handoff`、`devices`、`engines`、`recovery`、`release`。三个规模都要有实测，签名安装包另在对应系统上验证签名、安装、升级和启动。
- [ ] **F3** 按 [v2 扩展证据](../platform/deploy/upgrade-acceptance.md#v2-扩展证据)归档 `thread`、`reply`、`quota`、`candidate` 四份 JSON 和四份独立、脱敏的同名 `.trace`。核对批次、时间、策略、运行和联测作业来源。由受控采集方生成 `manifest.json`，复核人从独立渠道取得可信策略及清单摘要。
- [ ] **F4** 导出 `TRUSTED_POLICY`、`BUNDLE`、`APPROVED_MANIFEST_SHA256` 指向上述输入。将复核结果写到包外。要求退出码 0，`status` 和 `bundle.status` 均为 `passed`，`bundle_version` 为 `v2`，11 项 `checks` 逐项通过。`not_verified` 退出码 2，`failed` 退出码 1。任一未通过都不得写成已完成发布验收。

```bash
python3 -B platform/deploy/upgrade-acceptance.py --execute --require-extended \
  --policy "$TRUSTED_POLICY" --root "$BUNDLE" \
  --manifest-sha256 "$APPROVED_MANIFEST_SHA256" > "$OUT/release-result.json"
result=$?
cat "$OUT/release-result.json"
printf 'Exit code %s\n' "$result"
```

- [ ] **F5** 人工核对 Trace、账号与主机身份、工作流检出记录、审查意见、真实损耗和回退结果。正式放量仍由发布负责人决定。比较单 Agent 与实现者加独立复核者时固定仓库、主机、模型和预算，计入失败与未完成样本，同时记录人工分钟数与每个验收通过变更的成本。

## 回退与记录

发现重复执行、误发草稿、越权、旧 SHA 被判通过或未知副作用时，立即暂停对应自动入口并保留现场。先核对在途请求，再把网关和流程服务统一切回 `off`。停止新澄清任务，保留兼容的服务端。取消 `LUMO_WORKTREE_COW` 只影响新工作树。已受保护任务继续执行原限制。禁止删收据、强行重领或把未确认的写入直接重发。

每次失败另存一条记录。日志不要包含凭据、用户草稿、未脱敏问题正文或私有仓库内容。

| 用例 ID | 机器与提交 | 实际结果与时间 | 证据位置 | 失败原因 / 修复提交 | 复测结果 |
|---|---|---|---|---|---|
| B4 | 本机首轮 | 工作树 98/104 | `run1/worktrees.json` | Git 进程密集，测试等待超时。合并路径与基线查询，调整夹具等待并加入诊断 | 6 个失败用例及 105 项整组复跑通过 |
| B1 | 本机第二轮 | 回环访问受限 | `run2.log` | 沙箱网络限制 | 获准连接隔离库后重跑 |
| B4 | 本机第三轮 | 调度 203/204 | `run3/dispatch.json` | 独立会话采集夹具允许每个真实会话 1 秒。延长测试等待，保留生产配置与断言 | `runner-1.json` 至 `runner-3.json` 各 31 项通过 |
| B2 | 本机第四轮 | 网关 2 个时序用例失败 | `run4/llm-gateway.jsonl` | 用锁与实际批次顺序替代睡眠推测，并修复关闭后可能重新建批和等待数残留 | 四个时序场景各 100 轮及整个批处理包 10 轮均通过竞争检测 |
| A5 | 本机 | DSH 的 pnpm 版本不匹配 | `upstream-build.log` | 在上游目录启动 pnpm | 客户端打包和 4 项构建测试通过 |
| 换机记录 | | | | | |

**本次结论**　单机定向回归通过。五阶段共勾选 27/34，阶段分别为 2/2、8/8、12/12、5/7、0/5。余下 7 项为混合版本回退、双主机恢复及 5 项正式发布核验。缺双机、目标环境、签名包和独立 CI 材料，正式 v2 验收 11 项均为 `not_verified`，暂不放行。完整平台 CI 另见 C4。

[升级方案](./orca-upgrade-plan-2026-12-22.md) · [实现和部署记录](./orca-upgrade-implementation-2026-12-22.md) · [原始故障复现](./review-evidence/2026-12-22-thread-dispatch.md)
