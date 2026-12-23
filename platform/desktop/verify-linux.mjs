import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { assertLinuxX64, checkLinuxLinks, runtimeTarget } from './runtime-target.mjs'
import { assertWebRuntimeEntryPoints } from './runtime-entrypoints.mjs'
import { verifyWorkbenchClient } from './verify-workbench-client.mjs'

const config = JSON.parse(readFileSync(new URL('./tauri.conf.json', import.meta.url), 'utf8'))
const toolchain = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

export function checkRuntimeManifest(root) {
  const manifest = JSON.parse(readFileSync(join(root, 'runtime-manifest.json'), 'utf8'))
  assert.equal(manifest.target, 'linux-x64')
  assert.equal(manifest.version, config.version)
  assert.equal(manifest.node, 'v24.22.3')
  assert.equal(manifest.entrypoint, 'lumo-runtime.sh')
  assert.equal(manifest.python?.entrypoint, 'python/bin/python3')
  assert.equal(manifest.python?.version, '3.13')
  assert.match(manifest.workbenchClient?.sha256 ?? '', /^[a-f0-9]{64}$/u, 'desktop workbench missing')
  assert.ok(Number.isSafeInteger(manifest.packageCount) && manifest.packageCount > 0)
  return manifest
}

function checkPayload(root, env) {
  const manifest = checkRuntimeManifest(root)
  const binary = name => {
    const file = join(root, name)
    assert.equal(realpathSync(file), file, 'runtime file must not be redirected: ' + name)
    accessSync(file, constants.X_OK)
    return file
  }
  const node = binary('node')
  const python = binary('python/bin/python3')
  const cwd = env.HOME
  const run = (file, args) => execFileSync(file, args, { cwd, env, encoding: 'utf8', timeout: 60000 }).trim()
  binary('lumo-runtime.sh')
  assertLinuxX64(binary('bin/lumo-desktop-agent'), '设备代理')
  const addon = join(root, 'node_modules/@deepseek-ai/node-addon-system-linux-x64/bin/glibc/system.node')
  for (const file of [node, python, addon]) checkLinuxLinks(file, root)
  assert.equal(run(node, ['-v']), manifest.node)
  run(node, ['-e', `
    const { DatabaseSync } = require('node:sqlite')
    const db = new DatabaseSync(':memory:')
    if (db.prepare('select 1 as ok').get().ok !== 1) process.exit(1)
    db.close()
    require(process.argv[1])
  `, addon])
  const modules = join(root, 'node_modules')
  const sqlite = join(modules, 'better-sqlite3')
  if (existsSync(sqlite)) {
    run(node, ['-e', `
      const Database = require(process.argv[1])
      const db = new Database(':memory:')
      if (db.prepare('SELECT 1 as ok').get().ok !== 1) process.exit(1)
      db.close()
    `, sqlite])
  }
  const pty = join(modules, 'node-pty')
  if (existsSync(pty)) run(node, ['-e', 'require(process.argv[1])', pty])
  const onnx = join(modules, 'onnxruntime-node/bin/napi-v6/linux/x64/onnxruntime_binding.node')
  if (existsSync(onnx)) {
    checkLinuxLinks(onnx, root)
    run(node, ['-e', 'require(process.argv[1])', onnx])
  }
  run(python, ['-I', '-B', '-c', [
    'import sys, pathlib, pptx, yaml, fitz, flask, openpyxl',
    'base = pathlib.Path(sys.argv[1]).resolve()',
    'assert pathlib.Path(sys.base_prefix).resolve() == base',
    'assert all(pathlib.Path(m.__file__).resolve().is_relative_to(base) for m in [pptx, yaml, fitz, flask, openpyxl])',
  ].join('\n'), join(root, 'python')])
  run(node, [join(root, 'bin/skillhub.mjs'), '--version'])
  run(binary('bin/corepack'), ['install', '--global', join(root, 'pnpm.tgz')])
  assert.equal(run(binary('bin/pnpm'), ['--version']), toolchain.packageManager.slice('pnpm@'.length))
  assertWebRuntimeEntryPoints(root)
  const workbench = verifyWorkbenchClient(join(root, 'node_modules/@lumo/dsh-platform-ui'))
  assert.equal(workbench.sha256, manifest.workbenchClient.sha256)
  return { version: manifest.version, target: manifest.target, node: manifest.node, python: manifest.python.version,
    packages: manifest.packageCount, workbench: workbench.sha256 }
}

async function launchShell(file, runtime, env) {
  const profile = join(env.XDG_DATA_HOME, config.identifier)
  const log = join(profile, 'runtime.log')
  const handoff = join(profile, 'runtime/web-url')
  const shell = spawn(file, [], { env, cwd: env.HOME, detached: true, stdio: 'ignore' })
  let error
  shell.on('error', cause => { error = cause })
  const workers = new Set()
  const start = Date.now()
  try {
    while (Date.now() - start < 180000) {
      await delay(500)
      if (error) throw error
      if (shell.exitCode !== null || shell.signalCode) throw Error('Tauri shell exited during boot')
      // Rust gives the bundled worker its own process group. Track only this shell's children.
      const tasks = '/proc/' + shell.pid + '/task'
      for (const thread of readdirSync(tasks)) {
        try {
          for (const pid of readFileSync(join(tasks, thread, 'children'), 'utf8').trim().split(/\s+/u)) {
            if (pid && realpathSync('/proc/' + pid + '/exe') === join(runtime, 'node')) workers.add(Number(pid))
          }
        } catch { /* the thread or process may already have exited */ }
      }
      if (!existsSync(log) || !existsSync(handoff) || !workers.size) continue
      // This log line is emitted after the Rust shell has verified its unique probe marker.
      const stages = readFileSync(log, 'utf8')
      if (!stages.includes('已取得带 token 的工作台入口') || !stages.includes(join(runtime, 'lumo-runtime.sh'))) continue
      const url = new URL(readFileSync(handoff, 'utf8').trim())
      assert(url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port)
      const response = await fetch(url.origin + '/lumo/desktop-ready', { method: 'HEAD', redirect: 'error', signal: AbortSignal.timeout(3000) })
      assert.equal(response.status, 204)
      assert.ok(response.headers.get('x-lumo-runtime'))
      return Date.now() - start
    }
    throw Error('Tauri shell did not complete isolated local runtime handoff in 180 seconds')
  } finally {
    shell.kill('SIGTERM')
    for (const pid of workers) {
      try { process.kill(-pid, 'SIGTERM') } catch (cause) { if (cause.code !== 'ESRCH') throw cause }
    }
    await delay(1000)
    if (shell.exitCode === null && !shell.signalCode) shell.kill('SIGKILL')
    for (const pid of workers) {
      try { process.kill(-pid, 'SIGKILL') } catch (cause) { if (cause.code !== 'ESRCH') throw cause }
    }
  }
}

export async function verifyDeb(file) {
  runtimeTarget('linux-x64')
  assert(process.getuid() !== 0, 'Verify the trusted locally built .deb as a regular user')
  const field = key => execFileSync('dpkg-deb', ['--field', file, key], { encoding: 'utf8' }).trim()
  assert.equal(field('Architecture'), 'amd64')
  assert.equal(field('Version'), config.version)
  assert.match(field('Depends'), /libwebkit2gtk-4\.1-0/u)
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'lumo-linux-')))
  try {
    const home = join(temp, 'home')
    mkdirSync(home, { mode: 0o700 })
    const env = {
      HOME: home, XDG_CONFIG_HOME: join(home, 'config'), XDG_CACHE_HOME: join(home, 'cache'),
      XDG_DATA_HOME: join(home, 'data'), XDG_RUNTIME_DIR: join(home, 'run'), PATH: '/usr/bin:/bin',
      DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS, DISPLAY: process.env.DISPLAY,
      XAUTHORITY: process.env.XAUTHORITY, LANG: 'C.UTF-8', WEBKIT_DISABLE_DMABUF_RENDERER: '1',
      COREPACK_HOME: join(home, 'corepack-probe'), COREPACK_ENABLE_NETWORK: '0', COREPACK_ENABLE_PROJECT_SPEC: '0',
    }
    mkdirSync(env.XDG_RUNTIME_DIR, { mode: 0o700 })
    execFileSync('dpkg-deb', ['--extract', file, temp])
    const shell = join(temp, 'usr/bin/lumo-desktop')
    const runtime = join(temp, 'usr/lib', config.productName, 'runtime')
    accessSync(shell, constants.X_OK)
    checkLinuxLinks(shell, temp)
    const applications = join(temp, 'usr/share/applications')
    assert(readdirSync(applications).some(name => name.endsWith('.desktop') &&
      /^Exec=(?:\/usr\/bin\/)?lumo-desktop(?:\s|$)/mu.test(readFileSync(join(applications, name), 'utf8'))), 'desktop entry missing')
    const evidence = checkPayload(runtime, env)
    delete env.COREPACK_HOME // first launch must seed its own empty state
    evidence.handoffMs = await launchShell(shell, runtime, env)
    return evidence
  } finally { rmSync(temp, { recursive: true, force: true }) }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [file, report] = process.argv.slice(2)
  if (!file || !report) throw Error('Expected a trusted local .deb and a report path')
  const evidence = await verifyDeb(resolve(file))
  writeFileSync(report, JSON.stringify(evidence, null, 2) + '\n')
  console.log(evidence)
}
