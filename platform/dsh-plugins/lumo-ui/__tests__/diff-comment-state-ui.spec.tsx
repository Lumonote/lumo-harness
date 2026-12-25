// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { DiffComment, DiffCommentResolution, DiffReviewEntry } from '../../../shared/seam-contracts/diff-attribution.ts'
import { DiffReviewPanel } from '../src/client/diff-review-panel.tsx'
afterEach(cleanup)
const entry: DiffReviewEntry = { version: 1, session_id: 's1', agent_id: 'a', model_id: 'm', provider_id: 'p', call_id: 'call', tool: 'edit', file: 'code.ts', before: 'old', after: 'new', source: 'file-snapshot', seq: 1, time: 1, version_digest: 'a'.repeat(64) }
const comment: DiffComment = { id: '00000000-0000-4000-8000-000000000001', realm: 'r', session_id: 's1', author_id: 'user', created_at: 1, entry_seq: 1, call_id: 'call', file: 'code.ts', version_digest: entry.version_digest!, text: '请检查边界' }
const state = (revision = 1): DiffCommentResolution => ({ id: '00000000-0000-4000-8000-000000000002', revision, status: revision % 2 ? 'resolved' : 'open', author_id: 'user', created_at: revision })
const response = (comments = [comment]) => ({ session_ref: 's1', entries: [entry], comments, comments_enabled: true, comment_state_enabled: true })

it('resolves, filters and reopens a comment using the current revision and re-reads authority after each write', async () => {
  let saved = { ...comment }
  const history: DiffCommentResolution[] = []
  const request = vi.fn().mockImplementation(async (path, init) => {
    if (init?.method !== 'POST') return path.includes('&comment=') ? { session_ref: 's1', comment_id: comment.id, history } : response([saved])
    const body = JSON.parse(init.body)
    const resolution = { id: body.id, revision: body.expected_revision + 1, status: body.status, author_id: 'user', created_at: 2 }
    saved = { ...saved, resolution }; history.push(resolution)
    return { session_ref: 's1', comment_id: comment.id, resolution }
  })
  render(<DiffReviewPanel request={request} initialSession="s1" />)
  fireEvent.click(await screen.findByRole('button', { name: '标记已处理' }))
  await screen.findByRole('button', { name: '重新打开' })
  expect(JSON.parse(request.mock.calls[1]![1].body)).toMatchObject({ comment_id: comment.id, version_digest: entry.version_digest, expected_revision: 0, status: 'resolved' })
  expect(request.mock.calls[2]![0]).toBe('/lumo/api/diff-review?session=s1')
  expect(screen.getByText('0 条待处理 · 1 条已处理')).toBeTruthy()
  fireEvent.change(screen.getByRole('combobox', { name: '按评论状态筛选' }), { target: { value: 'open' } })
  expect(screen.queryByRole('article')).toBeNull()
  fireEvent.change(screen.getByRole('combobox', { name: '按评论状态筛选' }), { target: { value: 'resolved' } })
  fireEvent.click(screen.getByRole('button', { name: '重新打开' }))
  await screen.findByText('1 条待处理 · 0 条已处理')
  fireEvent.change(screen.getByRole('combobox', { name: '按评论状态筛选' }), { target: { value: 'all' } })
  fireEvent.click(screen.getByRole('button', { name: '查看处理历史' }))
  const list = await screen.findByRole('list', { name: '评论处理历史' })
  expect(within(list).getAllByRole('listitem')).toHaveLength(2)
  expect(list.textContent).toContain('重新打开')
})

it('reuses the same operation id after a lost response and does not replace newer state with an old receipt', async () => {
  let writes = 0, reads = 0
  const request = vi.fn().mockImplementation(async (_path, init) => {
    if (init?.method !== 'POST') return response([reads++ ? { ...comment, resolution: state(2) } : comment])
    if (++writes === 1) throw new Error('连接中断')
    const body = JSON.parse(init.body)
    return { session_ref: 's1', comment_id: comment.id, resolution: { ...state(), id: body.id } }
  })
  render(<DiffReviewPanel request={request} initialSession="s1" />)
  fireEvent.click(await screen.findByRole('button', { name: '标记已处理' }))
  await screen.findByRole('alert')
  fireEvent.click(screen.getByRole('button', { name: '标记已处理' }))
  await screen.findByText('user · 修订 2')
  expect(screen.getByRole('button', { name: '标记已处理' })).toBeTruthy()
  const bodies = request.mock.calls.filter(call => call[1]?.method === 'POST').map(call => call[1].body)
  expect(bodies[0]).toBe(bodies[1])
})

it('keeps conflicting state unchanged and offers a reload before another decision', async () => {
  const request = vi.fn().mockImplementation(async (_path, init) => { if (init?.method === 'POST') throw new Error('评论状态已变化'); return response() })
  render(<DiffReviewPanel request={request} initialSession="s1" />)
  fireEvent.click(await screen.findByRole('button', { name: '标记已处理' }))
  expect((await screen.findByRole('alert')).textContent).toContain('评论状态已变化')
  expect(screen.queryByRole('button', { name: '重新打开' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '重新读取评论' }))
  await waitFor(() => expect(request).toHaveBeenCalledTimes(3))
})

it('shows stale version comments once, keeps audit history available and prevents state writes', async () => {
  const old = { ...comment, version_digest: 'b'.repeat(64), resolution: state() }
  const request = vi.fn().mockImplementation(async path => path.includes('&comment=') ? { session_ref: 's1', comment_id: comment.id, history: [state()] } : response([old]))
  render(<DiffReviewPanel request={request} initialSession="s1" />)
  const summary = await screen.findByText('历史版本评论（1）')
  fireEvent.click(summary)
  expect(screen.getAllByText(comment.text, { selector: 'span' })).toHaveLength(1)
  expect(screen.queryByRole('button', { name: '重新打开' })).toBeNull()
  expect(screen.queryByRole('button', { name: '标记已处理' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '查看处理历史' }))
  expect(await screen.findByRole('list', { name: '评论处理历史' })).toBeTruthy()
})

it('ignores a late state response after switching sessions', async () => {
  let resolve!: (value: unknown) => void
  const request = vi.fn().mockImplementation(async (_path, init) => init?.method === 'POST' ? new Promise(done => { resolve = done }) : response())
  render(<DiffReviewPanel request={request} initialSession="s1" />)
  fireEvent.click(await screen.findByRole('button', { name: '标记已处理' }))
  const body = JSON.parse(request.mock.calls[1]![1].body)
  fireEvent.change(screen.getByRole('textbox', { name: '变更审阅会话 ID' }), { target: { value: 's2' } })
  await act(async () => resolve({ session_ref: 's1', comment_id: comment.id, resolution: { ...state(), id: body.id } }))
  expect(screen.queryByRole('article')).toBeNull()
  expect(request).toHaveBeenCalledTimes(2)
})

it('rejects a mismatched state receipt without refreshing or marking the comment resolved', async () => {
  const request = vi.fn().mockImplementation(async (_path, init) => init?.method === 'POST' ? { session_ref: 'other', comment_id: comment.id, resolution: state() } : response())
  render(<DiffReviewPanel request={request} initialSession="s1" />)
  fireEvent.click(await screen.findByRole('button', { name: '标记已处理' }))
  expect((await screen.findByRole('alert')).textContent).toContain('回执不一致')
  expect(request).toHaveBeenCalledTimes(2)
  expect(screen.queryByRole('button', { name: '重新打开' })).toBeNull()
})

it('supports older comment stores without offering unsupported state operations', async () => {
  render(<DiffReviewPanel request={vi.fn().mockResolvedValue({ ...response(), comment_state_enabled: false })} initialSession="s1" />)
  await screen.findByText(comment.text, { selector: 'span' })
  expect(screen.queryByRole('button', { name: '标记已处理' })).toBeNull()
  expect(screen.queryByRole('button', { name: '查看处理历史' })).toBeNull()
})
