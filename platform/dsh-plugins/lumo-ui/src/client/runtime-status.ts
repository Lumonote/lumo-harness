export type RuntimeStatus = 'ready' | 'offline' | 'exited'

// This is an advisory UI signal only. All reads still require a live API response.
export function runtimeStatus(value: unknown = (window as Window & { __LUMO_RUNTIME_STATUS__?: unknown }).__LUMO_RUNTIME_STATUS__): RuntimeStatus | undefined {
  return value === 'ready' || value === 'offline' || value === 'exited' ? value : undefined
}
export function onRuntimeStatus(receive: (status: RuntimeStatus) => void) {
  const update = (event: Event) => {
    const status = runtimeStatus((event as CustomEvent).detail?.status ?? null)
    if (status) receive(status)
  }
  window.addEventListener('lumo:runtime-status', update)
  return () => window.removeEventListener('lumo:runtime-status', update)
}
