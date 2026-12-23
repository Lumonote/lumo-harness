import assert from 'node:assert/strict'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { diagnosticText, fixtureRecorder, isolatedCapture, summarizeAcceptance } from '../ui-acceptance-evidence.mjs'
import { runUIAcceptance } from '../ui-acceptance.mjs'

const opts = { sourceFixture: true, baseURL: 'http://127.0.0.1:48000/', output: '/tmp/fixture' }

test('page headers and a local deployment cannot opt into capturing user data', async () => {
  assert.equal(isolatedCapture(opts), true)
  for (const options of [{ ...opts, sourceFixture: undefined }, { ...opts, storageState: 'account.json' }, { ...opts, baseURL: 'https://example.org/' }]) {
    const report = { environment: 'isolated-source-fixture', checks: [] }
    const recorder = fixtureRecorder(options, report)
    recorder.attach({})
    await recorder.begin('desktop', { name: 'desktop' })
    await recorder.fail(new Error('no credentials'))
    assert.equal(report.stack, undefined)
    assert.deepEqual(report.checks, [{ name: 'desktop', status: 'failed' }])
  }
})

test('trace captures only the active fixture route, keeping failed attribution and diagnostic context', async () => {
  const report = { checks: [] }
  const recorder = fixtureRecorder(opts, report)
  const calls = []
  const tracing = { async start() { calls.push('start') }, async stop({ path }) { calls.push(path ?? 'discard') } }
  let log
  recorder.attach({ context: () => ({ tracing }), on(_event, fn) { log = fn }, isClosed: () => false,
    async screenshot() { throw Error('failed screenshot') } })
  const viewport = { name: 'compact', width: 1024, height: 768 }
  await recorder.begin('compact-agents', viewport)
  await recorder.begin('compact-market', viewport)
  recorder.step('compact-diff-review')
  log({ type: () => 'error', text: () => 'Authorization: Bearer secret123' })
  await recorder.fail(Error('attribution missing'))
  assert.deepEqual(calls, ['start', 'discard', 'start', '/tmp/fixture/failure-trace.zip'])
  assert.equal(report.viewport.width, 1024)
  assert.equal(report.currentCheck, 'compact-diff-review')
  assert.equal(report.error, 'attribution missing')
  assert.match(report.stack, /attribution missing/u)
  assert.doesNotMatch(report.console.join(''), /secret123/u)
  assert.match(report.evidenceErrors[0], /failed screenshot/u)
})

test('bootstrap failure still creates an actionable report, and refuses stale output', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lumo-check-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const previous = process.env.GITHUB_STEP_SUMMARY
  delete process.env.GITHUB_STEP_SUMMARY
  t.after(() => { if (previous) process.env.GITHUB_STEP_SUMMARY = previous })
  const output = join(dir, 'browser')
  const chromium = { async launch() { throw Error('launch <failed> https://host/path?token=secret123') } }
  await assert.rejects(runUIAcceptance({ ...opts, output }, { chromium }), /launch/u)
  const report = JSON.parse(await readFile(join(output, 'report.json'), 'utf8'))
  assert.equal(report.status, 'failed')
  assert.equal(report.currentCheck, 'browser-start')
  const summary = join(dir, 'summary.md')
  await summarizeAcceptance(report, summary)
  const text = await readFile(summary, 'utf8')
  assert.match(text, /browser-start/u)
  assert.doesNotMatch(text, /secret123|<failed>/u)
  assert.doesNotMatch(diagnosticText('token=badvalue\nCookie: id=badvalue'), /badvalue/u)
  await assert.rejects(runUIAcceptance({ ...opts, output }, { chromium }), /EEXIST/u)
})
