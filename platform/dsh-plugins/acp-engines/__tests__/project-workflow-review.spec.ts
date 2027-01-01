import { describe, expect, it } from 'vitest'
import { reviewJson } from '../src/project-workflow-review.ts'

const result = { verdict: 'approved', summary: 'Actual files checked', findings: [] }
const json = JSON.stringify(result)
const fence = `\`\`\`json\n${json}\n\`\`\``

describe('native review reply framing', () => {
  it('keeps repeated fields in separate rows and ignores JSON-like evidence text', () => {
    const evidence = 'Checked {"passed": false, "passed": true} with a } and an escaped quote "'
    const review = { ...result, criteria: [{ passed: true, evidence }, { passed: false, evidence }] }
    expect(reviewJson(JSON.stringify(review))).toEqual(review)
  })

  it.each([
    '{"verdict":"changes_requested","verdict":"approved"}',
    '{"criteria":[],"crite\\u0072ia":[{}]}',
    '{"criteria":[{"passed":false, "passed" : true}]}',
    '{"criteria":[{"checkIds":["a"],"checkIds":["b"]}]}',
  ])('rejects contradictory raw or fenced evidence with duplicate keys %s', source => {
    expect(() => reviewJson(source)).toThrow('重复字段')
    expect(() => reviewJson(fence.replace(json, source))).toThrow('重复字段')
  })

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
