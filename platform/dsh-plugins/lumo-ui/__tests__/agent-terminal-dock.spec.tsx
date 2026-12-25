// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { ILayout } from '@deepseek-ai/dsh-client-ui-layout/client'
import { createAgentTerminalDock } from '../src/client/agent-terminal-dock.tsx'

afterEach(cleanup)

it('keeps one agent composer and its unsent draft across the split, then releases it on navigation', () => {
  const dock = createAgentTerminalDock()
  const navigation = new AbortController()
  const layout = { selectPanel: vi.fn(), beginNavigation: () => navigation.signal } as unknown as ILayout
  const Frame = ({ agent }: { agent: boolean }) => <>
    <div data-global-panel={agent || undefined}>{agent ? <dock.Seat /> : <div>普通对话</div>}</div>
    <dock.Portal><textarea aria-label="群组消息" /></dock.Portal>
  </>
  expect(dock.show(layout)).toBeUndefined()
  const view = render(<Frame agent />)
  const input = screen.getByLabelText('群组消息') as HTMLTextAreaElement
  fireEvent.change(input, { target: { value: '保留这条草稿' } })
  act(() => { expect(dock.show(layout)).toBe(navigation.signal) })
  view.rerender(<Frame agent={false} />)
  expect(screen.getByLabelText('群组消息')).toBe(input)
  expect(input.value).toBe('保留这条草稿')
  expect(input.closest('[data-terminal-docked]')).toBeTruthy()
  expect(dock.show(layout)).toBe(navigation.signal)
  expect(layout.selectPanel).toHaveBeenCalledExactlyOnceWith(null)
  act(() => navigation.abort())
  expect(screen.queryByLabelText('群组消息')).toBeNull()
  expect(screen.getByText('普通对话')).toBeTruthy()
})
