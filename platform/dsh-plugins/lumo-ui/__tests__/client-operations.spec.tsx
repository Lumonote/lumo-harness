// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { webcrypto } from 'node:crypto'
import { mountLumo, useWorkbenchFixture, settleWorkbenchImports } from './fixtures/workbench.ts'

describe('Lumo task and flow submissions', () => {
  const { calls } = useWorkbenchFixture()

  it('retains a manual flow creation key after a lost response and rotates it after confirmed success', async () => {
    const originalFetch = globalThis.fetch
    const keys: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (input === '/lumo/api/flows/launch-flow/run') {
        keys.push(new Headers(init?.headers).get('Idempotency-Key') ?? '')
        if (keys.length === 1) throw new Error('response lost')
      }
      return originalFetch(input, init)
    }))
    history.replaceState({}, '', '/?lumo=operations')
    const Overlay = mountLumo().find(item => item.name === 'shell.overlay')!.Component
    render(<Overlay />)
    await settleWorkbenchImports()
    fireEvent.click(await screen.findByRole('button', { name: '流程自动化' }))
    const button = await screen.findByRole<HTMLButtonElement>('button', { name: '试运行' })
    fireEvent.click(button)
    await screen.findByText('response lost')
    await waitFor(() => expect(button.disabled).toBe(false))
    fireEvent.click(button)
    await waitFor(() => expect(keys).toHaveLength(2))
    await waitFor(() => expect(button.disabled).toBe(false))
    fireEvent.click(button)
    await waitFor(() => expect(keys).toHaveLength(3))
    expect(keys[0]).toMatch(/^[A-Za-z0-9_.:-]+$/u)
    expect(keys[0]).toBe(keys[1])
    expect(keys[2]).not.toBe(keys[0])
  })

  it('creates an independent review from the latest completed run and opens its execution details', async () => {
    vi.stubGlobal('crypto', webcrypto)
    const originalFetch = globalThis.fetch
    const producer = { id: 'producer-task', title: '待审核交付', intent: '交付报告', project_id: 'growth', requester_user_id: 'palmer', assignee_user_id: 'palmer', assignee_worker_id: 'agent:producer', state: 'RUNNING', selected_skills: [], created_at: '2026-11-06T00:00:00Z', updated_at: '2026-11-06T00:00:00Z' }
    const review = { ...producer, id: 'review-task', title: '独立审核报告', assignee_worker_id: 'agent:contract-review', state: 'QUEUED' }
    const reviewRun = { id: 'review-run', task_id: review.id, worker_id: 'agent:contract-review', state: 'QUEUED', attempt: 1, created_at: producer.created_at }
    const requests: RequestInit[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const path = typeof input === 'string' ? input : input.toString()
      let body: unknown
      if (path === '/lumo/api/delegations') body = { tasks: [producer] }
      else if (path === '/lumo/api/delegations/review-task') body = review
      else if (path === '/lumo/api/tasks/producer-task/runs') body = { runs: [{ id: 'producer-run', task_id: producer.id, worker_id: 'agent:producer', state: 'COMPLETED', attempt: 1, created_at: producer.created_at }] }
      else if (path === '/lumo/api/tasks/producer-task/runs/producer-run/review-tasks') { requests.push(init!); body = { task: review, run: reviewRun } }
      else if (path === '/lumo/api/tasks/review-task/runs') body = { runs: [reviewRun] }
      else if (/^\/lumo\/api\/tasks\/(producer-task|review-task)\/audit$/u.test(path)) body = { events: [] }
      else if (/^\/lumo\/api\/tasks\/(producer-task|review-task)\/collaboration$/u.test(path)) body = null
      else return originalFetch(input, init)
      calls.push(`${init?.method ?? 'GET'} ${path}`)
      return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
    }))
    history.replaceState({}, '', '/?lumo=operations')
    const Overlay = mountLumo().find(item => item.name === 'shell.overlay')!.Component
    render(<Overlay />)
    await settleWorkbenchImports()
    fireEvent.click(await screen.findByRole('button', { name: /协作执行/ }))
    const tree = await screen.findByRole('tree')
    fireEvent.click(await within(tree).findByRole('button', { name: /待审核交付/ }))
    const details = await screen.findByRole('complementary', { name: '节点详情' })
    fireEvent.click(await within(details).findByRole('button', { name: '执行详情' }))
    const panel = await screen.findByRole('region', { name: '独立审核' })
    fireEvent.change(within(panel).getByRole('combobox', { name: '审核 Agent' }), { target: { value: 'agent:contract-review' } })
    fireEvent.click(within(panel).getByRole('button', { name: '创建审核任务' }))
    fireEvent.click(await within(panel).findByRole('button', { name: '打开审核任务 · 独立审核报告' }))
    expect(await screen.findByText('执行详情 · 独立审核报告', { selector: '.lumo-section-title b' })).toBeTruthy()
    expect(requests).toHaveLength(1)
    expect(JSON.parse(requests[0]!.body as string)).toEqual({ reviewer_worker_id: 'agent:contract-review' })
    expect(new Headers(requests[0]!.headers).get('Idempotency-Key')).toMatch(/^ui-review:[a-f0-9]{64}$/u)
    expect(calls).toContain('GET /lumo/api/tasks/review-task/runs')
  })
})
