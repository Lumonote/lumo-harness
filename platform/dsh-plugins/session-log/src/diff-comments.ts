import { createHash, randomUUID } from 'node:crypto'
import { link, lstat, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { DiffComment, DiffCommentStore, DiffReviewEntry } from '../../../shared/seam-contracts/diff-attribution.ts'

/** Hash the complete immutable attribution, not only the new file contents. */
export function diffVersionDigest(row: DiffReviewEntry): string {
  return createHash('sha256').update(JSON.stringify([row.version, row.session_id, row.seq, row.call_id, row.file,
    row.agent_id, row.provider_id, row.model_id, row.source, row.tool, row.before, row.after])).digest('hex')
}

export function sameComment(a: DiffComment, b: DiffComment): boolean {
  return JSON.stringify({ ...a, created_at: 0 }) === JSON.stringify({ ...b, created_at: 0 })
}

/** Local desktop persistence. Cluster installations use the PG implementation.
 * One immutable file per UUID makes retries safe across process restarts. */
export class DiskDiffCommentStore implements DiffCommentStore {
  constructor(private readonly directory: string) {}
  private scope(realm: string, session: string) { return join(this.directory, createHash('sha256').update(JSON.stringify([realm, session])).digest('hex')) }
  async list(realm: string, session: string): Promise<DiffComment[]> {
    const directory = this.scope(realm, session)
    let names: string[]
    try {
      if ((await lstat(directory)).isSymbolicLink()) throw new Error('Invalid comment directory')
      names = await readdir(directory)
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
    const rows: DiffComment[] = []
    for (const name of names.filter(name => /^[a-f0-9-]{36}\.json$/u.test(name)).sort()) {
      const path = join(directory, name), info = await lstat(path)
      if (!info.isFile() || info.isSymbolicLink() || info.size > 32_768) throw new Error('Invalid comment record')
      const row = JSON.parse(await readFile(path, 'utf8')) as DiffComment
      if (row.realm !== realm || row.session_id !== session) throw new Error('Comment scope mismatch')
      rows.push(row)
    }
    return rows.sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id)).slice(-1000)
  }
  async add(comment: DiffComment): Promise<DiffComment> {
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u.test(comment.id)) throw new Error('Invalid comment identity')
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
      const prior = (await this.list(comment.realm, comment.session_id)).find(row => row.id === comment.id)
      if (!prior || !sameComment(prior, comment)) throw new Error('Comment retry differs from its saved version')
      return prior
    } finally { await rm(temporary, { force: true }) }
  }
}
