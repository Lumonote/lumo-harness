import type { RemoteProjectReference } from './subagent-host.ts'

/** A task chooses isolation; only deployment configuration chooses filesystem paths. */
export interface WorktreeLeaseRequest {
  realm: string
  taskId: string
  project: RemoteProjectReference
}
export interface WorktreeLease {
  id: string
  taskId: string
  realm: string
  path: string
  branch: string
  revision: string
}
export interface WorktreeRelease {
  status: 'removed' | 'retained'
  path: string
  /** Dirty output is retained for review instead of being destroyed by GC. */
  reason?: 'uncommitted-changes'
}
export interface WorktreeLeaseSeam {
  acquire(request: WorktreeLeaseRequest): Promise<WorktreeLease>
  release(lease: WorktreeLease): Promise<WorktreeRelease>
}
