import { useEffect, useState } from 'react'
import { ApiError } from './api.ts'
import { isSnapshot } from './cluster-sandbox-project.tsx'

export interface Snapshot {
  snapshot: string; profile: string; bytes: number; created_at: string; expires_at: string
}
export interface SnapshotList { snapshots: Snapshot[]; per_user: number; available: number; ttl_seconds: number }

export const expiry = (value: string) => Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString('zh-CN') : '未知'
export function sizeLabel(bytes: number) {
  if (bytes < 1024) return bytes + ' 字节'
  return bytes < 1024 * 1024 ? (bytes / 1024).toFixed(1) + ' KiB' : (bytes / 1024 / 1024).toFixed(1) + ' MiB'
}

function duration(seconds: number) {
  const minutes = Math.floor(seconds / 60)
  const hours = Math.floor(minutes / 60)
  if (hours >= 24) return Math.floor(hours / 24) + ' 天 ' + hours % 24 + ' 小时'
  if (hours) return hours + ' 小时 ' + minutes % 60 + ' 分'
  return (minutes ? minutes + ' 分 ' : '') + seconds % 60 + ' 秒'
}

// Keep countdown updates local to the clock, away from the terminal and code editor.
function useClock(interval: number) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const update = () => setNow(Date.now())
    const timer = window.setInterval(update, interval)
    document.addEventListener('visibilitychange', update)
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', update) }
  }, [interval])
  return now
}

export function ResidentExpiry({ end, paused, auto, canSave }: {
  end: string; paused: boolean; auto: boolean; canSave: boolean
}) {
  const now = useClock(1000)
  const seconds = Math.ceil((Date.parse(end) - now) / 1000)
  const imminent = seconds > 0 && seconds <= 120
  return <div className="sb-lifetime">
    <small>预计清理时间 · {expiry(end)}</small>
    {seconds > 0 && <span role="timer" className={imminent ? 'sb-danger' : undefined}>剩余 {duration(seconds)}</span>}
    {seconds <= 0 ? <p role="status">已到预计清理时间，请刷新核对实例状态。</p> : <>
      {imminent && <p role="status" className="sb-danger">沙箱即将回收。{paused ? '暂停仍计入空闲时间。' : canSave ? '请及时保存重要文件或创建快照。' : '请及时保存重要文件。'}</p>}
      {auto && <small>{paused ? '已暂停，回收时不会自动创建快照。' : '空闲回收前将尝试自动创建快照，请提前备份重要文件。'}</small>}
    </>}
  </div>
}

interface SnapshotProps {
  pool: string; profile: string; canDelete: boolean; canRestore: boolean; noCapacity: boolean
  load(pool: string, profile: string, signal: AbortSignal): Promise<SnapshotList>
  review(item: Snapshot, action: 'restore' | 'delete_snapshot'): void
}
const pageSize = 8
export function SnapshotBrowser({ pool, profile, canDelete, canRestore, noCapacity, load, review }: SnapshotProps) {
  const [result, setResult] = useState<SnapshotList>()
  const [error, setError] = useState('')
  const [page, setPage] = useState(0)
  const [refresh, setRefresh] = useState(0)
  const now = useClock(1000)
  useEffect(() => {
    const controller = new AbortController()
    load(pool, profile, controller.signal).then(data => {
      if (controller.signal.aborted) return
      if (!Array.isArray(data.snapshots) || !data.snapshots.every(item => item.profile === profile &&
        isSnapshot(item.snapshot) && Number.isSafeInteger(item.bytes) && item.bytes >= 0 &&
        Number.isFinite(Date.parse(item.expires_at)) && Number.isFinite(Date.parse(item.created_at)))) throw new Error()
      setResult(data)
    }).catch(e => {
      if (controller.signal.aborted) return
      setError(e instanceof ApiError && e.status === 403 ? '无权查看当前模板的快照。' :
        '无法读取快照，请检查网关版本和快照存储配置。')
    })
    return () => controller.abort()
  }, [pool, profile, refresh, load])
  const loading = !result && !error
  return <aside aria-label="项目快照列表" aria-busy={loading} className="sb-snapshots">
    <header>
      <strong>我的快照 · {profile}</strong>
      <button type="button" disabled={loading} onClick={() => {
        setError(''); setResult(undefined); setPage(0); setRefresh(value => value + 1)
      }}>刷新快照</button>
    </header>
    {error && <p role="alert">{error}</p>}
    {loading && <small role="status">正在读取快照…</small>}
    {result && <>
      <small>当前模板 {result.snapshots.length} 份 · 账号上限 {result.per_user} 份 · 可新增 {result.available} 份 · 保留 {duration(result.ttl_seconds)}</small>
      {!result.available && <p className="sb-danger">快照配额已满。请清理不再使用的快照或联系管理员。</p>}
      {!result.snapshots.length && <p>当前项目和模板暂无快照。</p>}
      {result.snapshots.slice(page * pageSize, (page + 1) * pageSize).map(item => {
        const seconds = Math.ceil((Date.parse(item.expires_at) - now) / 1000)
        const expired = seconds <= 0
        return <div key={item.snapshot} className="sb-snapshot">
          <div>
            <code>{item.snapshot}</code>
            <small>{sizeLabel(item.bytes)} · 创建于 {expiry(item.created_at)}</small>
            <small className={seconds <= 3600 ? 'sb-danger' : undefined}>
              {expired ? '已过期，请刷新' : '到期 ' + expiry(item.expires_at) + (seconds <= 3600 ? ' · 仅剩 ' + duration(seconds) : '')}
            </small>
          </div>
          <div className="sb-toolbar">
            {canRestore && <button type="button" disabled={expired || noCapacity}
              aria-label={'恢复快照 ' + item.snapshot} onClick={() => review(item, 'restore')}>恢复</button>}
            {canDelete && <button type="button" className="sb-danger" disabled={expired}
              aria-label={'删除快照 ' + item.snapshot} onClick={() => review(item, 'delete_snapshot')}>删除</button>}
          </div>
        </div>
      })}
      {result.snapshots.length > pageSize && <footer>
        <button type="button" disabled={!page} onClick={() => setPage(page - 1)}>上一页</button>
        <small>第 {page + 1} / {Math.ceil(result.snapshots.length / pageSize)} 页</small>
        <button type="button" disabled={(page + 1) * pageSize >= result.snapshots.length} onClick={() => setPage(page + 1)}>下一页</button>
      </footer>}
    </>}
  </aside>
}
