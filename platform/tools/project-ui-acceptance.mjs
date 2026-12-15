import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { checkControlRows } from './control-geometry.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

// A read-only component fixture. No HTTP server, host shell, account, or network
// is required. It deliberately does not substitute for the full host gate.
export async function buildProjectPreview(output) {
  await mkdir(output, { recursive: false })
  execFileSync(join(root, 'node_modules/.bin/esbuild'), [
    'dsh-plugins/lumo-ui/__tests__/fixtures/project-ui-entry.tsx', '--bundle', '--jsx=automatic', '--minify',
    '--external:/branding/*', '--loader:.woff=empty', '--loader:.woff2=empty', '--loader:.ttf=empty',
    '--define:process.env.NODE_ENV="production"', '--alias:@deepseek-ai/dsh-client-ui-primitives=../deepseek-harness/packages/client/ui-primitives/src/client/index.ts',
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
<a href="project.html"${page==='project'?' aria-current="page"':''}>项目工作台</a><a href="group.html"${page==='group'?' aria-current="page"':''}>新建群组</a><small>只读样例</small><button class="lumo-button" id="theme" aria-pressed="false">深色</button>
</nav><div id="root"></div><script>${js.replaceAll('</script', '<\\/script')}</script></body></html>`)
  }
  return join(output,'project.html')
}

export async function runProjectUI(path) {
  const require = createRequire(import.meta.url)
  const { chromium } = require(process.env.LUMO_PLAYWRIGHT_MODULE || 'playwright')
  const browser = await chromium.launch({ headless: true })
  const errors = [], results = []
  try {
    for (const width of [1440, 900, 600, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 920 }, offline: true, reducedMotion: 'reduce' })
      page.setDefaultTimeout(5000)
      page.on('pageerror', e => errors.push(String(e)))
      const button = name => page.getByRole('button', { name, exact: typeof name === 'string' })
      const shot = async name => {
        await page.locator('.lumo-sheet').evaluateAll(els => els.forEach(el => el.getAnimations().forEach(a => a.finish())))
        const overflow = await page.locator('.lumo-sheet,.pm-work,.pm-board,.pm-kpis,.pm-actions,.pm-entry,.pm-gantt,.pm-tabs,.pm-editor,.pm-trajectory,.pm-portfolio,.pm-fields,.lumo-cluster-form,.lumo-form-actions,.pm-report-stat').evaluateAll(elements =>
          elements.filter(el => el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 2).map(el => [el.className, el.clientWidth, el.scrollWidth]))
        await page.screenshot({ path: join(dirname(path), `${width}-${name}.png`) })
        const count = await checkControlRows(page.locator('body'), `${width}-${name}`)
        if (['revision','settings','manager-settings','budget'].includes(name)) assert(count >= 4, `missing controls: ${name}`)
        assert.deepEqual(overflow, [], `${width} ${name}: ${JSON.stringify(overflow)}`)
        results.push(`${width}-${name}`)
      }
      await page.goto(pathToFileURL(path).href)
      await button('巡检与报告').click()
      await page.getByText('已升级 · 更新超时').waitFor()
      await page.getByLabel('只看已升级').check()
      await shot('manager')
      await page.getByLabel('报告日期').selectOption('weekly:2026-12-11')
      await page.getByText('近 7 天更新').waitFor()
      await page.getByText('推进受阻', { exact: true }).waitFor()
      await shot('weekly')
      await button('巡检与报告').click()
      await button(/搜索功能发布/u).click()
      await button('待我处理 2 项').click()
      await button(/A · 搜索接口/u).waitFor({ state: 'detached' })
      await button('全部 3 项').click()
      await button('看板').click()
      await shot('board')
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
      await shot('schedule')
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
      await shot('manager-settings')
      await page.locator('summary').filter({ hasText: '项目预算' }).click()
      await page.getByLabel('预算操作').selectOption('reset')
      assert.equal(await button('保存预算').isDisabled(), true)
      await page.getByLabel('确认重置本期剩余额度').check()
      assert.equal(await button('保存预算').isEnabled(), true)
      await shot('budget')
      await button('关闭项目详情').click()
      await page.getByText('项目组合与资源占用', { exact: true }).click()
      await button('全部活跃项目').click()
      await page.getByText(/高优先级任务等待中/u).click()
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
      await page.locator('.lumo-room-advanced > summary').click()
      const trigger = button('选择角色 1 模型')
      await trigger.scrollIntoViewIfNeeded()
      const before = await trigger.boundingBox()
      await shot('group-roles')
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
    return results
  } finally { await browser.close() }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.argv[2]) throw Error('Specify a new output directory [--build-only]')
  const path = await buildProjectPreview(resolve(process.argv[2]))
  console.log(path)
  if (!process.argv.includes('--build-only')) console.log(await runProjectUI(path))
}
