// Helpers for the queue cells: temp queue dirs, contenders in their own processes (dvitest's
// queue code, or the fixture copy of another project's), and a probe of a lock file.
import { spawn, type ChildProcess } from 'node:child_process'
import { closeSync, constants, openSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import fsx from 'fs-native-extensions'
import { REPO, tempDir } from './fixture.js'

const SUPPORT = join(REPO, 'test', 'support')

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/** A fresh, empty queue dir (under the repo's ignored .tmp, removed by cleanupFixtures). */
export function queueDir(): string {
  return tempDir()
}

export const slotFile = (dir: string, name: string) => join(dir, 'slots', name)

/** Is the lock on this file held by someone right now? Never creates the file. */
export function probe(path: string): 'held' | 'free' | 'absent' {
  let fd: number
  try {
    fd = openSync(path, constants.O_RDWR | constants.O_NOFOLLOW)
  } catch {
    return 'absent'
  }
  try {
    if (!fsx.tryLock(fd)) return 'held'
    fsx.unlock(fd)
    return 'free'
  } finally {
    closeSync(fd)
  }
}

/** The holder stamp in a slot file, as text. */
export function stamp(path: string): string {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return ''
  }
}

const children = new Set<ChildProcess>()

/** Kill every child a cell left running. */
export function killChildren(): void {
  for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL')
  children.clear()
}

export interface Child {
  child: ChildProcess
  pid: number
  /** Everything it printed so far. */
  out: () => string
}

function start(script: string, args: string[]): Child {
  const child = spawn(process.execPath, [join(SUPPORT, script), ...args], { stdio: ['pipe', 'pipe', 'inherit'] })
  children.add(child)
  let out = ''
  child.stdout!.on('data', (d) => { out += d })
  return { child, pid: child.pid!, out: () => out }
}

export async function waitFor(cond: () => boolean, ms = 10_000, what = 'a condition'): Promise<void> {
  const until = Date.now() + ms
  while (!cond()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`)
    await sleep(20)
  }
}

export interface HolderOptions { budget: number; from?: number; fast?: boolean; label?: string }
export interface Holder extends Child { answer: { held: boolean; index?: number; name?: string | null } }

/** A process that tries once for a slot and then holds what it took until it is killed. */
export async function holder(impl: 'dvitest' | 'other', dir: string, o: HolderOptions): Promise<Holder> {
  const c = start('holder.mjs', [impl, dir, String(o.budget), o.from === undefined ? '-' : String(o.from), o.fast ? 'fast' : '-', o.label ?? `${impl} holder`])
  await waitFor(() => c.out().includes('\n'), 10_000, 'the holder')
  return { ...c, answer: JSON.parse(c.out().split('\n')[0]!) }
}

/** dvitest's admit() in its own process; it holds what it is given until it is killed. */
export function waiter(dir: string, budget: number, small: boolean, maxWaitMs: number, label = 'waiter'): Child {
  return start('waiter.mjs', [dir, String(budget), small ? 'small' : 'big', String(maxWaitMs), label])
}

export async function kill(c: Child, signal: NodeJS.Signals = 'SIGKILL'): Promise<void> {
  if (c.child.exitCode !== null || c.child.signalCode !== null) return
  const gone = new Promise((r) => c.child.once('exit', r))
  c.child.kill(signal)
  await gone
}

/**
 * N contenders that try for a slot at the same instant (a start-time barrier, not a spawn
 * order). Returns how many won; every contender is killed before it returns.
 */
export async function race(impl: 'dvitest' | 'other', dir: string, n: number, budget: number): Promise<number> {
  const cs = Array.from({ length: n }, () => start('contender.mjs', [impl, dir, String(budget)]))
  await waitFor(() => cs.every((c) => c.out().includes('ready')), 20_000, 'the contenders to load')
  const at = Date.now() + 150
  for (const c of cs) c.child.stdin!.write(`${at}\n`)
  await waitFor(() => cs.every((c) => /won|lost/.test(c.out())), 20_000, 'every contender to answer')
  const won = cs.filter((c) => c.out().includes('won')).length
  await Promise.all(cs.map((c) => kill(c)))
  return won
}
