import { statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

// These plugins are loaded by name from the Web preset, not static JS imports.
export const requiredWebEntryPoints = ['@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-web-app/startup']

export function assertWebRuntimeEntryPoints(runtimeRoot) {
  const require = createRequire(resolve(runtimeRoot, 'package.json'))
  for (const entry of requiredWebEntryPoints) {
    try {
      const file = statSync(require.resolve(entry))
      if (!file.isFile() || file.size === 0) throw Error('empty or invalid entry')
    } catch (cause) {
      throw new Error(`桌面 runtime 缺少必需 Web 入口：${entry}；请重新构建上游完整产物。`, { cause })
    }
  }
}
