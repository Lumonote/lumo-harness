import { describe, expect, it } from 'vitest'
import { reviewJson } from '../src/project-workflow-review.ts'

const result = { verdict: 'approved', summary: 'Actual files checked', findings: [] }
const json = JSON.stringify(result)
const fence = `\`\`\`json\n${json}\n\`\`\``

describe('native review reply framing', () => {
  it.each([json, fence, `\`\`\`\n${json}\n\`\`\``, `\nFiles match.\r\n\r\n${fence.replaceAll('\n', '\r\n')}\n`, `\`left.txt\` and \`right.txt\` were inspected.\n\n${fence}`])('accepts one explicit final result: %s', reply => {
    expect(reviewJson(reply)).toEqual(result)
  })
  it.each([
    `{"verdict":"changes_requested"}\n${fence}`,
    `${fence}\n${fence}`,
    `${fence}\nCorrection: changes requested.`,
    fence.replace('```json', '```javascript'),
    fence.slice(0, -3),
    'Approved without JSON',
    '```json\n{broken}\n```',
  ])('rejects ambiguous, incomplete or unsupported results: %s', reply => {
    expect(() => reviewJson(reply)).toThrow()
  })
})
