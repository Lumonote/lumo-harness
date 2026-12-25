/** Accept an unambiguous final JSON result, keeping schema/commit validation at the caller. */
export function reviewJson(reply: string): unknown {
  const text = reply.trim()
  try { return JSON.parse(text) } catch { /* Native agents may introduce a fenced result with prose. */ }
  const lines = text.split(/\r?\n/u)
  const fences = lines.flatMap((line, index) => line.trim().startsWith('```') ? [index] : [])
  const [start, end] = fences
  if (fences.length !== 2 || start === undefined || end !== lines.length - 1
    || !/^```(?:json)?$/u.test(lines[start]!.trim()) || lines[end]!.trim() !== '```'
    || /[{}]/u.test(lines.slice(0, start).join('\n'))) throw new Error('评审未返回单个明确的 JSON 结论')
  return JSON.parse(lines.slice(start + 1, end).join('\n'))
}
