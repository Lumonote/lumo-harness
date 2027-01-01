import { useMemo, useState } from 'react'
import type { HandoffMessage } from './machine-handoff-api.ts'

const fields = {
  当前目标: '接下来要解决什么问题',
  关键决策: '已经确定的方案和需要遵守的限制',
  已完成: '已完成的工作与产物位置',
  待办: '下一步和仍有的阻塞',
  仓库版本: '仓库、分支与提交 ID',
  测试证据: '测试命令、结果和未验证项',
  快照编号: '仅供参考，不授予恢复权限',
  早期摘录: '从更早的消息中选取关键内容',
}
type Field = keyof typeof fields
const names = Object.keys(fields) as Field[]
export type HandoffSummary = Partial<Record<Field, string>>

// Plain text stays readable on older clients. No new fields on the wire.
export function summaryText(summary: HandoffSummary) {
  return names.filter(key => summary[key]?.trim()).map(key => key + '：' + summary[key]!.trim()).join('\n')
}

// Extract explicit statements only, never infer that a test passed from tool output.
function extract(messages: HandoffMessage[], current: HandoffSummary) {
  const next = { ...current }
  const lastRequest = messages.findLast(message => message.role === 'user')
  for (const message of messages.slice().reverse()) {
    for (const line of message.text.split(/\r?\n/u)) {
      const match = /^\s*(?:[-*]\s+)?(当前目标|关键决策|已完成|待办|仓库版本|测试证据|快照编号)\s*[:：]\s*(.+)/u.exec(line)
      if (!match) continue
      const key = match[1] as Field
      if (!next[key]?.trim()) next[key] = match[2]!.trim()
    }
  }
  if (!next.当前目标?.trim() && lastRequest) {
    const request = lastRequest.text.trim()
    next.当前目标 = request.length > 720 ? request.slice(0, 720).replace(/[\uD800-\uDBFF]$/u, '') + '…（已截短）' : request
  }
  return next
}

function EarlierMessages({ items, append }: { items: HandoffMessage[]; append(quote: string): void }) {
  const [search, setSearch] = useState('')
  const [index, setIndex] = useState(0)
  const matches = useMemo(() => {
    const key = search.trim().toLowerCase()
    return key ? items.filter(item => item.text.toLowerCase().includes(key)) : items
  }, [items, search])
  const current = matches[index]
  return <div className="lumo-ho-earlier">
    <label>查找早期消息<input type="search" value={search} placeholder="搜索本次节选前已加载的文字"
      onChange={e => { setSearch(e.target.value); setIndex(0) }} /></label>
    {current ? <>
      <div className="lumo-ho-row">
        <button type="button" disabled={index === 0} onClick={() => setIndex(index - 1)}>上一条</button>
        <small>{current.role === 'user' ? '用户' : '助手'} · {index + 1} / {matches.length}</small>
        <button type="button" disabled={index + 1 >= matches.length} onClick={() => setIndex(index + 1)}>下一条</button>
      </div>
      <Quote key={items.indexOf(current)} message={current} append={append} />
    </> : <small>没有找到匹配的早期消息。</small>}
  </div>
}

function Quote({ message, append }: { message: HandoffMessage; append(quote: string): void }) {
  const [text, setText] = useState(message.text)
  const long = text.trim().length > 16000 || Array.from(text.trim()).length > 8000
  return <>
    <label>待摘录的文字<textarea rows={3} value={text} onChange={e => setText(e.target.value)} /></label>
    <div className="lumo-ho-row">
      <small>{long ? '原文较长，请删减后摘录。' : '可先编辑。只有加入摘要的内容才会分享。'}</small>
      <button type="button" disabled={!text.trim() || long} onClick={() => {
        append((message.role === 'user' ? '用户' : '助手') + '：' + text.trim())
        setText('')
      }}>摘录到摘要</button>
    </div>
  </>
}

export function SummaryEditor({ messages, earlier, value, onChange }: {
  messages: HandoffMessage[]; earlier?: HandoffMessage[] | undefined; value: HandoffSummary; onChange(summary: HandoffSummary): void
}) {
  const filled = names.filter(key => value[key]?.trim()).length
  return <details className="lumo-ho-summary">
    <summary>交接摘要{filled ? ' · 已填写 ' + filled + ' 项' : '（可选）'}{!!earlier?.length && ' · 可摘录早期消息'}</summary>
    <div className="lumo-ho-row">
      <p>本机从已选消息提取同名标注和最近的用户请求，只补空项。请核对原文和测试结果，空项不发送。</p>
      <button type="button" disabled={!messages.length} onClick={() => onChange(extract(messages, value))}>从已选消息提取摘要</button>
    </div>
    {!!earlier?.length && <EarlierMessages items={earlier}
      append={quote => onChange({ ...value, 早期摘录: [value.早期摘录, quote].filter(Boolean).join('\n') })} />}
    <div className="lumo-ho-fields">
      {names.map(key => key === '早期摘录' && !earlier?.length ? null :
        <label key={key}>{key}<textarea rows={2} value={value[key] ?? ''} placeholder={fields[key]}
          onChange={e => onChange({ ...value, [key]: e.target.value })} /></label>)}
    </div>
    {filled > 0 && <div className="lumo-ho-row">
      <small>摘要会写入交接说明。移除消息不会删除已提取的文字。</small>
      <button type="button" onClick={() => onChange({})}>清空摘要</button>
    </div>}
  </details>
}
