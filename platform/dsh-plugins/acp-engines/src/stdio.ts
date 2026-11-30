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

export function spawnStdioTransport(spec: SpawnSpec, spawner: Spawner = spawn): StdioTransport {
  const child = spawner(spec.bin, spec.args, { cwd: spec.cwd, env: spec.env, stdio: ['pipe', 'pipe', 'pipe'], detached: false, windowsHide: true })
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
      if (closed) return
      try { child.stdin?.end() } catch { /* 忽略 */ }
      // 先礼后兵：SIGTERM，3 秒后仍在则 SIGKILL
      try { child.kill('SIGTERM') } catch { /* 忽略 */ }
      const timer = setTimeout(() => { if (child.exitCode === null && child.signalCode === null) { try { child.kill('SIGKILL') } catch { /* 忽略 */ } } }, 3000)
      timer.unref?.()
    },
  }
}
