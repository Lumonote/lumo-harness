import { readFile, realpath, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { pinnedUpstream } from '../resolve-upstream-ref.mjs'

export const primitiveId = '@deepseek-ai/dsh-client-ui-primitives'
const clientRoot = fileURLToPath(new URL('../../../deepseek-harness/packages/client/', import.meta.url))
const chunkFile = /^client\.[A-Za-z0-9][\w.-]*\.js$/u
const fontFile = /^vendor\/katex\/dist\/fonts\/KaTeX_[\w-]+(?:\.[\w-]+)?\.woff2$/u

async function resourcePath(root, file) {
  const path = join(root, file)
  if (await realpath(path) !== path || !(await stat(path)).isFile()) throw Error('资源必须是包内普通文件 ' + file)
  return path
}

async function resource(root, file, encoding) {
  return readFile(await resourcePath(root, file), encoding)
}

// rc.4 records publish synchronous deps only. Lazy requests and their preloads
// are explicit loader calls. Parse those calls, ignoring comments, data strings,
// unrelated async methods and stale outputs from other builds.
function lazyRequests(script, file, request) {
  const tree = ts.createSourceFile(file, script, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS)
  function dependency(node) {
    if (!node || !ts.isStringLiteralLike(node)) throw Error(file + ' 的异步分包路径必须是静态字符串')
    request(node.text)
  }
  function visit(node, loader) {
    if (node.name?.text === 'factory') {
      const factory = ts.isPropertyAssignment(node) ? node.initializer : node
      if (ts.isArrowFunction(factory) || ts.isFunctionExpression(factory) || ts.isMethodDeclaration(factory)) {
        loader = factory.parameters[0]?.name.text
      }
    }
    if (loader && ts.isCallExpression(node)) {
      const target = node.expression
      const key = ts.isPropertyAccessExpression(target) ? target.name : ts.isElementAccessExpression(target) ? target.argumentExpression : null
      if (key?.text === 'async' && target.expression.text === loader) {
        const [specifier, options] = node.arguments
        dependency(specifier)
        if (options) {
          if (!ts.isObjectLiteralExpression(options)) throw Error(file + ' 的分包选项无法静态解析')
          for (const prop of options.properties) {
            if (prop.name?.text !== 'deps') continue
            if (!ts.isPropertyAssignment(prop) || !ts.isArrayLiteralExpression(prop.initializer)) throw Error(file + ' 的分包依赖必须是数组')
            prop.initializer.elements.forEach(dependency)
          }
        }
      }
    }
    ts.forEachChild(node, child => visit(child, loader))
  }
  visit(tree)
}

async function clientPackage(root, name, read) {
  const id = '@deepseek-ai/dsh-client-' + name
  const directory = join(root, name)
  let version
  try {
    const pkg = JSON.parse(await resource(directory, 'package.json', 'utf8'))
    version = pkg.version
    if (pkg.name !== id) throw Error('package.json 包名不匹配')
    return await read({ id, directory, pkg })
  } catch (cause) {
    const pin = pinnedUpstream()
    throw Error(`隔离 UI 验收无法加载 ${id}@${version ?? '未知版本'}，${cause.message}。请检查 platform/dsh-pin.json（${pin.tag ?? pin.sha}）并重建客户端。`, { cause })
  }
}

// The bootstrap loader cannot load its own wrapped factory. build-client
// emits unwrapped JS siblings of the package's public declaration entries.
export async function fixtureBootstrapEntries(root = clientRoot) {
  const base = await realpath(root)
  const entries = []
  for (const [name, key] of [['modules', './client'], ['store', '.']]) {
    entries.push(await clientPackage(base, name, async ({ id, directory, pkg }) => {
      const types = pkg.exports?.[key]?.types
      if (typeof types !== 'string' || !/^\.\/lib\/(?:[\w-]+\/)*[\w-]+\.d\.ts$/u.test(types)) {
        throw Error('缺少兼容的公开类型入口 ' + key)
      }
      const script = await resourcePath(directory, types.slice(2, -5) + '.js')
      return [id + key.slice(1), script]
    }))
  }
  return entries
}

function nativeClient(root, name, assets) {
  return clientPackage(root, name, async ({ id, directory, pkg }) => {
    const prefix = 'plugins/' + id + '/'
    const client = pkg.exports?.['./client']
    const entryFile = typeof client === 'string' ? client : client?.default
    if (typeof entryFile !== 'string' || !/^\.\/lib\/[\w-]+(?:\.[\w-]+)*\.m?js$/u.test(entryFile)) {
      throw Error('package.json 缺少兼容的 ./client 浏览器入口')
    }
    const registered = new Set()
    const pending = new Set()
    function request(specifier) {
      if (typeof specifier !== 'string' || !specifier.startsWith('./') || !chunkFile.test(specifier.slice(2))) {
        throw Error('不支持的分包路径 ' + JSON.stringify(specifier))
      }
      pending.add(specifier.slice(2))
    }
    async function register(file, chunk) {
      const script = await resource(directory, file, 'utf8')
      const records = []
      // Read only the trusted build's registration data. Factories belong to the browser.
      runInNewContext(script, { window: { __ModuleLoader__: { load(record) { records.push(record) } } } }, { filename: file, timeout: 2000 })
      for (const record of records) {
        if (record.id !== id || typeof record.factory !== 'function' || registered.has(record.chunk)
            || (record.chunk !== undefined && (typeof record.chunk !== 'string' || !chunkFile.test(record.chunk)))) {
          throw Error(file + ' 包含不兼容或重复的模块注册 ' + record.id + ' ' + record.chunk)
        }
        registered.add(record.chunk)
        if (record.deps !== undefined && !Array.isArray(record.deps)) throw Error(file + ' 的模块依赖必须是数组')
        record.deps?.forEach(request)
      }
      const record = records.find(item => item.chunk === chunk)
      if (!record) throw Error(file + ' 未注册 ' + (chunk ?? '浏览器入口'))
      if (id === primitiveId) {
        lazyRequests(script, file, request)
        assets.set('/' + prefix + (chunk ?? 'client.js'), { type: 'text/javascript', body: script })
      }
      return record
    }
    const entry = await register(entryFile.slice(2))
    // Set iteration follows transitive deps, de-duplicates cycles and skips inline chunks.
    if (id === primitiveId) for (const file of pending) {
      if (!registered.has(file)) await register('lib/' + file, file)
    }
    const stylesheets = Object.entries(entry.meta?.()?.stylesheets ?? {})
    if (!stylesheets.length) throw Error('浏览器入口缺少样式 manifest')
    const fonts = new Set()
    const styles = stylesheets.map(([file, sheet]) => {
      if (typeof sheet?.text !== 'function') throw Error('缺少样式导出 ' + file)
      const css = sheet.text({ asset(reference) {
        const base = prefix + 'assets/'
        if (typeof reference !== 'string' || !reference.startsWith(base) || !fontFile.test(reference.slice(base.length))) {
          throw Error('未授权的样式资源 ' + JSON.stringify(reference))
        }
        fonts.add(reference.slice(prefix.length))
        return reference
      } })
      if (typeof css !== 'string' || /<\/style\b/iu.test(css)) throw Error('样式内容无效 ' + file)
      return css
    }).join('\n')
    if (!styles.trim()) throw Error('样式清单为空')
    for (const font of fonts) {
      const body = await resource(directory, 'lib/' + font)
      if (body.toString('latin1', 0, 4) !== 'wOF2') throw Error('无效的 WOFF2 文件 ' + font)
      assets.set('/' + prefix + font, { type: 'font/woff2', body })
    }
    return styles
  })
}

export async function fixtureHostResources(root = clientRoot) {
  const directory = await realpath(root)
  const assets = new Map()
  const theme = await nativeClient(directory, 'ui-theme', assets)
  const primitives = await nativeClient(directory, 'ui-primitives', assets)
  return { theme, primitives, assets }
}
