// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RoleRoomCreate } from '../src/client/role-room-create.tsx'
import { RoleRoomConversation } from '../src/client/role-room-conversation.tsx'
import { ROOM_SCENARIOS, roomBriefPrompt, scenarioRoles } from '../../acp-engines/src/room-scenarios.ts'
import type { RoomConfig, RoomView } from '../../acp-engines/src/role-room-model.ts'
import { scopeKey } from '../src/client/acp-session-state.ts'

const engines = [{ id: 'codex', label: 'Codex', protocol: 'codex-app-server', available: true, adapterCapabilities: { codeEdit: true } }]
const identity = { realm: 'local', userId: 'me' }
const brief = { scenario: 'research' as const, goal: '比较产品市场机会', inputs: 'sources/interviews.md，版本 3', deliverables: 'report.md，包含证据与反例' }
beforeEach(() => localStorage.clear())
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('scenario driven group creation', () => {
  it('creates a research team with an editable brief and retries the same creation id', async () => {
    const create = vi.fn(async (_config: RoomConfig) => false)
    render(<RoleRoomCreate engines={engines} busy={false} create={create} />)
    expect(screen.getByText('高级配置：成员、工具与外观').closest('details')!.open).toBe(false)
    fireEvent.change(screen.getByLabelText('协作场景'), { target: { value: 'research' } })
    fireEvent.change(screen.getByLabelText('协作工作区目录'), { target: { value: '/workspace' } })
    expect((screen.getByRole('button', { name: '创建协作房间' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('协作目标'), { target: { value: brief.goal } })
    fireEvent.change(screen.getByLabelText('协作输入资料'), { target: { value: brief.inputs } })
    fireEvent.change(screen.getByLabelText('协作交付物'), { target: { value: brief.deliverables } })
    fireEvent.click(screen.getByRole('button', { name: '创建协作房间' }))
    await waitFor(() => expect(create).toHaveBeenCalledOnce())
    expect(create.mock.calls[0]![0]).toMatchObject({ brief, coordinatorId: 'researcher', roles: [
      { id: 'researcher', engineId: 'codex' }, { id: 'documenter', engineId: 'codex' }, { id: 'reviewer', engineId: 'codex' },
    ] })
    fireEvent.click(screen.getByRole('button', { name: '创建协作房间' }))
    await waitFor(() => expect(create).toHaveBeenCalledTimes(2))
    expect(create.mock.calls[1]![0].id).toBe(create.mock.calls[0]![0].id)
  })

  it('loads only installed scene skills and ignores a late catalog from another workspace', async () => {
    let finish!: (response: Response) => void
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (path.endsWith('/scenario-skills')) {
        const cwd = JSON.parse(init!.body as string).cwd
        if (cwd === '/old') return new Promise<Response>(resolve => { finish = resolve })
        return Response.json({ skills: [{ name: 'docx', description: 'Document' }], complete: true, identity })
      }
      return Response.json({ engines: [], agents: [], models: [], identity: { realm: 'local', userId: 'me' } })
    })
    vi.stubGlobal('fetch', request)
    const create = vi.fn(async (_config: RoomConfig) => true)
    render(<RoleRoomCreate identity={scopeKey(identity)} engines={engines} busy={false} create={create} />)
    fireEvent.change(screen.getByLabelText('协作场景'), { target: { value: 'research' } })
    fireEvent.change(screen.getByLabelText('协作目标'), { target: { value: brief.goal } })
    fireEvent.change(screen.getByLabelText('协作工作区目录'), { target: { value: '/old' } })
    await waitFor(() => expect(finish).toBeTypeOf('function'))
    fireEvent.change(screen.getByLabelText('协作工作区目录'), { target: { value: '/new' } })
    await waitFor(() => expect(screen.getByText('已匹配 1 个工作区技能。')).toBeTruthy())
    finish(Response.json({ skills: [{ name: 'deep-research', description: 'Research' }], complete: true, identity }))
    fireEvent.click(screen.getByRole('button', { name: '创建协作房间' }))
    await waitFor(() => expect(create).toHaveBeenCalledOnce())
    expect(create.mock.calls[0]![0].roles.flatMap(role => role.skills ?? [])).toEqual(['docx'])
  })

  it('restores the persisted brief as the first relay draft and sends the actual task through the normal turn API', async () => {
    const room: RoomView = { id: 'room', name: '调研', cwd: '/workspace', realm: 'local', userId: 'me', coordinatorId: 'researcher', brief, roles: scenarioRoles(ROOM_SCENARIOS[0]!, ['codex']), turns: [], createdAt: '2026-12-06T00:00:00Z', sessionStates: {}, busy: false }
    const send = vi.fn(async () => true)
    render(<RoleRoomConversation room={room} asks={[]} busy={false} send={send} action={vi.fn()} answer={vi.fn()} />)
    expect((screen.getByLabelText('协作消息输入') as HTMLTextAreaElement).value).toBe(roomBriefPrompt(brief))
    expect((screen.getByLabelText('对话方式') as HTMLSelectElement).value).toBe('relay')
    fireEvent.click(screen.getByRole('button', { name: '发送协作消息' }))
    await waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ text: roomBriefPrompt(brief), mode: 'relay' })))
  })
  it('keeps the original brief available without proposing the original task again in a continued topic', () => {
    const room: RoomView = { id: 'continued', name: '继续调研', cwd: '/workspace', realm: 'local', userId: 'me', coordinatorId: 'researcher', brief, roles: scenarioRoles(ROOM_SCENARIOS[0]!, ['codex']), turns: [], createdAt: '2026-12-06T00:00:00Z', sessionStates: {}, busy: false, handoff: { roomId: 'previous', summary: '报告已完成，等待补充访谈。', createdAt: '2026-12-06T00:00:00Z' } }
    render(<RoleRoomConversation room={room} asks={[]} busy={false} send={vi.fn()} action={vi.fn()} answer={vi.fn()} />)
    expect((screen.getByLabelText('协作消息输入') as HTMLTextAreaElement).value).toBe('')
    expect(screen.getByText('协作目标与交付要求')).toBeTruthy()
  })
})
