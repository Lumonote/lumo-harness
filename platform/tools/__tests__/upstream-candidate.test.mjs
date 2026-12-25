import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { checkCandidate, compareManifests, exportIssues, inspectSource, selectCandidate, validateCandidate } from '../upstream-candidate.mjs'
import { buildReport, promotionPatch } from '../upstream-candidate-report.mjs'

const pin = {
  repository: 'https://github.com/deepseek-ai/deepseek-harness.git',
  tag: 'dsh-v0.3.0-rc.9', sha: 'a'.repeat(40), note: 'preserve existing metadata',
}
const sha = 'b'.repeat(40), annotated = 'c'.repeat(40)
const next = 'dsh-v0.3.0-rc.10'
const ref = (tag, hash) => `${hash}\trefs/tags/${tag}\n`
const baseRef = ref(pin.tag, pin.sha)
const refs = baseRef + ref(next + '^{}', sha) + ref(next, annotated)

test('detect uses numeric release order, resolves peeled tags, and skips unchanged schedules', () => {
  assert.deepEqual(selectCandidate(refs, pin), { tag: next, sha, run: true })
  assert.deepEqual(selectCandidate(baseRef, pin), { tag: pin.tag, sha: pin.sha, run: false })
  assert.equal(selectCandidate(refs, pin, pin.tag).run, true)
  const stable = 'dsh-v0.3.0'
  assert.equal(selectCandidate(refs + ref(stable, sha), pin).tag, stable)
  const all = refs + ref(stable, sha) + ref('dsh-v0.4.0-beta.1', sha) + ref('dsh-v0.4.0-alpha.3', annotated)
  assert.equal(selectCandidate(all, pin).tag, 'dsh-v0.4.0-beta.1')
  assert.deepEqual(selectCandidate(all, pin, next), { tag: next, sha, run: true })
})

test('unknown, mutable, malformed, missing, duplicate or older tags cannot become pins', () => {
  assert.throws(() => selectCandidate('', pin))
  assert.throws(() => selectCandidate(ref(pin.tag, sha), pin), /moved/u)
  assert.throws(() => selectCandidate(refs + baseRef, pin), /Duplicate/u)
  assert.throws(() => selectCandidate(baseRef + ref(next + '^{}', sha), pin))
  for (const tag of ['master', 'dsh-v0.3.0-rc.001', 'dsh-v0.2.9', 'dsh-v0.4.0\nrun=true']) {
    assert.throws(() => selectCandidate(refs + ref(tag, sha), pin, tag))
    assert.throws(() => validateCandidate(pin, tag, sha))
  }
  assert.throws(() => validateCandidate(pin, next, 'master'))
  assert.throws(() => validateCandidate({ ...pin, repository: 'file:///tmp' }, next, sha))
})

test('linked package lookup checks both host and UI subpath exports and rejects broken targets', () => {
  const name = '@deepseek-ai/dsh-client-ui-slots'
  const entry = { types: './lib/types.d.ts', default: './lib/index.js' }
  const pkg = { name, exports: { '.': entry, './client': { types: entry.types, import: './lib/client.js' } } }
  assert.deepEqual(exportIssues(name, pkg), [])
  assert.equal(exportIssues(name, undefined).length, 1)
  assert.equal(exportIssues(name, { ...pkg, name: 'moved' }).length, 1)
  assert.equal(exportIssues(name, { name, exports: { '.': entry } }).length, 2)
  assert.equal(exportIssues(name, { name, exports: { '.': entry, './client': { ...entry, default: './../wrong' } } }).length, 1)
})

test('manifest differences include added, changed and removed contract and dependency entries', () => {
  const before = { dependencies: { a: '1', b: '2' }, exports: { './old': './old.js' }, version: '1' }
  const after = { dependencies: { a: '1', b: '3', c: '4' }, exports: { './client': './new.js' }, version: '2' }
  const diff = compareManifests(before, after)
  assert.deepEqual(diff.version, ['1', '2'])
  assert.deepEqual(diff.dependencies, [{ key: 'b', before: '2', after: '3' }, { key: 'c', before: null, after: '4' }])
  assert.deepEqual(diff.exports, [{ key: './client', before: null, after: './new.js' }, { key: './old', before: './old.js', after: null }])
  assert.deepEqual(compareManifests(before, undefined).version, ['1', null])
})

test('source audit compares actual commits, saves missing contracts on failure, and refuses stale identities', t => {
  const parent = mkdtempSync(join(tmpdir(), 'candidate-source-test-'))
  t.after(() => rmSync(parent, { recursive: true, force: true }))
  const root = join(parent, 'source')
  mkdirSync(root)
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args,
  ], { cwd: root, encoding: 'utf8' }).trim()
  git('init', '--quiet')
  const commit = tag => {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ version: tag.slice(5) }))
    git('add', 'package.json')
    git('commit', '--quiet', '-m', tag)
    git('tag', tag)
    return git('rev-parse', 'HEAD')
  }
  const original = { ...pin, sha: commit(pin.tag) }
  const target = commit(next)
  assert.throws(() => inspectSource(root, original, pin.tag, original.sha), /HEAD mismatch/u)
  assert.throws(() => checkCandidate(root, original, next, target, parent), /missing or renamed package/u)
  const report = JSON.parse(readFileSync(join(parent, 'changes.json'), 'utf8'))
  assert.deepEqual(report.files, ['package.json'])
  assert.deepEqual(report.root.version, ['0.3.0-rc.9', '0.3.0-rc.10'])
  assert.equal(report.candidate.sha, target)
  assert.equal(git('status', '--porcelain'), '')
  git('tag', '-f', next, original.sha)
  assert.throws(() => inspectSource(root, original, next, target), /tag changed/u)
})

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'candidate-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'platform'))
  mkdirSync(join(root, 'docs'))
  writeFileSync(join(root, 'platform/package.json'), '{"version":"7.8.9"}\n')
  writeFileSync(join(root, 'platform/dsh-pin.json'), JSON.stringify(pin, null, 2) + '\n')
  writeFileSync(join(root, 'docs/dsh-compat.md'), `# Compatibility\n\n| 7.8.8 / 当前发布输入 | ${pin.tag} | ${pin.sha} | 已验证 |\n`)
  const env = {
    GITHUB_SHA: 'd'.repeat(40), GITHUB_REPOSITORY: 'org/project', GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '2',
    CANDIDATE_TAG: next, CANDIDATE_SHA: sha, SOURCE_RESULT: 'success', CI_RESULT: 'success', CLUSTER_RESULT: 'success',
  }
  return { root, env, read: file => readFileSync(join(root, file), 'utf8') }
}

test('no proposal after a skipped, failed, cancelled or missing validation, nor an unchanged pin', t => {
  const { root, env } = fixture(t)
  for (const gate of ['SOURCE_RESULT', 'CI_RESULT', 'CLUSTER_RESULT']) {
    for (const state of ['failure', 'cancelled', 'skipped']) {
      const report = buildReport(root, { ...env, [gate]: state })
      assert.equal(report.passed, false)
      assert.ok(report.summary.includes(state))
      assert.throws(() => promotionPatch(root, report))
    }
    assert.throws(() => buildReport(root, { ...env, [gate]: '' }))
  }
  const report = buildReport(root, { ...env, CANDIDATE_TAG: pin.tag, CANDIDATE_SHA: pin.sha })
  assert.ok(report.passed && !report.proposed)
  assert.throws(() => promotionPatch(root, report))
})

test('a successful run generates a cleanly reversible pin and matrix change without mutating the input', t => {
  const { root, env, read } = fixture(t)
  const report = buildReport(root, env, '2026-12-23')
  const original = read('platform/dsh-pin.json'), matrix = read('docs/dsh-compat.md')
  const patch = promotionPatch(root, report)
  assert.equal(read('platform/dsh-pin.json'), original)
  assert.equal(read('docs/dsh-compat.md'), matrix)
  const apply = (...args) => execFileSync('git', ['apply', ...args, '-'], { cwd: root, input: patch })
  apply()
  assert.deepEqual(JSON.parse(read('platform/dsh-pin.json')), { ...pin, sha, tag: next, pinnedAt: '2026-12-23', lumoVersion: '7.8.9' })
  const updated = read('docs/dsh-compat.md')
  assert.ok(updated.includes(sha) && updated.includes(pin.sha) && updated.includes('actions/runs/123/attempts/2'))
  assert.equal(updated.match(/当前发布输入/gu)?.length, 1)
  assert.throws(() => promotionPatch(root, report), /Pin changed/u)
  apply('--reverse')
  assert.equal(read('platform/dsh-pin.json'), original)
  assert.equal(read('docs/dsh-compat.md'), matrix)
})

test('upstream candidate uses read-only authority and the same resolved commit in both reusable workflows', () => {
  const workflow = readFileSync(new URL('../../../.github/workflows/upstream-candidate.yml', import.meta.url), 'utf8')
  assert.match(workflow, /permissions:\n  contents: read/u)
  assert.doesNotMatch(workflow, /continue-on-error|secrets:|git push|--bump|contents: write/u)
  assert.equal(workflow.split('upstream_ref: ${{ needs.detect.outputs.sha }}').length - 1, 2)
  assert.ok(workflow.includes('uses: ./.github/workflows/ci.yml'))
  assert.ok(workflow.includes('uses: ./.github/workflows/cluster-acceptance.yml'))
  for (const name of ['source', 'validation', 'cluster']) assert.ok(workflow.includes(`needs.${name}.result`))
})
