/** Gate formal releases on restorable data and a retained stable release. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'
import { migrationPlan, rehearse } from './release-drill.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const read = file => JSON.parse(readFileSync(file, 'utf8'))
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const sha256 = /^[0-9a-f]{64}$/u
const desktop = ['darwin-arm64', 'darwin-x64', 'win-x64']
const stable = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u

function assetKey(name) {
  assert(typeof name === 'string' && /^[\p{L}\p{N}_][\p{L}\p{N}_.+ -]*$/u.test(name) && !name.endsWith(' '), 'Unsafe release filename')
  return name.normalize('NFC').toLowerCase()
}

function compare(a, b) {
  const parts = tag => tag.slice(1).split(/[+\-]/u)[0].split('.').map(BigInt)
  const left = parts(a), right = parts(b)
  for (let i = 0; i < 3; i++) if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1
  return 0
}

const installation = /\.(?:dmg|exe|tar\.gz)$/u

// Some historical releases only published receipts. Their schemas still matter,
// but neither a receipt nor GitHub's generated source archives can be installed.
export function previousRelease(pages, tag) {
  const published = pages.flat().filter(item => item.draft === false)
  assert(!published.some(item => item.tag_name === tag), 'Published tags cannot be overwritten. Use a new patch tag.')
  const candidates = published.filter(item => item.prerelease === false && stable.test(item.tag_name) && compare(item.tag_name, tag) < 0)
    .sort((a, b) => compare(b.tag_name, a.tag_name))
  assert(candidates.length, 'No prior published stable release available for rollback')
  const skippedTags = []
  for (const release of candidates) {
    assert(Array.isArray(release.assets), 'Missing rollback release inventory')
    const assets = rollbackAssets(release.assets)
    if (!assets.some(file => installation.test(file.name))) {
      skippedTags.push(release.tag_name)
      continue
    }
    return { tag: release.tag_name, assets, skippedTags }
  }
  assert.fail('No prior published stable release with installation artifacts: ' + skippedTags.join(', '))
}

function rollbackAssets(files) {
  const names = new Set()
  return files.map(({ id, name, state, size, digest }) => {
    const key = assetKey(name)
    assert(!names.has(key) && state === 'uploaded', 'Duplicate or incomplete rollback artifact')
    names.add(key)
    assert(Number.isSafeInteger(id) && id > 0 && Number.isSafeInteger(size) && size > 0, 'Invalid rollback asset identity')
    assert.match(digest, /^sha256:[a-f0-9]{64}$/u, 'Prior artifact is missing a GitHub SHA-256 digest')
    return { id, name, bytes: size, sha256: digest.slice(7) }
  }).sort((a, b) => a.id - b.id)
}

export function recoveryPlans(previous, planFor = migrationPlan) {
  // Preserve the binding between each rollback installer and its schema.
  const plans = { drill: planFor(previous.tag) }
  const latest = previous.skippedTags[0]
  if (latest) plans.upgradeDrill = planFor(latest)
  return plans
}

async function measure(path) {
  const name = basename(path)
  assetKey(name)
  const info = lstatSync(path)
  assert(info.isFile() && info.size > 0, 'Expected non-empty regular release file ' + name)
  const digest = createHash('sha256')
  for await (const block of createReadStream(path)) digest.update(block)
  return { name, bytes: info.size, sha256: digest.digest('hex') }
}

export async function verifyPrevious(manifest, directory) {
  assert.equal(manifest.schema, 'lumo-release/v1')
  const { tag, assets } = manifest.previous
  assert.match(tag, stable)
  assert.equal(manifest.drill.previousTag, tag)
  assert.match(manifest.drill.previousCommit, /^[a-f0-9]{40}$/u)
  assert(compare(tag, manifest.tag) < 0 && assets.length > 0)
  assert(assets.some(file => installation.test(file.name)))
  const names = new Set()
  for (const { name, bytes, sha256 } of assets) {
    const key = assetKey(name)
    assert(!names.has(key), 'Duplicate release file')
    names.add(key)
    assert.deepEqual(await measure(join(directory, name)), { name, bytes, sha256 }, 'Rollback artifact mismatch: ' + name)
  }
  return { verified: assets.length, tag, commit: manifest.drill.previousCommit }
}

/** Read-only preflight for deploy/backup.sh. Never unpack a payload on the host. */
export async function verifyBackup(directory, shape) {
  assert(['cluster', 'standalone'].includes(shape))
  const manifest = 'backup-manifest.jsonl.zst'
  const names = readdirSync(directory, { withFileTypes: true })
  assert(names.every(entry => entry.isFile()), 'Unexpected backup directory or link')
  const compressed = join(directory, manifest)
  assert(lstatSync(compressed).size <= 1024 * 1024)
  const decoded = zstdDecompressSync(readFileSync(compressed), { maxOutputLength: 1024 * 1024 })
  const records = decoded.toString().trim().split('\n').map(line => JSON.parse(line))
  const header = records.shift(), footer = records.pop()
  assert(header.record === 'header' && header.version === 1 && header.format === 'lumo-backup'
    && header.shape === shape && header.manifest_encoding === 'jsonl+zstd' && header.checksum === 'sha256')
  assert(footer.record === 'footer' && footer.status === 'complete' && footer.files === records.length)
  assert(records.some(file => file.path === 'postgres.sql.zst' && file.kind === 'postgres-logical'))
  assert.equal(names.length, records.length + 2)
  const seen = new Set(), sums = []
  for (const { record, path, kind, bytes, sha256 } of records) {
    // Older v1 backups have no image inventory. If present, it is the
    // only uncompressed payload and must match backup.sh's exact pair.
    const validPath = path === 'runtime-images.txt' ? kind === 'runtime-images'
      : kind !== 'runtime-images' && typeof path === 'string' && /^(?:postgres\.sql|[a-z0-9-]+\.tar)\.zst$/u.test(path)
    assert(record === 'file' && validPath, 'Unexpected backup file or kind')
    assert(!seen.has(path), 'Duplicate backup file')
    seen.add(path)
    assert.deepEqual(await measure(join(directory, path)), { name: path, bytes, sha256 }, 'Backup mismatch: ' + path)
    sums.push(sha256 + '  ' + path)
  }
  assert.equal(readFileSync(join(directory, 'SHA256SUMS'), 'utf8'), sums.join('\n') + '\n')
  return { shape, verified: records.length, created: header.created_at, manifestSha256: hash(decoded) }
}

export function checkDrill(drill, plan) {
  assert(drill, 'Missing release drill for ' + plan.previousTag)
  for (const [key, value] of Object.entries(plan)) assert.deepEqual(drill[key], value, 'Wrong release drill ' + key)
  assert.equal(drill.image, 'pgvector/pgvector:pg16')
  assert.match(drill.imageId, /^sha256:[a-f0-9]{64}$/u)
  assert.match(drill.backup.sha256, sha256)
  assert(Number.isSafeInteger(drill.backup.bytes) && drill.backup.bytes > 0)
  assert.match(drill.before.schema, sha256)
  assert.match(drill.upgraded.schema, sha256)
  assert.match(drill.before.rows, sha256)
  assert.equal(drill.upgraded.rows, drill.before.rows)
  assert.deepEqual(drill.restored, drill.before)
}

export async function auditFiles(files, { tag, commit, upstream }) {
  const seen = new Set(), inventory = new Map()
  for (const path of files) {
    const name = basename(path), key = assetKey(name)
    assert(!seen.has(key), 'Duplicate release file ' + name)
    seen.add(key)
    inventory.set(name, { path, artifact: await measure(path) })
  }
  const assets = Array.from(inventory.values(), entry => entry.artifact)
  const expect = name => {
    assert(inventory.has(name), 'Missing release file ' + name)
    const entry = inventory.get(name)
    inventory.delete(name)
    return entry
  }
  const targets = new Set()
  for (const name of [...inventory.keys()].filter(name => /\.(exe|dmg)$/u.test(name))) {
    const { artifact } = expect(name)
    const evidence = read(expect(name + '.release.json').path)
    assert.equal(evidence.schemaVersion, 1)
    assert.equal(evidence.sourceRevision, commit)
    assert.equal(evidence.upstreamRevision, upstream)
    assert.equal(evidence.version, tag.slice(1))
    assert.equal(evidence.artifact, name)
    assert.equal(evidence.bytes, artifact.bytes)
    assert.equal(evidence.sha256, artifact.sha256)
    const { target } = evidence
    assert(desktop.includes(target) && !targets.has(target), 'Unexpected desktop target')
    targets.add(target)
    assert(name.endsWith(target === 'win-x64' ? '.exe' : '.dmg'))
    const signed = !/-unsigned\.(exe|dmg)$/u.test(name)
    assert.equal(evidence.signing.status, signed ? 'signed' : 'unsigned')
    assert.equal(evidence.signing.certificate, signed)
    if (signed && target.startsWith('darwin')) assert.equal(evidence.notarization.status, 'Accepted')
  }
  assert.deepEqual(targets, new Set(desktop))
  const serverSums = []
  for (const target of ['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64', 'helm']) {
    const name = target === 'helm' ? 'lumo-platform-' + tag.slice(1) + '.tgz' : 'lumo-server-' + tag.slice(1) + '-' + target + '.tar.gz'
    const line = expect(name).artifact.sha256 + '  ' + name
    assert.equal(readFileSync(expect(name + '.sha256').path, 'utf8').trim(), line, 'Checksum mismatch: ' + name)
    if (target !== 'helm') serverSums.push(line)
  }
  assert.deepEqual(readFileSync(expect('SHA256SUMS').path, 'utf8').trim().split('\n').sort(), serverSums.sort())
  assert.equal(inventory.size, 0, 'Unexpected release files: ' + [...inventory.keys()].join(', '))
  return assets
}

export function verifyDraft(pages, manifest, extras) {
  const releases = pages.flat().filter(item => item.tag_name === manifest.tag)
  assert(releases.length === 1 && releases[0].draft === true, 'Expected one unpublished draft')
  const expected = new Map([...manifest.assets, ...extras].map(file => [file.name, file]))
  for (const asset of releases[0].assets) {
    const file = expected.get(asset.name)
    assert(file && asset.state === 'uploaded', 'Unexpected or incomplete draft asset')
    assert.equal(asset.digest, 'sha256:' + file.sha256, 'Remote digest mismatch: ' + asset.name)
    assert.equal(asset.size, file.bytes)
    expected.delete(asset.name)
  }
  assert.equal(expected.size, 0, 'Missing draft assets: ' + [...expected.keys()].join(', '))
}

function recordTools(target, pnpm, upstreamPnpm, go, rustc, cargo, tauri, uv, python) {
  assert(desktop.includes(target))
  const versions = { node: process.version, pnpm, upstreamPnpm, go, rustc, cargo, tauri, uv, python }
  for (const [name, value] of Object.entries(versions)) {
    assert(typeof value === 'string' && /^[a-z0-9 ._()+-]{1,160}$/iu.test(value), 'Invalid tool version ' + name)
  }
  for (const [folder, version] of [['platform', pnpm], ['deepseek-harness', upstreamPnpm]]) {
    assert.equal('pnpm@' + version, read(join(root, folder, 'package.json')).packageManager.split('+')[0])
  }
  const upstreamLock = hash(readFileSync(join(root, 'deepseek-harness/pnpm-lock.yaml')))
  const receipt = { target, versions, upstreamLock }
  writeFileSync(join(root, 'platform/desktop/target/release/source-evidence/toolchain.json'), JSON.stringify(receipt) + '\n')
  return receipt
}

function readTools(target) {
  const dir = 'artifacts/desktop-evidence-' + target + '-' + process.env.GITHUB_RUN_ID
  const receipts = readdirSync(dir, { recursive: true }).filter(path => basename(path) === 'toolchain.json')
  assert.equal(receipts.length, 1, 'Missing or duplicate toolchain for ' + target)
  const receipt = read(join(dir, receipts[0]))
  assert.equal(receipt.target, target)
  assert.equal(receipt.versions.node, process.version)
  assert.match(receipt.upstreamLock, sha256)
  return receipt
}

async function main([action, file, other, ...paths]) {
  const tag = process.env.GITHUB_REF_NAME
  if (action === 'toolchain') return recordTools(file, ...[other, ...paths].map(value => value.trim()))
  if (action === 'verify-previous' && !paths.length) return verifyPrevious(read(file), other)
  if (action === 'verify-backup' && !paths.length) return verifyBackup(file, other)
  const pin = read(join(root, 'platform/dsh-pin.json'))
  assert.equal(tag, 'v' + pin.lumoVersion)
  const previous = previousRelease(read(file), tag)
  if (action === 'verify-draft') {
    const manifest = read('lumo-release.json')
    assert.equal(manifest.tag, tag)
    assert.deepEqual(manifest.previous, previous)
    verifyDraft(read(file), manifest, await Promise.all(['lumo-release.json', 'LUMO-SHA256SUMS'].map(measure)))
    return { verified: tag }
  }
  const plans = recoveryPlans(previous)
  if (previous.skippedTags.length) {
    console.log('Stable releases without installers: ' + previous.skippedTags.join(', ') + '. Rollback target: ' + previous.tag)
  }
  for (const plan of Object.values(plans)) assert.equal(plan.commit, process.env.GITHUB_SHA)
  if (action === 'rehearse' && !paths.length) {
    const evidence = { previous }
    for (const [key, plan] of Object.entries(plans)) {
      console.log('Rehearsing migrations and restore from ' + plan.previousTag)
      evidence[key] = await rehearse(plan)
      checkDrill(evidence[key], plan)
    }
    writeFileSync(other, JSON.stringify(evidence) + '\n', { flag: 'wx' })
    return { previous: previous.tag, upgraded: plans.drill.migrations.length, restored: plans.drill.previousCount }
  }
  assert.equal(action, 'seal')
  const evidence = read(other)
  assert.deepEqual(previous, evidence.previous, 'Previous release changed during this run')
  for (const [key, plan] of Object.entries(plans)) checkDrill(evidence[key], plan)
  const plan = plans.drill
  const notes = execFileSync('bash', ['.github/scripts/release-notes.sh', pin.lumoVersion], { cwd: root, encoding: 'utf8' })
  const pkg = read(join(root, 'platform/package.json'))
  const inputs = ['platform/pnpm-lock.yaml', 'platform/desktop/Cargo.lock', 'platform/dsh-pin.json', 'platform/tools/release-drill-bootstrap.sql']
  const locked = Object.fromEntries(inputs.map(path => [path, hash(readFileSync(join(root, path)))]))
  const toolchains = desktop.map(readTools)
  assert.equal(new Set(toolchains.map(toolchain => toolchain.upstreamLock)).size, 1)
  const assets = await auditFiles(paths, { tag, commit: plan.commit, upstream: pin.sha })
  const manifest = {
    schema: 'lumo-release/v1', tag, commit: plan.commit, repository: process.env.GITHUB_REPOSITORY,
    run: process.env.GITHUB_RUN_ID, attempt: process.env.GITHUB_RUN_ATTEMPT,
    upstream: { sha: pin.sha, tag: pin.tag }, node: process.version, packageManager: pkg.packageManager,
    locked, toolchains, notes, previous, drill: evidence.drill, upgradeDrill: evidence.upgradeDrill, assets,
  }
  writeFileSync('lumo-release.json', JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' })
  const entries = [...assets, await measure('lumo-release.json')]
  writeFileSync('LUMO-SHA256SUMS', entries.map(entry => entry.sha256 + '  ' + entry.name + '\n').join(''), { flag: 'wx' })
  return { tag, assets: assets.length, previous: previous.tag }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try { console.log(JSON.stringify(await main(process.argv.slice(2)))) }
  catch (error) { console.error(error.message); process.exitCode = 1 }
}
