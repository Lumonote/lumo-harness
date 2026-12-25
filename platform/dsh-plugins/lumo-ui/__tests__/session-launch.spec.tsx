// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SessionLaunch } from '../src/client/session-launch.tsx'
import { useChatTerminal } from '../src/client/chat-terminal.ts'

vi.mock('../src/client/chat-terminal.ts', () => ({ useChatTerminal: vi.fn() }))
const api = { tools: vi.fn(), open: vi.fn() }
const cwd = '/dev/a project'
const choose = (name: string) => fireEvent.click(screen.getByRole('radio', { name }))
const openButton = () => screen.getByRole('button', { name: '打开终端' }) as HTMLButtonElement
const cli = () => screen.getByLabelText('命令行工具') as HTMLSelectElement
const launch = (props = {}) => render(<SessionLaunch engineId="codex-acp" cwd={cwd} setCwd={vi.fn()} recent={[]}
  busy={false} preferChat={false} chatEngine={<span>聊天引擎</span>} chatModel={<span>聊天模型</span>} {...props}>
  <button>开始会话</button>
</SessionLaunch>)

beforeEach(() => {
  vi.mocked(useChatTerminal).mockReturnValue(api)
  api.tools.mockResolvedValue([{ id: 'trae', label: 'TRAE CLI' }, { id: 'codex', label: 'Codex' }])
  api.open.mockResolvedValue(undefined)
})
afterEach(() => { cleanup(); localStorage.clear(); vi.resetAllMocks() })

it('only offers chat without native terminal services', () => {
  vi.mocked(useChatTerminal).mockReturnValue(undefined)
  launch()
  expect(screen.queryByRole('radiogroup')).toBeNull()
  expect(screen.getByText('聊天模型')).toBeDefined()
  expect(api.tools).not.toHaveBeenCalled()
})

it('preserves the project and separates chat from the explicit primary CLI launch', async () => {
  launch()
  expect(api.tools).not.toHaveBeenCalled()
  const project = screen.getByLabelText('选择项目')
  choose('终端')
  await screen.findByRole('option', { name: 'Codex' })
  expect(cli().value).toBe('codex')
  expect(screen.queryByText('聊天模型')).toBeNull()
  expect(screen.queryByText('开始会话')).toBeNull()
  fireEvent.change(cli(), { target: { value: 'trae' } })
  choose('聊天')
  expect(screen.getByText('聊天模型')).toBeDefined()
  expect(screen.getByLabelText('选择项目')).toBe(project)
  choose('终端')
  await screen.findByRole('option', { name: 'TRAE CLI' })
  expect(cli().value).toBe('trae')
  expect(api.open).not.toHaveBeenCalled()
  fireEvent.click(openButton())
  await screen.findByText('开始会话')
  expect(api.open).toHaveBeenCalledExactlyOnceWith({ cwd, engineId: 'trae', presentation: 'primary', signal: expect.any(AbortSignal), label: 'TRAE CLI' })
})

it('restores the last explicit choice without executing it and respects seeded chats', async () => {
  const first = launch()
  choose('终端')
  await screen.findByRole('option', { name: 'Codex' })
  fireEvent.change(cli(), { target: { value: 'local-shell' } })
  fireEvent.click(openButton())
  await screen.findByText('开始会话')
  expect(api.open.mock.calls[0]![0].engineId).toBeUndefined()
  first.unmount()
  const next = launch()
  await screen.findByRole('option', { name: 'Codex' })
  expect(cli().value).toBe('local-shell')
  expect(api.open).toHaveBeenCalledTimes(1)
  next.unmount()
  launch({ preferChat: true })
  expect(screen.getByText('聊天引擎')).toBeDefined()
})

it('never substitutes a different agent and blocks opening without a directory', async () => {
  const first = launch({ engineId: 'absent' })
  choose('终端')
  await screen.findByRole('option', { name: 'Codex' })
  expect(cli().value).toBe('')
  expect(openButton().disabled).toBe(true)
  first.unmount()
  launch({ cwd: '' })
  await screen.findByRole('option', { name: 'Codex' })
  expect(openButton().disabled).toBe(true)
  expect(api.open).not.toHaveBeenCalled()
})

it('recovers from failed discovery and startup, and cancels pending launches on navigation', async () => {
  api.tools.mockRejectedValueOnce(new Error('检测失败'))
  api.open.mockRejectedValueOnce(new Error('启动失败')).mockReturnValueOnce(new Promise(() => {}))
  const view = launch()
  choose('终端')
  await screen.findByText('检测失败')
  fireEvent.click(screen.getByText('重新检测'))
  await screen.findByRole('option', { name: 'Codex' })
  fireEvent.click(openButton())
  await screen.findByText('启动失败')
  fireEvent.click(openButton())
  expect((screen.getByRole('radio', { name: '聊天' }) as HTMLInputElement).disabled).toBe(true)
  const signal = api.open.mock.calls[1]![0].signal
  expect(signal.aborted).toBe(false)
  view.unmount()
  expect(signal.aborted).toBe(true)
})
