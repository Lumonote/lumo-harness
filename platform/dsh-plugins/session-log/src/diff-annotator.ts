import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import type {} from '@deepseek-ai/dsh-tools'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { DIFF_RECORD, parseAttributedDiff, type AttributedDiff, type DiffAnnotator, type DiffReviewEntry, type DiffCommentStore } from '../../../shared/seam-contracts/diff-attribution.ts'
import { diffVersionDigest } from './diff-comments.ts'
import type { SessionLogQuerySeam } from '../../../shared/seam-contracts/session-query.ts'

declare module '@deepseek-ai/dsh-session/types' { interface PluginRecordMap { 'plugin:lumo/diff-attribution': AttributedDiff } }
declare module '@deepseek-ai/cordis' { interface Context { diffAnnotator: DiffAnnotator } }
const installed = new WeakSet<object>()
const EDITS = new Set(['edit', 'edit_file', 'write', 'write_file', 'file_edit', 'file_write', 'str_replace_editor'])

/** No path traversal, symlink reads or binary/oversized file contents enter the
 * audit log. Missing files are a legitimate empty before-image. */
async function snapshot(cwd: string, file: string): Promise<string | undefined> {
  const root = await realpath(cwd), path = resolve(root, file), suffix = relative(root, path)
  if (!suffix || (suffix === '..' || suffix.startsWith(`..${sep}`)) || isAbsolute(suffix) || suffix.split(sep).includes('.git')) return undefined
  // write creates missing parent directories. Inspect every existing ancestor
  // without following links; an absent ancestor is a valid empty before-image.
  const segments = suffix.split(sep)
  let cursor = root
  for (let i = 0; i < segments.length; i++) {
    cursor = resolve(cursor, segments[i]!)
    const stat = await lstat(cursor).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return undefined; throw error })
    if (!stat) return ''
    if (stat.isSymbolicLink() || (i < segments.length - 1 ? !stat.isDirectory() : !stat.isFile() || stat.size > 128_000)) return undefined
  }
  const content = await readFile(path, 'utf8')
  return content.includes('\0') || content.length > 128_000 ? undefined : content
}

export function installDiffAnnotator(ctx: Context, comments?: DiffCommentStore): void {
  const root = Reflect.get(ctx, Symbol.for('cordis.root')) ?? ctx
  if (installed.has(root)) return
  installed.add(root)
  ctx.effect(() => () => { installed.delete(root) })
  const edits = new Map<symbol, { file: string; before?: string; after?: string; cwd: string; key: string; conflicted: boolean; model: string; provider: string }>()
  ctx.effect(() => () => edits.clear())
  ctx.on('tools/execute', async (exec, next) => {
    const args = exec.arguments as Record<string, unknown> | undefined
    if (EDITS.has(exec.name.toLowerCase()) && args?.command !== 'view' && exec.agent?.session.header.cwd) {
      const file = args?.path ?? args?.file_path ?? args?.filePath
      if (typeof file === 'string' && file.length <= 1024) {
        try {
          const cwd = await realpath(exec.agent.session.header.cwd), key = resolve(cwd, file), model = exec.agent.model.current()
          const prior = { file, cwd, key, conflicted: false, model: model?.model ?? 'unknown', provider: model?.provider ?? 'unknown' }
          // Native edit/write calls are exclusive within one Agent. Different
          // Agents can still share a cwd: never attribute overlapping snapshots.
          for (const active of edits.values()) if (active.key === key) { active.conflicted = true; prior.conflicted = true }
          edits.set(exec.token, prior)
          const before = await snapshot(cwd, file)
          if (before !== undefined) Object.assign(prior, { before })
        }
        catch (error) { ctx.logger.warn('Diff before-image unavailable: %s', error) }
      }
    }
    return next()
  })
  ctx.on('tools/post-execute', async (exec, _result, next) => {
    const decision = await next()
    const prior = edits.get(exec.token)
    if (prior) {
      try {
        const after = await snapshot(prior.cwd, prior.file)
        if (after !== undefined) prior.after = after
      }
      catch (error) { ctx.logger.warn('Diff after-image unavailable: %s', error) }
    }
    return decision
  })
  // Commit only after the final policy decision. Both file images are captured
  // in the awaited pipeline, and overlapping edits are deliberately omitted.
  ctx.on('tools/result', (exec, result) => {
    const prior = edits.get(exec.token); edits.delete(exec.token)
    if (!prior || prior.conflicted || result.isError || !exec.agent || prior.before === undefined || prior.after === undefined || prior.after === prior.before) return undefined
    const agent = exec.agent
    appendPluginRecord(agent.session, DIFF_RECORD, { version: 1, session_id: String(agent.session.id), agent_id: agent.session.header.agentPreset ?? String(agent.id),
      model_id: prior.model, provider_id: prior.provider, call_id: String(exec.callId), tool: exec.name,
      file: relative(prior.cwd, resolve(prior.cwd, prior.file)), before: prior.before, after: prior.after, source: 'file-snapshot' })
    return undefined
  })
  ctx.provide('diffAnnotator', {
    ...(comments ? { comments } : {}),
    async query(ref) {
      const query = ctx.get('sessionLogQuery') as SessionLogQuerySeam | undefined
      let events: readonly { type: string; data?: unknown; seq: number; time: number }[]
      if (query) {
        const envelope = await query.queryWithStaleness(ref, { maxLag: 0 })
        if (envelope.kind !== 'fresh') throw new Error('Diff log is stale')
        events = envelope.records.map(row => row.payload as typeof events[number])
      } else {
        const live = ctx.get('sessions')?.get(SessionId(ref))
        if (live) events = live.snapshotEvents()
        else {
          const persistence = ctx.get('sessionPersistence') as { open(id: ReturnType<typeof SessionId>, mode: 'read'): Promise<{ read(): Promise<{ events: typeof events }>; close(): Promise<void> }> } | undefined
          if (!persistence) throw new Error('Session history unavailable')
          const handle = await persistence.open(SessionId(ref), 'read')
          try { events = (await handle.read()).events } finally { await handle.close() }
        }
      }
      const result: DiffReviewEntry[] = []
      for (const event of events) {
        if (event?.type !== DIFF_RECORD) continue
        const row = parseAttributedDiff(event.data)
        if (row.session_id !== ref) continue // inherited fork events retain their original provenance
        const entry = { ...row, seq: event.seq, time: event.time }
        result.push({ ...entry, version_digest: diffVersionDigest(entry) })
      }
      const bounded: DiffReviewEntry[] = []
      let bytes = 0
      for (const row of result.slice(-200).reverse()) {
        bytes += Buffer.byteLength(JSON.stringify(row), 'utf8')
        if (bytes > 2_000_000) break
        bounded.unshift(row)
      }
      return bounded
    },
  })
}
