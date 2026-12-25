import { defaultExclude, defineConfig } from 'vitest/config'
import { fileURLToPath } from 'node:url'
import { existsSync } from 'node:fs'

// Newer upstream builds expose the browser entry through the shell's module
// loader. Vitest runs without that loader, so use the public source entry.
const primitiveClient = new URL('../deepseek-harness/packages/client/ui-primitives/src/client/index.ts', import.meta.url)

export default defineConfig({
  resolve: {
    alias: {
      ...(existsSync(primitiveClient) ? { '@deepseek-ai/dsh-client-ui-primitives': fileURLToPath(primitiveClient) } : {}),
      // 这两个公开 viewer 由隔离 DSH 覆盖层导出；平台 UI 单测只验证调用边界，
      // 不依赖源树里不存在的覆盖层 client bundle 或浏览器 PDF/Excel 引擎。
      '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/client': fileURLToPath(new URL('./dsh-plugins/lumo-ui/__tests__/fixtures/document-preview.ts', import.meta.url)),
    },
  },
  test: {
    // Native APFS measurements need a dedicated Mac. The cross-platform
    // worktree specs remain part of every run, including Linux CI.
    include: ['**/*.spec.{ts,tsx}', ...(process.env.LUMO_REQUIRE_DARWIN_COW === '1'
      ? ['dsh-plugins/acp-engines/__tests__/worktree-darwin.native.ts'] : [])],
    // `.build/deepseek-harness` 是覆盖层暂存的上游副本（见 dsh-overrides/prepare-runtime.mjs）。
    // 它带着上游自己的 939 个用例，且 node_modules 是软链回源树的 —— 在平台的 vitest
    // 配置下跑必然大面积失败。上游用例归上游跑，平台套件只管 platform 自己的代码。
    exclude: [...defaultExclude, '.build/**'],
    environment: 'node',
    // 活库 spec 的 DSN 名字归一：把统一的 `LUMO_TEST_PG_DSN` 兜底成各子系统名
    // （`SESSION_LOG_TEST_DSN` 等）。没有这一步，只设统一 DSN 会让这些 spec 静默
    // 跳过而验收链仍打印「通过」——理由见 vitest.setup.ts。
    setupFiles: ['./vitest.setup.ts'],
  },
})
