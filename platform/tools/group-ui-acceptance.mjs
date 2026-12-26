import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { startUIAcceptanceFixture } from './ui-acceptance-fixture.mjs'
import { completedGroup, runningGroup, groupFixtureResponse } from './fixtures/group-ui-acceptance-data.mjs'
import { checkControlRows } from './control-geometry.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const viewports = [{ name: 'desktop', width: 1440, height: 1000 }, { name: 'narrow-desktop', width: 900, height: 760 }, { name: 'tablet', width: 600, height: 900 }, { name: 'mobile', width: 390, height: 844 }]
const conversation = page => page.getByRole('region', { name: '角色协同对话', exact: true })
const draft = '仅填写草稿以验证输入区域；不发送。'

export function startGroupUIFixture() { return startUIAcceptanceFixture({ mode: 'local', responseFor: groupFixtureResponse }) }

async function geometry(page) {
  return conversation(page).evaluate(root => {
    const bounds = element => { const box = element.getBoundingClientRect(); return { left: box.left, top: box.top, right: box.right, bottom: box.bottom, width: box.width, height: box.height } }
    const visible = element => { const style = getComputedStyle(element), box = element.getBoundingClientRect(); return style.display !== 'none' && style.visibility !== 'hidden' && box.width > 0 && box.height > 0 }
    const selectors = ['.lumo-chat-thread', '.lumo-role-log', '.lumo-chat-composer', '.lumo-chat-compose-actions', '.lumo-room-composer-controls', '.lumo-chat-dock-panel', '.lumo-chat-dock-content', '.lumo-dock-member-actions', '.lumo-room-member-order', '.lumo-room-delegation', '.lumo-room-tool-group', '.lumo-room-tool', '.lumo-role-reply > header',
      '.lumo-room-views', '.lumo-room-insights', '.lumo-trace-controls', '.lumo-trace-entry', '.lumo-trace-more[open]', '.lumo-member-usage']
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
  const controls = await checkControlRows(conversation(page), name)
  if (name.endsWith('-trajectory')) assert(controls >= 3, `${name}: missing trajectory controls`)
  report.checks.push({ name, status: 'passed', controls, geometry: value })
}

async function closePanel(page, label) {
  const panel = conversation(page).getByRole('complementary', { name: label, exact: true })
  await panel.getByRole('heading', { name: label, exact: true }).focus()
  await page.keyboard.press('Escape')
  await panel.waitFor({ state: 'hidden' })
  assert(await conversation(page).getByRole('button', { name: label, exact: true }).evaluate(element => element === document.activeElement), 'Escape must return focus to the panel button')
}

async function checkRoomInsights(page, output, report, viewport) {
  const room = conversation(page), button = name => room.getByRole('button', { name, exact: true })
  const shot = name => record(page, output, report, `${viewport.name}-${name}`)
  const openRounds = room.locator('.lumo-trace-list > details[open]')
  await button('轨迹').click()
  await button('收起所有轮次').waitFor()
  await shot('trajectory')
  await button('收起所有轮次').click()
  assert.equal(await openRounds.count(), 0)
  await button('展开所有轮次').click()
  assert.equal(await openRounds.count(), completedGroup.turns.length)
  await button('收起所有轮次').click()
  await room.getByLabel('筛选轨迹成员').selectOption('engineer')
  await room.getByLabel('搜索轨迹').fill('48 passed')
  const row = room.locator('.lumo-trace-list button')
  await row.waitFor()
  assert.equal(await row.count(), 1, 'Search should reveal only the selected member’s matching tool')
  await room.locator('.lumo-trace-more > summary').click()
  await room.locator('.lumo-trace-more[open] p').filter({ hasText: '48 passed · 0 failed' }).waitFor()
  await shot('trajectory-detail')
  await row.click()
  const tool = room.locator('.lumo-room-tool:focus')
  await tool.waitFor()
  assert.equal(await tool.getAttribute('data-activity-id'), JSON.stringify(['completed-round', 'engineer', 'engineer-test']))
  const gap = await tool.evaluate(el => el.getBoundingClientRect().top - el.closest('.lumo-role-log').getBoundingClientRect().top)
  assert(gap >= 4, `Jump target focus outline is clipped: ${gap}px`)
  await shot('trajectory-jump')

  await button('上下文').click()
  const context = room.getByRole('region', { name: '群组上下文', exact: true })
  await context.waitFor()
  assert.deepEqual(await context.locator('.lumo-member-usage meter').evaluateAll(meters => meters.map(m => m.getAttribute('aria-label'))),
    completedGroup.roles.slice(0, 2).map((role, i) => `${role.name}上下文已用 ${(i + 1) * 25}%`))
  assert.equal(await context.getByText('未上报', { exact: true }).count(), 2)
  await shot('context-usage')
  await context.getByText('本轮没有已完成的公开答复。', { exact: true }).waitFor()
  await context.getByText(draft, { exact: true }).scrollIntoViewIfNeeded()
  await shot('context-history')
  await button('对话').click()
  assert.equal(await room.getByLabel('协作消息输入').inputValue(), draft)
  assert.equal(await room.getByLabel('发送给角色').inputValue(), 'engineer')
}

async function openSidebar(page) {
  const sidebar = page.locator('.lumo-chat-sidebar')
  if (!await sidebar.isVisible()) await page.getByRole('button', { name: '会话记录', exact: true }).click()
  return sidebar
}

async function checkDirectories(page, output, report, viewport) {
  const open = async name => (await openSidebar(page)).getByRole('button', { name, exact: true }).click()
  const capture = async (section, suffix) => {
    const name = `${viewport.name}-${suffix}`
    const geometry = await section.evaluate(root => [document.documentElement, root.closest('main'), root, ...root.querySelectorAll('.lumo-group-entry,.lumo-directory-member')]
      .map(el => ({ width: el.clientWidth, scroll: el.scrollWidth })))
    await page.screenshot({ path: join(output, `${name}.png`) })
    const controls = await checkControlRows(section, name)
    assert(controls > 0, `${name}: no visible controls`)
    for (const { width, scroll } of geometry) assert(width > 0 && scroll <= width + 2, `${name} overflow: ${scroll} > ${width}`)
    report.checks.push({ name, status: 'passed', controls, geometry })
  }
  await open('会话与群组')
  const groups = page.getByRole('region', { name: '群组列表', exact: true })
  await groups.getByRole('button', { name: `切换到${completedGroup.name}`, exact: true }).waitFor()
  await groups.getByRole('button', { name: `切换到${runningGroup.name}`, exact: true }).waitFor()
  await capture(groups, 'groups')
  await groups.getByLabel('搜索群组').fill(completedGroup.name)
  assert.equal(await groups.locator('.lumo-group-entry').count(), 1)
  await groups.locator('.lumo-group-entry').click()
  assert.equal(await conversation(page).getByLabel('协作消息输入').inputValue(), draft)

  await open('Agent 通讯录')
  const contacts = page.getByRole('region', { name: 'Agent 通讯录', exact: true })
  const members = contacts.getByRole('region', { name: '当前群组成员', exact: true })
  await members.locator('.lumo-directory-member button:enabled').first().waitFor()
  const saved = contacts.getByRole('region', { name: '已保存的 Agent', exact: true })
  await saved.getByRole('heading', { name: '已保存的 Agent 0 位', exact: true }).waitFor()
  assert.deepEqual(await members.locator('.lumo-directory-member strong').allTextContents(), completedGroup.roles.map(role => role.name))
  await capture(contacts, 'contacts')
  const engineer = completedGroup.roles.find(role => role.id === 'engineer')
  await contacts.getByLabel('搜索 Agent').fill(engineer.name)
  await members.getByRole('button', { name: '另存为 Agent', exact: true }).click()
  assert.equal(await contacts.getByLabel('Agent 名称').inputValue(), engineer.name)
  assert.equal(await contacts.getByLabel('Agent 保存范围').inputValue(), 'personal')
  await capture(contacts, 'agent-editor')
  await contacts.getByRole('button', { name: '取消编辑', exact: true }).click()
  await page.locator('.lumo-chat-main').getByRole('button', { name: '返回对话', exact: true }).click()
  assert.equal(await conversation(page).getByLabel('发送给角色').inputValue(), 'engineer')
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
      await page.goto(new URL('?lumo=agents', fixture.baseURL).href, { waitUntil: 'domcontentloaded', timeout: 45000 })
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
      await conversation(page).getByRole('textbox', { name: '协作消息输入', exact: true }).fill(draft)
      assert(await conversation(page).getByRole('button', { name: '发送协作消息', exact: true }).isEnabled())
      await conversation(page).getByRole('combobox', { name: '对话方式', exact: true }).selectOption('relay')
      await record(page, output, report, `${viewport.name}-relay-composer`)
      await conversation(page).getByRole('combobox', { name: '对话方式', exact: true }).selectOption('direct')
      await conversation(page).getByRole('combobox', { name: '发送给角色', exact: true }).selectOption('engineer')
      await checkRoomInsights(page, output, report, viewport)
      for (const label of ['群组成员', '群组设置']) {
        await conversation(page).getByRole('button', { name: label, exact: true }).click()
        await conversation(page).getByRole('complementary', { name: label, exact: true }).waitFor()
        await record(page, output, report, `${viewport.name}-${label === '群组成员' ? 'members' : 'settings'}`)
        if (label === '群组设置') {
          const picker = conversation(page).locator('.lumo-dock-settings .lumo-agent-project-picker')
          const project = picker.getByRole('combobox')
          const original = await project.inputValue()
          await picker.getByRole('button', { name: '编辑项目路径', exact: true }).click()
          const path = picker.getByRole('textbox')
          await path.fill('/workspace/' + '设计协作回归-'.repeat(24))
          await record(page, output, report, `${viewport.name}-long-path`)
          await path.press('Escape')
          assert.equal(await project.inputValue(), original)
        }
        await closePanel(page, label)
      }
      await checkDirectories(page, output, report, viewport)
      const sidebar = await openSidebar(page)
      await sidebar.getByRole('button', { name: `打开群组 ${runningGroup.name}`, exact: true }).first().click()
      await conversation(page).getByRole('heading', { name: runningGroup.name, exact: true }).waitFor()
      await conversation(page).getByRole('button', { name: '停止协作', exact: true }).waitFor()
      assert.equal(await conversation(page).getByRole('button', { name: '发送协作消息', exact: true }).count(), 0)
      assert(await conversation(page).getByRole('button', { name: '停止协作', exact: true }).isEnabled())
      const toolGroups = conversation(page).locator('.lumo-room-tool-group')
      const active = toolGroups.filter({ has: page.locator('.lumo-room-tool[data-status="in_progress"]') })
      const summary = active.locator(':scope > summary')
      assert.equal(await active.getAttribute('open'), null, 'Running calls should start with a compact progress summary')
      await summary.getByText('1 执行中', { exact: true }).waitFor()
      await summary.getByText('4 已完成', { exact: true }).waitFor()
      await summary.click()
      await active.locator('.lumo-room-tool[data-status="in_progress"]').waitFor()
      assert.equal(await active.locator('.lumo-room-tool').count(), 5)
      assert.equal(await toolGroups.filter({ has: page.locator('.lumo-room-tool[data-status="failed"]') }).getAttribute('open'), '', 'Failed calls must remain expanded')
      await record(page, output, report, `${viewport.name}-running`)
      await conversation(page).getByRole('button', { name: '上下文', exact: true }).click()
      const shared = conversation(page).getByRole('region', { name: '本轮共享内容', exact: true })
      await shared.getByText(runningGroup.turns[0].text, { exact: true }).waitFor()
      const sharedText = await shared.textContent()
      for (const step of runningGroup.turns[0].steps) if (step.text) assert.equal(sharedText.includes(step.text), step.state === 'completed', 'Only completed answers belong in shared context')
      assert.equal(await conversation(page).locator('.lumo-member-usage meter').count(), 0, 'Usage carried over from another group')
      await shared.scrollIntoViewIfNeeded()
      await record(page, output, report, `${viewport.name}-running-context`)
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
