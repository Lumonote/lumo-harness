import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import SkillRegistry from '@deepseek-ai/dsh-skill'

const [root, work, barriers, actor] = process.argv.slice(2)
const originalExists = fs.existsSync
let held = false
// Hold a real backup existence read to exercise two processes recovering the
// same persisted journal. The return value is never forged.
fs.existsSync = path => {
  const exists = originalExists(path)
  if (!held && path === join(work, 'backup') && exists) {
    held = true
    fs.writeFileSync(join(barriers, `ready-${actor}`), 'ready')
    const deadline = Date.now() + 20_000
    while (!originalExists(join(barriers, `go-${actor}`))) {
      if (Date.now() > deadline) throw new Error('recovery barrier timed out')
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)
    }
  }
  return exists
}
syncBuiltinESMExports()
const { registerSkillHubRuntime } = await import('../../src/skillhub-runtime.ts')
const context = new Context()
try {
  await context.plugin(SkillRegistry)
  registerSkillHubRuntime(context, root)
  await context.skills.snapshot()
  process.stdout.write('finished\n')
} finally { await context.fiber.dispose() }
