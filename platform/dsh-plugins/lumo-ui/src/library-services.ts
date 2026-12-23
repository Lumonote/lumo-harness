import type { LibraryFileInfo } from './library-document.ts'
export interface KnowledgeLibraryManagerService {
  readonly managedContentTransactions?: true
  listLibraryFolders(realm: string, userId: string, roles: string[], isAdmin: boolean): Promise<LibraryFolderInfo[]>
  canAccessLibraryFolder(input: { realm: string; folderId: string; userId: string; roles: string[]; isAdmin: boolean; access?: 'viewer' | 'editor' }): Promise<boolean>
  createLibraryFolder(input: { realm: string; parentId: string | null; name: string; ownerUserId: string; roles: string[]; isAdmin: boolean }): Promise<LibraryFolderInfo>
  updateLibraryFolder?(input: { realm: string; folderId: string; actorUserId: string; roles: string[]; isAdmin: boolean; expectedRevision: number; name?: string; parentId?: string | null }): Promise<LibraryFolderInfo>
  deleteLibraryFolder(input: { realm: string; folderId: string; actorUserId: string; roles: string[]; isAdmin: boolean; expectedRevision?: number }): Promise<void>
  listLibraryFiles(realm: string, userId: string, roles: string[], isAdmin: boolean): Promise<LibraryFileInfo[]>
  getLibraryFile(docId: string, realm: string): Promise<LibraryFileInfo | undefined>
  createLibraryFile(file: LibraryFileInfo, actorContext?: { roles: string[]; isAdmin: boolean }): Promise<void>
  updateLibraryFile?(input: { realm: string; docId: string; actorUserId: string; roles: string[]; isAdmin: boolean; expectedRevision: number; filename?: string; folderId?: string | null }): Promise<LibraryFileInfo>
  removeLibraryFile(docId: string, realm: string): Promise<void>
  deleteLibraryFile?(input: { realm: string; docId: string; actorUserId: string; roles: string[]; isAdmin: boolean; expectedSha256: string; expectedRevision?: number }): Promise<void>
  canAccessLibraryFile(input: { docId: string; realm: string; userId: string; roles: string[]; isAdmin: boolean; access?: 'viewer' | 'editor' }): Promise<boolean>
  setLibraryGrants(input: { realm: string; resourceType: 'folder' | 'file'; resourceId: string; actorUserId: string; roles: string[]; isAdmin: boolean; grants: Array<{ type: 'user' | 'role'; id: string; access: 'viewer' | 'editor' }> }): Promise<void>
  listLibraryGrants(realm: string, resourceType: 'folder' | 'file', resourceId: string): Promise<Array<{ type: 'user' | 'role'; id: string; access: 'viewer' | 'editor' }>>
  getSource(docId: string, realm: string): Promise<{ chunks: Array<{ text: string; metadata: Record<string, unknown> }> } | undefined>
  upsertSource(entry: { docId: string; realm: string; space: string; title: string; chunks: Array<{ text: string; metadata: Record<string, unknown> }> }): Promise<unknown>
}

export interface LibraryFolderInfo {
  folderId: string; realm: string; parentId: string | null; name: string; ownerUserId: string; createdAt: string
  revision?: number; canEdit?: boolean
}

/** Host-side structural projection: the UI only reserves or compensates an
 * upload. Pin/release and collection remain outside this package boundary. */
export interface ManagedContentReference { realm: string; kind: 'knowledge-file' | 'task-artifact'; referenceId: string }
export interface ManagedContentUploadService {
  put(reference: ManagedContentReference, body: Buffer | string, contentType?: string): Promise<{ objectKey: string }>
  abandon(reference: ManagedContentReference): Promise<boolean>
}
export interface ObjectStoreService {
  probeBucket?(signal: AbortSignal): Promise<boolean>
  readonly managedContent?: ManagedContentUploadService
  putContent(realm: string, body: Buffer | string, contentType?: string): Promise<string>
  get(realm: string, key: string): Promise<{ body: Buffer; contentType?: string } | undefined>
}
