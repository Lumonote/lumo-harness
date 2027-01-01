import { conversationHost } from './conversation-host.ts'
import type { HandoffMessage } from './machine-handoff-api.ts'

export type ShareableConversation = { title: string; messages: HandoffMessage[]; partial?: boolean }

export function nativeText(entries: readonly unknown[]): HandoffMessage[] {
  const messages: HandoffMessage[] = []
  for (const entry of entries) {
    const event = (entry as { event?: { type?: string; data?: {
      source?: { kind?: string }; content?: unknown; message?: { content?: unknown }
    } } } | undefined)?.event
    const user = event?.type === 'user/message' && event.data?.source?.kind === 'user'
    if (!user && event?.type !== 'assistant/message') continue
    const blocks = user ? event.data?.content : event.data?.message?.content
    if (!Array.isArray(blocks)) continue
    const text = blocks.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n').trim()
    if (text) messages.push({ role: user ? 'user' : 'assistant', text })
  }
  return messages
}

export async function nativeShare(sessionId: string, partial: boolean): Promise<ShareableConversation> {
  const host = conversationHost()
  if (!host) throw new Error('未连接会话')
  return host.sessions.using(sessionId, { source: 'lumoMachineHandoff' }, async ref => {
    const binding = await ref.ready
    if (host !== conversationHost() || binding.sessionId !== sessionId || !binding.eventSource) throw new Error('会话已变化')
    const title = host.sessions.list.getSnapshot().byId[sessionId]?.displayTitle || '对话转接'
    return { title, messages: nativeText(binding.eventSource.getSnapshot().entries), partial }
  })
}

export type HandoffPreview = {
  partial: boolean
  initial?: { title: string; text: string; messages: HandoffMessage[] } | undefined
  // Local picker only. Never mix this with the default selection or the wire request.
  earlier?: HandoffMessage[] | undefined
}

const visibleText = (m: HandoffMessage) => m.role === 'user' || m.role === 'assistant'
  ? m.text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/gu, '').trim() : ''

// Work from the tail. Preserve complete turns where possible and leave space for a note.
export function sharePreview(input: ShareableConversation, includeEarlier = true): HandoffPreview {
  const encoder = new TextEncoder()
  let available = 24 * 1024
  const messages: HandoffMessage[] = []
  const earlier: HandoffMessage[] = []
  let partial = !!input.partial
  for (let i = input.messages.length - 1; i >= 0; i--) {
    const m = input.messages[i]!
    const text = visibleText(m)
    if (!text) continue
    const bytes = encoder.encode(text)
    if (messages.length === 40 || bytes.length > available) {
      partial = true
      for (let j = 0; includeEarlier && j <= i; j++) {
        const previous = input.messages[j]!
        const body = visibleText(previous)
        if (body) earlier.push({ role: previous.role, text: body })
      }
      if (!messages.length) {
        let start = bytes.length - available + 4
        while ((bytes[start]! & 0xc0) === 0x80) start++
        messages.push({ role: m.role, text: '…' + new TextDecoder().decode(bytes.subarray(start)) })
      }
      break
    }
    available -= bytes.length
    messages.unshift({ role: m.role, text })
  }
  const title = Array.from(input.title.replace(/\p{Cc}/gu, ' ').trim()).slice(0, 120).join('') || '对话转接'
  return { partial, initial: messages.length ? { title, messages, text: '' } : undefined, earlier }
}

export function appendHandoff(draft: string, text: string, limit = 32_000) {
  const value = draft ? draft + '\n\n' + text : text
  if (value.length > limit) throw new Error('合并后超出草稿长度，请先保存已有草稿或复制所需片段。')
  return value
}
