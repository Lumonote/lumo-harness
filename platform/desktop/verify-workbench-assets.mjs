import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import { WORKBENCH_ENTRY_LIMIT, checkWorkbenchModule } from '../dsh-plugins/lumo-ui/workbench-budgets.mjs'

const filePattern = /^([a-z0-9-]{1,90})-([a-f0-9]{24})\.mjs$/u

/** Bind the offline module set to the paths in the already verified client. */
export function verifyWorkbenchAssets(lib, code) {
  const directory = resolve(lib, 'ui-assets')
  assert(lstatSync(directory).isDirectory(), 'Missing regular UI assets directory')
  const read = name => {
    const file = resolve(directory, name)
    assert(lstatSync(file).isFile(), 'Missing regular UI asset: ' + name)
    return readFileSync(file)
  }
  const { bytes, files } = JSON.parse(read('manifest.json'))
  assert.equal(bytes, Buffer.byteLength(code), 'Workbench entry size mismatch')
  assert(bytes <= WORKBENCH_ENTRY_LIMIT, 'Workbench entry exceeds 4 MB')
  const targets = [...code.matchAll(/"\/lumo\/api\/ui-assets\/([^"]+)"/gu)].map(match => match[1])
  assert.deepEqual(files, targets, 'Workbench module manifest differs from client')
  assert.equal(new Set(files).size, files.length, 'Duplicate UI asset')
  const modules = {}
  for (const file of files) {
    const match = file.match(filePattern)
    assert(match, 'Unexpected UI asset name: ' + file)
    assert(!Object.hasOwn(modules, match[1]), 'Duplicate UI module: ' + match[1])
    const body = read(file)
    checkWorkbenchModule(match[1], body.byteLength)
    assert.equal(createHash('sha256').update(body).digest('hex').slice(0, 24), match[2], 'UI asset digest mismatch: ' + file)
    modules[match[1]] = body.byteLength
  }
  for (const required of ['knowledge-surface', 'library-word-editor', 'library-sheet-editor']) {
    assert(modules[required] > 0, 'Missing deferred UI module: ' + required)
  }
  return { bytes, gzipBytes: gzipSync(code).length, modules }
}
