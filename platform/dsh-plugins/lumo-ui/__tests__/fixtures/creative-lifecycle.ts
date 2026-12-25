import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { KvUnitLike } from '../../../agent-teams/src/store.ts'
import { CreativeLifecycle, type CreativeAttachments, type CreativeSessionSnapshot } from '../../src/creative-lifecycle.ts'
export const creativeIdentity = { realm: 'realm', userId: 'user', projectId: 'project', roles: [] }
export function memoryCreativeUnit(): KvUnitLike {
  const records: Record<string, unknown> = {}
  return {
    async loadAll() { return { tables: { creations: structuredClone(records) }, global: undefined } },
    async getRecord(_table, key) { return structuredClone(records[key]) },
    async putRecord(_table, key, value) { records[key] = structuredClone(value) },
    async deleteRecord(_table, key) { delete records[key] },
    async compareAndSetRecord(_table, key, expected, next) {
      if (!isDeepStrictEqual(records[key], expected)) return false
      records[key] = structuredClone(next); return true
    },
    async close() {},
  }
}
export function fileCreativeAttachments(root: string): CreativeAttachments {
  return {
    async saveFile({ data, name }) {
      const attachmentId = createHash('sha256').update(data).digest('hex')
      await mkdir(join(root, 'attachments'), { recursive: true })
      await writeFile(join(root, 'attachments', attachmentId), data)
      return { attachmentId, name: name ?? 'file', bytes: data.length }
    },
    async *readFileStream(ref) { yield await readFile(join(root, 'attachments', ref.attachmentId)) },
  }
}
export async function creativeFixture(unit = memoryCreativeUnit(), cluster = false) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'lumo-creative-')))
  const input = { id: randomUUID(), title: '设计报告', sessionId: randomUUID(), workspacePath: cwd, outputDirectory: 'outputs/report', sources: [{ docId: 'doc', sourceVersion: 1 }] }
  let events: CreativeSessionSnapshot['events'] = []
  const snapshot = async () => ({ cwd, events: structuredClone(events) })
  const attachments = fileCreativeAttachments(cwd)
  const service = new CreativeLifecycle(unit, snapshot, () => attachments, cluster)
  const emit = (type: string, data: any) => { events = [...events, { type, data, seq: events.length }] }
  const startTurn = (id = input.id, turn = 1) => {
    emit('turn/start', { turn }); emit('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: `创作跟踪 ID：${id}\n执行修改` }] })
    emit('user/message', { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'runtime context admitted after prompt' }] })
  }
  const endTurn = (kind = 'completed', turn = 1, success = true) => {
    emit('tool/result', { turn, message: { isError: !success, content: [{ type: 'text', text: 'done' }] } }); emit('turn/end', { turn, reason: { kind } })
  }
  const files = async (text = 'first', patch: Record<string, unknown> = {}) => {
    const directory = join(cwd, input.outputDirectory); await mkdir(directory, { recursive: true })
    for (const name of ['source.md', 'preview.html', 'export.txt']) await writeFile(join(directory, name), `${name}: ${text}`)
    await writeFile(join(directory, 'creative-manifest.json'), JSON.stringify({ version: 1, creationId: input.id,
      artifacts: [{ role: 'source', path: 'source.md' }, { role: 'preview', path: 'preview.html' }, { role: 'export', path: 'export.txt' }], ...patch }))
  }
  return { cwd, input, service, unit, snapshot, attachments, emit, startTurn, endTurn, files }
}
