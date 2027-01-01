import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { RoomView } from '../../../acp-engines/src/role-room-model.ts'
import type { EngineProbeView } from './acp-session-panel.tsx'
import { EngineLogo } from './engine-logo.tsx'
import { classify, modes, recommend, tasks, type Mode, type Route, type Target } from './smart-routing.ts'
import { useQuota, useRoutingPreferences } from './routing-data.ts'
import { Evidence, RateEditor, RoomMetrics } from './routing-evidence.tsx'
import { GpuMatch } from './routing-gpu.tsx'
import './smart-dispatch.css'

interface DispatchProps {
  identity: string
  kind: 'room' | 'session' | 'launch' | 'directory'
  room?: RoomView
  engines: EngineProbeView[]
  targets: Target[]
  task?: string
  image?: boolean
  disabled: boolean
  apply(route: Route, task: string): Promise<boolean> | boolean
}
const hints = {
  balanced: '综合职责、完成率、耗时、费用和剩余额度。',
  quality: '重视职责匹配与执行完成率。完成率不衡量回答正确性。',
  speed: '优先参考完成步骤的平均耗时，缺少记录时参考模型名称。',
  cost: '优先参考填写的费率，缺少时参考本群同一成员和模型的历史单步费用。',
}

export function SmartDispatch(props: DispatchProps) {
  const [open, toggle] = useState(false)
  return <>
    <button type="button" className="lumo-route-open" disabled={props.disabled || !props.identity}
      aria-haspopup="dialog" aria-expanded={open} onClick={() => toggle(true)} title="根据任务、历史和工具额度推荐 Agent 与模型">
      <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.4">
        <circle cx="3" cy="8" r="1.8"/><circle cx="13" cy="3" r="1.8"/><circle cx="13" cy="13" r="1.8"/>
        <path d="M5 8h1c3 0 1-5 5-5M6 8c3 0 1 5 5 5"/>
      </svg>智能调度
    </button>
    {open && createPortal(<RoutingPanel key={props.identity} {...props} close={() => toggle(false)} />, document.body)}
  </>
}

function RoutingPanel(props: DispatchProps & { close(): void }) {
  const { kind, engines, targets, identity, room, close } = props
  const [query, edit] = useState(props.task ?? '')
  const [author, setAuthor] = useState<string>()
  const [search, filter] = useState('')
  const [limit, more] = useState(6)
  const [inCount, input] = useState('2000'), [outCount, output] = useState('1000')
  const [pending, wait] = useState(false), [error, setError] = useState('')
  const active = useRef(false), panel = useRef<HTMLDialogElement>(null)
  const quota = useQuota(identity, room?.id)
  const prefs = useRoutingPreferences(identity)
  const { task, gpu } = classify(query, props.image)
  const last = room?.turns.findLast(t => t.mode === 'direct' && t.steps.some(s =>
    s.purpose === 'reply' && s.roleId === t.targetRoleId && s.state === 'completed'))
  const developer = author ?? last?.targetRoleId ?? ''
  const valid = [inCount, outCount].every(value => /^\d{1,8}$/u.test(value))
  const tokens = { input: Number(inCount), output: Number(outCount) }
  const options = recommend({ mode: prefs.mode, targets, engines, room, text: query, image: !!props.image,
    usage: quota.items, now: quota.now, rates: valid ? prefs.rates : {}, tokens,
    author: room && developer ? developer : undefined })
  const first = options.find(row => !row.blocked)
  const matching = options.filter(o => [o.target.name, o.choice.name, o.choice.model, o.engine?.label]
    .some(name => name?.toLowerCase().includes(search.trim().toLowerCase())))
  const locked = props.disabled || pending || quota.status === 'reading' || quota.status === 'mismatch'
  useLayoutEffect(() => {
    const dialog = panel.current!
    if (dialog.showModal) dialog.showModal()
    else dialog.open = true
    return () => dialog.close?.()
  }, [])
  useEffect(() => { more(6) }, [search, prefs.mode, task])
  const adopt = async (row: Route) => {
    if (active.current || locked || row.blocked) return
    active.current = true; wait(true); setError('')
    try {
      if (await props.apply(row, query)) close()
      else setError('未能应用此方案，请核对当前会话、模型和工具状态。')
    } catch { setError('切换失败，草稿仍保留，请刷新后重试。') }
    finally { active.current = false; wait(false) }
  }
  const action = (route: Route) => {
    if (kind === 'launch') return '采用方案'
    if (kind === 'directory') return '选入群组'
    if (route.target.continuation) return '准备接续'
    if (kind === 'room') return route.choice.id ? '切换模型并选中' : '选中成员'
    return route.choice.id ? '确认切换模型' : '保留当前模型'
  }
  return <dialog className="lumo-routing" aria-label="智能调度" ref={panel}
    onCancel={e => { e.preventDefault(); if (!active.current) close() }}
    onKeyDown={e => e.stopPropagation()} onClick={e => e.stopPropagation()}>
    <header><div><h2>智能调度</h2><small>{kind === 'directory' ? '通讯录 · 选择组队成员' : room ? room.name : kind === 'session' ? '当前对话' : '新建对话'}</small></div>
      <button type="button" disabled={pending} onClick={close}>关闭</button></header>
    <div className="lumo-routing-body">
      {kind === 'directory' || kind === 'launch' ? <label>任务描述
        <textarea maxLength={6000} rows={2} value={query} onChange={e => edit(e.target.value)}
          placeholder="例如，重构订单接口并补齐单元测试" /></label> :
        <div><b>当前草稿</b><p className="lumo-routing-text">{query.trim() || '输入任务后再打开，可根据内容推荐。'}</p></div>}
      <div className="lumo-routing-modes" role="group" aria-label="调度策略">
        {(Object.keys(modes) as Mode[]).map(m => <button key={m} type="button" aria-pressed={prefs.mode === m}
          disabled={pending} onClick={() => prefs.setMode(m)}>{modes[m]}</button>)}
      </div>
      <small>{query.trim() && '已识别 · ' + tasks[task] + '。'}{hints[prefs.mode]}</small>
      {room && task === 'review' && <label>原作者
        <select value={developer} onChange={e => setAuthor(e.target.value)}>
          <option value="">未指定</option>
          {targets.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
        </select><small>默认参考最近一次单人回复。请核对作者及模型，模型未知时无法确认评审独立性。</small></label>}
      {gpu && <GpuMatch task={query} disabled={props.disabled || pending || quota.status === 'mismatch'} />}
      <div className="lumo-routing-strip">
        <strong>推荐方案</strong>
        <button type="button" disabled={pending || quota.status === 'reading'} onClick={quota.refresh}>
          {quota.status === 'reading' ? '读取额度中…' : '刷新额度'}</button>
      </div>
      {quota.status === 'failed' && <small role="status">额度读取失败，未过期的上次结果仍参与推荐。未知额度需自行核对。</small>}
      {quota.status === 'mismatch' && <p role="alert">身份无法核对，请刷新工作台后重试。</p>}
      {error && <p role="alert">{error}</p>}
      {kind === 'session' && <small>换工具将打开新话题设置，需另行核对承接摘要。不会转发草稿。</small>}
      {kind === 'launch' && <small>采用后预选工具和模型，开始会话后带入草稿。要比较更多模型，可先在新建对话页读取所选工具的模型列表。</small>}
      {prefs.mode === 'cost' && first && !options.some(r => !r.blocked && (r.estimate !== undefined || r.stats.priced)) &&
        <small className="lumo-route-note">暂无可比较的费用，当前按其他条件排序。可为已知模型填写费率。</small>}
      {kind === 'room' && <small>选中后切到单人回复。切换模型会修改该成员后续使用的模型，消息仍需手动发送。</small>}
      <details className="lumo-routing-estimate">
        <summary>每次费用试算 · 输入 {inCount || '—'} / 输出 {outCount || '—'} tokens</summary>
        <div className="lumo-routing-fields">
          <label>预计输入<input type="number" min={0} max={99999999} value={inCount} onChange={e => input(e.target.value)} /></label>
          <label>预计输出<input type="number" min={0} max={99999999} value={outCount} onChange={e => output(e.target.value)} /></label>
        </div>
        {!valid && <small role="alert">请输入最多 8 位的非负整数。当前不采用费率试算。</small>}
        <small>按填写的单价与预计用量比较，不含缓存、折扣或工具费用。实际用量以结算为准。</small>
      </details>
      {prefs.warning && <small role="alert">{prefs.warning}</small>}
      {(options.length > 6 || search) && <input type="search" aria-label="筛选调度方案" value={search} placeholder="筛选成员、工具或模型" onChange={e => filter(e.target.value)} />}
      {!first && <p role="status">没有符合条件的方案。请核对工具、所需能力或账号额度。</p>}
      {first && !matching.length && <small role="status">没有匹配的方案，请修改筛选条件。</small>}
      <ol>{matching.slice(0,limit).map(row => <li key={JSON.stringify([row.target.id,row.choice.id])} data-best={row === first}>
        <div className="lumo-route-row">
          <EngineLogo engineId={row.target.engineId} small />
          <div className="lumo-route-summary">
            <strong>{row.target.name}{row === first && <em>推荐</em>}</strong>
            <span>{row.target.role && (row.engine?.label ?? row.target.engineId) + ' · '}{row.choice.model || row.choice.name}</span>
            <Evidence route={row} />
          </div>
          {!row.blocked && <button type="button" disabled={locked} onClick={() => void adopt(row)}>{action(row)}</button>}
        </div>
        {!row.blocked && row.key && <RateEditor key={JSON.stringify(prefs.rates[row.key])}
          rate={prefs.rates[row.key]} change={rate => prefs.setRate(row.key!, rate)} />}
      </li>)}</ol>
      {matching.length > limit && <button type="button" onClick={() => more(n => n+12)}>显示更多方案（剩余 {matching.length-limit}）</button>}
      {room && <RoomMetrics room={room} />}
      <small>仅在本地分析文字。额度按工具上报的最高使用比例判断，超过 5 分钟的数据不采用。推荐不会授予权限或提交任务。</small>
    </div>
  </dialog>
}
