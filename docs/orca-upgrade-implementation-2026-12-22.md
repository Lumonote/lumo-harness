# Lumo Harness 升级开发与验证记录

2026-12-22 · [方案与问题编号](./orca-upgrade-plan-2026-12-22.md) · 开发前基线 `v1.3.1` 分支 `fe16ad1aaaa1c0c6377745c6d20b258187caf44d`

**交付状态**　2026-12-25 已补做 [Docker 单机回归与专项测试](./review-evidence/2026-12-25-docker.md)。独立双机、签名构建和受控 CI 仍待验收。请从[换机验收 Checklist](./upgrade-checklist-2026-12-22.md)开始。第 4 节保留上一批代码的历史记录，不覆盖本轮新增功能。

## 1. 逐项对照

| 编号 | 实际改动与入口 | 边界和异常处理 |
|---|---|---|
| P0-1 回执 | [执行器](../platform/dsh-plugins/agent-teams/src/thread-dispatch.ts)拆开运行与写回执，核对 HTTP 成功响应中的实际命令、运行与终态。[协作服务](../platform/control-plane/collaborator/internal/store/thread_command_receipts.go)在事务内核对权威回合。新增[跨进程故障用例](./review-evidence/2026-12-22-thread-http.md) | 丢响应时先读。仅同一命令仍为已领取才允许再补一次同值回执。没有证明时保留核查状态，禁止通过请求失败推断任务失败 |
| P0-2 核查 | 「项目工作 → 线程核查」展示任务、线程、节点、轮次、领取时间、最近确认进展、回合、后续尝试和处置原因。新增[范围查询](../platform/control-plane/collaborator/internal/store/thread_command_attention.go)及领取和更正审计 | 可补录已结束且清理完成的回合。冲突、身份变化、失联和清理中保留现场。旧记录不批量改写，停止或改派走原任务恢复流程 |
| P0-3 授权 | 计划等待提示信号截止与计量期限。原协调方可在核查页确认原预算后[重新授权](../platform/dsh-plugins/agent-teams/src/thread-command-management.ts) | 仅针对可证实尚未准入的意图。重新校验原父会话、身份、项目、预算与模型，旧委派不能再采用。中途断开先核对，已开始执行的命令不能借续签重启 |
| P0-4 交付 | 「项目计划 → 交付」分开显示内部证据、独立复核、业务结果、仓库发布与外部检查。列表、明细、导出与复盘带验证范围 | 内部完整度不能使代码检查变绿。普通报告显示不适用。缺策略、缺提交、过期、离线及无权读取均不能沿用通过结果 |
| P0-5 验收 | [本地 Docker 回归](../platform/deploy/upgrade-local.sh)为各组分配临时库。[升级门禁](../platform/deploy/upgrade-acceptance.md)复核原有七项及线程、问答、容量、候选四个演练。新批次使用 v2 和 `--require-extended` | 开发回归、签名包、双主机和实际部署证据分别采集。缺项、跳过、旧包或过期时不放行。独立渠道确认来源与摘要 |
| P1-1 问答 | 人工执行者在「我的待办」「执行详情」提问、答复、撤回、领取和确认。受管 Agent 可使用[单次澄清](./runtime-clarification.md)，在模型执行前检查实例、会话、尝试、问答修订和接收凭据 | 仅明确启用的无工具根文本任务，答复可能发送给该模型提供商。查看、领取、绑定、实际继续分别显示。无可信输入通道的终端不注入答复，澄清输出不能充当独立复核 |
| P1-2 容量 | 流程 `llm.answer` 可选受控等待，网关按供应商账号协调准入和租户轮转。进程退出后其他实例可凭锁和单次回执接管同一等待，保留原期限。[运行说明](../platform/control-plane/llm-gateway/flow-capacity.md) | 默认关闭。仅接管网关证明未派发的原请求。重查权限、预算和路由。已发送或效果未知、缺凭据、有未决节点、个人草稿、普通交互及第三方 CLI 均不自动补发 |
| P1-3 候选检查 | [Governance](../platform/control-plane/governance/candidate-checks.md)和[只读连接器](../platform/control-plane/connector-gateway/github-ci-checks.md)分别核对 GitHub 分支、活动合并队列和同一计划下 2–4 个仓库的联测。工作台可重新核验和导出，验收前服务端重查 | 校验每仓真实被测提交、清单、工作流与重跑，联测需锚点工作流中绑定组合摘要的独立作业。队列更新、伙伴变更或缺权限时不得沿用旧结论。仅覆盖受支持的受控 PR，不执行合并 |
| P1-4 接手 | 问题可指定成员、提出转交、撤回、婉拒或接手。新责任人确认后旧修订失效。运行详情保留原有进度、执行者、节点及改派入口 | 转交范围限答复责任。执行者变更仍需停止证明、原恢复授权和新运行。未开放任意 Bot 接管会话、工具审批或合并权限 |
| P1-5 性能 | 会话历史、群组与 ACP 工具活动、执行记录按 48 行展示，支持跨页定位。后台页面暂停相应轮询。自检可看[页面计时](../platform/dsh-plugins/lumo-ui/src/client/workbench-timing.ts)。群组项目可看[首个本地检查耗时](../platform/dsh-plugins/lumo-ui/src/client/workflow-timing.tsx) | 页面每阶段只保留最近 100 个数值，满 20 个显示 P50/P95。首项失败和缺证据单列。浏览器挂载耗时、Git 准备、本地检查和独立 CI 各用自己的口径 |
| P2-1 多仓 | [群组项目](./project-repositories-2026-12-22.md)按宿主映射选仓，逐仓分配任务和检查。组合快照绑定每个基线与提交，逐仓确认快进，失败后可核查。子代理与群组复用[工作树版本与范围](../platform/dsh-plugins/lumo-ui/src/client/worktree-evidence.tsx) | 同一流程固定一个宿主。无跨机迁移、目录同步和跨仓原子提交。两种来源保留原始记录，缺字段明确标注 |
| P2-2 试验 | Linux 使用强制 reflink，macOS 使用 Apple 开发工具调用 `fclonefileat`。群组和 ACP 可启用本机空闲摘录。任务产物区支持[页面与视频反馈](../platform/dsh-plugins/lumo-ui/src/client/visual-evidence.tsx)，绑定附件、提交、路由、浏览器、CSS 视口与帧时间 | 克隆和摘录默认关闭。Git 注册前不满足条件可回退，注册后异常保留现场。摘录仅填入空白草稿。反馈仅对可上传且未封存的运行开放，不能替代断言 |

## 2. 操作与处置

### 线程成功但回执未确认

1. 在「项目工作」打开「线程核查」。范围限定当前登录者、项目和该协调运行时绑定的节点配置。工作台按可见任务过滤，只有项目有写权限且任务角色为贡献者时才显示处置动作。未装配分布式运行时或服务离线时显示不可用。
2. 看到「回合已结束，命令回执待补齐」时执行「核对回执」。系统只查已保存的原回合并补齐命令，随后重新读取清单。未收到对应命令的有效终态时显示未确认。浏览器不会拿到领取令牌、委派引用及原命令正文。
3. 其他原因先查看原任务、节点和审计。发现后续尝试、旧终态矛盾或外部写入效果不明时，核对原运行、计量和工具效果。不要把未决命令强制改为待执行。
4. 仅对「计量授权已过期」的合格命令显示重新授权。核对原始项目、任务、费用和信号期限后点击「确认使用原预算」。原协调会话已退出时需人工处理。授权更新不代表已领取或已有结果。

[390 CSS 像素离线截图](./review-evidence/2026-12-22-thread-390.png) · [1440 CSS 像素离线截图](./review-evidence/2026-12-22-thread-1440.png) · [修复前后同脚本对照](./review-evidence/2026-12-22-thread-dispatch.md)

### 答复未被接收

在「我的待办」打开问题。答复超时未确认时，保留原操作 ID 查询或同值重试。若版本已变，刷新并查看新责任人、节点及尝试。人工执行者收到答复后依次领取、确认接收、报告已继续。旧运行发生变化后，原答复只供核对。

受管 Agent 任务在首行填入 `/clarify 使用哪个币种？`，换行后写正文。使用前按[运行时权限与恢复手册](../platform/control-plane/governance/runtime-questions.md)核对无工具预设、用户权限与节点版本。等待占用原任务时限。

[治理说明](../platform/control-plane/governance/README.md)列出问答 API 和指标。调度循环每 30 秒采样，未接收超过 5 分钟计入超时。多副本读同一数据库时按最新有效样本取最大值。接收记录、任务状态、复核与验收分别保留。

### 当前交付能否通过

在项目交付页核对实际被测提交、CI 运行、尝试和外部链接。当 PR 换头、检查重跑或策略改变，重新拉取检查。已观察过的核验摘要进入任务审计，未采集到的历史重跑无法追补。即使显示单仓已通过，仍须看合并候选和仓库保护规则。人工截图、Trace 和视频帧放在允许写入的任务附件中，不能给封闭交付任务扩大附件权限。

## 3. 部署顺序与回退

1. **迁移与备份**　按原部署流程备份隔离库，依次应用 [070 线程审计](../platform/deploy/migrations/070_thread_command_audit.sql)、[071 候选策略](../platform/deploy/migrations/071_candidate_checks.sql)、[072 问题与收据](../platform/deploy/migrations/072_task_questions.sql)、[073 运行时澄清](../platform/deploy/migrations/073_runtime_questions.sql)和[075 组合候选](../platform/deploy/migrations/075_candidate_combinations.sql)。同步[计量共享结构](../platform/control-plane/metering-schema/settlement.sql)并允许网关初始化容量表。Flows 在启动时维护 `flow_answer_waits`，此批没有 074 号脚本。已登记五份新增迁移的摘要，历史迁移保持不变。
2. **先服务端**　先更新 Collaborator、Governance、Connector Gateway、计量和网关，再更新流程、运行节点、工作台代理和客户端。分布式执行沿用 `LUMO_THREAD_EXECUTION` 的固定用户、项目、独立 Agent 和宿主配置，要求 `distributed=true`、会话所有权服务及有效的父级计量权限。网关所有副本就绪后再升级 Flows。更新完所有可领取节点后才使用重新授权和单次澄清。旧版本不能理解新授权时先暂停相关派发。
3. **按需启用 CI**　使用[连接器模板](../platform/shared/connectors/github.ci-checks.example.json)和[配置示例](../platform/control-plane/governance/candidate-checks.md)登记专用只读凭据、工作流 ID 与必需作业。先观察，再对新任务启用强制检查。回退时追加观察策略，原来已受保护的任务保持保护。
4. **按需启用容量等待**　Compose 及 Helm 已接入。默认 `off`。在 Flows 和 LLM Gateway 注入相同的专用密钥 `LUMO_LLM_CAPACITY_SECRET`，至少 32 字节，Helm 使用 `llmCapacity.secretName` 引用。两端 `LUMO_LLM_CAPACITY_MODE` 或 Helm `llmCapacity.mode` 同时切到 `shadow`。只在已授权自动流程节点设置 `config.waitForCapacity=true`。影子模式仍会正常调用模型并可能计费。观察通过后再评估 `auto`。回退前暂停自动化、核对在途结果，统一切回 `off`。
5. **按宿主启用工作区试验**　通过 `LUMO_PROJECT_REPOSITORIES` 和 `LUMO_NODE_ID` 注册允许目录。另行决定是否设置 `LUMO_WORKTREE_COW=1`。取消试验后新任务走普通 Git。已部分合入的仓库须逐仓核查和处置。保留原工作区、提交和审计。个人摘录开关在「话题与运行 → 继续新话题」中，可随时关闭。

出现重复写入、旧候选被判通过、草稿误发或权限错配时，暂停对应自动入口，保留未决命令、计量、问题与审计。降级时保留兼容的服务端，禁止删除收据或绕过已冻结的验收策略。

## 4. 首轮历史验证与放行条件

以下结果早于本轮跨进程故障用例、受管澄清、流程等待接管、队列与跨仓联测、原生 APFS 克隆以及 v2 门禁。部分套件重叠，数量不相加。

| 验证 | 本地结果 |
|---|---|
| 分派故障 | 原五场景复跑。两类成功回执网络错误均只请求成功状态，原执行器各启动一次。无查询能力的夹具保留未确认 |
| PostgreSQL | 临时 PostgreSQL 17 独立库。54 项迁移与启动结构检查通过。Governance、Collaborator 全模块 Go 测试通过，包含并发、撤权、旧回合、审计和问答。测试库已停止清理 |
| 网关与流程 | Connector Gateway、LLM Gateway、Flows 和 Observability 模块测试通过。使用模拟外部接口，覆盖同库双实例、排队和冷却。没有消耗真实账号额度 |
| 客户端与工作区 | 线程、问答、交付及性能等 11 个文件 91 项通过。项目流程与工作树 12 个文件 128 项通过，包含真实双仓 Git。计时兼容性、目录及界面再跑 4 个文件 22 项通过。另有计量委派、权限竞争、长列表与旧响应定向回归 |
| 浏览器 | 离线 Chrome 在 1440、900、600、390 CSS 像素宽度完成工作台与群组验收，含回执核对和清单刷新，共生成 136 张截图。样例数据由页面内存提供，已阻断外部网络请求 |
| 工程与部署 | 服务端与客户端 TypeScript、桌面插件类型入口与按需加载、六项工程门禁、部署目录 Python 83 项测试通过。Compose 分别渲染单机与集群配置。Helm lint 和默认、shadow、auto 三种渲染结构通过。未知模式、缺密钥及缺少配套服务被拒绝 |
| 性能试验 | 10,000 条事件的模拟列表仅挂载 48 行。本机强制克隆返回 `ENOSYS`，普通检出回退通过。克隆成功分支用模拟复制原语配合真实 Git。尚无可引用的 CoW 加速比、生产延迟或成本收益 |

**回归中发现并修正的问题**　桌面插件的隔离加载环境缺少高精度时钟，原计时代码会阻断按需视图加载。现在缺时钟时跳过采样，保持原打包验收要求。另一次运行中 Node 代理启动告警进入了命令夹具的标准错误流。只在该单测中取消环境代理开关，保留严格的输出相等校验，扩展敏感变量过滤断言。较大的工作树套件改为单进程并发上限后完整跑通。

**首轮复核入口**　在仓库根目录执行以下只读计划或本地测试。浏览器脚本需要可用的 Playwright 与 Chromium，新输出目录须不存在。数据库测试请分别使用独立临时库，不要把测试连接串设为业务数据库。

```sh
python3 -B platform/deploy/upgrade-acceptance.py
python3 -B -m unittest discover -s platform/deploy/tests
helm lint platform/deploy/helm/lumo-platform
node platform/tools/project-ui-acceptance.mjs "$(mktemp -d)/project"
cd platform
node tools/guards/run.mjs
node --test tools/__tests__/lumo-ui-build.test.mjs
node_modules/.bin/tsc -p tsconfig.json --noEmit
node_modules/.bin/tsc -p dsh-plugins/lumo-ui/tsconfig.check.json --noEmit
```

**首轮发布取证记录**　按[升级验收手册](../platform/deploy/upgrade-acceptance.md)分别采集原七项报告及线程、答复、容量、候选四类真实演练，用受信策略和独立清单摘要复核。无环境资料时，本次实际执行默认入口得到 `plan_only`，空材料执行 `--execute` 得到 `not_verified` 和退出码 2。真实双主机断网、签名安装包、真实 GitHub 工作流、对象存储、供应商自然限流和成本对照仍待对应环境验证。
