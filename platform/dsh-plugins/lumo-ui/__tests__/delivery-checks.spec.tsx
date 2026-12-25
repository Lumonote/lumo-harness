// @vitest-environment jsdom
import { createHash, webcrypto } from 'node:crypto'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { analyzePlan, blankNode, newPlan, type Plan } from '../src/client/project-plan.ts'
import { deliveryExport, deliveryReport, readDelivery, retrospectiveDraft, type DeliveryItem } from '../src/client/delivery-report.ts'
import { PlanDelivery } from '../src/client/plan-delivery.tsx'

const actor = { realm: 'r', userId: 'owner' }
const sha = '1'.repeat(40), digest = '2'.repeat(64)
const url = 'https://github.com/owner/ui/actions/runs/423/attempts/2'
const passed = { state: 'passed', required: true, repository: 'owner/ui', tested_sha: sha,
  scope: 'github_push_head', combination_state: 'unsupported', current_head_sha: sha, ci_run_id: '423', ci_attempt: 2, policy_revision: '1',
  checked_at: '2026-12-22T06:00:00Z', url, checks: [{ name: 'Playwright', state: 'passed' }] } as const

function fixture() {
  const plan: Plan = {
    id: 'plan', revision: 1, project: 'p', owner: 'owner', active: true, updated: '2026-12-22T04:00:00Z', source: 'draft', room: '',
    spec: { ...newPlan(), nodes: [{ ...blankNode('web'), title: '移动端布局', criteria: ['宽度 390 CSS px'] }] },
    bindings: { web: { task: 'task', worker: 'agent:web', run: 'run', attempt: 3, state: 'COMPLETED', business: 'DONE' } },
  }
  const item: DeliveryItem = {
    node: 'web', task: 'task', run: 'run', attempt: 3, worker: 'agent:web', state: 'COMPLETED', business: 'DONE',
    receipt: 'COMPLETED', manifest: digest, gate: 'pass', actor: 'owner', reviewer: 'reviewer', gate_at: plan.updated, entries: 1,
    files: [{ source: 'repository', name: 'src/ui.tsx', repository: 'owner/ui', base: 'c'.repeat(40), sha256: digest }],
    publication: 'draft',
  }
  const response = { id: 'plan', revision: 1, project: 'p', realm: 'r', user: 'owner', items: [item] }
  const rows = analyzePlan(plan).rows
  return { plan, rows, item, response }
}

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it('keeps all five internal proofs, external checks and draft publication independent on older servers', async () => {
  const { plan, rows, response } = fixture()
  render(<PlanDelivery actor={actor} plan={plan} rows={rows} request={vi.fn().mockResolvedValue(response)} inspect={vi.fn()}/>)
  await screen.findByText('交付核对')
  expect(screen.getByLabelText('内部证据完整度').getAttribute('value')).toBe('100')
  expect(screen.getByText('代码验证 · 未验证')).toBeTruthy()
  expect(screen.getByText(/已有草稿 PR/)).toBeTruthy()
  expect(screen.queryByText(/代码验证 · 通过/)).toBeNull()
})

it('exports only current, public fields and labels stale/failed checks in the retrospective', async () => {
  const { plan, rows, response, item } = fixture()
  for (const [patch, expected] of [
    [{}, 'passed'],
    [{ current_head_sha: '3'.repeat(40) }, 'stale'],
    [{ repository: 'other/private' }, 'unverified'],
    [{ scope: 'other' }, 'unverified'],
    [{ combination_state: undefined }, 'unverified'],
    [{ policy_revision: 'v1' }, 'unverified'],
    [{ url: 'https://github.com/other/ui/actions/runs/423/attempts/2' }, 'unverified'],
    [{ checks: [] }, 'unverified'],
    [{ checks: [{ name: 'Playwright', state: 'missing' }] }, 'unverified'],
    [{ ci_attempt: 0 }, 'unverified'],
    [{ state: 'failed', checks: [{ name: 'Playwright', state: 'failed' }] }, 'failed'],
    [{ state: 'forbidden' }, 'forbidden'],
  ] as const) {
    const payload = { ...response, items: [{ ...item, verification: { ...passed, ...patch, token: 'private-token' } }] }
    const items = await readDelivery(vi.fn().mockResolvedValue(payload), plan, actor, new AbortController().signal)
    const report = deliveryReport(rows, items)
    const raw = deliveryExport(plan, report)
    const result = JSON.parse(raw).tasks[0]
    expect(result.evidence_coverage_percent).toBe(100)
    expect(result.verification.state).toBe(expected)
    if (expected === 'passed') {
      expect(result.verification.scope).toBe('github_push_head')
      expect(result.verification.combination_state).toBe('unsupported')
    }
    expect(raw).not.toContain('private')
    if (expected === 'forbidden') expect(raw).not.toContain('Playwright')
    expect(retrospectiveDraft(plan, report)).toContain('"verification":"' + expected + '"')
    expect(retrospectiveDraft(plan, report)).not.toContain(url)
  }
})

it('does not publish a checked result across a changed head, account, attempt, or disconnection', async () => {
  const { plan, rows, response, item } = fixture()
  const payload = (verification: unknown) => ({ ...response, items: [{ ...item, verification }] })
  const request = vi.fn().mockResolvedValueOnce(payload(passed))
  const props = { actor, plan, rows, request, inspect: vi.fn() }
  const { rerender } = render(<PlanDelivery {...props}/>)
  await screen.findByText('代码验证 · 通过（单仓分支）')
  expect(screen.getByText(/未覆盖合并队列或跨仓组合候选/)).toBeTruthy()
  expect(screen.getByText('查看 CI 记录').getAttribute('href')).toBe(url)
  expect(screen.getByText('Playwright')).toBeTruthy()
  request.mockResolvedValueOnce(payload({ ...passed, current_head_sha: '3'.repeat(40) }))
  fireEvent.click(screen.getByText('核对交付'))
  await screen.findByText('代码验证 · 已过期')
  expect(screen.queryByText(/代码验证 · 通过/)).toBeNull()
  act(() => window.dispatchEvent(new Event('offline')))
  expect(screen.queryByText('代码验证 · 已过期')).toBeNull()
  request.mockResolvedValueOnce(payload({ ...passed, url: 'https://github.com/other/ui/actions/runs/423/attempts/2' }))
  act(() => window.dispatchEvent(new Event('online')))
  await screen.findByText('交付核对')
  expect(screen.queryByText('查看 CI 记录')).toBeNull()
  const next = { ...plan, bindings: { web: { ...plan.bindings.web, attempt: 4 } } }
  request.mockResolvedValueOnce(payload(passed))
  rerender(<PlanDelivery {...props} plan={next} rows={analyzePlan(next).rows}/>)
  await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy())
  expect(screen.queryByText(/代码验证 · 通过/)).toBeNull()
})

it('withdraws the previous result during a read, ignores late responses and waits for the runtime before rechecking', async () => {
  const { plan, rows, response, item } = fixture()
  const payload = { ...response, items: [{ ...item, verification: passed }] }
  let resolve!: (value: typeof payload) => void
  const previous = new Promise<typeof payload>(finish => { resolve = finish })
  const request = vi.fn().mockResolvedValueOnce(payload).mockReturnValueOnce(previous).mockResolvedValueOnce(response)
  render(<PlanDelivery actor={actor} plan={plan} rows={rows} request={request} inspect={vi.fn()}/>)
  await screen.findByText(/代码验证 · 通过/)
  fireEvent.click(screen.getByText('核对交付'))
  expect(screen.getByText('代码验证 · 核对中')).toBeTruthy()
  expect(screen.queryByText('查看 CI 记录')).toBeNull()
  act(() => window.dispatchEvent(new CustomEvent('lumo:runtime-status', { detail: { status: 'exited' } })))
  await act(async () => resolve(payload))
  expect(screen.queryByText(/代码验证 · 通过/)).toBeNull()
  fireEvent.click(screen.getByText('核对交付'))
  expect(request).toHaveBeenCalledTimes(2)
  act(() => window.dispatchEvent(new CustomEvent('lumo:runtime-status', { detail: { status: 'ready' } })))
  await screen.findByText('代码验证 · 未验证')
  expect(request).toHaveBeenCalledTimes(3)
})

it('shows non-code delivery as not applicable only on an explicit non-repository response', async () => {
  const { plan, rows, response, item } = fixture()
  const value = { ...response, items: [{ ...item, publication: undefined, files: [], verification: { state: 'not_applicable', required: false } }] }
  render(<PlanDelivery actor={actor} plan={plan} rows={rows} request={vi.fn().mockResolvedValue(value)} inspect={vi.fn()}/>)
  await screen.findByText('代码验证 · 不适用')
  expect(screen.queryByText(/代码验证 · 通过/)).toBeNull()
})

const queued = '5'.repeat(40)
const queueRef = 'refs/heads/gh-readonly-queue/release/main/pr-12-' + 'b'.repeat(40)
const queue = {
  ...passed, repository_id: '101', scope: 'github_merge_group', combination_state: 'passed',
  merge_group_sha: queued, merge_group_ref: queueRef, queue_entry_id: 'MQE_A1-+=', tested_sha: queued,
  evidence_ref: '7'.repeat(64),
} as const

it('binds merge_group runs to the queue commit while preserving the source PR commit', async () => {
  const { plan, rows, item, response } = fixture()
  for (const [patch, expected] of [
    [{}, 'passed'],
    [{ tested_sha: sha }, 'stale'],
    [{ merge_group_sha: '9'.repeat(40) }, 'stale'],
    [{ merge_group_sha: sha, tested_sha: sha }, 'unverified'],
    [{ combination_state: 'unsupported' }, 'unverified'],
    [{ queue_entry_id: '' }, 'unverified'],
    [{ repository_id: undefined }, 'unverified'],
    [{ merge_group_ref: 'refs/heads/main' }, 'unverified'],
    [{ scope: 'github_push_head', combination_state: 'unsupported', tested_sha: sha }, 'unverified'],
  ] as const) {
    const payload = { ...response, items: [{ ...item, verification: { ...queue, ...patch } }] }
    const items = await readDelivery(vi.fn().mockResolvedValue(payload), plan, actor, new AbortController().signal)
    const report = deliveryReport(rows, items)
    const proof = JSON.parse(deliveryExport(plan, report)).tasks[0].verification
    expect(proof.state).toBe(expected)
    if (expected === 'passed') expect(proof).toMatchObject({ scope: 'github_merge_group', merge_group_sha: queued,
      current_head_sha: sha, tested_sha: queued, evidence_ref: queue.evidence_ref, queue_entry_id: queue.queue_entry_id })
    if (expected === 'stale') expect(proof.combination_state).toBe('stale')
  }
})

function combinationFixture() {
  vi.stubGlobal('crypto', webcrypto)
  const { plan, response, item } = fixture()
  plan.spec.nodes.push({ ...blankNode('api'), title: '接口兼容性', criteria: ['响应字段不变'] })
  plan.bindings.api = { task: 't-api', run: 'r-api', worker: 'agent:api', attempt: 1, state: 'COMPLETED', business: 'DONE' }
  const otherHead = '9'.repeat(40)
  const api = {
    ...item, node: 'api', task: 't-api', run: 'r-api', attempt: 1, worker: 'agent:api', manifest: '8'.repeat(64),
    files: [{ ...item.files[0]!, name: 'src/service.ts', repository: 'owner/service' }],
  }
  const service = { ...passed, repository_id: '21', repository: 'owner/service', current_head_sha: otherHead,
    tested_sha: otherHead, ci_run_id: '22', url: 'https://github.com/owner/service/actions/runs/22/attempts/2' }
  const member = (part: typeof item, proof: typeof service | typeof queue) => ({
    task: part.task, run: part.run, attempt: part.attempt, manifest: part.manifest,
    repository_id: proof.repository_id, repository: proof.repository, current_head_sha: proof.current_head_sha,
    tested_sha: proof.tested_sha, scope: proof.scope, policy_revision: proof.policy_revision, state: proof.state,
    ci_run_id: proof.ci_run_id, ci_attempt: proof.ci_attempt, token: 'secret-member-token',
    ...('merge_group_sha' in proof ? { merge_group_sha: proof.merge_group_sha, merge_group_ref: proof.merge_group_ref, queue_entry_id: proof.queue_entry_id } : {}),
  })
  // Lexical repository ID order intentionally differs from numeric order.
  const groupDigest = createHash('sha256').update('101:' + sha + ':' + queued + '\n21:' + otherHead + ':' + otherHead + '\n').digest('hex')
  const cross = { state: 'passed', required: true, policy_revision: '1', digest: groupDigest,
    job: 'lumo-combination-' + groupDigest, job_id: '12345', members: [member(item, queue), member(api, service)] }
  const payload = (patch: object = {}, peer: object = {}) => ({ ...response, items: [
    { ...item, verification: { ...queue, cross_repository: { ...cross, ...patch } } },
    { ...api, verification: { ...service, ...peer } },
  ] })
  const rows = analyzePlan(plan).rows
  const read = async (patch: object = {}, peer: object = {}) =>
    readDelivery(vi.fn().mockResolvedValue(payload(patch, peer)), plan, actor, new AbortController().signal)
  return { plan, rows, cross, payload, read }
}

it('exposes a read-only queue and cross-repository recheck, member navigation, search and the latest CI outcome', async () => {
  const { plan, rows, cross, payload } = combinationFixture()
  const request = vi.fn().mockResolvedValueOnce(payload()).mockResolvedValueOnce(payload({ state: 'failed' }))
  const inspect = vi.fn()
  render(<PlanDelivery actor={actor} plan={plan} rows={rows} request={request} inspect={inspect} />)
  await screen.findByText('跨仓联测 · 通过')
  expect(screen.getByText('代码验证 · 通过（合并队列）')).toBeTruthy()
  fireEvent.change(screen.getByLabelText('查找交付'), { target: { value: cross.digest } })
  expect(screen.queryByText('接口兼容性')).toBeNull()
  fireEvent.click(screen.getByText('移动端布局'))
  expect(screen.getByText(queueRef)).toBeTruthy()
  expect(screen.getByText(cross.job)).toBeTruthy()
  fireEvent.click(screen.getByText('核对任务 api'))
  expect(inspect).toHaveBeenCalledWith('api')
  fireEvent.change(screen.getByLabelText('查找交付'), { target: { value: queue.queue_entry_id } })
  fireEvent.click(screen.getByText('重新核验候选'))
  expect(screen.queryByText('跨仓联测 · 通过')).toBeNull()
  await screen.findByText('跨仓联测 · 未通过')
  expect(screen.getByText('代码验证 · 通过（合并队列）')).toBeTruthy()
  expect(request).toHaveBeenCalledTimes(2)
  expect(request.mock.calls[1]?.[0]).toContain('?id=plan&delivery=1')
  expect(request.mock.calls[1]?.[1]).toEqual(expect.objectContaining({ cache: 'no-store' }))
  expect(request.mock.calls[1]?.[1].method).toBeUndefined()
})

it('exports the exact authorized group only and keeps local and combined checks separate', async () => {
  const { plan, rows, cross, read } = combinationFixture()
  for (const [patch, peer, expected] of [
    [{}, {}, 'passed'],
    [{ state: 'failed' }, {}, 'failed'],
    [{ state: 'pending' }, {}, 'pending'],
    [{ state: 'forbidden' }, {}, 'forbidden'],
    [{}, { state: 'forbidden' }, 'forbidden'],
    [{ job: undefined }, {}, 'unverified'],
    [{ job_id: undefined }, {}, 'unverified'],
    [{ job_id: 'not-an-id' }, {}, 'unverified'],
    [{ job: 'lumo-combination-' + digest }, {}, 'stale'],
    [{ digest, job: 'lumo-combination-' + digest }, {}, 'stale'],
    [{ members: cross.members.slice(1) }, {}, 'unverified'],
    [{ members: [...cross.members].reverse() }, {}, 'unverified'],
    [{ members: [cross.members[0], { ...cross.members[1], manifest: digest }] }, {}, 'stale'],
    [{ members: [{ ...cross.members[0], queue_entry_id: 'NEW' }, cross.members[1]] }, {}, 'stale'],
    [{}, { ci_attempt: 3, url: 'https://github.com/owner/service/actions/runs/22/attempts/3' }, 'stale'],
    [{}, { policy_revision: '2' }, 'stale'],
    [{ policy_revision: '2' }, {}, 'stale'],
  ] as const) {
    const report = deliveryReport(rows, await read(patch, peer))
    const raw = deliveryExport(plan, report)
    const item = JSON.parse(raw).tasks.find((task: { node: string }) => task.node === 'web')
    expect(item.verification.state).toBe('passed')
    expect(item.verification.cross_repository.state).toBe(expected)
    expect(raw).not.toContain('secret-member-token')
    const draft = retrospectiveDraft(plan, report)
    expect(draft).toContain('"cross_repository_state":"' + expected + '"')
    if (expected === 'passed') {
      expect(item.verification.cross_repository.digest).toBe(cross.digest)
      expect(item.verification.cross_repository.job_id).toBe(cross.job_id)
      expect(item.verification.cross_repository.members).toHaveLength(2)
      expect(draft).toContain(cross.digest)
    } else {
      expect(item.quality_warnings.join(' ')).toContain('跨仓联测')
      expect(draft).toContain('"reusable":false')
    }
    if (expected === 'forbidden') {
      expect(item.verification.cross_repository.members).toBeUndefined()
      expect(raw).not.toContain(cross.digest)
    }
  }
})

it('redacts removed members and degrades when the independent combination digest cannot be confirmed', async () => {
  const { plan, rows, cross, read } = combinationFixture()
  const items = await read()
  const restricted = deliveryReport(rows.filter(r => r.n.id !== 'api'), items)
  expect(restricted.tasks[0]?.verification.cross_repository?.state).toBe('forbidden')
  const raw = deliveryExport(plan, restricted)
  expect(raw).not.toContain('owner/service')
  expect(raw).not.toContain(cross.digest)
  vi.stubGlobal('crypto', {})
  const result = deliveryReport(rows, await read()).tasks.find(t => t.row.n.id === 'web')!
  expect(result.verification.state).toBe('passed')
  expect(result.verification.cross_repository?.state).toBe('unverified')
})
