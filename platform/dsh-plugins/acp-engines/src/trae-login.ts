import { execFile } from 'node:child_process'
import { statSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { engineEnv, type ResolvedEngine } from './registry.ts'

// Only compare profile activity. The official CLI alone reads the desktop login.
function profiles(home: string): string[] {
  const modified = (file: string) => {
    try { return statSync(file).mtimeMs } catch { return 0 }
  }
  return ['Trae CN', 'Trae'].map(name => {
    const path = join(home, 'Library', 'Application Support', name)
    const storage = join(path, 'User', 'globalStorage')
    const activity = Math.max(modified(join(path, 'logs')), modified(join(storage, 'state.vscdb')), modified(join(storage, 'storage.json')))
    return { path, activity: activity || modified(path) }
  }).filter(item => item.activity > 0).sort((a, b) => b.activity - a.activity).map(item => item.path)
}

type Result = 'ok' | 'signed-out' | 'missing-profile' | 'unknown'

function run(bin: string, args: string[], env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<Result> {
  return new Promise(resolve => {
    const child = execFile(bin, args, {
      env, cwd: env.HOME, timeout: 6000, maxBuffer: 64 * 1024, signal, encoding: 'utf8',
    }, (error, stdout, stderr) => {
      // Never forward status output, account data or command errors to the client.
      if (!error) return resolve('ok')
      if (error.code !== 1 || error.killed) return resolve('unknown')
      const message = stdout + '\n' + stderr
      if (/没有本地\s*TRAE\s*登录|no local TRAE login|not logged in/iu.test(message)) return resolve('signed-out')
      if (/App login source could not be read|未找到.*(?:应用|App).*登录/iu.test(message)) return resolve('missing-profile')
      resolve('unknown')
    })
    child.stdin?.end()
  })
}

export type TraeLogin = (engine: ResolvedEngine, signal?: AbortSignal) => Promise<void>

/** A local desktop may bootstrap TRAE when connecting, never on inventory refresh or on a shared host. */
export function createTraeLogin(env: NodeJS.ProcessEnv, platform = process.platform): TraeLogin | undefined {
  const home = env.HOME
  if (platform !== 'darwin' || env.LUMO_DEPLOYMENT_MODE !== 'local' || !env.LUMO_DESKTOP_HANDOFF_FILE || !home || !isAbsolute(home)) return
  // Serialize status + login together. Concurrent group members must not race to change the account.
  let pending = Promise.resolve()
  return (engine, signal) => {
    pending = pending.then(async () => {
      if (signal?.aborted || engine.definition.id !== 'trae' || engine.args.length !== 1 || engine.args[0] !== '--acp') return
      const paths = profiles(home)
      if (!paths.length) return
      const childEnv = engineEnv(engine.definition, env, dirname(engine.bin))
      if (await run(engine.bin, ['login', 'status'], childEnv, signal) !== 'signed-out') return
      for (const path of paths) {
        if (signal?.aborted) return
        const result = await run(engine.bin, ['login', '--from-app', '--app-data-dir', path], childEnv, signal)
        if (result !== 'missing-profile') return
      }
    }).catch(() => { /* Unsupported CLIs can still authenticate via ACP. */ })
    return pending
  }
}
