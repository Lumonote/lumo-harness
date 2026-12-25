import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'

const image = join(import.meta.dirname, '../../data-plane/dsh-node')

function workspace(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'lumo-dsh-prune-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  function put(path, content = '{}') {
    mkdirSync(dirname(join(cwd, path)), { recursive: true })
    writeFileSync(join(cwd, path), content)
  }
  put('package.json', '{"name":"@deepseek-ai/dsh-root"}')
  const prune = () => execFileSync(process.execPath, [join(image, 'prune-workspace.mjs')], { cwd })
  return { cwd, put, prune }
}

test('Docker cleanup preserves the nested IM workspace and prunes only generated residue', t => {
  const { cwd, put, prune } = workspace(t)
  const keep = [
    'vendor/im/element/package.json', 'vendor/im/element/tsconfig.json', 'vendor/im/core/package.json',
    'vendor/cordis/package.json', 'packages/client/ui/package.json', 'apps/cli/package.json',
    'vendor/unpublished/src/index.ts', 'packages/client/draft/tsconfig.json',
  ]
  for (const path of keep) put(path)
  put('vendor/im/stale/lib/index.js')
  put('vendor/old/node_modules/legacy/index.js')
  put('packages/client/old/.typecheck/cache')
  put('packages/client/old/tsconfig.tsbuildinfo')
  mkdirSync(join(cwd, 'apps/empty'))

  prune()
  for (const path of keep) assert.equal(readFileSync(join(cwd, path), 'utf8'), '{}', path)
  for (const path of ['vendor/im/stale', 'vendor/old', 'packages/client/old', 'apps/empty']) {
    assert.equal(existsSync(join(cwd, path)), false, path)
  }
})

test('Docker cleanup handles a group with only leftover build output', t => {
  const { cwd, put, prune } = workspace(t)
  put('vendor/im/lib/old.js')
  prune()
  prune()
  assert.equal(existsSync(join(cwd, 'vendor/im')), false)
})

for (const file of ['Dockerfile', 'Dockerfile.resume']) {
  test(`${file} uses shared workspace cleanup before the upstream clean or build`, () => {
    const instructions = readFileSync(join(image, file), 'utf8')
      .replace(/^\s*#.*$/gmu, '').replace(/\\\n/gu, ' ').replace(/\s+/gu, ' ')
    const copy = instructions.indexOf('COPY platform/data-plane/dsh-node/prune-workspace.mjs /tmp/prune-workspace.mjs')
    const run = instructions.indexOf('cd /workspace/deepseek-harness && node /tmp/prune-workspace.mjs')
    const build = instructions.search(/\bpnpm (?:clean|build)\b/u)
    assert.ok(copy >= 0 && copy < run && run < build, 'expected COPY, workspace cleanup, then pnpm clean/build')
    const bundle = instructions.indexOf('pnpm --filter @lumo/dsh-platform-ui run bundle')
    const pruneTests = instructions.indexOf("pruneRuntimeTests('/workspace')")
    assert.ok(bundle > build && pruneTests > bundle, 'test inputs must remain available until the build finishes')
    if (file === 'Dockerfile') {
      assert.ok(pruneTests < instructions.indexOf('COPY --from=dsh-build /workspace /workspace'))
      assert.ok(instructions.includes("pruneRuntimeTests('/opt/lumo-ppt')"))
    }
  })
}
