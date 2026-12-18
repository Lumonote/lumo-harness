// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ApiError } from '../src/client/api.ts'
import { type RemoteRequest } from '../src/client/chat-remote-api.ts'
import { analyzePlan, blankNode, newPlan, readPlans, type Plan } from '../src/client/project-plan.ts'
import { recoveryQueue } from '../src/client/plan-recovery.tsx'
import { ProjectWork } from '../src/client/project-work.tsx'

const actor = { realm: 'r', userId: 'editor' }
const button = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement
const click = (name: string | RegExp) => fireEvent.click(button(name))
const field = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
const first = { id: 'run1', task_id: 'ta', realm: 'r', worker_id: 'user:old', scheduler_task_id: 'run1', assigned_node_id: 'west', attempt: 1, state: 'FAILED', failure_kind: 'node_lost' }
const second = { ...first, id: 'run2', scheduler_task_id: 'run2', attempt: 2, state: 'QUEUED', assigned_node_id: '', failure_kind: '' }
function example(): Plan {
  return { id: 'plan', source: 'draft', revision: 3, room: '', project: 'p', active: true, updated: '2026-12-15T15:00:00Z', owner: 'different',
    spec: { ...newPlan(), title: '联调上线', nodes: ['A','B','C','D','E','F','G'].map((id, i) => ({ ...blankNode(id), title: `任务${id}`, instruction: `执行${id}`, criteria: ['通过'],
      depends: i === 1 || i === 2 ? ['A'] : i === 3 ? ['B','C'] : [] })) },
    bindings: {
      A: { task: 'ta', run: 'run1', attempt: 1, worker: 'user:old', state: 'FAILED', business: 'EXECUTING', node: 'west' },
      E: { task: 'te', state: 'COMPLETED', business: 'IN_REVIEW' }, F: { restricted: true }, G: { issue: '暂无可用资源' },
    } }
}
const expected = { realm: 'r', user: 'editor', project: 'p', plan: 'plan', revision: 3, run: 'run1', attempt: 1, state: 'FAILED', worker: 'user:old', node: 'west', avoid_node: false }
function fixture() {
  const data = {
    plan: example(), role: 'editor', access: 'contributor', runs: [first],
    preview: { realm: 'r', user: 'editor', project: 'p', id: 'plan', revision: 3, task_id: 'ta', run_id: 'run1',
      candidates: [{ worker_id: 'user:new', display_name: '新同事', active_tasks: 2 }] },
  }
  const task = () => ({ id: 'ta', title: '接口联调', project_id: 'p', realm: 'r', access: data.access, state: data.runs[0]!.state,
    business_state: data.plan.bindings.A!.business, assignee_worker_id: data.runs[0]!.worker_id,
    scheduler_task_id: data.runs[0]!.id, assigned_node_id: data.runs[0]!.assigned_node_id })
  const advance = (worker = first.worker_id, state = 'QUEUED') => {
    const run = { ...second, worker_id: worker, state }
    data.plan.bindings.A = { ...data.plan.bindings.A, attempt: 2, run: 'run2', worker, state, business: 'ASSIGNED', node: '' }
    data.runs = [run, first]
    return { task: task(), run }
  }
  const write = vi.fn(async (body: { assignee_worker_id?: string }): Promise<unknown> => advance(body.assignee_worker_id))
  const request = vi.fn(async (path: string, init?: RequestInit) => {
    if (path.includes('/plans?')) return structuredClone({ plans: [data.plan], project: 'p', user: 'editor', realm: 'r', role: data.role, more: false, history: [] })
    if (path.endsWith('/plans') && init?.method === 'POST') return data.preview
    if (init?.method === 'POST') return write(JSON.parse(String(init.body)))
    if (path.endsWith('/delegations/ta')) return task()
    if (path.endsWith('/runs')) return { runs: data.runs }
    if (path.endsWith('/audit')) return { events: [{ event: 'reassigned', actor: 'other', created_at: data.plan.updated,
      detail: { reason: '节点维护', attempt: 2, from_worker_id: 'user:old', to_worker_id: 'user:new', avoid_node_id: 'west' } }] }
    if (path.endsWith('/artifacts')) return { artifacts: [] }
    throw new ApiError(404, {}, 'no result')
  })
  const view = (initialNode = 'A') => render(<ProjectWork actor={actor} request={request as RemoteRequest} project="p" initialId="plan" initialNode={initialNode} />)
  return { data, request, write, view, advance }
}
afterEach(cleanup)

describe('project branch recovery', () => {
  it('counts each stalled downstream once and separates review, placement and dependency waits', async () => {
    const f = fixture()
    const groups = recoveryQueue(analyzePlan(f.data.plan).rows)
    expect(groups.map(group => group.items.length)).toEqual([1,1,1,0,3])
    expect(groups[0]!.items[0]!.downstream).toBe(3)
    f.view(''); await screen.findByText('恢复'); click('恢复')
    expect(screen.queryByText('F · 任务F')).toBeNull()
    click(/A · 任务A.*3 项下游等待/u); await screen.findByText(/节点失联/)
    expect(document.activeElement).toBe(button('返回恢复'))
    expect(button(/第 1 次 · west/).dataset.tone).toBe('risk')
    expect(screen.getByText(/user:old → user:new · 避开 west · 节点维护/)).toBeTruthy()
    click('返回恢复'); expect(button('恢复').getAttribute('aria-pressed')).toBe('true')
    expect(document.activeElement).toBe(button('恢复'))
    expect(f.write).not.toHaveBeenCalled()
  })
  it('distinguishes submission, backoff, queue admission and legacy waits without retrying a live run', async () => {
    const f = fixture()
    f.advance()
    const b = f.data.plan.bindings.A!
    b.scheduling = 'pending'; b.avoid_node = 'west'
    f.data.plan.bindings.F = { ...b, restricted: true, avoid_node: 'private-node' }
    f.view(''); await screen.findByText('恢复'); click('恢复')
    expect(screen.getByText('等待调度 · 1')).toBeTruthy()
    expect(screen.queryByText(/private-node/)).toBeNull()
    click(/A · 任务A.*本次避开节点 west.*等待提交调度/u)
    await screen.findByText('等待提交调度 · 本次避开节点 west')
    b.scheduling = 'deferred'; click('刷新计划')
    await screen.findByText('调度请求发送失败，将自动重试 · 本次避开节点 west')
    expect(screen.queryByText('重试当前任务')).toBeNull()
    b.scheduling = 'queued'; click('刷新计划')
    await screen.findByText('调度器已接收，等待可用节点 · 本次避开节点 west')
    click(/第 1 次/); await screen.findByText(/历史运行/)
    expect(screen.getByLabelText('执行轨迹与证据').textContent).not.toMatch(/本次避开节点|调度器已接收|旧节点可能/)
    delete b.scheduling; delete b.avoid_node; click('刷新计划')
    await screen.findByText('等待节点调度')
    click(/第 2 次/); await screen.findByText('接口联调')
    expect(screen.getByLabelText('执行轨迹与证据').textContent).toContain('等待节点调度')
    expect(f.write).not.toHaveBeenCalled()
  })
  it.each([['node_lost', '节点失联'], ['orphaned', '执行停滞，调度器已回收'], ['scheduler_failed','调度失败']] as const)(
    'labels %s and shows only approved failure details and the affected attempt', async (kind, label) => {
      const f = fixture()
      f.data.plan.bindings.A!.failure_kind = kind
      Object.assign(f.data.runs[0]!, { failure_kind: kind, last_error: 'private-internal-error' })
      const request: RemoteRequest = async <T,>(path: string, init?: RequestInit) => (path.endsWith('/audit')
        ? { events: [{ event: 'scheduler_failed', actor: 'scheduler', created_at: f.data.plan.updated,
          detail: { failure_kind: kind, run_id: 'run1', attempt: 1, scheduler_attempt: 3, node_id: 'west', reason: 'private-reason' } }] }
        : await f.request(path, init)) as T
      render(<ProjectWork actor={actor} request={request} project="p" initialId="plan" initialNode="A" />)
      await screen.findByText('重试当前任务')
      expect(screen.getByText(`执行失败 · ${label}`)).toBeTruthy()
      expect(screen.getByText(new RegExp(`${label} · 第 1 次运行 · run1 · west · 第 3 次调度`))).toBeTruthy()
      expect(screen.getByLabelText('执行轨迹与证据').textContent).not.toMatch(/执行中|private-|scheduler_failed/)
      expect(!!screen.queryByText(/恢复前请确认旧任务已停止/)).toBe(kind !== 'scheduler_failed')
    })
  it('does not attach a stale scheduling decision to the new attempt', async () => {
    const f = fixture()
    f.advance()
    Object.assign(f.data.plan.bindings.A!, { scheduling: 'deferred', run: 'other', avoid_node: 'west' })
    f.view(); await screen.findByText('接口联调')
    expect(screen.getByLabelText('执行轨迹与证据').textContent).not.toMatch(/自动重试|本次避开节点/)
  })
  it.each([{ scheduling: 'unknown' }, { scheduling: 'deferred', node: 'east' }, { avoid_node: [] }, { failure_kind: {} }])(
    'rejects malformed scheduling metadata %j', async fields => {
      const f = fixture()
      f.advance()
      Object.assign(f.data.plan.bindings.A!, fields)
      await expect(readPlans(f.request as RemoteRequest, 'p', new URLSearchParams(), new AbortController().signal, actor)).rejects.toThrow('计划执行记录无效')
    })
  it('submits exactly the viewed run and authenticated editor, preserves history, and requires a reason', async () => {
    const f = fixture(); f.view(); await screen.findByText('重试当前任务'); click('重试当前任务')
    field('恢复原因', '   '); expect(button('确认重试').disabled).toBe(true)
    field('恢复原因', '  节点断开  '); fireEvent.click(screen.getByLabelText('本次避开节点 west'))
    expect(f.write).not.toHaveBeenCalled(); click('确认重试')
    await screen.findByText(/已创建第 2 次运行/); await screen.findByRole('button', { name: /第 2 次.*当前/ })
    expect(f.write).toHaveBeenCalledExactlyOnceWith({ reason: '节点断开', expected: { ...expected, avoid_node: true } })
    click(/第 1 次/); await screen.findByText(/历史运行/); expect(screen.queryByText('重试当前任务')).toBeNull()
    expect(f.request.mock.calls.some(([path]) => path.endsWith('/ta/retry'))).toBe(true)
  })
  it('previews the real task and sends only a selected replacement; cancel discards selections', async () => {
    const f = fixture(); f.view(); await screen.findByText('改派其他执行者'); click('改派其他执行者')
    await screen.findByText(/新同事/); field('接手人','user:new'); field('恢复原因','取消前的草稿'); click('取消')
    expect(f.write).not.toHaveBeenCalled(); click('改派其他执行者'); await screen.findByText(/新同事/)
    expect((screen.getByLabelText('恢复原因') as HTMLTextAreaElement).value).toBe('')
    field('恢复原因','交接'); expect(button('确认改派').disabled).toBe(true); field('接手人','user:new')
    expect(screen.getByText('执行者将从 user:old 改为 user:new')).toBeTruthy()
    click('确认改派')
    await screen.findByText(/已创建第 2 次运行 · user:new/)
    const preview = f.request.mock.calls.find(([path]) => path.endsWith('/plans'))!
    expect(JSON.parse(String(preview[1]?.body))).toEqual({ action: 'recovery_preview', expected_realm: 'r', expected_user: 'editor', id: 'plan', expected: 3, task_id: 'ta', run_id: 'run1' })
    expect(f.write).toHaveBeenCalledExactlyOnceWith({ expected, reason: '交接', assignee_worker_id: 'user:new' })
    expect(f.request.mock.calls.some(([path]) => path.endsWith('/ta/reassign'))).toBe(true)
  })
  it('refuses a stale candidate list and allows an explicit refresh', async () => {
    const f = fixture(); f.data.preview.run_id = 'another'; f.view(); await screen.findByText('改派其他执行者'); click('改派其他执行者')
    await screen.findByText(/无法核对接手人/); expect(button('确认改派').disabled).toBe(true)
    f.data.preview.run_id = 'run1'; click('重新匹配'); await screen.findByText(/新同事/); expect(f.write).not.toHaveBeenCalled()
  })
  it.each(['viewer','read-only task','inconsistent','accepted','review','missing run','active'])('does not offer recovery for %s', async kind => {
    const f = fixture(), b = f.data.plan.bindings.A!
    if (kind === 'viewer') f.data.role = 'viewer'
    if (kind === 'read-only task') f.data.access = 'viewer'
    if (kind === 'inconsistent') f.data.runs = [{ ...first, assigned_node_id: 'east' }]
    if (kind === 'accepted') b.business = 'DONE'
    if (kind === 'review') b.business = 'IN_REVIEW'
    if (kind === 'missing run') delete b.run
    if (kind === 'active') { b.state = 'RUNNING'; f.data.runs = [{ ...first, state: 'RUNNING' }] }
    f.view(); await screen.findByText('接口联调')
    if (kind === 'accepted') expect(screen.getByText('执行失败 · 验收状态待核对')).toBeTruthy()
    expect(screen.queryByText('重试当前任务')).toBeNull(); expect(screen.queryByText('改派其他执行者')).toBeNull()
  })
  it.each([
    ['recovery_effects_unresolved', /可信交付记录.*旧任务已停止.*外部操作/],
    ['recovery_capacity', /并发上限/],
    ['recovery_owner_review', /项目负责人.*巡检与报告.*批准本次恢复/],
    ['recovery_budget', /预算上限/],
    ['recovery_member', /执行者已不可用/],
  ] as const)('explains %s and refreshes the evidence without replaying', async (code, message) => {
    const f = fixture()
    f.write.mockRejectedValueOnce(new ApiError(409, { error: code }, 'private-detail'))
    f.view(); await screen.findByText('重试当前任务'); click('重试当前任务'); field('恢复原因','恢复'); click('确认重试')
    await screen.findByText(message); await screen.findByText('重试当前任务')
    expect(screen.getByRole('alert').textContent).not.toContain('private-detail')
    expect(f.request.mock.calls.filter(([path]) => path.endsWith('/runs'))).toHaveLength(2)
    expect(f.write).toHaveBeenCalledTimes(1)
  })
  it.each(['conflict','lost','malformed'])('rereads without automatically replaying after %s', async kind => {
    const f = fixture(); f.view(); await screen.findByText('重试当前任务'); click('重试当前任务'); field('恢复原因','测试')
    f.write.mockImplementationOnce(async () => {
      const newer = f.advance('user:new', 'FAILED')
      if (kind === 'conflict') throw new ApiError(409, {}, 'conflict')
      if (kind === 'lost') throw Error('网络断开')
      return newer // Wrong worker for a retry.
    })
    click('确认重试'); await screen.findByText(kind === 'conflict' ? /派单条件已变化/ : /未自动重发/)
    await screen.findByRole('button', { name: /第 2 次.*当前/ }); expect(screen.queryByText(/已创建第/)).toBeNull()
    expect(f.write).toHaveBeenCalledTimes(1); expect(screen.queryByText('确认重试')).toBeNull()
  })
  it('cancels confirmation on an external attempt change even when timestamp and state do not advance', async () => {
    const f = fixture(); f.view(); await screen.findByText('重试当前任务'); click('重试当前任务'); field('恢复原因','旧设备')
    f.advance('user:new','FAILED'); click('刷新计划'); await screen.findByRole('button', { name: /第 2 次.*当前/ })
    expect(screen.queryByText('确认重试')).toBeNull(); click('重试当前任务'); expect(button('确认重试').disabled).toBe(true)
  })
  it('ignores the old response after permission revocation and prevents overlapping writes', async () => {
    const f = fixture(); let resolve!: (response: unknown) => void
    f.write.mockImplementationOnce(() => new Promise(done => { resolve = done }))
    f.view(); await screen.findByText('重试当前任务'); click('重试当前任务'); field('恢复原因','重试'); click('确认重试'); click('提交中…')
    expect(f.write).toHaveBeenCalledTimes(1); f.data.role = 'viewer'; click('刷新计划'); await screen.findByText(/只读 ·/)
    await act(async () => resolve({})); expect(screen.queryByText(/未能确认/)).toBeNull()
    expect(f.request.mock.calls.find(([path]) => path.endsWith('/retry'))![1]!.signal!.aborted).toBe(true)
  })
  it('invalidates an open confirmation after revision change and rejects malformed bindings', async () => {
    const f = fixture(); f.view(); await screen.findByText('重试当前任务'); click('重试当前任务'); field('恢复原因','旧版'); f.data.plan.revision++
    click('刷新计划'); await waitFor(() => expect(screen.queryByText('确认重试')).toBeNull())
    f.data.plan.bindings.A!.run = '../other'
    await expect(readPlans(f.request as RemoteRequest, 'p', new URLSearchParams(), new AbortController().signal, actor)).rejects.toThrow('计划执行记录无效')
  })
})
