import { appendFile } from 'node:fs/promises'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'

// Only runUIAcceptanceFixture can opt into tracing. The deployment CLI also
// supports a storage state, so a response header alone must never enable it.
export function isolatedCapture(options) {
  if (options.sourceFixture !== true || options.storageState) return false
  const url = new URL(options.baseURL)
  return url.protocol === 'http:' && url.hostname === '127.0.0.1' && !url.username && !url.password
}

export function diagnosticText(value) {
  return stripVTControlCharacters(String(value))
    .replace(/(https?:\/\/[^\s?#]+)[?#][^\s]*/giu, '$1')
    .replace(/\b(bearer|basic)\s+\S+/giu, '$1 [redacted]')
    .replace(/\b(authorization|cookie|token|password|secret|api[-_]?key)\b["']?\s*[:=]\s*[^\n]*/giu, '$1 [redacted]')
    .slice(0, 4000)
}

export function fixtureRecorder(options, report) {
  const enabled = isolatedCapture(options)
  const messages = []
  let page, tracing, running = false
  async function finish(failed) {
    if (!running) return
    running = false
    await tracing.stop(failed ? { path: join(options.output, 'failure-trace.zip') } : {})
  }
  function step(name) { report.currentCheck = name }
  return {
    step,
    attach(target) {
      page = target
      if (!enabled) return
      tracing = target.context().tracing
      target.on('console', message => {
        if (!['warning', 'error'].includes(message.type())) return
        if (messages.length === 20) messages.shift()
        messages.push(diagnosticText(message.text()))
      })
    },
    async begin(name, viewport) {
      step(name)
      report.viewport = viewport
      if (!tracing) return
      // Bound memory and evidence to the active route, including its navigation.
      await finish(false)
      messages.length = 0
      await tracing.start({ screenshots: false, snapshots: true, sources: false })
      running = true
    },
    async fail(error) {
      report.error = diagnosticText(error instanceof Error ? error.message : error)
      report.checks.push({ name: report.currentCheck, status: 'failed' })
      if (!enabled) return
      report.stack = diagnosticText(error instanceof Error ? error.stack : error)
      report.console = messages
      const evidenceErrors = []
      if (page && !page.isClosed()) {
        await page.screenshot({ path: join(options.output, 'failure.png'), timeout: 4000 })
          .catch(reason => evidenceErrors.push(diagnosticText(reason)))
      }
      await finish(true).catch(reason => evidenceErrors.push(diagnosticText(reason)))
      if (evidenceErrors.length) report.evidenceErrors = evidenceErrors
    },
    async done() {
      await finish(false)
      delete report.currentCheck
      delete report.viewport
    },
  }
}

export async function summarizeAcceptance(report, output = process.env.GITHUB_STEP_SUMMARY) {
  if (!output) return
  const safe = value => String(value ?? '').replace(/[^a-zA-Z0-9._-]/gu, '').slice(0, 100)
  const passed = report.checks.filter(check => check.status === 'passed').length
  const rows = ['### Browser acceptance', '', 'Passed checks · ' + passed]
  if (report.status !== 'passed') {
    rows.push('', 'Failed check · ' + safe(report.currentCheck), '', 'Viewport · ' + safe(report.viewport?.name))
    if (report.environment === 'isolated-source-fixture') {
      const detail = diagnosticText(report.error).slice(0, 600).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
      rows.push('', '<pre>' + detail + '</pre>', '', 'See report.json, failure.png and failure-trace.zip in the UI artifact.')
    }
  }
  await appendFile(output, rows.join('\n') + '\n')
}
