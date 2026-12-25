import { useEffect, useRef, useState } from 'react'
import { Input } from '@deepseek-ai/dsh-client-ui-primitives'
import type { CliToolView } from '../../../acp-engines/src/cli-install-catalog.ts'
import { acpTimedCall } from './acp-timed-request.ts'
import { ChatButton } from './chat-button.tsx'
import './cli-installation-panel.css'

export function CliInstallationPanel({ engineId, available, onChanged, initiallyOpen = false }: { engineId: string; available: boolean; onChanged(): void; initiallyOpen?: boolean }) {
  const [open, setOpen] = useState(initiallyOpen)
  return <details className="lumo-cli-installation" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>CLI 安装</summary>
    {open ? <InstallationControls engineId={engineId} available={available} onChanged={onChanged} /> : null}
  </details>
}

function InstallationControls({ engineId, available, onChanged }: { engineId: string; available: boolean; onChanged(): void }) {
  const [tool, setTool] = useState<CliToolView>(), [error, setError] = useState(''), [busy, setBusy] = useState(false)
  const [version, setVersion] = useState(''), [revision, setRevision] = useState(0)
  const request = useRef<AbortController | undefined>(undefined), poll = useRef<AbortController | undefined>(undefined), notified = useRef(''), changed = useRef(onChanged), mounted = useRef(true)
  const pending = useRef<{ signature: string; id: string } | undefined>(undefined)
  changed.current = onChanged
  const base = `/lumo/api/acp/engines/${encodeURIComponent(engineId)}/installation`
  const accept = (value: CliToolView) => {
    if (!value || value.engineId !== engineId) throw new Error('CLI 安装状态响应无效')
    setTool(value)
    if (value.job?.status === 'succeeded' && notified.current !== value.job.id) { notified.current = value.job.id; changed.current() }
  }
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; request.current?.abort() } }, [])
  useEffect(() => {
    const controller = new AbortController(); poll.current = controller
    let timer: ReturnType<typeof setTimeout> | undefined, failures = 0
    const load = async () => {
      try {
        const result = await acpTimedCall<{ tool: CliToolView }>(base, { signal: controller.signal }, 10_000, '安装状态请求超时，正在重新连接；可稍后刷新核对。')
        if (controller.signal.aborted) return
        accept(result.tool); setError(''); failures = 0
        if (result.tool.job?.status === 'running') timer = setTimeout(() => void load(), 1000)
      } catch (failure) {
        if (controller.signal.aborted) return
        setError(failure instanceof Error ? failure.message : String(failure))
        // A lost polling response says nothing about the installer's outcome.
        // Retry reads only, retaining the original installation request ID.
        const status = (failure as { status?: number })?.status
        if (!status || status >= 500 || status === 408 || status === 429) timer = setTimeout(() => void load(), Math.min(1000 * 2 ** ++failures, 10_000))
      }
    }
    void load()
    return () => { controller.abort(); clearTimeout(timer); if (poll.current === controller) poll.current = undefined }
  }, [base, revision])
  const mutate = async (action: 'install' | 'reinstall' | 'cancel', retryVersion?: string) => {
    if (request.current || !tool) return
    poll.current?.abort()
    const controller = new AbortController(); request.current = controller; setBusy(true); setError('')
    const selectedVersion = tool.latestOnly ? 'latest' : retryVersion || version.trim() || (action === 'reinstall' ? tool.installation?.version ?? 'latest' : 'latest')
    const signature = `${action}:${selectedVersion}`
    if (pending.current?.signature !== signature) pending.current = { signature, id: crypto.randomUUID() }
    try {
      const result = await acpTimedCall<{ tool: CliToolView }>(`${base}/${action === 'cancel' ? 'cancel' : 'install'}`, {
        method: 'POST', signal: controller.signal,
        body: JSON.stringify(action === 'cancel' ? { jobId: tool.job?.id } : { requestId: pending.current.id, action, version: selectedVersion }),
      }, 10_000, '安装请求响应超时，正在查询原任务状态；尚未重新提交安装。')
      if (controller.signal.aborted) return
      accept(result.tool); pending.current = undefined
    } catch (failure) { if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : String(failure)) }
    finally { if (request.current === controller) { request.current = undefined; if (mounted.current) { setBusy(false); setRevision(n => n + 1) } } }
  }
  const running = tool?.job?.status === 'running'
  return <div className="lumo-cli-controls">
    {!tool && !error ? <p role="status">正在读取安装状态…</p> : null}
    {tool ? <>
      <div className="lumo-cli-status"><span>{tool.installation ? `受管版本 ${tool.installation.version}` : available ? '使用本机已有入口' : '尚未安装'}</span><small>{tool.source}</small></div>
      {tool.supported ? <>
        {!tool.latestOnly ? <label className="lumo-native-content">版本<Input aria-label="CLI 安装版本" placeholder="最新版本" value={version} disabled={busy || running} onChange={event => setVersion(event.target.value)} /></label> : null}
        <div className="lumo-cli-actions">
          <ChatButton type="button" variant="primary" disabled={busy || running} onClick={() => void mutate('install')}>{tool.installation || available ? '安装新版本' : '在线安装'}</ChatButton>
          {tool.installation || available ? <ChatButton type="button" disabled={busy || running} onClick={() => void mutate('reinstall')}>重新安装</ChatButton> : null}
          {running ? <ChatButton type="button" disabled={busy} onClick={() => void mutate('cancel')}>取消安装</ChatButton> : null}
        </div>
        <small className="lumo-muted">安装后新会话与群组自动使用。{tool.latestOnly ? '官方仅提供最新版。' : '版本留空时安装最新版，重装沿用已管理版本。'}</small>
      </> : <p role="status">{tool.reason}</p>}
      <details className="lumo-cli-path"><summary>安装位置</summary><code>{tool.executable ?? tool.directory}</code></details>
      {tool.job ? <div className="lumo-cli-job" aria-label="CLI 安装进度" aria-busy={running}>
        <p role="status">{tool.job.stage}{tool.job.status === 'succeeded' ? ' · 后续连接使用此版本' : ''}</p>
        {running && !error ? <progress aria-label="CLI 安装进行中" /> : null}
        {running && error ? <small role="status">安装结果尚未确认，正在恢复状态查询。可刷新状态或取消原任务。</small> : null}
        {tool.job.error ? <p role="alert">{tool.job.error}</p> : null}
        {tool.job.log ? <details open={running}><summary>安装日志</summary><pre aria-label="CLI 安装日志">{tool.job.log}</pre></details> : null}
        {['failed', 'cancelled', 'interrupted'].includes(tool.job.status) ? <ChatButton type="button" disabled={busy} onClick={() => void mutate(tool.job!.action, tool.job!.requestedVersion)}>重试安装</ChatButton> : null}
      </div> : null}
    </> : null}
    {error ? <div role="alert"><p>{error}</p><ChatButton type="button" disabled={busy} onClick={() => setRevision(n => n + 1)}>刷新状态</ChatButton></div> : null}
  </div>
}
