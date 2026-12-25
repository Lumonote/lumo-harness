import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Script } from 'node:vm'
import { buildUIAcceptanceFixtureClient, fixtureHostResources } from '../ui-acceptance-fixture.mjs'
import { DOCUMENT_ASSET_FILES, DOCUMENT_ASSET_PREFIX, handleDocumentEditorAsset } from '../../dsh-plugins/lumo-ui/src/document-editor-assets.ts'

test('fixture exposes only the native client, referenced grammar chunks and stylesheet fonts', async () => {
  const { theme, primitives, assets } = await fixtureHostResources()
  const prefix = '/plugins/@deepseek-ai/dsh-client-ui-primitives/'
  const client = assets.get(prefix + 'client.js')
  assert.ok(theme.length && primitives.length)
  assert.equal(client.type, 'text/javascript')
  assert.ok(assets.has(prefix + 'client.python.js'))
  assert.ok([...assets.values()].some(asset => asset.type === 'font/woff2'))
  for (const [path, { type, body }] of assets) {
    assert.ok(path.startsWith(prefix))
    const file = path.slice(prefix.length)
    if (type === 'font/woff2') {
      assert.ok(primitives.includes(path.slice(1)))
      assert.equal(body.toString('ascii', 0, 4), 'wOF2')
    } else if (file !== 'client.js') {
      assert.equal(type, 'text/javascript')
      assert.match(file, /^client\.[\w.-]+\.js$/u)
      assert.ok(client.body.includes('./' + file))
    }
  }
})

test('source workbench compiles as a browser script and loads the Word shaper from its shipped same-origin assets', async () => {
  const importMetaWarnings = []
  const script = (await buildUIAcceptanceFixtureClient({
    onwarn(warning, warn) {
      if (warning.code === 'EMPTY_IMPORT_META') importMetaWarnings.push(warning.message)
      else warn(warning)
    },
  })).toString('utf8')
  assert.deepEqual(importMetaWarnings, [], 'the browser IIFE must resolve production import.meta reads')
  assert.doesNotThrow(() => new Script(script))
  assert.ok(script.includes(`import("${DOCUMENT_ASSET_PREFIX}${DOCUMENT_ASSET_FILES[0]}")`), 'async Word shaper must remain a native same-origin import')
  for (const name of DOCUMENT_ASSET_FILES) {
    let status, body
    const headers = new Map()
    const response = { setHeader(key, value) { headers.set(key, value) }, writeHead(value) { status = value }, end(value) { body = value } }
    assert.equal(handleDocumentEditorAsset({ method: 'GET', url: DOCUMENT_ASSET_PREFIX + name }, response), true)
    assert.equal(status, 200)
    assert.ok(body.length > 0)
    if (name.endsWith('.wasm')) {
      assert.equal(headers.get('Content-Type'), 'application/wasm')
      assert.deepEqual([...body.subarray(0, 4)], [0, 97, 115, 109])
    }
  }
})
