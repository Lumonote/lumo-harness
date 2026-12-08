// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DiffReviewPanel, diffLines } from '../src/client/diff-review-panel.tsx'
afterEach(cleanup)
const row = { version: 1, session_id: 's1', agent_id: 'agent1', model_id: 'model1', provider_id: 'provider', call_id: 'call1', tool: 'write', file: 'code.ts', before: 'old', after: 'new', source: 'file-snapshot', seq: 1, time: 1 }
function submit() { fireEvent.change(screen.getByRole('textbox'), { target: { value: 's1' } }); fireEvent.click(screen.getByRole('button', { name: '读取变更' })) }
describe('diff review UI', () => {
  it('shows attributed changes with old/new line numbers', async () => {
    const request = vi.fn().mockResolvedValue({ session_ref: 's1', entries: [row] })
    render(<DiffReviewPanel request={request} />); submit()
    expect(await screen.findByText('code.ts')).toBeTruthy()
    expect(screen.getByRole('table').textContent).toContain('−old')
    expect(screen.getByRole('table').textContent).toContain('+new')
    expect(screen.getByText(/agent1 · provider\/model1/u)).toBeTruthy()
    expect(request).toHaveBeenCalledWith('/lumo/api/diff-review?session=s1')
  })
  it('does not show another session in a mismatched response', async () => {
    render(<DiffReviewPanel request={vi.fn().mockResolvedValue({ session_ref: 'other', entries: [row] })} />); submit()
    expect((await screen.findByRole('alert')).textContent).toContain('不一致')
    expect(screen.queryByRole('table')).toBeNull()
  })
  it('clears prior content when the user switches sessions', async () => {
    render(<DiffReviewPanel request={vi.fn().mockResolvedValue({ session_ref: 's1', entries: [row] })} />); submit()
    await screen.findByText('code.ts'); fireEvent.change(screen.getByRole('textbox'), { target: { value: 's2' } })
    expect(screen.queryByText('code.ts')).toBeNull()
  })
  it('keeps exact new and old line numbering around inserted and removed ranges', () => {
    expect(diffLines('a\nb\nc', 'a\nx\ny\nc')).toEqual([
      { kind: 'context', oldLine: 1, newLine: 1, text: 'a' }, { kind: 'removed', oldLine: 2, text: 'b' },
      { kind: 'added', newLine: 2, text: 'x' }, { kind: 'added', newLine: 3, text: 'y' }, { kind: 'context', oldLine: 3, newLine: 4, text: 'c' },
    ])
  })
})
