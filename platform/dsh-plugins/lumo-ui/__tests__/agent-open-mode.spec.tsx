// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { AgentOpenModePicker } from '../src/client/agent-open-mode.tsx'

const agent = { id: 'claude-code', label: 'Claude Code' }
afterEach(cleanup)

it('shows the controlled mode, exposes descriptions and lets the whole option select a mode', () => {
  const onChange = vi.fn()
  const view = render(<AgentOpenModePicker agent={agent} value="chat" onChange={onChange} />)
  const group = within(screen.getByRole('radiogroup', { name: '打开方式' }))
  expect(group.getByRole('radio', { name: '聊天', checked: true, description: '富文本消息、图表和图片' })).toBeDefined()
  expect(group.getByRole('radio', { name: '终端', checked: false, description: '使用智能体自己的 CLI' })).toBeDefined()
  fireEvent.click(group.getByText('使用智能体自己的 CLI'))
  expect(onChange).toHaveBeenCalledExactlyOnceWith('terminal')
  view.rerender(<AgentOpenModePicker agent={agent} value="terminal" onChange={onChange} />)
  expect(group.getByRole('radio', { name: '终端', checked: true })).toBeDefined()
  fireEvent.click(group.getByText('聊天'))
  expect(onChange).toHaveBeenLastCalledWith('chat')
})

it('uses separate native radio groups so keyboard navigation stays within one picker', () => {
  render(<><AgentOpenModePicker agent={agent} value="chat" onChange={vi.fn()} /><AgentOpenModePicker agent={agent} value="terminal" onChange={vi.fn()} /></>)
  const names = screen.getAllByRole('radiogroup').map(group => {
    const inputs = within(group).getAllByRole('radio') as HTMLInputElement[]
    expect(inputs.map(input => input.type)).toEqual(['radio', 'radio'])
    expect(inputs[0]!.name).toBeTruthy()
    expect(inputs[0]!.name).toBe(inputs[1]!.name)
    expect(inputs.filter(input => input.checked)).toHaveLength(1)
    return inputs[0]!.name
  })
  expect(new Set(names).size).toBe(2)
})

it('prevents changes to either option while disabled', () => {
  const onChange = vi.fn()
  render(<AgentOpenModePicker agent={agent} value="terminal" onChange={onChange} disabled />)
  for (const radio of screen.getAllByRole('radio')) expect((radio as HTMLInputElement).disabled).toBe(true)
  fireEvent.click(screen.getByText('聊天'))
  expect(onChange).not.toHaveBeenCalled()
  expect(screen.getByRole('radio', { name: '终端', checked: true })).toBeDefined()
})


it('shows the two distinct examples with the selected tools, without adding extra inputs', () => {
  const { container } = render(<AgentOpenModePicker agent={agent} terminalAgent={{ id: 'codex', label: 'Codex' }} value="terminal" onChange={vi.fn()} />)
  const previews = container.querySelectorAll('.lumo-mode-preview[aria-hidden=true]')
  expect(previews).toHaveLength(2)
  expect(previews[0]!.textContent).toContain('/login')
  expect(previews[1]!.textContent).toContain('Codex')
  expect(container.querySelectorAll('button, input, select')).toHaveLength(2)
})
