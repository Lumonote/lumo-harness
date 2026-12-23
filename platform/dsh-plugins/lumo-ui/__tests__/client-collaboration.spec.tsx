// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { overview } from './fixtures/client-overview.ts'
import { mountLumo, workToolsContent, useWorkbenchFixture, settleWorkbenchImports } from './fixtures/workbench.ts'

describe('Lumo collaboration workflows', () => {
  const fixture = useWorkbenchFixture()
  const { calls } = fixture

  // 视图层的渲染证据。规则本身由 collaboration-layout.spec.ts 钉住；这里钉的是另一半：
  // **那些规则真的被画成了 DOM**。夹具是测试输入（见 fixtures/workbench.ts），不是实现的形状。
  it('服务器单例只读取适用的协作数据，名册故障显示原因', async () => {
    const defaultFetch = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const path = String(input)
      if (path === '/lumo/api/overview') return new Response(JSON.stringify({
        ...overview, deployment: { ...overview.deployment, mode: 'standalone', clusterReady: false },
      }), { status: 200 })
      if (path === '/lumo/api/collaboration/teams') return new Response(JSON.stringify({
        error: 'agent_teams_read_failed', detail: '团队存储暂不可用',
      }), { status: 502 })
      if (['/lumo/api/users', '/lumo/api/desktop-nodes', '/lumo/api/delegations'].includes(path)) {
        throw new Error(`不应请求 Cluster 专属接口：${path}`)
      }
      return defaultFetch(input, init)
    }))
    const registered = mountLumo()
    const entries = registered.filter(item => item.name === 'main' && item.id === 'lumo-navigation')
    const Overlay = registered.find(item => item.name === 'shell.overlay')!.Component
    const Settings = registered.find(item => item.name === 'settings.section')!.Component
    render(<div><Settings close={() => {}} />{entries.map(({ id, Component }) => <Component key={id} wide />)}<Overlay /></div>)
    fireEvent.click(within(screen.getByRole('navigation', { name: 'Lumo 功能菜单' })).getByRole('button', { name: '协作空间' }))
    await settleWorkbenchImports()

    await screen.findByText(/当前是服务器单例部署/)
    await waitFor(() => expect(screen.getByRole('tab', { name: '任务流向' }).getAttribute('aria-selected')).toBe('true'))
    expect(screen.getByRole('tab', { name: '协作空间' }).hasAttribute('disabled')).toBe(true)
    expect(screen.getByRole('tab', { name: '线程看板' }).hasAttribute('disabled')).toBe(true)
    expect(screen.getByText(/智能体名册：502 · 团队存储暂不可用/)).toBeTruthy()
    expect(screen.getByText('暂时无法读取智能体名册')).toBeTruthy()
    expect(screen.getByRole('button', { name: /下达目标/ }).hasAttribute('disabled')).toBe(true)
    const paths = vi.mocked(globalThis.fetch).mock.calls.map(([input]) => String(input))
    expect(paths).not.toContain('/lumo/api/users')
    expect(paths).not.toContain('/lumo/api/desktop-nodes')
    expect(paths).not.toContain('/lumo/api/delegations')
  })

  it('把员工、上下游与智能体绑定画成节点与光轨', async () => {
    const registered = mountLumo()
    const entries = registered.filter(item => item.name === 'main' && item.id === 'lumo-navigation')
    const Overlay = registered.find(item => item.name === 'shell.overlay')!.Component
    const Settings = registered.find(item => item.name === 'settings.section')!.Component
    render(<div><Settings close={() => {}} />{entries.map(({ id, Component }) => <Component key={id} wide />)}<Overlay /></div>)

    const navigation = screen.getByRole('navigation', { name: 'Lumo 功能菜单' })
    fireEvent.click(within(navigation).getByRole('button', { name: '协作空间' }))
    await settleWorkbenchImports()

    // 查询限定在画布里：人名在右侧详情面板里也会出现（选中项），全屏查会命中两处。
    await screen.findByText('林悦')
    // 协作页必须同时把 Scheduler 从 Nacos Naming 读出的健康执行节点带出来；
    // 只画治理库里的桌面节点，会漏掉真正承载子代理任务的执行层。
    expect(await screen.findByText('nacos-cn-01')).toBeTruthy()
    expect(screen.getByText(/cluster-a · 容量 8/)).toBeTruthy()
    const back = screen.getByRole('button', { name: '返回对话' })
    expect(back).toBeTruthy()
    const stage = document.querySelector('.lumo-collaboration-stage') as HTMLElement
    const node = (name: string) => within(stage).getByText(name).closest('.lumo-collaboration-node') as HTMLElement
    const text = (name: string) => node(name).textContent ?? ''

    // 四名员工都画出来了；两条委派折出一条上游边（task-4 没有父任务，不该多出边）。
    for (const name of ['陈晟', '林悦', '周宁', '陆言']) expect(node(name)).toBeTruthy()
    expect(document.querySelectorAll('.lumo-collaboration-node')).toHaveLength(4)
    expect(document.querySelectorAll('.lumo-collaboration-rail')).toHaveLength(2)

    // 智能体按 ownerUserId 挂到林悦名下；没有归属的那个进未绑定区，一个都不丢。
    // 用正则：智能体片里还拼了它的工作状态（「规划 Agent · 工作中」）。
    expect(within(node('林悦')).getByText(/规划 Agent/)).toBeTruthy()
    expect(document.querySelectorAll('.lumo-collaboration-unbound')).toHaveLength(1)
    expect(screen.getByText(/没有归属的 Agent/)).toBeTruthy()

    // 三种状态在同一张图上各出现一次——这正是纯函数规则在真实渲染里的样子。
    expect(text('陈晟')).toContain('执行中')
    // 待审核压过离线，所以这两种状态由不同的人承担。
    expect(text('周宁')).toContain('节点离线')
    expect(text('陆言')).toContain('等待审核')
    // 在线节点数是按人名下数的，不是全局的。
    expect(text('周宁')).toContain('注册节点 0/2 在线')
    expect(text('陈晟')).toContain('注册节点 1/1 在线')

    // 返回是页面内的显式主路径，不依赖浏览器后退；点击后整个工作台必须关闭。
    fireEvent.click(back)
    await waitFor(() => expect(document.querySelector('.lumo-workbench')).toBeNull())
  }, 15000)

  it('切到任务流向时画的是任务与依赖，卡住的那条边被标出来', async () => {
    const registered = mountLumo()
    const entries = registered.filter(item => item.name === 'main' && item.id === 'lumo-navigation')
    const Overlay = registered.find(item => item.name === 'shell.overlay')!.Component
    const Settings = registered.find(item => item.name === 'settings.section')!.Component
    render(<div><Settings close={() => {}} />{entries.map(({ id, Component }) => <Component key={id} wide />)}<Overlay /></div>)

    const navigation = screen.getByRole('navigation', { name: 'Lumo 功能菜单' })
    fireEvent.click(within(navigation).getByRole('button', { name: '协作空间' }))
    await settleWorkbenchImports()
    fireEvent.click(await screen.findByRole('tab', { name: '任务流向' }))

    // 切过去之后画的是**任务**，不是员工。
    expect(await screen.findByText('拆解需求')).toBeTruthy()
    expect(await screen.findByText('出原型')).toBeTruthy()
    expect(document.querySelectorAll('.lumo-collaboration-node.task')).toHaveLength(2)
    expect(document.querySelectorAll('.lumo-collaboration-node:not(.task)')).toHaveLength(0)

    // 依赖边只有一条（t1→t2），且因为 t2 在 progress.blocked 里而被标成阻塞。
    const rails = document.querySelectorAll('.lumo-collaboration-rail')
    expect(rails).toHaveLength(1)
    expect(rails[0]?.classList.contains('blocked')).toBe(true)

    // 「可认领」与「阻塞」来自 progress 的派生集合，不是状态字面量：两个任务都是
    // 终态或 pending，而图上必须能分辨出哪个卡住了。
    const board = document.querySelector('.lumo-collaboration')!.textContent ?? ''
    expect(board).toContain('阻塞')
    expect(screen.getByText('已完成')).toBeTruthy()
    // 未指派的显示「待认领」，而不是空白。
    expect(screen.getByText(/t1 · 规划 Agent/)).toBeTruthy()
  }, 15000)

  // 线程看板（§24.6 注意力路由）。判据全在 thread-board.spec.ts 里，这条用例钉的是另一半：
  // 那些格子真的被画成了**五格**，而且「待深度审」与「待轻量答」没有并成一格——
  // 合成一个「待处理」列表就等于没做这件事，而那种退化在 DOM 上只差一个 class。
  it('真实控制态进入待轻量答，缺少绑定的其他任务不会遮掉已知审批', async () => {
    fixture.fleetResponse = {
      threads: [
        { id: 'registered-1', title: '等待财务批准', business_state: 'EXECUTING', state: 'RUNNING',
          control_state: 'awaiting-approval', control_updated_at: new Date().toISOString(),
          updated_at: '2025-01-01T00:00:00Z' },
        { id: 'legacy', title: '没有会话绑定', business_state: 'EXECUTING', state: 'RUNNING' },
      ],
      capabilities: { threadRegistry: true, controlState: true }, errors: [],
    }
    const registered = mountLumo()
    const entries = registered.filter(item => item.name === 'main' && item.id === 'lumo-navigation')
    const Overlay = registered.find(item => item.name === 'shell.overlay')!.Component
    const Settings = registered.find(item => item.name === 'settings.section')!.Component
    render(<div><Settings close={() => {}} />{entries.map(({ id, Component }) => <Component key={id} wide />)}<Overlay /></div>)
    const navigation = screen.getByRole('navigation', { name: 'Lumo 功能菜单' })
    fireEvent.click(within(navigation).getByRole('button', { name: '协作空间' }))
    await settleWorkbenchImports()
    fireEvent.click(await screen.findByRole('tab', { name: '线程看板' }))
    await waitFor(() => expect(document.querySelector('.lumo-thread-cell.light-answer')?.textContent).toContain('等待财务批准'))
    expect(document.querySelector('.lumo-thread-cell.light-answer')?.textContent).toContain('有 1 行没有带控制态')
    expect(document.querySelector('.lumo-thread-cell.stopped')?.textContent).not.toContain('等待财务批准')
    expect(calls).toContain('GET /lumo/api/collaboration/threads?task_cursor=&thread_after=')
  })

  it('线程分页分别遍历同页线程与下一页任务，并能返回与回到首页', async () => {
    const defaultFetch = globalThis.fetch
    const requested: Array<[string, string]> = []
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input), 'http://lumo.test')
      if (url.pathname !== '/lumo/api/collaboration/threads') return defaultFetch(input, init)
      const task = url.searchParams.get('task_cursor') ?? ''
      const thread = url.searchParams.get('thread_after') ?? ''
      requested.push([task, thread])
      const title = task === 'tasks-2' ? '后续任务页' : thread === 'threads-500' ? '同任务后续线程' : '首批任务线程'
      return Response.json({
        threads: [{ id: title, title, business_state: 'EXECUTING', state: 'RUNNING' }],
        capabilities: { threadRegistry: true, controlState: true }, errors: [],
        pagination: { nextTaskCursor: task === '' ? 'tasks-2' : '', nextThreadCursor: task === '' && thread === '' ? 'threads-500' : '', taskCount: task === '' ? 200 : 1 },
      })
    }))
    const registered = mountLumo()
    const entries = registered.filter(item => item.name === 'main' && item.id === 'lumo-navigation')
    const Overlay = registered.find(item => item.name === 'shell.overlay')!.Component
    const Settings = registered.find(item => item.name === 'settings.section')!.Component
    render(<div><Settings close={() => {}} />{entries.map(({ id, Component }) => <Component key={id} wide />)}<Overlay /></div>)
    fireEvent.click(within(screen.getByRole('navigation', { name: 'Lumo 功能菜单' })).getByRole('button', { name: '协作空间' }))
    await settleWorkbenchImports()
    fireEvent.click(await screen.findByRole('tab', { name: '线程看板' }))
    const pages = screen.getByRole('navigation', { name: '线程与任务分页' })
    await screen.findByText('首批任务线程')
    expect(within(pages).getByRole('button', { name: '返回上一页' }).hasAttribute('disabled')).toBe(true)
    fireEvent.click(within(pages).getByRole('button', { name: '下一批线程' }))
    await screen.findByText('同任务后续线程')
    expect(pages.textContent).toContain('第 2 次读取')
    expect(within(pages).getByRole('button', { name: '下一批线程' }).hasAttribute('disabled')).toBe(true)
    fireEvent.click(within(pages).getByRole('button', { name: '下一页任务' }))
    await screen.findByText('后续任务页')
    expect(pages.textContent).toContain('本页 1 个任务')
    expect(within(pages).getByRole('button', { name: '下一页任务' }).hasAttribute('disabled')).toBe(true)
    fireEvent.click(within(pages).getByRole('button', { name: '返回上一页' }))
    await screen.findByText('同任务后续线程')
    fireEvent.click(within(pages).getByRole('button', { name: '回到首页' }))
    await screen.findByText('首批任务线程')
    expect(pages.textContent).toContain('第 1 次读取')
    expect(requested).toEqual([['', ''], ['', 'threads-500'], ['tasks-2', ''], ['', 'threads-500'], ['', '']])
  })

  it('翻页503或元数据损坏时保留成功页与游标，并可重试同一目标页', async () => {
    const defaultFetch = globalThis.fetch
    let attempts = 0
    let finishPage: ((response: Response) => void) | undefined
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input), 'http://lumo.test')
      if (url.pathname !== '/lumo/api/collaboration/threads') return defaultFetch(input, init)
      if (url.searchParams.get('task_cursor') === 'tasks-2') {
        attempts++
        if (attempts === 1) return new Promise<Response>(resolve => { finishPage = resolve })
        if (attempts === 2) return Response.json({ threads: [], capabilities: { threadRegistry: true, controlState: true }, errors: [], pagination: null })
        return Response.json({ threads: [{ id: 'second', title: '成功的新页', business_state: 'EXECUTING', state: 'RUNNING' }], capabilities: { threadRegistry: true, controlState: true }, errors: [], pagination: { nextTaskCursor: '', nextThreadCursor: '', taskCount: 1 } })
      }
      return Response.json({ threads: [{ id: 'first', title: '上次成功页任务', business_state: 'EXECUTING', state: 'RUNNING' }], capabilities: { threadRegistry: true, controlState: true }, errors: [], pagination: { nextTaskCursor: 'tasks-2', nextThreadCursor: '', taskCount: 200 } })
    }))
    const registered = mountLumo()
    const entries = registered.filter(item => item.name === 'main' && item.id === 'lumo-navigation')
    const Overlay = registered.find(item => item.name === 'shell.overlay')!.Component
    const Settings = registered.find(item => item.name === 'settings.section')!.Component
    render(<div><Settings close={() => {}} />{entries.map(({ id, Component }) => <Component key={id} wide />)}<Overlay /></div>)
    fireEvent.click(within(screen.getByRole('navigation', { name: 'Lumo 功能菜单' })).getByRole('button', { name: '协作空间' }))
    await settleWorkbenchImports()
    fireEvent.click(await screen.findByRole('tab', { name: '线程看板' }))
    await screen.findByText('上次成功页任务')
    const pages = screen.getByRole('navigation', { name: '线程与任务分页' })
    fireEvent.click(within(pages).getByRole('button', { name: '下一页任务' }))
    await waitFor(() => expect(finishPage).toBeDefined())
    expect(pages.textContent).toContain('第 1 次读取')
    expect(pages.textContent).toContain('正在读取')
    expect(within(pages).getByRole('button', { name: '下一页任务' }).hasAttribute('disabled')).toBe(true)
    finishPage!(Response.json({ error: 'upstream unavailable' }, { status: 503 }))
    await screen.findByText(/读取失败，仍显示上次成功读取的页面/)
    expect(screen.getByText('上次成功页任务')).toBeTruthy()
    expect(pages.textContent).toContain('第 1 次读取')
    expect(pages.textContent).not.toContain('仅治理任务首批')
    expect(within(pages).getByRole('button', { name: '返回上一页' }).hasAttribute('disabled')).toBe(true)
    fireEvent.click(within(pages).getByRole('button', { name: '下一页任务' }))
    await waitFor(() => expect(attempts).toBe(2))
    await waitFor(() => expect(within(pages).getByRole('button', { name: '下一页任务' }).hasAttribute('disabled')).toBe(false))
    expect(screen.getByText('上次成功页任务')).toBeTruthy()
    expect(pages.textContent).toContain('第 1 次读取')
    expect(pages.textContent).not.toContain('仅治理任务首批')
    fireEvent.click(within(pages).getByRole('button', { name: '下一页任务' }))
    await screen.findByText('成功的新页')
    expect(screen.queryByText('上次成功页任务')).toBeNull()
    expect(pages.textContent).toContain('第 2 次读取')
    expect(attempts).toBe(3)
  })

  it('翻页时权限被撤销立即清除上次成功页，不继续展示旧授权数据', async () => {
    const defaultFetch = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input), 'http://lumo.test')
      if (url.pathname !== '/lumo/api/collaboration/threads') return defaultFetch(input, init)
      if (url.searchParams.get('task_cursor') === 'tasks-2') return Response.json({ error: 'forbidden' }, { status: 403 })
      return Response.json({ threads: [{ id: 'first', title: '权限撤销前任务', business_state: 'EXECUTING', state: 'RUNNING' }], capabilities: { threadRegistry: true, controlState: true }, errors: [], pagination: { nextTaskCursor: 'tasks-2', nextThreadCursor: '', taskCount: 200 } })
    }))
    const registered = mountLumo()
    const entries = registered.filter(item => item.name === 'main' && item.id === 'lumo-navigation')
    const Overlay = registered.find(item => item.name === 'shell.overlay')!.Component
    const Settings = registered.find(item => item.name === 'settings.section')!.Component
    render(<div><Settings close={() => {}} />{entries.map(({ id, Component }) => <Component key={id} wide />)}<Overlay /></div>)
    fireEvent.click(within(screen.getByRole('navigation', { name: 'Lumo 功能菜单' })).getByRole('button', { name: '协作空间' }))
    await settleWorkbenchImports()
    fireEvent.click(await screen.findByRole('tab', { name: '线程看板' }))
    await screen.findByText('权限撤销前任务')
    const pages = screen.getByRole('navigation', { name: '线程与任务分页' })
    fireEvent.click(within(pages).getByRole('button', { name: '下一页任务' }))
    await screen.findByText(/线程聚合：403/)
    expect(screen.queryByText('权限撤销前任务')).toBeNull()
    expect(pages.textContent).toContain('第 1 次读取')
    expect(pages.textContent).toContain('本页 0 个任务')
    expect(within(pages).getByRole('button', { name: '下一页任务' }).hasAttribute('disabled')).toBe(true)
  })

  it('线程续页降级为仅任务时保留已读线程页，恢复后重试同一线程游标', async () => {
    const defaultFetch = globalThis.fetch
    const cursors: string[] = []
    let attempts = 0
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input), 'http://lumo.test')
      if (url.pathname !== '/lumo/api/collaboration/threads') return defaultFetch(input, init)
      const after = url.searchParams.get('thread_after') ?? ''
      cursors.push(after)
      if (after !== '') {
        attempts++
        if (attempts === 1) return Response.json({
          threads: [{ id: 'fallback', title: '注册表失联时的任务投影', business_state: 'EXECUTING', state: 'RUNNING' }],
          capabilities: { threadRegistry: false, controlState: true }, errors: ['线程注册表暂时不可读'],
          pagination: { nextTaskCursor: '', nextThreadCursor: '', taskCount: 1 },
        })
        return Response.json({
          threads: [{ id: 'continued', title: '注册表恢复后的线程', business_state: 'EXECUTING', state: 'RUNNING' }],
          capabilities: { threadRegistry: true, controlState: true }, errors: [],
          pagination: { nextTaskCursor: '', nextThreadCursor: '', taskCount: 1 },
        })
      }
      return Response.json({
        threads: [{ id: 'first', title: '已读的真实线程页', business_state: 'EXECUTING', state: 'RUNNING' }],
        capabilities: { threadRegistry: true, controlState: true }, errors: [],
        pagination: { nextTaskCursor: '', nextThreadCursor: 'thread-499', taskCount: 1 },
      })
    }))
    const registered = mountLumo()
    const entries = registered.filter(item => item.name === 'main' && item.id === 'lumo-navigation')
    const Overlay = registered.find(item => item.name === 'shell.overlay')!.Component
    const Settings = registered.find(item => item.name === 'settings.section')!.Component
    render(<div><Settings close={() => {}} />{entries.map(({ id, Component }) => <Component key={id} wide />)}<Overlay /></div>)
    fireEvent.click(within(screen.getByRole('navigation', { name: 'Lumo 功能菜单' })).getByRole('button', { name: '协作空间' }))
    await settleWorkbenchImports()
    fireEvent.click(await screen.findByRole('tab', { name: '线程看板' }))
    await screen.findByText('已读的真实线程页')
    const pages = screen.getByRole('navigation', { name: '线程与任务分页' })
    fireEvent.click(within(pages).getByRole('button', { name: '下一批线程' }))
    await screen.findByText(/响应不是可读的线程页/)
    expect(screen.getByText('已读的真实线程页')).toBeTruthy()
    expect(screen.queryByText('注册表失联时的任务投影')).toBeNull()
    expect(pages.textContent).toContain('第 1 次读取')
    expect(within(pages).getByRole('button', { name: '返回上一页' }).hasAttribute('disabled')).toBe(true)
    fireEvent.click(within(pages).getByRole('button', { name: '下一批线程' }))
    await screen.findByText('注册表恢复后的线程')
    expect(screen.queryByText('已读的真实线程页')).toBeNull()
    expect(pages.textContent).toContain('第 2 次读取')
    expect(cursors).toEqual(['', 'thread-499', 'thread-499'])
  })

  it('线程看板把等待分成「待深度审」与「待轻量答」两格，并标出静默的执行', async () => {
    const now = Date.now()
    fixture.threadRows = [
      { id: 'thread-review', title: '合同复核报告', business_state: 'IN_REVIEW', state: 'COMPLETED', assignee_name: '陆言', updated_at: new Date(now).toISOString() },
      // 静默 25 分钟：远超 10 分钟的静默阈值。
      { id: 'thread-quiet', title: '夜间回归', business_state: 'EXECUTING', state: 'RUNNING', assignee_name: '陈晟', updated_at: new Date(now - 25 * 60_000).toISOString() },
      { id: 'thread-failed', title: '上游对接', business_state: 'EXECUTING', state: 'FAILED', last_error: '节点失联' },
      { id: 'thread-done', title: '需求拆解', business_state: 'DONE', state: 'COMPLETED' },
    ]
    const registered = mountLumo()
    const entries = registered.filter(item => item.name === 'main' && item.id === 'lumo-navigation')
    const Overlay = registered.find(item => item.name === 'shell.overlay')!.Component
    const Settings = registered.find(item => item.name === 'settings.section')!.Component
    render(<div><Settings close={() => {}} />{entries.map(({ id, Component }) => <Component key={id} wide />)}<Overlay /></div>)

    const navigation = screen.getByRole('navigation', { name: 'Lumo 功能菜单' })
    fireEvent.click(within(navigation).getByRole('button', { name: '协作空间' }))
    await settleWorkbenchImports()
    fireEvent.click(await screen.findByRole('tab', { name: '线程看板' }))

    const cell = (id: string): HTMLElement | null => document.querySelector(`.lumo-thread-cell.${id}`)
    const textOf = (id: string): string => cell(id)?.textContent ?? ''
    await waitFor(() => expect(cell('deep-review')).not.toBeNull())
    // 五格并排：一次只画一格、或把五格竖成一列，等于把分类又还给了读的人。
    expect(document.querySelectorAll('.lumo-thread-cell')).toHaveLength(5)

    // 两格分开，且互换不了：待深度审里没有「等一次批准」那条线。
    expect(textOf('deep-review')).toContain('合同复核报告')
    expect(textOf('deep-review')).toContain('心流')
    expect(textOf('light-answer')).toContain('点击')
    expect(textOf('light-answer')).not.toContain('合同复核报告')

    // 待轻量答今天读不到控制态——它必须说「读不到」，而不是画成空的（空是一个结论）。
    expect(textOf('light-answer')).toContain('读不到')
    expect(textOf('light-answer')).not.toContain('没有线程落在这一格')

    // 「在跑但没有新消息」要被看懂：仍在执行中格，但标出静默时长。
    expect(textOf('executing')).toContain('夜间回归')
    expect(textOf('executing')).toContain('执行中（静默 25 分钟）')

    // 失败归「已停」，交付归「已完成」，理由跟着走（已停的注意力类型是「分类」）。
    expect(textOf('stopped')).toContain('上游对接')
    expect(textOf('stopped')).toContain('Run 失败')
    expect(textOf('done')).toContain('需求拆解')

    // 不落格的行不消失：设计只定义了五格，旧行（没有业务态）带理由出现在「五格之外」。
    expect(screen.getByText(/五格之外/)).toBeTruthy()
  }, 15000)

  it('协作空间的目标输入把文字交给「项目」的表单，并且只交一次', async () => {
    // 协作目标只交给管理工作台一次，保留唯一委派创建路径。
    const registered = mountLumo()
    const entries = registered.filter(item => item.name === 'main' && item.id === 'lumo-navigation')
    const Overlay = registered.find(item => item.name === 'shell.overlay')!.Component
    const Settings = registered.find(item => item.name === 'settings.section')!.Component
    render(<div><Settings close={() => {}} />{entries.map(({ id, Component }) => <Component key={id} wide />)}<Overlay /></div>)

    const navigation = screen.getByRole('navigation', { name: 'Lumo 功能菜单' })
    fireEvent.click(within(navigation).getByRole('button', { name: '协作空间' }))
    await settleWorkbenchImports()
    const goal = await screen.findByLabelText('描述目标')
    fireEvent.change(goal, { target: { value: '跟进华东客户的合同复核' } })
    fireEvent.click(screen.getByRole('button', { name: '下达目标' }))
    await settleWorkbenchImports()

    // 落到「项目」，工作意图已经填好。
    expect(await screen.findByRole('heading', { name: '管理工作台' })).toBeTruthy()
    const intent = await screen.findByLabelText('工作意图')
    expect((intent as HTMLTextAreaElement).value).toBe('跟进华东客户的合同复核')

    // 再次打开不复用旧意图。
    fireEvent.click(within(navigation).getByRole('button', { name: '协作空间' }))
    await settleWorkbenchImports()
    fireEvent.click(screen.getByRole('button', { name: '打开管理工作台' }))
    fireEvent.click(await (await workToolsContent()).findByRole('button', { name: /^项目资产/ }))
    fireEvent.click(screen.getByRole('button', { name: /协作执行/ }))
    expect((await screen.findByLabelText('工作意图') as HTMLTextAreaElement).value).toBe('')
  }, 15000)
})
