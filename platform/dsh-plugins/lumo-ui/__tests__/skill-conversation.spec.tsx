// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { installConversationHost, type ConversationHost } from '../src/client/conversation-host.ts'
import { consumeSkillConversation, prepareSkillConversation } from '../src/client/skill-conversation.ts'
import { Glyph } from '../src/client/surface-shell.tsx'

let dispose: (() => void) | undefined
afterEach(() => { dispose?.(); history.replaceState({}, '', '/') })
function fixture(active = true) {
  const host = { sessions: { list: { getSnapshot: () => ({ ids: active ? ['chat'] : [], byId: { chat: { retainedBy: { mainView: 1 } } } }) } },
    layout: { selectPanel: vi.fn() }, uiWorkspace: { startSession: vi.fn() } } as unknown as ConversationHost
  dispose = installConversationHost(host)
  let draft = '原有任务 '
  const bridge = { getDraft: () => draft, setDraft: (value: string) => { draft = value } }
  return { host, bridge }
}

describe('installed skills and expert packs open the native conversation', () => {
  it('navigates while the composer is unmounted and delivers once after remount', () => {
    const { host, bridge } = fixture()
    history.replaceState({}, '', '/?lumo=skillhub')
    expect(prepareSkillConversation(['research', 'writer'], null)).toBe(true)
    expect(host.layout.selectPanel).toHaveBeenCalledWith(null)
    expect(host.uiWorkspace.startSession).not.toHaveBeenCalled()
    expect(location.search).toBe('')
    consumeSkillConversation(bridge)
    expect(bridge.getDraft()).toBe('原有任务 /research /writer ')
    consumeSkillConversation(bridge)
    expect(bridge.getDraft()).toBe('原有任务 /research /writer ')
  })
  it('starts a native conversation when there is no selected session', () => {
    const { host, bridge } = fixture(false)
    expect(prepareSkillConversation(['expert'], null)).toBe(true)
    expect(host.uiWorkspace.startSession).toHaveBeenCalledOnce()
    consumeSkillConversation(bridge)
    expect(bridge.getDraft()).toContain('/expert')
  })
  it('keeps drafts and avoids duplicate commands when the composer is still mounted', () => {
    const { bridge } = fixture()
    bridge.setDraft('/research existing request')
    prepareSkillConversation(['research', 'writer', 'writer'], bridge)
    expect(bridge.getDraft()).toBe('/research existing request /writer ')
  })
  it('does not deliver to a different connection', () => {
    fixture(); prepareSkillConversation(['private-skill'], null); dispose?.()
    const next = fixture()
    consumeSkillConversation(next.bridge)
    expect(next.bridge.getDraft()).toBe('原有任务 ')
  })
  it('uses a mounted composer while the session directory is still catching up', () => {
    const { host, bridge } = fixture(false)
    expect(prepareSkillConversation(['research'], bridge)).toBe(true)
    expect(bridge.getDraft()).toBe('原有任务 /research ')
    expect(host.uiWorkspace.startSession).not.toHaveBeenCalled()
  })
  it('gives sidebar and tab icons an intrinsic size without workbench CSS', () => {
    expect(renderToStaticMarkup(<Glyph surface="skills" size={16} />)).toContain('width="16" height="16"')
    expect(renderToStaticMarkup(<Glyph surface="agents" />)).toContain('width="18" height="18"')
  })
})
