import { realpath } from 'node:fs/promises'
import { isAbsolute, relative, sep } from 'node:path'
import type { ProjectWorkspaceBinding, RemoteProjectReference } from '../../../shared/seam-contracts/subagent-host.ts'
import { parseProjectWorkspaceBindings, projectReference } from '../../../shared/seam-contracts/subagent-host.ts'
import { RemoteSubagentError } from './error.ts'

export { parseProjectWorkspaceBindings }
export type { ProjectWorkspaceBinding }

/** Local paths select an explicit binding; only its stable identity is sent. */
export async function describeProjectWorkspace(realm: string, cwd: string | undefined,
  configured: readonly ProjectWorkspaceBinding[]): Promise<RemoteProjectReference | undefined> {
  if (cwd === undefined) return undefined
  const directory = await realpath(cwd)
  const matches: { root: string; binding: ProjectWorkspaceBinding }[] = []
  for (const binding of configured) {
    if (binding.realm !== realm) continue
    const root = await realpath(binding.workspaceRoot)
    const suffix = relative(root, directory)
    if (!isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith(`..${sep}`)) matches.push({ root, binding })
  }
  matches.sort((a, b) => b.root.length - a.root.length)
  if (!matches.length || (matches[1] && matches[0]!.root === matches[1].root)) {
    throw new RemoteSubagentError('Bind this local project to an authorized server project and Git revision before remote execution', 'REMOTE_PROJECT_BINDING_REQUIRED')
  }
  return projectReference(matches[0]!.binding)
}
