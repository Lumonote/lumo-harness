// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { WorktreeReviewPanel } from '../src/client/worktree-review-panel.tsx'
afterEach(cleanup)
const result = { version: 1, digest: 'a'.repeat(64), head: 'b'.repeat(40), dirty: true, captured_at: 1, attribution: 'execution-worktree',
  lease: { taskId: 's1', branch: 'lumo/task', revision: 'c'.repeat(40), origin: { engine: 'acp', modelId: 'adapter-managed' } },
  files: [{ file: 'a.ts', before: 'old', after: 'new' }], omitted: [] }
it('archives the selected immutable proposal through the existing task artifact endpoint', async () => {
  const archived = vi.fn(), proposal = { kind: 'lumo-worktree-proposal-v1', review_status: 'unreviewed', result }
  const request = vi.fn().mockImplementation(async (path, init) => init ? {} : path.includes('digest=') ? proposal : { session_ref: 's1', results: [result] })
  render(<WorktreeReviewPanel request={request} session="s1" taskID="task" runID="run" archived={archived} />)
  fireEvent.click(await screen.findByRole('button', { name: '归档当前版本为任务提案' }))
  await waitFor(() => expect(archived).toHaveBeenCalledTimes(1))
  expect(request).toHaveBeenLastCalledWith('/lumo/api/tasks/task/runs/run/artifacts', expect.objectContaining({ method: 'POST', body: JSON.stringify(proposal) }))
  expect(request.mock.calls.some(([path]) => path.includes('repository-publication'))).toBe(false)
  expect(screen.getByRole('status').textContent).toContain('源代码仍需独立审核')
  expect(screen.getByText('工作树版本与范围').parentElement?.textContent).toContain('HEAD 无法覆盖这些内容')
  expect(screen.getByText(result.digest)).toBeTruthy()
})
it('blocks an inconsistent proposal version without creating an artifact', async () => {
  const request = vi.fn().mockImplementation(async path => path.includes('digest=') ? { kind: 'lumo-worktree-proposal-v1', result: { ...result, digest: 'f'.repeat(64) } } : { session_ref: 's1', results: [result] })
  render(<WorktreeReviewPanel request={request} session="s1" taskID="task" runID="run" />)
  fireEvent.click(await screen.findByRole('button', { name: '归档当前版本为任务提案' }))
  expect((await screen.findByRole('alert')).textContent).toContain('版本不一致')
  expect(request.mock.calls).toHaveLength(2)
})
