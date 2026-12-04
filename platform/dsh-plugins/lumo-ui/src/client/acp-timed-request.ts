import { acpCall } from './acp-session-state.ts'

/** A status read must not leave controls busy forever if the local host stalls. */
export async function acpTimedCall<T>(path: string, init: RequestInit, milliseconds: number, timeoutMessage: string): Promise<T> {
  const timeout = new AbortController()
  const timer = setTimeout(() => timeout.abort(new Error(timeoutMessage)), milliseconds)
  const signal = init.signal ? AbortSignal.any([init.signal, timeout.signal]) : timeout.signal
  try { return await acpCall<T>(path, { ...init, signal }) }
  catch (error) { if (timeout.signal.aborted && !init.signal?.aborted) throw timeout.signal.reason; throw error }
  finally { clearTimeout(timer) }
}
