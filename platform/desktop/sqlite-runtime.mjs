import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'

const probe = `const Database = require('./'); const db = new Database(':memory:');
if (db.prepare('SELECT 42 AS answer').get().answer !== 42) throw Error('SQLite query failed'); db.close();`

/** Validate ABI with the shipped Node, repairing only the staged package.
 * The dependency's own prebuild installer selects its official native payload;
 * verified binaries are reused by subsequent Lumo packages.
 */
export function ensureSqliteRuntime({ packageRoot, nodeBinary, platform, arch, cacheRoot, run = spawnSync, installer, nodeGyp = resolve(dirname(nodeBinary), 'node_modules/npm/node_modules/node-gyp/bin/node-gyp.js') }) {
  const manifest = JSON.parse(readFileSync(resolve(packageRoot, 'package.json'), 'utf8'))
  const version = run(nodeBinary, ['--version'], { encoding: 'utf8' })
  if (version.error || version.status !== 0) throw new Error('Cannot inspect packaged Node for SQLite ABI validation')
  const nodeVersion = version.stdout.trim().replace(/^v/u, '')
  const key = createHash('sha256').update(JSON.stringify({ version: manifest.version, nodeVersion, platform, arch })).digest('hex')
  const cached = resolve(cacheRoot, key, 'better_sqlite3.node')
  const binary = resolve(packageRoot, 'build/Release/better_sqlite3.node')
  const verify = () => run(nodeBinary, ['-e', probe], { cwd: packageRoot, encoding: 'utf8' })
  const valid = result => !result.error && result.status === 0
  if (valid(verify())) return { repaired: false, nodeVersion }
  if (existsSync(cached)) {
    mkdirSync(dirname(binary), { recursive: true })
    copyFileSync(cached, binary)
    if (valid(verify())) return { repaired: true, cached: true, nodeVersion }
    rmSync(cached, { force: true })
  }
  console.log(`Lumo: 修复 SQLite 原生扩展（Node ${nodeVersion}，${platform}-${arch}）`)
  const prebuild = installer ?? createRequire(resolve(packageRoot, 'package.json')).resolve('prebuild-install/bin.js')
  const install = run(process.execPath, [prebuild, '--runtime=node', `--target=${nodeVersion}`, `--platform=${platform}`, `--arch=${arch}`], { cwd: packageRoot, stdio: 'inherit' })
  if (install.error || install.status !== 0) {
    // Older transitive versions may not publish a prebuild for a new Node ABI.
    // Follow the package's native install fallback, using npm's bundled node-gyp.
    if (!existsSync(nodeGyp)) throw new Error(`SQLite official prebuild install failed and node-gyp is unavailable: ${manifest.version}`)
    const compiled = run(nodeBinary, [nodeGyp, 'rebuild', '--release', `--target=${nodeVersion}`, `--arch=${arch}`], { cwd: packageRoot, stdio: 'inherit' })
    if (compiled.error || compiled.status !== 0) throw new Error(`SQLite native rebuild failed: ${compiled.error?.message ?? compiled.status ?? compiled.signal}`)
  }
  const result = verify()
  if (!valid(result)) throw new Error(`Packaged SQLite is incompatible with Node ${nodeVersion}: ${result.stderr || result.error?.message || result.status}`)
  mkdirSync(dirname(cached), { recursive: true })
  copyFileSync(binary, cached)
  return { repaired: true, cached: false, nodeVersion }
}
