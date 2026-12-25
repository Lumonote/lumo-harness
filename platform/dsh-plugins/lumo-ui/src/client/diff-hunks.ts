export interface DiffLine { kind: 'context' | 'removed' | 'added'; oldLine?: number; newLine?: number; text: string }
export interface DiffHunk { oldStart: number; newStart: number; oldCount: number; newCount: number; lines: DiffLine[] }

/** LCS preserves unchanged interior lines. Large unrelated blocks use a bounded
 * replacement; common unique lines split large files before quadratic work. */
export function diffLines(before: string, after: string): DiffLine[] {
  if (before === after) return []
  const a = before === '' ? [] : before.split('\n'), b = after === '' ? [] : after.split('\n')
  const rows: DiffLine[] = []
  let budget = 2_000_000
  const context = (i: number, j: number) => rows.push({ kind: 'context', oldLine: i + 1, newLine: j + 1, text: a[i]! })
  const removed = (i: number) => rows.push({ kind: 'removed', oldLine: i + 1, text: a[i]! })
  const added = (j: number) => rows.push({ kind: 'added', newLine: j + 1, text: b[j]! })
  const align = (lo: number, hi: number, start: number, end: number, depth = 0): void => {
    while (lo < hi && start < end && a[lo] === b[start]) context(lo++, start++)
    let tail = 0
    while (hi - tail > lo && end - tail > start && a[hi - tail - 1] === b[end - tail - 1]) tail++
    const ae = hi - tail, be = end - tail, n = ae - lo, m = be - start
    if (!n || !m) {
      for (let i = lo; i < ae; i++) removed(i)
      for (let j = start; j < be; j++) added(j)
    } else if (n * m <= budget) {
      budget -= n * m
      const table = new Uint32Array((n + 1) * (m + 1))
      for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) table[i * (m + 1) + j] = a[lo + i] === b[start + j]
        ? table[(i + 1) * (m + 1) + j + 1]! + 1 : Math.max(table[(i + 1) * (m + 1) + j]!, table[i * (m + 1) + j + 1]!)
      let i = 0, j = 0
      while (i < n || j < m) {
        if (i < n && j < m && a[lo + i] === b[start + j]) { context(lo + i++, start + j++) }
        else if (i < n && (j === m || table[(i + 1) * (m + 1) + j]! >= table[i * (m + 1) + j + 1]!)) removed(lo + i++)
        else added(start + j++)
      }
    } else {
      const left = new Map<string, number>(), right = new Map<string, number>()
      for (let i = lo; i < ae; i++) left.set(a[i]!, left.has(a[i]!) ? -1 : i)
      for (let j = start; j < be; j++) {
        const line = b[j]!
        if ((left.get(line) ?? -1) >= 0) right.set(line, right.has(line) ? -1 : j)
      }
      const pairs: [number, number][] = []
      if (right.size) for (const [line, i] of left) { const j = right.get(line); if (j !== undefined && j >= 0) pairs.push([i, j]) }
      const tails: number[] = [], prior = new Int32Array(pairs.length).fill(-1)
      for (let k = 0; k < pairs.length; k++) {
        let low = 0, high = tails.length
        while (low < high) { const mid = (low + high) >>> 1; if (pairs[tails[mid]!]![1] < pairs[k]![1]) low = mid + 1; else high = mid }
        if (low) prior[k] = tails[low - 1]!
        tails[low] = k
      }
      const anchors: [number, number][] = []
      for (let k = tails.at(-1) ?? -1; k >= 0; k = prior[k]!) anchors.push(pairs[k]!)
      if (anchors.length && depth < 16) {
        for (const [i, j] of anchors.reverse()) { align(lo, i, start, j, depth + 1); context(i, j); lo = i + 1; start = j + 1 }
        align(lo, ae, start, be, depth + 1)
      } else { for (let i = lo; i < ae; i++) removed(i); for (let j = start; j < be; j++) added(j) }
    }
    for (let t = 0; t < tail; t++) context(ae + t, be + t)
  }
  align(0, a.length, 0, b.length)
  return rows
}

export function diffHunks(before: string, after: string, context = 3): DiffHunk[] {
  const rows = diffLines(before, after), intervals: [number, number][] = []
  for (let i = 0; i < rows.length; i++) if (rows[i]!.kind !== 'context') {
    const start = Math.max(0, i - context), end = Math.min(rows.length, i + context + 1), prior = intervals.at(-1)
    if (prior && start <= prior[1]) prior[1] = end
    else intervals.push([start, end])
  }
  return intervals.map(([start, end]) => {
    const lines = start === 0 && end === rows.length ? rows : rows.slice(start, end)
    let oldStart = 0, newStart = 0, oldCount = 0, newCount = 0
    for (const line of lines) {
      if (line.oldLine !== undefined) { oldStart ||= line.oldLine; oldCount++ }
      if (line.newLine !== undefined) { newStart ||= line.newLine; newCount++ }
    }
    return { oldStart, newStart, oldCount, newCount, lines }
  })
}
