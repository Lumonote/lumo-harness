// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ChatTerminalButton } from '../src/client/chat-terminal-button.tsx'
import { useChatTerminal } from '../src/client/chat-terminal.ts'

vi.mock('../src/client/chat-terminal.ts', () => ({ useChatTerminal: vi.fn() }))
const list = [{ id: 'trae', label: 'TRAE CLI' }, { id: 'codex', label: 'Codex' }, { id: 'kiro', label: 'Kiro' }]
const api = { tools: vi.fn(), open: vi.fn() }
const button = () => screen.getByRole('button', { name: '打开终端' })
beforeEach(() => {
  vi.mocked(useChatTerminal).mockReturnValue(api)
  api.tools.mockResolvedValue(list)
  api.open.mockResolvedValue(undefined)
})
afterEach(() => { cleanup(); vi.resetAllMocks() })

it('does not offer terminal actions outside a local terminal host', () => {
  vi.mocked(useChatTerminal).mockReturnValue(undefined)
  render(<ChatTerminalButton cwd="/project" />)
  expect(screen.queryByRole('button')).toBeNull()
  expect(api.tools).not.toHaveBeenCalled()
})

it('loads installed tools only on demand and prioritizes the current group’s engines once', async () => {
  const { container } = render(<ChatTerminalButton cwd="/a project" engineIds={['kiro', 'codex-acp', 'kiro']} />)
  expect(api.tools).not.toHaveBeenCalled()
  fireEvent.click(button())
  await screen.findByText('Codex')
  expect(container.contains(screen.getByRole('menu'))).toBe(false)
  const items = screen.getAllByRole('menuitem')
  expect(items.map(item => item.textContent)).toEqual(['打开项目终端', 'Codex当前', 'Kiro当前', 'TRAE CLI'])
  expect(document.activeElement).toBe(items[0])
  fireEvent.keyDown(items[0]!, { key: 'ArrowDown' })
  expect(document.activeElement).toBe(items[1])
  fireEvent.click(items[1]!)
  expect(api.open).toHaveBeenCalledWith({ signal: expect.any(AbortSignal), cwd: '/a project', engineId: 'codex', sessionId: undefined })
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
})

it('opens the native project terminal without waiting for a CLI or sending any command', async () => {
  api.tools.mockReturnValue(new Promise(() => {}))
  render(<ChatTerminalButton native sessionId="native-chat" />)
  fireEvent.click(button())
  fireEvent.click(screen.getByRole('menuitem', { name: '打开项目终端' }))
  expect(api.open).toHaveBeenCalledWith({ signal: expect.any(AbortSignal), sessionId: 'native-chat', cwd: undefined, engineId: undefined })
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
})

it('keeps the project action usable after discovery fails and makes launch errors retryable', async () => {
  api.tools.mockRejectedValueOnce(new Error('读取失败'))
  api.open.mockRejectedValueOnce(new Error('无法打开终端'))
  render(<ChatTerminalButton cwd="/p" />)
  fireEvent.click(button())
  await screen.findByText('读取失败')
  fireEvent.click(screen.getByText('重新读取工具'))
  await screen.findByText('Kiro')
  const project = screen.getByRole('menuitem', { name: '打开项目终端' })
  fireEvent.click(project)
  await screen.findByText('无法打开终端')
  fireEvent.click(project)
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
  expect(api.open).toHaveBeenCalledTimes(2)
})

it('opens above a bottom toolbar, restores focus on Escape and closes outside or on project change', async () => {
  const view = render(<ChatTerminalButton cwd="/first" />)
  vi.spyOn(button(), 'getBoundingClientRect').mockReturnValue(new DOMRect(5, window.innerHeight - 34, 30, 30))
  fireEvent.click(button())
  await screen.findByText('Kiro')
  expect(screen.getByRole('menu').style.bottom).toBe('40px')
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
  expect(document.activeElement).toBe(button())
  expect(screen.queryByRole('menu')).toBeNull()
  fireEvent.click(button())
  fireEvent.pointerDown(document.body)
  expect(screen.queryByRole('menu')).toBeNull()
  fireEvent.click(button())
  view.rerender(<ChatTerminalButton cwd="/second" />)
  expect(screen.queryByRole('menu')).toBeNull()
})

it('requires a workspace before opening a terminal for a new independent session', async () => {
  render(<ChatTerminalButton cwd="" engineIds={['trae']} />)
  fireEvent.click(button())
  fireEvent.click(await screen.findByText('TRAE CLI'))
  expect(screen.getByRole('alert').textContent).toContain('选择项目文件夹')
  expect(api.open).not.toHaveBeenCalled()
})

it('cancels pending CLI launches when a different project replaces the conversation', async () => {
  api.open.mockReturnValue(new Promise(() => {}))
  const view = render(<ChatTerminalButton cwd="/first" />)
  fireEvent.click(button())
  fireEvent.click(await screen.findByText('Codex'))
  const signal = api.open.mock.calls[0]![0].signal
  expect(signal.aborted).toBe(false)
  view.rerender(<ChatTerminalButton cwd="/second" />)
  expect(signal.aborted).toBe(true)
})
