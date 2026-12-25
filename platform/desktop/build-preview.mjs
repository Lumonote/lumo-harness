import { spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { acquireBuildLock } from './build-lock.mjs'
import { buildUpstreamArtifacts } from './build-upstream.mjs'
import { resolveWorkspaceNodeTool } from './node-tools.mjs'
export { projectPreviewFrontend, projectPreviewLibraries } from './artifact-projection.mjs'

const script = fileURLToPath(import.meta.url)

/** Preview and release consume the same cached official upstream build. */
export function buildPreview(platformRoot) {
  const source = resolve(platformRoot, '../deepseek-harness')
  const stage = resolve(platformRoot, '.build/deepseek-harness')
  const release = acquireBuildLock(resolve(platformRoot, '.build/desktop-runtime.lock'))
  try {
    buildUpstreamArtifacts(source, stage)
    for (const name of ['knowledge-vault', 'lumo-ui']) {
      const cwd = resolve(platformRoot, 'dsh-plugins', name)
      const result = spawnSync(process.execPath, [
        resolveWorkspaceNodeTool(cwd, source, 'tsdown'), '--config', 'tsdown.config.ts',
      ], { cwd, stdio: 'inherit' })
      if (result.error) throw result.error
      if (result.status !== 0) throw new Error(`Lumo ${name} build failed: ${result.status ?? result.signal}`)
    }
    return stage
  } finally { release() }
}

if (process.argv[1] && resolve(process.argv[1]) === script) {
  buildPreview(resolve(dirname(script), '..'))
}
