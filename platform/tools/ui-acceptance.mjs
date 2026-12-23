import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { acceptanceSurfaces, acceptanceViewports } from './ui-acceptance-plan.mjs'
import { fixtureRecorder, isolatedCapture, summarizeAcceptance } from './ui-acceptance-evidence.mjs'

const here = dirname(fileURLToPath(import.meta.url))

export function parseAcceptanceOptions(args) {
  const options = { headless: false }
  for (let index = 0; index < args.length; index++) {
    const key = args[index]
    if (key === '--headless') { options.headless = true; continue }
    if (!['--base-url', '--output', '--storage-state'].includes(key) || !args[index + 1] || args[index + 1].startsWith('--')) throw Error(`Unknown or missing argument: ${key}`)
    options[{ '--base-url': 'baseURL', '--output': 'output', '--storage-state': 'storageState' }[key]] = args[++index]
  }
  if (!options.baseURL || !options.output) throw Error('Required: --base-url <explicit URL> --output <new evidence directory> [--storage-state <file>] [--headless]')
  const url = new URL(options.baseURL)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw Error('Base URL must be HTTP(S), without credentials, query or fragment')
  return { ...options, baseURL: url.href, output: resolve(options.output) }
}

async function playwrightModule() {
  if (process.env.LUMO_PLAYWRIGHT_MODULE) return import(pathToFileURL(resolve(process.env.LUMO_PLAYWRIGHT_MODULE)).href)
  const require = createRequire(resolve(here, '../package.json'))
  return import(pathToFileURL(require.resolve('playwright')).href)
}

function surfaceURL(baseURL, surface) { const url = new URL(baseURL); url.searchParams.set('lumo', surface); return url.href }
const workbench = page => page.locator('.lumo-workbench[role="dialog"]')

async function checkGeometry(page) {
  const geometry = await workbench(page).evaluate(element => {
    const bounds = element.getBoundingClientRect()
    const main = element.querySelector('.lumo-workbench-main > main')
    return { left: bounds.left, right: bounds.right, top: bounds.top, bottom: bounds.bottom, width: innerWidth, height: innerHeight, mainWidth: main.clientWidth, mainScroll: main.scrollWidth, pageWidth: document.documentElement.clientWidth, pageScroll: document.documentElement.scrollWidth }
  })
  assert(geometry.left >= -1 && geometry.right <= geometry.width + 1 && geometry.top >= -1 && geometry.bottom <= geometry.height + 1, `Dialog outside viewport: ${JSON.stringify(geometry)}`)
  assert(geometry.mainScroll <= geometry.mainWidth + 1 && geometry.pageScroll <= geometry.pageWidth + 1, `Horizontal overflow: ${JSON.stringify(geometry)}`)
  return geometry
}

async function checkKeyboard(page) {
  await workbench(page).focus()
  for (const key of ['Tab', 'Shift+Tab', ...Array(20).fill('Tab')]) {
    await page.keyboard.press(key)
    assert(await workbench(page).evaluate(element => element.contains(document.activeElement)), `Focus escaped workbench on ${key}`)
  }
  await page.keyboard.press('Control+k')
  const command = page.getByRole('dialog', { name: 'Lumo 工作区菜单', exact: true })
  await command.waitFor({ state: 'visible' })
  await page.getByRole('textbox', { name: '搜索工作区' }).fill('不存在的验收工作区')
  await page.getByText('没有匹配的工作区。', { exact: true }).waitFor()
  await page.keyboard.press('Tab')
  assert(await command.evaluate(element => element.contains(document.activeElement)), 'Focus escaped empty command palette')
  await page.keyboard.press('Escape')
  await command.waitFor({ state: 'hidden' })
  assert(await workbench(page).evaluate(element => element.contains(document.activeElement)), 'Focus did not return to workbench')
}

async function settle(page) {
  // Workbench routes can keep a long-lived request open, so networkidle is not
  // a reliable signal that the read-only UI has finished rendering.
  await page.waitForLoadState('domcontentloaded')
  await page.locator('.lumo-workbench[role="dialog"]').waitFor({ state: 'visible' })
  await page.waitForFunction(() => !document.querySelector('.lumo-workbench [aria-busy="true"]'))
  await page.evaluate(async () => {
    await document.fonts.ready
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  })
}

/** Fixture gaps must fail acceptance even when a panel catches its read error. */
export function assertFixtureHealth(report, notices = []) {
  if (report.environment !== 'isolated-source-fixture') return
  assert.deepEqual(report.fixtureReadFailures ?? [], [], 'The source fixture is missing an API response')
  assert.deepEqual(notices, [], 'The source fixture rendered an unexpected alert')
}

async function recordPage(page, options, report, name) {
  report.currentCheck = name
  await settle(page)
  const geometry = await checkGeometry(page)
  await page.screenshot({ path: join(options.output, `${name}.png`) })
  const notices = await workbench(page).getByRole('alert').allTextContents()
  assertFixtureHealth(report, notices)
  report.checks.push({ name, status: 'passed', geometry, notices })
}

async function checkDiffReview(page, options, report, viewport) {
  if (report.environment !== 'isolated-source-fixture' || report.checks.some(check => check.name === `${viewport}-diff-review`)) return
  const panel = page.getByRole('region', { name: '代码变更审阅', exact: true })
  if (!await panel.count()) return
  report.currentCheck = viewport + '-diff-review'
  const session = panel.getByRole('textbox', { name: '变更审阅会话 ID', exact: true })
  const load = panel.getByRole('button', { name: '读取变更', exact: true })
  await session.fill('ui-fixture-diff')
  await load.click()
  const table = panel.getByRole('table', { name: 'src/quality-gate.ts 代码变更', exact: true })
  await table.waitFor({ state: 'visible' })
  assert.equal(await table.locator('tr.lumo-diff-removed code').textContent(), '−export const gate = "pending";')
  assert.equal(await table.locator('tr.lumo-diff-added code').textContent(), '+export const gate = "passed";')
  for (const kind of ['added', 'removed']) {
    assert.equal(await table.locator('tr.lumo-diff-' + kind).getAttribute('title'), 'Agent fixture-agent · fixture-model · ui-fixture-diff', viewport + ' attribution on ' + kind + ' line')
  }
  assert.match(await panel.locator('summary').textContent(), /fixture-agent · fixture-provider\/fixture-model/u)
  await panel.scrollIntoViewIfNeeded()
  await recordPage(page, options, report, `${viewport}-diff-review`)
  report.currentCheck = viewport + '-diff-review-empty'
  await session.fill('ui-fixture-empty')
  assert.equal(await panel.getByRole('table').count(), 0, 'Changing session retained stale diff records')
  await load.click()
  await panel.getByRole('status').filter({ hasText: '此会话暂无工具级编辑记录' }).waitFor()
  assert.equal(await panel.getByRole('table').count(), 0, 'Empty session displayed diff records')
  await recordPage(page, options, report, `${viewport}-diff-review-empty`)
}

async function checkManagement(page, options, report, viewport) {
  const mobile = page.locator('select.lumo-management-mobile')
  // The select remains hidden on desktop. Wait for the capability read to
  // populate it before taking a snapshot of the available management areas.
  await mobile.locator('option:not([value=""])').first().waitFor({ state: 'attached' })
  const optionsList = await mobile.locator('option').evaluateAll(items => items.filter(item => item.value).map(item => ({ id: item.value, label: item.textContent })))
  assert(optionsList.length, 'Management directory did not load')
  const header = page.locator('.lumo-management-header')
  if (report.environment === 'isolated-source-fixture') {
    await header.getByRole('heading', { name: '管理工作台', exact: true }).waitFor()
    assert.equal((await header.innerText()).match(/管理工作台/gu)?.length, 1, 'Repeated management title')
  }
  for (const entry of optionsList) {
    report.currentCheck = viewport + '-management-' + entry.id
    if (await mobile.isVisible()) await mobile.selectOption(entry.id)
    else await page.getByRole('navigation', { name: '管理分类', exact: true }).getByRole('button', { name: entry.label, exact: true }).click()
    await page.getByRole('region', { name: entry.label, exact: true }).and(page.locator('.lumo-management-content')).waitFor({ state: 'visible' })
    if (report.environment === 'isolated-source-fixture') {
      assert.ok((await header.locator('.lumo-management-heading p').innerText()).endsWith(' · ' + entry.label), 'Wrong management section for ' + entry.id)
    }
    await recordPage(page, options, report, `${viewport}-management-${entry.id}`)
    await checkDiffReview(page, options, report, viewport)
  }
}

async function checkExpertSkills(page, options, report, viewport) {
  const skills = page.getByRole('tab', { name: '技能', exact: true })
  await page.getByRole('tab', { name: '专家', exact: true }).focus()
  await page.keyboard.press('ArrowRight')
  await skills.and(page.locator('[aria-selected="true"]:focus')).waitFor({ state: 'visible' })
  await recordPage(page, options, report, `${viewport}-skillhub-skills`)
  await page.keyboard.press('Home')
  const create = page.getByRole('button', { name: '＋ 新建专家', exact: true })
  await page.getByRole('tab', { name: '专家', exact: true }).and(page.locator('[aria-selected="true"]')).waitFor()
  await create.waitFor()
  if (await create.isEnabled()) {
    await create.click()
    await page.getByRole('textbox', { name: '专家名称', exact: true }).fill('超长专家定义与技能引用布局验收'.repeat(5))
    await page.getByRole('textbox', { name: '职责说明', exact: true }).fill('定义目标、职责、方法、边界与交付标准。'.repeat(20))
    await recordPage(page, options, report, `${viewport}-skillhub-create`)
    await page.getByRole('button', { name: '关闭新建专家', exact: true }).click()
  }
}

async function checkAgentPages(page, options, report, viewport) {
  const sidebar = page.locator('.lumo-chat-sidebar')
  const navigation = sidebar.getByRole('navigation', { name: 'Agent 工作台', exact: true })
  const reveal = async () => {
    if (!await sidebar.isVisible()) await page.getByRole('button', { name: '会话记录', exact: true }).click()
  }
  for (const [id, label] of [['contacts', 'Agent 通讯录'], ['tools', '开发工具与模型'], ['sessions', '独立会话'], ['groups', '会话与群组']]) {
    await reveal()
    await navigation.getByRole('button', { name: label, exact: true }).click()
    await recordPage(page, options, report, `${viewport}-agents-${id}`)
  }
  await reveal()
  await sidebar.getByRole('button', { name: '新建对话', exact: true }).click()
  await sidebar.getByRole('button', { name: 'Bot / Agent 协作群组', exact: true }).click()
  await page.getByRole('textbox', { name: '团队名称', exact: true }).waitFor()
  await recordPage(page, options, report, `${viewport}-agents-create-group`)
}

export async function runUIAcceptance(options, { chromium } = {}) {
  // A new directory prevents old PASS reports or screenshots from surviving a failed run.
  await mkdir(options.output, { recursive: false })
  const report = { schema: 'lumo-ui-acceptance/v1', startedAt: new Date().toISOString(), baseURL: options.baseURL, environment: 'deployment', headless: options.headless === true, checks: [], blockedRequests: [], pageErrors: [], fixtureReadFailures: [], status: 'failed', limitations: ['Read-only workbench flows; no writes, live model calls, native OS actions or PDF/Excel rendering are certified.'] }
  if (isolatedCapture(options)) report.environment = 'isolated-source-fixture'
  const recorder = fixtureRecorder(options, report)
  recorder.step('browser-start')
  let browser
  try {
    chromium ??= (await playwrightModule()).chromium
    browser = await chromium.launch({ headless: options.headless === true, ...(process.env.LUMO_CHROMIUM_EXECUTABLE ? { executablePath: process.env.LUMO_CHROMIUM_EXECUTABLE } : {}) })
    report.browser = { version: browser.version(), platform: process.platform, node: process.version }
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, storageState: options.storageState, serviceWorkers: 'block' })
    await context.route('**/*', async route => {
      const request = route.request()
      if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method()) || new URL(request.url()).origin !== new URL(options.baseURL).origin) {
        report.blockedRequests.push({ method: request.method(), path: new URL(request.url()).pathname })
        await route.abort('blockedbyclient'); return
      }
      await route.continue()
    })
    const page = await context.newPage()
    recorder.attach(page)
    recorder.step('overview')
    page.setDefaultTimeout(15000)
    // The first navigation parses the complete host + plugin fixture bundle.
    // Keep action and geometry assertions independent of that cold-start cost.
    page.setDefaultNavigationTimeout(45000)
    page.on('pageerror', error => report.pageErrors.push(error.message))
    page.on('response', response => {
      if (response.status() === 501 && response.headers()['x-lumo-acceptance-fixture']) {
        report.fixtureReadFailures.push({ method: response.request().method(), path: new URL(response.url()).pathname, status: response.status() })
      }
    })
    const runtimeResponse = await context.request.get(new URL('/lumo/api/overview', options.baseURL).href)
    assert(runtimeResponse.ok(), `Cannot determine deployment mode: HTTP ${runtimeResponse.status()}`)
    const runtime = await runtimeResponse.json()
    report.deployment = runtime.deployment.mode
    for (const viewport of acceptanceViewports) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height })
      for (const surface of acceptanceSurfaces(report.deployment)) {
        const name = viewport.name + '-' + surface
        await recorder.begin(name, viewport)
        const response = await page.goto(surfaceURL(options.baseURL, surface), { waitUntil: 'domcontentloaded' })
        if (options.sourceFixture) assert.equal(response?.headers()['x-lumo-acceptance-fixture'], 'source-workbench-read-only', 'Expected isolated workbench fixture')
        if (response?.headers()['x-lumo-acceptance-fixture']) report.environment = 'isolated-source-fixture'
        await workbench(page).waitFor({ state: 'visible' })
        await page.locator(`.lumo-workbench[data-lumo-view="${surface}"]`).waitFor()
        await recordPage(page, options, report, name)
        recorder.step(name + '-keyboard')
        await checkKeyboard(page)
        recorder.step(name + '-navigation')
        if (surface === 'operations') await checkDiffReview(page, options, report, viewport.name)
        if (surface === 'market') await checkManagement(page, options, report, viewport.name)
        if (surface === 'skillhub') await checkExpertSkills(page, options, report, viewport.name)
        if (surface === 'agents') await checkAgentPages(page, options, report, viewport.name)
      }
    }
    // Fail one known read locally, then let the refresh reach the selected host.
    await recorder.begin('knowledge-read-error-recovery', acceptanceViewports.at(-1))
    const faultPath = '/lumo/api/knowledge/sources'
    let injected = false
    const fault = async route => {
      if (new URL(route.request().url()).pathname !== faultPath || route.request().method() !== 'GET' || injected) return route.fallback()
      injected = true
      return route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"UI_ACCEPTANCE_TEMPORARY_READ_FAILURE"}' })
    }
    await page.route('**/*', fault)
    await page.goto(surfaceURL(options.baseURL, 'knowledge'), { waitUntil: 'domcontentloaded' })
    await settle(page)
    await workbench(page).getByRole('button', { name: '来源内容 按空间浏览和维护文档', exact: true }).click()
    await page.getByRole('alert').filter({ hasText: 'UI_ACCEPTANCE_TEMPORARY_READ_FAILURE' }).waitFor()
    assert(injected, 'Read fault was not exercised')
    await page.unroute('**/*', fault)
    const refresh = page.getByRole('button', { name: '刷新来源', exact: true })
    const [recovery] = await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === faultPath && response.request().method() === 'GET'),
      refresh.click(),
    ])
    assert(recovery.ok(), `Recovery read failed with HTTP ${recovery.status()}`)
    await page.getByRole('alert').filter({ hasText: 'UI_ACCEPTANCE_TEMPORARY_READ_FAILURE' }).waitFor({ state: 'hidden' })
    await page.screenshot({ path: join(options.output, 'read-error-recovered.png') })
    report.checks.push({ name: 'knowledge-read-error-recovery', status: 'passed', injectedStatus: 503, recoveredStatus: recovery.status() })
    recorder.step('opener-focus-restored')
    await page.keyboard.press('Escape')
    await workbench(page).waitFor({ state: 'hidden' })
    await page.evaluate(() => {
      const button = document.createElement('button')
      button.id = 'lumo-acceptance-opener'; button.textContent = 'Lumo acceptance opener'
      button.addEventListener('click', () => window.dispatchEvent(new CustomEvent('lumo:open-workbench', { detail: 'knowledge' })))
      document.body.appendChild(button)
    })
    await page.locator('#lumo-acceptance-opener').click()
    await workbench(page).waitFor({ state: 'visible' })
    await page.keyboard.press('Escape')
    await workbench(page).waitFor({ state: 'hidden' })
    await page.locator('#lumo-acceptance-opener:focus').waitFor()
    await page.locator('#lumo-acceptance-opener').evaluate(element => element.remove())
    report.checks.push({ name: 'opener-focus-restored', status: 'passed' })
    recorder.step('fixture-integrity')
    assert.deepEqual(report.pageErrors, [], 'Browser emitted unhandled errors')
    assert.deepEqual(report.blockedRequests, [], 'The read-only run attempted a write or off-origin request')
    assertFixtureHealth(report)
    if (report.environment === 'isolated-source-fixture') for (const viewport of acceptanceViewports) {
      assert(report.checks.some(check => check.name === `${viewport.name}-diff-review`), `${viewport.name}: Diff review entry was not reachable`)
    }
    await recorder.done()
    report.status = 'passed'
    return report
  } catch (error) { await recorder.fail(error); throw error }
  finally {
    await browser?.close().catch(error => console.warn(error.message))
    report.finishedAt = new Date().toISOString()
    await writeFile(join(options.output, 'report.json'), JSON.stringify(report, null, 2) + '\n')
    await summarizeAcceptance(report).catch(error => console.warn(error.message))
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { const report = await runUIAcceptance(parseAcceptanceOptions(process.argv.slice(2))); console.log(JSON.stringify(report, null, 2)) }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1 }
}
