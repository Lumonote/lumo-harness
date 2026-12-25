import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { checkInstaller, rehearse, requireUpgrade, validateReceipt } from '../desktop-recovery.mjs'

const fixture = {
  schemaVersion: 1, artifact: 'Lumo_1.2.3_x64-setup-unsigned.exe', version: '1.2.3',
  target: 'win-x64', sha256: createHash('sha256').update('test').digest('hex'), bytes: 4,
  signing: { status: 'unsigned' }, sourceRevision: 'b'.repeat(40), upstreamRevision: 'c'.repeat(40),
}

test('accept only strictly older stable versions, with numeric ordering', () => {
  requireUpgrade('1.9.9', '1.10.0')
  for (const invalid of ['2.0.0', '1.10.0', '01.9.0', '1.9', '1.2.0-beta', '1.0.0; echo']) {
    assert.throws(() => requireUpgrade(invalid, '1.10.0'))
  }
})

test('both signing modes must match their receipt, native target, filename and full source identities', () => {
  validateReceipt(fixture, fixture.target, fixture.version)
  validateReceipt({ ...fixture, target: 'darwin-arm64', artifact: 'Lumo_1.2.3_aarch64.dmg', signing: { status: 'signed' } }, 'darwin-arm64', fixture.version)
  for (const invalid of [
    { target: 'win-arm64' }, { version: '1.2.4' }, { signing: { status: 'signed' } },
    { artifact: '../' + fixture.artifact }, { artifact: 'Lumo-unsigned.dmg' }, { artifact: 'Lumo*-unsigned.exe' },
    { sourceRevision: 'abc123' }, { upstreamRevision: '' }, { bytes: -1 }, { sha256: 'a'.repeat(63) },
  ]) assert.throws(() => validateReceipt({ ...fixture, ...invalid }, fixture.target, fixture.version))
})

test('checkInstaller rejects tampering and ambiguous receipts before executing native code', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'desktop-recovery-test-'))
  t.after(() => rmSync(directory, { recursive: true }))
  const file = join(directory, fixture.artifact)
  writeFileSync(file + '.release.json', JSON.stringify(fixture))
  writeFileSync(file, 'test')
  assert.deepEqual(await checkInstaller(directory, fixture.target, fixture.version), { file, receipt: fixture })
  writeFileSync(file, 'tEst')
  await assert.rejects(checkInstaller(directory, fixture.target, fixture.version), /digest mismatch/u)
  writeFileSync(file + '.other.release.json', JSON.stringify(fixture))
  await assert.rejects(checkInstaller(directory, fixture.target, fixture.version), /exactly one/u)
})

test('upgrade and rollback require three verified installations and an unchanged data marker', async () => {
  const old = { receipt: fixture }
  const current = { receipt: { ...fixture, version: '1.3.1' } }
  const report = { status: 'failed', checks: [] }
  await rehearse(old, current, async pkg => ({ manifest: pkg.receipt.version }), () => 'sentinel', report)
  assert.equal(report.status, 'passed')
  assert.deepEqual(report.checks.map(row => [row.phase, row.manifest]), [
    ['install', '1.2.3'], ['upgrade', '1.3.1'], ['rollback', '1.2.3'],
  ])
  const failed = { status: 'failed', checks: [] }
  let value = 'unchanged'
  await assert.rejects(rehearse(old, current, async pkg => {
    if (pkg === current) value = 'removed'
    return {}
  }, () => value, failed), /marker/u)
  assert.equal(failed.phase, 'upgrade')
  assert.equal(failed.status, 'failed')
  const mismatch = { status: 'failed', checks: [] }
  let invocation = 0
  await assert.rejects(rehearse(old, current, async () => ({ client: ++invocation }), () => 'sentinel', mismatch), /Rollback differs/u)
  assert.equal(mismatch.phase, 'rollback')
  assert.equal(mismatch.status, 'failed')
})

const source = path => readFileSync(new URL('../../../' + path, import.meta.url), 'utf8')

test('desktop recovery is manually invoked, cold, read-only, and restricted to supported native targets', () => {
  const workflow = source('.github/workflows/desktop-recovery.yml')
  for (const mark of ['workflow_dispatch:', 'contents: read', 'persist-credentials: false',
    'darwin-arm64', 'darwin-x64', 'win-x64', '--frozen-lockfile', 'LUMO_RELEASE_SIGNING_MODE: unsigned',
    'desktop-recovery.mjs fetch', 'desktop-recovery.mjs rehearse', 'if: always()']) assert.ok(workflow.includes(mark), mark)
  assert.doesNotMatch(workflow, /actions\/cache|rust-cache|continue-on-error|contents: write|self-hosted|cache: true/u)
  assert.ok(workflow.indexOf('desktop-recovery.mjs fetch') < workflow.indexOf('build.sh --targets'))
  assert.ok(workflow.indexOf('build.sh --targets') < workflow.indexOf('desktop-recovery.mjs rehearse'))
})

test('cluster acceptance runs real takeover and cold archive tests under zero-skip verification', () => {
  const workflow = source('.github/workflows/cluster-acceptance.yml')
  const gate = source('platform/deploy/acceptance-cluster.sh')
  const example = source('platform/deploy/acceptance.env.example')
  for (const variable of ['OBJECT_STORE_TEST_ENDPOINT', 'OBJECT_STORE_TEST_CREDS']) {
    assert.ok(workflow.includes(variable))
    assert.ok(gate.includes('require_value ' + variable))
    assert.ok(example.includes(variable + '='))
  }
  for (const file of ['restore', 'cold-archive', 'pg-log']) assert.ok(gate.includes('dsh-plugins/session-log/__tests__/' + file + '.spec.ts'))
  assert.ok(gate.includes('verify-platform-test-report.mjs'))
  assert.ok(workflow.includes('fault-injection-cluster.py'))
})
