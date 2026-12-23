import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import assert from 'node:assert/strict'

const read = name => readFileSync(new URL('../../../.github/' + name, import.meta.url), 'utf8')
const yaml = read('workflows/ci.yml')
const jobs = new Map([...yaml.matchAll(/^  ([a-z-]+):\n([\s\S]+?)(?=^  [a-z-]+:|$(?![\s\S]))/gmu)].map(([, id, body]) => [id, body]))

test('all suites consume the same build with the immutable checkout and distinct evidence', () => {
  const producer = jobs.get('build-client')
  assert.match(producer, /git rev-parse HEAD/u)
  assert.match(producer, /sha256sum dsh-runtime.tar.gz/u)
  for (const path of ['apps/*/lib', 'packages/*/*/lib', 'vendor/*/lib', 'vendor/im/*/lib', 'native/*/packages/*/lib', 'native/system/packages/*/bin']) {
    assert.ok(producer.includes(path), 'Missing generated runtime directory ' + path)
  }
  const action = read('actions/platform-runtime/action.yml')
  assert.match(action, /git -C deepseek-harness rev-parse HEAD/u)
  assert.match(action, /sha256sum -c dsh-runtime.sha256/u)
  for (const suite of ['static-checks', 'platform', 'browser-acceptance', 'archive-recovery']) {
    const job = jobs.get(suite)
    assert.match(job, /^    needs: build-client$/mu)
    assert.match(job, /needs\.build-client\.outputs\.sha/u)
    assert.match(job, /needs\.build-client\.outputs\.artifact/u)
  }
  assert.match(jobs.get('platform'), /LUMO_UPSTREAM_REF: .*needs\.build-client\.outputs\.sha/u)
  const browser = jobs.get('browser-acceptance')
  assert.match(browser, /fail-fast: false/u)
  assert.ok(browser.includes('suite: [source, projects, groups]'))
  for (const script of ['ui-acceptance-fixture', 'project-ui-acceptance', 'group-ui-acceptance']) assert.ok(browser.includes(script + '.mjs'))
  assert.match(browser, /if: always\(\)[\s\S]*ui-.*matrix.suite.*github.run_attempt/u)
  assert.match(jobs.get('archive-recovery'), /archive-governance-results.pg.test.mjs/u)
})

test('summary cannot turn skipped checks or a failed matrix into a successful gate', () => {
  const summary = jobs.get('acceptance-summary')
  assert.match(summary, /if: always\(\)/u)
  for (const name of ['build-client', 'static-checks', 'platform', 'browser-acceptance', 'archive-recovery', 'desktop-unit', 'control-plane-go', 'alert-rules-gate', 'production-gates']) {
    assert.ok(summary.split('\n')[0].includes(name))
  }
  assert.match(summary, /result !== 'success'.*process.exitCode = 1/u)
  assert.doesNotMatch(yaml, /continue-on-error: true/u)
})

test('macOS recovery cannot check out PR code or retry a job that ran a test', () => {
  const retry = read('workflows/runner-recovery.yml')
  for (const restriction of ["event == 'push'", 'head_repository.full_name == github.repository', 'run_attempt == 1',
    'runner_id // 0', 'runner_name // ""', '.steps // []', 'length == 0', 'actions/jobs/$job_id/rerun']) {
    assert.ok(retry.includes(restriction), restriction)
  }
  assert.doesNotMatch(retry, /actions\/checkout|rerun-failed-jobs|contents: write/u)
})
