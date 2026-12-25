export function safeID(value: string | undefined): string | undefined {
  if (value === undefined || !/^[A-Za-z0-9._-]{1,128}$/u.test(value)) return undefined
  return value
}

export function requiredText(body: Record<string, unknown>, field: string, maxBytes: number): string {
  const value = body[field]
  if (typeof value !== 'string' || value.trim() === '' || Buffer.byteLength(value, 'utf8') > maxBytes) {
    throw new TypeError(`${field} must be a non-empty string up to ${maxBytes} bytes`)
  }
  return value.trim()
}

export function libraryRevision(body: Record<string, unknown>, required: true): number
export function libraryRevision(body: Record<string, unknown>, required?: boolean): number | undefined
export function libraryRevision(body: Record<string, unknown>, required = false): number | undefined {
  const revision = body.expectedRevision
  if (revision === undefined && !required) return undefined
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) throw new TypeError('请刷新资料列表后提交当前资料版本')
  return revision
}

export function libraryDestination(body: Record<string, unknown>, field: string): string | null | undefined {
  if (!Object.hasOwn(body, field)) return undefined
  if (body[field] === null) return null
  const id = typeof body[field] === 'string' ? safeID(body[field]) : undefined
  if (id === undefined) throw new TypeError(`${field} 无效`)
  return id
}

function sourceChunks(body: Record<string, unknown>): Array<{ text: string; metadata: Record<string, unknown> }> {
  const value = body['chunks']
  if (!Array.isArray(value) || value.length === 0 || value.length > 500) throw new TypeError('chunks must contain 1 to 500 entries')
  return value.map((chunk, index) => {
    if (typeof chunk !== 'object' || chunk === null || Array.isArray(chunk)) throw new TypeError(`chunks[${index}] must be an object`)
    const record = chunk as Record<string, unknown>
    const text = requiredText(record, 'text', 64 * 1024)
    const metadata = record['metadata']
    if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) throw new TypeError(`chunks[${index}].metadata must be an object`)
    return { text, metadata: metadata as Record<string, unknown> }
  })
}

export function expectedSourceVersion(value: unknown, required: boolean): number | undefined {
  if (value === undefined && !required) return undefined
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw new TypeError('expectedSourceVersion must be a positive integer')
  return value as number
}

export function libraryGrants(body: Record<string, unknown>): Array<{ type: 'user' | 'role'; id: string; access: 'viewer' | 'editor' }> {
  const value = body['grants']
  if (!Array.isArray(value) || value.length > 200) throw new TypeError('grants 必须是最多 200 项的数组')
  const seen = new Set<string>()
  return value.map((entry, index) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) throw new TypeError(`grants[${index}] 格式无效`)
    const row = entry as Record<string, unknown>
    const type = row['type']; const id = typeof row['id'] === 'string' && /^[A-Za-z0-9._:-]{1,128}$/u.test(row['id']) ? row['id'] : undefined; const access = row['access']
    if ((type !== 'user' && type !== 'role') || id === undefined || (access !== 'viewer' && access !== 'editor')) throw new TypeError(`grants[${index}] 分享对象、ID 或权限无效`)
    const key = `${type}:${id}`
    if (seen.has(key)) throw new TypeError(`分享对象重复：${key}`)
    seen.add(key)
    return { type, id, access }
  })
}

export function libraryEntities(header: string | undefined): string[] {
  if (header === undefined || header === '') return []
  if (header.length > 8_192) throw new TypeError('知识图谱实体标签过长')
  let value: unknown
  try {
    if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(header)) throw new Error('invalid base64')
    const decoded = Buffer.from(header, 'base64')
    if (decoded.toString('base64') !== header) throw new Error('invalid base64')
    value = JSON.parse(decoded.toString('utf8'))
  } catch { throw new TypeError('知识图谱实体标签格式无效') }
  if (!Array.isArray(value) || value.length > 50) throw new TypeError('最多添加 50 个知识图谱实体标签')
  const entities: string[] = []
  const seen = new Set<string>()
  for (const [index, candidate] of value.entries()) {
    if (typeof candidate !== 'string') throw new TypeError(`知识图谱实体标签 ${index + 1} 格式无效`)
    const entity = candidate.trim()
    if (entity === '' || Buffer.byteLength(entity, 'utf8') > 128 || /[\u0000-\u001f\u007f]/u.test(entity)) throw new TypeError(`知识图谱实体标签 ${index + 1} 无效`)
    if (!seen.has(entity)) { seen.add(entity); entities.push(entity) }
  }
  return entities
}

export function sourceWrite(body: Record<string, unknown>, realm: string, docId?: string, requireExpectedVersion = false): {
  docId: string; realm: string; space: string; title: string
  chunks: Array<{ text: string; metadata: Record<string, unknown> }>
  expectedSourceVersion?: number
} {
  const resolvedDocID = docId ?? safeID(typeof body['docId'] === 'string' ? body['docId'] : undefined)
  if (resolvedDocID === undefined) throw new TypeError('docId is invalid')
  const space = safeID(typeof body['space'] === 'string' ? body['space'] : undefined)
  if (space === undefined) throw new TypeError('space is invalid')
  const expected = expectedSourceVersion(body['expectedSourceVersion'], requireExpectedVersion)
  return {
    docId: resolvedDocID,
    realm,
    space,
    title: requiredText(body, 'title', 512),
    chunks: sourceChunks(body),
    ...(expected === undefined ? {} : { expectedSourceVersion: expected }),
  }
}

export function knowledgeManagementStatus(error: unknown): number {
  if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'storage_quota_exceeded') return 507
  if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'storage_accounting_pending') return 503
  if (error instanceof RangeError) return 413
  if (error instanceof SyntaxError || error instanceof TypeError) return 400
  if (error instanceof Error && error.name === 'KnowledgeSourceConflictError') return 409
  if (typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === '23505') return 409
  if (typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === '23503') return 409
  if (error instanceof Error && (error.name === 'SeamError' || error.name === 'RemoteSeamError') && 'code' in error) {
    switch ((error as Error & { code?: unknown }).code) {
      case 'forbidden': return 403
      case 'invalid': return 400
      case 'capability_unavailable': return 501
      case 'timeout': return 504
      case 'unavailable': return 503
    }
  }
  return 502
}
