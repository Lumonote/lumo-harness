// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { createLumoContext } from './fixtures/client-context.ts'
import { apply } from '../src/client/index.tsx'
import { mountLumo, workToolsContent, useWorkbenchFixture, settleWorkbenchImports } from './fixtures/workbench.ts'

describe('Lumo native Harness integration', () => {
  const fixture = useWorkbenchFixture()
  const { calls } = fixture

  it('桌面桥从真实 overlay 注册打开任务并返回对话，普通视图不创建任务', async () => {
    const desktop = window as Window & { __LUMO_DESKTOP__?: boolean; __lumoDesktopPet?: { open(value: unknown): { accepted: boolean }; result(id: string): { state: string } } }
    desktop.__LUMO_DESKTOP__ = true
    const { context, registered } = createLumoContext()
    const ctx = context as { get(name: string): unknown; effect(body: () => unknown): unknown }
    const previousGet = ctx.get
    const cleanups: Array<() => void> = []
    const create = vi.fn()
    const services: Record<string, unknown> = {
      sessions: { create, list: { getSnapshot: () => sessionSnapshot } },
      workspaces: { list: { getSnapshot: () => workspaceSnapshot } }, conversation: {}, uiWorkspace: {},
      layout: { selectPanel: vi.fn() },
    }
    const sessionSnapshot = { phase: 'ready', ids: [], byId: {} }
    const workspaceSnapshot = { phase: 'ready', items: [], archivedSessionIds: [] }
    ctx.get = name => services[name] ?? previousGet(name)
    ctx.effect = body => { const result = body(); if (typeof result === 'function') cleanups.push(result as () => void); return result }
    try {
      apply(context as never)
      const Overlay = registered.find(item => item.name === 'shell.overlay')!.Component
      render(<Overlay />)
      const bridge = desktop.__lumoDesktopPet!
      await act(async () => { expect(bridge.open({ id: 'pet-tasks', target: 'tasks', draft: '' }).accepted).toBe(true) })
      expect(await screen.findByRole('dialog', { name: '本机对话任务' })).toBeTruthy()
      expect(calls.some(call => call.includes('/lumo/api/collaboration/'))).toBe(false)
      expect(bridge.result('pet-tasks').state).toBe('accepted')
      await act(async () => { bridge.open({ id: 'pet-home', target: 'home', draft: '' }) })
      await waitFor(() => expect(screen.queryByRole('dialog', { name: '本机对话任务' })).toBeNull())
      expect(bridge.result('pet-home').state).toBe('accepted')
      expect(create).not.toHaveBeenCalled()
    } finally {
      cleanup()
      for (const dispose of cleanups.reverse()) dispose()
      delete desktop.__LUMO_DESKTOP__
    }
  })

  it('shows all available server workspaces in product navigation', async () => {
    const registered = mountLumo()

    const entries = registered.filter(item => item.name === 'main' && item.id === 'lumo-navigation')
    const overlay = registered.find(item => item.name === 'shell.overlay')
    expect(entries.map(item => item.id)).toEqual(['lumo-navigation'])
    // 品牌名槽由 Lumo 占下产品名，避免外壳回退到「DSH 本地构建」文案。
    const BrandName = registered.find(item => item.name === 'sidebar.brand.name')!.Component
    const BrandMark = registered.find(item => item.name === 'sidebar.brand.mark')!.Component
    const brand = render(<div><BrandName /><BrandMark size={24} /></div>)
    expect(brand.getByText('Lumo')).toBeTruthy()
    expect(brand.container.querySelector('img')?.getAttribute('src')).toBe('/branding/logo.png')
    brand.unmount()
    expect(overlay).toBeDefined()
    const Overlay = overlay!.Component
    const Settings = registered.find(item => item.name === 'settings.section')!.Component

    render(<div><Settings close={() => {}} />{entries.map(({ id, Component }) => <Component key={id} wide />)}<Overlay /></div>)
    const navigation = screen.getByRole('navigation', { name: 'Lumo 功能菜单' })
    expect(within(navigation).getAllByRole('button').map(button => button.textContent)).toEqual([
      '协作空间', '技能管理', '资料库', '技能中心', '连接器', '用户中心',
    ])

    fireEvent.click(screen.getByRole('button', { name: '打开管理工作台' }))
    fireEvent.click(await (await workToolsContent()).findByRole('button', { name: /^项目资产/ }))
    expect(await screen.findByRole('button', { name: '返回对话' })).toBeTruthy()
    expect(await screen.findByRole('heading', { name: '管理工作台' })).toBeTruthy()
    expect(screen.getByRole('navigation', { name: '管理分类' })).toBeTruthy()
    expect(screen.getByRole('button', { name: /项目资产/ })).toBeTruthy()
    expect(screen.queryByText('提交调度任务')).toBeNull()
    expect(screen.queryByText('平台能力')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /协作执行/ }))
    expect((await screen.findAllByText('合同复核 Agent')).length).toBeGreaterThan(0)
		expect(await screen.findByText('启用 · 2 并发 · 执行态 active · 1/2 运行中')).toBeTruthy()
		fireEvent.click(screen.getByRole('button', { name: '流程自动化' }))
		fireEvent.click(screen.getByRole('button', { name: '版本差异' }))
		expect(await screen.findByText('流程版本对比')).toBeTruthy()
		expect(await screen.findByText('新增节点：publish')).toBeTruthy()
		expect(calls.some(call => call === 'GET /lumo/api/flows/launch-flow/versions/1')).toBe(true)
		expect(calls.some(call => call === 'GET /lumo/api/flows/launch-flow/versions/2')).toBe(true)
		fireEvent.click(screen.getByRole('button', { name: /协作执行/ }))
		const agentAssets = document.querySelector<HTMLElement>('.lumo-agent-preset-layout')!
		fireEvent.click(await within(agentAssets).findByRole('button', { name: '停用' }))
		expect(await within(agentAssets).findByRole('button', { name: '启用' })).toBeTruthy()
		expect(calls.some(call => call === 'PATCH /lumo/api/agent-presets/contract-review')).toBe(true)
		fireEvent.click(screen.getByRole('button', { name: '集群与服务' }))
		expect(await screen.findByText('提交调度任务')).toBeTruthy()

    fireEvent.click(within(navigation).getByRole('button', { name: '资料库' }))
    await settleWorkbenchImports()
    expect(await screen.findByRole('heading', { name: '资料库' }, { timeout: 5000 })).toBeTruthy()
    expect(screen.getByRole('button', { name: '返回对话' })).toBeTruthy()
    expect(screen.getByRole('navigation', { name: '资料库领域' })).toBeTruthy()
    fireEvent.change(screen.getByRole('textbox', { name: '向知识空间提问' }), { target: { value: '审批' } })
    fireEvent.click(screen.getByRole('button', { name: '检索知识' }))
    expect(await screen.findByText('doc-ops · v4')).toBeTruthy()
		fireEvent.click(screen.getByRole('button', { name: /来源内容/ }))
		expect(await screen.findByText('来源内容', { selector: '.lumo-section-title b' })).toBeTruthy()
		fireEvent.click(screen.getByRole('button', { name: '查看 / 编辑' }))
		await screen.findByDisplayValue('连接器审批边界')
		fireEvent.change(screen.getByRole('textbox', { name: '知识来源标题' }), { target: { value: '连接器审批边界（修订）' } })
		fireEvent.click(screen.getByRole('button', { name: '保存新版本' }))
		await screen.findByText(/已保存 doc-ops 的 v5/)
		expect(calls.some(call => call === 'PUT /lumo/api/knowledge/sources/doc-ops')).toBe(true)
		fireEvent.click(screen.getByRole('button', { name: /索引运营/ }))
		expect(screen.getByRole('button', { name: '重建当前 Realm' })).toBeTruthy()

    fireEvent.click(within(navigation).getByRole('button', { name: '技能中心' }))
    // 技能与专家拆分后，从「技能」页进入已安装技能治理。
    fireEvent.click(await screen.findByRole('tab', { name: /技能/ }))
    fireEvent.click(await screen.findByRole('button', { name: '管理已安装技能' }))
    // 技能名经 localizedSkillName 落地;断言渲染出的中文名,证明 /lumo/api/skills 的响应真驱动了这块
    expect(await screen.findByText('架构与调度图')).toBeTruthy()
    fireEvent.change(screen.getByRole('textbox', { name: '技能名称' }), { target: { value: 'campaign-review' } })
    fireEvent.change(screen.getByRole('textbox', { name: '技能版本内容' }), { target: { value: '# Campaign review\nReview the launch plan.' } })
    fireEvent.click(screen.getByRole('button', { name: '保存技能草稿' }))
    expect(await screen.findByText(/内容已进入治理目录/)).toBeTruthy()
    expect(calls.some(call => call === 'POST /lumo/api/governance/skills')).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: '连接器管理' }))
    expect(await screen.findByText('订单中台')).toBeTruthy()
    expect(calls.some(call => call === 'GET /lumo/api/connectors?includeDisabled=true')).toBe(true)

    // ClickSpark 已退化为纯包装（不再渲染 .lumo-spark 动画元素）：确认指针事件可穿透、组件不崩溃。
    fireEvent.pointerDown(screen.getByText('订单中台'), { clientX: 120, clientY: 80 })
    for (const path of ['/lumo/api/knowledge/query', '/lumo/api/skills', '/lumo/api/governance', '/lumo/api/overview']) {
      expect(calls.some(call => call.includes(path))).toBe(true)
    }

    // 管理入口切换回到页面顶部。
    const workbenchMain = document.querySelector<HTMLElement>('.lumo-workbench-main > main')!
    workbenchMain.scrollTop = 720
    fireEvent.click(screen.getByRole('button', { name: '打开管理工作台' }))
    expect(await screen.findByRole('heading', { name: '管理工作台' })).toBeTruthy()
    await screen.findByRole('searchbox', { name: '查找管理功能' })
    const tools = await workToolsContent()
    expect(tools.queryByRole('button', { name: /开放设计|PPT 生成/ })).toBeNull()
    expect(calls.some(call => call.includes('/lumo/api/registry/'))).toBe(false)
    expect(tools.getByRole('button', { name: /技能管理/ })).toBeTruthy()
    expect(await tools.findByRole('button', { name: /连接器/ })).toBeTruthy()
    expect(await tools.findByRole('button', { name: /用户中心/ })).toBeTruthy()
    expect(screen.queryByText('Stable 通道期望状态')).toBeNull()
    fireEvent.click(screen.getAllByRole('button', { name: /制品目录与灰度/ })[0]!)
    expect(screen.getByRole('list', { name: '能力生命周期' })).toBeTruthy()
    await waitFor(() => expect(workbenchMain.scrollTop).toBe(0))
    expect((await screen.findAllByText('release-flow')).length).toBeGreaterThan(0)
    expect(screen.queryByText('基础插件已装配')).toBeNull()
    expect(calls.some(call => call.includes('/lumo/api/registry/artifacts?limit=100'))).toBe(true)
		expect((await screen.findAllByText('cluster-a.dsh-0')).length).toBeGreaterThan(1)
		expect(calls.some(call => call.includes('/lumo/api/registry/installations?limit=100'))).toBe(true)
		expect(await screen.findByText('Stable 通道期望状态')).toBeTruthy()
		expect(await screen.findByText('目标 cohort')).toBeTruthy()
		expect(calls.some(call => call === 'GET /lumo/api/registry/rollouts/release-flow?node_id=cluster-a.dsh-0')).toBe(true)
		await screen.findByRole('option', { name: '1.1.0' })
		const rolloutVersion = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Stable 期望版本' })
		fireEvent.change(rolloutVersion, { target: { value: '1.1.0' } })
		expect(rolloutVersion.value).toBe('1.1.0')
		const rolloutPercent = screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Stable 灰度比例' })
		fireEvent.change(rolloutPercent, { target: { value: '25' } })
		expect(rolloutPercent.value).toBe('25')
		fireEvent.click(screen.getByRole('button', { name: '设为 Stable 期望版本' }))
		await waitFor(() => expect(calls.some(call => call === 'PUT /lumo/api/registry/rollouts/release-flow')).toBe(true))
		expect(await screen.findByText(/Stable 通道已将 release-flow@1.1.0 灰度至 25%/)).toBeTruthy()
		expect(calls.some(call => call === 'PUT /lumo/api/registry/rollouts/release-flow')).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: '生成签名计划' }))
    expect(await screen.findByText('计划闭包 · 1 个制品')).toBeTruthy()
    expect(calls.some(call => call === 'POST /lumo/api/registry/plan')).toBe(true)

    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(document.querySelector('.lumo-workbench')).toBeNull())
  }, 30000)

  it('opens every work tool from a direct market link', async () => {
    history.replaceState({}, '', '/?lumo=market')
    const overlay = mountLumo().find(item => item.name === 'shell.overlay')!
    render(<overlay.Component />)
    await settleWorkbenchImports()

    const dialog = await screen.findByRole('dialog', { name: '管理工作台' })
    const menu = within(await within(dialog).findByRole('navigation', { name: '管理分类' }, { timeout: 5000 }))
    for (const [entry, destination] of [
      ['技能管理', 'skills'],
      ['连接器', 'connectors'],
      ['用户中心', 'account'],
    ] as const) {
      fireEvent.click(menu.getByRole('button', { name: entry }))
      await settleWorkbenchImports()
      const region = await screen.findByRole('region', { name: entry })
      const heading = await within(region).findByRole('heading', { name: entry, level: 1 }, { timeout: 5000 })
      expect(new URLSearchParams(location.search).get('lumo')).toBe('market')
      expect(heading.closest(`.lumo-workspace-hero.${destination}`)).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: '全部管理' }))
      await waitFor(() => expect(document.querySelector('.lumo-workbench')?.getAttribute('data-lumo-view')).toBe('market'))
    }
  }, 15000)

  it('filters, refreshes and validates the registry from a direct market link', async () => {
    history.replaceState({}, '', '/?lumo=market')
    const overlay = mountLumo().find(item => item.name === 'shell.overlay')!
    render(<overlay.Component />)
    await settleWorkbenchImports()
    const dialog = await screen.findByRole('dialog', { name: '管理工作台' })
    const menu = within(await within(dialog).findByRole('navigation', { name: '管理分类' }, { timeout: 5000 }))
    fireEvent.click(menu.getByRole('button', { name: '制品目录与灰度' }))
    expect(await screen.findByRole('list', { name: '能力生命周期' })).toBeTruthy()
    fireEvent.click(await screen.findByRole('tab', { name: 'Flow' }))
    expect(screen.getByRole('tab', { name: 'Flow' }).getAttribute('aria-selected')).toBe('true')
    fireEvent.change(screen.getByPlaceholderText('制品名、发布者或 scope'), { target: { value: '不存在' } })
    expect(screen.getByText('注册表中没有匹配的制品。')).toBeTruthy()
    fireEvent.change(screen.getByPlaceholderText('制品名、发布者或 scope'), { target: { value: 'release' } })
    expect(screen.getByRole('button', { name: /release-flow/ })).toBeTruthy()
    const reads = calls.filter(call => call === 'GET /lumo/api/registry/artifacts?limit=100').length
    fireEvent.click(screen.getByRole('button', { name: '刷新' }))
    await waitFor(() => expect(calls.filter(call => call === 'GET /lumo/api/registry/artifacts?limit=100').length).toBeGreaterThan(reads))
    fireEvent.click(screen.getByRole('checkbox', { name: 'OBJECT' }))
    expect((screen.getByRole<HTMLInputElement>('checkbox', { name: 'OBJECT' })).checked).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: '生成签名计划' }))
    expect(await screen.findByText('计划闭包 · 1 个制品')).toBeTruthy()
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Stable 灰度比例' }), { target: { value: '101' } })
    fireEvent.click(screen.getByRole('button', { name: '设为 Stable 期望版本' }))
    expect(await screen.findByText('灰度比例必须是 0 到 100 的整数。')).toBeTruthy()
    fireEvent.click(screen.getByText(/查看启动器配置声明/))
    expect(screen.getByText('当前运行时配置')).toBeTruthy()
  }, 15000)

  // 侧边栏底部的登录态。它挂在外壳的 `sidebar.footer.action` 槽上，不在导航槽里——
  // 导航槽装的是工作区入口，身份不是工作区。三条用例对应三种结局，缺一条就会出现
  // 「把没有鉴权的部署也说成未登录」这类假陈述。
  //
  // sidebar-identity.spec.ts 验证映射规则。这里验证槽位接线、文案和用户中心入口。
  it('把当前登录身份显示在侧边栏底部，并从这里进用户中心', async () => {
    const registered = mountLumo()
    // 槽位注册本身就是断言的一部分：取不到 Component 会直接抛，而不是静默跳过。
    const Identity = registered.find(item => item.name === 'sidebar.footer.action')!.Component
    const Overlay = registered.find(item => item.name === 'shell.overlay')!.Component

    render(<div><Identity wide /><Overlay /></div>)
    // 身份来自 `/auth/account` —— 与用户中心同一个读面，所以这一行说的就是服务端解析出的
    // 会话，不是本地另存的一份用户名。
    const chip = await screen.findByRole('button', { name: /当前登录身份：Palmer（dev · operator）/u })
    expect(calls.some(call => call === 'GET /auth/account')).toBe(true)
    expect(within(chip).getByText('Palmer')).toBeTruthy()
    expect(within(chip).getByText('dev · operator')).toBeTruthy()

    fireEvent.click(chip)
    expect(await screen.findByRole('dialog', { name: '用户中心工作台' })).toBeTruthy()
  })

  it('有鉴权但当前浏览器没有会话时显示未登录', async () => {
    fixture.accountStatus = 401
    const registered = mountLumo()
    const identity = registered.find(item => item.name === 'sidebar.footer.action')!
    render(<identity.Component wide />)

    const chip = await screen.findByRole('button', { name: '未登录，前往登录' })
    expect(within(chip).getByText('未登录')).toBeTruthy()
  })

  it('部署里根本没有会话鉴权时，侧边栏不摆一个「未登录」', async () => {
    // 单机版不挂 auth 代理，这个路径会落到原生 Web 服务上。用「200 + HTML」代表它，
    // 因为那正是 `api()` 会原样返回正文的那种响应——只看 response.ok 就会把一个字符串
    // 当成身份渲染出来，所以这条用例钉的是形状校验，不只是状态码。
    let consumed = false
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'text/html' }),
      text: async () => { consumed = true; return '<!doctype html><title>DeepSeek Harness</title>' },
    }) as unknown as Response))
    const registered = mountLumo()
    const identity = registered.find(item => item.name === 'sidebar.footer.action')!
    const { container } = render(<identity.Component wide />)

    // 先等**读面被消费掉**再断言「没渲染」。少了这一步，断言的是「还没读完」而不是
    // 「读完了也不该渲染」——两者在 DOM 上长得一模一样，用例会在空跑里变绿。
    await waitFor(() => expect(consumed).toBe(true))
    await waitFor(() => expect(container.querySelector('.lumo-sidebar-identity')).toBeNull())
  })

  it('shows only locally available workbenches in the desktop sidebar', async () => {
    const registered = mountLumo()
    const entry = registered.find(item => item.name === 'main' && item.id === 'lumo-navigation')
    const Navigation = entry!.Component
    // 本地桌面保留 vault 资料库和本机技能，创作入口沿用斜杠命令。
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      generatedAt: new Date().toISOString(),
      deployment: { mode: 'local', label: '本地单机', storage: 'sqlite', middleware: [], distributed: false, desktop: true, clusterReady: false, clusterOnly: false },
      services: {}, cluster: { nodes: [] }, projects: [], flows: [], connectors: [], plugins: [],
    }), { status: 200, headers: { 'content-type': 'application/json' } })))
    render(<Navigation wide />)
    const navigation = screen.getByRole('navigation', { name: 'Lumo 功能菜单' })
    await waitFor(() => expect(within(navigation).getAllByRole('button').map(button => button.textContent)).toEqual([
      'Agent 工作台', '电脑操作', '技能管理', '资料库', '技能中心',
    ]))
    expect(within(navigation).queryByRole('button', { name: '更多' })).toBeNull()
    expect(within(navigation).queryByRole('button', { name: /^(工作工具|项目运营|管理)$/ })).toBeNull()
    expect(within(navigation).queryByRole('button', { name: '协作空间' })).toBeNull()
    expect(within(navigation).queryByRole('button', { name: '连接器' })).toBeNull()
    expect(within(navigation).queryByRole('button', { name: '用户中心' })).toBeNull()
  })

  it('keeps keyboard focus inside nested workbench dialogs and restores its opener', async () => {
    const registered = mountLumo()
    const entry = registered.find(item => item.name === 'main' && item.id === 'lumo-navigation')
    const overlay = registered.find(item => item.name === 'shell.overlay')
    expect(entry).toBeDefined()
    expect(overlay).toBeDefined()
    const Entry = entry!.Component
    const Overlay = overlay!.Component

    const Settings = registered.find(item => item.name === 'settings.section')!.Component
    render(<><Entry wide /><Overlay /><Settings close={() => {}} /></>)
    const opener = screen.getByRole('button', { name: '打开管理工作台' })
    opener.focus()
    fireEvent.click(opener)
    fireEvent.click(await (await workToolsContent()).findByRole('button', { name: /^项目资产/ }))
    const workbench = await screen.findByRole('dialog', { name: '管理工作台' })
    await waitFor(() => expect(workbench.contains(document.activeElement)).toBe(true))

    fireEvent.keyDown(window, { key: 'k', metaKey: true })
    const palette = await screen.findByRole('dialog', { name: 'Lumo 工作区菜单' })
    const search = within(palette).getByRole('textbox', { name: '搜索工作区' })
    await waitFor(() => expect(document.activeElement).toBe(search))
    fireEvent.keyDown(search, { key: 'Tab', shiftKey: true })
    expect(palette.contains(document.activeElement)).toBe(true)

    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Lumo 工作区菜单' })).toBeNull())
    expect(workbench.contains(document.activeElement)).toBe(true)
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '管理工作台' })).toBeNull())
    expect(document.activeElement).toBe(opener)
  })

  it('does not duplicate root contributions when the client entry is replayed', () => {
    const { context, registered } = createLumoContext()
    apply(context as never)
    const first = registered.map(item => `${item.name}:${item.id}`)

    apply(Object.create(context as object) as never)

    expect(first).toContain('main:lumo-navigation')
    expect(first).toContain('shell.overlay:lumo-platform')
    expect(registered.map(item => `${item.name}:${item.id}`)).toEqual(first)
  })

  it('reuses product themes already owned by the shared theme service', () => {
    const { context } = createLumoContext([
      'obsidian-signal', 'ember-foundry', 'orbital-glass', 'infrared-grid',
    ])

    expect(() => { apply(context as never) }).not.toThrow()
  })
})
