export interface RuntimeAssignment { realm: string; taskId: string; nodeId: string; attempt: number }
export interface AgentHealth {
  sessionId: string
  state: 'running' | 'idle' | 'suspended' | 'hung'
  lastActivity: number
  /** True only after native cancellation has settled. */
  quiescent?: boolean
  assignment?: RuntimeAssignment
}
export interface PowerEventSeam {
  readonly suspended: boolean
  suspend(): Promise<void>
  resume(): Promise<void>
  waitUntilResumed(): Promise<void>
}
export interface RuntimeHealthSeam {
  bind(sessionId: string, assignment: RuntimeAssignment): void
  snapshot(): AgentHealth[]
  hung(sessionId: string): Promise<void>
  isHung(sessionId: string): boolean
}
