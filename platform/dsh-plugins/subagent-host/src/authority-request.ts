function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) { void promise.catch(() => {}); return Promise.reject(signal.reason) }
    return new Promise<T>((resolve, reject) => {
        const abort = () => reject(signal.reason)
        signal.addEventListener('abort', abort, { once: true })
        promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
    })
}
async function boundedJSON(response: Response, maxBytes: number, signal: AbortSignal): Promise<unknown> {
    const reader = response.body?.getReader()
    if (!reader) throw new Error('Missing authority response body')
    const parts: Uint8Array[] = []
    let bytes = 0
    try {
        for (;;) {
            const next = await abortable(reader.read(), signal)
            if (next.done) break
            bytes += next.value.byteLength
            if (bytes > maxBytes) throw new Error('Authority response exceeds bound')
            parts.push(next.value)
        }
    } finally { void reader.cancel().catch(() => {}); reader.releaseLock() }
    signal.throwIfAborted()
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts)))
}
export class AuthorityRefusal extends Error {
    constructor(readonly status: number, label: string) { super(`${label}: HTTP ${status}`) }
}
export async function authorityJSON(fetcher: typeof fetch, url: string, init: RequestInit, active: AbortSignal, maxBytes: number, failure: string): Promise<unknown> {
    const signal = AbortSignal.any([active, AbortSignal.timeout(5000)])
    signal.throwIfAborted()
    const pending = fetcher(url, { ...init, redirect: 'error', signal }).then(response => {
        if (signal.aborted) void response.body?.cancel().catch(() => {})
        return response
    })
    const response = await abortable(pending, signal)
    if (!response.ok) {
        void response.body?.cancel().catch(() => {})
        throw new AuthorityRefusal(response.status, failure)
    }
    return boundedJSON(response, maxBytes, signal)
}
