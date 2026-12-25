// Measure the executable JavaScript before transfer compression. Desktop loads
// these files locally, so gzip alone would hide parse and memory regressions.
export const WORKBENCH_ENTRY_LIMIT = 4_000_000
const moduleLimits = new Map([
  ['library-word-editor', 8_000_000],
  ['library-sheet-editor', 1_100_000],
  // xterm 6 ESM, its stylesheet and the resize adapter, loaded on first use.
  ['inline-terminal-screen', 370_000],
  ['knowledge-surface', 300_000],
])

export function checkWorkbenchModule(name, bytes) {
  const limit = moduleLimits.get(name) ?? 350_000
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > limit) {
    throw Error(`UI module ${name} has ${bytes} bytes, expected 1–${limit}`)
  }
}
