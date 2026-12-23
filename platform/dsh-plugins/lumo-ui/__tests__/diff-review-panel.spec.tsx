// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DiffReviewPanel, diffLines, diffHunks } from '../src/client/diff-review-panel.tsx'
afterEach(cleanup)
const row = { version: 1, session_id: 's1', agent_id: 'agent1', model_id: 'model1', provider_id: 'provider', call_id: 'call1', tool: 'write', file: 'code.ts', before: 'old', after: 'new', source: 'file-snapshot', seq: 1, time: 1 }
function submit() { fireEvent.change(screen.getByRole('textbox'), { target: { value: 's1' } }); fireEvent.click(screen.getByRole('button', { name: '读取变更' })) }
describe('diff review UI', () => {
  it('shows attributed changes with old/new line numbers', async () => {
    const request = vi.fn().mockResolvedValue({ session_ref: 's1', entries: [{ ...row, before: 'same\nold', after: 'same\nnew' }] })
    render(<DiffReviewPanel request={request} />); submit()
    const table = await screen.findByRole('table', { name: 'code.ts 代码变更' })
    expect(table.textContent).toContain('−old')
    expect(table.textContent).toContain('+new')
    expect(table.querySelector('tr.lumo-diff-added')?.getAttribute('title')).toBe('Agent agent1 · model1 · s1')
    expect(table.querySelector('tr.lumo-diff-removed')?.getAttribute('title')).toBe('Agent agent1 · model1 · s1')
    expect(table.querySelector('tr.lumo-diff-context')?.getAttribute('title')).toBeNull()
    expect(screen.getByText(/agent1 · provider\/model1/u)).toBeTruthy()
    expect(request).toHaveBeenCalledWith('/lumo/api/diff-review?session=s1', { signal: expect.any(AbortSignal) })
  })
  it('does not show another session in a mismatched response', async () => {
    render(<DiffReviewPanel request={vi.fn().mockResolvedValue({ session_ref: 'other', entries: [row] })} />); submit()
    expect((await screen.findByRole('alert')).textContent).toContain('不一致')
    expect(screen.queryByRole('table')).toBeNull()
  })
  it('clears prior content when the user switches sessions', async () => {
    render(<DiffReviewPanel request={vi.fn().mockResolvedValue({ session_ref: 's1', entries: [row] })} />); submit()
    await screen.findByRole('table', { name: 'code.ts 代码变更' }); fireEvent.change(screen.getByRole('textbox'), { target: { value: 's2' } })
    expect(screen.queryByText('code.ts')).toBeNull()
  })
  it('creates separate hunks and preserves unchanged interior lines and large-file anchors', () => {
    const before = Array.from({ length: 2000 }, (_, i) => `line ${i}`).join('\n')
    const after = before.replace('line 10\n', 'changed 10\n').replace('line 1990\n', 'changed 1990\n')
    const hunks = diffHunks(before, after)
    expect(hunks).toHaveLength(2)
    expect(hunks[0]!.lines.filter(line => line.kind === 'removed').map(line => line.oldLine)).toEqual([11])
    expect(hunks[1]!.lines.filter(line => line.kind === 'added').map(line => line.newLine)).toEqual([1991])
    expect(diffHunks(before, before)).toEqual([])
  })
  it('loads a task session directly and filters files and calls independently', async () => {
    const request = vi.fn().mockResolvedValue({ session_ref: 's1', entries: [row, { ...row, file: 'second.ts', call_id: 'c2', seq: 2 }] })
    render(<DiffReviewPanel request={request} initialSession="s1" />)
    await screen.findByRole('combobox', { name: '按文件筛选' })
    fireEvent.change(screen.getByRole('combobox', { name: '按文件筛选' }), { target: { value: 'second.ts' } })
    expect(screen.getByRole('table').textContent).toContain('+new')
    fireEvent.change(screen.getByRole('combobox', { name: '按调用筛选' }), { target: { value: 'call1' } })
    expect(screen.queryByRole('table')).toBeNull()
    expect(screen.getByRole('status').textContent).toContain('没有同时匹配')
  })
  it('saves comments with the selected immutable version and clears them on session change', async () => {
    const digest = 'a'.repeat(64), comment = { session_id: 's1', entry_seq: 1, call_id: 'call1', file: 'code.ts', version_digest: digest, author_id: 'user', text: '请补充边界检查' }
    const request = vi.fn().mockImplementation(async (_path, init) => init?.method === 'POST' ? { comment: { ...comment, id: JSON.parse(init.body).id } } : { session_ref: 's1', entries: [{ ...row, version_digest: digest }], comments_enabled: true })
    render(<DiffReviewPanel request={request} initialSession="s1" />)
    fireEvent.change(await screen.findByRole('textbox', { name: 'code.ts 评论' }), { target: { value: comment.text } })
    fireEvent.click(screen.getByRole('button', { name: '保存评论' }))
    expect(await screen.findByText(comment.text, { selector: 'span' })).toBeTruthy()
    expect(JSON.parse(request.mock.calls[1]![1].body)).toMatchObject({ version_digest: digest, entry_seq: 1, call_id: 'call1', file: 'code.ts' })
    fireEvent.change(screen.getByRole('textbox', { name: '变更审阅会话 ID' }), { target: { value: 's2' } })
    expect(screen.queryByText(comment.text, { selector: 'span' })).toBeNull()
  })
  it('keeps exact new and old line numbering around inserted and removed ranges', () => {
    expect(diffLines('a\nb\nc', 'a\nx\ny\nc')).toEqual([
      { kind: 'context', oldLine: 1, newLine: 1, text: 'a' }, { kind: 'removed', oldLine: 2, text: 'b' },
      { kind: 'added', newLine: 2, text: 'x' }, { kind: 'added', newLine: 3, text: 'y' }, { kind: 'context', oldLine: 3, newLine: 4, text: 'c' },
    ])
  })
})
