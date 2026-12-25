import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { assertLinuxX64, checkLinuxLinks, resolveRuntimeTarget, runtimeTarget } from '../runtime-target.mjs'
import { checkRuntimeManifest } from '../verify-linux.mjs'
import { isPackageTargetCompatible } from '../runtime-dependencies.mjs'
import { enforceRuntimeBudget, measureRuntime } from '../runtime-size.mjs'

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'lumo-linux-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
const json = path => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'))

test('desktop target flags are unambiguous and override the environment', () => {
  for (const args of [['--target'], ['--target='], ['--target', '--verbose']]) {
    assert.throws(() => resolveRuntimeTarget(args, 'darwin-x64'), /需要参数/u)
  }
  assert.throws(() => resolveRuntimeTarget(['--target=win-x64', '--target', 'linux-x64']), /只能指定一个/u)
  assert.throws(() => resolveRuntimeTarget(['--target=bad-target'], 'win-x64'), /bad-target/u)
  assert.throws(() => resolveRuntimeTarget([], 'bad-target'), /bad-target/u)
})

test('Linux desktop is glibc x86_64 only and other native target names stay stable', () => {
  const target = runtimeTarget(undefined, 'linux', 'x64', '2.39')
  assert.deepEqual(target, { platform: 'linux', arch: 'x64', libc: 'glibc' })
  assert(isPackageTargetCompatible({ os: ['linux'], libc: ['glibc'], cpu: ['x64'] }, target))
  assert(!isPackageTargetCompatible({ libc: ['musl'] }, target))
  assert.throws(() => runtimeTarget('linux-x64', 'linux', 'x64', false), /glibc/u)
  assert.throws(() => runtimeTarget('linux-x64', 'linux', 'arm64', '2.39'), /x86_64/u)
  assert.throws(() => runtimeTarget('linux-x64', 'darwin', 'x64'), /linux/u)
  assert.deepEqual(runtimeTarget('win-x64', 'win32', 'x64'), { platform: 'win32', arch: 'x64' })
  assert.deepEqual(runtimeTarget('darwin-arm64', 'darwin', 'arm64'), { platform: 'darwin', arch: 'arm64' })
})

test('reject a foreign ELF and unresolved or builder-only libraries before bundling', t => {
  const root = temp(t)
  const path = join(root, 'node')
  const header = Buffer.alloc(64)
  header.set([127, 69, 76, 70, 2, 1])
  header.writeUInt16LE(3, 16)
  header.writeUInt16LE(62, 18)
  writeFileSync(path, header)
  assert(checkLinuxLinks(path, root, () => 'libc.so => /lib/x86_64-linux-gnu/libc.so.6 (0x42)\nlibpython.so => ' + root + '/lib/libpython.so (0x42)'))
  for (const dep of ['libc.so => not found', 'libpython.so => /opt/ci-builder/libpython.so (0x42)']) {
    assert.throws(() => checkLinuxLinks(path, root, () => dep), /动态依赖/u)
  }
  header.writeUInt16LE(183, 18)
  writeFileSync(path, header)
  assert.throws(() => assertLinuxX64(path, 'Python'), /ELF64/u)
  writeFileSync(path, 'MZ')
  assert.throws(() => assertLinuxX64(path, 'Node'), /ELF64/u)
})

test('desktop .deb requires the current workbench, embedded Python and Node and enforces the staged size budget', t => {
  const root = temp(t)
  const { version } = json('../tauri.conf.json')
  const manifest = { version, target: 'linux-x64', node: 'v24.22.3', entrypoint: 'lumo-runtime.sh',
    python: { entrypoint: 'python/bin/python3', version: '3.13' }, workbenchClient: { sha256: 'a'.repeat(64) }, packageCount: 1 }
  const write = changes => writeFileSync(join(root, 'runtime-manifest.json'), JSON.stringify({ ...manifest, ...changes }))
  write({})
  assert.deepEqual(checkRuntimeManifest(root), manifest)
  for (const wrong of [{ target: 'win-x64' }, { node: 'v22.23.2' }, { python: {} }, { entrypoint: 'server' }, { workbenchClient: null }]) {
    write(wrong)
    assert.throws(() => checkRuntimeManifest(root))
  }
  const report = measureRuntime(root, { version, target: 'linux-x64' })
  const policy = json('../runtime-size-budgets.json')
  enforceRuntimeBudget(report, policy)
  report.total.contentBytes = 2147483649
  assert.throws(() => enforceRuntimeBudget(report, policy), /contentBytes/u)
  assert.deepEqual(json('../tauri.linux.conf.json').bundle.targets, ['deb'])
})

test('cold workflow prepares desktop sources and runs package and verification without a release or signing job', () => {
  const source = name => readFileSync(new URL(name, import.meta.url), 'utf8')
  const workflow = source('../../../.github/workflows/linux-desktop.yml')
  const build = source('../build-linux.sh')
  for (const mark of ['workflow_dispatch:', 'contents: read', 'package-manager-cache: false',
    'enable-cache: false', 'platform/desktop/lumo-runtime', 'unshare --net', 'setpriv --reuid',
    'build-linux.sh prepare', 'build-linux.sh package', 'build-linux.sh verify']) assert.ok(workflow.includes(mark), mark)
  assert.doesNotMatch(workflow, /actions\/cache|rust-cache|continue-on-error|contents: write|pack-server/u)
  assert.equal(build.split('install --frozen-lockfile').length - 1, 2)
  const stages = ['install --frozen-lockfile', 'prepare-source-plugins.mjs', 'install-components.sh --snapshots-only',
    'cargo tauri build --no-bundle -- --locked', 'CARGO_NET_OFFLINE=true cargo tauri bundle --bundles deb', 'dbus-run-session -- node verify-linux.mjs']
  let previous = -1
  for (const stage of stages) {
    assert.ok(build.indexOf(stage) > previous, stage)
    previous = build.indexOf(stage)
  }
  const runtime = source('../build-runtime.mjs')
  assert.ok(runtime.includes('buildUpstreamArtifacts(sourceDshRoot, dshRoot)'))
  assert.ok(runtime.includes('ensureNativeAddonsBuilt(dshRoot)'))
  assert.ok(runtime.includes('assertWebRuntimeEntryPoints(stagingRoot)'))
})
