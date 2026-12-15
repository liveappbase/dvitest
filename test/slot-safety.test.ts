// Pins safety behaviour of the slot and waiter files that had no cell of its own. Each cell was
// watched red on a mutant of the guard it pins (named in the cell).
//
//   - A SYMLINK in a slot's place is never followed or written through: the run bypasses, and the
//     link's target keeps its bytes (a dangling link's target is not made). Guard: O_NOFOLLOW.
//   - A STALE DESCRIPTOR NUMBER never truncates the file the system has since given that number:
//     a release checks the descriptor still names the slot file. Guard: unstamp()'s inode check.
//   - A FIFO in a slot's place does not hang a run or a status read: a bypass, and the status
//     shows the slot as not measured. Run in a child process with a time limit, so a hang is a red
//     cell and never a hung suite. Guard: the lock file is opened O_RDWR.
//   - RELEASING TWICE does not close a descriptor number the system has since given another file.
//     Guards: the once-only release of the kernel lock (alone enough for the lock), and of the slot.
//   - A WAITER TICKET of a SIGKILLed process is not listed and is swept by the next sweep; a live
//     waiter's ticket is never swept. Guards: the kernel lock of the ticket, read in listWaiters()
//     and in sweepWaiters().
import { spawnSync } from 'node:child_process'
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { acquireSlot, admit, listWaiters, sweepWaiters, tryKernelLock, type Slot } from '../src/queue/index.js'
import { cleanupFixtures, REPO, tempDir } from './support/fixture.js'
import { holder, kill, killChildren, slotFile, waiter, waitFor } from './support/queue.js'
import { tidyQueueDir } from './support/tidy.js'

const made: string[] = []
const held: Slot[] = []
afterEach(() => {
  for (const s of held.splice(0)) s.release()
  killChildren()
})
afterAll(() => {
  for (const d of made.splice(0)) tidyQueueDir(d, ['outside'])
})
afterAll(cleanupFixtures)

const PRECIOUS = 'precious bytes\n'
const quiet = { heartbeatMs: 60_000, pollMs: 50, onLine: () => {} }

/** A queue folder with its slots folder, and a folder beside them that is not the queue's. */
function queue(): { q: string; outside: string } {
  const q = tempDir()
  made.push(q)
  mkdirSync(join(q, 'slots'))
  mkdirSync(join(q, 'outside'))
  return { q, outside: join(q, 'outside') }
}

function precious(outside: string, name = 'target'): string {
  const p = join(outside, name)
  writeFileSync(p, PRECIOUS)
  return p
}

describe('a symlink in a slot’s place is never followed', () => {
  it('slot-0 a symlink to a file: the run bypasses and the file keeps its bytes', async () => {
    const { q, outside } = queue()
    const target = precious(outside)
    symlinkSync(target, slotFile(q, 'slot-0'))
    const s = acquireSlot(q, { budget: 1, label: 'a run' })
    expect(s?.bypassed).toBe(true)
    expect(s?.cause?.reason).toContain('a symlink')
    const lines: string[] = []
    const a = await admit({ dir: q, budget: 1, ...quiet, onLine: (l) => lines.push(l) })
    expect(a.bypassed).toBe(true)
    expect(readFileSync(target, 'utf8')).toBe(PRECIOUS)
  })

  it('fast-0 a symlink, every normal slot held: a small run does not write through it', () => {
    const { q, outside } = queue()
    const target = precious(outside)
    const busy = acquireSlot(q, { budget: 1, label: 'a big run' })
    if (busy === null || busy.bypassed) throw new Error('the cell could not take slot-0')
    held.push(busy)
    symlinkSync(target, slotFile(q, 'fast-0'))
    const s = acquireSlot(q, { budget: 1, fast: true, label: 'a small run' })
    expect(s === null || s.bypassed, 'no slot is taken through the link').toBe(true)
    expect(readFileSync(target, 'utf8')).toBe(PRECIOUS)
  })

  it('slot-0 a dangling symlink: its target is not made', () => {
    const { q, outside } = queue()
    const target = join(outside, 'not-there')
    symlinkSync(target, slotFile(q, 'slot-0'))
    const s = acquireSlot(q, { budget: 1, label: 'a run' })
    expect(s?.bypassed).toBe(true)
    expect(existsSync(target)).toBe(false)
  })
})

describe('a stale descriptor number never truncates another file', () => {
  it('the slot descriptor closed behind its back and its number given to another file: release leaves that file whole', () => {
    const { q, outside } = queue()
    const other = precious(outside)
    const s = acquireSlot(q, { budget: 1, label: 'a run' })
    if (s === null || s.bypassed) throw new Error('the cell could not take slot-0')
    closeSync(s.fd)
    // closed by the release below, which takes this number for its own
    const fd = openSync(other, 'r+')
    // the precondition: the number now names the other file, or the cell measures nothing
    expect(fd).toBe(s.fd)
    s.release()
    expect(readFileSync(other, 'utf8')).toBe(PRECIOUS)
  })
})

/** Runs `code` (an ES module) in a node process of its own, killed after 15 s. */
function inChild(code: string, args: string[]): { out: string; timedOut: boolean } {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code, ...args], { encoding: 'utf8', timeout: 15_000 })
  return { out: r.stdout, timedOut: r.signal !== null || (r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT' }
}

const QUEUE = pathToFileURL(join(REPO, 'dist', 'src', 'queue', 'index.js')).href

describe('a FIFO in a slot’s place does not hang', () => {
  function fifo(path: string): void {
    const r = spawnSync('mkfifo', [path])
    expect(r.status, 'mkfifo').toBe(0)
    expect(statSync(path).isFIFO()).toBe(true)
  }

  it('slot-0 a FIFO: a run bypasses, and the status read shows it as not measured, at once', () => {
    const { q } = queue()
    fifo(slotFile(q, 'slot-0'))
    const r = inChild(
      `const m = await import(${JSON.stringify(QUEUE)})
       const dir = process.argv[1]
       const s = m.acquireSlot(dir, { budget: 1, label: 'a run' })
       const a = await m.admit({ dir, budget: 1, heartbeatMs: 60000, pollMs: 50, onLine: () => {} })
       const h = m.slotHolders(dir, { budget: 1 }).find((x) => x.name === 'slot-0')
       console.log(JSON.stringify({ slot: s.bypassed, reason: s.cause?.reason ?? '', admit: a.bypassed, measured: h?.measured ?? null }))`,
      [q],
    )
    expect(r.timedOut, 'the child did not finish in 15 s').toBe(false)
    const got = JSON.parse(r.out) as { slot: boolean; reason: string; admit: boolean; measured: boolean | null }
    expect(got).toMatchObject({ slot: true, admit: true, measured: false })
    expect(got.reason).toContain('a FIFO')
  })

  it('fast-0 a FIFO, every normal slot held: a small run does not hang (a bypass, never the fast lane)', () => {
    const { q } = queue()
    fifo(slotFile(q, 'fast-0'))
    const r = inChild(
      `const m = await import(${JSON.stringify(QUEUE)})
       const dir = process.argv[1]
       const busy = m.acquireSlot(dir, { budget: 1, label: 'a big run' })
       const s = m.acquireSlot(dir, { budget: 1, fast: true, label: 'a small run' })
       console.log(JSON.stringify({ busy: busy !== null && !busy.bypassed, bypassed: s?.bypassed ?? null, name: s?.name ?? null }))`,
      [q],
    )
    expect(r.timedOut, 'the child did not finish in 15 s').toBe(false)
    expect(JSON.parse(r.out)).toEqual({ busy: true, bypassed: true, name: '' })
  })
})

describe('releasing twice does not close a recycled descriptor', () => {
  it('the kernel lock: released, its number given to another file, released again: that file stays open', () => {
    const { q, outside } = queue()
    const other = precious(outside)
    const a = tryKernelLock(slotFile(q, 'slot-0'), { create: true })
    if (a.kind !== 'held') throw new Error('the cell could not take the lock')
    a.release()
    const fd = openSync(other, 'r')
    expect(fd, 'the precondition: the number was given again').toBe(a.fd)
    a.release()
    expect(fstatSync(fd).ino).toBe(statSync(other).ino)
    // closed here, never in a hook: a number closed by a defect may be someone else's by then
    closeSync(fd)
  })

  it('the slot: released, its number given to another file, released again: that file stays open and whole', () => {
    const { q, outside } = queue()
    const other = precious(outside)
    const s = acquireSlot(q, { budget: 1, label: 'a run' })
    if (s === null || s.bypassed) throw new Error('the cell could not take slot-0')
    s.release()
    const fd = openSync(other, 'r+')
    expect(fd, 'the precondition: the number was given again').toBe(s.fd)
    s.release()
    expect(fstatSync(fd).ino).toBe(statSync(other).ino)
    expect(readFileSync(other, 'utf8')).toBe(PRECIOUS)
    closeSync(fd)
  })
})

describe('waiter tickets: the kernel says who is alive', () => {
  it('a SIGKILLed waiter is not listed and its ticket is swept; a live waiter is listed and never swept', async () => {
    const q = tempDir()
    made.push(q)
    const h = await holder('dvitest', q, { budget: 1, label: 'the holder' })
    expect(h.answer).toMatchObject({ held: true, index: 0 })
    const dead = waiter(q, 1, false, 600_000, 'a waiter that dies')
    const live = waiter(q, 1, false, 600_000, 'a waiter that lives')
    await waitFor(() => listWaiters(q).waiters.length === 2, 20_000, 'two waiters')

    await kill(dead)
    const ticket = (pid: number) => readdirSync(join(q, 'waiting')).filter((n) => n.startsWith(`w-${pid}-`))
    // the precondition: the dead waiter's ticket is still on disk, or the sweep measures nothing
    expect(ticket(dead.pid)).toHaveLength(1)
    expect(listWaiters(q)).toEqual({ waiters: [expect.objectContaining({ pid: live.pid, what: 'a waiter that lives' })], unreadable: 0 })

    sweepWaiters(q, Date.now())
    expect(ticket(dead.pid), 'the dead ticket is swept').toEqual([])
    expect(ticket(live.pid), 'the live ticket is never swept').toHaveLength(1)
    expect(listWaiters(q)).toEqual({ waiters: [expect.objectContaining({ pid: live.pid })], unreadable: 0 })
    await kill(live)
    await kill(h)
    // a ticket a killed waiter left is removed by hand, file by file
    for (const n of readdirSync(join(q, 'waiting'))) unlinkSync(join(q, 'waiting', n))
  })
})
