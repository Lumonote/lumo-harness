# 工作台指南与产品导览

首次使用请先读工作台指南。下方产品导览和配图保留了早期版本的界面示例，目录数量会随版本和安装状态变化。

| 路径 | 说明 |
| --- | --- |
| [本地工作台指南](./local-agent-workbench.md) | 聊天与终端、工具和模型、历史恢复、群组用量、项目与任务来源 |
| [`2026-single-node-deepseek-harness.md`](./2026-single-node-deepseek-harness.md) | 导览正文（Markdown，图片指向 `assets/article/`） |
| [`assets/article/`](./assets/article/) | 正文内嵌截图（`01.jpg` … `11.jpg`） |
| [`assets/standalone-dsh/`](./assets/standalone-dsh/) | 高清原图（设置、技能市场、专家包、PPT、开放设计、会话日志、插件市场、更新检查、创造模式、知识库阅读器） |
| [`assets/promo/`](./assets/promo/) | 推广图：`promo-1200x511.png`、`promo-2350x1000.png`、`promo-2350x1000@2x.png` |
| [`assets/ads/`](./assets/ads/) | 配图 `deepseek-harness-ad-01…06` 与生成提示词 `*.txt` |

## 导览结构

1. **设置 / 主题面板**：插件化的前端（皮肤、强调色、壁纸可配置；Slot 渲染器隔离单个插件崩溃）
2. **技能市场 SkillHub**：技能 132 个、专家包 13 个，按办公 / 内容创作 / 开发编程 / AI Agent / 行业分桶
3. **插件市场**：在线一键安装，本质是把 `cordis.patch.yml` 以 insert 一行插件的方式叠进插件树
4. **创造模式**：一句话提需求，实时改造工作台（巡视注册表 → 端到端规划 → 改插件 / 路由 / 分页）
5. **生成 PPT**：内容层 × 视觉层分离，模板可替换
6. **开放设计**：从一句话到可编辑的设计方案（布局、组件、信息层级，而非静态图）
7. **会话日志**：Token / 耗时 / 上下文可观测，可观测性本身也是插件

> 截图中的技能 / 插件数量与版本是运行态快照，以实际版本为准。
