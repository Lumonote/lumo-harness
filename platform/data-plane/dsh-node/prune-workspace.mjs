import { globSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'

if (JSON.parse(readFileSync('package.json', 'utf8')).name !== '@deepseek-ai/dsh-root') {
  throw new Error('Run workspace cleanup from the DeepSeek Harness root')
}

// A directory without a manifest may group real packages (e.g. vendor/im).
// Match upstream scripts/clean.ts: only empty or generated-only orphans are safe.
const generated = new Set(['lib', 'node_modules', '.typecheck'])
// Visit nested packages first so removing an empty parent can't invalidate a child.
for (const pattern of ['vendor/im/*', 'vendor/*', 'packages/*/*', 'apps/*']) {
  for (const entry of globSync(pattern, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const dir = join(entry.parentPath, entry.name)
    if (realpathSync(dir) !== resolve(dir)) continue
    const files = readdirSync(dir)
    if (!files.every(name => generated.has(name) || name.endsWith('.tsbuildinfo'))) continue
    console.log('Removing stale workspace directory:', dir)
    rmSync(dir, { recursive: true })
  }
}
