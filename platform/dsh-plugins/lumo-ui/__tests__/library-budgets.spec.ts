import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { verifyWorkbenchAssets } from '../../../desktop/verify-workbench-assets.mjs'
import { checkWorkbenchModule } from '../workbench-budgets.mjs'

it.each([
  ['library-word-editor', 8_000_000],
  ['library-sheet-editor', 1_100_000],
  ['inline-terminal-screen', 370_000],
  ['knowledge-surface', 300_000],
  ['new-view', 350_000],
] as const)('budgets %s independently of the workbench entry', (name, limit) => {
  expect(() => checkWorkbenchModule(name, limit)).not.toThrow()
  expect(() => checkWorkbenchModule(name, limit + 1)).toThrow(name)
  expect(() => checkWorkbenchModule(name, 0)).toThrow(name)
})

it('checks the actual staged bytes even with matching module checksums', () => {
  const lib = mkdtempSync(join(tmpdir(), 'editor-budget-'))
  const directory = join(lib, 'ui-assets')
  try {
    mkdirSync(directory)
    function module(name: string, bytes: number) {
      const body = Buffer.alloc(bytes)
      const digest = createHash('sha256').update(body).digest('hex').slice(0, 24)
      const file = name + '-' + digest + '.mjs'
      writeFileSync(join(directory, file), body)
      return file
    }
    const files = ['knowledge-surface', 'library-word-editor', 'library-sheet-editor'].map(name => module(name, 10))
    function verify() {
      const code = JSON.stringify(files.map(name => '/lumo/api/ui-assets/' + name))
      writeFileSync(join(directory, 'manifest.json'), JSON.stringify({ bytes: Buffer.byteLength(code), files }))
      return verifyWorkbenchAssets(lib, code)
    }
    expect(verify().modules['library-sheet-editor']).toBe(10)
    files.push(module('library-sheet-editor', 20))
    expect(verify).toThrow(/Duplicate UI module/)
    files.pop()
    files[2] = module('library-sheet-editor', 1_100_001)
    expect(verify).toThrow(/library-sheet-editor has 1100001 bytes/)
  } finally { rmSync(lib, { recursive: true, force: true }) }
})
