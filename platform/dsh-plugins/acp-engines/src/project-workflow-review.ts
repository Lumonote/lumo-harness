/** JSON.parse silently keeps the last verdict, criteria or passed flag when a key repeats. */
function parseResult(source: string): unknown {
  const result: unknown = JSON.parse(source)
  const scopes: Set<string>[] = []
  // The syntax is already validated. Skip string values as a whole, including escaped quotes.
  for (const [token, key] of source.matchAll(/[{}]|("(?:[^"\\]|\\.)*")\s*:?/gu)) {
    if (token === '{') scopes.push(new Set())
    else if (token === '}') scopes.pop()
    else if (token.endsWith(':')) {
      const name: string = JSON.parse(key!)
      const scope = scopes.at(-1)!
      if (scope.has(name)) throw new Error('评审 JSON 包含重复字段')
      scope.add(name)
    }
  }
  return result
}

/** Accept an unambiguous final JSON result, keeping schema/commit validation at the caller. */
export function reviewJson(reply: string): unknown {
  const text = reply.trim()
  try { return parseResult(text) } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    // Native agents may introduce a fenced result with prose.
  }
  const lines = text.split(/\r?\n/u)
  const fences = lines.flatMap((line, index) => line.trim().startsWith('```') ? [index] : [])
  const [start, end] = fences
  if (fences.length !== 2 || start === undefined || end !== lines.length - 1
    || !/^```(?:json)?$/u.test(lines[start]!.trim()) || lines[end]!.trim() !== '```'
    || /[{}]/u.test(lines.slice(0, start).join('\n'))) throw new Error('评审未返回单个明确的 JSON 结论')
  return parseResult(lines.slice(start + 1, end).join('\n'))
}
