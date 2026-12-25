import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runDesktopTests } from '../../desktop/test.mjs'

test('clean desktop unit checkout prepares the Windows resource before cargo without building a runtime', () => {
  const root = mkdtempSync(join(tmpdir(), 'lumo-desktop-unit-'))
  try {
    mkdirSync(join(root, 'icons'))
    const png = readFileSync(new URL('../../desktop/icons/icon.png', import.meta.url))
    writeFileSync(join(root, 'icons/icon.png'), png)
    writeFileSync(join(root, 'tauri.test.conf.json'), '{"bundle":{"resources":[]}}')
    let calls = 0
    const result = runDesktopTests({ root, args: ['--no-default-features'], env: { CI: 'true' }, run(command, args, options) {
      calls++
      assert.equal(command, 'cargo')
      assert.deepEqual(args, ['test', '--locked', '--no-default-features'])
      assert.equal(options.cwd, root)
      assert.equal(options.env.CI, 'true')
      assert.deepEqual(JSON.parse(options.env.TAURI_CONFIG), { bundle: { resources: [] } })
      const ico = readFileSync(join(root, 'icons/icon.ico'))
      assert.equal(ico.readUInt16LE(2), 1)
      assert.equal(ico.readUInt16LE(4), 1)
      assert.equal(ico.readUInt32LE(14), png.length)
      assert.equal(ico.readUInt32LE(18), 22)
      assert.deepEqual(ico.subarray(22), png)
      return { status: 17 }
    } })
    assert.equal(calls, 1)
    assert.equal(result.status, 17)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
