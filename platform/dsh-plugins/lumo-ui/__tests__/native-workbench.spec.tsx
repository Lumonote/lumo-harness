// @vitest-environment jsdom
import { mkdtempSync, rmSync } from 'node:fs'
import type { ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ComponentType } from 'react'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { Context, Service } from '@deepseek-ai/cordis'
import { nativeRenderer } from './fixtures/native-renderer.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { installNativeWorkbench } from '../src/client/native-workbench.tsx'
import { conversationHost } from '../src/client/conversation-host.ts'
import { hasNativeSurface, openSurface } from '../src/client/surface-navigation.ts'
import { RoleRoomStore } from '../../acp-engines/src/role-room-store.ts'
import { RoleRooms } from '../../acp-engines/src/role-rooms.ts'
import { handleRoleRoomRoute } from '../../acp-engines/src/role-room-routes.ts'

let ctx: Context
const { SlotRegistry } = nativeRenderer()
const Empty = () => null
afterEach(async () => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); await ctx?.fiber.dispose(); history.replaceState({}, '', '/') })

describe('actual Cordis and native SlotRegistry assembly', () => {
  async function assemble(mode: string) {
    ctx = new Context(); await ctx.plugin(SlotRegistry)
    const selectPanel = vi.fn((id: string) => { expect(ctx.slots.entries('main').some(entry => entry.options.key === id)).toBe(true) })
    ctx.provide('sessions', { list: { getSnapshot: () => ({ ids: [], byId: {} }) } } as never)
    if (mode === 'service') {
      await ctx.plugin(class extends Service { constructor(scope: Context) { super(scope, 'workspaces') } })
      await ctx.plugin(class extends Service { constructor(scope: Context) { super(scope, 'uiWorkspace') } })
    } else {
      ctx.provide('workspaces', {} as never); ctx.provide('uiWorkspace', {} as never)
    }
    ctx.provide('layout', { selectPanel } as never)
    history.replaceState({}, '', '/?lumo=agents')
    const extension = ctx.plugin({ inject: ['slots'], apply: scope => installNativeWorkbench(scope, Empty, Empty) })
    await extension
    expect(selectPanel).not.toHaveBeenCalled()
    const releaseShell = ctx.slots.register({ name: 'root', children: {
      main: { kind: 'keyed', scope: 'root' }, 'sidebar.workspaces': { kind: 'single', scope: 'root' }, 'sidebar.panellist': { kind: 'list', scope: 'root' },
    } } as never, Empty)
    ctx.slots.register({ name: 'sidebar.workspaces', priority: 0 }, Empty)
    await vi.waitFor(() => expect(selectPanel).toHaveBeenCalledWith('lumo-agents'))
    return { selectPanel, extension, releaseShell }
  }
  it.each(['provided', 'service'])('assembles %s services, waits for main declaration and disposes cleanly', async mode => {
    const { selectPanel, extension, releaseShell } = await assemble(mode)
    expect(ctx.slots.entries('sidebar.workspaces').map(entry => entry.options.priority)).toEqual([-10, 0])
    expect(ctx.slots.spec('sidebar.navigation' as never)).toBeUndefined()
    expect(ctx.slots.entries('sidebar.panellist').map(entry => [entry.options.id, entry.options.label])).toEqual([
      ['lumo-agents', '对话与群组'], ['lumo-skillhub', '专家与技能'], ['lumo-navigation', '工作台'],
    ])
    expect(ctx.slots.entries('main').some(entry => entry.options.key === 'lumo-skillhub')).toBe(true)
    expect(conversationHost()).toBeDefined(); expect(hasNativeSurface('agents')).toBe(true)
    openSurface('agents'); expect(selectPanel).toHaveBeenCalledTimes(2)
    await extension.dispose()
    expect(ctx.slots.entries('sidebar.workspaces').map(entry => entry.options.priority)).toEqual([0])
    expect(ctx.slots.entries('main')).toHaveLength(0); expect(conversationHost()).toBeUndefined(); expect(hasNativeSurface('agents')).toBe(false)
    expect(ctx.slots.entries('sidebar.panellist')).toHaveLength(0)
    releaseShell()
  })

  it('opens stored discussions in the native panel and only saves a contact on explicit confirmation', async () => {
    await assemble('provided')
    const Panel = ctx.slots.entries('main').find(entry => entry.options.key === 'lumo-agents')!.component as ComponentType
    const modelScope = { realm: 'local', userId: 'owner', projectId: 'project' }
    const dir = mkdtempSync(join(tmpdir(), 'lumo-native-')), file = join(dir, 'rooms.json'), createdAt = '2026-12-09T09:00:00Z'
    const engine = { get: vi.fn(), list: vi.fn(), probeStatic: vi.fn(), createSession: vi.fn(), resume: vi.fn(), prompt: vi.fn(), subscribe: vi.fn(), cancel: vi.fn(), close: vi.fn(), setModel: vi.fn() }
    const roles = [
      { id: 'lead', name: '协调员', engineId: 'test', instruction: '核对交付清单', modelId: 'large' },
      { id: 'dev', name: '开发', engineId: 'test', instruction: '实现与验证' },
    ]
    new RoleRoomStore(file).put({ ...modelScope, id: 'delivery', name: '交付团队', cwd: dir, coordinatorId: 'lead', roles, createdAt,
      turns: [{ id: 'check', text: '核对本轮交付', mode: 'relay', state: 'completed', createdAt, steps: [
        { roleId: 'lead', purpose: 'reply', state: 'completed', text: '已核对清单' },
        { roleId: 'dev', purpose: 'reply', state: 'completed', text: '验收通过', tools: [{ id: 'unit', title: '运行单元测试', status: 'completed', startedAt: createdAt }] },
      ] }] })
    const rooms = new RoleRooms(engine, new RoleRoomStore(file))
    try {
      vi.stubGlobal('EventSource', undefined)
      vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
        const sub = new URL(path, location.href).pathname.slice('/lumo/api/acp'.length)
        if (sub === '/engines') return Response.json({ engines: [{ id: 'test', label: 'Test Tool', available: true }] })
        if (sub === '/asks') return Response.json({ asks: [] })
        let status = 0, body = ''
        const res = { writeHead(code: number) { status = code }, end(data: string) { body = data } } as ServerResponse
        const input = init?.body ? JSON.parse(String(init.body)) : undefined
        if (!await handleRoleRoomRoute(sub, init?.method ?? 'GET', input, modelScope, rooms, res, path)) throw new Error(`Unexpected request: ${path}`)
        return new Response(body, { status })
      })
      const ui = render(<Panel />)
      await act(() => vi.dynamicImportSettled())
      await ui.findByText('交付团队')
      fireEvent.click(ui.getByText('群组'))
      fireEvent.click(ui.getByLabelText('切换到交付团队'))
      fireEvent.click(ui.getByText('轨迹'))
      expect(ui.getByLabelText('群组轨迹').textContent).toContain('运行单元测试')
      fireEvent.click(ui.getByText('上下文'))
      expect(ui.getByLabelText('群组上下文').textContent).toContain('验收通过')
      fireEvent.click(ui.getByText('Agent 通讯录'))
      expect(ui.getByLabelText('当前群组成员').textContent).toContain('核对交付清单')
      await waitFor(() => expect(ui.getAllByText('另存为 Agent')[0]!.closest('button')!.disabled).toBe(false))
      fireEvent.click(ui.getAllByText('另存为 Agent')[0]!)
      expect(rooms.listAgents(modelScope)).toEqual([])
      fireEvent.click(ui.getByText('保存 Agent'))
      await ui.findByText('个人角色')
      expect(new RoleRoomStore(file).listAgents(modelScope)).toMatchObject([{ name: '协调员', instruction: '核对交付清单', modelId: 'large', visibility: 'personal' }])
      fireEvent.click(ui.getByText('返回对话'))
      expect(ui.getByLabelText('协作消息').textContent).toContain('已核对清单')
      expect(engine.createSession).not.toHaveBeenCalled()
    } finally { cleanup(); rooms.dispose(); rmSync(dir, { recursive: true, force: true }) }
  })
})
