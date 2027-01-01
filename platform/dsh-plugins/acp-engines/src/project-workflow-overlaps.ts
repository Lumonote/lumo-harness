import type { ProjectTask } from './project-workflow-model.ts'

/** Shared paths are review hints. Only Git's unmerged index entries establish conflicts. */
export function taskOverlaps(tasks: ProjectTask[]): Array<{ repositoryId: string; file: string; taskIds: string[] }> {
  const repositories = new Map<string, Map<string, Set<string>>>()
  for (const task of tasks) {
    if (!task.changes) continue
    const repositoryId = task.repositoryId ?? 'main'
    const paths = repositories.get(repositoryId) ?? new Map<string, Set<string>>()
    repositories.set(repositoryId, paths)
    for (const file of task.changes.files) {
      const ids = paths.get(file) ?? new Set<string>()
      ids.add(task.id)
      paths.set(file, ids)
    }
  }
  const overlaps = []
  for (const [repositoryId, paths] of repositories) {
    for (const [file, ids] of paths) {
      if (ids.size > 1) overlaps.push({ repositoryId, file, taskIds: [...ids] })
    }
  }
  return overlaps
}
