# platform/ 开发约定

## 第一铁律（最高优先，无例外）

**`deepseek-harness/` 只读。** 本仓库内的所有平台代码通过 dsh **公开扩展面**实现：

- Cordis 插件（独立 npm 包，import `@deepseek-ai/cordis` 公开 API）
- `ctx.*` 注册 service / event / seam provider
- `cordis.patch.yml` 配置覆盖
- preset / `isolate` realm 组合
- dsh 作为依赖引入（**绝不 fork / vendor / monkey-patch**）

从仓库根目录复查[固定上游](./dsh-pin.json)，两个提交号应相同，最后一条命令应无输出。构建时只在隔离副本应用[覆盖层](./dsh-overrides/README.md)。

```sh
node platform/tools/resolve-upstream-ref.mjs
git -C deepseek-harness rev-parse HEAD
git -C deepseek-harness status --porcelain -uno   # 必须无输出
```

## 同引擎不同拓扑（铁律 21）

- 本地单机 `local` 使用 SQLite 和本机文件，无需启动服务器中间件。
- 服务器单例 `standalone` 与集群 `cluster` 复用同一引擎，按[部署清单](./deploy/README.md)装配服务。
- 缺失能力**显式拒绝**（`CapabilityUnavailable`），严禁静默模拟。
- 业务代码**禁止** `if (standalone)` 分支；差异只允许存在于装配层与部署清单。

## 开发

先完成[两套工作区与上游产物准备](../docs/ci-release-contract.md#全新-checkout-的准备与依赖就绪)。在 `platform/` 下执行适合本次修改的检查。

```sh
pnpm run doctor                    # 环境与版本
pnpm run test                      # vitest 单元测试
pnpm run typecheck                 # tsc 严格模式
pnpm run typecheck:client          # 工作台客户端
pnpm run guard                     # 工程守卫
```

- ESM，相对导入带上对应的 `.ts` 或 `.tsx` 后缀。
- 每个 seam 必须配契约测试（`platform/shared/seam-contracts/`），Local 与 Standalone Provider 双向通过。
