import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { afterEach, test } from 'node:test'
import { ensureSqliteRuntime } from '../../desktop/sqlite-runtime.mjs'

const roots = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function fixture() {
  const root = mkdtempSync(resolve(tmpdir(), 'sqlite-abi-'))
  roots.push(root)
  const packageRoot = resolve(root, 'package')
  const binary = resolve(packageRoot, 'build/Release/better_sqlite3.node')
  mkdirSync(resolve(packageRoot, 'build/Release'), { recursive: true })
  writeFileSync(resolve(packageRoot, 'package.json'), '{"name":"better-sqlite3","version":"12.11.1"}')
  writeFileSync(binary, 'node22')
  const calls = []
  const options = { packageRoot, cacheRoot: resolve(root, 'cache'), nodeBinary: '/packaged/node', platform: 'darwin', arch: 'arm64', installer: '/official/prebuild-install.js', run(command, args, opts) {
    calls.push({ command, args, opts })
    if (args[0] === '--version') return { status: 0, stdout: 'v24.22.3\n' }
    if (args[0] === '-e') return { status: readFileSync(binary, 'utf8') === 'node24' ? 0 : 1, stderr: 'ABI mismatch' }
    writeFileSync(binary, 'node24')
    return { status: 0 }
  } }
  return { options, calls, binary }
}
test('repairs an old ABI using official target options and verifies an actual in-memory query', () => {
  const { options, calls } = fixture()
  assert.equal(ensureSqliteRuntime(options).repaired, true)
  const install = calls.find(call => call.args[0] === options.installer)
  assert.deepEqual(install.args.slice(1), ['--runtime=node', '--target=24.22.3', '--platform=darwin', '--arch=arm64'])
  assert.equal(install.opts.cwd, options.packageRoot)
  assert.ok(calls.filter(call => call.args[0] === '-e').every(call => call.command === options.nodeBinary && call.args[1].includes("new Database(':memory:')")))
})
test('unchanged compatible payload is reused and repeated packaging recovers from the verified cache', () => {
  const { options, calls, binary } = fixture()
  ensureSqliteRuntime(options)
  assert.equal(ensureSqliteRuntime(options).repaired, false)
  writeFileSync(binary, 'node22')
  assert.equal(ensureSqliteRuntime(options).cached, true)
  assert.equal(calls.filter(call => call.args[0] === options.installer).length, 1)
})
test('a successful download that still has an incompatible ABI fails packaging', () => {
  const { options } = fixture()
  const run = options.run
  options.run = (command, args, opts) => args[0] === options.installer ? { status: 0 } : run(command, args, opts)
  assert.throws(() => ensureSqliteRuntime(options), /incompatible.*ABI mismatch/)
})
test('missing official prebuild falls back to the dependency native build and validates its output', () => {
  const { options, binary } = fixture()
  const nodeGyp = resolve(options.packageRoot, 'node-gyp.js')
  writeFileSync(nodeGyp, '// fixture')
  const calls = []
  const run = options.run
  options.nodeGyp = nodeGyp
  options.run = (command, args, opts) => {
    calls.push(args)
    if (args[0] === options.installer) return { status: 1 }
    if (args[0] === nodeGyp) { writeFileSync(binary, 'node24'); return { status: 0 } }
    return run(command, args, opts)
  }
  assert.equal(ensureSqliteRuntime(options).repaired, true)
  assert.ok(calls.some(args => args[0] === nodeGyp && args.includes('--target=24.22.3')))
})
