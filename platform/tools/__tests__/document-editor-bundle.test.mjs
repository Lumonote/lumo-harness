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
      const { output } = await bundle.generate({ format: 'cjs', codeSplitting: false })
      assert.equal(output.length, 1)
      assert.ok(output[0].code.includes(`import("${DOCUMENT_ASSET_PREFIX}${DOCUMENT_ASSET_FILES[0]}")`))
    } finally { await bundle.close() }
  })
}

test('other editor chunks and packages retain their normal bundle resolution', () => {
  assert.equal(wordShaper.resolveDynamicImport('./other.js', String.raw`D:\node_modules\@docx-editor.dev\core\dist\index.mjs`), null)
  assert.equal(wordShaper.resolveDynamicImport(source, String.raw`D:\node_modules\another-package\dist\index.mjs`), null)
})

test('split entry registers synchronously, shares host and app state, and evaluates a deferred editor once', async t => {
  const { constants, runInNewContext } = await import('node:vm')
  const { mkdir, mkdtemp, readdir, rm, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join, resolve } = await import('node:path')
  const { WORKBENCH_ASSET_PREFIX } = await import('../../dsh-plugins/lumo-ui/src/workbench-assets.ts')
  const root = await mkdtemp(join(tmpdir(), 'lumo-split-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const assets = join(root, 'ui-assets')
  const stale = 'old-editor-' + '0'.repeat(24) + '.mjs'
  await mkdir(assets)
  await writeFile(join(assets, stale), '')
  await writeFile(join(assets, 'keep.txt'), '')
  const modules = {
    main: 'export {selection} from "shared"; export const enter=()=>import("library-sheet-editor");',
    shared: 'export const selection={project:"one"};',
    'library-sheet-editor': 'import {selection} from "shared"; import {boot} from "host"; boot(); export {selection};',
  }
  const file = name => resolve(root, 'src/client', name + '.ts')
  const bundle = await rolldown({
    input: 'main', platform: 'browser', external: ['host'],
    plugins: [{
      name: 'test-ui',
      resolveId: name => Object.hasOwn(modules, name) ? file(name) : null,
      load: path => Object.entries(modules).find(([name]) => path === file(name))?.[1],
    }],
  })
  try {
    const { output } = await bundle.write({ ...browserBuild.outputOptions, dir: root, format: 'cjs', minify: true })
    const files = await readdir(assets)
    assert(!files.includes(stale))
    assert(files.includes('keep.txt'))
    const script = output.find(item => item.fileName === 'client.js').code
    assert.ok(script.includes(WORKBENCH_ASSET_PREFIX))
    const local = pathToFileURL(join(root, 'ui-assets')).href + '/'
    let entry, calls = 0
    runInNewContext(script.replaceAll(WORKBENCH_ASSET_PREFIX, local), {
      URL, window: { location: { origin: 'https://fixture.invalid' }, __ModuleLoader__: { load(record) { entry = record } } },
    }, { importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER })
    const rootModule = entry.factory(id => { assert.equal(id, 'host'); return { boot() { ++calls } } })
    assert.equal(calls, 0)
    rootModule.selection.project = 'two'
    const [a, b] = await Promise.all([rootModule.enter(), rootModule.enter()])
    assert.equal(a, b)
    assert.equal(a.selection, rootModule.selection)
    assert.equal(a.selection.project, 'two')
    assert.equal(calls, 1)
  } finally { await bundle.close() }
})
