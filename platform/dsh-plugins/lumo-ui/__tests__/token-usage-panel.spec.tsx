// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { TokenUsagePanel } from '../src/client/token-usage-panel.tsx'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const volume = { tokens: 990_000, cost_usd: 0.2, records: 6, zero_cost_records: 0 }
const expensive = { tokens: 10_000, cost_usd: 0.8, records: 2, zero_cost_records: 0 }
const totals = { tokens: 1_000_000, cost_usd: 1, records: 8, zero_cost_records: 0 }
const range = (path: string) => Object.fromEntries(new URL(path, 'http://test').searchParams)
const ranking = (name: string, row = volume, realm = 'r') => ({
  top_models: [{ model: name, ...row }], top_users: [], top_projects: [],
  top_agents: [{ agent_id: 'planner', realm, ...row }],
})
const report = (path: string) => ({
  ...range(path), realm: 'r', totals, daily: [{ day: range(path).from, ...totals }],
  ...ranking('large'), by_cost: ranking('expensive', expensive),
})
const respond = (body: (path: string) => unknown) => {
  const fetch = vi.fn(async (path: string) => Response.json(body(path)))
  vi.stubGlobal('fetch', fetch)
  render(<TokenUsagePanel realm="r" platformAdmin={false} />)
  return fetch
}

it('按费用和用量分别排行，完整区间作分母，标明每百万成本和记录含义', async () => {
  const fetch = respond(report)
  await screen.findByText('Agent 消耗')
  expect(screen.getByText('一次请求可能产生多条记录')).toBeTruthy()
  expect(screen.getByText(/可优先核对输入输出比例与路由费率/).textContent).toContain('占区间费用 80%，占 Token 1%')
  expect(screen.getAllByText(/费用占比 80% · 每百万 .*80\.00/)).toHaveLength(2)
  expect(screen.queryByText('large')).toBeNull()
  fireEvent.change(screen.getByLabelText('排行依据'), { target: { value: 'tokens' } })
  expect(screen.getByText('large')).toBeTruthy()
  expect(screen.getAllByText(/费用占比 20% · 每百万 .*0\.20202/)).toHaveLength(2)
  expect(fetch).toHaveBeenCalledTimes(1)
  fireEvent.change(screen.getByLabelText('开始日期'), { target: { value: '2025-01-01' } })
  fireEvent.change(screen.getByLabelText('结束日期'), { target: { value: '2025-04-01' } })
  fireEvent.click(screen.getByText('刷新数据'))
  expect((await screen.findByRole('alert')).textContent).toContain('90 天')
  expect(fetch).toHaveBeenCalledTimes(1)
})

it('旧台账保留原榜单，微额记录不显示成零，不臆造 Agent 或计量条数', async () => {
  respond(path => ({
    ...range(path), realm: 'r', totals: { tokens: 1, cost_usd: 0.000001 },
    daily: [], top_models: [{ model: 'tiny', tokens: 1, cost_usd: 0.000001 }], top_projects: [], top_users: [],
  }))
  await screen.findByText('tiny')
  expect(screen.getByText('台账未返回记录数')).toBeTruthy()
  expect(screen.queryByText('Agent 消耗')).toBeNull()
  expect(screen.queryByLabelText('排行依据')).toBeNull()
  expect(screen.getAllByText(/0\.000001/).length).toBeGreaterThan(0)
})

it('展开每日明细可按 UTC 日期核对完整精度，未上报的记录数保留未知', async () => {
  respond(path => ({ ...report(path), daily: [
    {day: range(path).from, ...volume}, {day: range(path).to, tokens: expensive.tokens, cost_usd: expensive.cost_usd},
  ] }))
  fireEvent.click(await screen.findByText('查看每日明细'))
  const rows = screen.getAllByRole('row')
  expect(rows).toHaveLength(3)
  expect(rows[1]!.textContent).toContain('10,000')
  expect(rows[1]!.lastElementChild?.textContent).toBe('—')
  expect(rows[2]!.lastElementChild?.textContent).toBe('6')
})

it('有用量而入账金额为零时说明原因，隐藏单位费用和占比', async () => {
  const row = { ...totals, cost_usd: 0, zero_cost_records: 8 }
  respond(path => ({ ...range(path), totals: row, daily: [{ day: range(path).to, ...row }], realm: 'r', ...ranking('unpriced', row) }))
  await screen.findByText(/有 8 条用量记录的入账金额为零/)
  expect(screen.getAllByText('费用占比 — · 每百万 —')).toHaveLength(2)
})

it.each([
  (path: string) => ({ ...report(path), realm: 'other' }),
  (path: string) => ({ ...report(path), by_cost: ranking('secret', volume, 'other') }),
  (path: string) => ({ ...report(path), totals: { ...totals, tokens: -1 } }),
  (path: string) => ({ ...report(path), totals: { ...totals, records: 0.5 } }),
  (path: string) => ({ ...report(path), top_users: Array(11).fill({ user_id: 'x', ...volume }) }),
  (path: string) => ({ ...report(path), to: '1990-01-01' }),
])('拒绝越界、过期或损坏的数据且读取失败不显示零金额 %s', async invalid => {
  respond(invalid)
  await screen.findByRole('alert')
  expect(screen.queryByText('估算费用')).toBeNull()
  expect(screen.queryByText('planner')).toBeNull()
  expect(screen.queryByText('secret')).toBeNull()
})

it('切换权限后清除平台用量，丢弃延迟回包，区分无记录和读取失败', async () => {
  let finish!: (value: Response) => void
  const empty = { top_agents: [], top_models: [], top_users: [], top_projects: [] }
  const fetch = vi.fn(async (path: string) => Response.json({
    ...range(path), ...empty, by_cost: empty, realm: 'new', daily: [], totals: { tokens: 0, cost_usd: 0, records: 0 },
  })).mockImplementationOnce(async path => Response.json({ ...report(path), realm: undefined }))
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  vi.stubGlobal('fetch', fetch)
  const { rerender } = render(<TokenUsagePanel platformAdmin />)
  await screen.findByText('r / planner')
  rerender(<TokenUsagePanel platformAdmin={false} realm="r" />)
  expect(screen.queryByText('r / planner')).toBeNull()
  rerender(<TokenUsagePanel platformAdmin={false} realm="new" />)
  await screen.findByText(/没有已入账/)
  await act(async () => { finish(Response.json(report(fetch.mock.calls[1]![0]))) })
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.queryByText('估算费用')).toBeNull()
  expect(screen.queryByText('planner')).toBeNull()
})
