import { useState } from 'react'
import type { RoomSummary } from '../../../acp-engines/src/role-room-model.ts'
import { ChatButton } from './chat-button.tsx'
import { NextIcon } from './chat-icons.tsx'
import { RoomLogo } from './room-appearance.tsx'

export function RoomDirectory({ rooms, selected, openRoom, create }: {
  rooms: RoomSummary[]; selected: string | undefined; openRoom(id: string): void; create(): void
}) {
  const [query, setQuery] = useState('')
  const needle = query.trim().toLowerCase()
  const visible = rooms.filter(room => [room.name, room.cwd, room.preview, ...room.engineIds ?? []].join(' ').toLowerCase().includes(needle))
  const active = visible.filter(room => !room.archived), archived = visible.filter(room => room.archived)
  const row = (room: RoomSummary) => <button key={room.id} type="button" className="lumo-group-entry" aria-current={room.id === selected ? 'true' : undefined}
    aria-label={`切换到${room.name}`} onClick={() => openRoom(room.id)}>
    <RoomLogo appearance={room.appearance} engines={room.engineIds ?? []} />
    <span><strong>{room.name}</strong><small title={room.cwd}>{room.engineIds?.length ? `${room.engineIds.length} 位成员 · ` : ''}{room.cwd}</small>{room.preview ? <small>{room.preview}</small> : null}</span>
    <small>{room.busy ? '正在回复' : room.id === selected ? '当前群组' : room.pinned ? '已置顶' : ''}</small><NextIcon size={16} />
  </button>
  return <section className="lumo-group-list" aria-label="群组列表">
    <header><h2>群组</h2></header>
    <div className="lumo-role-toolbar"><input type="search" aria-label="搜索群组" placeholder="搜索群组、项目或最近消息" value={query} onChange={event => setQuery(event.target.value)} />
      <ChatButton variant="primary" type="button" onClick={create}>创建群组</ChatButton></div>
    {active.map(row)}
    {archived.length ? <details open={!!needle || archived.some(room => room.id === selected) || !active.length}><summary>已归档 · {archived.length}</summary>{archived.map(row)}</details> : null}
    {!visible.length ? <p role="status">{needle ? '没有匹配的群组。' : '还没有群组。可从协作场景开始，或到通讯录选择成员。'}</p> : null}
  </section>
}
