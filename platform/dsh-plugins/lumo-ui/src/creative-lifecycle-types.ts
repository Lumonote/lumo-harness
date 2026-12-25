export type CreativeState = 'preparing' | 'running' | 'completed' | 'failed'
export interface CreativeFile {
  role: 'source' | 'preview' | 'export'
  path: string
  sha256: string
  bytes: number
  attachment: { attachmentId: string; name: string; bytes: number }
}
export interface CreativeVersion { version: number; digest: string; createdAt: string; turnEndSeq: number; files: CreativeFile[] }
export interface CreativeRecord {
  id: string; realm: string; userId: string; projectId?: string
  title: string; sessionId: string; workspacePath: string; outputDirectory: string
  sources: Array<{ docId: string; sourceVersion: number }>
  createdAt: string; updatedAt: string; baseSeq: number; state: CreativeState; error?: string
  observedEndSeq?: number
  versions: CreativeVersion[]
}
