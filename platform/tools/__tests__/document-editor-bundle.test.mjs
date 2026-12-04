import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import uiBuildConfigs from '../../dsh-plugins/lumo-ui/tsdown.config.ts'
import { DOCUMENT_ASSET_FILES, DOCUMENT_ASSET_PREFIX } from '../../dsh-plugins/lumo-ui/src/document-editor-assets.ts'

const upstream = createRequire(new URL('../../../deepseek-harness/package.json', import.meta.url))
const buildRequire = createRequire(upstream.resolve('tsdown'))
const { rolldown } = await import(pathToFileURL(buildRequire.resolve('rolldown')).href)
const browserBuild = uiBuildConfigs.find(config => config.platform === 'browser')
const wordShaper = browserBuild.plugins.find(plugin => plugin.name === 'lumo-word-shaper')
const source = `./${DOCUMENT_ASSET_FILES[0]}`

for (const [platform, importer] of [
  ['POSIX', '/workspace/node_modules/@docx-editor.dev/core/dist/index.mjs'],
  ['Windows', String.raw`D:\a\lumo-harness\node_modules\@docx-editor.dev\core\dist\index.mjs`],
]) {
  test(`${platform} editor paths keep the async Word shaper outside the CommonJS bundle`, async () => {
    const bundle = await rolldown({
      input: importer,
      platform: 'browser',
      plugins: [wordShaper, {
        name: 'async-word-shaper-fixture',
        resolveId(id) {
          if (id === importer) return id
          if (id === source) return '\0async-word-shaper'
          return null
        },
        load(id) {
          if (id === importer) return `export const loadShaper = () => import(${JSON.stringify(source)})`
          if (id === '\0async-word-shaper') return 'export const shaper = await Promise.resolve(1)'
          return null
        },
      }],
    })
    try {
      const { output } = await bundle.generate({ format: 'cjs', inlineDynamicImports: true })
      assert.equal(output.length, 1)
      assert.ok(output[0].code.includes(`import("${DOCUMENT_ASSET_PREFIX}${DOCUMENT_ASSET_FILES[0]}")`))
    } finally { await bundle.close() }
  })
}

test('other editor chunks and packages retain their normal bundle resolution', () => {
  assert.equal(wordShaper.resolveDynamicImport('./other.js', String.raw`D:\node_modules\@docx-editor.dev\core\dist\index.mjs`), null)
  assert.equal(wordShaper.resolveDynamicImport(source, String.raw`D:\node_modules\another-package\dist\index.mjs`), null)
})
