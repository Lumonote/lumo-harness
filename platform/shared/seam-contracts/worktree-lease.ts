import type { RemoteProjectReference } from './subagent-host.ts'

/** A task chooses isolation; only deployment configuration chooses filesystem paths. */
export interface WorktreeLeaseRequest {
  realm: string
  taskId: string
  project: RemoteProjectReference
  origin?: WorktreeOrigin
}
export interface WorktreeOrigin {
  sessionId: string
  parentSessionId: string
  engine: 'native' | 'acp'
  adapterId?: string
  modelId: string
  providerId: string
}
export interface WorktreeLease {
  id: string
  taskId: string
  realm: string
  path: string
  branch: string
  revision: string
  projectId?: string
  repository?: string
  origin?: WorktreeOrigin
}
export interface WorktreeFileChange { file: string; before: string; after: string; before_sha256: string; after_sha256: string }
export interface WorktreeResult {
  version: 1
  lease: WorktreeLease
  head: string
  dirty: boolean
  captured_at: number
  digest: string
  files: WorktreeFileChange[]
  omitted: { file: string; reason: string }[]
  /** Whole-run provenance. This does not claim a particular tool made the edit. */
  attribution: 'execution-worktree'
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
  results?(realm: string, session: string, projectId?: string): Promise<WorktreeResult[]>
}
