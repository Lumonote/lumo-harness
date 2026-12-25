// @vitest-environment jsdom
import { installConversationHost, type ConversationHost } from '../src/client/conversation-host.ts'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { mountLumo, mountLumoWithSources, useWorkbenchFixture, settleWorkbenchImports } from './fixtures/workbench.ts'

describe('Lumo skills and creative workflows', () => {
  const { calls } = useWorkbenchFixture()

  it('separates experts from skills and supports creating an expert', async () => {
    const registered = mountLumo()
    const entry = registered.find(item => item.name === 'main' && item.id === 'lumo-navigation')
    const overlay = registered.find(item => item.name === 'shell.overlay')
    const Entry = entry!.Component
    const Overlay = overlay!.Component
    const Dock = registered.find(item => item.name === 'conversation.input.dock')!.Component
    const setDraft = vi.fn()
    render(<><Entry wide /><Overlay /><Dock inputActions={{ setDraft, submit: vi.fn() }} /></>)

    fireEvent.click(within(screen.getByRole('navigation', { name: 'Lumo 功能菜单' })).getByRole('button', { name: '技能中心' }))
    // 默认专家 tab：专属专家与 SkillHub 专家模板分区显示。
    expect(await screen.findByText('我的专家')).toBeTruthy()
    expect(await screen.findByText('专家模板')).toBeTruthy()
    expect(screen.getByText('合同复核 Agent')).toBeTruthy()
    expect(screen.getByText('自动化测试')).toBeTruthy()
    expect(calls.some(call => call === 'GET /lumo/api/skillhub/catalog')).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: '＋ 新建专家' }))
    fireEvent.change(screen.getByRole('textbox', { name: '专家名称' }), { target: { value: '研究专家' } })
    fireEvent.change(screen.getByRole('textbox', { name: '职责说明' }), { target: { value: '整理证据并给出结论' } })
    fireEvent.click(screen.getByRole('button', { name: '创建专家' }))
    expect(await screen.findByText(/专家「研究专家」已创建/)).toBeTruthy()
    expect(calls.some(call => call === 'POST /lumo/api/agent-presets')).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: '添加专家' }))
    expect(calls.some(call => call === 'POST /lumo/api/skillhub/install')).toBe(true)
    fireEvent.click(await screen.findByRole('button', { name: '在对话中使用 自动化测试' }))
    expect(setDraft).toHaveBeenLastCalledWith('/automation-testing ')

    // 技能 tab 只呈现单项技能及安装动作。
    fireEvent.click(within(screen.getByRole('navigation', { name: 'Lumo 功能菜单' })).getByRole('button', { name: '技能中心' }))
    fireEvent.click(screen.getByRole('tab', { name: /技能/ }))
    expect(await screen.findByText('腾讯文档 TENCENT DOCS')).toBeTruthy()
    expect(screen.getByText('下载 71.9万')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '安装' }))
    expect(await screen.findByText('已安装')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /在对话中使用 腾讯文档/ }))
    expect(setDraft).toHaveBeenLastCalledWith('/docs-live ')
    fireEvent.click(within(screen.getByRole('navigation', { name: 'Lumo 功能菜单' })).getByRole('button', { name: '技能中心' }))
    fireEvent.click(screen.getByRole('button', { name: '返回对话' }))
    expect(screen.queryByRole('tablist', { name: '技能中心目录' })).toBeNull()
  }, 15000)

  it('creates a controlled-file expert only after conflicting references are resolved', async () => {
    const baseFetch = fetch
    const writes: Record<string, unknown>[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const path = String(input)
      if (path === '/lumo/api/capabilities') return Response.json({ clusterReady: true, organization: true })
      if (path === '/lumo/api/agent-presets' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>
        writes.push(body)
        return Response.json({ ...body, id: 'controlled-expert', owner_user_id: 'palmer', revision: 1, version: '1', status: 'active' })
      }
      return baseFetch(input, init)
    }))
    const registered = mountLumo()
    const Entry = registered.find(item => item.name === 'main' && item.id === 'lumo-navigation')!.Component
    const Overlay = registered.find(item => item.name === 'shell.overlay')!.Component
    render(<><Entry wide /><Overlay /></>)
    fireEvent.click(within(screen.getByRole('navigation', { name: 'Lumo 功能菜单' })).getByRole('button', { name: '技能中心' }))
    await screen.findByText('我的专家')
    fireEvent.click(screen.getByRole('button', { name: '＋ 新建专家' }))
    const profile = screen.getByRole('combobox', { name: '产出类型' })
    await waitFor(() => expect((within(profile).getByRole('option', { name: '文本与受控文件' }) as HTMLOptionElement).disabled).toBe(false))
    fireEvent.change(profile, { target: { value: 'platform-closed-text-files-v1' } })
    fireEvent.change(screen.getByRole('textbox', { name: '专家名称' }), { target: { value: '报告专家' } })
    fireEvent.change(screen.getByRole('textbox', { name: '职责说明' }), { target: { value: '生成可独立审核的报告' } })
    const reference = screen.getByRole('textbox', { name: /系统提示引用/u })
    fireEvent.change(reference, { target: { value: 'protected' } })
    fireEvent.click(screen.getByRole('button', { name: '创建专家' }))
    expect(await screen.findByText(/文本与受控文件不能配置系统提示引用/u)).toBeTruthy()
    expect(writes).toHaveLength(0)
    expect((reference as HTMLInputElement).value).toBe('protected')
    fireEvent.change(reference, { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: '创建专家' }))
    await screen.findByText(/专家「报告专家」已创建/u)
    expect(writes).toEqual([expect.objectContaining({ output_profile: 'platform-closed-text-files-v1', system_prompt_ref: '', connector_ids: [], knowledge_space_ids: [] })])
  })

  it('keeps the home composer clean and opens creative workbenches only through /design and /ppt', async () => {
    const { registered, sources } = mountLumoWithSources()
    localStorage.setItem('lumo:currentProjectId', 'growth')
    const releaseHost = installConversationHost({
      sessions: { list: { getSnapshot: () => ({ ids: ['creative-chat'], current: 'creative-chat', byId: { 'creative-chat': { id: 'creative-chat', cwd: '/projects/growth', retainedBy: { mainView: 1 } } } }), subscribe: () => () => {} } },
      workspaces: { list: { getSnapshot: () => ({ items: [{ workspaceId: 'growth-workspace', path: '/projects/growth' }] }), subscribe: () => () => {} } },
      layout: { selectPanel() {} }, uiWorkspace: { startSession() {} },
    } as unknown as ConversationHost)

    const dock = registered.find(item => item.name === 'conversation.input.dock')
    const overlay = registered.find(item => item.name === 'shell.overlay')
    expect(dock).toBeDefined()
    expect(overlay).toBeDefined()
    const Dock = dock!.Component
    const Overlay = overlay!.Component
    let draft = ''
    const submitted: string[] = []
    const inputActions = {
      setDraft: (text: string) => { draft = text },
      submit: () => { submitted.push(draft); draft = '' },
    }

    const { container } = render(<><Dock inputActions={inputActions} /><Overlay /></>)
    // 首页不再常驻创作工作台：没有「创作能力」导航，也没有任何样例卡片。
    expect(screen.queryByRole('navigation', { name: '创作能力' })).toBeNull()
    expect(screen.queryByText('创作工作台')).toBeNull()
    expect(container.querySelector('.lumo-home-creative')).toBeNull()

    // 创作入口登记进原生 `/` 菜单。
    const lumo = sources.find(source => source.trigger === '/' && source.name === 'lumo')
    expect(lumo).toBeDefined()
    expect((await lumo!.candidates({}, { query: '' })).map(item => item.name)).toEqual(['design', 'ppt'])
    expect((await lumo!.candidates({}, { query: 'p' })).map(item => item.name)).toEqual(['ppt'])
    expect(await lumo!.matchEnter({}, '/goal 别的命令')).toBeUndefined()
    expect(lumo!.onPick({ candidate: { name: 'unknown' } })).toBeUndefined()

    const design = await lumo!.matchEnter({}, '/design 为新品准备一个审批流')
    expect(design?.claim.token).toBe('/design')
    await act(async () => {
      expect((await design!.claim.submit('为新品准备一个审批流')).kind).toBe('success')
    })
    await settleWorkbenchImports()
    expect(await screen.findByRole('heading', { name: '开放设计' })).toBeTruthy()
    const prompt = screen.getByRole('textbox', { name: '开放设计创作意图' }) as HTMLTextAreaElement
    expect(prompt.value).toBe('为新品准备一个审批流')
    // OpenDesign 官方示例：README「演示」章节的每张截图都是一张卡片，可按小节筛选、逐张查看。
    const designGallery = await screen.findByRole('region', { name: 'OpenDesign 官方示例' })
    expect(within(designGallery).getAllByRole('button', { name: /^查看样例：/ })).toHaveLength(3)
    fireEvent.click(within(designGallery).getByRole('button', { name: '原型——Web · 桌面 · 移动端' }))
    expect(within(designGallery).getAllByRole('button', { name: /^查看样例：/ })).toHaveLength(2)
    const prototypeCard = within(designGallery).getByRole('button', { name: '查看样例：Web 原型' })
    fireEvent.error(prototypeCard.querySelector('img')!)
    expect(within(prototypeCard).getByText('预览图片暂时无法加载')).toBeTruthy()
    expect(prototypeCard.querySelector('img')).toBeNull()
    fireEvent.click(prototypeCard)
    const designViewer = await screen.findByRole('dialog', { name: '样例：原型——Web · 桌面 · 移动端' })
    expect(within(designViewer).getByText('1 / 2')).toBeTruthy()
    expect(within(designViewer).getByRole('img', { name: 'Web 原型' }).getAttribute('src')).toBe('/lumo/api/skills/demos/upstream/asset?url=a')
    fireEvent.error(within(designViewer).getByRole('img', { name: 'Web 原型' }))
    expect(within(designViewer).getByText('预览图片暂时无法加载')).toBeTruthy()
    fireEvent.click(within(designViewer).getByRole('button', { name: '重新加载图片' }))
    expect(within(designViewer).getByRole('img', { name: 'Web 原型' }).getAttribute('src')).toBe('/lumo/api/skills/demos/upstream/asset?url=a')
    fireEvent.error(within(designViewer).getByRole('img', { name: 'Web 原型' }))
    fireEvent.keyDown(designViewer, { key: 'ArrowRight' })
    expect(within(designViewer).getByText('2 / 2')).toBeTruthy()
    expect(within(designViewer).getByRole('img', { name: '移动端应用原型' })).toBeTruthy()
    // 查看器里的 Esc 只关自己，工作台还在。
    fireEvent.keyDown(designViewer, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /^样例：/ })).toBeNull())
    expect(screen.getByRole('heading', { name: '开放设计' })).toBeTruthy()
    fireEvent.click(within(designGallery).getByRole('button', { name: '查看样例：移动端应用原型' }))
    fireEvent.click(within(await screen.findByRole('dialog', { name: /^样例：/ })).getByRole('button', { name: '以此样例创建' }))
    expect(prompt.value).toContain('参考 OpenDesign 官方示例「移动端应用原型」（原型——Web · 桌面 · 移动端）：三屏游戏化流程。')
    // 本地技能示例仍保留为第二组：真实文件渲染成 <img>/<iframe>，而不是 CSS 假预览。
    const htmlDemo = await screen.findByRole('button', { name: '使用原生示例：dataflow product analytics' })
    expect(htmlDemo.querySelector('iframe')?.getAttribute('src')).toContain('/lumo/api/skills/demos/asset?skill=archify')
    expect(container.querySelector('.lumo-design-preview')).toBeNull()
    fireEvent.click(htmlDemo)
    expect(prompt.value).toContain('参考「dataflow product analytics」这个原生示例')
    fireEvent.click(screen.getByRole('tab', { name: '选择开放设计类型：线框图' }))
    fireEvent.change(prompt, { target: { value: '为新品准备一个审批流' } })
    fireEvent.click(screen.getByRole('button', { name: '发送到 OpenDesign' }))
    await waitFor(() => expect(submitted).toHaveLength(1))
    expect(submitted[0]).toContain('/archify 创建线框图。为新品准备一个审批流')
    expect(submitted[0]).toContain('项目「增长项目」（growth）')
    expect(submitted[0]).toContain('/projects/growth')
    expect(submitted[0]).not.toContain('Lumo Desktop')
    await waitFor(() => expect(screen.queryByRole('heading', { name: '开放设计' })).toBeNull())

    const ppt = lumo!.onPick({ candidate: { name: 'ppt' } })
    expect(ppt?.claim.token).toBe('/ppt')
    await act(async () => { await ppt!.claim.submit('面向研发团队，控制在 15 分钟。') })
    await settleWorkbenchImports()
    expect(await screen.findByRole('heading', { name: 'PPT 生成' })).toBeTruthy()
    const pptPrompt = screen.getByRole('textbox', { name: 'PPT 对话输入' }) as HTMLTextAreaElement
    expect(pptPrompt.value).toBe('面向研发团队，控制在 15 分钟。')
    // PPT Master 官方示例：完整项目卡片，点开可逐页翻看全部幻灯片并下载 PPTX。
    const pptGallery = await screen.findByRole('region', { name: 'PPT Master 官方示例' })
    expect(within(pptGallery).getAllByRole('button', { name: /^查看样例：/ })).toHaveLength(2)
    fireEvent.click(within(pptGallery).getByRole('button', { name: 'Architecture Editorial' }))
    expect(within(pptGallery).getAllByRole('button', { name: /^查看样例：/ })).toHaveLength(1)
    fireEvent.click(within(pptGallery).getByRole('button', { name: '查看样例：Pritzker 2026 (Quick)' }))
    const deckViewer = await screen.findByRole('dialog', { name: '样例：Pritzker 2026 (Quick)' })
    expect(within(deckViewer).getByText('1 / 3')).toBeTruthy()
    expect(within(deckViewer).getAllByRole('tab')).toHaveLength(3)
    fireEvent.click(within(deckViewer).getByRole('tab', { name: '第 3 页：toc' }))
    expect(within(deckViewer).getByText('3 / 3')).toBeTruthy()
    fireEvent.click(within(deckViewer).getByRole('button', { name: '下一页' }))
    expect(within(deckViewer).getByText('1 / 3')).toBeTruthy()
    expect(within(deckViewer).getByRole('link', { name: '下载 PPTX' }).getAttribute('href')).toContain('pritzker_2026_quick.pptx')
    fireEvent.click(within(deckViewer).getByRole('button', { name: '用这个样例生成' }))
    expect(pptPrompt.value).toBe('#演示文稿生成 参考 PPT Master 官方示例「Pritzker 2026 (Quick)」（Architecture Editorial，共 3 页，当前看的是「cover」）：2026 普利兹克大师季 — 8 座新作深读。面向研发团队，控制在 15 分钟。')
    fireEvent.click(screen.getByRole('button', { name: '发送到 PPT Master' }))
    await waitFor(() => expect(submitted).toHaveLength(2))
    expect(calls.filter(call => call === 'POST /lumo/api/creative-history')).toHaveLength(2)
    expect(submitted[1]).toContain('/ppt-master 使用「演示文稿生成」样例生成原生可编辑 PPTX。')
    expect(submitted[1]).toContain('项目「增长项目」（growth）')
    expect(submitted[1]).toContain('参考 PPT Master 官方示例「Pritzker 2026 (Quick)」（Architecture Editorial，共 3 页，当前看的是「cover」）：2026 普利兹克大师季 — 8 座新作深读。')
    expect(submitted[1]).toContain('面向研发团队，控制在 15 分钟。')
    releaseHost()
  }, 15000)
})
