// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { ProjectWork } from '../src/client/project-work.tsx'
import { ProjectPortfolio, scanPortfolio } from '../src/client/project-portfolio.tsx'
import { DashboardSheet } from '../src/client/project-dashboard.tsx'
import { blankNode, newPlan, readPlans, type Plan } from '../src/client/project-plan.ts'
import type { RemoteRequest } from '../src/client/chat-remote-api.ts'
import { mergeActivity, type Activity, type PlanEvent } from '../src/client/plan-activity.ts'

const actor = { realm: 'org', userId: 'pm' }, at = '2026-12-15T00:00:00Z', stamp = 'a'.repeat(64)
function plan(project = 'one'): Plan {
  return { project, id: `plan-${project}`, owner: 'pm', room: 'team', source: 'flow', revision: 1, updated: at, active: true,
    spec: { ...newPlan(), title: `交付 ${project}`, nodes: [{ ...blankNode('A'), priority: project === 'one' ? 1 : 9, title: `接口 ${project}`, instruction: '开发', criteria: ['通过'] }] },
    bindings: { A: { task: `task-${project}`, state: project === 'one' ? 'RUNNING' : 'QUEUED', worker: 'user:dev', attempt: 2 } } }
}
const scope = { ...actor, user: actor.userId, role: 'owner', more: false, snapshot: stamp }
const page = (p = plan()) => ({ ...scope, project: p.project, plans: [p], history: [] })
const event: PlanEvent = { key: 'a:1', task: 'task-one', at, kind: 'execution_result', state: 'FAILED', actor: 'dev', attempt: 1, run: 'r1', node: 'old-node' }
const progress: PlanEvent = { ...event, key: 'a:2', kind: 'progress_updated', state: 'blocked', attempt: 2, run: 'r2', node: 'new-node' }
const revision: PlanEvent = { key: 'v:1', at, actor: 'pm', kind: 'revision', revision: 1, reason: '初始版本' }
const first: Activity = { mode: 'latest', head: 'head1', older: 'before1', events: [event], added: 0 }
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }))
const signal = () => new AbortController().signal
afterEach(cleanup)

describe('project activity continuity', () => {
  it('reads only the requested historical run and never promotes it to the current review', async () => {
    const request = vi.fn(async (url: string) => {
      if (url.includes('/plans?')) return { ...page(), activity: first }
      if (url.endsWith('/delegations/task-one')) return { id: 'task-one', project_id: 'one', title: '开发', state: 'RUNNING' }
      if (url.endsWith('/runs')) return { runs: [{ id: 'r2', attempt: 2, state: 'RUNNING' }, { id: 'r1', attempt: 1, state: 'FAILED' }] }
      if (url.endsWith('/r1/result')) return { run_id: 'r1', summary: '首次执行中断' }
      if (url.endsWith('/artifacts')) return { artifacts: [] }
      if (url.endsWith('/audit')) return { events: [] }
      throw Error(url)
    })
    render(<ProjectWork request={request as RemoteRequest} actor={actor} project="one" room="team" initialId="plan-one" trajectory />)
    await screen.findByText('执行回执 · 执行失败')
    fireEvent.change(screen.getByLabelText('筛选轨迹类型'), { target: { value: '派单与运行' } })
    click(/第 1 次运行 · dev · old-node/)
    await screen.findByText('首次执行中断')
    expect(screen.getByText('历史运行 · 不作为当前验收依据')).toBeTruthy()
    expect(request.mock.calls.some(([path]) => path.includes('/r2/result'))).toBe(false)
    click('返回轨迹'); expect(screen.getByLabelText('项目轨迹时间线')).toBeTruthy()
    expect((screen.getByLabelText('筛选轨迹类型') as HTMLSelectElement).value).toBe('派单与运行')
  })

  it('merges older and live pages, deduplicates, filters and immediately removes revoked rows', async () => {
    const request = vi.fn().mockResolvedValueOnce({ ...page(), activity: first })
      .mockResolvedValueOnce({ ...scope, project: 'one', unchanged: true, activity: { mode: 'older', events: [event, revision], added: 0 } })
      .mockResolvedValueOnce({ ...scope, project: 'one', unchanged: true, activity: { mode: 'delta', head: 'head2', events: [progress], added: 1 } })
      .mockResolvedValueOnce({ ...page({ ...plan(), bindings: { A: { restricted: true } } }), snapshot: 'b'.repeat(64), activity: { mode: 'reset', head: 'head3', events: [progress, revision], added: 0 } })
    render(<ProjectWork request={request} actor={actor} project="one" initialId="plan-one" trajectory />)
    await screen.findByText('执行回执 · 执行失败'); click('加载更早动态')
    await screen.findByText('v1 · 初始版本')
    expect(screen.getAllByText('执行回执 · 执行失败')).toHaveLength(1)
    expect(request.mock.calls[1]![0]).toContain('before=before1')
    click('刷新计划'); await screen.findByText('新增 1 条动态')
    expect(request.mock.calls[2]![0]).toContain('after=head1')
    expect(request.mock.calls[2]![0]).toContain(`known=${stamp}`)
    fireEvent.change(screen.getByLabelText('筛选轨迹类型'), { target: { value: '进度' } })
    expect(screen.getByText('进度阻塞')).toBeTruthy(); expect(screen.queryByText('v1 · 初始版本')).toBeNull()
    expect(screen.getByText(/第 2 次运行 · dev · new-node/)).toBeTruthy()
    click('刷新计划'); await screen.findByText(/重新同步最近动态/)
    expect(screen.queryByText('进度阻塞')).toBeNull()
    expect(screen.getByLabelText('项目轨迹时间线').textContent).not.toMatch(/接口 one|dev|执行失败/)
  })

  it('clears offline work, rejects a late fetch, and sends only the head on reconnect', async () => {
    let resolve!: (value: unknown) => void
    const request = vi.fn().mockResolvedValueOnce({ ...page(), activity: first })
      .mockImplementationOnce(() => new Promise(r => { resolve = r }))
      .mockResolvedValueOnce({ ...page(), activity: { ...first, head: 'new', events: [progress, event], added: 1 } })
      .mockRejectedValueOnce(Error('访问已撤销'))
    render(<ProjectWork request={request} actor={actor} project="one" room="team" initialId="plan-one" trajectory />)
    await screen.findByText('执行回执 · 执行失败'); click('刷新计划')
    fireEvent(window, new Event('offline'))
    expect(screen.queryByText('交付 one')).toBeNull(); expect(screen.getByRole('alert').textContent).toMatch(/断开/)
    expect(request.mock.calls[1]![1].signal.aborted).toBe(true)
    fireEvent(window, new Event('online')); await screen.findByText('新增 1 条动态')
    expect(request.mock.calls[2]![0]).toContain('room=team&events=1&after=head1')
    expect(request.mock.calls[2]![0]).not.toContain('known=')
    resolve({ ...page(), activity: first })
    await waitFor(() => expect(screen.getByText('进度阻塞')).toBeTruthy())
    click('刷新计划'); await screen.findByText(/访问已撤销/)
    expect(screen.queryByText('进度阻塞')).toBeNull()
  })

  it('does not accept a mismatched snapshot, bad page, or old task after a grant change', async () => {
    const previous = { ...page(), activity: first }, params = new URLSearchParams({ id: 'plan-one', known: stamp, after: 'head1' })
    for (const extra of [{ user: 'someone' }, { snapshot: 'b'.repeat(64) }, { role: 'viewer' }]) {
      const request = vi.fn().mockResolvedValue({ ...scope, project: 'one', unchanged: true, ...extra })
      await expect(readPlans(request, 'one', params, signal(), actor, previous)).rejects.toThrow()
    }
    const p = plan(); p.bindings = { A: { restricted: true } }
    const delta: Activity = { mode: 'delta', head: 'next', events: [progress], added: 1 }
    expect(mergeActivity(p, delta, params, first)).toMatchObject({ added: 0, events: [] })
    expect(() => mergeActivity(p, delta, new URLSearchParams(), first)).toThrow('轨迹分页')
    expect(() => mergeActivity(p, { ...first, events: [{ ...event, at: 'invalid' }] }, params)).toThrow('记录无效')
  })
})

const directory = (ids: string[], offset: number, total: number) => ({ viewer: actor, projects: ids.map(id => ({ id, name: '同名项目', status: 'active' })), offset, total, hasMore: offset + ids.length < total })
describe('cross-project capacity', () => {
  it('bounds parallel reads, reports partial projects and ranks across directory pages', async () => {
    let active = 0, peak = 0
    const request = vi.fn(async (path: string) => {
      if (path.includes('/directory')) return path.includes('offset=0') ? directory(['one','no-access','empty','restricted'], 0, 5) : directory(['two'], 4, 5)
      const id = path.split('/')[4]!
      active++; peak = Math.max(peak, active); await Promise.resolve(); active--
      if (id === 'no-access') throw Error('无权限')
      if (id === 'empty') return { ...page(plan(id)), plans: [] }
      const p = plan(id); if (id === 'restricted') p.bindings = { A: { restricted: true } }
      return page(p)
    })
    const scan = await scanPortfolio(request as RemoteRequest, actor, 12, true, signal(), vi.fn())
    expect(peak).toBe(3); expect(scan.rows).toHaveLength(5)
    expect(scan.rows.filter(r => r.unavailable || r.limited)).toHaveLength(2)
    expect(scan.suggestions[0]?.priorityGap).toBe(true)
    expect(scan.suggestions[0]?.tasks.map(t => t.project)).toEqual(['two','one'])
    expect(JSON.stringify(scan)).not.toContain('通过')
  })
  it('rejects repeated pages or a changed viewer instead of mixing scopes', async () => {
    for (const second of [directory(['one'], 1, 2), { ...directory(['two'], 1, 2), viewer: { ...actor, userId: 'another' } }]) {
      const request = vi.fn().mockResolvedValueOnce(directory(['one'], 0, 2)).mockResolvedValueOnce(page()).mockResolvedValueOnce(second)
      await expect(scanPortfolio(request, actor, 0, true, signal(), vi.fn())).rejects.toThrow('变化')
      expect(request).toHaveBeenCalledTimes(3)
    }
  })
  it('opens the exact high-priority node, with a path back to the project list', async () => {
    const open = vi.fn()
    const request = vi.fn(async (path: string) => {
      if (path.includes('/directory')) return directory(path.includes('sort=name') ? ['one','two'] : ['one'], 0, 2)
      if (path.includes('/plans?')) return page(plan(path.split('/')[4]!))
      if (path.endsWith('/runs')) return { runs: [] }
      if (path.endsWith('/audit')) return { events: [] }
      if (path.endsWith('task-two')) return { id: 'task-two', title: '准确的任务', state: 'QUEUED', project_id: 'two' }
      throw Error(path)
    })
    const view = render(<ProjectPortfolio request={request as RemoteRequest} actor={actor} open={open} />)
    fireEvent.click(screen.getByText('项目组合与资源占用')); await screen.findByText(/1 个项目/)
    click('全部活跃项目'); fireEvent.click(await screen.findByText(/高优先级任务等待中/)); click(/接口 two/)
    expect(open).toHaveBeenCalledWith('two','plan-two','A')
    view.rerender(<DashboardSheet data={{ project: { id: 'two', status: 'active', realm: actor.realm }, yourRole: 'owner' }} workActor={actor}
      target={{ plan: 'plan-two', node: 'A' }} clusterReady request={request as RemoteRequest} close={vi.fn()} refresh={vi.fn()} lifecycle={vi.fn()} />)
    await screen.findByText('准确的任务')
    expect(within(screen.getByLabelText('执行轨迹与证据')).getByText('尚无验收记录')).toBeTruthy()
    click('返回任务'); click('全部计划'); await screen.findByText('交付 two')
    expect(request.mock.calls.some(([path]) => path.endsWith('/two/plans?offset=0'))).toBe(true)
  })
})
