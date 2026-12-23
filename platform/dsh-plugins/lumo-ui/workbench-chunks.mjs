import { createHash } from 'node:crypto'
import { readdir, unlink } from 'node:fs/promises'
import { resolve } from 'node:path'
import { WORKBENCH_ENTRY_LIMIT, checkWorkbenchModule } from './workbench-budgets.mjs'
import { WORKBENCH_ASSET_PREFIX } from './src/workbench-assets.ts'

// The desktop host calls a synchronous CommonJS factory. A single Rolldown
// graph owns all modules, including React and stateful navigation bridges.
// Keep the synchronous closure resident. Each lazy UI entry is a native ESM
// file of factories, with all its private dependencies (including codecs).
const ENTRY = 'client.js'
export { WORKBENCH_ENTRY_LIMIT }

function clientRuntime(requireHost, factories, urls) {
  const cache = new Map()
  function load(specifier) {
    if (!specifier.startsWith('./')) return requireHost(specifier)
    const id = specifier.slice(2)
    if (cache.has(id)) return cache.get(id).exports
    if (!Object.hasOwn(factories, id)) {
      // Rolldown lowers import() of an internal ESM entry to
      // Promise.resolve().then(() => require(...)). Native import() shares
      // in-flight downloads and the synchronous cache shares initialization.
      if (!Object.hasOwn(urls, id)) throw Error('Unknown workbench module: ' + id)
      return import(new URL(urls[id], window.location.origin).href).then(chunk => {
        if (typeof chunk.default?.[id] !== 'function') throw Error('Invalid workbench module: ' + id)
        Object.assign(factories, chunk.default)
        return load(specifier)
      })
    }
    const module = { exports: {} }
    cache.set(id, module)
    try {
      factories[id](module, module.exports, load)
      return module.exports
    } catch (error) {
      cache.delete(id)
      throw error
    }
  }
  return load('./client.js')
}

function groupChunks(chunks) {
  const boundaries = new Set(chunks.filter(chunk => chunk.isDynamicEntry &&
    chunk.facadeModuleId?.replaceAll('\\', '/').includes('/src/client/')).map(chunk => chunk.fileName))
  const byFile = new Map(chunks.map(chunk => [chunk.fileName, chunk]))
  const owners = new Map()
  const groups = new Map([ENTRY, ...boundaries].map(id => [id, []]))
  for (const entry of groups.keys()) {
    const pending = [entry], seen = new Set()
    while (pending.length) {
      const name = pending.pop()
      const chunk = byFile.get(name)
      if (!chunk || seen.has(name)) continue
      seen.add(name)
      owners.set(name, owners.has(name) ? ENTRY : entry)
      pending.push(...chunk.imports, ...chunk.dynamicImports.filter(id => !boundaries.has(id)))
    }
  }
  for (const chunk of chunks) {
    const owner = owners.get(chunk.fileName)
    if (!owner) throw Error('Unreachable workbench module: ' + chunk.fileName)
    groups.get(owner).push(chunk)
  }
  return groups
}

// Grouped sourcemaps use standard indexed sections, one per unchanged
// Rolldown chunk. The source code itself is never parsed with regex or eval.
function assemble(prefix, chunks, suffix, nested) {
  const sections = []
  let code = prefix + '{\n', line = code.split('\n').length - 1
  for (const chunk of chunks) {
    code += JSON.stringify(chunk.fileName) + ':function(module,exports,require){\n'
    line++
    if (chunk.map) {
      const map = JSON.parse(chunk.map.toString())
      if (nested) map.sourceRoot = '../'
      sections.push({ offset: { line, column: 0 }, map })
    }
    const body = chunk.code.replace(/\n?\/\/# sourceMappingURL=[^\n]*\n?$/u, '') + '\n},\n'
    code += body
    line += body.split('\n').length - 1
  }
  return { code: code + '}' + suffix, map: JSON.stringify({ version: 3, sections }) }
}

export function workbenchChunks(id) {
  return {
    name: 'lumo-workbench-chunks',
    generateBundle(options, bundle) {
      if (options.format !== 'cjs') return
      const chunks = Object.values(bundle).filter(item => item.type === 'chunk')
      const groups = groupChunks(chunks)
      const urls = {}
      const emit = (fileName, source) => this.emitFile({ type: 'asset', fileName, source })
      for (const [entry, group] of groups) {
        if (entry === ENTRY || !group.length) continue
        const result = assemble('export default ', group, ';\n', true)
        const digest = createHash('sha256').update(result.code).digest('hex').slice(0, 24)
        const name = group.find(item => item.fileName === entry).name
        if (!/^[a-z0-9-]{1,90}$/u.test(name)) throw Error('Invalid UI entry name: ' + name)
        checkWorkbenchModule(name, Buffer.byteLength(result.code))
        const file = name + '-' + digest + '.mjs'
        urls[entry] = WORKBENCH_ASSET_PREFIX + file
        emit('ui-assets/' + file, result.code)
        if (options.sourcemap) emit('ui-assets/' + file + '.map', result.map)
      }
      const resident = groups.get(ENTRY)
      for (const chunk of resident) {
        if (chunk.moduleIds.some(path => /\/(?:@docx-editor\.dev|exceljs)\//u.test(path.replaceAll('\\', '/')))) {
          throw Error('Document engine imported during workbench startup')
        }
      }
      const main = assemble(
        'window.__ModuleLoader__.load({id:' + JSON.stringify(id) + ',factory:require=>(' + clientRuntime.toString() + ')(require,',
        resident, ',' + JSON.stringify(urls) + ')});\n', false,
      )
      const bytes = Buffer.byteLength(main.code)
      if (bytes > WORKBENCH_ENTRY_LIMIT) throw Error('Workbench entry exceeds ' + WORKBENCH_ENTRY_LIMIT + ' bytes: ' + bytes)
      for (const chunk of chunks) {
        if (chunk.fileName !== ENTRY) delete bundle[chunk.fileName]
        delete bundle[chunk.fileName + '.map']
      }
      bundle[ENTRY].code = main.code
      bundle[ENTRY].map = null
      if (options.sourcemap) emit(ENTRY + '.map', main.map)
      emit('ui-assets/manifest.json', JSON.stringify({ bytes, files: Object.values(urls).map(url => url.slice(WORKBENCH_ASSET_PREFIX.length)) }))
    },
    async writeBundle(options, bundle) {
      // Desktop staging copies lib recursively. Retire obsolete hashed output
      // only after a successful write, never clean the neighboring host/types.
      if (!options.dir || !bundle['ui-assets/manifest.json']) return
      const directory = resolve(options.dir, 'ui-assets')
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (entry.isFile() && /^[a-z0-9-]{1,90}-[0-9a-f]{24}\.mjs(?:\.map)?$/u.test(entry.name)
            && !bundle['ui-assets/' + entry.name]) await unlink(resolve(directory, entry.name))
      }
    },
  }
}
