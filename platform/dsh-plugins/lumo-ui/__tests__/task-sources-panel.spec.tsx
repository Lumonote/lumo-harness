// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskSourcesPanel } from '../src/client/task-sources-panel.tsx'
import { DesktopPetTasks } from '../src/client/desktop-pet-tasks.tsx'
import { SettingsManagement } from '../src/client/settings-management.tsx'
import { LumoOverlay } from '../src/client/index.tsx'
import { consumeSkillConversation } from '../src/client/skill-conversation.ts'
import { installConversationHost, type ConversationHost } from '../src/client/conversation-host.ts'
import { OPEN_EVENT } from '../src/client/surface-navigation.ts'

const sources = ['GitHub', 'GitLab', 'Linear', 'Jira'].map(label => ({
  label, id: label.toLowerCase(), configured: label !== 'Linear', setup: label + ' 配置方式',
}))
const data = {
  projects: [{ id: 'one', title: '项目一', url: 'https://github.com/test/one' }, { id: 'two', title: '项目二' }],
  tasks: [
    { id: '#9', title: '修正按钮尺寸', description: '详情', state: 'open', projectId: 'one', url: 'https://github.com/test/one/issues/9' },
    { id: '#8', title: '调整页面', projectId: 'two', url: 'javascript:alert(1)' },
  ],
}
let request: ReturnType<typeof vi.fn>
let dispose: (() => void) | undefined
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
beforeEach(() => {
  request = vi.fn(async (path: string) => Response.json(path === '/lumo/api/task-sources' ? { sources } : data))
  vi.stubGlobal('fetch', request)
})
afterEach(() => { cleanup(); dispose?.(); dispose = undefined; localStorage.clear(); vi.unstubAllGlobals() })

describe('项目与任务来源', () => {
  it('通过原生管理设置和本机任务进入，不依赖已注册的桌宠服务，展示配置但不自动拉取', async () => {
    const close = vi.fn()
    render(<><SettingsManagement close={close} /><LumoOverlay /></>)
    click('项目与任务来源')
    expect(close).toHaveBeenCalledOnce()
    await screen.findByRole('dialog', { name: '项目与任务来源' })
    await screen.findByText('GitHub 配置方式')
    expect(request).toHaveBeenCalledTimes(1)
    expect(request.mock.calls[0]?.[0]).toBe('/lumo/api/task-sources')
    click('本机对话任务')
    const local = screen.getByRole('dialog', { name: '本机对话任务' })
    fireEvent.click(within(local).getByRole('button', { name: '项目与任务来源' }))
    await screen.findByText('GitHub 配置方式')
  })

  it('保留至少一个来源，重新打开时按本地偏好筛选，并可恢复已隐藏的来源', async () => {
    const view = render(<DesktopPetTasks onClose={() => {}} initialSources />)
    await screen.findByText('GitHub 配置方式')
    for (const name of ['GitHub', 'GitLab', 'Jira']) click('隐藏 ' + name)
    expect((screen.getByRole('button', { name: '隐藏 Linear' }) as HTMLButtonElement).disabled).toBe(true)
    view.unmount()
    render(<TaskSourcesPanel />)
    await screen.findByText('GitHub 配置方式')
    click('浏览任务')
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['Linear'])
    click('查看连接方式')
    expect(screen.getByText('Linear 配置方式')).toBeTruthy()
    const listener = vi.fn()
    window.addEventListener(OPEN_EVENT, listener)
    try {
      click('前往技能中心')
      expect(listener.mock.calls[0]?.[0].detail).toBe('skillhub')
    } finally { window.removeEventListener(OPEN_EVENT, listener) }
    click('显示 GitHub'); click('浏览任务')
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['GitHub', 'Linear'])
    expect(request.mock.calls.every(([path]) => path === '/lumo/api/task-sources')).toBe(true)
  })

  it('只在点击后通过同源 POST 读取，失败可重试，项目筛选和草稿不会自动发送', async () => {
    const selectPanel = vi.fn()
    const startSession = vi.fn()
    dispose = installConversationHost({ sessions: { list: { getSnapshot: () => ({ ids: [] }) } }, layout: { selectPanel }, uiWorkspace: { startSession } } as unknown as ConversationHost)
    render(<TaskSourcesPanel />)
    await screen.findByText('GitHub 配置方式')
    request.mockResolvedValueOnce(Response.json({ error: '读取权限不足' }, { status: 502 }))
    click('验证并读取')
    expect((await screen.findByRole('alert')).textContent).toBe('读取权限不足')
    const [path, init] = request.mock.calls[1]!
    expect(path).toBe('/lumo/api/task-sources/github/read')
    expect(init).toMatchObject({ method: 'POST', body: '{}' })
    expect(init.headers.get('X-Lumo-Api-Request')).toBe('1')
    expect(init.headers.get('Content-Type')).toBe('application/json')
    click('验证并读取')
    await screen.findByText('已连接')
    click('查看工单')
    expect(screen.queryByRole('link', { name: /#8/ })).toBeNull()
    fireEvent.change(screen.getByLabelText('筛选项目'), { target: { value: 'one' } })
    expect(screen.queryByText('调整页面')).toBeNull()
    expect(screen.getByRole('link', { name: /打开项目/ }).getAttribute('href')).toBe('https://github.com/test/one')
    fireEvent.change(screen.getByLabelText('搜索工单'), { target: { value: 'missing' } })
    expect(screen.getByText('没有符合条件的工单。')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('搜索工单'), { target: { value: '#9' } })
    click('写入对话草稿 #9')
    expect(startSession).toHaveBeenCalledOnce()
    const target = { getDraft: () => '已有内容', setDraft: vi.fn(), submit: vi.fn() }
    consumeSkillConversation(target); consumeSkillConversation(target)
    expect(target.setDraft).toHaveBeenCalledOnce()
    expect(target.setDraft.mock.calls[0]?.[0]).toMatch(/^已有内容[\s\S]+GitHub · 项目一 · #9[\s\S]+修正按钮尺寸[\s\S]+详情$/u)
    expect(target.submit).not.toHaveBeenCalled()
    expect(localStorage.length).toBe(0)
  })

  it('检测新配置时取消先前的读取，迟到的结果不会覆盖新状态', async () => {
    render(<TaskSourcesPanel />)
    await screen.findByText('GitHub 配置方式')
    request.mockImplementationOnce(() => new Promise(() => {}))
    click('验证并读取')
    const signal = request.mock.calls[1]?.[1].signal as AbortSignal
    click('重新检测')
    await waitFor(() => expect(signal.aborted).toBe(true))
    await screen.findByText('GitHub 配置方式')
    expect(screen.queryByText('已连接')).toBeNull()
  })
})
