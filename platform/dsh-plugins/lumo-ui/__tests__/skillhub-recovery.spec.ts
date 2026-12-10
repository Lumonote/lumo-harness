import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { expect, it } from 'vitest'
import { lifecycleDirectory } from '../src/skillhub-transaction.ts'

const worker = fileURLToPath(new URL('./fixtures/skill-recovery-worker.mjs', import.meta.url))

it.each([false, true])('serializes concurrent public runtime recovery without deleting restored files (legacy lease=%s)', async legacyLease => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'skill-recovery-')))
  const root = join(directory, 'skills'), barriers = join(directory, 'barriers')
  const work = join(lifecycleDirectory(root), 'transactions', 'transaction-concurrent')
  const backup = join(work, 'backup'), receipt = join(directory, 'installs.json')
  mkdirSync(root); mkdirSync(barriers); mkdirSync(backup, { recursive: true })
  writeFileSync(join(backup, 'original.txt'), 'original skill resources')
  writeFileSync(join(root, 'pending.txt'), 'uncommitted replacement')
  writeFileSync(receipt, 'pending receipt')
  writeFileSync(join(lifecycleDirectory(root), 'journal.json'), JSON.stringify({ schema: 1, root, work, hadRoot: true, installFile: receipt, receipt: 'original receipt', phase: 'prepared', ownerPid: 2147483647 }))
  if (legacyLease) {
    writeFileSync(join(lifecycleDirectory(root), 'operation.json'), JSON.stringify({ pid: 2147483647 }))
    mkdirSync(join(lifecycleDirectory(root), 'claims', '2147483647-00000000-0000-0000-0000-000000000000'), { recursive: true })
  }
  const children: ReturnType<typeof spawn>[] = []
  const start = (actor: string) => {
    const process = spawn(globalThis.process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', worker, root, work, barriers, actor], { stdio: ['ignore', 'pipe', 'pipe'] })
    children.push(process)
    let done = false, output = ''
    process.stdout!.on('data', data => { output += data }); process.stderr!.on('data', data => { output += data })
    const completion = new Promise<{ code: number | null; output: string }>(resolve => process.on('close', code => { done = true; resolve({ code, output }) }))
    return { completion, finished: () => done, output: () => output }
  }
  const until = async (condition: () => boolean) => {
    const deadline = Date.now() + 15_000
    while (!condition()) { if (Date.now() > deadline) throw new Error('child did not reach the recovery checkpoint'); await delay(5) }
  }
  try {
    const first = start('first')
    await until(() => existsSync(join(barriers, 'ready-first')) || first.finished())
    expect(first.finished(), first.output()).toBe(false)
    const second = start('second')
    await until(() => existsSync(join(barriers, 'ready-second')) || second.finished())
    writeFileSync(join(barriers, 'go-first'), 'continue')
    expect(await first.completion).toEqual({ code: 0, output: 'finished\n' })
    expect(readFileSync(join(root, 'original.txt'), 'utf8')).toBe('original skill resources')
    writeFileSync(join(barriers, 'go-second'), 'continue')
    const secondResult = await second.completion
    expect(existsSync(join(root, 'original.txt'))).toBe(true)
    expect(secondResult).toEqual({ code: 0, output: 'finished\n' })
    expect(readFileSync(receipt, 'utf8')).toBe('original receipt')
    expect(existsSync(join(lifecycleDirectory(root), 'journal.json'))).toBe(false)
    const restarted = start('restarted')
    expect(await restarted.completion).toEqual({ code: 0, output: 'finished\n' })
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill('SIGKILL')
    rmSync(directory, { recursive: true, force: true })
  }
}, 40_000)

it('recovers after the process holding the recovery claim is killed', async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'skill-recovery-killed-')))
  const root = join(directory, 'skills'), barriers = join(directory, 'barriers')
  const work = join(lifecycleDirectory(root), 'transactions', 'transaction-killed'), backup = join(work, 'backup')
  const receipt = join(directory, 'installs.json')
  mkdirSync(root); mkdirSync(barriers); mkdirSync(backup, { recursive: true })
  writeFileSync(join(backup, 'original.txt'), 'original')
  writeFileSync(join(root, 'pending.txt'), 'pending')
  writeFileSync(join(lifecycleDirectory(root), 'journal.json'), JSON.stringify({ schema: 1, root, work, hadRoot: true, installFile: receipt, receipt: null, phase: 'prepared', ownerPid: 2147483647 }))
  const children: ReturnType<typeof spawn>[] = []
  const start = (actor: string) => {
    const child = spawn(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', worker, root, work, barriers, actor], { stdio: ['ignore', 'pipe', 'pipe'] })
    children.push(child)
    let output = ''
    child.stdout!.on('data', data => { output += data })
    child.stderr!.on('data', data => { output += data })
    return { child, completion: new Promise<number | null>(resolve => child.on('close', resolve)), output: () => output }
  }
  try {
    const first = start('killed')
    const deadline = Date.now() + 15_000
    while (!existsSync(join(barriers, 'ready-killed'))) {
      expect(first.child.exitCode, first.output()).toBeNull()
      if (Date.now() > deadline) throw new Error('child did not acquire recovery claim')
      await delay(5)
    }
    first.child.kill('SIGKILL')
    await first.completion
    expect(existsSync(join(lifecycleDirectory(root), 'operation.json'))).toBe(true)
    writeFileSync(join(barriers, 'go-restarted'), 'continue')
    const next = start('restarted')
    expect(await next.completion).toBe(0)
    expect(readFileSync(join(root, 'original.txt'), 'utf8')).toBe('original')
    expect(existsSync(join(lifecycleDirectory(root), 'journal.json'))).toBe(false)
    expect(existsSync(join(lifecycleDirectory(root), 'operation.json'))).toBe(false)
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill('SIGKILL')
    rmSync(directory, { recursive: true, force: true })
  }
}, 30_000)
