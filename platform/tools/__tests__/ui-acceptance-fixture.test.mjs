import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Script } from 'node:vm'
import { buildUIAcceptanceFixtureClient } from '../ui-acceptance-fixture.mjs'
import { DOCUMENT_ASSET_FILES, DOCUMENT_ASSET_PREFIX, handleDocumentEditorAsset } from '../../dsh-plugins/lumo-ui/src/document-editor-assets.ts'

test('source workbench compiles as a browser script and loads the Word shaper from its shipped same-origin assets', async () => {
  const script = (await buildUIAcceptanceFixtureClient()).toString('utf8')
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
