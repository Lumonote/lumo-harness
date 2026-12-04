/**
 * stdio 传输：把子进程的 stdin/stdout 包成 MessageTransport（一行一条 JSON）。
 * stderr 只保留尾部若干 KB 供诊断，绝不当协议解析。
 */
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'

import { LineDecoder, type JsonRpcMessage, type MessageTransport } from './jsonrpc.ts'

export interface SpawnSpec { bin: string; args: string[]; cwd: string; env: Record<string, string> }
export type Spawner = (bin: string, args: string[], options: SpawnOptions) => ChildProcess

const STDERR_TAIL = 16 * 1024
const diagnostic = (text: string, env: Record<string, string>): string => {
  for (const [key, value] of Object.entries(env)) if (/token|api.?key|authorization|password|secret/iu.test(key) && value.length >= 4) text = text.replaceAll(value, '[redacted]')
  return text.replace(/\x1b\[[0-9;]*[a-zA-Z]/gu, '').replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/giu, '$1[redacted]@')
    .replace(/((?:token|api[_-]?key|authorization|password|secret)["']?\s*[:=]\s*)(?:Bearer\s+)?[^\s,}]+/giu, '$1[redacted]')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/gu, '').trim().slice(-1200)
}

export interface StdioTransport extends MessageTransport { readonly pid: number | undefined; stderrTail(): string }

export function stopWindowsProcessTree(child: ChildProcess, spawner: Spawner = spawn): void {
  const fallback = () => { try { child.kill('SIGKILL') } catch { /* exited */ } }
  let killer: ChildProcess
  try { killer = spawner('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', shell: false }) } catch { fallback(); return }
  let settled = false
  const finish = (failed: boolean) => { if (settled) return; settled = true; clearTimeout(timer); if (failed) fallback() }
  const timer = setTimeout(() => { finish(true); try { killer.kill('SIGKILL') } catch { /* exited */ } }, 3000)
  timer.unref()
  killer.once('error', () => finish(true))
  killer.once('close', code => finish(code !== 0))
  killer.unref()
}

export function spawnStdioTransport(spec: SpawnSpec, spawner: Spawner = spawn): StdioTransport {
  const child = spawner(spec.bin, spec.args, { cwd: spec.cwd, env: spec.env, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true })
  // Only the native spawner owns an OS process group. Injected transports own
  // their lifecycle via ChildProcess.kill (and must not target an arbitrary PID).
  const ownedGroup = spawner === spawn && process.platform !== 'win32'
  let stopping = false
  const stopTree = () => {
    if (stopping) return
    stopping = true
    try { child.stdin?.end() } catch { /* already closed */ }
    if (spawner === spawn && process.platform === 'win32' && child.pid) {
      stopWindowsProcessTree(child)
      return
    }
    const kill = (signal: NodeJS.Signals) => {
      try { if (ownedGroup && child.pid) process.kill(-child.pid, signal); else if (child.exitCode === null && child.signalCode === null) child.kill(signal) } catch { /* exited */ }
    }
    kill('SIGTERM')
    // The launcher may exit first; its descendants can still own stdout and
    // the group. Escalation therefore must not depend on the launcher's status.
    const timer = setTimeout(() => kill('SIGKILL'), 3000); timer.unref()
  }
  const listeners = new Set<(m: JsonRpcMessage) => void>()
  const closeListeners = new Set<(reason: string) => void>()
  let stderr = ''
  let closed: string | undefined
  const finish = (reason: string) => {
    if (closed !== undefined) return
    closed = reason
    for (const l of closeListeners) l(reason)
  }
  const decoder = new LineDecoder(line => {
    let message: JsonRpcMessage
    try { message = JSON.parse(line) as JsonRpcMessage } catch { return /* 非 JSON 行（引擎日志）忽略 */ }
    if (message === null || typeof message !== 'object') return
    for (const l of listeners) l(message)
  }, () => { stderr += '\n[acp-engines] 丢弃超限帧' })
  child.stdout?.setEncoding('utf8')
  child.stdout?.on('data', (chunk: string) => decoder.push(chunk))
  child.stderr?.setEncoding('utf8')
  child.stderr?.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-STDERR_TAIL) })
  child.on('error', error => finish(`spawn 失败：${error.message}`))
  child.on('exit', () => { if (spawner === spawn) stopTree() })
  // close follows exit and drains stderr first, including /usr/bin/env's missing-node error.
  child.on('close', (code, signal) => {
    const detail = code !== 0 ? diagnostic(stderr, spec.env) : ''
    finish(`进程退出 code=${code ?? 'null'} signal=${signal ?? 'null'}${detail ? `；${detail}` : ''}`)
  })
  child.stdin?.on('error', () => { /* EPIPE：由 close 事件收尾 */ })

  return {
    get pid() { return child.pid },
    stderrTail: () => stderr,
    send(message) {
      if (closed || !child.stdin?.writable) return
      child.stdin.write(`${JSON.stringify(message)}\n`)
    },
    onMessage(listener) { listeners.add(listener) },
    onClose(listener) { if (closed !== undefined) listener(closed); else closeListeners.add(listener) },
    close() {
      stopTree()
    },
  }
}
