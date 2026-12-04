import { useEffect, useRef, useState } from 'react'
import { ApiError } from './api.ts'
type Request = (path: string, init?: RequestInit) => Promise<any>
export const LIBRARY_IDENTITY_PATH = '/lumo/api/knowledge/library/editor-identity'
/** A draft belongs to its opening principal, even when another tab replaces cookies. */
export function useLibraryEditorIdentity(request: Request, invalidate: () => void) {
  const identity = useRef<string | null>(null), lost = useRef(false), mounted = useRef(true), invalidateRef = useRef(invalidate)
  const [checking, setChecking] = useState(true), [error, setError] = useState('')
  invalidateRef.current = invalidate
  const clear = () => { if (!lost.current && mounted.current) { lost.current = true; invalidateRef.current() } }
  const check = async (): Promise<string | null> => {
    if (lost.current || !mounted.current) return null
    setChecking(true); setError('')
    try {
      const response = await request(LIBRARY_IDENTITY_PATH, { cache: 'no-store', signal: AbortSignal.timeout(15_000) })
      if (!mounted.current || lost.current) return null
      const next = response?.editorIdentity
      if (typeof next !== 'string' || !/^[a-f0-9]{64}$/u.test(next)) throw new Error('身份响应无效')
      if (identity.current !== null && identity.current !== next) { clear(); return null }
      identity.current = next; setChecking(false); return next
    } catch (reason) {
      if (mounted.current && !lost.current) {
        if (reason instanceof ApiError && [401, 403].includes(reason.status)) clear()
        else setError('暂时无法验证登录身份。草稿仍保留在本页，验证成功后可继续编辑。')
      }
      return null
    }
  }
  const verify = (response: { editorIdentity?: string }) => {
    if (lost.current) return false
    if (typeof response?.editorIdentity !== 'string' || !/^[a-f0-9]{64}$/u.test(response.editorIdentity)) throw new Error('文档身份回执无效，请重试确认。')
    if (!identity.current || response.editorIdentity !== identity.current) { clear(); return false }
    return true
  }
  const reject = (reason: unknown) => { if (reason instanceof ApiError && reason.status === 401) clear() }
  useEffect(() => {
    mounted.current = true
    const refresh = () => { void check() }
    const hide = () => setChecking(true)
    const visibility = () => { if (document.visibilityState === 'hidden') hide(); else refresh() }
    window.addEventListener('focus', refresh); window.addEventListener('blur', hide); window.addEventListener('storage', refresh); document.addEventListener('visibilitychange', visibility)
    const timer = setInterval(() => { if (document.visibilityState !== 'hidden') refresh() }, 15_000)
    return () => { mounted.current = false; clearInterval(timer); window.removeEventListener('focus', refresh); window.removeEventListener('blur', hide); window.removeEventListener('storage', refresh); document.removeEventListener('visibilitychange', visibility) }
  }, [])
  return { check, verify, reject, checking, error, lost }
}
