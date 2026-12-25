// @vitest-environment jsdom
import { useMemo, useState } from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { apply } from '../src/client/index.tsx'
import { conversationHost } from '../src/client/conversation-host.ts'
import { createLumoContext } from './fixtures/client-context.ts'

afterEach(() => { cleanup(); vi.unstubAllGlobals(); history.replaceState({}, '', '/') })

it.each(['skill', 'pack'] as const)('opens the composer immediately after installing a %s from the native panel', async kind => {
  const commands = kind === 'pack' ? ['research', 'writer'] : ['research']
  const item = { id: 'research', name: '测试能力', tag: '研究', category: '研究', role: '研究专家', description: '整理资料', skills: 2, command: 'research', source: 'fixture', rating: 5, downloads: 2 }
  const catalog = { source: 'seed', generatedAt: new Date().toISOString(), counts: { skills: 1, packs: 1, plugins: 0 },
    installed: { skills: [] as string[], packs: [] as string[], plugins: [], commands: {} as Record<string, string[]> } }
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input, 'http://localhost')
    if (url.pathname === '/lumo/api/skillhub/catalog') return Response.json(catalog)
    if (url.pathname === '/lumo/api/skillhub/search') return Response.json({ source: 'seed', skills: [item], packs: [item], total: 1, page: 1 })
    if (url.pathname === '/lumo/api/skillhub/install') {
      expect(JSON.parse(String(init?.body))).toEqual({ kind, id: 'research' })
      catalog.installed[kind === 'skill' ? 'skills' : 'packs'] = ['research']
      catalog.installed.commands[`${kind}:research`] = commands
      return Response.json(catalog)
    }
    if (url.pathname === '/lumo/api/agent-presets') return Response.json({ agent_presets: [], local: true })
    return Response.json({ clusterReady: false, deployment: { mode: 'local' } })
  }))
  const { context, registered } = createLumoContext()
  apply(context as never)
  const ExpertSkills = registered.find(row => row.name === 'main' && row.id === 'lumo-skillhub')!.Component
  const Dock = registered.find(row => row.name === 'conversation.input.dock' && row.id === 'lumo-native-skill-bridge')!.Component
  const Icon = registered.find(row => row.name === 'sidebar.panellist' && row.id === 'lumo-skillhub')!.Component
  const host = conversationHost()!
  const startSession = vi.fn()
  host.uiWorkspace.startSession = startSession
  const submit = vi.fn()
  let selectPanel!: (panel: string | null) => void
  host.layout.selectPanel = panel => selectPanel(panel)
  function Shell() {
    const [panel, setPanel] = useState<string | null>('lumo-skillhub')
    const [draft, setDraft] = useState('现有任务 ')
    selectPanel = setPanel
    const actions = useMemo(() => ({ setDraft, submit }), [])
    return <><aside><Icon size={20} /></aside>{panel === 'lumo-skillhub' ? <ExpertSkills /> : <><label>对话输入<textarea aria-label="对话输入" value={draft} onChange={event => setDraft(event.target.value)} /></label><Dock input={{ draft }} inputActions={actions} /></>}</>
  }
  const view = render(<Shell />)
  await screen.findByText('测试能力')
  for (const name of ['专家', '技能']) {
    const icon = screen.getByRole('tab', { name, exact: true }).querySelector('svg')!
    expect(icon.getAttribute('width')).toBe('18')
    expect(icon.getAttribute('height')).toBe('18')
  }
  expect(view.container.querySelector('aside svg')!.getAttribute('width')).toBe('20')
  if (kind === 'skill') {
    fireEvent.click(screen.getByRole('tab', { name: '技能', exact: true }))
    await screen.findByText('测试能力')
  }
  fireEvent.click(screen.getByRole('button', { name: kind === 'skill' ? '安装' : '添加专家', exact: true }))
  fireEvent.click(await screen.findByRole('button', { name: '在对话中使用 测试能力' }))
  await waitFor(() => expect((screen.getByRole('textbox', { name: '对话输入' }) as HTMLTextAreaElement).value).toBe('现有任务 ' + commands.map(name => '/' + name).join(' ') + ' '))
  expect(startSession).toHaveBeenCalledOnce()
  expect(screen.queryByRole('alert')).toBeNull()
  expect(submit).not.toHaveBeenCalled()
  expect(screen.queryByText(/请先选择工作区并创建会话/)).toBeNull()
})
