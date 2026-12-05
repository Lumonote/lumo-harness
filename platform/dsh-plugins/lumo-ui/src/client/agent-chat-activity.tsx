import { Button, StateDot, type StateDotState } from '@deepseek-ai/dsh-client-ui-primitives'
import { useState, type ReactNode } from 'react'
import { ActivityIcon, NextIcon } from './chat-icons.tsx'

export const activityState: Record<string, string> = { pending: '等待执行', running: '执行中', in_progress: '执行中', completed: '已完成', failed: '失败', cancelled: '已停止', interrupted: '结果需核对', new: '尚未启动', idle: '空闲', detached: '待恢复', missing: '会话不可用', starting: '连接中' }
const dotState = (state: string): StateDotState => state === 'completed' ? 'done' : state === 'running' || state === 'in_progress' ? 'ongoing' : state === 'failed' ? 'error' : state === 'interrupted' ? 'warning' : 'idle'
const isRunning = (state: string) => state === 'running' || state === 'in_progress' || state === 'pending'
export interface ChatActivity {
  id: string; title: string; detail: string; state: string; icon?: ReactNode; jump(): void
  /** 工具类条目给「动作 + 一行目标」，避免把整条 shell 命令铺进侧栏；没有就退回 title */
  action?: string; target?: string
}
type Filter = 'all' | 'running' | 'failed'
const filters: Array<{ id: Filter; label: string }> = [{ id: 'all', label: '全部' }, { id: 'running', label: '进行中' }, { id: 'failed', label: '失败' }]

export function AgentChatActivity({ running, pending, onPermissions, entries }: { running: boolean; pending: number; onPermissions(): void; entries: ChatActivity[] }) {
  const [filter, setFilter] = useState<Filter>('all')
  const failed = entries.filter(entry => entry.state === 'failed').length
  const active = entries.filter(entry => isRunning(entry.state)).length
  const count = (id: Filter) => (id === 'all' ? entries.length : id === 'running' ? active : failed)
  const visible = entries.filter(entry => filter === 'all' || (filter === 'running' ? isRunning(entry.state) : entry.state === 'failed'))
  return <div className="lumo-chat-activity lumo-native-content">
    <div className="lumo-dock-project"><StateDot state={pending ? 'warning' : running ? 'ongoing' : 'idle'} /><span>{pending ? `${pending} 项等待确认` : running ? '正在执行' : '当前空闲'}</span></div>
    {pending ? <Button size="sm" type="button" className="lumo-dock-row" onClick={onPermissions}><span>查看权限请求</span><NextIcon size={14} /></Button> : null}
    {!entries.length ? <p className="lumo-dock-hint">暂无执行记录，发送消息后会在这里更新。</p> : <>
      <div className="lumo-activity-filters" role="group" aria-label="按状态筛选执行记录">
        {filters.map(item => <button key={item.id} type="button" aria-pressed={filter === item.id} disabled={item.id !== 'all' && !count(item.id)} onClick={() => setFilter(item.id)}>{item.label} {count(item.id)}</button>)}
      </div>
      {!visible.length ? <p className="lumo-dock-hint">没有{filter === 'failed' ? '失败' : '进行中'}的记录。</p> : <ol className="lumo-dock-timeline">{visible.map(entry => <li key={entry.id} data-state={entry.state}>
        <Button size="sm" type="button" className="lumo-dock-row" title={`${entry.title} · 定位到对话`} onClick={entry.jump}>
          {entry.icon ?? <ActivityIcon size={15} />}<span className="lumo-dock-row-copy">
            <strong>{entry.action ? <><span className="lumo-dock-action">{entry.action}</span>{' '}<span className="lumo-dock-target">{entry.target ?? entry.title}</span></> : entry.title}</strong>
            <small className="lumo-dock-state"><StateDot state={dotState(entry.state)} size={10} />{activityState[entry.state] ?? entry.state}{entry.detail ? ` · ${entry.detail}` : ''}</small>
          </span><NextIcon size={14} />
        </Button>
      </li>)}</ol>}
    </>}
  </div>
}
