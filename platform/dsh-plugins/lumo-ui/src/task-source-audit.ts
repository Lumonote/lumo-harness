import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const statuses = ['requested', 'pending', 'succeeded', 'denied', 'failed', 'cancelled', 'expired', 'unknown'] as const
type Owner = { realm: string; userId: string }
type Conversation = { transport: 'platform' | 'acp'; sessionId: string; projectId?: string | undefined }
export interface SourceAuditEvent extends Owner {
  channel: 'panel' | 'chat'
  operation: string
  status: typeof statuses[number]
  requestId: string
  sessionId?: string
  transport?: Conversation['transport']
  projectId?: string
  instance?: string
  provider?: string
  action?: string
  resource?: string
  code?: string
}
export interface SourceAuditEntry extends SourceAuditEvent { id: string; at: number }
export interface SourceAudit {
  record(event: SourceAuditEvent): void
  list(owner: Owner, limit?: number, conversation?: Conversation): SourceAuditEntry[]
  close(): void
}

function ownerKey({ realm, userId }: Owner): string {
  if (!realm || !userId || typeof realm !== 'string' || typeof userId !== 'string') throw new Error('审计身份无效。')
  // Match the profile store's scope. OAuth subjects and emails stay out of the file.
  return createHash('sha256').update(JSON.stringify([realm, userId])).digest('hex')
}

function conversationKey({ transport, sessionId, projectId }: Partial<Conversation>) {
  if (!transport || !sessionId) return null
  return createHash('sha256').update(JSON.stringify([transport, sessionId, projectId ?? ''])).digest('hex')
}

// Only identifiers from the trusted dispatcher belong in these columns. Never
// serialize the original event, tool input, response, confirmation or exception.
const credential = /(?:^|[/:])(?:glpat-|github_pat_|gh[pousr]_|ya29\.|sk-|eyJ[\w-]*\.|(?:token|password|secret|bearer|authorization):)/iu
function identifier(value?: string): string | null {
  return typeof value === 'string' && /^[\p{L}\p{N}_.:@#+/-]{1,320}$/u.test(value) &&
    !value.includes('//') && !credential.test(value) ? value : null
}

function open(stateDir: string) {
  if (!stateDir) throw new Error('缺少审计目录。')
  let file = ':memory:'
  if (stateDir !== ':memory:') {
    const dir = join(stateDir, 'task-source-audit')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (!lstatSync(dir).isDirectory()) throw new Error('审计目录无效。')
    chmodSync(dir, 0o700)
    file = join(dir, 'events.sqlite')
    const previous = lstatSync(file, { throwIfNoEntry: false })
    if (previous && (!previous.isFile() || previous.nlink !== 1)) throw new Error('审计文件无效。')
  }
  const db = new DatabaseSync(file)
  try {
    if (file !== ':memory:') chmodSync(file, 0o600)
    db.exec('PRAGMA trusted_schema = OFF; PRAGMA busy_timeout = 1500; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;')
    db.exec('CREATE TABLE IF NOT EXISTS events (' +
      'seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, at INTEGER NOT NULL, owner TEXT NOT NULL, ' +
      'channel TEXT NOT NULL, operation TEXT NOT NULL, status TEXT NOT NULL, requestId TEXT NOT NULL, ' +
      'sessionId TEXT, instance TEXT, provider TEXT, action TEXT, resource TEXT, code TEXT, conversation TEXT);' +
      'CREATE INDEX IF NOT EXISTS events_by_owner ON events(owner, seq DESC);')
    db.exec('CREATE INDEX IF NOT EXISTS events_by_conversation ON events(owner, conversation, seq DESC);')
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

/** Lazy initialization keeps an unavailable audit volume from breaking unrelated workbench features.
 * Never silently swap a failed persistent store for an in-memory one. */
export function createSourceAudit(stateDir: string): SourceAudit {
  let database: DatabaseSync | undefined
  let closed = false
  function db() {
    if (closed) throw new Error('审计服务已关闭。')
    return database ??= open(stateDir)
  }
  return {
    record(event) {
      const { channel, operation, status, requestId } = event
      if ((channel !== 'panel' && channel !== 'chat') || !statuses.includes(status) ||
        !identifier(operation) || !identifier(requestId)) throw new Error('审计事件无效。')
      const result = db().prepare('INSERT INTO events ' +
        '(id, at, owner, channel, operation, status, requestId, sessionId, instance, provider, action, resource, code, conversation) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(randomUUID(), Date.now(), ownerKey(event), channel, operation, status, requestId, identifier(event.sessionId),
          identifier(event.instance), identifier(event.provider), identifier(event.action), identifier(event.resource), identifier(event.code),
          channel === 'chat' ? conversationKey(event) : null)
      if (result.changes !== 1) throw new Error('审计记录未写入。')
    },
    list({ realm, userId }, limit = 100, conversation) {
      const count = Number.isSafeInteger(limit) ? Math.min(500, Math.max(0, limit)) : 100
      const rows = db().prepare('SELECT id, at, channel, operation, status, requestId, sessionId, instance, provider, action, resource, code ' +
        'FROM events WHERE owner = ?' + (conversation ? ' AND conversation = ?' : '') + ' ORDER BY seq DESC LIMIT ?')
        .all(ownerKey({ realm, userId }), ...(conversation ? [conversationKey(conversation)] : []), count)
      return rows.map(row => ({
        realm, userId, ...Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null)),
      } as SourceAuditEntry))
    },
    close() {
      closed = true
      database?.close()
      database = undefined
    },
  }
}
