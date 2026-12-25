import { useSyncExternalStore } from 'react'

export const CURRENT_PROJECT_EVENT = 'lumo:current-project'
const key = 'lumo:currentProjectId'
export function currentProjectId(): string { try { return localStorage.getItem(key) ?? '' } catch { return '' } }
export function selectCurrentProject(id: string): void {
  if (id === currentProjectId()) return
  try { if (id) localStorage.setItem(key, id); else localStorage.removeItem(key) } catch { /* Storage can be disabled. */ }
  window.dispatchEvent(new Event(CURRENT_PROJECT_EVENT))
}
function subscribe(listener: () => void) {
  window.addEventListener(CURRENT_PROJECT_EVENT, listener); window.addEventListener('storage', listener)
  return () => { window.removeEventListener(CURRENT_PROJECT_EVENT, listener); window.removeEventListener('storage', listener) }
}
export function useCurrentProjectId() { return useSyncExternalStore(subscribe, currentProjectId, () => '') }
