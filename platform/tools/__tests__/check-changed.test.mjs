import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { changedFiles, affectedGoModules } from '../check-changed.mjs'

test('full gate resolves installed CLIs without bootstrapping a package manager', () => {
  const gate = fileURLToPath(new URL('../check-changed.mjs', import.meta.url))
  const output = execFileSync(process.execPath, [gate, '--scope=ts', '--all', '--dry-run'], { encoding: 'utf8' })
  assert.match(output, /typescript\/bin\/tsc -b --noEmit/u)
  assert.match(output, /dsh-plugins\/lumo-ui\/tsconfig\.check\.json --noEmit/u)
  assert.match(output, /vitest\.mjs run --maxWorkers=2/u)
  assert.doesNotMatch(output, /: pnpm /u)
})

test('gate includes staged, unstaged and untracked files including spaces', () => {
  const root = mkdtempSync(join(tmpdir(), 'lumo-gate-'))
  const git = args => execFileSync('git', args, { cwd: root, stdio: 'pipe' })
  try {
    git(['init']); git(['config', 'user.name', 'Gate']); git(['config', 'user.email', 'gate@example.invalid'])
    writeFileSync(join(root, 'tracked'), 'initial\n'); git(['add', '.']); git(['commit', '-m', 'initial'])
    writeFileSync(join(root, 'tracked'), 'modified\n'); writeFileSync(join(root, 'new file.ts'), 'new\n')
    assert.deepEqual(changedFiles(root).sort(), ['new file.ts', 'tracked'])
    git(['add', 'tracked']); assert.equal(changedFiles(root).includes('tracked'), true)
    assert.throws(() => changedFiles(root, 'not-a-revision'))
  } finally { rmSync(root, { recursive: true, force: true }) }
})
test('Go change selection includes transitive replacements and nested modules', () => {
  const root = mkdtempSync(join(tmpdir(), 'lumo-gate-go-'))
  try {
    for (const [name, content] of Object.entries({ library: 'module library', service: 'replace library => ../library', gateway: 'replace service => ../service', 'gateway/contract': 'module contract', unrelated: 'module unrelated' })) {
      const path = join(root, 'control-plane', name); mkdirSync(path, { recursive: true }); writeFileSync(join(path, 'go.mod'), content)
    }
    assert.deepEqual(affectedGoModules(root, ['platform/control-plane/library/source.go']), ['gateway', 'library', 'service'])
    assert.equal(affectedGoModules(root, [], true).includes('gateway/contract'), true)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
