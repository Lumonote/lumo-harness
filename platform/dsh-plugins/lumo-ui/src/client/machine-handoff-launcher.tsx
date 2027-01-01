import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { api } from './api.ts'
import { sharePreview, type ShareableConversation } from './handoff-context.ts'
import { lazySurface } from './lazy-surface.tsx'
import type { HandoffItem } from './machine-handoff-api.ts'
import './machine-handoff-launcher.css'

const Mailbox = lazySurface(() => import('./machine-handoffs.tsx').then(m => m.MachineHandoffs))
const Sandbox = lazySurface(() => import('./cluster-sandbox.tsx').then(m => m.ClusterSandbox))

interface LauncherProps {
  mode?: 'cluster' | 'local'
  share?: () => ShareableConversation | Promise<ShareableConversation>
  onContinue?(text: string): void
  sandbox?: boolean
}

export function MachineHandoffLauncher(props: LauncherProps) {
  const [open, setOpen] = useState(false)
  const label = props.sandbox ? (props.mode === 'local' ? '本机沙箱' : props.mode === 'cluster' ? '集群沙箱' : '沙箱') : '跨电脑协作'
  return <>
    <button type="button" className="lumo-ho-open" aria-label={label} aria-haspopup="dialog" aria-expanded={open}
      title={props.sandbox ? '管理常驻沙箱或运行临时任务' : '转接对话、收发任务与查看回执'} onClick={() => setOpen(true)}>
      <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d={props.sandbox ? 'M10 2 18 6 10 10 2 6Z M2 6v8l8 4 8-4V6M10 10v8' : 'M2 6h15l-4-4m5 12H3l4 4'} />
      </svg><span>{label}</span>
    </button>
    {open && createPortal(<Workspace {...props} close={() => setOpen(false)} />, document.body)}
  </>
}

function Workspace({ mode, share, onContinue, close, sandbox }: LauncherProps & { close(): void }) {
  const ref = useRef<HTMLDialogElement>(null)
  const [platform, setPlatform] = useState(mode)
  const [error, setError] = useState('')
  const [preview, setPreview] = useState<ReturnType<typeof sharePreview>>()
  const [task, setTask] = useState<HandoffItem>()
  const [inSandbox, setSandbox] = useState(!!sandbox)
  // Freeze the currently visible history at open. Never collect subsequent messages into an existing review.
  const snapshot = useRef(share)
  useEffect(() => {
    const dialog = ref.current!
    if (dialog.showModal) dialog.showModal()
    else dialog.open = true
    const controller = new AbortController()
    void (async () => {
      if (!mode) {
        const caps = await api<{ deploymentMode: string; clusterReady: boolean }>('/lumo/api/capabilities', { signal: controller.signal })
        if (controller.signal.aborted) return
        if (caps.clusterReady) setPlatform('cluster')
        else if (caps.deploymentMode === 'local') setPlatform('local')
        else { setError('需要已就绪的集群或已接入集群的桌面端。'); return }
      }
      if (snapshot.current) {
        try {
          const data = await snapshot.current()
          if (!controller.signal.aborted) setPreview(sharePreview(data, !sandbox))
        } catch { if (!controller.signal.aborted) setPreview({ partial: true, initial: undefined }) }
      }
    })().catch(() => { if (!controller.signal.aborted) setError('未能读取集群状态，请重新打开。') })
    return () => { controller.abort(); dialog.close?.() }
  }, [mode, sandbox])
  return <dialog ref={ref} aria-label={inSandbox ? (platform === 'local' ? '本机沙箱' : '集群沙箱') : '跨电脑协作'} className="lumo-ho-dialog"
    onCancel={e => {
      e.preventDefault()
      if (!e.currentTarget.querySelector('section[aria-busy="true"]')) close()
    }} onKeyDown={e => e.stopPropagation()} onClick={e => e.stopPropagation()}
    onPaste={e => e.stopPropagation()} onDrop={e => e.stopPropagation()}>
    {error || !platform || (snapshot.current && !preview)
      ? <div>{error || '正在准备协作空间…'} <button type="button" onClick={close}>关闭</button></div>
      : <>
        {!sandbox && <div hidden={inSandbox}>
          {preview?.partial && <p role="status">{preview.initial ? '仅带入最近已加载的部分文本，请在发送前核对。' : '未能读取对话文本，仍可手动发送任务。'}</p>}
          <Mailbox mode={platform} initial={preview?.initial} earlier={preview?.earlier} onContinue={text => {
            if (!onContinue) throw new Error('请先打开一个对话。')
            onContinue(text)
            close()
          }}
            onClose={close} onSandbox={item => { setTask(item); setSandbox(true) }} />
        </div>}
        {inSandbox && <Sandbox mode={platform} task={task}
          initialTask={task ? undefined : preview?.initial?.messages.slice().reverse().find(m => m.role === 'user')?.text} onClose={sandbox ? close : () => setSandbox(false)} />}
      </>}
  </dialog>
}
