// Inspect committed files only. Never check out tags in a developer's upstream tree.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertPristineProductSource, git } from '../dsh-overrides/assert-pristine.mjs'
import { checkOverlayCompatibility } from '../dsh-overrides/check-compatibility.mjs'
import { pinnedUpstream } from './resolve-upstream-ref.mjs'

const platform = fileURLToPath(new URL('..', import.meta.url))
const repository = 'https://github.com/deepseek-ai/deepseek-harness.git'
const releaseTag = /^dsh-v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(alpha|beta|rc)\.(0|[1-9]\d*))?$/u

function version(tag) {
  const match = releaseTag.exec(tag)
  assert.ok(match, 'Expected a dsh-vX.Y.Z tag, optionally followed by -alpha.N, -beta.N or -rc.N')
  const parts = [...match.slice(1, 4), ['alpha', 'beta', 'rc', undefined].indexOf(match[4]), match[5] ?? 0].map(Number)
  assert.ok(parts.every(Number.isSafeInteger), 'Invalid DSH version number')
  return parts
}

function compare(left, right) {
  const a = version(left), b = version(right)
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i]
  return 0
}

export function validateCandidate(pin, tag, sha) {
  assert.equal(pin.repository, repository, 'Unexpected DSH repository')
  assert.match(sha, /^[a-f0-9]{40}$/u)
  assert.ok(compare(tag, pin.tag) >= 0, 'Candidate must not downgrade the current pin')
  if (tag === pin.tag) assert.equal(sha, pin.sha, 'Pinned tag moved')
  return { tag, sha }
}

// A tag object is not a commit. Prefer the peeled identity, regardless of line order.
export function selectCandidate(refs, pin, requested = '') {
  const tags = new Map()
  for (const line of refs.trim().split(/\r?\n/u)) {
    const match = /^([a-f0-9]{40})\s+refs\/tags\/([^\s^]+)(\^\{\})?$/u.exec(line)
    if (!match || !releaseTag.test(match[2])) continue
    const [, sha, tag, peeled] = match
    const item = tags.get(tag) ?? {}
    const key = peeled ? 'commit' : 'object'
    assert.ok(!item[key], 'Duplicate upstream tag reference')
    item[key] = sha
    tags.set(tag, item)
  }
  function resolveTag(tag) {
    const item = tags.get(tag)
    assert.ok(item?.object, 'Upstream tag is missing or incomplete')
    return validateCandidate(pin, tag, item.commit ?? item.object)
  }
  resolveTag(pin.tag)
  const candidate = resolveTag(requested || [...tags.keys()].sort(compare).at(-1))
  return { ...candidate, run: Boolean(requested || candidate.tag !== pin.tag) }
}

function linkedPackages() {
  const plugins = join(platform, 'dsh-plugins')
  const packages = new Map()
  for (const plugin of readdirSync(plugins).sort()) {
    const file = join(plugins, plugin, 'package.json')
    if (!existsSync(file)) continue
    const pkg = JSON.parse(readFileSync(file, 'utf8'))
    for (const [name, spec] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) {
      if (!name.startsWith('@deepseek-ai/') || !spec.startsWith('link:')) continue
      const target = resolve(dirname(file), spec.slice(5), 'package.json')
      const path = relative(resolve(platform, '../deepseek-harness'), target).split(sep).join('/')
      assert.match(path, /^(?:packages|vendor)\/[\w./-]+\/package\.json$/u)
      assert.ok(!packages.has(name) || packages.get(name) === path, `Inconsistent link for ${name}`)
      packages.set(name, path)
    }
  }
  assert.ok(packages.size, 'No upstream links found')
  return packages
}

export function exportIssues(name, pkg) {
  if (name !== pkg?.name) return [`${name}: missing or renamed package`]
  const required = ['.']
  if (name.startsWith('@deepseek-ai/dsh-client-ui-')) required.push('./client')
  const errors = []
  for (const key of required) {
    const entry = pkg.exports?.[key]
    for (const [kind, path] of [['types', entry?.types], ['runtime', entry?.import ?? entry?.default]]) {
      if (typeof path !== 'string' || !path.startsWith('./') || path.split('/').includes('..')) {
        errors.push(`${name} ${key}: missing or invalid ${kind} export`)
      }
    }
  }
  return errors
}

function changes(before = {}, after = {}) {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].sort().flatMap(key =>
    JSON.stringify(before[key]) === JSON.stringify(after[key]) ? [] : [{ key, before: before[key] ?? null, after: after[key] ?? null }])
}

export function compareManifests(before, after) {
  const sections = ['exports', 'dependencies', 'peerDependencies', 'devDependencies', 'optionalDependencies', 'engines']
  return {
    version: [before?.version ?? null, after?.version ?? null],
    packageManager: [before?.packageManager ?? null, after?.packageManager ?? null],
    ...Object.fromEntries(sections.map(key => [key, changes(before?.[key], after?.[key])])),
  }
}

export function inspectSource(root, pin, tag, sha) {
  validateCandidate(pin, tag, sha)
  assert.equal(git(root, ['rev-parse', 'HEAD']).trim(), sha, 'Candidate HEAD mismatch')
  assert.equal(git(root, ['rev-parse', `refs/tags/${tag}^{commit}`]).trim(), sha, 'Candidate tag changed after selection')
  assertPristineProductSource(root)
  const files = git(root, ['diff', '--name-only', '--no-renames', '-z', pin.sha, sha, '--']).split('\0').filter(Boolean)
  const paths = new Set(files)
  function reader(revision) {
    const tree = new Set(git(root, ['ls-tree', '-rz', '--name-only', revision]).split('\0'))
    return path => tree.has(path) ? JSON.parse(git(root, ['show', `${revision}:${path}`])) : undefined
  }
  const old = reader(pin.sha), current = reader(sha)
  const manifest = current('package.json')
  const issues = []
  if (manifest?.version !== tag.slice('dsh-v'.length)) issues.push('Root version does not match candidate tag')
  const modules = []
  for (const [name, path] of linkedPackages()) {
    const next = current(path)
    issues.push(...exportIssues(name, next))
    modules.push({ name, path, ...(paths.has(path) && { changes: compareManifests(old(path), next) }) })
  }
  return {
    pin, candidate: { tag, sha }, files, root: compareManifests(old('package.json'), manifest),
    modules, issues,
  }
}

export function checkCandidate(root, pin, tag, sha, output) {
  const report = inspectSource(root, pin, tag, sha)
  try {
    report.overlay = checkOverlayCompatibility(root)
    assert.equal(report.overlay.revision, sha)
  } catch (error) {
    report.issues.push(error.message)
  }
  mkdirSync(output, { recursive: true })
  writeFileSync(join(output, 'changes.json'), JSON.stringify(report, null, 2) + '\n')
  console.log(`${tag} (${sha}): ${report.files.length} changed files, ${report.modules.length} linked packages checked`)
  if (report.issues.length) throw new Error(report.issues.join('\n'))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [mode, ...args] = process.argv.slice(2)
    const pin = pinnedUpstream()
    if (mode === 'detect' && args.length <= 1) {
      const refs = execFileSync('git', ['ls-remote', '--exit-code', '--tags', repository, 'refs/tags/dsh-v*'],
        { encoding: 'utf8', timeout: 60000 })
      const candidate = selectCandidate(refs, pin, args[0])
      console.log(JSON.stringify(candidate))
      if (process.env.GITHUB_OUTPUT) {
        for (const [key, value] of Object.entries(candidate)) appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`)
      }
    } else if (mode === 'check' && [0, 1, 3].includes(args.length)) {
      const [root = resolve(platform, '../deepseek-harness'), tag = pin.tag, sha = pin.sha] = args
      checkCandidate(resolve(root), pin, tag, sha, process.env.LUMO_CANDIDATE_DIR || resolve(platform, '.build/upstream-candidate'))
    } else {
      throw new Error('Usage: upstream-candidate.mjs detect [tag] | check [source-root [tag commit]]')
    }
  } catch (error) { console.error(error.message); process.exitCode = 1 }
}
