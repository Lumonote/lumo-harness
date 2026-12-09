import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { startUIAcceptanceFixture } from './ui-acceptance-fixture.mjs'
import { completedGroup, runningGroup, groupFixtureResponse } from './fixtures/group-ui-acceptance-data.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const viewports = [{ name: 'desktop', width: 1440, height: 1000 }, { name: 'narrow-desktop', width: 900, height: 760 }, { name: 'mobile', width: 390, height: 844 }]
const conversation = page => page.getByRole('region', { name: '角色协同对话', exact: true })

export function startGroupUIFixture() { return startUIAcceptanceFixture({ mode: 'local', responseFor: groupFixtureResponse }) }

async function geometry(page) {
  return conversation(page).evaluate(root => {
    const bounds = element => { const box = element.getBoundingClientRect(); return { left: box.left, top: box.top, right: box.right, bottom: box.bottom, width: box.width, height: box.height } }
    const visible = element => { const style = getComputedStyle(element), box = element.getBoundingClientRect(); return style.display !== 'none' && style.visibility !== 'hidden' && box.width > 0 && box.height > 0 }
    const selectors = ['.lumo-chat-thread', '.lumo-role-log', '.lumo-chat-composer', '.lumo-chat-compose-actions', '.lumo-room-composer-controls', '.lumo-chat-dock-panel', '.lumo-chat-dock-content', '.lumo-dock-member-actions', '.lumo-room-member-order', '.lumo-room-delegation', '.lumo-room-tool-group', '.lumo-room-tool', '.lumo-role-reply > header']
    const elements = selectors.flatMap(selector => [...root.querySelectorAll(selector)].filter(visible).map(element => ({ selector, width: element.clientWidth, scroll: element.scrollWidth, bounds: bounds(element) })))
    const composer = root.querySelector('.lumo-chat-composer'), input = root.querySelector('[aria-label="协作消息输入"]'), send = root.querySelector('[aria-label="发送协作消息"], [aria-label="停止协作"]')
    const controls = [...root.querySelectorAll('.lumo-chat-compose-actions > *, .lumo-dock-member-actions > button')].filter(visible).map(element => ({ name: element.getAttribute('aria-label') || element.textContent.trim().slice(0, 32), box: bounds(element), parent: bounds(element.parentElement) }))
    const inputStyle = getComputedStyle(input)
    const icons = [...root.querySelectorAll('.lumo-chat-dock-rail button > svg, .lumo-chat-compose-actions button > svg')].filter(visible).map(icon => { const box = icon.getBBox(); return { name: icon.parentElement.getAttribute('aria-label'), bounds: bounds(icon), artwork: { width: box.width, height: box.height }, symbol: icon.querySelector('use')?.getAttribute('href'), symbolExists: !icon.querySelector('use') || !!document.getElementById(icon.querySelector('use').getAttribute('href').slice(1)), buttonPadding: getComputedStyle(icon.parentElement).padding } })
    return { viewport: { width: innerWidth, height: innerHeight }, page: { width: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth }, root: bounds(root), composer: bounds(composer), input: bounds(input), send: bounds(send), elements, controls, presentation: { inputBorder: inputStyle.borderTopWidth, inputResize: inputStyle.resize, icons } }
  })
}

function validateGeometry(value) {
  assert(value.page.scroll <= value.page.width + 1, `Page overflow: ${JSON.stringify(value.page)}`)
  for (const { selector, width, scroll } of value.elements) assert(scroll <= width + 2, `${selector} overflow: ${scroll} > ${width}`)
  for (const [name, box] of [['conversation', value.root], ['composer', value.composer], ['input', value.input], ['send/stop', value.send]]) {
    assert(box.width > 0 && box.height > 0 && box.left >= -1 && box.right <= value.viewport.width + 1 && box.top >= -1 && box.bottom <= value.viewport.height + 1, `${name} is outside viewport: ${JSON.stringify(box)}`)
  }
  for (const { name, box, parent } of value.controls) assert(box.left >= parent.left - 1 && box.right <= parent.right + 1, `Control ${name} escapes its row: ${JSON.stringify({ box, parent })}`)
  assert.equal(value.presentation.inputBorder, '0px', 'Composer textarea inherited a second border')
  assert.equal(value.presentation.inputResize, 'none', 'Composer textarea inherited a resize handle')
  for (const icon of value.presentation.icons) assert(icon.bounds.width >= 12 && icon.bounds.height >= 12 && icon.artwork.width > 0 && icon.artwork.height > 0 && icon.symbolExists, `Icon is shrunken or missing its sprite: ${JSON.stringify(icon)}`)
}

async function record(page, output, report, name) {
  const value = await geometry(page)
  await page.screenshot({ path: join(output, `${name}.png`) })
  validateGeometry(value)
  report.checks.push({ name, status: 'passed', geometry: value })
}

async function closePanel(page, label) {
  const panel = conversation(page).getByRole('complementary', { name: label, exact: true })
  await panel.getByRole('heading', { name: label, exact: true }).focus()
  await page.keyboard.press('Escape')
  await panel.waitFor({ state: 'hidden' })
  assert(await conversation(page).getByRole('button', { name: label, exact: true }).evaluate(element => element === document.activeElement), 'Escape must return focus to the panel button')
}

export async function runGroupUIAcceptance({ output, headless = true }, { chromium } = {}) {
  output = resolve(output)
  await mkdir(output, { recursive: false })
  if (!chromium) {
    const require = createRequire(resolve(here, '../package.json'))
    const module = process.env.LUMO_PLAYWRIGHT_MODULE || require.resolve('playwright')
    chromium = (await import(pathToFileURL(resolve(module)).href)).chromium
  }
  const report = { schema: 'lumo-group-ui-acceptance/v1', environment: 'isolated-source-fixture', startedAt: new Date().toISOString(), status: 'failed', checks: [], pageErrors: [], fixtureReadFailures: [], blockedRequests: [], limitations: ['Actual group components and styles with deterministic API data; no model execution, writes, live services or native desktop behavior are certified.'] }
  let fixture, browser, page
  try {
    fixture = await startGroupUIFixture()
    browser = await chromium.launch({ headless, ...(process.env.LUMO_CHROMIUM_EXECUTABLE ? { executablePath: process.env.LUMO_CHROMIUM_EXECUTABLE } : {}) })
    const context = await browser.newContext({ serviceWorkers: 'block' })
    await context.route('**/*', async route => {
      const request = route.request(), url = new URL(request.url())
      if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method()) || url.origin !== new URL(fixture.baseURL).origin) {
        report.blockedRequests.push({ method: request.method(), path: url.pathname }); await route.abort('blockedbyclient'); return
      }
      await route.continue()
    })
    page = await context.newPage()
    page.setDefaultTimeout(15000)
    page.on('pageerror', error => report.pageErrors.push(error.message))
    page.on('response', response => { if (response.status() >= 400 && response.headers()['x-lumo-acceptance-fixture']) report.fixtureReadFailures.push({ path: new URL(response.url()).pathname, status: response.status() }) })
    for (const viewport of viewports) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height })
      await page.goto(new URL('?lumo=agents', fixture.baseURL).href, { waitUntil: 'domcontentloaded' })
      await conversation(page).getByRole('heading', { name: completedGroup.name, exact: true }).waitFor()
      await record(page, output, report, `${viewport.name}-group`)
      const delegation = conversation(page).locator('.lumo-room-delegation').first(), tools = conversation(page).locator('.lumo-room-tool-group').first()
      assert.equal(await delegation.getAttribute('open'), null, 'Completed delegation should start collapsed')
      assert.equal(await tools.getAttribute('open'), null, 'Long completed tool groups should start collapsed')
      await delegation.locator(':scope > summary').click()
      await record(page, output, report, `${viewport.name}-delegation-expanded`)
      await delegation.locator(':scope > summary').click()
      await tools.locator(':scope > summary').click()
      await record(page, output, report, `${viewport.name}-tools-expanded`)
      await tools.locator(':scope > summary').click()
      await conversation(page).getByRole('textbox', { name: '协作消息输入', exact: true }).fill('仅填写草稿以验证输入区域；不发送。')
      assert(await conversation(page).getByRole('button', { name: '发送协作消息', exact: true }).isEnabled())
      await conversation(page).getByRole('combobox', { name: '对话方式', exact: true }).selectOption('relay')
      await record(page, output, report, `${viewport.name}-relay-composer`)
      await conversation(page).getByRole('combobox', { name: '对话方式', exact: true }).selectOption('direct')
      await conversation(page).getByRole('combobox', { name: '发送给角色', exact: true }).selectOption('engineer')
      for (const label of ['群组成员', '群组设置']) {
        await conversation(page).getByRole('button', { name: label, exact: true }).click()
        await conversation(page).getByRole('complementary', { name: label, exact: true }).waitFor()
        await record(page, output, report, `${viewport.name}-${label === '群组成员' ? 'members' : 'settings'}`)
        await closePanel(page, label)
      }
      const sidebar = page.locator('.lumo-chat-sidebar')
      if (!await sidebar.isVisible()) await page.getByRole('button', { name: '会话记录', exact: true }).click()
      await sidebar.getByRole('button', { name: `打开群组 ${runningGroup.name}`, exact: true }).first().click()
      await conversation(page).getByRole('heading', { name: runningGroup.name, exact: true }).waitFor()
      await conversation(page).getByRole('button', { name: '停止协作', exact: true }).waitFor()
      assert.equal(await conversation(page).getByRole('button', { name: '发送协作消息', exact: true }).count(), 0)
      assert(await conversation(page).getByRole('button', { name: '停止协作', exact: true }).isEnabled())
      assert.equal(await conversation(page).locator('.lumo-room-tool-group').first().getAttribute('open'), '', 'Active tool calls must remain expanded even with many completed calls')
      await record(page, output, report, `${viewport.name}-running`)
      // Each viewport starts from the idle fixture with its own fresh UI drafts.
      await page.evaluate(() => localStorage.clear())
    }
    assert.deepEqual(report.pageErrors, [], 'Browser page errors')
    assert.deepEqual(report.fixtureReadFailures, [], 'Unimplemented fixture reads')
    assert.deepEqual(report.blockedRequests, [], 'Unexpected writes or external requests')
    report.status = 'passed'
  } catch (error) {
    report.error = error instanceof Error ? error.message : String(error)
    if (page) await page.screenshot({ path: join(output, 'failure.png') }).catch(() => {})
    throw error
  } finally {
    report.finishedAt = new Date().toISOString()
    await writeFile(join(output, 'group-ui-acceptance.json'), JSON.stringify(report, null, 2) + '\n')
    await browser?.close()
    await fixture?.close()
  }
  return report
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2)
    if (args.length === 1 && args[0] === '--serve') {
      const fixture = await startGroupUIFixture(); console.log(fixture.baseURL + '?lumo=agents')
      for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => { await fixture.close(); process.exit(0) })
    } else {
      if (args[0] !== '--output' || !args[1] || args.slice(2).some(arg => arg !== '--headed')) throw Error('Usage: node tools/group-ui-acceptance.mjs --output <new directory> [--headed], or --serve')
      const report = await runGroupUIAcceptance({ output: args[1], headless: !args.includes('--headed') })
      console.log(JSON.stringify({ status: report.status, checks: report.checks.length, output: resolve(args[1]) }, null, 2))
    }
  } catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1 }
}
