# 工作台离线分包

DSH 同步调用 `lib/client.js` 的注册工厂。保留首次注册所需的模块和共享状态，页面入口使用 `lazySurface(() => import('./页面.tsx').then(m => m.组件))`。Word、Excel 在新建或打开相应文件时加载。文档字体整形器沿用 `lib/document-assets/`。

`workbench-chunks.mjs` 依据同一次 Rolldown 构建的依赖关系划分模块。宿主提供 React 和 DSH 依赖。每个插件实例缓存已执行的模块，多个页面可共享项目选择、创作交接和导航状态。需要跨页面复用的服务应放在单独的模块，避免静态导入整个页面。

发布时将 `lib/client.js`、`lib/ui-assets/manifest.json` 和其中列出的 `.mjs` 文件一并复制。宿主仅通过同源 `/lumo/api/ui-assets/` 返回清单中的脚本。桌面验收核对客户端引用、清单和各脚本的内容摘要。入口原始体积上限为 4 MB，构建测试另检查 gzip 后小于 1 MB。

从 `platform/` 目录执行以下命令验证同步注册、按需加载、产物体积和静态资源路由。

```sh
node --test tools/__tests__/document-editor-bundle.test.mjs tools/__tests__/lumo-ui-build.test.mjs
pnpm exec vitest run dsh-plugins/lumo-ui/__tests__/workbench-assets.spec.ts
```
