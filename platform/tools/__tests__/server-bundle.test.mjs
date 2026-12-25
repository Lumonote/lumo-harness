// 服务端安装包打包脚本单测：命名、VERSION/manifest、文件清单、SHA256SUMS；pack() 用一棵假运行树端到端跑一次。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readlinkSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { BUNDLE_RE, bundleName, buildManifest, fileSums, normalizeArch, pack, readPin, sha256File, sumsFor, treeDshHead, versionFile } from '../remote/pack-server.mjs'

const pin = readPin()

test('bundle naming', () => {
  assert.equal(bundleName('1.2.3', 'linux', 'x86_64'), 'lumo-server-1.2.3-linux-x64')
  assert.equal(bundleName('1.2.3', 'linux', 'aarch64'), 'lumo-server-1.2.3-linux-arm64')
  assert.throws(() => bundleName('1.2.3', 'windows', 'x64'))
  assert.throws(() => bundleName('1.2.3;rm', 'linux', 'x64'))
  assert.throws(() => normalizeArch('mips'))
  assert.ok(BUNDLE_RE.test('lumo-server-1.2.3-linux-arm64.tar.gz'))
})

test('pin is the single source for dsh', () => {
  assert.match(pin.dsh.sha, /^[0-9a-f]{40}$/u)
  const v = versionFile({ version: pin.version, os: 'linux', arch: 'x64', dsh: pin.dsh })
  assert.ok(v.includes(`dsh_sha=${pin.dsh.sha}\n`) && v.includes('os=linux\n') && v.includes('arch=x64\n'))
  const m = buildManifest({ version: '1.2.3', os: 'linux', arch: 'x64', dsh: pin.dsh, engines: pin.engines, fileCount: 1, filesSha256: 'x', createdAt: 't' })
  assert.equal(m.schema, 1); assert.equal(m.entry, 'bin/lumo-node'); assert.equal(m.dsh.sha, pin.dsh.sha)
})

function fakeTree(head = pin.dsh.sha) {
  const t = mkdtempSync(join(tmpdir(), 'lumo-tree-'))
  mkdirSync(join(t, 'deepseek-harness', '.git'), { recursive: true })
  writeFileSync(join(t, 'deepseek-harness', '.git', 'HEAD'), `${head}\n`)
  writeFileSync(join(t, 'deepseek-harness', 'package.json'), '{}')
  mkdirSync(join(t, 'platform', 'data-plane', 'dsh-node', 'src'), { recursive: true })
  mkdirSync(join(t, 'platform', 'data-plane', 'dsh-node', 'node_modules', 'tsx', 'dist'), { recursive: true })
  writeFileSync(join(t, 'platform', 'data-plane', 'dsh-node', 'src', 'index.ts'), 'export {}\n')
  writeFileSync(join(t, 'platform', 'data-plane', 'dsh-node', 'node_modules', 'tsx', 'dist', 'cli.mjs'), '\n')
  return t
}

test('treeDshHead reads detached and ref HEAD', () => {
  const t = fakeTree()
  assert.equal(treeDshHead(t), pin.dsh.sha)
  writeFileSync(join(t, 'deepseek-harness', '.git', 'HEAD'), 'ref: refs/heads/master\n')
  writeFileSync(join(t, 'deepseek-harness', '.git', 'packed-refs'), `${pin.dsh.sha} refs/heads/master\n`)
  assert.equal(treeDshHead(t), pin.dsh.sha)
  rmSync(t, { recursive: true, force: true })
})

test('pack refuses a tree that is not on the dsh pin', () => {
  const t = fakeTree('0'.repeat(40)), out = mkdtempSync(join(tmpdir(), 'lumo-out-'))
  assert.throws(() => pack({ tree: t, os: 'linux', arch: 'x64', out }), /pin/u)
  assert.throws(() => pack({ tree: fakeTree(), os: 'linux', arch: 'x64', out, dshSha: '1'.repeat(40) }), /pin/u)
})

test('pack produces tarball, sidecar sha256, manifest and SHA256SUMS', ctx => {
  const t = fakeTree(), out = mkdtempSync(join(tmpdir(), 'lumo-out-'))
  ctx.after(() => { for (const dir of [t, out]) rmSync(dir, { recursive: true, force: true }) })
  const tests = [
    'deepseek-harness/packages/core/__tests__/fixture.json',
    'deepseek-harness/snapshots/web/send/session.v4.jsonl',
    'deepseek-harness/benchmarks/active-stream/reconnect.bench.client.ts',
    'deepseek-harness/scripts/snapshots/python-sdk-single-exe/request.json',
    'deepseek-harness/apps/web/stress-tests/reasoning-chunks.stress.ts',
    'platform/data-plane/dsh-node/src/index.spec.ts',
    'platform/node_modules/dep/lib/api.test.mjs',
    'platform/control-plane/scheduler/main_test.go',
    'platform/deploy/tests/test_main.py',
  ]
  for (const path of tests) {
    mkdirSync(join(t, path, '..'), { recursive: true })
    writeFileSync(join(t, path), 'test fixture')
  }
  symlinkSync('src/index.ts', join(t, 'platform/data-plane/dsh-node/entry.ts'))
  symlinkSync('src/index.spec.ts', join(t, 'platform/data-plane/dsh-node/check.ts'))
  const r = pack({ tree: t, os: 'linux', arch: 'x64', out, now: '2026-11-24T00:00:00Z' })
  const name = bundleName(pin.version, 'linux', 'x64')
  assert.ok(existsSync(join(out, `${name}.tar.gz`)))
  assert.equal(readFileSync(join(out, `${name}.tar.gz.sha256`), 'utf8'), `${r.sha256}  ${name}.tar.gz\n`)
  const list = spawnSync('tar', ['-tzf', r.tarball], { encoding: 'utf8' }).stdout.split('\n')
  for (const f of ['VERSION', 'manifest.json', 'files.sha256', 'bin/lumo-node', 'app/platform/data-plane/dsh-node/src/index.ts']) assert.ok(list.includes(`${name}/${f}`), f)
  assert.ok(!list.some(f => f.includes('/.git/')), '.git must not be shipped')
  assert.ok(!list.includes(`${name}/app/platform/data-plane/dsh-node/check.ts`))
  for (const path of tests) {
    assert.ok(!list.includes(`${name}/app/${path}`), path)
    assert.equal(readFileSync(join(t, path), 'utf8'), 'test fixture')
  }
  execFileSync('tar', ['-xzf', r.tarball, '-C', out])
  const extracted = join(out, name)
  assert.equal(readlinkSync(join(extracted, 'app/platform/data-plane/dsh-node/entry.ts')), 'src/index.ts')
  const sums = readFileSync(join(extracted, 'files.sha256'), 'utf8')
  assert.equal(sums, fileSums(extracted))
  assert.equal(r.manifest.fileCount, sums.trim().split('\n').length)
  assert.equal(r.manifest.filesSha256, sha256File(join(extracted, 'files.sha256')))
  assert.equal(r.manifest.dsh.sha, pin.dsh.sha)
  assert.equal(sumsFor(out), `${r.sha256}  ${name}.tar.gz\n`)
})

test('packs the verified portable macOS runtime and rejects target/version mismatch', () => {
  const runtime = mkdtempSync(join(tmpdir(), 'lumo-portable-')), out = mkdtempSync(join(tmpdir(), 'lumo-out-'))
  try {
    for (const name of ['node', 'lumo-runtime.sh', 'dsh-node/src/index.ts', 'node_modules/@deepseek-ai/dsh/lib/bin.js', 'node_modules/@standard-schema/spec/index.js']) {
      mkdirSync(join(runtime, name, '..'), { recursive: true }); writeFileSync(join(runtime, name), '# fixture\n')
    }
    writeFileSync(join(runtime, 'runtime-manifest.json'), JSON.stringify({ version: pin.version, target: 'darwin-arm64' }))
    writeFileSync(join(runtime, 'dsh-node/src/index.test.js'), 'test fixture')
    assert.throws(() => pack({ runtime, os: 'darwin', arch: 'x64', out }), /不符/u)
    const result = pack({ runtime, os: 'darwin', arch: 'arm64', out })
    const list = spawnSync('tar', ['-tzf', result.tarball], { encoding: 'utf8' }).stdout.split('\n')
    assert.ok(list.some(name => name.endsWith('/app/runtime/dsh-node/src/index.ts')))
    assert.ok(list.some(name => name.endsWith('/app/runtime/node_modules/@standard-schema/spec/index.js')))
    assert.ok(!list.some(name => name.endsWith('/index.test.js')))
    assert.ok(list.some(name => name.endsWith('/bin/lumo-node')))
  } finally { rmSync(runtime, { recursive: true, force: true }); rmSync(out, { recursive: true, force: true }) }
})

test('fileSums lists every regular file except itself and manifest', () => {
  const t = mkdtempSync(join(tmpdir(), 'lumo-sums-'))
  writeFileSync(join(t, 'a'), 'a'); writeFileSync(join(t, 'manifest.json'), '{}'); writeFileSync(join(t, 'files.sha256'), '')
  assert.equal(fileSums(t), 'ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb  a\n')
})
