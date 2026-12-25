import { spawn, type ChildProcess } from 'node:child_process'
import type { AgentHealth } from '../../../shared/seam-contracts/runtime-health.ts'

export interface WatchdogConfig {
  baseUrl: string
  token: string
  timeoutMs?: number
  intervalMs?: number
  killHungProcess?: () => void
  logger?: Pick<Console, 'warn'>
}

/** Runs in the node sidecar, outside the agent event loop. A process that cannot
 * answer HTTP cannot prevent this timer from expiring. Suspended hosts are exempt. */
export function startAgentWatchdog(config: WatchdogConfig, fetcher: typeof fetch = fetch) {
  const timeout = config.timeoutMs ?? 300_000, interval = config.intervalMs ?? 10_000
  if (!Number.isSafeInteger(timeout) || timeout < 1_000 || !Number.isSafeInteger(interval) || interval < 100 || interval >= timeout) throw new Error('Watchdog interval must be shorter than its positive timeout')
  let stopped = false, suspended = false, busy = false, failureSince: number | undefined
  const failures = new Map<string, { attempts: number; next: number; first: number }>()
  const logger = config.logger ?? console
  const request = (path: string, method = 'GET') => fetcher(config.baseUrl + path, { method, redirect: 'error', headers: { authorization: 'Bearer ' + config.token }, signal: AbortSignal.timeout(Math.min(5000, interval)) })
  const tick = async () => {
    if (stopped || busy || suspended) return
    busy = true
    try {
      const response = await request('/health')
      if (!response.ok) throw new Error('health unavailable')
      const body = await response.json() as { sessions: AgentHealth[]; suspended: boolean }
      if (!Array.isArray(body.sessions)) throw new Error('invalid health response')
      failureSince = undefined
      if (body.suspended) return
      const now = Date.now(), visible = new Set(body.sessions.map(entry => entry.sessionId))
      for (const id of failures.keys()) if (!visible.has(id)) failures.delete(id)
      for (const entry of body.sessions) {
        if ((entry.state !== 'running' && entry.state !== 'hung') || !Number.isFinite(entry.lastActivity) || now - entry.lastActivity < timeout) continue
        const failed = failures.get(entry.sessionId)
        if (entry.state === 'hung' && entry.quiescent === false && failed && now - failed.first >= timeout) {
          logger.warn('dsh-node: stalled Agent did not settle after cancellation; terminating its process group')
          stopped = true; clearInterval(timer); config.killHungProcess?.(); return
        }
        if (failed && now < failed.next) continue
        const result = await request('/hung?session=' + encodeURIComponent(entry.sessionId), 'POST')
        await result.body?.cancel()
        const attempts = (failed?.attempts ?? 0) + 1
        failures.set(entry.sessionId, { attempts, first: failed?.first ?? now, next: now + Math.min(timeout, interval * 2 ** Math.min(attempts, 8)) })
        if (!result.ok) logger.warn(`dsh-node: agent watchdog recovery request failed (${result.status})`)
      }
    } catch {
      failureSince ??= Date.now()
      if (Date.now() - failureSince >= timeout) {
        logger.warn('dsh-node: agent process health timed out; terminating the unresponsive process')
        config.killHungProcess?.()
        failureSince = Date.now()
      }
    } finally { busy = false }
  }
  const timer = setInterval(() => { void tick() }, interval); timer.unref()
  return {
    tick,
    async power(event: 'suspend' | 'resume') {
      if (event === 'suspend') suspended = true
      const response = await request('/' + event, 'POST')
      await response.body?.cancel()
      if (!response.ok) throw new Error('Power event rejected: ' + response.status)
      if (event === 'resume') { suspended = false; failureSince = undefined }
    },
    close() { stopped = true; clearInterval(timer) },
  }
}

/** Native OS notification bridge. No shell interpolation or user-supplied script.
 * Deployments can also forward suspend/resume via SIGUSR1/SIGUSR2. */
export function startPowerNotifications(onEvent: (event: 'suspend' | 'resume') => Promise<void>, logger: Pick<Console, 'warn'> = console): () => void {
  let child: ChildProcess | undefined, closed = false, failed = false
  let transition = Promise.resolve()
  const notify = (event: 'suspend' | 'resume') => { transition = transition.then(() => onEvent(event)).catch(error => logger.warn('dsh-node: power checkpoint failed', error)) }
  const suspend = () => notify('suspend'), resume = () => notify('resume')
  process.on('SIGUSR1', suspend); process.on('SIGUSR2', resume)
  if (process.platform === 'darwin') {
    const script = 'import AppKit\nimport Foundation\nlet c = NSWorkspace.shared.notificationCenter\nlet a = c.addObserver(forName: NSWorkspace.willSleepNotification, object: nil, queue: nil) { _ in print("suspend"); fflush(stdout) }\nlet b = c.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: nil) { _ in print("resume"); fflush(stdout) }\nRunLoop.main.run()'
    child = spawn('/usr/bin/swift', ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] })
  } else if (process.platform === 'linux') {
    child = spawn('dbus-monitor', ['--system', "type='signal',interface='org.freedesktop.login1.Manager',member='PrepareForSleep'"], { stdio: ['ignore', 'pipe', 'pipe'] })
  } else if (process.platform === 'win32') {
    child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Add-Type -AssemblyName System.Windows.Forms; Register-ObjectEvent -InputObject ([Microsoft.Win32.SystemEvents]) -EventName PowerModeChanged -Action { if ($EventArgs.Mode -eq "Suspend") { [Console]::WriteLine("suspend") }; if ($EventArgs.Mode -eq "Resume") { [Console]::WriteLine("resume") } }; while ($true) { Wait-Event -Timeout 60 | Out-Null }'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  }
  let buffer = ''
  child?.stdout?.on('data', (data: Buffer) => {
    buffer += data.toString('utf8')
    const lines = buffer.split(/\r?\n/u); buffer = lines.pop() ?? ''
    for (const line of lines) {
      if (line.trim() === 'suspend' || line.trim() === 'boolean true') suspend()
      if (line.trim() === 'resume' || line.trim() === 'boolean false') resume()
    }
    if (buffer.length > 4096) buffer = ''
  })
  const unavailable = () => { if (!closed && !failed) { failed = true; logger.warn('dsh-node: native power notifications unavailable; SIGUSR1/SIGUSR2 remain available') } }
  child?.on('error', unavailable)
  child?.on('close', unavailable)
  child?.stderr?.on('data', () => {})
  return () => { closed = true; process.off('SIGUSR1', suspend); process.off('SIGUSR2', resume); child?.kill() }
}
