import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readlinkSync, existsSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const installer = fileURLToPath(new URL('../remote/lumo-remote.sh', import.meta.url))
const sha = 'a'.repeat(40), release = version => `${version}-${sha.slice(0, 12)}`
const execute = (root, command, args = []) => spawnSync('sh', [installer, command, '--root', root, '--service', 'none', '--health-timeout', '1', ...args], { encoding: 'utf8', timeout: 15_000 })
function fixture(run) {
  const root = mkdtempSync(join(tmpdir(), 'lumo-installer-execution-'))
  try { run(root) } finally { rmSync(root, { recursive: true, force: true }) }
}
function installed(root, version, healthy = true) {
  const dir = join(root, 'releases', release(version)); mkdirSync(join(dir, 'bin'), { recursive: true })
  writeFileSync(join(dir, '.lumo-release'), `version=${version}\ndsh_sha=${sha}\ndsh_tag=test\n`)
  writeFileSync(join(dir, 'bin/lumo-node'), `#!/bin/sh\ncase "$1" in\n--version) echo 'lumo-server ${version} dsh ${sha}';;\n--healthcheck) exit ${healthy ? 0 : 1};;\nrun) exit 0;;\nesac\n`, { mode: 0o755 })
  return `releases/${release(version)}`
}

test('rejects a checksummed legacy bundle without an executable before switching current', () => fixture(root => {
  const tree = join(root, 'tree'); mkdirSync(tree); writeFileSync(join(tree, 'README'), 'missing executable')
  mkdirSync(join(root, 'incoming'))
  const archive = join(root, 'incoming', `${release('2.0.0')}.tgz`)
  assert.equal(spawnSync('tar', ['-czf', archive, '-C', tree, '.']).status, 0)
  const hash = createHash('sha256').update(readFileSync(archive)).digest('hex')
  const result = execute(root, 'install', ['--version', '2.0.0', '--dsh-sha', sha, '--dsh-tag', 'test', '--bundle-sha256', hash])
  assert.equal(result.status, 1, result.stderr)
  assert.doesNotMatch(result.stdout, /result=installed/)
  assert.equal(existsSync(join(root, 'current')), false)
}))

test('unhealthy rollback fails and restores the prior current release', () => fixture(root => {
  const old = installed(root, '1.0.0', false), current = installed(root, '2.0.0')
  symlinkSync(old, join(root, 'previous')); symlinkSync(current, join(root, 'current'))
  const result = execute(root, 'rollback')
  assert.equal(result.status, 1, result.stderr)
  assert.doesNotMatch(result.stdout, /result=rolled-back/)
  assert.equal(readlinkSync(join(root, 'current')), current)
}))

test('retrying rollback keeps its fixed target and never toggles to the newer version', () => fixture(root => {
  const old = installed(root, '1.0.0'), current = installed(root, '2.0.0')
  symlinkSync(old, join(root, 'previous')); symlinkSync(current, join(root, 'current'))
  for (let n = 0; n < 2; n++) {
    const result = execute(root, 'rollback', ['--operation-id', 'same-rollback'])
    assert.equal(result.status, 0, result.stderr)
    assert.equal(readlinkSync(join(root, 'current')), old)
  }
}))

test('manual rollback without an operation id is also repeatable', () => fixture(root => {
  const old = installed(root, '1.0.0'), current = installed(root, '2.0.0')
  symlinkSync(old, join(root, 'previous')); symlinkSync(current, join(root, 'current'))
  for (let n = 0; n < 2; n++) {
    const result = execute(root, 'rollback')
    assert.equal(result.status, 0, result.stderr)
    assert.equal(readlinkSync(join(root, 'current')), old)
  }
}))

test('a completed operation cannot roll back a later upgrade', () => fixture(root => {
  const old = installed(root, '1.0.0'), current = installed(root, '2.0.0')
  symlinkSync(old, join(root, 'previous')); symlinkSync(current, join(root, 'current'))
  assert.equal(execute(root, 'rollback', ['--operation-id', 'old-operation']).status, 0)
  rmSync(join(root, 'current')); symlinkSync(installed(root, '3.0.0'), join(root, 'current'))
  const result = execute(root, 'rollback', ['--operation-id', 'old-operation'])
  assert.equal(result.status, 1)
  assert.equal(readlinkSync(join(root, 'current')), `releases/${release('3.0.0')}`)
}))
