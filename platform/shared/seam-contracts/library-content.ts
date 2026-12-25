import type { KnowledgeLibraryFile, KnowledgeIngest } from './knowledge.ts'

export interface LibraryContentActor { realm: string; docId: string; actorUserId: string; roles: string[]; isAdmin: boolean }
export interface LibraryContentWrite extends LibraryContentActor {
  requestId: string; expectedRevision: number; expectedSha256: string
  filename: string; mimeType: string; objectKey: string; byteSize: number; sha256: string
  chunks: KnowledgeIngest['chunks']; extractionState: KnowledgeLibraryFile['extractionState']
}
export interface LibraryContentVersion {
  docId: string; revision: number; filename: string; mimeType: string; sha256: string; byteSize: number
  authorUserId: string; createdAt: string; objectKey: string; referenceId: string
}
export interface LibraryContentManager {
  saveLibraryContent(input: LibraryContentWrite): Promise<KnowledgeLibraryFile>
  listLibraryVersions(input: LibraryContentActor): Promise<LibraryContentVersion[]>
  getLibraryVersion(input: LibraryContentActor & { revision: number }): Promise<LibraryContentVersion | undefined>
}
export function libraryContentReference(docId: string, requestId: string): string {
  // Existing file IDs are bounded by the BFF. The UUID makes each immutable
  // version a new storage reservation even if its content equals an old one.
  return `version-${docId}-${requestId}`
}
