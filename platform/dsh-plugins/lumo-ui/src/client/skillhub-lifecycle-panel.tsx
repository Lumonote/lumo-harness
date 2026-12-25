import { useEffect, useRef, useState } from 'react'
import type { SkillLifecycleItem, SkillUpgradePreview } from '../skillhub-lifecycle.ts'
import { ConfirmButton } from './surface-shell.tsx'

type Request = <T>(path: string, init?: RequestInit) => Promise<T>
interface Inventory { items: SkillLifecycleItem[]; canManage?: boolean }
const base = '/lumo/api/skillhub'
const digest = (value: unknown): value is string => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/u.test(value)
const stateLabel = { installed: '与批准版本一致', drifted: '本机内容发生变化', revoked: '已撤销', missing: '本机文件缺失' }
function inventory(value: Inventory): Inventory {
  if (!value || !Array.isArray(value.items) || value.items.some(item => !item || !['skill', 'pack'].includes(item.kind)
    || typeof item.id !== 'string' || !digest(item.approvedDigest) || !(item.state in stateLabel))) throw new Error('安装版本信息无效，请重新读取。')
  return value
}

export function SkillHubLifecyclePanel({ request, revision = '', onChanged }: { request: Request; revision?: string; onChanged?: () => void | Promise<void> }) {
  const [opened, setOpened] = useState(false), [items, setItems] = useState<SkillLifecycleItem[]>([])
  const [canManage, setCanManage] = useState(false), [plan, setPlan] = useState<SkillUpgradePreview | null>(null)
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('')
  const generation = useRef(0), pending = useRef(false)
  const run = async (work: (current: () => boolean) => Promise<void>) => {
    if (pending.current) return
    pending.current = true; setBusy(true); setError('')
    const epoch = generation.current
    try { await work(() => generation.current === epoch) }
    catch (reason) { if (generation.current === epoch) { setPlan(null); setError(reason instanceof Error ? reason.message : String(reason)) } }
    finally { if (generation.current === epoch) { pending.current = false; setBusy(false) } }
  }
  const load = () => run(async current => {
    setPlan(null); setCanManage(false)
    const next = inventory(await request<Inventory>(`${base}/lifecycle`))
    if (current()) { setItems(next.items); setCanManage(next.canManage === true) }
  })
  useEffect(() => {
    ++generation.current; pending.current = false; setBusy(false); setPlan(null); setItems([]); setCanManage(false); setError('')
    if (opened) void load()
    return () => { ++generation.current }
  }, [request, revision, opened])
  const preview = (id: string) => run(async current => {
    setPlan(null); setNotice('')
    const next = await request<SkillUpgradePreview>(`${base}/preview-upgrade`, { method: 'POST', body: JSON.stringify({ id }) })
    if (!next || next.id !== id || typeof next.planId !== 'string' || !digest(next.baseDigest) || !digest(next.targetDigest)
      || !Array.isArray(next.dependencies) || !Array.isArray(next.commands) || !Array.isArray(next.previousCommands) || !Number.isFinite(Date.parse(next.expiresAt))) throw new Error('升级预览无效，请重新生成。')
    if (current()) setPlan(next)
  })
  const mutate = (action: string, body: unknown) => run(async current => {
    if (action === 'apply-upgrade' && (!plan || Date.parse(plan.expiresAt) <= Date.now())) throw new Error('升级预览已过期，请重新生成。')
    const next = inventory(await request<Inventory>(`${base}/${action}`, { method: 'POST', body: JSON.stringify(body) }))
    if (current()) { setItems(next.items); setPlan(null); setNotice(action === 'apply-upgrade' ? '已应用批准的内容版本。' : action === 'uninstall' ? '已卸载所选技能。' : '已撤销该内容版本，新任务将拒绝使用。'); await onChanged?.() }
  })
  return <section className="lumo-skillhub-versions" aria-label="技能安装版本" aria-busy={busy}>
    <button className="lumo-button lumo-secondary" aria-expanded={opened} onClick={() => setOpened(value => !value)}>{opened ? '收起安装版本' : '管理安装版本'}</button>
    {opened ? <div className="lumo-section lumo-skillhub-version-list">
      <p>内容摘要标识批准版本。升级前可核对本机变化、可用命令和依赖；外部目录认证不代表平台签名认证。</p>
      {error ? <p role="alert">{error}</p> : null}{notice ? <p role="status">{notice}</p> : null}
      <button className="lumo-button lumo-secondary" disabled={busy} onClick={() => void load()}>重新读取安装版本</button>
      {!busy && !items.length ? <p>尚无已批准的内容版本。旧安装需在目录中重新确认安装。</p> : null}
      <ul>{items.map(item => <li key={`${item.kind}:${item.id}`}><b>{item.id}</b> · {item.kind === 'pack' ? '专家包' : '技能'} · {stateLabel[item.state]}
        <p>批准版本 <code>{item.approvedDigest}</code></p><p>本机版本 <code>{item.installedDigest ?? '不可读取'}</code></p>
        {canManage ? <div>{item.kind === 'skill' ? <button className="lumo-button lumo-secondary" disabled={busy} onClick={() => void preview(item.id)}>预览升级 {item.id}</button> : <span>专家包内技能分别预览升级。</span>}
          <ConfirmButton busy={busy} confirmLabel={`确认卸载 ${item.id}`} onConfirm={() => mutate('uninstall', { id: item.id, kind: item.kind, expectedDigest: item.approvedDigest })}>卸载 {item.id}</ConfirmButton>
          {item.state !== 'revoked' ? <ConfirmButton busy={busy} confirmLabel={`确认撤销 ${item.id}`} onConfirm={() => mutate('revoke', { id: item.id, kind: item.kind, digest: item.approvedDigest })}>撤销版本 {item.id}</ConfirmButton> : null}
        </div> : null}
      </li>)}</ul>
      {plan ? <div aria-label="升级确认"><h3>{plan.id} 升级预览</h3><p>当前批准：<code>{plan.baseDigest}</code></p><p>拟批准：<code>{plan.targetDigest}</code></p>
        <p>原命令：{plan.previousCommands.join('、') || '无'}；新命令：{plan.commands.join('、') || '无'}</p>
        <p>确认有效期至 {plan.expiresAt}</p><ul>{plan.dependencies.map(item => <li key={`${item.kind}:${item.id}`}>{item.kind === 'pack' ? '专家包' : item.kind === 'agent' ? '专家' : '角色'}：{item.label}</li>)}</ul>
        <button className="lumo-button lumo-primary" disabled={busy || !canManage} onClick={() => void mutate('apply-upgrade', { planId: plan.planId, expectedDigest: plan.targetDigest, baseDigest: plan.baseDigest })}>批准并应用此摘要</button>
        <button className="lumo-button lumo-secondary" disabled={busy} onClick={() => setPlan(null)}>取消升级预览</button>
      </div> : null}
    </div> : null}
  </section>
}
