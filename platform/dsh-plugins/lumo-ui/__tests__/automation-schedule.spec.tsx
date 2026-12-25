// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { AutomationScheduleStatus, AutomationScheduleWizard, scheduleSpec } from '../src/client/automation-schedule.tsx'
import { ProjectAutomationsPanel } from '../src/client/project-resources-panel.tsx'

vi.mock('../src/client/flow-runs-panel.tsx', () => ({ FlowRunsPanel: (props: { initialSelection: unknown }) => <div data-testid="opened-run">{JSON.stringify(props.initialSelection)}</div> }))
afterEach(cleanup)
const flows = [{ id: 'published', name: '每周业务汇总', status: 'published' }, { id: 'draft', name: '未审核草稿', status: 'draft' }]
const next = ['2027-01-04T01:00:00Z']

it('loads the scheduling form only after the user opens the wizard', async () => {
  const request = vi.fn(async (path: string, init?: RequestInit) => path.endsWith('/flows/management') ? { flows } : { spec: JSON.parse(String(init?.body)).spec, timezone: 'UTC', next, stopAt: null })
  render(<ProjectAutomationsPanel projectID="project" request={request as never} editable automations={[]} refresh={async () => {}} />)
  expect(request).not.toHaveBeenCalled()
  expect(screen.queryByRole('form', { name: '定期任务向导' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '定期任务向导' }))
  await screen.findByRole('option', { name: '每周业务汇总' })
  await waitFor(() => expect(request.mock.calls.some(([path]) => path.endsWith('/cron/preview'))).toBe(true))
  expect(screen.getByRole('button', { name: '创建定期任务' })).toBeTruthy()
})

it('creates timezone-explicit schedules and refuses incomplete time input', () => {
  expect(scheduleSpec('weekly', '09:30', '1', 'Asia/Shanghai')).toBe('CRON_TZ=Asia/Shanghai 30 9 * * 1')
  expect(scheduleSpec('weekdays', '08:05', '0', 'Europe/Paris')).toBe('CRON_TZ=Europe/Paris 5 8 * * 1-5')
  expect(scheduleSpec('daily', '', '0', 'UTC')).toBe('')
  expect(scheduleSpec('daily', '25:00', '0', 'UTC')).toBe('')
})

it('submits the server-computed stop instant, selected published flow and notification policy', async () => {
  const request = vi.fn(async (path: string, init?: RequestInit) => {
    if (path.endsWith('/flows/management')) return { flows }
    const body = JSON.parse(String(init?.body))
    return { spec: body.spec, timezone: 'Asia/Shanghai', next, stopAt: body.stopDate ? '2027-01-04T16:00:00Z' : null }
  })
  const onCreate = vi.fn().mockResolvedValue(false)
  render(<AutomationScheduleWizard projectID="project" request={request as never} locked={false} onCreate={onCreate} />)
  await screen.findByRole('option', { name: '每周业务汇总' })
  expect(screen.queryByRole('option', { name: '未审核草稿' })).toBeNull()
  fireEvent.change(screen.getByLabelText('运行时区'), { target: { value: 'Asia/Shanghai' } })
  fireEvent.change(screen.getByLabelText('停止日期'), { target: { value: '2027-01-04' } })
  fireEvent.change(screen.getByLabelText('自动化提醒条件'), { target: { value: 'none' } })
  await waitFor(() => expect((screen.getByRole('button', { name: '创建定期任务' }) as HTMLButtonElement).disabled).toBe(false))
  fireEvent.click(screen.getByRole('button', { name: '创建定期任务' }))
  await waitFor(() => expect(onCreate).toHaveBeenCalledOnce())
  expect(onCreate.mock.calls[0]![0]).toMatchObject({ triggerKind: 'cron', triggerSpec: 'CRON_TZ=Asia/Shanghai 0 9 * * 1', flowRef: 'published', enabled: true, stopAt: '2027-01-04T16:00:00Z', notificationPolicy: 'none' })
  fireEvent.click(screen.getByRole('button', { name: '创建定期任务' }))
  await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(2))
  expect(onCreate.mock.calls[1]![0].automationId).toBe(onCreate.mock.calls[0]![0].automationId)
})

it('discards an old preview after the user changes timezone and disables saving until recalculated', async () => {
  const previews: Array<{ resolve: (value: unknown) => void; body: { spec: string } }> = []
  const request = vi.fn((path: string, init?: RequestInit) => path.endsWith('/flows/management') ? Promise.resolve({ flows }) : new Promise(resolve => previews.push({ resolve, body: JSON.parse(String(init?.body)) })))
  render(<AutomationScheduleWizard projectID="project" request={request as never} locked={false} onCreate={vi.fn()} />)
  await waitFor(() => expect(previews).toHaveLength(1))
  fireEvent.change(screen.getByLabelText('运行时区'), { target: { value: 'America/New_York' } })
  await act(async () => previews[0]!.resolve({ spec: previews[0]!.body.spec, timezone: 'UTC', next, stopAt: null }))
  expect((screen.getByRole('button', { name: '创建定期任务' }) as HTMLButtonElement).disabled).toBe(true)
  await waitFor(() => expect(previews).toHaveLength(2))
  await act(async () => previews[1]!.resolve({ spec: previews[1]!.body.spec, timezone: 'America/New_York', next, stopAt: null }))
  expect((screen.getByRole('button', { name: '创建定期任务' }) as HTMLButtonElement).disabled).toBe(false)
})

it('shows validation failure and never permits a schedule without a future occurrence', async () => {
  const request = vi.fn(async (path: string, init?: RequestInit) => path.endsWith('/flows/management') ? { flows } : { spec: JSON.parse(String(init?.body)).spec, timezone: 'UTC', next: [], stopAt: '2020-01-01T00:00:00Z' })
  const onCreate = vi.fn()
  render(<AutomationScheduleWizard projectID="project" request={request as never} locked={false} onCreate={onCreate} />)
  await screen.findByText('停止日期前没有下一次运行，请调整时间或停止日期。')
  fireEvent.submit(screen.getByRole('form', { name: '定期任务向导' }))
  expect(onCreate).not.toHaveBeenCalled()
})

it('shows actual runtime state, honors silent reminders and opens the exact run', async () => {
  const request = vi.fn().mockResolvedValue({ items: [{ automationId: 'auto', flowId: 'flow', flowName: '业务周报', flowStatus: 'published', nextFireAt: '2027-01-04T01:00:00Z', runId: 42, runStatus: 'failed' }] })
  const rule = { automationId: 'auto', flowRef: 'flow', triggerKind: 'cron', triggerSpec: 'CRON_TZ=Asia/Shanghai 0 9 * * 1', enabled: true, revision: 1, notificationPolicy: 'none' }
  render(<AutomationScheduleStatus projectID="project" request={request} automations={[rule]} />)
  await screen.findByText('最近运行 #42 · 失败')
  expect(screen.queryByText(/工作台提醒/)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '查看运行 #42' }))
  expect(screen.getByTestId('opened-run').textContent).toBe('{"flowId":"flow","runId":42}')
})

it('clears status from the previous project and ignores its late response', async () => {
  let resolve!: (value: unknown) => void
  const request = vi.fn((path: string) => path.includes('/old/') ? new Promise(done => { resolve = done }) : Promise.resolve({ items: [] }))
  const rule = { automationId: 'auto', flowRef: 'flow', triggerKind: 'cron', triggerSpec: '0 9 * * *', enabled: true, revision: 1 }
  const view = render(<AutomationScheduleStatus projectID="old" request={request as never} automations={[rule]} />)
  view.rerender(<AutomationScheduleStatus projectID="new" request={request as never} automations={[rule]} />)
  await act(async () => resolve({ items: [{ automationId: 'auto', flowName: 'old secret', runId: 9 }] }))
  expect(screen.queryByText('old secret')).toBeNull()
})
