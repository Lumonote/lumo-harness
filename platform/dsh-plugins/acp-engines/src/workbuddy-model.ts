import { lstatSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { validModelId } from './session-models.ts'
import type { ToolConfigModel } from './tool-config-model.ts'

// WorkBuddy's desktop picker persists the new-task model in Chromium Local
// Storage. Opening LevelDB normally would acquire its lock and may modify it.
// Read only the active account's exact preference, including unflushed WAL
// records. Unsupported layouts fall back to the ACP handshake.
const maxBytes = 8 * 1024 * 1024
class Cursor {
  offset = 0
  constructor(readonly bytes: Buffer) {}
  take(length: number) {
    const start = this.offset
    this.offset += length
    if (this.offset > this.bytes.length) throw new Error('Incomplete record')
    return this.bytes.subarray(start, this.offset)
  }
  number() {
    let value = 0
    for (let shift = 0; shift <= 28; shift += 7) {
      const part = this.bytes.readUInt8(this.offset++)
      value += (part & 127) * 2 ** shift
      if (!(part & 128)) return value
    }
    throw new Error('Invalid length')
  }
}

// Raw Snappy blocks in Chromium SSTables use literal and backreference tags.
function decompress(bytes: Buffer) {
  const source = new Cursor(bytes), size = source.number()
  if (size > maxBytes) throw new Error('Oversize block')
  const result = Buffer.alloc(size)
  let pos = 0
  while (source.offset < bytes.length) {
    const tag = bytes.readUInt8(source.offset++), type = tag & 3
    if (!type) {
      const code = tag >> 2
      const n = 1 + (code < 60 ? code : source.take(code - 59).readUIntLE(0, code - 59))
      if (pos + n > size) throw new Error('Invalid literal')
      source.take(n).copy(result, pos); pos += n
    } else {
      const width = 1 << (type - 1)
      const distance = source.take(width).readUIntLE(0, width) + (type === 1 ? (tag & 224) << 3 : 0)
      const length = type === 1 ? 4 + ((tag >> 2) & 7) : 1 + (tag >> 2)
      if (!distance || distance > pos || pos + length > size) throw new Error('Invalid reference')
      for (let n = 0; n < length; n++, pos++) result[pos] = result[pos - distance]!
    }
  }
  if (pos !== size) throw new Error('Incomplete block')
  return result
}

function *entries(data: Buffer, handle: Cursor) {
  const offset = handle.number(), size = handle.number(), type = data.readUInt8(offset + size)
  const raw = data.subarray(offset, offset + size)
  if (type > 1) throw new Error('Unsupported compression')
  const block = type === 1 ? decompress(raw) : raw
  const end = block.length - 4 * (1 + block.readUInt32LE(block.length - 4))
  const reader = new Cursor(block.subarray(0, end))
  let key = Buffer.alloc(0)
  while (reader.offset < end) {
    const prefix = reader.number(), extra = reader.number(), size = reader.number()
    if (prefix > key.length || prefix + extra > 65536) throw new Error('Invalid prefix')
    key = Buffer.concat([key.subarray(0, prefix), reader.take(extra)])
    yield { key, value: reader.take(size) }
  }
}

function *table(data: Buffer, target: Buffer) {
  if (data.length < 48 || data.readBigUInt64LE(data.length - 8) !== 0xdb4775248b80fb57n) return
  const footer = new Cursor(data.subarray(-48))
  footer.number(); footer.number() // metaindex handle
  for (const index of entries(data, footer)) {
    // Index keys are separators with an eight-byte internal sequence suffix.
    const order = index.key.subarray(0, -8).compare(target)
    if (order < 0) continue
    for (const { key, value } of entries(data, new Cursor(index.value))) {
      if (!key.subarray(0, -8).equals(target)) continue
      const tag = key.readBigUInt64LE(key.length - 8)
      yield { sequence: tag >> 8n, value: (tag & 255n) === 1n ? value : undefined }
    }
    if (order > 0) break
  }
}

function *journal(data: Buffer, target: Buffer) {
  const fragments: Buffer[] = []
  for (let start = 0; start < data.length; start += 32768) {
    const block = data.subarray(start, start + 32768)
    for (let offset = 0; offset + 7 <= block.length;) {
      const length = block.readUInt16LE(offset + 4), type = block[offset + 6]!
      offset += 7
      if (!type || offset + length > block.length) break
      if (type === 1 || type === 2) fragments.length = 0
      fragments.push(block.subarray(offset, offset + length)); offset += length
      if (type !== 1 && type !== 4) continue
      const batch = new Cursor(Buffer.concat(fragments)); fragments.length = 0
      const sequence = batch.take(8).readBigUInt64LE(), count = batch.take(4).readUInt32LE()
      for (let i = 0; i < count; ++i) {
        const put = batch.take(1)[0], key = batch.take(batch.number())
        const value = put ? batch.take(batch.number()) : undefined
        if (key.equals(target)) yield { sequence: sequence + BigInt(i), value }
      }
    }
  }
}

function activeAccount(base: string): string | undefined {
  const account = join(base, 'storage/skeleton/account-snapshot.json')
  if (statSync(account).size > 65536) return undefined
  const uid: unknown = JSON.parse(readFileSync(account, 'utf8'))?.primary?.uid
  return typeof uid === 'string' && /^[\w-]{1,128}$/u.test(uid) ? uid : undefined
}

// The bundled CLI starts with its own product.json and may finish the ACP
// handshake from an older disk cache before applying the desktop snapshot.
// Pass only the native file reference. WorkBuddy owns the product configuration,
// including its agent definitions, and ACP remains the authority on usable IDs.
export function workBuddyProductEnv(home: string): Record<string, string> {
  const fresh = { CODEBUDDY_DISABLE_PRODUCT_CACHE: '1' }
  if (['ACC_PRODUCT_CONFIG_PATH', 'ACC_PRODUCT_CONFIG_V3', 'ACC_PRODUCT_CONFIG_V2', 'ACC_PRODUCT_CONFIG'].some(key => process.env[key])) return fresh
  try {
    const base = join(home, '.workbuddy'), dir = join(base, 'product-snapshots')
    if (!activeAccount(base) || !lstatSync(dir).isDirectory()) return {}
    let latest: { path: string; time: number } | undefined
    for (const name of readdirSync(dir)) {
      if (!/^acc-product-config-v3-[\w-]+\.json$/u.test(name)) continue
      const path = join(dir, name), info = lstatSync(path)
      if (!info.isFile() || info.size > maxBytes || (info.mode & 0o022) || info.uid !== process.getuid?.()) continue
      if (!latest || info.mtimeMs > latest.time) latest = { path, time: info.mtimeMs }
    }
    if (!latest) return {}
    const product = JSON.parse(readFileSync(latest.path, 'utf8'))
    if (product?.productName !== 'WorkBuddy' || product.platform !== 'CLI' || !Array.isArray(product.models)
      || !Array.isArray(product.agents) || !product.agents.some((agent: { name?: string; models?: unknown }) =>
        agent?.name === 'cli' && Array.isArray(agent.models) && agent.models.some(validModelId))) return {}
    return { ...fresh, ACC_PRODUCT_CONFIG_PATH: latest.path }
  } catch { return {} } // Absent or mid-write: retain the CLI's own discovery.
}

export function workBuddyModel(home: string): ToolConfigModel | undefined {
  try {
    const base = join(home, '.workbuddy'), uid = activeAccount(base)
    if (!uid) return undefined
    const path = join(base, 'app/session/Local Storage/leveldb'), field = 'cb-newtask:model'
    const target = Buffer.from(`_file://\0\x01${field}:${uid}`)
    let latest = -1n, model: Buffer | undefined, updatedAt: string | undefined, remaining = maxBytes
    for (const name of readdirSync(path)) {
      if (!/^\d+\.(?:ldb|log)$/u.test(name)) continue
      const file = join(path, name), info = statSync(file)
      remaining -= info.size
      if (!info.isFile() || remaining < 0) return undefined
      const records = name.endsWith('.ldb') ? table : journal
      for (const { sequence, value } of records(readFileSync(file), target)) {
        if (sequence <= latest) continue
        latest = sequence; model = value; updatedAt = info.mtime.toISOString()
      }
    }
    if (!model || model.length > 4096 || !updatedAt || ![0, 1].includes(model[0]!)) return undefined
    const id: unknown = JSON.parse(model.toString(model[0] ? 'latin1' : 'utf16le', 1))?.id
    if (validModelId(id)) return { engineId: 'workbuddy', modelId: id.trim(), path, field, updatedAt }
  } catch { /* Absent, changing or unsupported store: leave the engine default intact. */ }
  return undefined
}
