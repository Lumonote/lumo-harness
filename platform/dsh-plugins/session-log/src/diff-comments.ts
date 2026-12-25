import { createHash, randomUUID } from 'node:crypto'
import { link, lstat, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DiffCommentConflict, type DiffComment, type DiffCommentChange, type DiffCommentStore, type DiffReviewEntry } from '../../../shared/seam-contracts/diff-attribution.ts'
import { checkCommentChange, commentResolution, commentUUID, sameCommentChange, validateCommentChange } from './diff-comment-state.ts'

/** Hash the complete immutable attribution, not only the new file contents. */
export function diffVersionDigest(row: DiffReviewEntry): string {
  return createHash('sha256').update(JSON.stringify([row.version, row.session_id, row.seq, row.call_id, row.file,
    row.agent_id, row.provider_id, row.model_id, row.source, row.tool, row.before, row.after])).digest('hex')
}

export function sameComment(a: DiffComment, b: DiffComment): boolean {
  const fields = (row: DiffComment) => [row.id, row.realm, row.session_id, row.author_id, row.entry_seq, row.call_id, row.file, row.version_digest, row.text, row.side, row.line]
  return JSON.stringify(fields(a)) === JSON.stringify(fields(b))
}

/** Local desktop persistence. Cluster installations use the PG implementation.
 * One immutable file per UUID makes retries safe across process restarts. */
export class DiskDiffCommentStore implements DiffCommentStore {
  constructor(private readonly directory: string) {}
  private scope(realm: string, session: string) { return join(this.directory, createHash('sha256').update(JSON.stringify([realm, session])).digest('hex')) }
  private async readComment(realm: string, session: string, id: string): Promise<DiffComment> {
    if (!commentUUID(id)) throw new Error('Invalid comment identity')
    const directory = this.scope(realm, session)
    if ((await lstat(directory)).isSymbolicLink()) throw new Error('Invalid comment directory')
    const path = join(directory, `${id}.json`), info = await lstat(path)
    if (!info.isFile() || info.isSymbolicLink() || info.size > 32_768) throw new Error('Invalid comment record')
    const row = JSON.parse(await readFile(path, 'utf8')) as DiffComment
    if (row.realm !== realm || row.session_id !== session || row.id !== id || row.resolution) throw new Error('Comment scope mismatch')
    return row
  }
  async list(realm: string, session: string): Promise<DiffComment[]> {
    const directory = this.scope(realm, session)
    let names: string[]
    try {
      if ((await lstat(directory)).isSymbolicLink()) throw new Error('Invalid comment directory')
      names = await readdir(directory)
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
    const rows: DiffComment[] = []
    for (const name of names.filter(name => /^[a-f0-9-]{36}\.json$/u.test(name)).sort()) {
      rows.push(await this.readComment(realm, session, name.slice(0, -5)))
    }
    return Promise.all(rows.sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id)).slice(-1000).map(async row => {
      const resolution = (await this.history(realm, session, row.id)).at(-1)
      return resolution ? { ...row, resolution } : row
    }))
  }
  async add(comment: DiffComment): Promise<DiffComment> {
    if (!commentUUID(comment.id) || comment.resolution) throw new Error('Invalid comment identity')
    const directory = this.scope(comment.realm, comment.session_id)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    if ((await lstat(directory)).isSymbolicLink()) throw new Error('Invalid comment directory')
    const path = join(directory, `${comment.id}.json`)
    const temporary = join(directory, `.${randomUUID()}.tmp`)
    try {
      await writeFile(temporary, JSON.stringify(comment), { flag: 'wx', mode: 0o600 })
      await link(temporary, path)
      return comment
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const prior = await this.readComment(comment.realm, comment.session_id, comment.id)
      if (!sameComment(prior, comment)) throw new DiffCommentConflict('Comment retry differs from its saved version')
      return prior
    } finally { await rm(temporary, { force: true }) }
  }
  private async changes(comment: DiffComment): Promise<DiffCommentChange[]> {
    const directory = join(this.scope(comment.realm, comment.session_id), `${comment.id}.states`)
    let names: string[]
    try {
      if ((await lstat(directory)).isSymbolicLink()) throw new Error('Invalid comment state directory')
      names = (await readdir(directory)).filter(name => /^[0-9]{4}\.json$/u.test(name)).sort()
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
    if (names.length > 1000) throw new Error('Too many comment state changes')
    const changes: DiffCommentChange[] = []
    for (const name of names) {
      const path = join(directory, name), info = await lstat(path)
      if (!info.isFile() || info.isSymbolicLink() || info.size > 32_768) throw new Error('Invalid comment state record')
      const change = JSON.parse(await readFile(path, 'utf8')) as DiffCommentChange
      validateCommentChange(change)
      if (name !== `${String(changes.length + 1).padStart(4, '0')}.json`) throw new Error('Comment state history has a gap')
      checkCommentChange(comment, changes.length ? commentResolution(changes.at(-1)!) : undefined, change)
      changes.push(change)
    }
    return changes
  }
  async history(realm: string, session: string, commentId: string) {
    return (await this.changes(await this.readComment(realm, session, commentId))).map(commentResolution)
  }
  async change(change: DiffCommentChange) {
    validateCommentChange(change)
    const comment = await this.readComment(change.realm, change.session_id, change.comment_id)
    const changes = await this.changes(comment), prior = changes.find(row => row.id === change.id)
    if (prior) {
      if (!sameCommentChange(prior, change)) throw new DiffCommentConflict()
      return commentResolution(prior)
    }
    checkCommentChange(comment, changes.length ? commentResolution(changes.at(-1)!) : undefined, change)
    const directory = join(this.scope(change.realm, change.session_id), `${change.comment_id}.states`)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    if ((await lstat(directory)).isSymbolicLink()) throw new Error('Invalid comment state directory')
    const path = join(directory, `${String(change.expected_revision + 1).padStart(4, '0')}.json`), temporary = join(directory, `.${randomUUID()}.tmp`)
    try {
      await writeFile(temporary, JSON.stringify(change), { flag: 'wx', mode: 0o600 })
      // The next revision is claimed atomically across independent desktop processes.
      await link(temporary, path)
      return commentResolution(change)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const saved = (await this.changes(comment))[change.expected_revision]
      if (!saved || !sameCommentChange(saved, change)) throw new DiffCommentConflict()
      return commentResolution(saved)
    } finally { await rm(temporary, { force: true }) }
  }
}
