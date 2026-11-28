import { realpath } from 'node:fs/promises'
import type { ProjectWorkspaceBinding, RemoteProjectReference } from '../../../shared/seam-contracts/subagent-host.ts'
import { assertRemoteProjectReference, parseProjectWorkspaceBindings, projectReference } from '../../../shared/seam-contracts/subagent-host.ts'
import { forbidden } from '../../../shared/seam-contracts/errors.ts'
import { openApprovedRepository } from './controlled-repository.ts'

export { parseProjectWorkspaceBindings }
export type { ProjectWorkspaceBinding }

/** Resolve only an operator-installed binding. A caller never supplies a host path. */
export async function resolveProjectWorkspace(realm: string, project: RemoteProjectReference | undefined,
  bindings: readonly ProjectWorkspaceBinding[], signal: AbortSignal = new AbortController().signal): Promise<string | undefined> {
  if (!project) return undefined
  assertRemoteProjectReference(project)
  const matches = bindings.filter(binding => binding.realm === realm && binding.projectId === project.projectId
    && binding.repository === project.repository && binding.revision === project.revision)
  if (matches.length !== 1) throw forbidden('remote project/repository revision is not authorized on this node')
  const binding = matches[0]!
  const { root, git } = await openApprovedRepository({ root: binding.workspaceRoot, baseCommit: binding.revision }, signal)
  const top = await realpath((await git(['rev-parse', '--show-toplevel'])).toString('utf8').trim())
  if (top !== root) throw forbidden('project workspace binding must name the repository root')
  if ((await git(['rev-parse', '--verify', 'HEAD'])).toString('ascii').trim() !== project.revision) {
    throw forbidden('remote workspace HEAD differs from the authorized project revision')
  }
  // This is a live development checkout: dirty work is retained, never reset or
  // silently copied. The pinned HEAD identifies its base, not uncommitted bytes.
  return root
}

export function validateProjectWorkspaceBindings(bindings: readonly ProjectWorkspaceBinding[]): ProjectWorkspaceBinding[] {
  return parseProjectWorkspaceBindings(bindings.map(binding => ({ ...projectReference(binding), realm: binding.realm, workspaceRoot: binding.workspaceRoot })))
}
