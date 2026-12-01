// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apply } from '../src/client/index.tsx'
import { createLumoContext } from './fixtures/client-context.ts'

const expert = (id: string, name: string) => ({ id, name, description: `${name}的职责`, owner_user_id: 'test', status: 'active', version: '1', revision: 1, provider: 'custom', model_ref: `${id}-model`, connector_ids: [], knowledge_space_ids: [], max_concurrency: 1 })
const experts = [expert('research', '研究专家'), expert('review', '评审专家')]
const skill = (id: string) => ({ id, name: id, tag: '测试', description: '测试能力', source: 'seed', command: id, rating: 1, downloads: 0 })
const catalog = { source: 'seed', generatedAt: '', counts: { skills: 25, packs: 0, plugins: 0 }, categories: { skills: ['全部', '测试'], packs: ['全部'] }, installed: { skills: [], packs: [], plugins: [] } }
type RequestHandler = (url: URL, init?: RequestInit) => Response | Promise<Response> | undefined
let intercept: RequestHandler
let calls: string[]

function mount() {
  const { context, registered } = createLumoContext()
  apply(context as never)
  const entry = registered.find(item => item.name === 'main' && item.id === 'lumo-skillhub')!
  expect(registered.some(item => item.name === 'sidebar.panellist' && item.id === 'lumo-skillhub')).toBe(true)
  const ExpertSkills = entry.Component
  return render(<ExpertSkills />)
}

beforeEach(() => {
  calls = []; intercept = () => undefined
  history.replaceState({}, '', '/')
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost')
    calls.push(`${init?.method ?? 'GET'} ${url.pathname}${url.search}`)
    const override = intercept(url, init)
    if (override) return override
    if (url.pathname === '/lumo/api/overview') return Response.json({ deployment: { mode: 'local', clusterReady: false } })
    if (url.pathname === '/lumo/api/cluster-capabilities' || url.pathname === '/lumo/api/capabilities') return Response.json({ clusterReady: false })
    if (url.pathname === '/lumo/api/agent-presets') return Response.json({ local: true, agent_presets: experts })
    if (url.pathname === '/lumo/api/skillhub/catalog') return Response.json(catalog)
    if (url.pathname === '/lumo/api/skillhub/search') {
      const skills = url.searchParams.get('kind') === 'skill' ? [skill('测试技能')] : []
      return Response.json({ source: 'seed', skills, packs: [], total: skills.length, page: 1 })
    }
    return Response.json({ error: 'not_available_in_fixture' }, { status: 503 })
  }))
})
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('home sidebar expert and skill menu', () => {
  it('mounts the expert directory directly in the main panel and exposes keyboard tabs', async () => {
    mount()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(await screen.findByText('研究专家')).toBeTruthy()
    const tab = screen.getByRole('tab', { name: '专家', exact: true })
    const skills = screen.getByRole('tab', { name: '技能', exact: true })
    expect(tab.tabIndex).toBe(0); expect(skills.tabIndex).toBe(-1)
    tab.focus(); fireEvent.keyDown(tab, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(skills)
    await screen.findByText('测试技能')
    expect(screen.getByRole('tabpanel', { name: '技能' }).id).toBe(skills.getAttribute('aria-controls'))
    fireEvent.keyDown(skills, { key: 'Home' })
    expect(document.activeElement).toBe(tab)
    expect(tab.getAttribute('aria-selected')).toBe('true')
  })

  it('keeps personal experts editable when the template catalog fails and recovers both reads', async () => {
    let failed = true
    intercept = url => url.pathname === '/lumo/api/skillhub/catalog' && failed ? Response.json({ error: '目录暂不可用' }, { status: 503 }) : undefined
    mount()
    await screen.findByText('研究专家')
    expect(screen.getByRole('alert').textContent).toContain('目录暂不可用')
    expect(screen.getByRole('button', { name: '＋ 新建专家' }).hasAttribute('disabled')).toBe(false)
    failed = false
    fireEvent.click(screen.getByRole('button', { name: '重新读取目录' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(calls.filter(path => path.includes('/skillhub/search?'))).toHaveLength(2)
  })

  it('keeps the loaded directory when activating the already selected tab', async () => {
    mount()
    await screen.findByText('研究专家')
    const tab = screen.getByRole('tab', { name: '技能', exact: true })
    fireEvent.click(tab)
    await screen.findByText('测试技能')
    const reads = calls.filter(path => path.includes('/skillhub/search?')).length
    fireEvent.click(tab)
    expect(screen.getByText('测试技能')).toBeTruthy()
    fireEvent.keyDown(tab, { key: 'End' })
    expect(screen.getByText('测试技能')).toBeTruthy()
    expect(calls.filter(path => path.includes('/skillhub/search?'))).toHaveLength(reads)
  })

  it('refreshes the failed search instead of only refreshing catalog metadata', async () => {
    let failed = true
    intercept = url => url.pathname === '/lumo/api/skillhub/search' && failed ? Response.json({ error: '查询失败' }, { status: 503 }) : undefined
    mount()
    await screen.findByText('研究专家')
    expect((await screen.findByRole('alert')).textContent).toContain('查询失败')
    failed = false
    fireEvent.click(screen.getByRole('button', { name: '刷新', exact: true }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(calls.filter(path => path.includes('/skillhub/search?'))).toHaveLength(2)
  })

  it('replaces uncontrolled editor fields when selecting a different expert', async () => {
    let written: Record<string, unknown> | undefined
    intercept = (url, init) => {
      if (url.pathname !== '/lumo/api/agent-presets/review' || init?.method !== 'PATCH') return
      written = JSON.parse(String(init.body)) as Record<string, unknown>
      return Response.json({ ...experts[1], ...written, revision: 2 })
    }
    mount()
    await screen.findByText('研究专家')
    const edit = (name: string) => fireEvent.click(within(screen.getByText(name).closest('article')!).getByRole('button', { name: '编辑' }))
    edit('研究专家')
    fireEvent.change(screen.getByRole('textbox', { name: '专家名称' }), { target: { value: '未保存的修改' } })
    edit('评审专家')
    expect((screen.getByRole('textbox', { name: '专家名称' }) as HTMLInputElement).value).toBe('评审专家')
    expect((screen.getByRole('textbox', { name: '模型', exact: true }) as HTMLInputElement).value).toBe('review-model')
    fireEvent.click(screen.getByRole('button', { name: '保存修改' }))
    await screen.findByText('专家「评审专家」已更新。')
    expect(written).toMatchObject({ name: '评审专家', description: '评审专家的职责', model_ref: 'review-model', revision: 1 })
  })

  it('offers manual pagination, retains prior results after a failure and retries the same page', async () => {
    let failed = true
    intercept = url => {
      if (url.pathname !== '/lumo/api/skillhub/search' || url.searchParams.get('kind') !== 'skill') return
      const page = Number(url.searchParams.get('page'))
      if (page === 2 && failed) return Response.json({ error: '下一页暂不可用' }, { status: 503 })
      return Response.json({ source: 'seed', total: 25, page, skills: page === 1 ? Array.from({ length: 24 }, (_, i) => skill(`能力-${i}`)) : [skill('能力-23'), skill('能力-24')], packs: [] })
    }
    mount()
    await screen.findByText('研究专家')
    fireEvent.click(screen.getByRole('tab', { name: '技能', exact: true }))
    await screen.findByText('能力-0')
    fireEvent.click(screen.getByRole('button', { name: '加载更多技能' }))
    await screen.findByText('下一页暂不可用')
    expect(screen.getByText('能力-0')).toBeTruthy()
    failed = false
    fireEvent.click(screen.getByRole('button', { name: '重试查询' }))
    await screen.findByText('能力-24')
    expect(screen.getAllByText('能力-23')).toHaveLength(1)
    expect(screen.queryByRole('button', { name: '加载更多技能' })).toBeNull()
    expect(calls.filter(path => path.includes('kind=skill') && path.includes('page=2'))).toHaveLength(2)
  })

  it.each(['评审专家', '研究专家'])('preserves the %s draft opened while a previous editor is saving', async nextName => {
    let finish: ((response: Response) => void) | undefined
    intercept = (url, init) => {
      if (url.pathname === '/lumo/api/agent-presets/research' && init?.method === 'PATCH') {
        return new Promise<Response>(resolve => { finish = resolve })
      }
    }
    mount()
    await screen.findByText('研究专家')
    const edit = (name: string) => fireEvent.click(within(screen.getByText(name).closest('article')!).getByRole('button', { name: '编辑' }))
    edit('研究专家')
    fireEvent.click(screen.getByRole('button', { name: '保存修改' }))
    await waitFor(() => expect(finish).toBeDefined())
    fireEvent.click(screen.getByRole('button', { name: '关闭编辑专家' }))
    edit(nextName)
    fireEvent.change(screen.getByRole('textbox', { name: '专家名称' }), { target: { value: '评审专家的未保存草稿' } })
    finish!(Response.json({ ...experts[0], revision: 2 }))
    await screen.findByText('专家「研究专家」已更新。')
    expect((screen.getByRole('textbox', { name: '专家名称' }) as HTMLInputElement).value).toBe('评审专家的未保存草稿')
    if (nextName === '研究专家') expect(screen.getByText(/当前修订 2/)).toBeTruthy()
  })

  it('does not close a different editor when an earlier deletion finishes', async () => {
    let finish: ((response: Response) => void) | undefined
    intercept = (url, init) => {
      if (url.pathname === '/lumo/api/agent-presets/research' && init?.method === 'DELETE') {
        return new Promise<Response>(resolve => { finish = resolve })
      }
    }
    mount()
    await screen.findByText('研究专家')
    const research = within(screen.getByText('研究专家').closest('article')!)
    fireEvent.click(research.getByRole('button', { name: '编辑' }))
    fireEvent.click(research.getByRole('button', { name: '删除', exact: true }))
    fireEvent.click(research.getByRole('button', { name: '确认删除', exact: true }))
    await waitFor(() => expect(finish).toBeDefined())
    fireEvent.click(within(screen.getByText('评审专家').closest('article')!).getByRole('button', { name: '编辑' }))
    fireEvent.change(screen.getByRole('textbox', { name: '专家名称' }), { target: { value: '保留这份草稿' } })
    finish!(Response.json({ ok: true }))
    await screen.findByText('专家「研究专家」已删除。')
    expect((screen.getByRole('textbox', { name: '专家名称' }) as HTMLInputElement).value).toBe('保留这份草稿')
    expect(screen.queryByText('研究专家', { exact: true })).toBeNull()
  })
})
