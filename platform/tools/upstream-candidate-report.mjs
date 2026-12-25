// This job has no write token. Even a green candidate yields only a reviewable,
// reversible patch for the two files that describe the release input.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pinnedUpstream } from './resolve-upstream-ref.mjs'
import { validateCandidate } from './upstream-candidate.mjs'

const pinPath = 'platform/dsh-pin.json'
const matrixPath = 'docs/dsh-compat.md'

export function buildReport(root, env, date = new Date().toISOString().slice(0, 10)) {
  const pin = pinnedUpstream(readFileSync(join(root, pinPath), 'utf8'))
  const candidate = validateCandidate(pin, env.CANDIDATE_TAG, env.CANDIDATE_SHA)
  const version = JSON.parse(readFileSync(join(root, 'platform/package.json'), 'utf8')).version
  assert.match(env.GITHUB_SHA, /^[a-f0-9]{40}$/u)
  assert.match(env.GITHUB_REPOSITORY, /^[\w.-]+\/[\w.-]+$/u)
  assert.match(env.GITHUB_RUN_ID, /^\d+$/u)
  assert.match(env.GITHUB_RUN_ATTEMPT, /^\d+$/u)
  const url = `https://github.com/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}/attempts/${env.GITHUB_RUN_ATTEMPT}`
  const gates = { source: env.SOURCE_RESULT, ci: env.CI_RESULT, cluster: env.CLUSTER_RESULT }
  for (const result of Object.values(gates)) assert.ok(['success', 'skipped', 'cancelled', 'failure'].includes(result), 'Missing or invalid job result')
  const passed = Object.values(gates).every(result => result === 'success')
  const proposed = passed && candidate.tag !== pin.tag
  const summary = [
    '## DeepSeek Harness 候选兼容矩阵',
    '',
    '| Lumo | dsh tag | dsh commit | 公开导出和覆盖层 | 全量 CI | 真实集群 | 桌面发行包 |',
    '|---|---|---|---|---|---|---|',
    `| ${version} | ${candidate.tag} | ${candidate.sha} | ${gates.source} | ${gates.ci} | ${gates.cluster} | 待发布流程验证 |`,
    '',
    `基线 ${pin.tag} (${pin.sha}) · [运行记录](${url}) · 平台提交 ${env.GITHUB_SHA}`,
    '',
    proposed ? '可审阅 promotion.patch。发布输入尚未修改。' : passed ? '当前固定版本已重新验证。' : '候选验收未通过，禁止提升。',
    '',
  ].join('\n')
  return { date, version, platform: env.GITHUB_SHA, url, pin, candidate, gates, passed, proposed, summary }
}

export function promotionPatch(root, report) {
  const { date, version, pin, candidate, url } = report
  assert.ok(report.proposed && report.passed, 'Only successful upgrades can propose a new pin')
  const original = readFileSync(join(root, pinPath), 'utf8')
  assert.deepEqual(pinnedUpstream(original), pin, 'Pin changed during validation')
  const updated = JSON.stringify({ ...pin, ...candidate, pinnedAt: date, lumoVersion: version }, null, 2) + '\n'
  const matrix = readFileSync(join(root, matrixPath), 'utf8')
  const active = matrix.split('\n').filter(line => line.startsWith('| ') && line.includes('当前发布输入') && line.includes(pin.sha))
  assert.equal(active.length, 1, 'Missing or ambiguous active pin in docs/dsh-compat.md')
  const row = `| ${version}（${date}）/ 当前发布输入 | \`${candidate.tag}\` | \`${candidate.sha}\` | ⚠️ 部分验证，[候选 CI 和集群验收通过](${url}) | 桌面发行包待验证 |`
  const next = matrix.replace(active[0], () => row + '\n' + active[0].replace(' / 当前发布输入', '').replace('/ 当前发布输入', ''))

  const temp = mkdtempSync(join(tmpdir(), 'lumo-candidate-'))
  try {
    for (const [path, before, after] of [[pinPath, original, updated], [matrixPath, matrix, next]]) {
      for (const [side, contents] of [['a', before], ['b', after]]) {
        const target = join(temp, side, path)
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, contents)
      }
    }
    const diff = spawnSync('git', ['diff', '--no-index', '--no-prefix', '--no-color', '--', 'a', 'b'], { cwd: temp, encoding: 'utf8' })
    assert.equal(diff.status, 1, diff.error?.message ?? diff.stderr)
    const check = spawnSync('git', ['apply', '--check', '-'], { cwd: root, encoding: 'utf8', input: diff.stdout })
    assert.equal(check.status, 0, check.error?.message ?? check.stderr)
    return diff.stdout
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL('../..', import.meta.url))
  const report = buildReport(root, process.env)
  const output = resolve(process.env.RUNNER_TEMP, 'candidate-report')
  // No stale patches may survive a rerun or a change of verdict.
  mkdirSync(output)
  writeFileSync(join(output, 'matrix.md'), report.summary)
  writeFileSync(join(output, 'matrix.json'), JSON.stringify(report, null, 2) + '\n')
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, report.summary)
  if (report.proposed) writeFileSync(join(output, 'promotion.patch'), promotionPatch(root, report))
  if (!report.passed) process.exitCode = 1
}
