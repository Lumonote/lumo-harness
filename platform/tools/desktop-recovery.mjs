/** Native installer rehearsal on disposable GitHub runners. No GUI launch or publishing. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { verifyPackagedWorkbench } from './desktop-acceptance.mjs'
import { pinnedUpstream } from './resolve-upstream-ref.mjs'

const versionPattern = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u
const targetExtension = new Map([['darwin-arm64', '.dmg'], ['darwin-x64', '.dmg'], ['win-x64', '.exe']])
const read = path => JSON.parse(readFileSync(path, 'utf8'))
const run = (file, args) => execFileSync(file, args, { encoding: 'utf8', timeout: 900000, windowsHide: true }).trim()

export function requireUpgrade(previous, candidate) {
  assert.match(previous, versionPattern)
  assert.match(candidate, versionPattern)
  const [a, b] = [previous, candidate].map(version => version.split('.').map(BigInt))
  const index = a.findIndex((n, i) => n !== b[i])
  assert(index >= 0 && a[index] < b[index], 'Expected a strictly older, stable baseline')
}

export function validateReceipt(receipt, target, version) {
  assert(targetExtension.has(target), 'Unsupported native target')
  assert.equal(receipt.schemaVersion, 1)
  assert.equal(receipt.target, target)
  assert.equal(receipt.version, version)
  assert.match(receipt.artifact, /^Lumo[\w. +()-]*\.(?:exe|dmg)$/iu)
  assert(receipt.artifact.endsWith(targetExtension.get(target)))
  assert(Number.isSafeInteger(receipt.bytes) && receipt.bytes > 0)
  assert.match(receipt.sha256, /^[a-f0-9]{64}$/u)
  for (const sha of [receipt.sourceRevision, receipt.upstreamRevision]) assert.match(sha, /^[a-f0-9]{40}$/u)
  assert(['signed', 'unsigned'].includes(receipt.signing?.status))
  assert.equal(receipt.artifact.endsWith('-unsigned' + targetExtension.get(target)), receipt.signing.status === 'unsigned')
  return receipt
}

async function digest(path) {
  assert(lstatSync(path).isFile(), 'Expected a regular file')
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

export async function checkInstaller(directory, target, version) {
  const receipts = readdirSync(directory).filter(name => name.endsWith('.release.json'))
    .map(name => ({ name, value: read(join(directory, name)) }))
    .filter(entry => entry.value.target === target)
  assert.equal(receipts.length, 1, 'Expected exactly one matching installer receipt')
  const receipt = validateReceipt(receipts[0].value, target, version)
  assert.equal(receipts[0].name, receipt.artifact + '.release.json')
  const file = join(directory, receipt.artifact)
  assert.equal(lstatSync(file).size, receipt.bytes)
  assert.equal(await digest(file), receipt.sha256, 'Installer digest mismatch')
  return { file, receipt }
}

// Download only a published stable version of this repository. GitHub's digest
// binds each file independently of its companion receipt. No token is passed
// into the native installer step.
async function fetchPrevious(directory, target, tag) {
  const release = JSON.parse(run('gh', ['api', 'repos/{owner}/{repo}/releases/tags/' + tag]))
  assert.equal(release.tag_name, tag)
  assert.equal(release.draft, false)
  assert.equal(release.prerelease, false)
  mkdirSync(directory)
  const download = async asset => {
    assert.match(asset.name, /^Lumo[\w. +()-]*\.(?:exe|dmg)(?:\.release\.json)?$/iu)
    assert.match(asset.digest, /^sha256:[a-f0-9]{64}$/u)
    run('gh', ['release', 'download', tag, '--dir', directory, '--pattern', asset.name])
    const file = join(directory, asset.name)
    assert.equal('sha256:' + await digest(file), asset.digest, 'Release asset identity changed')
    return file
  }
  const receipts = []
  for (const asset of release.assets.filter(a => a.name.endsWith(targetExtension.get(target) + '.release.json'))) {
    const receipt = read(await download(asset))
    if (receipt.target === target) receipts.push(receipt)
  }
  assert.equal(receipts.length, 1, 'Missing or ambiguous previous installer evidence')
  const receipt = validateReceipt(receipts[0], target, tag.slice(1))
  const installer = release.assets.filter(asset => asset.name === receipt.artifact)
  assert.equal(installer.length, 1)
  assert.equal(installer[0].digest, 'sha256:' + receipt.sha256)
  await download(installer[0])
}

function installMac(file, root) {
  const mount = mkdtempSync(join(root, 'mount-'))
  const staged = join(root, 'new.app')
  const current = join(root, 'Lumo.app')
  run('/usr/bin/hdiutil', ['attach', '-readonly', '-nobrowse', '-mountpoint', mount, file])
  try {
    run('/usr/bin/ditto', [join(mount, 'Lumo.app'), staged])
    run('/usr/bin/codesign', ['--verify', '--strict', staged])
  } finally {
    run('/usr/bin/hdiutil', ['detach', mount])
  }
  // Replace the complete bundle like Finder. A merge could leave stale files.
  if (existsSync(current)) rmSync(current, { recursive: true })
  renameSync(staged, current)
  return join(current, 'Contents', 'Resources', 'runtime')
}

async function install({ file, receipt }, root) {
  // Revalidate before each invocation, including the second use of the baseline.
  assert.equal(await digest(file), receipt.sha256)
  const windows = process.platform === 'win32'
  let runtime
  let shell
  if (windows) {
    const location = join(root, 'Lumo')
    assert(!/\s/u.test(location), 'NSIS /D requires an unquoted, space-free runner path')
    run(file, ['/S', '/D=' + location])
    const names = readdirSync(location).filter(name => /^lumo(?:-desktop)?\.exe$/iu.test(name))
    assert.equal(names.length, 1, 'Expected a single installed desktop shell')
    shell = join(location, names[0])
    runtime = join(location, 'runtime')
  } else {
    runtime = installMac(file, root)
    const contents = join(root, 'Lumo.app', 'Contents')
    const executable = run('/usr/bin/plutil', ['-extract', 'CFBundleExecutable', 'raw', join(contents, 'Info.plist')])
    assert.match(executable, /^lumo(?:-desktop)?$/iu)
    shell = join(contents, 'MacOS', executable)
  }
  const manifestPath = join(runtime, 'runtime-manifest.json')
  const manifest = read(manifestPath)
  assert.equal(manifest.version, receipt.version)
  assert.equal(manifest.target, receipt.target)
  assert.equal(manifest.entrypoint, windows ? 'lumo-runtime.cmd' : 'lumo-runtime.sh')
  assert(lstatSync(join(runtime, manifest.entrypoint)).isFile())
  const binary = join(runtime, windows ? 'node.exe' : 'node')
  assert.equal(run(binary, ['-p', 'process.version + "/" + process.arch']), manifest.node + '/' + process.arch)
  const client = await verifyPackagedWorkbench(runtime, manifest.workbenchClient?.sha256)
  return { manifest: await digest(manifestPath), shell: await digest(shell), client, node: manifest.node }
}

export async function rehearse(previous, candidate, probe, readMarker, report) {
  requireUpgrade(previous.receipt.version, candidate.receipt.version)
  const marker = readMarker()
  assert(marker.length > 0)
  let original
  for (const [phase, pkg] of [['install', previous], ['upgrade', candidate], ['rollback', previous]]) {
    report.phase = phase
    const installed = await probe(pkg)
    assert.equal(readMarker(), marker, 'Application data marker lost or changed')
    if (phase === 'install') original = installed
    if (phase === 'rollback') assert.deepEqual(installed, original, 'Rollback differs from original installation')
    report.checks.push({ phase, version: pkg.receipt.version, installer: pkg.receipt.sha256,
      source: pkg.receipt.sourceRevision, upstream: pkg.receipt.upstreamRevision, ...installed })
  }
  report.status = 'passed'
}

async function main(action) {
  const env = process.env
  const target = (process.platform === 'win32' ? 'win' : process.platform) + '-' + process.arch
  assert(targetExtension.has(target), 'Unsupported desktop platform')
  assert.equal(env.LUMO_RECOVERY_TARGET, target, 'Runner differs from the selected target')
  assert(env.GITHUB_ACTIONS === 'true' && env.RUNNER_ENVIRONMENT === 'github-hosted' && env.RUNNER_TEMP,
    'Requires a disposable GitHub-hosted runner')
  assert.match(env.LUMO_PREVIOUS_TAG, /^v\d+\.\d+\.\d+$/u)
  const version = read(new URL('../package.json', import.meta.url)).version
  const baseline = env.LUMO_PREVIOUS_TAG.slice(1)
  requireUpgrade(baseline, version)
  const previous = join(env.RUNNER_TEMP, 'previous-installers')
  if (action === 'fetch') return fetchPrevious(previous, target, env.LUMO_PREVIOUS_TAG)
  assert.equal(action, 'rehearse')
  assert(!env.GH_TOKEN && !env.GITHUB_TOKEN, 'Do not pass GitHub credentials to the install phase')
  const report = { target, status: 'failed', phase: 'verification', checks: [] }
  try {
    const old = await checkInstaller(previous, target, baseline)
    const current = await checkInstaller(resolve('platform/desktop/target/release/bundle', process.platform === 'win32' ? 'nsis' : 'dmg'), target, version)
    assert.equal(current.receipt.sourceRevision, env.GITHUB_SHA)
    assert.equal(current.receipt.upstreamRevision, pinnedUpstream().sha)
    const root = mkdtempSync(join(env.RUNNER_TEMP, 'rehearsal-'))
    const profile = join(process.platform === 'win32' ? env.APPDATA : join(homedir(), 'Library/Application Support'), 'io.lumo.desktop')
    mkdirSync(profile) // Fail closed if any profile already exists.
    const marker = join(profile, 'recovery-marker')
    writeFileSync(marker, randomUUID(), { flag: 'wx' })
    await rehearse(old, current, pkg => install(pkg, root), () => readFileSync(marker, 'utf8'), report)
  } finally {
    writeFileSync(join(env.RUNNER_TEMP, 'desktop-recovery.json'), JSON.stringify(report, null, 2) + '\n')
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) await main(process.argv[2])
