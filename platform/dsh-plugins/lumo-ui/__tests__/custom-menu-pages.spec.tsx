// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LumoOverlay } from '../src/client/index.tsx'
import { settleWorkbenchImports } from './fixtures/workbench.ts'
import { availableSurfaces, surfaceMeta } from '../src/client/surface-navigation.ts'
import { managementEntries } from '../src/client/management-catalog.ts'
import { acceptanceSurfaces, customSurfaces } from '../../../tools/ui-acceptance-plan.mjs'
import { fixtureResponse } from '../../../tools/fixtures/ui-acceptance-data.mjs'
import type { Surface } from '../src/client/surface-types.ts'

let mode: 'local' | 'standalone' | 'cluster'
let failReads: boolean
let requests: string[]
let fixtureReadFailures: string[]
beforeEach(() => {
  mode = 'cluster'; failReads = false; requests = []; fixtureReadFailures = []
  localStorage.clear()
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })))
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost')
    requests.push(`${init?.method ?? 'GET'} ${url.pathname}`)
    const result = failReads ? { status: 503, body: { error: 'CUSTOM_MENU_READ_UNAVAILABLE' } } : fixtureResponse(url, mode)
    if (result.status === 501) fixtureReadFailures.push(url.pathname)
    return Response.json(result.body, { status: result.status })
  }))
})
afterEach(() => { cleanup(); vi.unstubAllGlobals(); history.replaceState({}, '', '/') })

const open = async (surface: Surface) => {
  history.replaceState({}, '', `/?lumo=${surface}`)
  render(<LumoOverlay {...({} as Parameters<typeof LumoOverlay>[0])} />)
  await settleWorkbenchImports()
}

describe('complete custom menu route coverage', () => {
  it('keeps the browser acceptance matrix aligned with actual local and server routes', () => {
    expect(new Set(customSurfaces)).toEqual(new Set(Object.keys(surfaceMeta)))
    for (const local of [false, true]) expect(new Set(acceptanceSurfaces(local ? 'local' : 'cluster'))).toEqual(new Set(availableSurfaces(local)))
  })

  it.each(customSurfaces)('renders the %s route and returns to the conversation', async name => {
    const surface = name as Surface
    mode = surface === 'agents' || surface === 'computer' ? 'local' : 'cluster'
    await open(surface)
    const dialog = await screen.findByRole('dialog', { name: `${surfaceMeta[surface].label}工作台` })
    await waitFor(() => expect(dialog.querySelector('[aria-busy="true"]')).toBeNull())
    await act(async () => {})
    expect(dialog.querySelector('.lumo-workbench-main > main')?.textContent?.trim()).toBeTruthy()
    expect(fixtureReadFailures).toEqual([])
    expect(within(dialog).queryAllByRole('alert').map(element => element.textContent)).toEqual([])
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: `${surfaceMeta[surface].label}工作台` })).toBeNull())
    expect(requests.every(request => request.startsWith('GET '))).toBe(true)
  })

  it.each(customSurfaces)('keeps %s usable when its service reads fail', async name => {
    failReads = true
    const surface = name as Surface
    await open(surface)
    const dialog = await screen.findByRole('dialog', { name: `${surfaceMeta[surface].label}工作台` })
    await waitFor(() => expect(dialog.querySelector('[aria-busy="true"]')).toBeNull())
    expect(dialog.querySelector('.lumo-workbench-main > main')?.textContent?.trim()).toBeTruthy()
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: `${surfaceMeta[surface].label}工作台` })).toBeNull())
  })

  it('visits Agent contacts, development tools, independent sessions and the group editor', async () => {
    mode = 'local'
    await open('agents')
    await screen.findByText('你的 Agent 对话空间')
    const menu = within(screen.getByRole('navigation', { name: 'Agent 工作台', exact: true }))
    fireEvent.click(menu.getByRole('button', { name: 'Agent 通讯录' }))
    await screen.findByRole('button', { name: '创建 Agent', exact: true })
    fireEvent.click(menu.getByRole('button', { name: '开发工具与模型' }))
    await screen.findByRole('region', { name: '开发工具与模型', exact: true })
    fireEvent.click(menu.getByRole('button', { name: '独立会话', exact: true }))
    await screen.findByRole('combobox', { name: '选择 Agent 引擎', exact: true })
    fireEvent.click(menu.getByRole('button', { name: '会话与群组' }))
    fireEvent.click(await screen.findByRole('button', { name: '创建第一个群组', exact: true }))
    await screen.findByRole('textbox', { name: '团队名称', exact: true })
    expect(screen.getAllByRole('textbox', { name: /职责$/ }).length).toBeGreaterThan(0)
    expect(requests.every(request => request.startsWith('GET '))).toBe(true)
  })
})

for (const deploymentMode of ['local', 'standalone', 'cluster'] as const) {
  const local = deploymentMode === 'local'
  const entries = managementEntries({ local, clusterReady: deploymentMode === 'cluster', organization: deploymentMode === 'cluster', platformAdmin: !local })
  describe(`${deploymentMode} management menu pages`, () => {
    it.each(entries)('opens $title without issuing a write', async entry => {
      mode = deploymentMode
      await open('market')
      const select = await screen.findByRole('combobox', { name: '选择管理功能' })
      fireEvent.change(select, { target: { value: entry.id } })
      await settleWorkbenchImports()
      // Some pages contain a second, equally named region inside the route.
      // Keep the assertion anchored to the outer management panel after loading.
      const regions = await screen.findAllByRole('region', { name: entry.title, exact: true })
      const panels = regions.filter(region => region.classList.contains('lumo-management-content'))
      expect(panels).toHaveLength(1)
      const content = panels[0]!
      await waitFor(() => expect(content.textContent?.trim()).toBeTruthy())
      await waitFor(() => expect(content.querySelector('[aria-busy="true"]')).toBeNull())
      await act(async () => {})
      expect(fixtureReadFailures).toEqual([])
      expect(within(content).queryAllByRole('alert').map(element => element.textContent)).toEqual([])
      expect(select.getAttribute('value') ?? (select as HTMLSelectElement).value).toBe(entry.id)
      expect(requests.every(request => request.startsWith('GET '))).toBe(true)
    })
  })
}
