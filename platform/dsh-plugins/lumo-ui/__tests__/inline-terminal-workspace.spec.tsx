// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useChatTerminal } from '../src/client/chat-terminal.ts'
import type { InlineTerminalModel } from '../src/client/inline-terminal-screen.tsx'
import { createTerminalTabs } from '../src/client/inline-terminal-tabs.ts'
import { useWorkspaceTerminals } from '../src/client/inline-terminal-workspace.tsx'

vi.mock('../src/client/chat-terminal.ts', () => ({ useChatTerminal: vi.fn() }))
vi.mock('../src/client/inline-terminal-screen.tsx', () => ({
  InlineTerminalScreen: ({ visible }: { visible: boolean }) => <input aria-label="命令行" hidden={!visible} />,
}))

function Workspace({ cwd }: { cwd: string }) {
  const terminal = useWorkspaceTerminals({ cwd, engineIds: ['codex'] })
  return <>
    {terminal.toggle}
    <main hidden={terminal.active}><textarea aria-label="草稿" /></main>
    {terminal.panel}
  </>
}

function setup() {
  const inline = createTerminalTabs(), close = vi.fn()
  const tools = vi.fn(async () => [{ id: 'codex', label: 'Codex' }])
  const open = vi.fn<NonNullable<ReturnType<typeof useChatTerminal>>['open']>(async ({ cwd = '', engineId, label = '' }) => {
    inline.add({ id: crypto.randomUUID(), cwd, engineId, label, model: {} as InlineTerminalModel, close })
  })
  vi.mocked(useChatTerminal).mockReturnValue({ inline, tools, open })
  const view = render(<Workspace cwd="/one" />)
  return { ...view, tools, open, close }
}

afterEach(() => { cleanup(); vi.restoreAllMocks() })
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
async function launch() {
  click('终端')
  fireEvent.click(await screen.findByRole('menuitem', { name: /Codex/ }))
  return screen.findByRole('textbox', { name: '命令行' })
}

it('opens a CLI in the current project and preserves the chat draft and terminal across switches', async () => {
  const { open, close, tools } = setup()
  fireEvent.change(screen.getByRole('textbox', { name: '草稿' }), { target: { value: '未发送' } })
  const shell = await launch()
  expect(open).toHaveBeenCalledWith({ cwd: '/one', engineId: 'codex', label: 'Codex', presentation: 'primary', signal: expect.any(AbortSignal) })
  expect(screen.queryByRole('main')).toBeNull()
  click('聊天')
  expect(screen.getByDisplayValue('未发送')).toBe(screen.getByRole('textbox', { name: '草稿' }))
  click('终端')
  expect(screen.getByRole('textbox', { name: '命令行' })).toBe(shell)
  expect(open).toHaveBeenCalledTimes(1)
  expect(tools).toHaveBeenCalledTimes(1)
  expect(close).not.toHaveBeenCalled()
})

it('offers a new terminal for another project and ends a process only after confirmation', async () => {
  const { rerender, close, open } = setup()
  const shell = await launch()
  click('聊天')
  rerender(<Workspace cwd="/two" />)
  click('终端')
  expect(await screen.findByRole('menuitem', { name: /Codex/ })).toBeTruthy()
  expect(screen.queryByRole('textbox', { name: '命令行' })).toBeNull()
  expect(open).toHaveBeenCalledTimes(1)
  rerender(<Workspace cwd="/one" />)
  click('终端')
  expect(screen.getByRole('textbox', { name: '命令行' })).toBe(shell)
  vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)
  click('关闭终端 Codex')
  expect(close).not.toHaveBeenCalled()
  click('关闭终端 Codex')
  expect(close).toHaveBeenCalledTimes(1)
  expect(shell.isConnected).toBe(false)
  expect(screen.getByRole('main')).toBeTruthy()
})

it('opens another shell in the active tab’s project and keeps the first CLI mounted', async () => {
  const { open, close } = setup()
  const cli = await launch()
  click('新建终端')
  fireEvent.click(await screen.findByRole('menuitem', { name: '打开项目终端' }))
  const shell = await screen.findByRole('textbox', { name: '命令行' })
  expect(open).toHaveBeenLastCalledWith(expect.objectContaining({ cwd: '/one', engineId: undefined, presentation: 'primary', label: 'Shell' }))
  expect(shell).not.toBe(cli)
  expect(cli.isConnected).toBe(true)
  vi.spyOn(window, 'confirm').mockReturnValueOnce(true)
  click('关闭终端 Shell')
  expect(close).toHaveBeenCalledTimes(1)
  expect(screen.getByRole('textbox', { name: '命令行' })).toBe(cli)
})
