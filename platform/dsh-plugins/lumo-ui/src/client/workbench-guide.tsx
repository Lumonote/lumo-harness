import { useCallback, useEffect, useRef, useState } from 'react'
import { api, ApiError } from './api.ts'
import type { NativeConversationBridge } from './conversation-bridge.ts'
import { openOperationsTarget } from './operations-navigation.ts'
import { onRuntimeStatus, runtimeStatus, type RuntimeStatus } from './runtime-status.ts'
import { samplePlan } from './project-sample.ts'
import { workbenchTimings } from './workbench-timing.ts'
import { openSurface } from './surface-navigation.ts'
import type { Overview } from './surface-types.ts'
import './workbench-guide.css'

const seenKey = 'lumo:guide:v1'
const services: Record<string, [string, string]> = {
  scheduler: ['任务调度', '在集群与服务中核对调度器和节点心跳'],
  projects: ['项目服务', '检查项目服务与数据库连接'],
  governance: ['协作治理', '检查治理服务与迁移状态'],
  'llm-gateway': ['模型网关', '检查模型网关地址与服务状态'],
  'usage-ledger': ['用量记录', '检查用量服务与存储连接'],
  'session-control': ['会话控制', '核对会话控制服务与节点注册'],
  connector: ['连接器', '检查连接器网关配置'],
  registry: ['组件仓库', '检查仓库服务地址和存储'],
  flows: ['工作流', '检查工作流服务配置'],
  'edge-gateway': ['接入网关', '检查接入网关与代理配置'],
  'terminal-gateway': ['终端网关', '检查终端网关与节点连接'],
}

export function diagnose(data: Overview) {
  const { mode, clusterReady, storage } = data.deployment
  if (!['local','standalone','cluster'].includes(mode)) throw Error()
  const entries = Object.entries(data.services ?? {})
  const issues = entries.flatMap(([id, state]) => {
    if (state?.ok === true) return []
    const [label, hint] = services[id] ?? [id, '核对服务地址和运行状态']
    const denied = state?.status === 401 || state?.status === 403
    return [label + (denied ? ' · 请检查登录状态和访问权限' : ' · ' + hint)]
  })
  if (mode !== 'local' && entries.length === 0) issues.push('未返回服务状态，请检查当前账户权限')
  if (mode === 'cluster' && !clusterReady) issues.push('集群尚未就绪，请检查部署状态')
  if (mode === 'cluster' && !data.cluster?.nodes?.length) issues.push('未发现可见节点，请检查节点注册和权限')
  return { mode, storage, issues, total: entries.length, healthy: entries.filter(([, s])=>s?.ok === true).length }
}

type Result = ReturnType<typeof diagnose> & { elapsed: number }

// Re-check using a fresh authenticated GET. Never replay a mutation after a wake.
export function useDiagnostics() {
  const [status, setStatus] = useState<Result | string | null>(null)
  const [busy, setBusy] = useState(false)
  const controller = useRef<AbortController | undefined>(undefined)
  const check = useCallback(async () => {
    controller.current?.abort()
    const request = new AbortController()
    controller.current = request
    setBusy(true)
    setStatus(null)
    const start = performance.now()
    const timeout = window.setTimeout(() => {
      request.abort()
      setBusy(false)
      setStatus('检查超时，请确认服务已启动后重试。')
    }, 15000)
    request.signal.addEventListener('abort', () => window.clearTimeout(timeout), { once: true })
    try {
      const result = diagnose(await api<Overview>('/lumo/api/overview', { cache: 'no-store', signal: request.signal }))
      if (!request.signal.aborted) setStatus({ ...result, elapsed: Math.round(performance.now()-start) })
    } catch (error) {
      if (!request.signal.aborted) setStatus(error instanceof ApiError && [401,403].includes(error.status)
        ? '无法读取环境信息，请重新登录或检查账户权限。' : '未能连接运行服务，请检查运行时、地址和网络后重试。')
    } finally {
      window.clearTimeout(timeout)
      if (!request.signal.aborted) setBusy(false)
    }
  }, [])
  useEffect(() => {
    const offline = (message: string) => { controller.current?.abort(); setBusy(false); setStatus(message) }
    let last = runtimeStatus()
    const runtime = (state: RuntimeStatus) => {
      const recover = last === 'offline' || last === 'exited'
      last = state
      if (state === 'ready' && (recover || controller.current)) void check()
      if (state === 'offline') offline('本机运行时暂时不可用，恢复后将重新检查。')
      if (state === 'exited') offline('本机运行时已退出，请保存草稿并重新启动桌面应用。')
    }
    if (last && last !== 'ready') runtime(last)
    const resume = () => {
      if (controller.current && !document.hidden && (!last || last === 'ready')) void check()
    }
    const restore = (e: PageTransitionEvent) => { if (e.persisted) resume() }
    const unsubscribe = onRuntimeStatus(runtime)
    window.addEventListener('online', resume)
    window.addEventListener('pageshow', restore)
    return () => {
      unsubscribe()
      window.removeEventListener('online', resume)
      window.removeEventListener('pageshow', restore)
      controller.current?.abort()
    }
  }, [check])
  return { status, check, busy }
}

export function DiagnosticPanel() {
  const {status,check,busy} = useDiagnostics()
  const [timings, setTimings] = useState(workbenchTimings)
  return <div className="lumo-diagnostic">
    <button type="button" disabled={busy} onClick={()=>void check()}>{busy ? '正在检查…' : status ? '重新自检' : '运行环境自检'}</button>
    <div role="status" aria-live="polite">{typeof status === 'string' ? status : status && <>
      <span>运行时可访问 · {status.elapsed} ms · {status.storage || '存储未声明'}</span>
      <p>{status.mode === 'local' ? '本机模式无需集群服务。可在本机管理检查模型与引擎配置。' : '服务检查通过 '+status.healthy+' / '+status.total}</p>
      {status.issues.length > 0 && <ul>{status.issues.map(issue=><li key={issue}>{issue}</li>)}</ul>}
    </>}</div>
    <details onToggle={e => { if (e.currentTarget.open) setTimings(workbenchTimings()) }}>
      <summary>本页加载耗时</summary>
      <p>观察到运行时就绪、首个控件和目录挂载均从工作台模块初始化起算。仅统计本页各阶段最近 100 次采样，满 20 次显示分位数。单位为毫秒。</p>
      {timings.length ? <ul>{timings.map(item => <li key={item.stage}>
        {item.label} · {item.last} ms{item.count > 1 && ` · ${item.count} 次`}
        {item.p95 !== undefined && ` · P50 ${item.p50} / P95 ${item.p95}`}
      </li>)}</ul> : <p>暂无采样</p>}
      <button type="button" onClick={() => setTimings(workbenchTimings())}>刷新耗时</button>
    </details>
  </div>
}

export function WorkbenchGuide({ bridge, local }: { bridge: NativeConversationBridge | null; local: boolean }) {
  const [first, setFirst] = useState(()=>{ try { return !localStorage.getItem(seenKey) } catch { return true } })
  const [open,setOpen] = useState(false)
  return <details className="lumo-guide" onToggle={e=>{
    setOpen(e.currentTarget.open)
    if (e.currentTarget.open) { setFirst(false); try { localStorage.setItem(seenKey,'1') } catch { /* optional */ } }
  }}>
    <summary>{first ? '首次使用 · 快速开始' : '快速开始与自检'}</summary>
    {open && <GuideContent local={local} bridge={bridge} />}
  </details>
}

function GuideContent({ bridge, local }: { bridge: NativeConversationBridge | null; local: boolean }) {
  const [message, setMessage] = useState('')
  const sample = samplePlan()
  const draft = ['请根据以下步骤起草一份发布复盘计划。先列出需要我补充的资料，等待确认后再执行。',
    ...sample.nodes.map(n=>n.id+' · '+n.title+' — '+n.instruction)].join('\n')
  function prepare() {
    if (!bridge) return
    if (bridge.getDraft().length) { setMessage('已保留原草稿。请先处理对话中的草稿，再使用示例。'); return }
    bridge.setDraft(draft)
    setMessage('已放入对话草稿，请在发送前核对。')
  }
  return <>
    <DiagnosticPanel />
    <ol>
      <li><button type="button" onClick={()=>openSurface('knowledge')}>准备资料</button><p>选择本次复盘允许使用的文件，检查索引与引用。</p></li>
      <li><details><summary>查看示例项目 · 发布复盘</summary>
        <ol>{sample.nodes.map(n=><li key={n.id}>{n.id} · {n.title}{n.depends.length > 0 && '（依赖 '+n.depends.join('、')+'）'}</li>)}</ol>
        {bridge ? <button type="button" onClick={prepare}>放入对话草稿</button> : <textarea aria-label="可复制的示例计划" readOnly value={draft} rows={5}/>}
        {message && <p role="status">{message}</p>}
      </details></li>
      <li><button type="button" onClick={()=>local ? openSurface('agents') : openOperationsTarget({kind:'area',area:'projects'})}>{local ? '选择本机 Agent' : '进入项目管理'}</button>
        <p>{local ? '选择可用的引擎与角色，核对任务后再发送。' : '在项目计划中选择「使用示例计划」，调整执行者与期限后再保存。'}</p></li>
    </ol>
  </>
}
