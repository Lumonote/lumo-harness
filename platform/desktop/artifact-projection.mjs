import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { assertPristineProductSource } from '../dsh-overrides/assert-pristine.mjs'

function assertSeparateStage(source, stage) {
  const nested = (parent, child) => {
    const path = relative(realpathSync(parent), realpathSync(child))
    return !isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`)
  }
  if (nested(source, stage) || nested(stage, source)) {
    throw new Error('Preview stage must be outside the upstream checkout')
  }
  assertPristineProductSource(source)
}

/** Dependencies resolve to the checkout. Project generated outputs only. */
export function projectPreviewLibraries(source, stage) {
  assertSeparateStage(source, stage)
  const manifests = execFileSync('git', ['-C', source, 'ls-files', '-z', '**/package.json', 'package.json'], { encoding: 'utf8' })
  for (const manifest of manifests.split('\0').filter(Boolean)) {
    const lib = resolve(stage, dirname(manifest), 'lib')
    if (!existsSync(lib)) continue
    const destination = resolve(source, dirname(manifest), 'lib')
    // A future package must not turn an artifact copy into a tracked source edit.
    const tracked = execFileSync('git', ['-C', source, 'ls-files', '--', `${dirname(manifest)}/lib`], { encoding: 'utf8' })
    if (tracked.trim()) throw new Error(`Preview cannot replace tracked library: ${destination}`)
    rmSync(destination, { recursive: true, force: true })
    cpSync(lib, destination, { recursive: true, dereference: true })
  }
  assertPristineProductSource(source)
}

/** The native Web runtime resolves its frontend package through workspace links. */
export function projectPreviewFrontend(source, stage) {
  assertSeparateStage(source, stage)
  const directory = 'apps/web/dist'
  if (!existsSync(resolve(stage, directory, 'index.html'))) throw new Error('Preview frontend index is missing')
  const tracked = execFileSync('git', ['-C', source, 'ls-files', '--', directory], { encoding: 'utf8' })
  if (tracked.trim()) throw new Error('Preview cannot replace a tracked frontend dist')
  rmSync(resolve(source, directory), { recursive: true, force: true })
  cpSync(resolve(stage, directory), resolve(source, directory), { recursive: true, dereference: true })
  assertPristineProductSource(source)
}
