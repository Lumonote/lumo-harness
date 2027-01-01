# Lumo Harness 图文操作手册

[项目首页](../../README.md)　/　[文档地图](../README.md)　/　[版本变化](../../CHANGELOG.md)

第一次使用，先做一次[普通对话](./local-agent-workbench.md#第一次对话)。已有工具账号，可以直接从[打开项目](./local-agent-workbench.md#找到正确入口)开始。负责团队交付，请从[建立计划](./project-delivery.md#建立计划)开始。

[![新建独立会话时的聊天和终端选择](assets/workbench/chat-mode.png)](./local-agent-workbench.md#找到正确入口)

## 按任务查找

| 你现在要做的事 | 对应步骤 |
| --- | --- |
| 安装、升级或换机器 | [下载安装与首次运行](../../platform/desktop/README.md#下载安装与首次运行) · [备份与回退](../../platform/desktop/README.md#备份升级与回退) · [Linux](../linux-desktop.md) |
| 使用本机开发工具 | [工具与模型](./local-agent-workbench.md#安装工具和选择模型) · [终端与多标签](./local-agent-workbench.md#切换聊天和终端) · [恢复历史](./local-agent-workbench.md#从历史记录继续) |
| 分派多人协作 | [工单转草稿](./local-agent-workbench.md#把外部工单写入普通对话) · [群组分工](./local-agent-workbench.md#创建群组并分工) · [轨迹与用量](./local-agent-workbench.md#追踪执行与查看用量) |
| 并行开发、逐条验收和恢复任务 | [群组项目流程与自主协作](./autonomous-workflow.md) |
| 选择 Agent 和模型 | [智能调度与费用分析](./smart-routing.md) · [模型网关路由](../configuration.md#模型网关路由) |
| 从材料生成交付物 | [核对来源](./knowledge-and-creation.md#检索与核对引用) · [报告、PPT 与设计稿](./knowledge-and-creation.md#生成与核对成果) · [正文编辑与恢复](./knowledge-and-creation.md#编辑保存和恢复) |
| 给工作台增加能力 | [技能、专家与插件](./knowledge-and-creation.md#管理技能与专家) · [电脑操作](../../platform/dsh-plugins/computer-use/README.md) · [桌面伙伴](../../platform/desktop/README.md#lumo-桌面伙伴) |
| 加入团队、绑定设备 | [登录服务器](./local-agent-workbench.md#连接团队服务器) · [绑定项目与接单](../../platform/desktop/README.md#本机接入分布式服务器) · [设备网关](../desktop-devices.md) |
| 跨电脑交接和隔离运行代码 | [转接对话与任务回执](./machine-handoffs.md) · [对话沙箱、跨节点恢复和 GPU 调度](./cluster-sandboxes.md) |
| 推进项目和验收 | [移交计划](./project-delivery.md#从本机群组移交) · [看板](./project-delivery.md#启动派单与看板) · [排期](./project-delivery.md#排期与跨项目资源) · [多仓交付](./project-delivery.md#审阅与交付) |
| 处理待办和异常 | [问答与自动化](./project-delivery.md#问答与自动化) · [费用与预算](./project-delivery.md#费用与预算) · [断线、回执与改派](./project-delivery.md#断线与异常恢复) |
| 部署与维护服务 | [开发栈试用](../../platform/deploy/README.md#隔离的服务器开发栈) · [日常操作](../../platform/deploy/README.md#部署与日常操作) · [诊断与验收](../workbench-verification.md) · [升级与回滚](../release-rollback.md) |

## 截图导览

**本地查看**　用浏览器打开 [index.html](./index.html)，可按场景浏览 18 个界面。用左右方向键翻页，点击截图放大，按 Esc 返回。保留仓库目录结构即可离线使用。在 GitHub 浏览时可直接使用下方图册。

点击缩略图查看全尺寸 PNG。正文里按操作步骤穿插细节图，全部 [18 张截图](./assets/workbench/) 存在仓库内。

| 本机协作 | 团队项目 |
| :--- | :--- |
| [![创建协作群组](assets/workbench/group-create.png)](assets/workbench/group-create.png) | [![搜索功能发布看板](assets/workbench/board.png)](assets/workbench/board.png) |
| **创建群组**　给角色分配工具与职责 | **任务看板**　定位阻塞和待评审任务 |
| [![订单导出群聊与成员](assets/workbench/group.png)](assets/workbench/group.png) | [![任务依赖与甘特图](assets/workbench/schedule.png)](assets/workbench/schedule.png) |
| **角色接力**　查看各成员的回复与工具 | **排期**　检查关键路径及预计延期 |
| [![按成员查找工具结果](assets/workbench/trace.png)](assets/workbench/trace.png) | [![交付清单与代码验证状态](assets/workbench/delivery.png)](assets/workbench/delivery.png) |
| **执行轨迹**　回到一次具体操作 | **交付核对**　区分业务结果与代码验证 |

| 资料库 | 技能管理 |
| :--- | :--- |
| [![选择资料来源](assets/workbench/library.png)](assets/workbench/library.png) | [![查看技能与运行权限](assets/workbench/skills.png)](assets/workbench/skills.png) |
| **查找资料**　按知识空间检索 | **运行时技能**　检查当前可用能力 |

截图使用 v2.0.1 源码、固定版本 DSH 和 Chromium。深色界面、菜单、表单及项目面板来自实际组件。演示账号、工具可用性、任务、用量和诊断结果由隔离数据提供。终端图展示打开方式，未启动真实 Shell。截图不证明外部服务、模型调用、真实集群或安装包已通过验收。[截图来源与复核方法](../workbench-verification.md#手册截图与验收范围)

## 早期导览与宣传素材

下列内容保留早期单机版的设计与产品介绍。当前操作路径请以上方手册为准，示例中的数量会随版本和安装情况变化。

- [原单机版导览](./2026-single-node-deepseek-harness.md) · [配文截图](./assets/article/) · [高清原图](./assets/standalone-dsh/)
- [横幅](./assets/promo/) · [产品宣传图与提示词](./assets/ads/) · [服务介绍素材](./assets/opc-ads/README.md)
