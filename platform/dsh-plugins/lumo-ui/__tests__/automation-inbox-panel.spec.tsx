// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AutomationInboxPanel } from '../src/client/automation-inbox-panel.tsx'
import { PersonalInboxPanel } from '../src/client/personal-inbox-panel.tsx'
import { takeOperationsTarget } from '../src/client/operations-navigation.ts'

const issue = { automationId: 'schedule-a', projectId: 'project-a', projectName: '调研项目', flowName: '每周报告', spec: '70 9 * * *', reason: 'invalid minute field' }
beforeEach(() => vi.stubGlobal('EventSource', undefined))
afterEach(() => { cleanup(); vi.unstubAllGlobals(); takeOperationsTarget() })

it('refreshes schedule issues from the unified personal inbox', async () => {
  let issues = [issue]
  const request = vi.fn(async (path: string) => path.includes('/automation-inbox?') ? { items: issues, next_cursor: '' } : { items: [], total: 0, unread: 0, next_cursor: '' })
  render(<PersonalInboxPanel request={request as never} actor={{ realm: 'realm', userId: 'editor' }} onOpen={vi.fn()} />)
  await screen.findByText('每周报告')
  issues = []
  fireEvent.click(screen.getByRole('button', { name: '刷新待办' }))
  await screen.findByText('当前没有定期任务调度异常。')
  expect(screen.queryByText('每周报告')).toBeNull()
})

it('opens the project containing a failed schedule and pages across actionable rules', async () => {
  const request = vi.fn(async (path: string) => path.endsWith('cursor=schedule-a') ? { items: [], next_cursor: '' } : { items: [issue], next_cursor: 'schedule-a' })
  render(<AutomationInboxPanel request={request as never} identity="realm:editor" refreshKey={0} />)
  fireEvent.click(await screen.findByRole('button', { name: '处理调度：每周报告' }))
  expect(takeOperationsTarget()).toEqual({ kind: 'project', id: 'project-a' })
  fireEvent.click(screen.getByRole('button', { name: '下一页调度待办' }))
  await screen.findByText('当前没有定期任务调度异常。')
  expect(request).toHaveBeenLastCalledWith('/lumo/api/workforce/automation-inbox?cursor=schedule-a')
  fireEvent.click(screen.getByRole('button', { name: '上一页调度待办' }))
  await screen.findByRole('button', { name: '处理调度：每周报告' })
})

it('clears issues when identity changes and ignores the old in-flight response', async () => {
  let finish!: (value: unknown) => void
  const request = vi.fn().mockResolvedValueOnce({ items: [issue], next_cursor: '' }).mockImplementationOnce(() => new Promise(resolve => { finish = resolve })).mockResolvedValue({ items: [], next_cursor: '' })
  const view = render(<AutomationInboxPanel request={request} identity="realm:editor" refreshKey={0} />)
  await screen.findByText('每周报告')
  view.rerender(<AutomationInboxPanel request={request} identity="realm:editor" refreshKey={1} />)
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  view.rerender(<AutomationInboxPanel request={request} identity="realm:other" refreshKey={1} />)
  await screen.findByText('当前没有定期任务调度异常。')
  await act(async () => finish({ items: [issue], next_cursor: '' }))
  expect(screen.queryByText('每周报告')).toBeNull()
})

it('reports failures and retries on refresh without displaying stale actions', async () => {
  const request = vi.fn().mockResolvedValueOnce({ items: [issue], next_cursor: '' }).mockRejectedValueOnce(new Error('membership revoked')).mockResolvedValue({ items: [], next_cursor: '' })
  const view = render(<AutomationInboxPanel request={request} identity="realm:editor" refreshKey={0} />)
  await screen.findByText('每周报告')
  view.rerender(<AutomationInboxPanel request={request} identity="realm:editor" refreshKey={1} />)
  await screen.findByText('调度待办暂不可用：membership revoked')
  expect(screen.queryByText('每周报告')).toBeNull()
  view.rerender(<AutomationInboxPanel request={request} identity="realm:editor" refreshKey={2} />)
  await screen.findByText('当前没有定期任务调度异常。')
})
