// @vitest-environment jsdom
import type { IncomingMessage, ServerResponse } from 'node:http'
import { afterEach, expect, it, vi } from 'vitest'
import { ProjectDeliveries } from '../src/client/project-deliveries.tsx'
import { PlanEvidence } from '../src/client/plan-evidence.tsx'
import { api } from '../src/client/api.ts'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { collaborationRoute } from '../src/collaboration-api.ts'
import { analyzePlan, blankNode, newPlan, type Plan } from '../src/client/project-plan.ts'
import { deliveryExport, deliveryReport, readDelivery, retrospectiveDraft, type DeliveryItem } from '../src/client/delivery-report.ts'
import { PlanDelivery } from '../src/client/plan-delivery.tsx'
import { compareVersions } from '../src/client/delivery-versions.tsx'
import type { ExecutionSnapshot, RemoteRequest } from '../src/client/chat-remote-api.ts'

const actor = { userId: 'u', realm: 'r' }
const one = '1'.repeat(64), two = '2'.repeat(64)
function sample() {
  const plan: Plan = {
    id: 'plan', source: 'draft', room: '', project: 'p', owner: 'u', revision: 2, active: true, updated: '2026-12-14T00:00:00Z',
    spec: { ...newPlan(), title: '上线', nodes: ['a', 'b', 'private', 'c'].map(id => ({ ...blankNode(id),
      title: '任务' + id, instruction: '不应导出的提示词', criteria: ['无回归'], skills: ['测试'], due: '2026-12-15', milestone: '发布' })) },
    bindings: {
      a: { task: 'ta', run: 'ra', worker: 'agent:a', attempt: 2, state: 'COMPLETED', business: 'DONE', cost: 0 },
      b: { task: 'tb', run: 'rb', worker: 'agent:b', attempt: 1, state: 'COMPLETED', business: 'IN_REVIEW' },
      private: { restricted: true, cost: 999, task: 'private-task', run: 'private-run' },
    },
  }
  const items: DeliveryItem[] = [
    { node: 'a', task: 'ta', run: 'ra', worker: 'agent:a', attempt: 2, state: 'COMPLETED', business: 'DONE', receipt: 'COMPLETED',
      manifest: one, gate: 'pass', gate_at: '2026-12-16T01:00:00Z', reviewer: 'u2', actor: 'owner', entries: 1,
      files: [{ name: 'report.md', source: 'file', sha256: one }, { name: 'src/x.ts', source: 'repository', repository: 'a/b', base: one, sha256: one }] },
    { node: 'b', task: 'tb', run: 'rb', worker: 'agent:b', attempt: 1, state: 'COMPLETED', business: 'IN_REVIEW', receipt: 'COMPLETED',
      entries: 1, files: [{ name: 'REPORT.md', source: 'artifact', sha256: two }, { name: 'src/x.ts', source: 'repository', repository: 'other/b', base: one, sha256: two }] },
  ]
  const rows = analyzePlan(plan, new Date('2026-12-15T12:00:00Z')).rows
  const response = { id: plan.id, project: plan.project, realm: actor.realm, user: actor.userId, revision: plan.revision, items }
  return { plan, rows, items, response }
}

afterEach(cleanup)

it('projects authorized nodes, preserves unmetered costs and never infers acceptance from execution', () => {
  const { plan, rows, items } = sample()
  const report = deliveryReport(rows, items)
  expect(report.tasks.map(t => t.coverage)).toEqual([100, 20, 0])
  expect(report.milestones).toEqual([{ name: '发布', total: 3, accepted: 1, measured: 1, cost: 0, overdue: 1, retries: 1 }])
  expect(report.workers[0]?.recommendation).toContain('测试')
  expect(report.workers[1]?.recommendation).toContain('等待')
  expect(report.clashes).toEqual([{ name: 'report.md', nodes: ['a', 'b'], versions: 2 }])
  for (const draft of [deliveryExport(plan, report), retrospectiveDraft(plan, report)]) {
    expect(draft).not.toContain('private')
    expect(draft).not.toContain('不应导出的提示词')
  }
  const output = JSON.parse(deliveryExport(plan, report))
  expect(output.tasks[1].attributed_usd).toBeNull()
  expect(output.tasks[0].evidence.files[0].sha256).toBe(one)
  expect(output.tasks[0].evidence.reviewer).toBe('u2')
  expect(output.restricted).toBe(true)
})

it('distinguishes repositories, identical outputs, withdrawn artifacts and repeated run attempts', () => {
  const { rows, items } = sample()
  items[1]!.files[0]!.sha256 = one
  expect(deliveryReport(rows, items).clashes).toEqual([])
  items[1]!.files[1]!.repository = 'a/b'
  expect(deliveryReport(rows, items).clashes[0]?.name).toBe('a/b/src/x.ts')
  items[1]!.attempt = 2
  expect(deliveryReport(rows, items).clashes).toEqual([])
  expect(deliveryReport(rows, items).tasks[1]?.coverage).toBe(0)
})

it('rejects mismatched user, project, duplicate rows, stale runs, invalid digests and incomplete reviews', async () => {
  const { plan, response, items } = sample()
  for (const data of [{ ...response, user: 'v' }, { ...response, realm: 'other' }, { ...response, id: 'other' },
    { ...response, project: 'else' }, { ...response, revision: 1 }, { ...response, items: [items[0], items[0]] },
    ...[{ run: 'prior' }, { actor: undefined }, { worker: 'other' }, { manifest: 'unknown' }, { gate_at: 'bad' }, { state: 'FAILED' }, { node: 'private' }].map(patch =>
      ({ ...response, items: [{ ...items[0], ...patch }, items[1]] }))]) {
    await expect(readDelivery(vi.fn().mockResolvedValue(data), plan, actor, new AbortController().signal)).rejects.toThrow()
  }
})

it('uses one batched GET, links matching files to current tasks, rechecks access before draft and clears on revocation', async () => {
  const { plan, rows, response } = sample()
  const req = vi.fn().mockResolvedValue(response), analyze = vi.fn(), inspect = vi.fn()
  render(<PlanDelivery actor={actor} plan={plan} rows={rows} request={req} inspect={inspect} analyze={analyze}/>)
  await screen.findByText('交付核对')
  expect(req).toHaveBeenCalledTimes(1)
  expect(req.mock.calls[0]?.[0]).toBe('/lumo/api/projects/p/plans?id=plan&delivery=1')
  fireEvent.click(screen.getByText('成果文件'))
  fireEvent.change(screen.getByLabelText('查找交付'), { target: { value: 'a/b/src' } })
  fireEvent.click(screen.getByText('a/b/src/x.ts'))
  expect(inspect).toHaveBeenCalledWith('a')
  fireEvent.click(screen.getByText('起草复盘与知识候选'))
  await waitFor(() => expect(analyze).toHaveBeenCalledTimes(1))
  req.mockRejectedValue(new Error('撤权'))
  fireEvent.click(screen.getByText('起草复盘与知识候选'))
  await screen.findByRole('alert')
  expect(screen.queryByText('a/b/src/x.ts')).toBeNull()
  expect(analyze).toHaveBeenCalledTimes(1)
  expect(req).toHaveBeenCalledTimes(3)
})

it('drops delayed reads from a prior account before showing the current report', async () => {
  const { plan, rows, response } = sample()
  let resolve!: (value: unknown) => void
  const request = vi.fn().mockReturnValueOnce(new Promise(done => { resolve = done })).mockRejectedValue(new Error('denied'))
  const props = { plan, rows, actor, request: request as RemoteRequest, inspect: vi.fn() }
  const { rerender } = render(<PlanDelivery {...props}/>)
  rerender(<PlanDelivery {...props} actor={{ realm: 'r', userId: 'other' }}/>)
  await screen.findByRole('alert')
  await act(async () => resolve(response))
  expect(screen.queryByText('交付核对')).toBeNull()
  expect(request.mock.calls[0]?.[1].signal.aborted).toBe(true)
})

it('compares historical file contents without disclosing raw text or confusing generated patch names', () => {
  const snapshot = (path: string, sha256: string) => ({
    artifacts: [{ id: 'x', name: 'a', sha256 }], result: { files: [{ name: 'change.json', text: JSON.stringify({ path, after: 'private' }) }],
      review_scope: 'platform-closed-repository-v1' },
  } as ExecutionSnapshot)
  const changes = compareVersions(snapshot('src/a', one), snapshot('src/b', two))
  expect(changes.map(c => c.state)).toEqual(expect.arrayContaining(['新增', '本次未列出', '内容变更']))
  expect(JSON.stringify(changes)).not.toContain('private')
  expect(() => compareVersions(snapshot('src/a', ''), snapshot('src/a', one))).toThrow()
})

it('proxies the scoped delivery query without forwarding caller-selected task IDs or user', async () => {
  const forward = vi.fn()
  await collaborationRoute({ url: '/lumo/api/projects/p/plans?delivery=1&id=a&user=b&task=private', method: 'GET' } as IncomingMessage, {} as ServerResponse,
    { forward, reject: vi.fn(), readBody: vi.fn() })
  expect(forward).toHaveBeenCalledWith('/v1/projects/p/plans?id=a&delivery=1', 'GET', undefined)
})

it('searches across plans within one project page, opens a matching node and clears the page on disconnection', async () => {
  const { items } = sample()
  const data = { user: 'u', realm: 'r', project: 'p', offset: 0, limit: 4, more: false, plans: [
    { id: 'plan', title: '一期', revision: 3, limited: true, titles: { a: '接口' }, items: [items[0]] },
    { id: 'other', title: '二期', revision: 1, limited: false, titles: { b: '联调' }, items: [items[1]] },
  ] }
  const request = vi.fn().mockResolvedValue(data), open = vi.fn()
  render(<ProjectDeliveries request={request} actor={actor} project="p" open={open}/>)
  expect(await screen.findByText('受限任务未列出')).toBeTruthy()
  expect(request).toHaveBeenCalledTimes(1)
  expect(request.mock.calls[0]?.[0]).toBe('/lumo/api/projects/p/plans?offset=0&delivery=page')
  fireEvent.change(screen.getByLabelText('查找本页成果'), { target: { value: '二期' } })
  expect(screen.queryByText('report.md')).toBeNull()
  fireEvent.click(screen.getByText('REPORT.md'))
  expect(open).toHaveBeenCalledWith('other', 'b')
  fireEvent.click(screen.getByLabelText('仅已验收'))
  expect(screen.queryByText('REPORT.md')).toBeNull()
  fireEvent.click(screen.getByLabelText('仅已验收'))
  act(() => { window.dispatchEvent(new Event('offline')) })
  expect(screen.queryByText('REPORT.md')).toBeNull()
  request.mockResolvedValueOnce({ ...data, user: 'other' })
  fireEvent.click(screen.getByText('重新核对'))
  await screen.findByText(/读取失败或权限已变化/)
  expect(screen.queryByText('REPORT.md')).toBeNull()
})

it('opens existing memory controls only for the currently accepted run and keeps promotion user-initiated', async () => {
  const { plan, rows } = sample()
  const run = { id: 'ra', task_id: 'ta', worker_id: 'agent:a', attempt: 2, state: 'COMPLETED', realm: 'r', scheduler_task_id: 'ra' }
  const task = { id: 'ta', title: '接口', project_id: 'p', realm: 'r', state: 'COMPLETED', business_state: 'DONE', assignee_worker_id: 'agent:a', scheduler_task_id: 'ra' }
  const fetch = vi.fn(async (path: string) => {
    const json = (data: unknown) => new Response(JSON.stringify(data))
    if (path.endsWith('delegations/ta')) return json(task)
    if (path.endsWith('/runs')) return json({ runs: [run, { ...run, id: 'old', attempt: 1 }] })
    if (path.endsWith('/audit')) return json({ events: [] })
    if (path.endsWith('/result')) return json({ task_id: 'ta', run_id: path.includes('/old/') ? 'old' : 'ra', state: 'COMPLETED', summary: '已完成' })
    if (path.endsWith('/artifacts')) return json({ artifacts: [] })
    if (path.includes('/memories')) return json({ memories: [], next_cursor: '' })
    if (path.endsWith('/workers')) return json({ workers: [] })
    return new Response('', { status: 404 })
  })
  vi.stubGlobal('fetch', fetch)
  try {
    render(<PlanEvidence request={api} actor={actor} plan={plan} row={rows[0]!} task="ta" editable refresh={vi.fn()} open={vi.fn()} />)
    fireEvent.click(await screen.findByText('复用为项目记忆'))
    expect(await screen.findByText('从产出创建候选')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /第 1 次/ }))
    await screen.findByText('历史运行 · 不作为当前验收依据')
    expect(screen.queryByText('复用为项目记忆')).toBeNull()
    expect(fetch.mock.calls.some(args => (args as unknown as [string, RequestInit])[1]?.method === 'POST')).toBe(false)
  } finally { vi.unstubAllGlobals() }
})

it('keeps warnings, guidance and overlapping cost categories tied to the authorized attempt', () => {
  const { plan, rows, items } = sample()
  Object.assign(rows[0]!.b, { cost:2, run_cost:1.25, retry_cost:1.25, failed_cost:0.75 })
  items[0]!.truncated = true
  items[1]!.gate = 'reject-batch'
  const report = deliveryReport(rows,items)
  const exported = JSON.parse(deliveryExport(plan,report))
  expect(exported.tasks[0]).toMatchObject({ attributed_usd:2, current_run_usd:1.25,retry_usd:1.25,failed_usd:0.75 })
  expect(exported.tasks[0].quality_warnings.join()).toMatch(/截断.*同名/)
  expect(exported.tasks[1].evidence_next_steps.join()).toContain('退回')
  expect(exported.tasks[2].evidence_next_steps.join()).toContain('先分派')
  items[0]!.run='previous'
  const changed=deliveryReport(rows,items)
  expect(changed.tasks[0]!.item).toBeUndefined()
  expect(changed.tasks[0]!.warnings.join()).not.toContain('截断')
  expect(changed.clashes).toEqual([])
})

function pricedDelivery() {
  const data = sample()
  data.items[0]!.costs = {
    available: true, attempts: 2, usd: 0.7, current_usd: 0.4, failed_usd: 0.25, retry_usd: 0.4, task_only_usd: 0.05, tokens: 600,
    runs: [
      { run: 'ra', attempt: 2, worker: 'agent:a', state: 'COMPLETED', usd: 0.4, tokens: 500, source: 'trace' },
      { run: 'old', attempt: 1, worker: 'agent:original', state: 'FAILED', usd: 0.25, tokens: 100, source: 'session' },
    ],
  }
  data.items[1]!.costs = {
    available: true, attempts: 1, usd: null, current_usd: null, failed_usd: null, retry_usd: null, task_only_usd: null, tokens: null,
    runs: [{ run: 'rb', attempt: 1, worker: 'agent:b', state: 'COMPLETED', usd: null, tokens: null, source: 'shared_task' }],
  }
  return data
}

it('exports only authorized worker history and keeps task-only amounts separate from attempts', async () => {
  const { plan, rows, response, items } = pricedDelivery()
  Object.assign(items[0]!.costs!.runs![1]!, { session_ref: 'internal-session' })
  const fresh = await readDelivery(vi.fn().mockResolvedValue(response), plan, actor, new AbortController().signal)
  const report = deliveryReport(rows, fresh)
  expect(report.milestones[0]?.cost).toBe(0.7)
  expect(report.costs).toMatchObject({ usd: 0.7, task_only_usd: 0.05, measured_tasks: 1, measured_runs: 2 })
  expect(report.costs.tasks).toHaveLength(2)
  expect(report.costs.workers).toMatchObject([
    { worker: 'agent:a', usd: 0.4, tokens: 500, failed_usd: null, retry_usd: 0.4 },
    { worker: 'agent:original', usd: 0.25, tokens: 100, failed_usd: 0.25 },
    { worker: 'agent:b', usd: null, measured: 0 },
  ])
  expect(rows[0]!.b.cost).toBe(0)
  const output = deliveryExport(plan, report)
  expect(output).not.toMatch(/private|internal-session/)
  expect(JSON.parse(output).cost_analysis.runs).toHaveLength(3)
  expect(JSON.parse(output).tasks[0].attributed_usd).toBe(0.7)
})

it('refuses stale or inconsistent costs, duplicate run IDs and fabricated zeroes', async () => {
  for (const patch of [{ usd: 0 }, { worker: 'other' }, { tokens: -1 }, { attempt: 1 }, { run: 'old' }, { source: 'unknown' }]) {
    const { plan, response, items } = pricedDelivery()
    Object.assign(items[0]!.costs!.runs![0]!, patch)
    await expect(readDelivery(vi.fn().mockResolvedValue(response), plan, actor, new AbortController().signal)).rejects.toThrow()
  }
  const { plan, response, items } = pricedDelivery()
  items[0]!.costs!.runs![1]!.run = 'rb'
  await expect(readDelivery(vi.fn().mockResolvedValue(response), plan, actor, new AbortController().signal)).rejects.toThrow()
  items[0]!.costs!.runs![1]!.run = 'old'
  items[0]!.costs!.usd = 1.4
  await expect(readDelivery(vi.fn().mockResolvedValue(response), plan, actor, new AbortController().signal)).rejects.toThrow()
})

it('clears stale plan totals when the ledger is unavailable and never assumes a previous worker on legacy servers', async () => {
  const { plan, rows, response, items } = sample()
  rows[0]!.b.cost = 90
  rows[0]!.b.run_cost = 0.125
  const before = deliveryReport(rows, items)
  expect(before.costs.workers[0]?.usd).toBe(0.125)
  expect(before.costs.tasks[0]?.scope).toBe('legacy')
  items[0]!.costs = { available: false, attempts: 0, runs: null, usd: null, current_usd: null, retry_usd: null, failed_usd: null, task_only_usd: null, tokens: null }
  const after = deliveryReport(rows, await readDelivery(vi.fn().mockResolvedValue(response), plan, actor, new AbortController().signal))
  expect(after.costs.usd).toBeNull()
  expect(after.costs.measured_runs).toBe(0)
  expect(after.costs.tasks[0]?.scope).toBe('unavailable')
})

it('compares task, run and actual worker costs and allows inspecting the related task', async () => {
  const { plan, rows, response } = pricedDelivery()
  const inspect = vi.fn()
  render(<PlanDelivery actor={actor} plan={plan} rows={rows} request={vi.fn().mockResolvedValue(response)} inspect={inspect} />)
  fireEvent.click(await screen.findByText('计划费用分析'))
  await screen.findByText('任务已计量 1 / 2')
  await screen.findByText('可见运行已计量 2 / 3')
  fireEvent.click(screen.getByText('按运行'))
  await screen.findByText(/跨任务共用会话/)
  fireEvent.change(screen.getByLabelText('筛选费用明细'), { target: { value: 'original' } })
  fireEvent.click(screen.getByRole('button', { name: /核对费用依据 a · 第 1 次/ }))
  expect(inspect).toHaveBeenCalledWith('a')
  fireEvent.click(screen.getByText('按执行者'))
  expect(screen.getByText('agent:original')).toBeTruthy()
  expect(screen.getByText('$0.2500')).toBeTruthy()
})
