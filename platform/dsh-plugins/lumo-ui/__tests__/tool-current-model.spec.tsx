// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EngineModelPicker } from '../src/client/engine-model-picker.tsx'
import { RoleRoomConversation } from '../src/client/role-room-conversation.tsx'
import type { RoomView } from '../../acp-engines/src/role-room-model.ts'

const configModel = { modelId: 'claude-opus-5-5[1M]', field: 'env.ANTHROPIC_MODEL', path: '/home/me/.claude/settings.json', updatedAt: '2026-12-05T03:50:11.308Z',
  aliases: { opus: 'claude-opus-5-5[1M]', fable: 'claude-fable-5-2[1M]' } }
const engines = [{ id: 'claude-code', label: 'Claude Code', protocol: 'acp', available: true, configModel }]
const room: RoomView = { id: 'room', name: '团队', cwd: '/workspace', realm: 'local', userId: 'me', createdAt: '2026-12-05T00:00:00Z', coordinatorId: 'assistant', busy: false,
  sessionStates: { assistant: 'idle' }, roles: [{ id: 'assistant', name: '助理', engineId: 'claude-code', instruction: '汇总', sessionId: 's1' }] }

let container: HTMLDivElement, root: Root
beforeEach(() => { localStorage.clear(); vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); container = document.createElement('div'); document.body.append(container); root = createRoot(container) })
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals() })

describe('tool current model is what the interface shows by default', () => {
  it('names the tool current model with its source and warns when a pinned model would override it', async () => {
    await act(async () => root.render(<EngineModelPicker engineId="claude-code" identity="local:me" available cwd="/workspace" setCwd={() => {}} configModel={configModel} modelId="fable" setModelId={() => {}} />))
    expect(container.textContent).toContain('工具当前模型：claude-opus-5-5[1M]')
    expect(container.textContent).toContain('/home/me/.claude/settings.json · env.ANTHROPIC_MODEL · 更新于 2026-12-05 03:50')
    expect(container.textContent).toContain('已固定其他模型，会覆盖工具当前选择')
  })

  it('shows the concrete model behind an engine alias and the tool model when a session reports none', async () => {
    const drifted = { ...room, sessionModels: { assistant: { source: 'config' as const, configId: 'model', currentModelId: 'fable', availableModels: [] } },
      turns: [{ id: 'turn', text: '看看', mode: 'direct' as const, targetRoleId: 'assistant', state: 'completed' as const, createdAt: room.createdAt,
        steps: [{ roleId: 'assistant', purpose: 'reply' as const, state: 'completed' as const, text: '好' }] }] }
    await act(async () => root.render(<RoleRoomConversation room={drifted} asks={[]} busy={false} send={vi.fn()} action={vi.fn()} answer={vi.fn()} engines={engines} />))
    expect(container.querySelector('.lumo-role-reply')!.textContent).toContain('claude-fable-5-2[1M]')

    const fresh = { ...room, turns: [{ id: 'turn', text: '看看', mode: 'direct' as const, targetRoleId: 'assistant', state: 'completed' as const, createdAt: room.createdAt,
      steps: [{ roleId: 'assistant', purpose: 'reply' as const, state: 'completed' as const, text: '好' }] }] }
    await act(async () => root.render(<RoleRoomConversation room={fresh} asks={[]} busy={false} send={vi.fn()} action={vi.fn()} answer={vi.fn()} engines={engines} />))
    expect(container.querySelector('.lumo-role-reply')!.textContent).toContain('claude-opus-5-5[1M]')
  })
})
