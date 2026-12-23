import { closeSync, openSync, readSync } from 'node:fs'
import { resolve } from 'node:path'
import { execFileSync } from 'node:child_process'

export const desktopTargets = ['darwin-arm64', 'darwin-x64', 'win-x64', 'linux-x64']

export function resolveRuntimeTarget(args, fallback) {
  const flags = args.filter(arg => arg === '--target' || arg.startsWith('--target='))
  if (flags.length > 1) throw Error('只能指定一个 --target')
  if (!flags.length) return runtimeTarget(fallback)
  const requested = flags[0] === '--target'
    ? args[args.indexOf('--target') + 1] : flags[0].slice('--target='.length)
  if (!requested || requested.startsWith('--')) throw Error('--target 需要参数')
  return runtimeTarget(requested)
}

export function runtimeTarget(requested, host = process.platform, cpu = process.arch,
  glibc = host === 'linux' && process.report.getReport().header.glibcVersionRuntime) {
  const target = requested ?? (host === 'win32' ? 'win-x64' : host + '-' + cpu)
  if (!desktopTargets.includes(target)) throw Error(`不支持的桌面构建目标 ${target}（可用 ${desktopTargets.join(', ')}）`)
  const [os, arch] = target.split('-')
  const platform = os === 'win' ? 'win32' : os
  if (platform !== host) throw Error(`${target} 必须在 ${platform} 上构建（当前宿主 ${host}）`)
  if (platform === 'linux') {
    if (cpu !== arch || !glibc) throw Error('Linux 桌面构建需要原生 x86_64 glibc 宿主')
    return { platform, arch, libc: 'glibc' }
  }
  return { platform, arch }
}

// Reject foreign binaries before any dependency or execution probe.
export function assertLinuxX64(binary, label) {
  const fd = openSync(binary, 'r')
  const header = Buffer.alloc(64)
  try {
    if (readSync(fd, header, 0, header.length, 0) !== header.length
        || header.readUInt32BE(0) !== 0x7f454c46 || header[4] !== 2 || header[5] !== 1
        || ![2, 3].includes(header.readUInt16LE(16)) || header.readUInt16LE(18) !== 62) {
      throw Error(`${label} 必须是 Linux ELF64 x86_64 可执行文件或动态库，收到 ${binary}`)
    }
  } finally { closeSync(fd) }
}

export function checkLinuxLinks(binary, root, inspect = execFileSync) {
  assertLinuxX64(binary, '桌面运行时')
  const dependencies = inspect('ldd', [binary], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } })
  for (const line of dependencies.split('\n')) {
    const path = line.trim().split('=>').at(-1).trim().replace(/\s+\(0x[\da-f]+\)$/iu, '')
    const dependency = path.startsWith('/') ? resolve(path) : undefined
    if (path === 'not found' || (dependency && !/^\/(?:usr\/)?lib(?:64)?\//u.test(dependency) && !dependency.startsWith(root + '/'))) {
      throw Error(`${binary} 动态依赖缺失或不可重定位 ${line.trim()}`)
    }
  }
  return true
}
