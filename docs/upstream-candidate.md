# 验证 DeepSeek Harness 候选版本

[候选工作流](../.github/workflows/upstream-candidate.yml) 每天北京时间 12:15 在默认分支上检查官方 `dsh-v` 标签。也可以在 Actions 的 `upstream-candidate` 中手动指定已发布的标签，填写当前标签可以复验。工作流只申请仓库读取权限，不会直接改动分支、推送或发布。

## 检测与预检

在仓库根目录运行以下命令。检测需要连接上游 Git 仓库。预检只读取独立上游检出中的提交和标签，不安装依赖，也不切换开发工作区。

```sh
pnpm --dir platform upstream:candidate detect
pnpm --dir platform upstream:candidate check
```

检测按数字比较版本和预发布序号，同版本依次为 alpha、beta、rc、正式版。轻量标签直接解析，附注标签取解引用后的提交。自动检测没有新版时返回 `run: false`，不会重复启动全量验收。若正式固定标签丢失、被移动或指定了更旧的候选，检测失败。

本地预检默认使用 [当前固定输入](../platform/dsh-pin.json) 和 `deepseek-harness/`。验证其他候选需准备独立检出，包含候选标签、候选提交和当前固定提交。以下命令的三个环境变量分别表示该检出路径、检测所得的标签和 40 位提交 SHA。

```sh
pnpm --dir platform upstream:candidate check "$DSH_CANDIDATE_ROOT" "$DSH_CANDIDATE_TAG" "$DSH_CANDIDATE_SHA"
```

预检要求检出 HEAD、标签目标和检测结果一致，拒绝被改动的上游源码。工具读取平台插件链接的上游清单，比较版本、Node 要求、包管理器、依赖和导出，检查每个根入口以及 UI 的 `./client` 是否声明类型和运行入口，并在临时副本中验证覆盖层。查看 `platform/.build/upstream-candidate/changes.json` 中的 `files`、`modules`、`root`、`issues` 和 `overlay`。清单检查通过后，实际具名导入、构建、类型和浏览器行为仍需由 CI 验证。

## 审阅与回退

1. 工作流将相同的候选 SHA 并行传给正式 [CI](../.github/workflows/ci.yml) 和 [集群验收](../.github/workflows/cluster-acceptance.yml)。在 `upstream-changes-*` 中查看差异报告，在 `upstream-matrix-*` 的 `matrix.json` 和 `matrix.md` 中核对平台提交、候选提交、验证结果和 Actions 运行记录。
2. 仅当新版本的源码预检、CI 和集群均成功时才生成 `promotion.patch`。任一失败、跳过或取消均不会生成补丁。该补丁保留原有元数据和历史矩阵行，更新固定版本及 [兼容矩阵](dsh-compat.md)。桌面发行包仍标记为待验证，须走正式发布流程。
3. 在与 `matrix.json` 中 `platform` 一致的分支提交上审阅官方运行产物。确认差异仅涉及 `platform/dsh-pin.json` 和 `docs/dsh-compat.md` 后，在仓库根目录检查并应用补丁，按常规流程提交评审。平台或候选提交发生变化时重新验收。

```sh
git apply --stat promotion.patch
git apply --check promotion.patch
git apply promotion.patch
git diff -- platform/dsh-pin.json docs/dsh-compat.md
```

保留该补丁。需要恢复上一固定输入时，在当前分支确认反向差异可应用后执行以下命令，复跑 CI 和集群验收。该操作只恢复源码中的发布输入，已部署的二进制和数据须按对应发行版的回退流程处理。

```sh
git apply --reverse --check promotion.patch
git apply --reverse promotion.patch
```
