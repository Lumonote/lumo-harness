// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { installConversationHost, type ConversationHost } from '../src/client/conversation-host.ts'
import { DevelopmentTools } from '../src/client/development-tools.tsx'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })
const engines = [
  { id: 'zcode', label: 'ZCode', protocol: 'acp', available: false, integration: 'community-adapter' as const, homepage: 'https://github.com/william0wang/zcode-acp', reason: '请安装适配器' },
  { id: 'qoder', label: 'Qoder CLI', protocol: 'acp', available: true, integration: 'native' as const, homepage: 'https://docs.qoder.com/cli/acp' },
]
it('starts with an available tool and keeps missing tools searchable with setup instructions', () => {
  render(<DevelopmentTools engines={engines} identity="scope" refresh={vi.fn()} createAgent={vi.fn()} openSession={vi.fn()} />)
  expect(screen.getByRole('region', { name: 'Qoder CLI 配置' })).toBeDefined()
  fireEvent.change(screen.getByLabelText('搜索开发工具'), { target: { value: 'zcode' } })
  fireEvent.click(screen.getByRole('button', { name: /ZCode/ }))
  expect(screen.getByText('社区 ACP 适配器')).toBeDefined()
  expect(screen.getByRole('link', { name: '安装与接入说明' }).getAttribute('href')).toBe(engines[0]!.homepage)
  expect(screen.getByRole('region', { name: 'ZCode 配置' }).textContent).toContain('请安装适配器')
})

it('opens built-in chat directly, keeping the desktop app out of the ACP launcher', () => {
  const startSession = vi.fn(), openSession = vi.fn(), request = vi.fn()
  vi.stubGlobal('fetch', request)
  const uninstall = installConversationHost({ uiWorkspace: { startSession }, layout: { selectPanel: vi.fn() } } as unknown as ConversationHost)
  try {
    render(<DevelopmentTools engines={[...engines, { id: 'deepseek-harness', label: 'DeepSeek Harness', protocol: 'acp', available: false }]} identity="scope" refresh={vi.fn()} createAgent={vi.fn()} openSession={openSession} />)
    fireEvent.change(screen.getByLabelText('搜索开发工具'), { target: { value: 'deepseek' } })
    expect(screen.queryByText('CLI 安装')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '新建普通对话' }))
    expect(startSession).toHaveBeenCalledOnce()
    fireEvent.change(screen.getByLabelText('搜索开发工具'), { target: { value: 'Claude Desktop' } })
    expect(screen.getByRole('link', { name: /下载 Claude Desktop/ }).getAttribute('href')).toBe('https://claude.com/download')
    expect(screen.queryByText('用此工具创建 Agent')).toBeNull()
    expect(openSession).not.toHaveBeenCalled()
    expect(request).not.toHaveBeenCalled()
  } finally { cleanup(); uninstall() }
})

it('shows one-click installation for a missing managed tool without running it', async () => {
  const tool = { engineId: 'antigravity', supported: true, latestOnly: true, source: 'Google', directory: '/test' }
  const request = vi.fn(async () => Response.json({ tool }))
  vi.stubGlobal('fetch', request)
  render(<DevelopmentTools engines={[{ id: 'antigravity', label: 'Antigravity', protocol: 'acp', available: false, managedInstall: true }]} identity="scope" refresh={vi.fn()} createAgent={vi.fn()} openSession={vi.fn()} />)
  fireEvent.click(screen.getByRole('button', { name: /Antigravity/ }))
  expect(await screen.findByRole('button', { name: '在线安装' })).toBeDefined()
  expect(screen.queryByLabelText('CLI 安装版本')).toBeNull()
  expect(request).toHaveBeenCalledTimes(1)
  expect(request).toHaveBeenCalledWith('/lumo/api/acp/engines/antigravity/installation', expect.objectContaining({ signal: expect.anything() }))
})
