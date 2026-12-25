import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { checkControlRows } from './control-geometry.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)

// Recovery changes only in-memory fixture data. No HTTP server, account or network.
export async function buildProjectPreview(output) {
  await mkdir(output, { recursive: false })
  const esbuild = join(root, 'node_modules/.bin/esbuild')
  const primitives = resolve(root, '../deepseek-harness/packages/client/ui-primitives/src')
  const entry = existsSync(join(primitives, 'client/index.ts')) ? 'client/index.ts' : 'index.ts'
  execFileSync(existsSync(esbuild) ? esbuild : require.resolve('esbuild/bin/esbuild'), [
    'dsh-plugins/lumo-ui/__tests__/fixtures/project-ui-entry.tsx', '--bundle', '--jsx=automatic', '--minify',
    '--external:/branding/*', '--loader:.woff=empty', '--loader:.woff2=empty', '--loader:.ttf=empty',
    '--define:process.env.NODE_ENV="production"', `--alias:@deepseek-ai/dsh-client-ui-primitives=${join(primitives, entry)}`,
    `--outfile=${join(output, 'project.js')}`,
  ], { cwd: root, stdio: 'inherit' })
  const css = await readFile(join(output, 'project.css'), 'utf8')
  const js = await readFile(join(output, 'project.js'), 'utf8')
  const host = await Promise.all(['base','design-platform','gradient-shadow-text'].map(name =>
    readFile(resolve(root, `../deepseek-harness/packages/client/ui-theme/src/styles/${name}.css`),'utf8')))
  for (const [page,title] of [['project','项目工作台'],['group','新建群组']]) {
    await writeFile(join(output,`${page}.html`), `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>${title} · 离线验收</title><style>${host.join('\n')}\n${css}
body[data-preview]{margin:0;display:grid;grid-template: auto minmax(0,1fr) / minmax(0,1fr);height:100dvh;font:14px var(--dsw-font-family);color:var(--lumo-ink);background:var(--lumo-bg)}
body[data-ds-dark-theme]{color-scheme:dark}#root{position:relative;height:100%;min-height:0;min-width:0;width:min(1200px,100%);margin-inline:auto;overflow:auto}#root *{box-sizing:border-box}
#root>.lumo-chat-main{height:100%}#preview{display:flex;align-items:center;gap:16px;padding:8px 16px;border-bottom:1px solid var(--lumo-line);font-size:13px}
#preview a{color:inherit;text-decoration:none}#preview a[aria-current]{font-weight:600;text-decoration:underline;text-underline-offset:5px}#preview small{margin-left:auto;color:var(--lumo-muted)}#preview button{min-height:var(--lumo-control-size);border-radius:var(--lumo-control-radius)}#preview button[aria-pressed=true]{background:var(--lumo-panel-raised)}
@media(max-width:400px){#preview{gap:10px;padding:6px 10px}#preview button{padding-inline:10px}}
</style><body class="lumo-native-agent-panel" data-preview="${page}"><nav id="preview" aria-label="离线预览">
<a href="project.html"${page==='project'?' aria-current="page"':''}>项目工作台</a><a href="group.html"${page==='group'?' aria-current="page"':''}>新建群组</a><small>离线演练</small><button class="lumo-button" id="theme" aria-pressed="false">深色</button>
</nav><div id="root"></div><script>${js.replaceAll('</script', '<\\/script')}</script></body></html>`)
  }
  return join(output,'project.html')
}

// A computed border color may be translucent over a gradient. Sample the
// composited edge and adjacent fill from the same CSS-pixel screenshot.
async function workbenchEdges(page, png, checks) {
  return page.evaluate(async ({ image, checks }) => {
    const img = new Image()
    img.src = image
    await img.decode()
    const canvas = document.createElement('canvas')
    canvas.width = img.width
    canvas.height = img.height
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    ctx.drawImage(img, 0, 0)
    const luminance = (x, y) => {
      const [r, g, b] = Array.from(ctx.getImageData(x, y, 1, 1).data, byte => {
        const v = byte / 255
        return v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4
      })
      return .2126 * r + .7152 * g + .0722 * b
    }
    const faults = [], fills = []
    for (const [selector, minimum] of checks) {
      const elements = document.querySelectorAll(selector)
      if (!elements.length) faults.push(`missing ${selector}`)
      elements.forEach((element, i) => {
        const name = `${selector}[${i}]`, css = getComputedStyle(element)
        const border = parseFloat(css.borderBottomWidth)
        if (!border || ['none', 'hidden'].includes(css.borderBottomStyle)) return faults.push(`${name} has no border`)
        const bounds = element.getBoundingClientRect(), y = Math.round(bounds.bottom) - 1
        if (!element.contains(document.elementFromPoint(bounds.left + bounds.width / 2, y - 2))) return faults.push(`${name} edge not visible`)
        // The median ignores a stray icon, resize grip or antialiased glyph.
        const ratios = [.3, .5, .7].map(fraction => {
          const x = Math.round(bounds.left + bounds.width * fraction)
          const line = luminance(x, y), fill = luminance(x, y - Math.ceil(border) - 2)
          fills.push(fill)
          return (Math.max(line, fill) + .05) / (Math.min(line, fill) + .05)
        }).sort((a, b) => a - b)
        if (ratios[1] < minimum) faults.push(`${name} contrast ${ratios[1].toFixed(2)} < ${minimum}`)
      })
    }
    return { faults, fill: fills.reduce((a, b) => a + b, 0) / fills.length }
  }, { image: `data:image/png;base64,${png.toString('base64')}`, checks })
}

export async function runProjectUI(path, { dependenciesOnly = false } = {}) {
  const { chromium } = require(process.env.LUMO_PLAYWRIGHT_MODULE || 'playwright')
  const browser = await chromium.launch({ headless: true, executablePath: process.env.LUMO_CHROMIUM_EXECUTABLE })
  const errors = [], results = [], viewports = []
  try {
    for (const width of [1440, 900, 600, 390]) {
      // The manager checks navigator.onLine before reading even local fixture
      // responses. Block network traffic without simulating a lost connection.
      const page = await browser.newPage({ viewport: { width, height: 920 }, reducedMotion: 'reduce' })
      await page.route(/^https?:/u, route => route.abort())
      page.setDefaultTimeout(10000)
      page.on('pageerror', e => errors.push(String(e)))
      const button = name => page.getByRole('button', { name, exact: typeof name === 'string' })
      const viewport = { width, screenshots: 0 }
      viewports.push(viewport)
      const shot = async name => {
        const measured = await page.evaluate(() => ({ innerWidth, innerHeight, devicePixelRatio }))
        assert.equal(measured.innerWidth, width, `unexpected CSS width for ${name}`)
        assert.equal(measured.innerHeight, 920, `unexpected CSS height for ${name}`)
        Object.assign(viewport, measured)
        await page.locator('.lumo-sheet').evaluateAll(els => els.forEach(el => el.getAnimations().forEach(a => a.finish())))
        const overflow = await page.locator('.lumo-sheet,.pm-work,.pm-wide,.pm-dependencies,.pm-board,.pm-kpis,.pm-actions,.pm-entry,.pm-gantt,.pm-tabs,.pm-editor,.pm-trajectory,.pm-portfolio,.pm-fields,.lumo-cluster-form,.lumo-form-actions,.pm-report-stat,.pm-recovery-list,.pm-evidence').evaluateAll(elements =>
          elements.filter(el => el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 2).map(el => [el.className, el.clientWidth, el.scrollWidth]))
        const png = await page.screenshot({ path: join(dirname(path), `${width}-${name}.png`), scale: 'css', animations: 'disabled' })
        assert.equal(png.readUInt32BE(16), measured.innerWidth, `unexpected screenshot width for ${name}`)
        assert.equal(png.readUInt32BE(20), measured.innerHeight, `unexpected screenshot height for ${name}`)
        const count = await checkControlRows(page.locator('body'), `${width}-${name}`)
        if (['revision','settings','manager-settings','budget'].includes(name)) assert(count >= 4, `missing controls: ${name}`)
        assert.deepEqual(overflow, [], `${width} ${name}: ${JSON.stringify(overflow)}`)
        results.push(`${width}-${name}`)
        viewport.screenshots++
        return png
      }
      const edgeFaults = []
      const themedShot = async (name, focus, checks) => {
        const fills = []
        for (const variant of [name, `${name}-dark`]) {
          await page.mouse.move(2, 2)
          await page.locator(focus).evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }))
          const { faults, fill } = await workbenchEdges(page, await shot(variant), checks)
          edgeFaults.push(...faults.map(message => `${variant}: ${message}`))
          fills.push(fill)
          await button('深色').click()
        }
        if (fills[1] >= fills[0]) edgeFaults.push(`${name} background did not darken`)
      }
      const verifyDependencies = async () => {
        await button('关闭项目详情').click()
        await page.getByText('项目组合与资源占用', { exact: true }).click()
        await button('全部活跃项目').click()
        await page.getByText(/高优先级任务等待中/u).waitFor()
        const toggle = page.getByText('跨项目依赖推演', { exact:true })
        await toggle.click()
        const before = page.getByLabel('跨项目前置任务', { exact:true })
        const after = page.getByLabel('跨项目下游任务', { exact:true })
        await before.selectOption(JSON.stringify(['mobile','plan-mobile','A']))
        await after.selectOption(JSON.stringify(['payments','plan-payments','A']))
        await button('添加模拟依赖').click()
        await page.getByLabel('额外延误天数').fill('2')
        await page.getByText('预计推迟 · 2 个项目（含来源）', { exact:true }).waitFor()
        await after.selectOption(JSON.stringify(['mobile','plan-mobile','A']))
        await button('添加模拟依赖').click()
        await page.getByText(/这条依赖会形成循环/u).waitFor()
        await page.locator('.pm-whatif').scrollIntoViewIfNeeded()
        await shot('cross-project')
        if (dependenciesOnly) {
          await button(/支付接入 · A · 支付结果页.*推迟 2 天/u).click()
          await page.getByText('核对交易结果与回执状态').waitFor()
        } else await toggle.click()
      }
      await page.goto(pathToFileURL(path).href)
      if (dependenciesOnly) { await verifyDependencies(); await page.close(); continue }
      await button('线程核查').click()
      await page.getByText('回合已结束，命令回执待补齐', { exact: true }).waitFor()
      await shot('thread-receipt')
      await button('核对回执').click()
      await page.getByText('已核对现有回合，未重新执行任务。', { exact: true }).waitFor()
      await page.getByText('本页没有需核查的可见命令。', { exact: true }).waitFor()
      assert.equal(await button('核对回执').count(), 0)
      await button('线程核查').click()
      await button('使用示例计划').click()
      assert.equal(await page.locator('.pm-editor > label > textarea').first().inputValue(), '示例项目 · 发布复盘')
      assert.equal(await page.locator('.pm-editor > details').count(), 4)
      await shot('sample-plan')
      await button('取消编辑').click()
      await button('巡检与报告').click()
      await page.getByText('已升级 · 更新超时').waitFor()
      await page.getByLabel('只看已升级').check()
      await shot('manager')
      await page.getByLabel('报告日期').selectOption('weekly:2026-12-11')
      await page.getByText('近 7 天更新').waitFor()
      await page.getByText('推进受阻', { exact: true }).waitFor()
      await shot('weekly')
      await button('巡检与报告').click()
      await button(/预发布检查/u).click()
      await button('恢复').click()
      await button(/A · 冒烟测试.*节点失联.*1 项下游等待/u).click()
      await page.getByText(/旧节点可能仍在执行/u).waitFor()
      await button('改派其他执行者').click()
      await page.getByLabel('接手人', { exact: true }).selectOption('user:engineer')
      assert(await button('确认改派').isDisabled())
      await page.getByLabel('恢复原因').fill('已确认旧任务停止，交接测试')
      await page.getByLabel('本次避开节点 node-03').check()
      await themedShot('reassign', '.pm-recovery', [
        ['.pm-recovery', 1.35],
        ['.pm-recovery select', 3], ['.pm-recovery textarea', 3],
        ['.pm-recovery-actions button:not(.pm-primary)', 1.35],
      ])
      await button('确认改派').click()
      await page.getByText('已创建第 2 次运行 · user:engineer · smoke-2').waitFor()
      const queue = page.getByText('调度器已接收，等待可用节点 · 本次避开节点 node-03', { exact: true })
      await queue.waitFor()
      await page.getByText('任务审计 · 2').click()
      await page.getByText(/agent:qa → user:engineer · 避开 node-03 · 已确认旧任务停止，交接测试/u).waitFor()
      await shot('requeued')
      await button(/第 1 次 · node-03/u).click()
      await page.getByText('历史运行 · 不作为当前验收依据').waitFor()
      await page.getByText('smoke-1 · agent:qa · 节点失联', { exact: true }).waitFor()
      assert.equal(await queue.count(), 0)
      assert.equal(await button('改派其他执行者').count(), 0)
      await button('返回恢复').click()
      await page.getByText('等待调度 · 1').waitFor()
      await button(/A · 冒烟测试.*user:engineer.*本次避开节点 node-03.*1 项下游等待/u).waitFor()
      await button(/B · 发布报告.*等待 A/u).waitFor()
      await themedShot('recovery', '.pm-work .pm-tabs', [
        ['.pm-work > .pm-line:first-child .pm-actions > button:first-child', 1.35],
        ['.pm-kpis button[aria-pressed=false]', 1.35],
        ['.pm-recovery-list section', 1.15], ['.pm-recovery-list section > strong, .pm-recovery-list .pm-entry:not(:last-child)', 1.15],
      ])
      assert.deepEqual(edgeFaults, [], `${width} workbench edges: ${edgeFaults.join(', ')}`)
      await button('轨迹').click()
      await button(/改派执行者/u).waitFor()
      await button(/调度器已回收任务 · 执行失败/u).click()
      await page.getByText('历史运行 · 不作为当前验收依据').waitFor()
      assert.equal(await button('重试当前任务').count(), 0)
      await button('全部计划').click()
      await button(/搜索功能发布/u).click()
      await button('待我处理 2 项').click()
      await button(/A · 搜索接口/u).waitFor({ state: 'detached' })
      await button('全部 3 项').click()
      await button('看板').click()
      await shot('board')
      await button('全屏查看').click()
      await page.getByRole('dialog', { name: '任务看板' }).waitFor()
      await shot('full-board')
      await page.keyboard.press('Escape')
      await button('全屏查看').waitFor()
      await button(/B · 搜索页面/u).click()
      await page.getByText('页面测试通过').waitFor()
      await page.getByText('待独立审核 · reviewer').waitFor()
      await shot('evidence')
      await button(/第 1 次/u).click()
      await page.getByText('首次执行中断').waitFor()
      await button('返回看板').click()
      await button('轨迹').click()
      await page.getByText(/第 2 次运行 · agent:design/u).waitFor()
      await shot('timeline')
      await page.getByLabel('筛选轨迹类型').selectOption({ label: '进度' })
      await button(/进度阻塞 · 70%/u).click()
      await page.getByText('首次执行中断').waitFor()
      await page.getByText('历史运行 · 不作为当前验收依据').waitFor()
      await button('返回轨迹').click()
      assert.equal(await page.getByLabel('筛选轨迹类型').inputValue(), '进度')
      await button('加载更早动态').click()
      await page.getByLabel('筛选轨迹类型').selectOption({ label: '交付与评审' })
      await button(/验收结果 · 已验收/u).waitFor()
      await shot('review-events')
      await button('排期').click()
      await page.locator('.pm-calendar').first().scrollIntoViewIfNeeded()
      await shot('schedule')
      await page.getByText(/模拟排期/u).click()
      await page.getByLabel('延期任务').selectOption('B')
      await page.getByText(/模拟结果 · 总工期 \+1 天/u).waitFor()
      await page.getByText(/模拟结果 · 总工期/u).scrollIntoViewIfNeeded()
      await shot('schedule-preview')
      await button('恢复当前方案').click()
      await button('依赖图').click()
      await page.getByLabel('聚焦任务').selectOption('C')
      await page.getByText('直接前置 · 2').waitFor()
      await shot('dependencies')
      await button('全屏查看').click()
      await page.getByRole('dialog', { name: '交付排期' }).waitFor()
      await button('资源').click()
      await button('推荐执行者').click()
      await page.getByText(/推荐 接口开发/u).waitFor()
      await shot('capacity')
      await button('退出全屏').click()
      await button('交付').click()
      await page.getByText('交付核对', { exact:true }).waitFor()
      await page.getByText(/里程碑费用与复盘/u).click()
      await page.locator('.pm-delivery-review').scrollIntoViewIfNeeded()
      await shot('delivery')
      await button('需复核').click()
      await page.getByText(/按可见证据标记/u).waitFor()
      await button('待补证').click()
      await page.locator('.pm-delivery-item > summary').first().click()
      await page.getByText('如何补齐证据', { exact:true }).first().click()
      await shot('delivery-checklist')
      await button('报告').click()
      await button('周报').click()
      await shot('report')
      await button('修订').click()
      await page.getByLabel('变更原因').fill('测试改期，不提交')
      await shot('revision')
      await button('取消编辑').click()
      await button('项目配置').click()
      await page.getByLabel('项目名称', { exact: true }).waitFor()
      await page.getByText('新计划默认值', { exact: true }).click()
      const reviewer = page.getByLabel('默认评审联系人')
      await reviewer.selectOption('engineer')
      assert.equal(await button('保存默认值').isDisabled(), true)
      await reviewer.selectOption('reviewer')
      assert.equal(await button('保存默认值').isEnabled(), true)
      await shot('settings')
      await page.getByText('自动巡检与报告', { exact: true }).click()
      await page.getByLabel('巡检频率').selectOption('15')
      await page.getByLabel('周报', { exact:true }).uncheck()
      assert(await page.getByLabel('周报日期').isDisabled())
      await page.getByLabel('持续风险升级（小时）').fill('0')
      assert(await button('保存巡检设置').isDisabled())
      await page.getByLabel('持续风险升级（小时）').fill('8')
      assert(await button('保存巡检设置').isEnabled())
      const settingsField = '.pm-manager-fields select:enabled'
      await themedShot('manager-settings', '.pm-manager-fields', [[settingsField,3]])
      assert.deepEqual(edgeFaults, [], `${width} settings edges: ${edgeFaults.join(', ')}`)
      await page.locator('summary').filter({ hasText: '项目预算' }).click()
      await page.getByText('预测项目可用天数', { exact:true }).click()
      await page.getByLabel('预计日用量（tokens）').fill('100')
      await page.getByText(/可维持 5 个完整日/u).waitFor()
      await page.getByLabel('预算操作').selectOption('reset')
      assert.equal(await button('保存预算').isDisabled(), true)
      await page.getByLabel('确认重置本期剩余额度').check()
      assert.equal(await button('保存预算').isEnabled(), true)
      await shot('budget')
      await verifyDependencies()
      await button('全部执行者').click()
      await shot('portfolio-resources')
      await button('执行节点').click()
      await shot('portfolio-devices')
      await button('共用资源').click()
      await page.getByText(/高优先级任务等待中/u).click()
      await page.getByLabel('模拟资源名额').selectOption('1')
      await page.getByText(/试算等待 1 天/u).waitFor()
      await shot('portfolio')
      await button(/支付接入 · 支付结果页/u).click()
      await page.getByText('核对交易结果与回执状态').waitFor()
      await button('返回任务').click()
      await button('全部计划').click()
      await button(/收银台上线/u).waitFor()
      await page.goto(pathToFileURL(join(dirname(path),'group.html')).href)
      await page.getByLabel('选择项目',{exact:true}).selectOption('/workspace/release')
      await button('编辑项目路径').click()
      await page.getByLabel('协作工作区目录').fill('/workspace/' + '长项目目录'.repeat(30))
      await shot('group-path')
      await page.getByLabel('协作工作区目录').press('Escape')
      assert.equal(await page.getByLabel('选择项目',{exact:true}).inputValue(), '/workspace/release')
      // Wait for the debounced directory check before sampling control edges.
      // The fixture has no installed skills and returns a complete directory.
      await page.getByText(/当前工作区没有匹配的场景技能/u).waitFor()
      await page.locator('.lumo-room-advanced > summary').click()
      const trigger = button('选择角色 1 模型')
      await trigger.scrollIntoViewIfNeeded()
      const before = await trigger.boundingBox()
      const nameField = '.lumo-role-cards input[aria-label="角色 1 名称"]'
      await themedShot('group-roles', nameField, [[nameField,3]])
      assert.deepEqual(edgeFaults, [], `${width} group input edges: ${edgeFaults.join(', ')}`)
      await trigger.click()
      const model = page.getByLabel('角色 1 模型',{exact:true})
      await model.selectOption('extended-context-model-for-cross-team-projects')
      const after = await model.boundingBox()
      assert(before && after && Math.abs(before.width-after.width)<1 && Math.abs(before.height-after.height)<1, 'model control changed size')
      await button('深色').click()
      await shot('group-model-dark')
      await page.close()
    }
    assert.deepEqual(errors, [])
    assert(viewports.every(viewport => viewport.screenshots > 0), 'missing viewport evidence')
    assert.equal(new Set(results).size, results.length, 'duplicate screenshot name')
    await writeFile(join(dirname(path), dependenciesOnly ? 'dependencies-ui.json' : 'project-ui.json'), JSON.stringify({
      scope: 'offline-fixture', browser: browser.version(), viewports, screenshots: results,
    }, null, 2) + '\n')
    return results
  } finally { await browser.close() }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.argv[2]) throw Error('Specify a new output directory [--build-only|--dependencies-only]')
  const path = await buildProjectPreview(resolve(process.argv[2]))
  console.log(path)
  if (!process.argv.includes('--build-only')) console.log(await runProjectUI(path, { dependenciesOnly: process.argv.includes('--dependencies-only') }))
}
