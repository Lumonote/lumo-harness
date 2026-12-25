import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { workbenchChunks } from './workbench-chunks.mjs'
import { DOCUMENT_ASSET_FILES, DOCUMENT_ASSET_PREFIX, documentAssetDirectory } from './src/document-editor-assets.ts'

const id = '@lumo/dsh-platform-ui'
const cssPrefix = '\0lumo-css:'

const cssPlugin = {
  name: 'lumo-css-inline',
  resolveId(source: string, importer?: string) {
    if (!source.endsWith('.css') || importer === undefined) return null
    return cssPrefix + (source.startsWith('.') ? resolve(dirname(importer), source) : createRequire(importer).resolve(source)) + '.mjs'
  },
  load(source: string) {
    if (!source.startsWith(cssPrefix)) return null
    const css = readFileSync(source.slice(cssPrefix.length, -4), 'utf8')
    return `const css=${JSON.stringify(css)};if(typeof document!=="undefined"){const s=document.createElement("style");s.dataset.lumo="platform-ui";s.textContent=css;document.head.appendChild(s)}export default {};`
  },
}

const browser = {
  name: `${id}/client`,
  entry: { client: 'src/client/index.tsx' },
  outDir: 'lib', format: 'cjs', platform: 'browser', dts: false, sourcemap: true, clean: false, minify: true,
  alias: { exceljs: createRequire(import.meta.url).resolve('exceljs/dist/exceljs.min.js'), fflate: createRequire(import.meta.url).resolve('fflate/browser') },
  define: { 'import.meta.env': '{"DEV":false}' },
  deps: {
    alwaysBundle: [/^@xterm\//u, /^@docx-editor\.dev\//u, /^(?:exceljs|dompurify|marked|fflate)(?:\/|$)/u],
    neverBundle: [/^react(?:\/|$)/u, /^react-dom(?:\/|$)/u, /^@deepseek-ai\/dsh-client-ui-primitives$/u, /^@deepseek-ai\/dsh-client-ui-renderer(\/|$)/u, /^@deepseek-ai\/dsh-client-ui-theme(\/|$)/u,
      /^@deepseek-ai\/dsh-client-ui-sidebar-documentpreview\/client$/u],
  },
  plugins: [cssPlugin, {
    name: 'lumo-terminal-esm',
    resolveId(source: string) {
      // Avoid shipping the larger UMD runtime alongside the lazy terminal view.
      if (source === '@xterm/xterm') return createRequire(import.meta.url).resolve('@xterm/xterm/lib/xterm.mjs')
    },
  }, {
    name: 'lumo-word-shaper',
    resolveDynamicImport(source: string, importer: string) {
      // The upstream font shaper is an async ESM module. Keep its native import
      // outside the shell's synchronous CommonJS factory and serve it locally.
      // Rolldown supplies native filesystem separators in Windows importer IDs.
      if (source === './dist-M3Q5JCPD.js' && importer.replaceAll('\\', '/').includes('@docx-editor.dev/core/')) return { id: DOCUMENT_ASSET_PREFIX + DOCUMENT_ASSET_FILES[0], external: 'absolute' }
      return null
    },
  }],
  outputOptions: {
    codeSplitting: true,
    entryFileNames: 'client.js',
    chunkFileNames: '[name]-[hash].js',
    plugins: [workbenchChunks(id)],
  },
}

const node = {
  name: id,
  entry: { index: 'src/index.ts' },
  outDir: 'lib', format: 'esm', platform: 'node', dts: false, sourcemap: true, clean: false,
  // This public source subpath uses TypeScript parameter properties. Bundle it
  // so the packaged Node process never has to execute uncompiled dependency TS.
  deps: {
    neverBundle: (source: string) => source !== '@deepseek-ai/dsh-host-authentication-token/src/browser-auth.ts'
      && (/^@deepseek-ai\//u.test(source) || /^node:/u.test(source)),
    alwaysBundle: ['@deepseek-ai/dsh-host-authentication-token/src/browser-auth.ts'],
  },
  plugins: [{
    name: 'lumo-mcp-relay',
    generateBundle(this: { emitFile(asset: { type: 'asset'; fileName: string; source: string }): string }) {
      // McpBridge is bundled into lib/index.js, so its import.meta.url now
      // resolves here. Ship the executable alongside it in previews/releases.
      this.emitFile({ type: 'asset', fileName: 'mcp-relay.mjs', source: readFileSync(new URL('../dual-plugins/src/mcp-relay.mjs', import.meta.url), 'utf8') })
      for (const name of DOCUMENT_ASSET_FILES) this.emitFile({ type: 'asset', fileName: `document-assets/${name}`, source: readFileSync(resolve(documentAssetDirectory(), name)) as never })
    },
  }],
  outputOptions: { entryFileNames: 'index.js' },
}

export default [node, browser]
