// Run in a separate process. Report measurements, never assert wall-clock
// budgets that depend on the runner's hardware or competing CI jobs.
import { deepStrictEqual, equal } from 'node:assert/strict'
import { mergeHistory, reduceTranscript, replayTranscript } from '../src/client/acp-session-state.ts'
import { diffHunks } from '../src/client/diff-hunks.ts'

const messages = Array.from({ length: 4000 }, (_, seq) => ({ seq, event: { type: 'message.chunk', role: 'user', text: 'message ' + seq } }))
const early = messages.slice(0, 2048), late = messages.slice(2000)
const tools = Array.from({ length: 1000 }, (_, id) => [
  { seq: id * 2, event: { type: 'tool.call', toolCallId: String(id), title: 'read file' } },
  { seq: id * 2 + 1, event: { type: 'tool.update', toolCallId: String(id), status: 'completed', output: 'done' } },
]).flat()
const text = prefix => Array.from({ length: 10000 }, (_, i) => prefix + i).join('\n')
const before = text('old'), after = text('new')
const reference = () => [...early, ...late].filter((row, i, rows) => rows.findIndex(other => other.seq === row.seq) === i)
  .reduce((items, row) => reduceTranscript(items, row.event), [])
const replay = () => replayTranscript(mergeHistory(early, late))
deepStrictEqual(replay(), reference())
deepStrictEqual(replayTranscript(tools), tools.reduce((items, row) => reduceTranscript(items, row.event), []))
equal(diffHunks(before, after)[0].lines.length, 20000)

function report(name, work) {
  const ms = []
  for (let i = 0; i < 11; i++) {
    const start = performance.now()
    work()
    ms.push(performance.now() - start)
  }
  ms.sort((a, b) => a - b)
  return { name, runs: ms.length, medianMs: +ms[5].toFixed(2), maxMs: +ms.at(-1).toFixed(2) }
}

const results = [
  report('4000 messages · repeated linear lookup + immutable reducer', reference),
  report('4000 messages · indexed merge + batch replay', replay),
  report('1000 tool calls + updates · batch replay', () => replayTranscript(tools)),
  report('20,000 changed lines · hunk construction', () => diffHunks(before, after)),
]
function heap() {
  global.gc()
  return process.memoryUsage().heapUsed
}
const retainedBytes = []
if (global.gc) {
  const baseline = heap()
  for (let batch = 0; batch < 5; batch++) {
    for (let i = 0; i < 20; i++) { replay(); replayTranscript(tools) }
    retainedBytes.push({ iterations: (batch + 1) * 20, delta: heap() - baseline })
  }
}
console.log(JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch, results, retainedBytes }, null, 2))
