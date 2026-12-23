import { execFile } from 'node:child_process'
import { accessSync, constants, existsSync, readFileSync, realpathSync, statfsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { pinnedUpstream } from './resolve-upstream-ref.mjs'
import { cacheInventory, cleanCache } from './doctor-cache.mjs'
import { localChecks } from './doctor-services.mjs'

const platform = fileURLToPath(new URL('../', import.meta.url))
const run = promisify(execFile)
const usage = [
  'pnpm run doctor [--strict] [--json]',
  'pnpm run doctor --cache [--json]',
  'pnpm run doctor --clean <vite|tsbuildinfo|rust-incremental> [--confirm <预览指纹>] [--json]',
  '默认只检查。--strict 将警告视为失败。--clean 仅预览，传入相同缓存的预览指纹才执行。',
].join('\n')

export function parseOptions(args) {
  const { values, tokens } = parseArgs({ args, tokens: true, options: {
    help: { type: 'boolean', short: 'h' }, strict: { type: 'boolean' }, json: { type: 'boolean' },
    cache: { type: 'boolean' }, clean: { type: 'string' }, confirm: { type: 'string' },
  } })
  if (new Set(tokens.map(t => t.name)).size !== tokens.length
    || (values.cache && values.clean) || (values.strict && (values.cache || values.clean))
    || values.clean === '' || ('confirm' in values && (!values.clean || !/^[a-f0-9]{20}$/.test(values.confirm)))) {
    throw Error(usage)
  }
  return values
}

// Avoid interactive prompts, package manager downloads and Git index refreshes.
async function command(cwd, binary, ...args) {
  try {
    const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', COREPACK_ENABLE_NETWORK: '0', RUSTUP_AUTO_INSTALL: '0', CARGO_NET_OFFLINE: 'true',
      npm_config_offline: 'true', PNPM_CONFIG_OFFLINE: 'true', NO_UPDATE_NOTIFIER: '1' }
    const windowsPnpm = binary === 'pnpm' && process.platform === 'win32'
    const { stdout } = await run(windowsPnpm ? 'cmd.exe' : binary, windowsPnpm ? ['/d', '/c', 'pnpm --version'] : args,
      { env, cwd, timeout: 6000, windowsHide: true })
    return stdout.trim()
  } catch { return null }
}

const check = (id, ok, detail, optional = false) => ({ id, status: ok ? 'pass' : optional ? 'warn' : 'fail', detail })
const version = output => output?.match(/\b\d+\.\d+\.\d+(?:-[\w.-]+)?\b/)?.[0]

async function workspaceChecks(id, path, satisfies, execute) {
  let manifest
  try { manifest = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8')) }
  catch { return [check(id + '.workspace', false, '工作区缺失或 package.json 不可读')] }
  const engine = manifest.engines?.node
  const expected = manifest.packageManager?.split('+')[0]
  const active = version(await execute(path, 'pnpm', '--version'))
  let installed
  try {
    const metadata = readFileSync(join(path, 'node_modules/.modules.yaml'), 'utf8')
    installed = metadata.match(/^\s*"?packageManager"?\s*:\s*['"]?(pnpm@[\d.]+)/m)?.[1]
  } catch { /* Missing installation is reported below. */ }
  const incorrect = []
  const roots = id === 'platform' ? [path, join(path, 'dsh-plugins/lumo-ui')] : [path]
  for (const root of roots) {
    try {
      const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
      for (const [name, spec] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) {
        const location = join(root, 'node_modules', name)
        try {
          const dep = JSON.parse(readFileSync(join(location, 'package.json'), 'utf8'))
          if (spec.startsWith('link:')) {
            if (realpathSync(location) !== realpathSync(resolve(root, spec.slice(5)))) incorrect.push(name)
          } else if (satisfies && !spec.includes(':') && !satisfies(dep.version, spec)) {
            incorrect.push(name)
          }
        } catch { incorrect.push(name) }
      }
    } catch { incorrect.push('workspace') }
  }
  return [
    check(id + '.node', engine && satisfies?.(process.versions.node, engine),
      'Node ' + process.versions.node + '，要求 ' + engine + (satisfies ? '' : '，缺少上游 semver，无法校验')),
    check(id + '.pnpm', active && expected === 'pnpm@' + active && installed === expected,
      '当前 ' + (active ?? '离线不可用，请预装所需版本') + '，安装记录 ' + (installed ?? '缺失') + '，要求 ' + expected),
    check(id + '.dependencies', !incorrect.length, incorrect.length
      ? '依赖缺失、版本或链接错误 ' + incorrect.length + ' 项（' + incorrect.slice(0, 6).join('、') + '），请在对应工作区运行 pnpm install --frozen-lockfile'
      : '直接依赖及工作区链接可读'),
  ]
}

async function upstreamCheck(root, path, execute) {
  try {
    const pin = pinnedUpstream(readFileSync(join(root, 'dsh-pin.json'), 'utf8'))
    if (!existsSync(join(path, '.git'))) return check('upstream.pin', false, '缺少独立的 deepseek-harness 检出，要求 ' + pin.sha)
    const [head, dirty] = await Promise.all([
      execute(path, 'git', 'rev-parse', 'HEAD'),
      execute(path, 'git', 'status', '--porcelain', '--untracked-files=no'),
    ])
    return check('upstream.pin', head === pin.sha && dirty === '',
      '要求 ' + pin.sha + '，实际 ' + (/^[0-9a-f]{40}$/.test(head) ? head : '无法读取') +
      (dirty === '' ? '' : dirty === null ? '，无法检查文件状态' : '，有受控文件改动'))
  } catch { return check('upstream.pin', false, 'dsh-pin.json 缺失或格式错误') }
}

export function diskCheck(available) {
  const gib = available / 1024 ** 3
  return check('disk', gib >= 10, '工作区可用 ' + gib.toFixed(2) + ' GiB' + (gib < 10 ? '，建议先运行 pnpm run doctor --cache 评估空间' : ''), true)
}

async function browserCheck(root, env) {
  try {
    const req = createRequire(join(root, 'package.json'))
    const path = env.LUMO_PLAYWRIGHT_MODULE ? resolve(env.LUMO_PLAYWRIGHT_MODULE) : req.resolve('playwright')
    const { chromium } = await import(pathToFileURL(path).href)
    accessSync(env.LUMO_CHROMIUM_EXECUTABLE || chromium.executablePath(), constants.X_OK)
    return check('browser', true, 'Playwright 与 Chromium 可执行文件可用')
  } catch { return check('browser', false, '请检查 LUMO_PLAYWRIGHT_MODULE 与 Chromium 安装', true) }
}

async function toolChecks(root, execute) {
  const native = {
    darwin: ['xcrun', '--find', 'clang'],
    linux: ['pkg-config', '--exists', 'webkit2gtk-4.1', 'gtk+-3.0'],
    win32: ['where.exe', 'cl.exe'],
  }[process.platform]
  const tools = [
    ['docker', 'version', '--format', '{{.Server.Version}}'],
    ['rustc', '--version'], ['cargo', '--version'], ['cargo', 'tauri', '--version'],
    ...(native ? [native] : []),
  ]
  return Promise.all(tools.map(async ([binary, ...args]) => {
    const output = await execute(root, binary, ...args)
    const id = args[0] === 'tauri' ? 'tauri' : binary
    const actual = version(output)
    const ok = output !== null && (id !== 'tauri' || actual?.startsWith('2.'))
    return check(id, ok, ok ? actual ?? '可用' : id === 'docker' ? 'Docker daemon 不可用'
      : '请检查桌面构建依赖 ' + (id === 'tauri' ? 'cargo-tauri 2.x' : [binary, ...args].join(' ')), true)
  }))
}

export async function diagnose({ root = platform, strict = false, env = process.env, execute = command, services = localChecks } = {}) {
  const upstream = resolve(root, '../deepseek-harness')
  let satisfies
  try { satisfies = createRequire(join(upstream, 'package.json'))('semver').satisfies } catch { /* Reported per workspace. */ }
  let disk
  try {
    const { bavail, bsize } = statfsSync(root)
    disk = diskCheck(bavail * bsize)
  } catch { disk = check('disk', false, '无法读取磁盘剩余容量', true) }
  const checks = (await Promise.all([
    upstreamCheck(root, upstream, execute),
    workspaceChecks('platform', root, satisfies, execute),
    workspaceChecks('upstream', upstream, satisfies, execute),
    disk, services(env), browserCheck(root, env), toolChecks(root, execute),
  ])).flat()
  const ok = checks.every(item => item.status === 'pass' || (!strict && item.status === 'warn'))
  return { schema: 'lumo-doctor/v1', strict, ok, checks }
}

const size = item => item.path + '  ' + item.files + ' 个文件，' + (item.bytes / 1024 ** 2).toFixed(2) + ' MiB'

async function main(args) {
  const options = parseOptions(args)
  if (options.help) return console.log(usage)
  if (options.cache) {
    const inventory = cacheInventory(platform)
    if (options.json) return console.log(JSON.stringify(inventory))
    for (const item of inventory) console.log(item.id, item.error ?? size(item), item.deletable ? '可预览清理' : '仅统计', item.skipped ? '跳过 ' + item.skipped + ' 项' : '')
  } else if (options.clean) {
    const result = cleanCache(platform, options.clean, options.confirm)
    if (options.json) return console.log(JSON.stringify(result))
    console.log({ preview: '仅预览', absent: '缓存不存在', cleaned: '已清理' }[result.action], size(result))
    if (result.token) console.log('确认后执行 pnpm run doctor --clean ' + result.id + ' --confirm ' + result.token)
  } else {
    const report = await diagnose({ strict: options.strict })
    if (!report.ok) process.exitCode = 1
    if (options.json) return console.log(JSON.stringify(report))
    for (const item of report.checks) console.log('[' + item.status + ']', item.id, item.detail)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.code ? '诊断未完成，请检查参数、缓存访问权限及工具依赖。使用 --help 查看说明。' : error.message)
    process.exitCode = 2
  })
}
