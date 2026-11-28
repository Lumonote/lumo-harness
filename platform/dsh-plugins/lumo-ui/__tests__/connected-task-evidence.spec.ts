import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { uploadConnectedTaskEvidence, type ConnectedTaskEvidence, type ConnectedTaskEvidenceOptions } from '../src/connected-task-evidence.ts'

const identity = { realm: 'local', userId: 'local-user', roles: ['user'] }
const task = { task_id: 'task-1', run_id: 'task-1:attempt:1' }
const base = '/lumo/api/tasks/task-1/runs/task-1%3Aattempt%3A1/artifacts'
const patch = 'diff --git a/hello.txt b/hello.txt\n--- a/hello.txt\n+++ b/hello.txt\n@@ -1 +1 @@\n-old\n+新内容\n'
const response = (data: unknown, status = 200) => ({ status, body: Buffer.from(JSON.stringify(data)), contentType: 'application/json' })
type Forward = ConnectedTaskEvidenceOptions['servers']['forward']

function fixture() {
  const controller = new AbortController()
  let stored: ConnectedTaskEvidence | undefined
  const forward = vi.fn<Forward>(async (_identity, _connectionId, _path, method, bytes, headers) => {
    if (method === 'GET') return response({ artifacts: stored ? [stored] : [] })
    stored = {
      id: 'artifact-1', realm: 'org-1', task_id: task.task_id, run_id: task.run_id,
      name: decodeURIComponent(headers!['x-lumo-file-name']!), content_type: headers!['content-type']!,
      size_bytes: bytes!.length, sha256: createHash('sha256').update(bytes!).digest('hex'), created_by: 'alice', status: 'ready',
    }
    return response({ ...stored, storage_key: 'must-not-project', arbitrary: 'must-not-project' })
  })
  const options: ConnectedTaskEvidenceOptions = {
    servers: { forward }, identity, connectionId: 'a'.repeat(64), task, realm: 'org-1', userId: 'alice',
    patch, output: { attempt: 1, project_id: 'project-1', base_commit: 'a'.repeat(40), head_commit: 'b'.repeat(40), context_digest: 'c'.repeat(64) }, signal: controller.signal,
  }
  return { options, forward, controller, stored: () => stored }
}

describe('connected task evidence upload', () => {
  it('uploads exact patch bytes with deterministic headers and returns only verified ready metadata', async () => {
    const f = fixture(), artifact = await uploadConnectedTaskEvidence(f.options)
    expect(f.forward).toHaveBeenCalledExactlyOnceWith(identity, f.options.connectionId, base, 'POST', Buffer.from(patch), {
      'content-type': 'text/x-diff', 'x-lumo-file-name': encodeURIComponent(artifact.name),
    })
    expect(artifact).toEqual(f.stored())
    expect(artifact.sha256).toBe(createHash('sha256').update(patch).digest('hex'))
    expect(artifact.name).toMatch(/\.patch$/u)
    expect(JSON.stringify(artifact)).not.toContain('must-not-project')
    const second = fixture()
    expect((await uploadConnectedTaskEvidence(second.options)).name).toBe(artifact.name)
  })

  it('uploads only bounded execution metadata when no patch was produced', async () => {
    const f = fixture()
    f.options.patch = ''
    f.options.output = { ...f.options.output, task_id: task.task_id, run_id: task.run_id, realm: 'org-1',
      cwd: '/Users/private/workspace', reply: 'token=private-secret', repository: 'https://user:secret@example.com/repo',
      token: 'credential', nested: { api_key: 'credential' }, engine_session_id: '/private/local-session' }
    const artifact = await uploadConnectedTaskEvidence(f.options)
    const body = f.forward.mock.calls[0]![4]!.toString(), metadata = JSON.parse(body)
    expect(artifact.content_type).toBe('application/json'); expect(artifact.name).toMatch(/\.json$/u)
    expect(metadata).toMatchObject({ version: 1, realm: 'org-1', task_id: task.task_id, run_id: task.run_id, created_by: 'alice',
      execution: { attempt: 1, project_id: 'project-1', base_commit: 'a'.repeat(40), head_commit: 'b'.repeat(40), context_digest: 'c'.repeat(64) } })
    for (const forbidden of ['private', 'secret', 'credential', 'repository', 'reply', 'engine_session_id']) expect(body).not.toContain(forbidden)
  })

  it('recovers a lost successful POST receipt using one GET without repeating the upload', async () => {
    const f = fixture(), original = f.forward.getMockImplementation()!
    f.forward.mockImplementation(async (...args) => {
      const result = await original(...args)
      if (args[3] === 'POST') throw Error('socket closed after commit; token=do-not-expose')
      return result
    })
    expect(await uploadConnectedTaskEvidence(f.options)).toEqual(f.stored())
    expect(f.forward.mock.calls.map(call => call[3])).toEqual(['POST', 'GET'])
    expect(f.forward.mock.calls[1]![2]).toBe(base)
  })

  it.each(['server-error', 'invalid-json'])('recovers an uncertain %s completion only from matching ready metadata', async kind => {
    const f = fixture(), original = f.forward.getMockImplementation()!
    f.forward.mockImplementation(async (...args) => {
      const result = await original(...args)
      if (args[3] === 'GET') return result
      return kind === 'server-error' ? response({ error: 'private provider detail' }, 503) : { ...result, body: Buffer.from('broken') }
    })
    expect(await uploadConnectedTaskEvidence(f.options)).toEqual(f.stored())
    expect(f.forward.mock.calls.map(call => call[3])).toEqual(['POST', 'GET'])
  })

  it.each([
    ['status', 'pending'], ['realm', 'other-org'], ['task_id', 'other-task'], ['run_id', 'other-run'],
    ['created_by', 'bob'], ['sha256', 'f'.repeat(64)], ['size_bytes', 1], ['name', 'other.patch'],
    ['content_type', 'text/plain'], ['id', '../artifact'],
  ])('rejects unverified %s in both immediate and recovered receipts', async (field, value) => {
    const f = fixture(), original = f.forward.getMockImplementation()!
    f.forward.mockImplementation(async (...args) => {
      await original(...args)
      const invalid = { ...f.stored()!, [field]: value }
      return args[3] === 'GET' ? response({ artifacts: [invalid] }) : response(invalid)
    })
    await expect(uploadConnectedTaskEvidence(f.options)).rejects.toThrow(/未确认/u)
    expect(f.forward.mock.calls.filter(call => call[3] === 'POST')).toHaveLength(1)
  })

  it.each(['missing', 'ambiguous', 'unavailable', 'malformed'])('does not invent success when recovery is %s', async kind => {
    const f = fixture(), original = f.forward.getMockImplementation()!
    f.forward.mockImplementation(async (...args) => {
      await original(...args)
      if (args[3] === 'POST') throw Error('provider credential secret')
      if (kind === 'unavailable') return response({ error: 'provider credential secret' }, 503)
      if (kind === 'malformed') return response({ artifacts: 'broken' })
      return response({ artifacts: kind === 'missing' ? [] : [f.stored(), { ...f.stored()!, id: 'artifact-2' }] })
    })
    await expect(uploadConnectedTaskEvidence(f.options)).rejects.toThrow(/未确认/u)
    expect(f.forward.mock.calls.map(call => call[3])).toEqual(['POST', 'GET'])
  })

  it.each([401, 403, 413, 422])('does not retry a rejected upload (%s) or expose upstream details', async status => {
    const f = fixture(); f.forward.mockResolvedValue(response({ error: 'private provider credential' }, status))
    await expect(uploadConnectedTaskEvidence(f.options)).rejects.toThrow(`(${status})`)
    expect(f.forward).toHaveBeenCalledTimes(1)
  })

  it('does not send an already cancelled request', async () => {
    const f = fixture(); f.controller.abort(new Error('cancelled'))
    await expect(uploadConnectedTaskEvidence(f.options)).rejects.toThrow('cancelled')
    expect(f.forward).not.toHaveBeenCalled()
  })

  it('stops waiting after cancellation without a recovery request or another POST', async () => {
    const f = fixture(); let complete!: (value: Awaited<ReturnType<Forward>>) => void
    f.forward.mockImplementation(() => new Promise(resolve => { complete = resolve }))
    const pending = uploadConnectedTaskEvidence(f.options)
    f.controller.abort(new Error('cancelled'))
    await expect(pending).rejects.toThrow('cancelled')
    complete(response({ artifacts: [] })); await Promise.resolve()
    expect(f.forward).toHaveBeenCalledTimes(1)
  })

  it('rejects malformed scope and task identifiers before uploading', async () => {
    for (const change of [{ task: { ...task, task_id: '../foreign' } }, { realm: '' }, { userId: '' }]) {
      const f = fixture()
      await expect(uploadConnectedTaskEvidence({ ...f.options, ...change })).rejects.toThrow(/无效/u)
      expect(f.forward).not.toHaveBeenCalled()
    }
  })
})
