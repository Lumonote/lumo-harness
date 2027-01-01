import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { migrationPlan } from '../release-drill.mjs'
import { auditFiles, checkDrill, previousRelease, recoveryPlans, verifyBackup, verifyDraft, verifyPrevious } from '../release-rollback.mjs'

const hash = content => createHash('sha256').update(content).digest('hex')
const identity = { tag: 'v1.10.0', commit: 'a'.repeat(40), upstream: 'b'.repeat(40) }
const asset = { name: 'previous.dmg', state: 'uploaded', id: 1, size: 4, digest: 'sha256:' + hash('file') }
const release = { tag_name: 'v1.9.1', assets: [asset], draft: false, prerelease: false }
const pages = [[release], [{ ...release, tag_name: 'v1.9.2', draft: true }, { ...release, tag_name: 'v1.9.3', prerelease: true },
  { ...release, tag_name: 'v1.9.4-rc.1' }, { ...release, tag_name: 'v1.1.90' }, { ...release, tag_name: 'v1.11.1' }]]

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'lumo-rollback-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('published stable is selected from all pages by numeric version and cannot be clobbered', () => {
  assert.equal(previousRelease(pages, identity.tag).tag, release.tag_name)
  assert.throws(() => previousRelease(pages, release.tag_name), /overwritten/u)
  assert.throws(() => previousRelease([], identity.tag))
  for (const assets of [[], [asset, asset], [{ ...asset, state: 'open' }], [{ ...asset, name: '../evil' }], [{ ...asset, digest: null }]]) {
    assert.throws(() => previousRelease([[{ ...release, assets }]], identity.tag))
  }
})

test('receipt-only and source-only releases keep their latest upgrade path without masquerading as rollback installers', () => {
  const receipts = { ...release, tag_name: 'v1.2.3', assets: [{ ...asset, name: 'desktop.dmg.release.json' }] }
  const empty = { ...release, tag_name: 'v1.2.2', assets: [] }
  const older = { ...release, tag_name: 'v1.1.1' }
  const draft = { ...release, tag_name: 'v2.0.0', draft: true }
  const inventory = [[empty, older], [draft, receipts]]
  const previous = previousRelease(inventory, 'v2.0.1')
  assert.equal(previous.tag, older.tag_name)
  assert.deepEqual(previous.skippedTags, ['v1.2.3', 'v1.2.2'])
  assert.deepEqual(previous.assets.map(file => file.name), [asset.name])
  const plan = previousTag => ({ previousTag })
  assert.deepEqual(recoveryPlans(previous, plan), { drill: plan('v1.1.1'), upgradeDrill: plan('v1.2.3') })
  assert.deepEqual(recoveryPlans(previousRelease([[older]], 'v2.0.1'), plan), { drill: plan('v1.1.1') })
  assert.throws(() => previousRelease([[receipts, empty]], 'v2.0.1'), /no prior.*installation artifacts/iu)
  assert.throws(() => checkDrill(undefined, plan('v1.2.3')), /Missing release drill for v1.2.3/u)
})

test('a valid older installer never masks a corrupt or incomplete newer inventory', () => {
  for (const assets of [null, [asset, asset], [{ ...asset, state: 'open' }], [{ ...asset, digest: null }],
    [{ ...asset, size: 0 }], [{ ...asset, name: '../evil.exe' }]]) {
    assert.throws(() => previousRelease([[release], [{ ...release, tag_name: 'v1.9.9', assets }]], identity.tag))
  }
})

test('offline rollback verifies retained binaries and rejects substitutions and symlinks', async t => {
  const dir = temp(t)
  const previous = previousRelease(pages, identity.tag)
  const receipt = { schema: 'lumo-release/v1', previous, tag: identity.tag, drill: { previousTag: previous.tag, previousCommit: identity.commit } }
  const path = join(dir, asset.name)
  writeFileSync(path, 'file')
  assert.equal((await verifyPrevious(receipt, dir)).verified, 1)
  writeFileSync(path, 'fake')
  await assert.rejects(verifyPrevious(receipt, dir), /mismatch/u)
  rmSync(path)
  symlinkSync(import.meta.filename, path)
  await assert.rejects(verifyPrevious(receipt, dir))
  await assert.rejects(verifyPrevious({ ...receipt, previous: { ...previous, assets: [{ name: '../evil.exe' }] } }, dir))
})

test('backup verifier checks JSONL framing, topology, exact file list, both digest sources and payload bytes', async t => {
  const dir = temp(t), payload = zstdCompressSync(Buffer.from('SELECT 1;'))
  const header = { record: 'header', format: 'lumo-backup', version: 1, shape: 'standalone', manifest_encoding: 'jsonl+zstd', checksum: 'sha256' }
  const file = { record: 'file', path: 'postgres.sql.zst', kind: 'postgres-logical', bytes: payload.length, sha256: hash(payload) }
  const footer = { record: 'footer', files: 1, status: 'complete' }
  const manifest = records => writeFileSync(join(dir, 'backup-manifest.jsonl.zst'),
    zstdCompressSync(Buffer.from(records.map(item => JSON.stringify(item)).join('\n') + '\n')))
  writeFileSync(join(dir, file.path), payload)
  writeFileSync(join(dir, 'SHA256SUMS'), file.sha256 + '  ' + file.path + '\n')
  manifest([header, file, footer])
  assert.equal((await verifyBackup(dir, 'standalone')).verified, 1)
  await assert.rejects(verifyBackup(dir, 'cluster'))
  manifest([header, file, { ...footer, status: 'incomplete' }])
  await assert.rejects(verifyBackup(dir, 'standalone'))
  manifest([header, file, footer])
  writeFileSync(join(dir, file.path), 'tamper')
  await assert.rejects(verifyBackup(dir, 'standalone'), /Backup mismatch/u)
})

test('v1 accepts only the exact image inventory and checks it like any other payload', async t => {
  const dir = temp(t)
  const put = (path, kind, data) => {
    writeFileSync(join(dir, path), data)
    return { record: 'file', path, kind, bytes: data.length, sha256: hash(data) }
  }
  const sql = put('postgres.sql.zst', 'postgres-logical', zstdCompressSync(Buffer.from('SELECT 1;')))
  const images = put('runtime-images.txt', 'runtime-images', 'postgres:17\n')
  function seal(entry) {
    const header = { record: 'header', format: 'lumo-backup', version: 1, shape: 'cluster', manifest_encoding: 'jsonl+zstd', checksum: 'sha256' }
    const footer = { record: 'footer', files: 2, status: 'complete' }
    const lines = [header, sql, entry, footer].map(record => JSON.stringify(record)).join('\n')
    writeFileSync(join(dir, 'backup-manifest.jsonl.zst'), zstdCompressSync(Buffer.from(lines + '\n')))
    writeFileSync(join(dir, 'SHA256SUMS'), [sql, entry].map(file => file.sha256 + '  ' + file.path + '\n').join(''))
  }
  for (const invalid of [{ kind: 'postgres-logical' }, { path: 'other.txt' }, { path: 'runtime-images.tar.zst' },
    { path: '../runtime-images.txt' }, { path: 'runtime-images.txt.zst' }]) {
    seal({ ...images, ...invalid })
    await assert.rejects(verifyBackup(dir, 'cluster'), /Unexpected backup file or kind/u)
  }
  seal(images)
  assert.equal((await verifyBackup(dir, 'cluster')).verified, 2)
  writeFileSync(join(dir, images.path), 'postgres:18\n')
  await assert.rejects(verifyBackup(dir, 'cluster'), /Backup mismatch: runtime-images.txt/u)
})

// Exercise the actual producer. Docker is replaced with a local fixture so no
// running services or user databases are accessed, even on a developer host.
test('backup.sh emits verifiable standalone and cluster inventories', {
  skip: process.platform === 'win32' || spawnSync('zstd', ['--version']).status !== 0,
}, async t => {
  const dir = temp(t)
  writeFileSync(join(dir, 'docker'), `#!/bin/sh
case "$*" in
  "ps -aq "*service=postgres) echo pg ;;
  "ps -aq "*service=minio) echo storage ;;
  "ps "*) ;;
  "inspect -f "*" pg") echo true ;;
  "exec pg pg_dump "*) echo 'SELECT 1;' ;;
  "cp storage:/data/. "*) echo fixture > "$3/object" ;;
  "compose "*" config --images") echo 'postgres:17'; echo 'minio:fixture' ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 })
  // Fail before PATH lookup if the test filesystem disallows execution.
  assert.equal(execFileSync(join(dir, 'docker'), ['ps', '-aq', 'service=postgres'], { encoding: 'utf8' }).trim(), 'pg')
  for (const shape of ['standalone', 'cluster']) {
    const output = join(dir, shape)
    execFileSync('bash', ['backup.sh', shape, output], {
      cwd: new URL('../../deploy/', import.meta.url),
      env: { PATH: dir + ':' + process.env.PATH, TMPDIR: dir, COMPOSE_PROJECT_NAME: 'fixture' },
    })
    assert.equal((await verifyBackup(output, shape)).verified, 3)
  }
})

test('only a bound, fully restored PostgreSQL rehearsal counts as release evidence', () => {
  assert.throws(() => migrationPlan('HEAD'))
  const plan = { commit: identity.commit, previousTag: release.tag_name, previousCount: 1, migrations: [{ version: '001' }] }
  const before = { rows: hash('a'), schema: hash('b') }
  const drill = { ...plan, before, upgraded: { ...before, schema: hash('c') }, restored: before,
    image: 'pgvector/pgvector:pg16', imageId: 'sha256:' + hash('image'), backup: { bytes: 42, sha256: hash('dump') } }
  checkDrill(drill, plan)
  for (const change of [{ previousTag: 'v1.1.1' }, { commit: identity.upstream }, { migrations: [] },
    { image: 'postgres:17-alpine' }, { restored: drill.upgraded }, { backup: { bytes: 0 } }]) {
    assert.throws(() => checkDrill({ ...drill, ...change }, plan))
  }
})

test('seal checks full desktop matrix, receipt identity, signed status and all download hashes', async t => {
  const dir = temp(t), paths = []
  const put = (name, body) => {
    const path = join(dir, name)
    paths.push(path)
    writeFileSync(path, body)
    return path
  }
  for (const target of ['darwin-arm64', 'darwin-x64', 'win-x64']) {
    const signed = target === 'darwin-arm64'
    const name = target + (signed ? '' : '-unsigned') + (target === 'win-x64' ? '.exe' : '.dmg')
    put(name, 'file')
    put(name + '.release.json', JSON.stringify({ schemaVersion: 1, sourceRevision: identity.commit,
      upstreamRevision: identity.upstream, version: identity.tag.slice(1), bytes: 4, sha256: hash('file'),
      artifact: name, target, signing: { status: signed ? 'signed' : 'unsigned', certificate: signed },
      notarization: { status: 'Accepted' } }))
  }
  const sums = []
  for (const target of ['linux-x64', 'linux-arm64', 'darwin-arm64', 'darwin-x64', 'helm']) {
    const name = target === 'helm' ? 'lumo-platform-1.10.0.tgz' : 'lumo-server-1.10.0-' + target + '.tar.gz'
    const line = hash(name) + '  ' + name + '\n'
    put(name, name)
    put(name + '.sha256', line)
    if (target !== 'helm') sums.push(line)
  }
  put('SHA256SUMS', sums.sort().join(''))
  assert.equal((await auditFiles(paths, identity)).length, paths.length)
  await assert.rejects(auditFiles(paths.slice(2), identity))
  await assert.rejects(auditFiles([...paths, paths[0]], identity), /Duplicate/u)
  await assert.rejects(auditFiles(paths, { ...identity, upstream: identity.commit }))
  writeFileSync(paths[0], 'fake')
  await assert.rejects(auditFiles(paths, identity))
})

test('draft includes exactly the measured local files before publication', () => {
  const draft = { ...release, draft: true }
  const manifest = { tag: release.tag_name, assets: [{ name: asset.name, bytes: asset.size, sha256: hash('file') }] }
  verifyDraft([[draft]], manifest, [])
  for (const bad of [release, { ...draft, assets: [] }, { ...draft, assets: [{ ...asset, digest: hash('bad') }] }, { ...draft, assets: [asset, asset] }]) {
    assert.throws(() => verifyDraft([[bad]], manifest, []))
  }
})

test('release requires rehearsal before building and digest verification before publishing', () => {
  const workflow = readFileSync(new URL('../../../.github/workflows/release.yml', import.meta.url), 'utf8')
  assert.match(workflow, /release-rollback\.mjs rehearse[\s\S]+name: release-recovery[\s\S]+basic-validation:/u)
  assert.match(workflow, /release-rollback\.mjs seal[\s\S]+--json isDraft[\s\S]+gh release upload[\s\S]+release-rollback\.mjs verify-draft[\s\S]+--draft=false/u)
})
