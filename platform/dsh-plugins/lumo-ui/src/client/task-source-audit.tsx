import { useEffect, useState } from 'react'
import type { SourceAuditEntry } from '../task-source-audit.ts'
import type { TaskSource } from '../task-source-core.ts'
import { api } from './api.ts'
import './task-source-audit.css'

const channels = { panel: '工作台', chat: '对话' }
const statuses = {
  requested: '已请求', pending: '待确认', succeeded: '成功', denied: '已拒绝',
  failed: '失败', cancelled: '已取消', expired: '已过期', unknown: '结果未知',
}
const operations = new Map(Object.entries({
  catalog: '查看来源', read: '读取', save: '保存实例', remove: '移除实例', prepare: '预览变更',
  execute: '执行', cancel: '取消', approval: '确认', audit: '查看审计', invoke: '调用',
}))
const localTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium', hour12: false })

function validEntry(item: SourceAuditEntry) {
  return item && Number.isFinite(item.at) && Number.isFinite(new Date(item.at).getTime()) &&
    Object.hasOwn(channels, item.channel) && Object.hasOwn(statuses, item.status) &&
    [item.id, item.realm, item.userId, item.operation, item.requestId].every(value => typeof value === 'string') &&
    [item.provider, item.action, item.instance, item.resource, item.code, item.sessionId].every(value => value === undefined || typeof value === 'string')
}

function describe(entry: SourceAuditEntry, catalog: Map<string, TaskSource>) {
  const source = catalog.get(entry.instance ?? '') ?? catalog.get(entry.provider ?? '')
  const platform = catalog.get(source?.provider ?? entry.provider ?? '')?.label ?? entry.provider
  const instance = source?.profile ? source.label : entry.instance !== entry.provider ? entry.instance : ''
  const action = source?.actions?.find(a => a.id === entry.action) ?? source?.capabilities?.find(a => a.id === entry.action)
  const operation = operations.get(entry.operation) ?? entry.operation
  const heading = [operation, action?.label ?? entry.action].filter(Boolean).join(' · ')
  const target = [platform, instance, entry.resource].filter(Boolean).join(' · ')
  return { entry, heading, target }
}

function AuditDetails({ entry }: { entry: SourceAuditEntry }) {
  const rows = [
    ['操作者', entry.userId], ['租户', entry.realm], ['实例 ID', entry.instance], ['操作 ID', entry.action],
    ['会话 ID', entry.sessionId], ['请求 ID', entry.requestId], ['记录 ID', entry.id], ['结果代码', entry.code],
  ]
  return <dl>{rows.map(([label, value]) => value && <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
}

export function TaskSourceAudit({ sources }: { sources: TaskSource[] }) {
  const [entries, setEntries] = useState<SourceAuditEntry[]>()
  const [failed, setFailed] = useState(false)
  const [revision, setRevision] = useState(0)
  const [channel, setChannel] = useState('')
  const [status, setStatus] = useState('')
  const [query, setQuery] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    api<{ entries: SourceAuditEntry[] }>('/lumo/api/task-sources/audit', { signal: controller.signal, cache: 'no-store' })
      .then(data => {
        if (controller.signal.aborted) return
        if (!Array.isArray(data?.entries) || !data.entries.every(validEntry)) throw Error('Invalid audit records')
        setEntries(data.entries.slice(0, 200))
      }).catch(() => { if (!controller.signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [revision])
  const refresh = () => { setFailed(false); setEntries(undefined); setRevision(value => value + 1) }
  if (failed) return <p role="alert">无法加载审计记录。 <button type="button" onClick={refresh}>重试</button></p>
  if (!entries) return <p role="status">正在加载审计记录…</p>
  const catalog = new Map(sources.map(source => [source.id, source]))
  const needle = query.trim().toLocaleLowerCase()
  const matches = entries.filter(entry => (!channel || entry.channel === channel) && (!status || entry.status === status))
    .map(entry => describe(entry, catalog)).filter(({ entry, heading, target }) => !needle ||
      [heading, target, entry.operation, entry.action, entry.provider, entry.instance, entry.sessionId, entry.requestId,
        entry.userId, entry.realm, entry.id, entry.code].some(value => value?.toLocaleLowerCase().includes(needle)))
  return <section className="lumo-source-audit" aria-label="操作审计记录">
    <div className="lumo-source-row">
      <span role="status">最近 {entries.length} 条记录 · 匹配 {matches.length} 条</span>
      <button type="button" onClick={refresh}>刷新记录</button>
    </div>
    <div className="lumo-audit-filters">
      <input type="search" aria-label="搜索审计记录" placeholder="搜索实例、资源、操作或请求 ID" value={query} onChange={event => setQuery(event.target.value)} />
      <select aria-label="操作来源" value={channel} onChange={event => setChannel(event.target.value)}>
        <option value="">全部来源</option>
        {Object.entries(channels).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select>
      <select aria-label="操作结果" value={status} onChange={event => setStatus(event.target.value)}>
        <option value="">全部结果</option>
        {Object.entries(statuses).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select>
    </div>
    {!matches.length ? <p>{entries.length ? '没有符合条件的审计记录。' : '暂无审计记录。'}</p> :
      <div>{matches.map(({ entry, heading, target }) => <details key={entry.id}>
        <summary>
          <span><strong>{heading}</strong>{target && <small>{target}</small>}
            <small>{channels[entry.channel]} · <time dateTime={new Date(entry.at).toISOString()}>{localTime.format(entry.at)}</time></small>
          </span>
          <span data-status={entry.status}>{statuses[entry.status]}</span>
        </summary>
        <AuditDetails entry={entry} />
      </details>)}</div>}
  </section>
}
