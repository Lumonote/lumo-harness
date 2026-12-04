import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AttachmentStore } from '../src/attachment-store.ts'
import { RoleRooms } from '../src/role-rooms.ts'
import { RoleRoomStore } from '../src/role-room-store.ts'
import { planRoomTurn, roomOrder, RoomError, type RoleRoom } from '../src/role-room-model.ts'
import type { RoomEngine } from '../src/role-room-turn.ts'
import type { SessionSummary } from '../src/engine-host.ts'

const scope = { realm: 'local', userId: 'me', projectId: 'project' }
const cleanups: Array<() => void> = []
afterEach(() => { cleanups.splice(0).reverse().forEach(fn => fn()) })

const config = (cwd: string, modelId?: string) => ({ id: 'room', name: '我的团队', cwd, coordinatorId: 'assistant', roles: [
  { id: 'assistant', name: '助理', engineId: 'claude-code', instruction: '汇总有证据的结论' },
  { id: 'engineer', name: '工程师', engineId: 'codex', instruction: '实现并测试' },
  { id: 'reviewer', name: '评审', engineId: 'claude-code', instruction: '审查正确性', ...(modelId ? { modelId } : {}) },
] })

function fixture(options: { models?: SessionSummary['models']; modelId?: string } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'lumo-room-order-')); cleanups.push(() => rmSync(cwd, { recursive: true, force: true }))
  const sessionId = randomUUID()
  const createSession = vi.fn(async () => ({ id: sessionId }) as SessionSummary)
  const setModel = vi.fn(async () => ({ id: sessionId }) as SessionSummary)
  const session = { id: sessionId, state: 'idle', ...(options.models ? { models: options.models } : {}) } as SessionSummary
  const host = {
    get: () => session, list: () => [], probeStatic: () => [{ id: 'claude-code', label: 'claude-code', protocol: 'acp', available: true }, { id: 'codex', label: 'codex', protocol: 'acp', available: true }],
    createSession, resume: vi.fn(), prompt: () => ({ ok: true }), subscribe: () => () => {}, cancel: () => {}, close: () => {}, setModel,
  } as unknown as RoomEngine
  const rooms = new RoleRooms(host, new RoleRoomStore(join(cwd, 'rooms.json')), new AttachmentStore(join(cwd, 'attachments')))
  cleanups.push(() => rooms.dispose())
  rooms.create(config(cwd, options.modelId), scope)
  return { rooms, createSession, setModel, sessionId }
}

describe('speaking order and lead are switchable after creation', () => {
  it('reorders members, switches the coordinator and plans turns in the new order', () => {
    const { rooms } = fixture()
    const view = rooms.reorder('room', { order: ['reviewer', 'assistant', 'engineer'], coordinatorId: 'engineer' }, scope)
    expect(view.roles.map(role => role.id)).toEqual(['reviewer', 'assistant', 'engineer'])
    expect(view.coordinatorId).toBe('engineer')
    const room = view as RoleRoom
    expect(planRoomTurn(room, { id: 't', text: 'go', mode: 'relay', state: 'pending', createdAt: '', steps: [] }).map(step => step.roleId)).toEqual(['reviewer', 'assistant', 'engineer'])
    const discuss = planRoomTurn(room, { id: 't', text: 'go', mode: 'discuss', state: 'pending', createdAt: '', steps: [] })
    expect(discuss.map(step => step.roleId)).toEqual(['reviewer', 'assistant', 'engineer'])
    expect(discuss.at(-1)).toMatchObject({ roleId: 'engineer', purpose: 'summary' })
  })

  it('rejects orders that drop, duplicate or invent members, and unknown coordinators', () => {
    const { rooms } = fixture()
    const room = rooms.view('room', scope)
    for (const value of [{ order: ['assistant', 'engineer'], coordinatorId: 'assistant' }, { order: ['assistant', 'assistant', 'engineer'], coordinatorId: 'assistant' },
      { order: ['assistant', 'engineer', 'ghost'], coordinatorId: 'assistant' }, { order: ['assistant', 'engineer', 'reviewer'], coordinatorId: 'ghost' }]) {
      expect(() => roomOrder(value, room)).toThrow(RoomError)
      expect(() => rooms.reorder('room', value, scope)).toThrow(RoomError)
    }
    expect(rooms.view('room', scope).roles.map(role => role.id)).toEqual(['assistant', 'engineer', 'reviewer'])
  })

  it('keeps a reorder that changes nothing idempotent', () => {
    const { rooms } = fixture()
    const before = rooms.view('room', scope).revision
    const after = rooms.reorder('room', { order: ['assistant', 'engineer', 'reviewer'], coordinatorId: 'assistant' }, scope)
    expect(after.revision).toBe(before)
  })
})

describe('a pinned model the tool no longer offers never blocks the room', () => {
  const models = { source: 'config' as const, configId: 'model', currentModelId: 'small', availableModels: [{ id: 'small', name: 'Fast' }] }

  it('connects with the tool current model and leaves a visible notice instead of failing', async () => {
    const { rooms, createSession, setModel, sessionId } = fixture({ models, modelId: 'switched-away' })
    const view = await rooms.connectRole('room', 'reviewer', scope)
    expect(createSession).toHaveBeenCalledExactlyOnceWith(expect.not.objectContaining({ modelId: expect.anything() }), expect.any(AbortSignal))
    expect(setModel).not.toHaveBeenCalled()
    expect(view.roles.find(role => role.id === 'reviewer')?.sessionId).toBe(sessionId)
  })

  it('still applies a pinned model the tool offers', async () => {
    const { rooms, setModel } = fixture({ models, modelId: 'small' })
    await rooms.connectRole('room', 'reviewer', scope)
    expect(setModel).toHaveBeenCalledExactlyOnceWith(expect.any(String), scope, 'small')
  })
})
