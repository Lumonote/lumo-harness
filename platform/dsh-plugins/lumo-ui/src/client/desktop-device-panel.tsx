import { visiblePoll } from './visible-poll.ts'
import { useEffect, useState, useRef } from 'react'
import { Button, Input, StateDot } from '@deepseek-ai/dsh-client-ui-primitives'
import { api, ApiError } from './api.ts'
import { AddIcon, RefreshIcon } from './chat-icons.tsx'
import type { SavedServer } from './server-book.ts'

export interface DeviceConfig {
  gateway: string; realm: string; node_id: string; trust_file: string; server_ca: string
  connection_id?: string; task_runner_socket: string; allowed_digests: string[]; client_version: string; paused?: boolean
}
export interface DeviceSnapshot {
  available: boolean; config: DeviceConfig | null
  runners?: Array<{ connection_id: string; realm: string; user_id: string; origin: string; ready: boolean; active: number }>
  status: { state: string; connected: boolean; paused: boolean; desired_paused?: boolean; process_running?: boolean
    runner_ready?: boolean; runner_source?: 'managed' | 'manual' | 'none'; runner_error?: string
    certificate_expires?: string; certificate_valid?: boolean; last_gateway_at?: string; active_tasks?: number; gateway_state?: string; error?: string }
}
const BASE = '/lumo/api/environment/device'
const empty = (): DeviceConfig => ({ gateway: '', realm: '', node_id: '', trust_file: '', server_ca: '', connection_id: '', task_runner_socket: '', allowed_digests: [], client_version: '0.1.0' })
const time = (value?: string) => value && Number.isFinite(Date.parse(value)) && Date.parse(value) > 0 ? new Date(value).toLocaleString() : '未签发'

export function deviceAdvice(snapshot: DeviceSnapshot, now = Date.now()) {
  const {config,status:s}=snapshot
  if (!config || !snapshot.available) return []
  const hints:string[]=[]
  const expires=Date.parse(s.certificate_expires ?? '')
  if (expires>0 && (s.certificate_valid===false || expires<=now)) hints.push('证书未生效或已过期。请核对系统时间，并在代理停止后更新激活码。')
  else if (expires>now && expires-now<=7*86400000) hints.push('证书将在 7 天内到期，请提前安排轮换。')
  if (s.desired_paused || s.paused) hints.push('暂停期间不再接收新任务。恢复前请确认现有运行情况。')
  else if (!s.process_running && !s.connected) hints.push('设备代理已停止。请检查运行环境后重新连接。')
  else if (!s.connected) hints.push('请核对网关地址、网络和证书，等待连接确认后再派单。')
  if (!s.runner_ready) hints.push(config.task_runner_socket ? '请检查自定义运行器及其 Socket 路径。' : '请在协作账号中核对项目绑定、租户和本机执行授权。')
  const heartbeat=Date.parse(s.last_gateway_at ?? '')
  if(s.connected && heartbeat>0 && now-heartbeat>300000) hints.push('超过 5 分钟未收到网关更新。请刷新核对，先不要重复派单。')
  return hints
}

export function DesktopDevicePanel({ servers }: { servers: SavedServer[] }) {
  const [snapshot, setSnapshot] = useState<DeviceSnapshot>(), [error, setError] = useState(''), [busy, setBusy] = useState(false)
  const [unsupported, setUnsupported] = useState(false), [draft, setDraft] = useState<DeviceConfig>(), [code, setCode] = useState('')
  const [digests, setDigests] = useState('')
  const generation=useRef(0), mutating=useRef(false)
  const load = async () => {
    if (mutating.current) return
    const id=++generation.current
    try {
      const next = await api<DeviceSnapshot>(BASE,{cache:'no-store'})
      if(id!==generation.current)return
      if(!next || typeof next.available !== 'boolean' || !next.status) return false
      setSnapshot(next); setError(''); setUnsupported(false)
    } catch(reason) {
      if(id!==generation.current)return
      if (reason instanceof ApiError && [404,501].includes(reason.status)) setUnsupported(true)
      else setError(reason instanceof Error ? reason.message : '设备状态不可用')
      return false
    }
  }
  useEffect(() => {
    const stop=visiblePoll(load,5000)
    return ()=>{++generation.current;stop()}
  }, [])
  const action = async (name: 'activate' | 'pause' | 'resume' | 'leave') => {
    if (name === 'activate' && draft && !draft.task_runner_socket && !snapshot?.runners?.some(runner => runner.ready && runner.connection_id === draft.connection_id && runner.realm === draft.realm)) { setError('请先开启协作账号的本机执行，并选择同一 Realm 的账号'); return }
    if (mutating.current) return
    ++generation.current; mutating.current=true; setBusy(true); setError('')
    try {
      const body = name === 'activate' && draft ? { config: { ...draft, allowed_digests: digests.split(/[\s,]+/u).filter(Boolean) }, code: code.trim() } : {}
      setSnapshot(await api<DeviceSnapshot>(`${BASE}/${name}`, { method: 'POST', body: JSON.stringify(body) }))
      if (name === 'activate') { setCode(''); setDraft(undefined) }
    } catch (reason) { setError(reason instanceof Error ? reason.message : '设备操作失败') }
    finally { mutating.current=false; setBusy(false) }
  }
  const status = snapshot?.status, configured = !!snapshot?.config
  const runners = snapshot?.runners ?? []
  const draftRunner = draft && runners.find(runner => runner.connection_id === draft.connection_id && runner.realm === draft.realm)
  const readyToActivate = !!draft?.task_runner_socket || draftRunner?.ready === true
  const label = status?.desired_paused || status?.paused ? status.paused ? '已暂停接单' : '正在暂停接单' : status?.connected ? '设备通道已连接' : status?.process_running ? '正在连接设备网关' : configured ? '设备通道未连接' : '尚未接入'
  if (unsupported) return null
  return <section className="lumo-device-connection" aria-label="本机接入集群">
    <header><h2>本机接入</h2><div className="lumo-environment-actions"><Button size="sm" aria-label="刷新本机接入" title="刷新" disabled={busy} onClick={() => void load()}><RefreshIcon size={15} /></Button>{!configured && !draft ? <Button size="sm" aria-label="激活本机设备" title="激活本机设备" disabled={!snapshot?.available || busy} onClick={() => { const runner = runners.find(value => value.ready); setDraft({ ...empty(), connection_id: runner?.connection_id ?? '', realm: runner?.realm ?? '', gateway: servers.find(s => s.origin.startsWith('https:'))?.origin ?? '' }) }}><AddIcon size={16} /></Button> : null}</div></header>
    <p><StateDot size={8} state={status?.connected ? 'done' : status?.process_running ? 'ongoing' : 'error'} /> {label}</p>
    {error || status?.error ? <p role="alert">{error || status?.error}</p> : null}
    {configured ? <p><StateDot size={8} state={status?.runner_ready ? 'done' : 'error'} /> {status?.runner_ready ? `${status.runner_source === 'manual' ? '自定义' : '受管'}运行器已就绪` : '本机运行器未就绪，暂不能执行任务'}</p> : null}
    {status?.runner_error ? <p role="alert">{status.runner_error}</p> : null}
    {snapshot?.config ? <>
      {status?.last_gateway_at ? <small>最近网关更新 · {time(status.last_gateway_at)}</small> : null}
      {snapshot.runners?.filter(r=>r.connection_id===snapshot.config?.connection_id && r.realm===snapshot.config.realm).map(r=>
        <small key={r.connection_id}>当前账号 · {r.user_id} · 运行器在办 {r.active} 项</small>)}
      {deviceAdvice(snapshot).map(hint=><p key={hint}>{hint}</p>)}
    </> : null}
    {snapshot && !snapshot.available ? <p>此桌面运行包缺少设备代理，请更新桌面包。</p> : null}
    {configured && !draft ? <><dl className="lumo-device-details"><dt>网关</dt><dd>{snapshot.config!.gateway}</dd><dt>设备</dt><dd>{snapshot.config!.realm} / {snapshot.config!.node_id}</dd><dt>证书有效期</dt><dd>{time(status?.certificate_expires)}{status?.certificate_expires && !status.certificate_valid ? '（未生效或已过期）' : ''}</dd><dt>网关状态</dt><dd>{status?.gateway_state || '等待服务器确认'}</dd><dt>执行中</dt><dd>{status?.active_tasks ?? 0}</dd></dl><div className="lumo-environment-actions"><Button size="sm" disabled={busy} onClick={() => void action(status?.desired_paused || status?.paused || !status?.process_running ? 'resume' : 'pause')}>{status?.desired_paused || status?.paused ? '恢复接单' : status?.process_running ? '暂停接单' : '重新连接'}</Button>{!status?.process_running ? <Button size="sm" disabled={busy} onClick={() => { setDraft(snapshot.config!); setDigests(snapshot.config!.allowed_digests.join(', ')) }}>更新激活码</Button> : null}<Button size="sm" disabled={busy} onClick={() => void action('leave')}>退出本机接入</Button></div><p className="lumo-server-note">暂停后当前任务继续完成。退出会停止本机进程并清除设备私钥；服务器设备记录由管理员撤销。</p></> : !draft ? <p>使用管理员签发的一次激活码接入；任务按服务器批准的策略分配。</p> : null}
    {draft ? <form className="lumo-device-form" onSubmit={e => { e.preventDefault(); void action('activate') }}>
      <label>执行账号<select aria-label="设备执行账号" value={draft.connection_id ?? ''} onChange={event => { const runner = runners.find(value => value.connection_id === event.target.value); setDraft({ ...draft, connection_id: event.target.value, realm: runner?.realm ?? draft.realm, task_runner_socket: '' }) }}><option value="">选择已开启本机执行的账号</option>{runners.map(runner => <option key={runner.connection_id} value={runner.connection_id} disabled={!runner.ready}>{runner.origin} · {runner.realm} / {runner.user_id}{!runner.ready ? ' · 未就绪' : ''}</option>)}</select></label>
      {!readyToActivate ? <small>先在“协作账号 → 项目与本机执行”绑定项目并开启接单，刷新后选择账号。</small> : null}
      <label>设备网关<Input aria-label="设备网关" value={draft.gateway} required placeholder="https://devices.example.com" onChange={e => setDraft({ ...draft, gateway: e.target.value })} /></label>
      <label>Realm<Input aria-label="设备 Realm" value={draft.realm} required maxLength={128} onChange={e => setDraft({ ...draft, realm: e.target.value, ...(draft.connection_id && !runners.some(runner => runner.connection_id === draft.connection_id && runner.realm === e.target.value) ? { connection_id: '' } : {}) })} /></label>
      <label>设备 ID<Input aria-label="设备 ID" value={draft.node_id} required maxLength={128} onChange={e => setDraft({ ...draft, node_id: e.target.value })} /></label>
      <label>一次激活码<Input aria-label="一次激活码" type="password" autoComplete="off" value={code} required minLength={43} maxLength={43} onChange={e => setCode(e.target.value)} /></label>
      <label>发布者信任文件<Input aria-label="发布者信任文件" value={draft.trust_file} required placeholder="/绝对路径/publishers.json" onChange={e => setDraft({ ...draft, trust_file: e.target.value })} /></label>
      <small>使用管理员通过独立渠道提供的本机信任文件。激活不自动授权任意程序执行。</small>
      <details><summary>运行器与证书</summary><label>网关 CA<Input aria-label="网关 CA" value={draft.server_ca} placeholder="留空使用系统证书" onChange={e => setDraft({ ...draft, server_ca: e.target.value })} /></label><label>任务运行器 Socket<Input aria-label="任务运行器 Socket" value={draft.task_runner_socket} placeholder="/绝对路径/task-runner.sock" onChange={e => setDraft({ ...draft, task_runner_socket: e.target.value })} /></label><label>客户端版本<Input aria-label="设备客户端版本" value={draft.client_version} required onChange={e => setDraft({ ...draft, client_version: e.target.value })} /></label><label>批准运行的摘要<Input aria-label="批准运行的摘要" value={digests} placeholder="sha256:…，多个用逗号分隔" onChange={e => setDigests(e.target.value)} /></label></details>
      <div className="lumo-environment-actions"><Button size="sm" type="submit" disabled={busy || !readyToActivate}>{busy ? '等待本机确认…' : '激活并连接'}</Button><Button size="sm" type="button" disabled={busy} onClick={() => { setDraft(undefined); setCode('') }}>取消</Button></div>
    </form> : null}
  </section>
}
