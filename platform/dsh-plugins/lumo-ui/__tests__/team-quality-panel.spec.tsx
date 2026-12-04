// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { TeamQualityPanel } from '../src/client/team-quality-panel.tsx'
import { ApiError } from '../src/client/api.ts'

afterEach(() => { cleanup(); vi.useRealTimers() })
const actor = { realm: 'realm', userId: 'owner' }, base = '/lumo/api/team-quality'
const id = '11111111-1111-4111-8111-111111111111'
const configuration = { id: 'candidate:version', topology: 'planner-worker', members: [{ role: 'worker', provider: 'provider', model: 'model', preset_revision: 1 }] }
const catalog = { available: true, scope: { realm: 'realm', ownerUserId: 'owner', projectId: 'fixed-project' }, suites: [{ id: 'suite', revision: 1, digest: 'a'.repeat(64), cases: 2 }], configurations: [{ id: 'candidate', configuration, executionDigest: 'b'.repeat(64) }] }
const collection = { id, suiteId: 'suite', configuration, repetitions: 1, state: 'running', projectId: 'fixed-project', startedAt: '2026-12-03', error: null, sessions: [] }
const terminal = { collection: { ...collection, state: 'completed', sessions: [{ sessionRef: 'real-session', traceId: 'real-trace', role: 'worker', provider: 'provider', model: 'model', completed: true, output: 'real output', events: [{ type: 'turn/end' }], meter: { complete: false, microusd: null, refs: ['meter-intent'] } }] }, metrics: { groups: [{ configuration, metrics: { tasks: { trials: 2, success_rate_observed: 0.5 }, review: { defective_fraction_of_approvals: 0 }, rework: { rate: 0 }, latency_ms: { all_terminal_trials: { p95: 40 } }, cost: { total_microusd: null, coverage: 0, microusd_per_success: null } } }] } }
function fixture() {
  return vi.fn(async (path: string, init?: RequestInit): Promise<any> => {
    if (path === base + '/catalog') return catalog
    if (path === base + '/collections' && !init) return []
    if (path === base + '/collections' && init) return collection
    if (path.endsWith('/cancel')) return { ...collection, state: 'cancelled' }
    if (path.endsWith('/recommendations')) return { eligible: false, advisoryOnly: true, evidenceStatus: 'incomplete-runtime-evidence', gate: { passed: false, checks: [] } }
    return terminal
  })
}
it('loads records without executing and starts only after an explicit cost-aware action', async () => {
  const request = fixture()
  render(<TeamQualityPanel request={request} actor={actor} admin />)
  await screen.findByRole('option', { name: /suite/ })
  expect(request.mock.calls.every(([, init]) => !init)).toBe(true)
  expect(screen.getByText(/实际模型调用.*费用/)).toBeTruthy()
  fireEvent.change(screen.getByLabelText('重复次数'), { target: { value: '2' } })
  fireEvent.click(screen.getByRole('button', { name: '启动真实评测' }))
  await screen.findByText('real-session')
  const starts = request.mock.calls.filter(([path, init]) => path === base + '/collections' && init?.method === 'POST')
  expect(starts).toHaveLength(1)
  expect(JSON.parse(String(starts[0]![1]?.body))).toEqual({ id: expect.any(String), suiteId: 'suite', configurationId: 'candidate', repetitions: 2 })
  expect(screen.getAllByText(/尚未结算/).length).toBeGreaterThan(0)
  expect(screen.getByText('meter-intent')).toBeTruthy()
})
it('reuses the same request ID after a lost start response without automatic replay', async () => {
  const request = fixture(), implementation = request.getMockImplementation()!
  let lost = true
  request.mockImplementation(async (path, init) => {
    if (path === base + '/collections' && init && lost) { lost = false; throw new Error('response lost') }
    return implementation(path, init)
  })
  render(<TeamQualityPanel request={request} actor={actor} admin />)
  await screen.findByRole('option', { name: /suite/ })
  fireEvent.click(screen.getByRole('button', { name: '启动真实评测' }))
  await screen.findByText(/response lost/)
  expect(request.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
  fireEvent.click(screen.getByRole('button', { name: '重试原启动请求' }))
  await screen.findByText('real-session')
  const starts = request.mock.calls.filter(([, init]) => init?.method === 'POST')
  expect(starts[0]![1]!.body).toBe(starts[1]![1]!.body)
})
it('polls a running report, cancels explicitly and stops polling after the terminal receipt', async () => {
  const request = fixture(), implementation = request.getMockImplementation()!
  let cancelled = false
  request.mockImplementation(async (path, init) => {
    if (path === base + '/collections' && !init) return [collection]
    if (path.endsWith('/cancel')) { cancelled = true; return { ...collection, state: 'cancelled' } }
    if (path === `${base}/collections/${id}`) return { collection: { ...collection, state: cancelled ? 'cancelled' : 'running' }, metrics: { groups: [] } }
    return implementation(path, init)
  })
  render(<TeamQualityPanel request={request} actor={actor} admin pollIntervalMs={20} />)
  fireEvent.click(await screen.findByRole('button', { name: `查看 ${id}` }))
  await waitFor(() => expect(request.mock.calls.filter(([path]) => path === `${base}/collections/${id}`).length).toBeGreaterThan(1))
  fireEvent.click(screen.getByRole('button', { name: '取消本次评测' }))
  await screen.findAllByText('已取消')
  const reads = request.mock.calls.filter(([path]) => path === `${base}/collections/${id}`).length
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 70)) })
  expect(request.mock.calls.filter(([path]) => path === `${base}/collections/${id}`)).toHaveLength(reads)
  expect(request.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
})
it('discards late private reports after identity or admin permission changes', async () => {
  const request = fixture(), implementation = request.getMockImplementation()!
  let finish!: (value: unknown) => void
  request.mockImplementation((path, init) => path === `${base}/collections/${id}` ? new Promise(resolve => { finish = resolve }) : implementation(path, init))
  const view = render(<TeamQualityPanel request={request} actor={actor} admin />)
  await screen.findByRole('option', { name: /suite/ })
  fireEvent.click(screen.getByRole('button', { name: '启动真实评测' }))
  await waitFor(() => expect(finish).toBeDefined())
  view.rerender(<TeamQualityPanel request={request} actor={{ ...actor, userId: 'other' }} admin={false} />)
  await act(async () => finish(terminal))
  expect(screen.queryByText('real-session')).toBeNull()
  expect(screen.queryByRole('button', { name: '启动真实评测' })).toBeNull()
})
it('sends only an explicit advisory request and never changes model routing', async () => {
  const request = fixture()
  render(<TeamQualityPanel request={request} actor={actor} admin />)
  await screen.findByRole('option', { name: /suite/ })
  fireEvent.click(screen.getByRole('button', { name: '启动真实评测' }))
  await screen.findByText('real-session')
  fireEvent.change(screen.getByLabelText('质量政策 JSON'), { target: { value: '{"schema_version":"policy"}' } })
  fireEvent.click(screen.getByRole('button', { name: '检查质量建议' }))
  await screen.findByText(/未达到建议条件/)
  expect(request.mock.calls.filter(([path]) => path.endsWith('/recommendations'))).toHaveLength(1)
  expect(request.mock.calls.every(([path]) => path.startsWith(base))).toBe(true)
})

it('clears private evidence after a permission rejection and drops a concurrently late list', async () => {
  const request = fixture(), implementation = request.getMockImplementation()!
  let rejectReport = false, finishList!: (value: unknown) => void
  request.mockImplementation((path, init) => {
    if (rejectReport && path === `${base}/collections/${id}`) return Promise.reject(new ApiError(403, { error: 'access revoked' }, 'denied'))
    if (rejectReport && path === base + '/collections' && !init) return new Promise(resolve => { finishList = resolve })
    return implementation(path, init)
  })
  render(<TeamQualityPanel request={request} actor={actor} admin />)
  await screen.findByRole('option', { name: /suite/ })
  fireEvent.click(screen.getByRole('button', { name: '启动真实评测' }))
  await screen.findByText('real-session')
  rejectReport = true
  fireEvent.click(screen.getByRole('button', { name: '刷新评测记录' }))
  await screen.findByText('access revoked')
  await act(async () => finishList([collection]))
  expect(screen.queryByText('real-session')).toBeNull()
  expect(screen.queryByRole('button', { name: `查看 ${id}` })).toBeNull()
})

it('unlocks rejected settings while retaining the same request identity', async () => {
  const request = fixture(), original = request.getMockImplementation()!
  let rejected = false
  request.mockImplementation(async (path, init) => {
    if (path === base + '/collections' && init?.method === 'POST' && !rejected) { rejected = true; throw new ApiError(400, { error: 'invalid repetitions' }, 'rejected') }
    return original(path, init)
  })
  render(<TeamQualityPanel request={request} actor={actor} admin />)
  await screen.findByRole('option', { name: /suite/ })
  fireEvent.click(screen.getByRole('button', { name: '启动真实评测' }))
  await screen.findByText('invalid repetitions')
  expect(screen.getByLabelText('重复次数').closest('fieldset')!.disabled).toBe(false)
  fireEvent.change(screen.getByLabelText('重复次数'), { target: { value: '2' } })
  fireEvent.click(screen.getByRole('button', { name: '修正后重试' }))
  await screen.findByText('real-session')
  const inputs = request.mock.calls.filter(([, init]) => init?.method === 'POST').map(([, init]) => JSON.parse(String(init!.body)))
  expect(inputs[1]).toEqual({ ...inputs[0], repetitions: 2 })
})
it.each([409, 500])('retains immutable input and can retrieve the original record after %s', async status => {
  const request = fixture(), original = request.getMockImplementation()!
  request.mockImplementation(async (path, init) => {
    if (path === base + '/collections' && init?.method === 'POST') throw new ApiError(status, { error: 'uncertain result' }, 'failed')
    return original(path, init)
  })
  render(<TeamQualityPanel request={request} actor={actor} admin />)
  await screen.findByRole('option', { name: /suite/ })
  fireEvent.click(screen.getByRole('button', { name: '启动真实评测' }))
  await screen.findByText('uncertain result')
  expect(screen.getByLabelText('重复次数').closest('fieldset')!.disabled).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: '查看原请求记录' }))
  await screen.findByText('real-session')
  expect(request.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
})
