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
const catalogSource = {
  id: 'ci', provider: 'ci', label: '企业 CI', configured: true, description: '浏览构建与环境', setup: '使用 CI 连接',
  fields: [
    { key: 'base', label: '服务地址', required: true },
    { key: 'version', label: '版本', options: ['v1', 'v2'] },
    { key: 'token', label: '令牌', required: true, secret: true },
  ],
  capabilities: [
    { id: 'issues', label: '工单', kind: 'work', groupLabel: '项目', itemLabel: '工单', configured: true },
    { id: 'pipelines', label: '构建记录', kind: 'ops', groupLabel: '仓库', itemLabel: '流水线', configured: true },
    { id: 'releases', label: '部署', kind: 'ops', groupLabel: '集群', itemLabel: '环境', configured: false, setup: '需指定集群' },
  ],
}
const instance = {
  ...catalogSource, id: 'custom-1', label: '研发环境',
  profile: { values: { base: 'https://example.test/ci', version: 'v2' }, hasSecret: true },
}
const change = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } })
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

  it('按动态清单选择读取内容，不同能力与实例的结果相互独立，运维草稿包含状态且只建议排查', async () => {
    request.mockResolvedValueOnce(Response.json({ sources: [catalogSource, instance] }))
      .mockResolvedValueOnce(Response.json(data))
      .mockResolvedValueOnce(Response.json({ projects: [{ id: 'app', title: '客户端' }],
        tasks: [{ projectId: 'app', id: '#202', title: '主分支构建', state: 'failed' }] }))
    dispose = installConversationHost({ sessions: { list: { getSnapshot: () => ({ ids: [] }) } },
      layout: { selectPanel: vi.fn() }, uiWorkspace: { startSession: vi.fn() } } as unknown as ConversationHost)
    render(<TaskSourcesPanel />)
    await screen.findByText('使用 CI 连接')
    click('验证并读取')
    await screen.findByText('已连接')
    click('查看工单')
    expect(screen.getByText('修正按钮尺寸')).toBeTruthy()
    change('读取内容', 'releases')
    expect(screen.getByText('需指定集群')).toBeTruthy()
    expect(screen.queryByText('修正按钮尺寸')).toBeNull()
    expect(screen.queryByText('验证并读取')).toBeNull()
    change('读取内容', 'pipelines')
    expect(request).toHaveBeenCalledTimes(2)
    click('验证并读取')
    await screen.findByText('主分支构建')
    expect(request.mock.calls[2]![0]).toBe('/lumo/api/task-sources/ci/read')
    expect(JSON.parse(request.mock.calls[2]![1].body)).toEqual({ capability: 'pipelines' })
    change('筛选仓库', 'app')
    change('搜索流水线', 'failed')
    click('写入对话草稿 #202')
    const target = { getDraft: () => '', setDraft: vi.fn(), submit: vi.fn() }
    consumeSkillConversation(target)
    expect(target.setDraft.mock.calls[0]?.[0]).toMatch(/不执行任何变更[\s\S]+企业 CI · 构建记录 · 客户端 · #202[\s\S]+failed/u)
    expect(target.submit).not.toHaveBeenCalled()
    change('任务来源', 'custom-1')
    change('读取内容', 'pipelines')
    expect(screen.queryByText('主分支构建')).toBeNull()
    change('任务来源', 'ci')
    expect(screen.getByText('主分支构建')).toBeTruthy()
    change('读取内容', 'issues')
    expect(screen.getByText('修正按钮尺寸')).toBeTruthy()
    expect(request).toHaveBeenCalledTimes(3)
  })

  it('默认显示第一项可用能力，从设置切换能力后浏览保持选择', async () => {
    const [issues, pipelines, releases] = catalogSource.capabilities
    request.mockResolvedValueOnce(Response.json({ sources: [{ ...catalogSource, capabilities: [releases, pipelines, issues] }] }))
    render(<TaskSourcesPanel />)
    expect((await screen.findByLabelText('读取内容') as HTMLSelectElement).value).toBe('pipelines')
    change('读取内容', 'issues')
    click('验证并读取')
    await screen.findByText('已连接')
    click('查看工单')
    expect((screen.getByLabelText('读取内容') as HTMLSelectElement).value).toBe('issues')
    expect(JSON.parse(request.mock.calls[1]![1].body)).toEqual({ capability: 'issues' })
  })

  it('根据字段定义新增、编辑并确认移除实例，保存后只重新检测，浏览器不保留凭据', async () => {
    request.mockResolvedValueOnce(Response.json({ sources: [catalogSource] }))
      .mockResolvedValueOnce(Response.json({ id: instance.id }))
      .mockResolvedValueOnce(Response.json({ sources: [catalogSource, instance] }))
      .mockResolvedValueOnce(Response.json({ error: '更换服务地址后请重新填写令牌' }, { status: 400 }))
      .mockResolvedValueOnce(Response.json({ id: instance.id }))
      .mockResolvedValueOnce(Response.json({ sources: [catalogSource, instance] }))
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(Response.json({ sources: [catalogSource] }))
    render(<TaskSourcesPanel />)
    await screen.findByText('使用 CI 连接')
    click('新增实例')
    expect((screen.getByLabelText('令牌') as HTMLInputElement).type).toBe('password')
    change('实例名称', instance.label)
    change('服务地址', instance.profile.values.base)
    change('版本', 'v2')
    change('令牌', 'secret')
    click('保存实例')
    await screen.findByText('编辑实例')
    expect(request.mock.calls[1]![0]).toBe('/lumo/api/task-sources/profiles')
    expect(JSON.parse(request.mock.calls[1]![1].body)).toEqual({ provider: 'ci', label: instance.label, values: { ...instance.profile.values, token: 'secret' } })
    expect(screen.getByText('企业 CI · 研发环境')).toBeTruthy()
    expect(screen.getByText(/https:\/\/example.test\/ci/u)).toBeTruthy()
    click('编辑实例')
    expect((screen.getByLabelText('令牌') as HTMLInputElement).value).toBe('')
    expect((screen.getByLabelText('版本') as HTMLSelectElement).value).toBe('v2')
    change('服务地址', 'https://test.example.com')
    click('保存实例')
    await screen.findByText('更换服务地址后请重新填写令牌')
    expect(JSON.parse(request.mock.calls[3]![1].body)).toEqual({ provider: 'ci', id: instance.id, label: instance.label, values: { version: 'v2', base: 'https://test.example.com' } })
    change('服务地址', instance.profile.values.base)
    click('保存实例')
    await screen.findByText('编辑实例')
    click('编辑实例')
    click('移除实例')
    click('保留实例')
    expect(request).toHaveBeenCalledTimes(6)
    click('移除实例')
    click('确认移除')
    await screen.findByText('新增实例')
    expect(request.mock.calls[6]![0]).toBe('/lumo/api/task-sources/profiles/custom-1')
    expect(request.mock.calls[6]![1].method).toBe('DELETE')
    expect(request.mock.calls.some(([path]) => path.endsWith('/read'))).toBe(false)
    expect(screen.queryByText('企业 CI · 研发环境')).toBeNull()
    expect(localStorage.length).toBe(0)
    expect(sessionStorage.length).toBe(0)
  })
})
