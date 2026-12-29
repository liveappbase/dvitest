// Pins THE COUNT AT THE SEND of a target's limit (maxInFlight, a target key of the machine file; remote/run.ts and
// queue/inflight.ts), at function level (remoteRun, a fake transport), in a real queue folder whose
// tickets of other runs are held with real kernel locks:
// - WHAT COUNTS for target T: a live ticket of ours named for T, new shape `<runId>.<T>+<12 hex>.json`
//   and old shape `<runId>.<T>.json` (an older dvitest); a ticket that cannot be probed (a FIFO), and a
//   held one whose label cannot be read or names another target, counts for the target its NAME
//   names, and is noted `unreadable`. A dead ticket (lock free) does not count (CONTROL). Names that
//   are not ours do not count: `.DS_Store`, the short locks, a held `.json` whose name is no ticket's
//   (CONTROL). A target name with dots is parsed whole (`a` and `a.b`; `a` and `a.deadbeef`).
// - AT N: zero sends to T (no probe either), the next candidate takes the run; every candidate full:
//   `local: no target could start the run`, marked `full` (one target full and one not ready: not
//   marked). UNDER N: the send, with maxInFlight, inFlightAtSend,
//   sentAt and leftAt on the outcome (leftAt also on a run that is RED after its start).
// - THE MANUAL ROUTE is never limited (CONTROL); a slot target with a limit needs the broker's yes
//   AND a place; no ticket possible (no queue folder, enterInFlight null, `remote` not a folder, the
//   short lock not a file, the short lock held past its bound): the target is full, one line.
// - THE TICKET PATH IS NEW PER ATTEMPT: a late sweep of an older attempt's path (it probed it free)
//   never removes the newer live ticket.
// - A REPORT THAT CANNOT BE WRITTEN HERE after the start (a local extraction that throws): RED with
//   the target and both ticket stamps, no live ticket, one call (no retry after the start).
// - THE SHORT LOCK'S BOUND is the caller's (`limitLockMs`): a lock held past 2 s but within that bound
//   is waited for; the 2 s default is pinned by its own cell.
// - THE OLD NAME FOR AN UNLIMITED TARGET: a target with no limit writes today's `<runId>.<T>.json`
//   (a 220-character name fits, and the list sees it); only a limited target writes the new shape.
// - CANONICAL NAMES ONLY: an escaped alias (`box%2Da` for `box-a`) is no ticket of ours.
// - ONLY FULL SKIPS SEND A RUN BACK INTO THE WAIT: a refused or parked target next to a full one does
//   not stop the `full` mark.
// - CTRL-C ENDS THE WAIT ON THE SHORT LOCK: an abort ends it at once, not at its bound.
// - ROUND 3: a ticket of a LIMITED target gets the new name on every route (a manual run too), so a
//   late sweep of its older attempt never removes it (CONTROL: an unlimited target keeps the old
//   name). The short lock taken after a Ctrl-C, or past its bound, is let go at once: no count, no
//   ticket. `dvitest status` lists an unreadable ticket under `in-flight files:`, never under
//   `limits:` (that heading is for the short locks).
// - ROUND 4: the short lock's bound is measured on an elapsed clock (a wall clock stepped back does
//   not stretch it); a lock that frees past the bound is let go. A test writer of tickets gets the
//   new name inside takePlace.
// - `dvitest status` shows each short lock's state and each unreadable ticket, with no live run.
// CONTROLS are base-green by design.
import { existsSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { enterInFlight, listInFlight, takePlace } from '../src/queue/inflight.js'
import { tryKernelLock } from '../src/queue/kernel-lock.js'
import { statusReport } from '../src/queue/status.js'
import { runId } from '../src/remote/start.js'
import type { Target, Transport, TransportRun } from '../src/remote/types.js'
import { cleanupFixtures, tempDir } from './support/fixture.js'
import { dispatch, fifoTicket, heldTicket, intact, labelFor, machineFiles, machineTarget, mergedOpts, ranOn, releaseTickets, remoteNames } from './support/limits.js'

afterEach(releaseTickets)
afterAll(cleanupFixtures)

const TOKEN = '0123456789ab'
const two = (limits: Record<string, number>, extra: Record<string, Record<string, unknown>> = {}) =>
  mergedOpts(machineFiles([machineTarget('box-a', extra['box-a']), machineTarget('box-b', extra['box-b'])], limits))

describe('what counts', () => {
  it('a live old-shape ticket (an older dvitest) at N=1: zero sends to box-a, box-b takes the run', async () => {
    const q = tempDir()
    heldTicket(q, 'r0.box-a.json', labelFor('r0', 'box-a'))
    const d = await dispatch(two({ 'box-a': 1 }), q)
    expect(d.calls).toEqual(['probe box-b', 'run box-b'])
    expect(d.lines.join('\n')).toMatch(/target "box-a" is full \(1 of 1 runs of this machine in flight\) — trying "box-b"/)
    expect(d.notes).toEqual([['box-a', 'full']])
  })
  it('a live new-shape ticket at N=1: zero sends to box-a', async () => {
    const q = tempDir()
    heldTicket(q, `r0.box-a+${TOKEN}.json`, labelFor('r0', 'box-a'))
    expect(ranOn(await dispatch(two({ 'box-a': 1 }), q))).toEqual(['box-b'])
  })
  it('CONTROL: a dead ticket (its lock free) does not count', async () => {
    const q = tempDir()
    mkdirSync(join(q, 'remote'))
    writeFileSync(join(q, 'remote', `r0.box-a+${TOKEN}.json`), `${JSON.stringify(labelFor('r0', 'box-a'))}\n`)
    expect(ranOn(await dispatch(two({ 'box-a': 1 }), q))).toEqual(['box-a'])
  })
  it('a ticket that cannot be probed (a FIFO) counts for box-a and is noted unreadable; box-b takes the run', async () => {
    const q = tempDir()
    fifoTicket(q, `r0.box-a+${TOKEN}.json`)
    const d = await dispatch(two({ 'box-a': 1 }), q)
    expect(ranOn(d)).toEqual(['box-b'])
    expect(d.notes).toEqual(expect.arrayContaining([['box-a', 'unreadable']]))
  })
  it('a held ticket named for box-a whose label names box-b counts for box-a, as unreadable', async () => {
    const q = tempDir()
    heldTicket(q, `r0.box-a+${TOKEN}.json`, labelFor('r0', 'box-b'))
    const d = await dispatch(two({ 'box-a': 1, 'box-b': 1 }), q)
    expect(ranOn(d)).toEqual(['box-b'])
    expect(d.notes).toEqual(expect.arrayContaining([['box-a', 'unreadable']]))
  })
  it('a held ticket whose label is not JSON counts for the target its name names', async () => {
    const q = tempDir()
    heldTicket(q, `r0.box-a+${TOKEN}.json`, 'not json')
    expect(ranOn(await dispatch(two({ 'box-a': 1 }), q))).toEqual(['box-b'])
  })
  it('CONTROL: names that are not ours do not count (.DS_Store, a short lock, a held preferFiles lock, a held .json that is no ticket)', async () => {
    const q = tempDir()
    mkdirSync(join(q, 'remote'))
    writeFileSync(join(q, 'remote', '.DS_Store'), 'x')
    writeFileSync(join(q, 'remote', 'max.box-a.lock'), '')
    heldTicket(q, 'prefer.box-a.lock', 'x')
    heldTicket(q, 'notes.json', labelFor('r0', 'box-a'))
    heldTicket(q, `box-a+${TOKEN}.json`, labelFor('r0', 'box-a'))
    expect(ranOn(await dispatch(two({ 'box-a': 1 }), q))).toEqual(['box-a'])
  })
  it('a target name with dots is parsed whole: a ticket for "a.b" counts for a.b, never for a', async () => {
    const opts = mergedOpts(machineFiles([machineTarget('a'), machineTarget('a.b')], { a: 1, 'a.b': 1 }))
    const q = tempDir()
    heldTicket(q, 'r0.a.b.json', labelFor('r0', 'a.b'))
    const [a, ab] = opts.targets as Target[]
    expect(ranOn(await dispatch(opts, q, { targets: [ab!, a!] }))).toEqual(['a'])
    expect(ranOn(await dispatch(opts, q, { targets: [a!, ab!] }))).toEqual(['a'])
  })
  it('unprobeable old and new tickets for "a" and "a.deadbeef" each count for the target their name names', async () => {
    const opts = mergedOpts(machineFiles([machineTarget('a'), machineTarget('a.deadbeef')], { a: 1, 'a.deadbeef': 1 }))
    const [a, ad] = opts.targets as Target[]
    const old = tempDir()
    fifoTicket(old, 'r0.a.deadbeef.json')
    expect(ranOn(await dispatch(opts, old, { targets: [ad!, a!] }))).toEqual(['a'])
    const neu = tempDir()
    fifoTicket(neu, 'r0.a+deadbeef0000.json')
    expect(ranOn(await dispatch(opts, neu, { targets: [a!, ad!] }))).toEqual(['a.deadbeef'])
  })
  it('the remote folder that cannot be read: every limited target is full, one line; an unlimited one takes the run', async () => {
    const q = tempDir()
    writeFileSync(join(q, 'remote'), 'in the way')
    const d = await dispatch(two({ 'box-a': 1 }), q)
    expect(ranOn(d)).toEqual(['box-b'])
    expect(d.lines.filter((l) => l.includes('"box-a"'))).toHaveLength(1)
  })
})

describe('at N and under N', () => {
  it('N=2, one live run: box-a takes it, with maxInFlight 2, inFlightAtSend 1, sentAt and leftAt', async () => {
    const q = tempDir()
    heldTicket(q, `r0.box-a+${TOKEN}.json`, labelFor('r0', 'box-a'))
    const before = Date.now()
    const d = await dispatch(two({ 'box-a': 2 }), q)
    expect(d.outcome).toMatchObject({ kind: 'merged', target: 'box-a', limit: { maxInFlight: 2, inFlightAtSend: 1 } })
    const l = (d.outcome as { limit: { sentAt: number; leftAt: number } }).limit
    expect(l.sentAt).toBeGreaterThanOrEqual(before)
    expect(l.leftAt).toBeGreaterThanOrEqual(l.sentAt)
  })
  it('CONTROL: an unlimited send has no limit facts', async () => {
    const d = await dispatch(two({}), tempDir())
    expect(d.outcome).toMatchObject({ kind: 'merged', target: 'box-a' })
    expect((d.outcome as { limit?: unknown }).limit).toBeUndefined()
  })
  it('a run that is RED after its start carries leftAt (stamped at the release, read after it)', async () => {
    const d = await dispatch(two({ 'box-a': 1 }), tempDir(), { play: { 'box-a': 'die-after' } })
    expect(d.outcome).toMatchObject({ kind: 'red', target: 'box-a', limit: { maxInFlight: 1, inFlightAtSend: 0 } })
    expect(typeof (d.outcome as { limit: { leftAt?: number } }).limit.leftAt).toBe('number')
  })
  it('every candidate full: local, no target could start the run; zero transport calls', async () => {
    const q = tempDir()
    heldTicket(q, 'r0.box-a.json', labelFor('r0', 'box-a'))
    heldTicket(q, 'r0.box-b.json', labelFor('r0', 'box-b'))
    const d = await dispatch(two({ 'box-a': 1, 'box-b': 1 }), q)
    expect(d.outcome, 'only full: the start waits again').toEqual({ kind: 'local', reason: 'no target could start the run', full: true })
    expect(d.calls).toEqual([])
  })
  it('one target full and the other not ready: local, not marked full (the start does not wait again)', async () => {
    const q = tempDir()
    heldTicket(q, 'r0.box-a.json', labelFor('r0', 'box-a'))
    const d = await dispatch(two({ 'box-a': 1 }), q, { play: { 'box-b': 'not-ready' } })
    expect(d.outcome).toEqual({ kind: 'local', reason: 'no target could start the run' })
  })
  it('CONTROL: the ticket goes back at the end of the attempt: none is left, and a not-ready attempt frees its place for the next', async () => {
    const q = tempDir()
    const d = await dispatch(two({ 'box-a': 1, 'box-b': 1 }), q, { play: { 'box-a': 'not-ready' } })
    expect(ranOn(d)).toEqual(['box-a', 'box-b'])
    expect(listInFlight(q)).toEqual({ runs: [], unreadable: 0 })
  })
})

describe('the manual route, a slot target, no ticket', () => {
  it('CONTROL: the manual route sends to a full target', async () => {
    const q = tempDir()
    heldTicket(q, 'r0.box-a.json', labelFor('r0', 'box-a'))
    const opts = two({ 'box-a': 1 })
    expect(ranOn(await dispatch(opts, q, { route: 'manual', targets: [(opts.targets as Target[])[0]!] }))).toEqual(['box-a'])
  })
  it('a slot target with a limit needs both: the broker free and the count full -> zero sends; the count free and the broker busy -> zero sends', async () => {
    const slot = { slot: { socket: '/run/slot.sock', cpus: 2, memoryMiB: 1024 }, wrap: ['/usr/local/bin/sandbox'] }
    const opts = two({ 'box-a': 1 }, { 'box-a': slot })
    const q = tempDir()
    const t = heldTicket(q, 'r0.box-a.json', labelFor('r0', 'box-a'))
    expect(ranOn(await dispatch(opts, q, { deps: { admit: async () => null } }))).toEqual(['box-b'])
    t.release()
    expect(ranOn(await dispatch(opts, q, { deps: { admit: async () => ({ state: 'busy' as const, why: 'every slot is in use (2 of 2)', word: 'full' }) } }))).toEqual(['box-b'])
    expect(ranOn(await dispatch(opts, q, { deps: { admit: async () => null } })), 'CONTROL: both free').toEqual(['box-a'])
  })
  it('no queue folder: the limited target is full (it cannot be counted), one line; box-b takes the run', async () => {
    const d = await dispatch(two({ 'box-a': 1 }), null)
    expect(ranOn(d)).toEqual(['box-b'])
    expect(d.lines.filter((l) => l.includes('"box-a"'))).toEqual([expect.stringMatching(/counts as full/)])
  })
  it('enterInFlight gives null: zero sends to box-a, one line', async () => {
    const d = await dispatch(two({ 'box-a': 1 }), tempDir(), { deps: { inFlight: async () => null } })
    expect(ranOn(d)).toEqual(['box-b'])
    expect(d.notes).toEqual([['box-a', 'no-ticket']])
  })
  it('the short lock is not a file (a folder): zero sends to box-a, noted lock', async () => {
    const q = tempDir()
    mkdirSync(join(q, 'remote', 'max.box-a.lock'), { recursive: true })
    const d = await dispatch(two({ 'box-a': 1 }), q)
    expect(ranOn(d)).toEqual(['box-b'])
    expect(d.notes).toEqual([['box-a', 'lock']])
  })
  it('the short lock held by another past its bound: zero sends to box-a, noted lock', async () => {
    const q = tempDir()
    const l = tryKernelLock(join(q, 'remote', 'max.box-a.lock'), { create: true })
    expect(l.kind).toBe('held')
    try {
      const d = await dispatch(two({ 'box-a': 1 }), q)
      expect(ranOn(d)).toEqual(['box-b'])
      expect(d.notes).toEqual([['box-a', 'lock']])
    } finally {
      if (l.kind === 'held') l.release()
    }
  })
})

describe('after the start, and the bound of the short lock', () => {
  it('the report cannot be written here (a local extraction that throws): RED with both stamps, no live ticket, no retry', async () => {
    const q = tempDir()
    const into = join(tempDir(), 'a-file')
    writeFileSync(into, '')
    const d = await dispatch(two({ 'box-a': 1 }), q, { into })
    expect(d.outcome).toMatchObject({ kind: 'red', target: 'box-a', limit: { maxInFlight: 1, inFlightAtSend: 0 } })
    const l = (d.outcome as { limit: { sentAt: number; leftAt: number } }).limit
    expect(l.leftAt).toBeGreaterThanOrEqual(l.sentAt)
    expect(ranOn(d)).toEqual(['box-a'])
    expect(remoteNames(q).filter((n) => n.endsWith('.json'))).toEqual([])
  })
  it('limitLockMs: a short lock held for 2.5 s is waited for within a bound of 10 s, and the run sends to box-a', async () => {
    const q = tempDir()
    mkdirSync(join(q, 'remote'))
    const l = tryKernelLock(join(q, 'remote', 'max.box-a.lock'), { create: true })
    expect(l.kind).toBe('held')
    const later = setTimeout(() => l.kind === 'held' && l.release(), 2500)
    try {
      const d = await dispatch(two({ 'box-a': 1 }), q, { deps: { limitLockMs: 10_000 } as never })
      expect(ranOn(d), d.lines.join('\n')).toEqual(['box-a'])
      expect(d.notes).toEqual([])
    } finally {
      clearTimeout(later)
      if (l.kind === 'held') l.release()
    }
  })
})

describe('round 2', () => {
  const LONG = 'x'.repeat(220)
  it('an unlimited target with a 220-character name writes an old-shape ticket, and the list sees it', () => {
    const q = tempDir()
    const t = enterInFlight(q, { runId: runId(Date.now()), target: LONG, since: 1, files: 1 })
    expect(t, 'the ticket is written').not.toBeNull()
    expect(remoteNames(q).filter((n) => n.endsWith('.json'))).toEqual([expect.stringMatching(new RegExp(`^\\d+-[0-9a-f]{6}\\.${LONG}\\.json$`))])
    expect(listInFlight(q).runs.map((r) => r.target)).toEqual([LONG])
    t?.leave()
  })
  it('an escaped alias of a name (box%2Da for box-a) is no ticket of ours: box-a takes the run', async () => {
    const q = tempDir()
    heldTicket(q, 'r0.box%2Da.json', labelFor('r0', 'box-a'))
    expect(ranOn(await dispatch(two({ 'box-a': 1 }), q))).toEqual(['box-a'])
  })
  it('CONTROL: the canonical old and new names of a dotted target still count', async () => {
    const q = tempDir()
    heldTicket(q, 'r0.a.b.json', labelFor('r0', 'a.b'))
    const opts = mergedOpts(machineFiles([machineTarget('a.b'), machineTarget('box-b')], { 'a.b': 1 }))
    expect(ranOn(await dispatch(opts, q))).toEqual(['box-b'])
    const q2 = tempDir()
    heldTicket(q2, `r0.a.b+${TOKEN}.json`, labelFor('r0', 'a.b'))
    expect(ranOn(await dispatch(opts, q2))).toEqual(['box-b'])
  })
  it('[box-a full, box-b refused by the policy]: local, marked full (the start waits again)', async () => {
    const q = tempDir()
    heldTicket(q, 'r0.box-a.json', labelFor('r0', 'box-a'))
    const d = await dispatch(two({ 'box-a': 1 }), q, { deps: { ask: async (t: Target) => (t.name === 'box-b' ? { fields: {}, refuse: 'not there' } : { fields: {} }) } })
    expect(d.outcome).toEqual({ kind: 'local', reason: 'no target could start the run', full: true })
  })
  it('[box-a full, box-b parked]: local, marked full', async () => {
    const q = tempDir()
    heldTicket(q, 'r0.box-a.json', labelFor('r0', 'box-a'))
    const d = await dispatch(two({ 'box-a': 1 }), q, { deps: { isParked: (n: string) => n === 'box-b' } })
    expect(d.outcome).toEqual({ kind: 'local', reason: 'no target could start the run', full: true })
  })
  it('a Ctrl-C while the run waits on the short lock ends that wait at once (not at its bound)', async () => {
    const q = tempDir()
    mkdirSync(join(q, 'remote'))
    const l = tryKernelLock(join(q, 'remote', 'max.box-a.lock'), { create: true })
    expect(l.kind).toBe('held')
    const ctl = new AbortController()
    setTimeout(() => ctl.abort(), 150)
    const t0 = Date.now()
    try {
      const d = await dispatch(two({ 'box-a': 1 }), q, { deps: { limitLockMs: 10_000, signal: ctl.signal } as never })
      expect(d.outcome.kind).toBe('stopped')
      expect(Date.now() - t0, 'ended near the abort, not at the 10 s bound').toBeLessThan(3000)
      expect(d.calls).toEqual([])
    } finally {
      if (l.kind === 'held') l.release()
    }
  })
})

describe('round 3', () => {
  /** A transport that runs `during` while the run is in flight there. */
  const inFlightThere = (during: () => Promise<void> | void): Transport => ({
    name: 'fake',
    async probe() {},
    async run(r: TransportRun) {
      await during()
      r.onStderr(Buffer.from(`dvitest: started ${r.run}\n`))
      return { code: 0, stdout: intact('r1') }
    },
  })
  const jsonNames = (q: string) => remoteNames(q).filter((n) => n.endsWith('.json'))
  it('a manual run on a limited target (N=1): a late sweep of its older attempt cannot remove its live ticket, and a contender counts 1', async () => {
    const q = tempDir()
    const opts = two({ 'box-a': 1 })
    const a = (opts.targets as Target[]).filter((t) => t.name === 'box-a')
    let first: string[] = []
    await dispatch(opts, q, { route: 'manual', targets: a, deps: { transportFor: () => inFlightThere(() => void (first = jsonNames(q))) } })
    expect(first, 'the first attempt held one ticket').toHaveLength(1)
    let contender: Awaited<ReturnType<typeof dispatch>> | null = null
    let during: string[] = []
    await dispatch(opts, q, {
      route: 'manual',
      targets: a,
      deps: {
        transportFor: () =>
          inFlightThere(async () => {
            // the sweep opened the first attempt's ticket (its lock free), and unlinks it by name now
            const p = join(q, 'remote', first[0]!)
            if (existsSync(p)) unlinkSync(p)
            during = jsonNames(q)
            contender = await dispatch(opts, q, { run: 'r2' })
          }),
      },
    })
    expect(during, 'the live ticket stays').toHaveLength(1)
    expect(ranOn(contender!), 'box-a counted 1 of 1: the contender goes to box-b').toEqual(['box-b'])
  })
  it('CONTROL: a manual run on an unlimited target writes the old name', async () => {
    const q = tempDir()
    const opts = two({ 'box-a': 1 })
    let during: string[] = []
    await dispatch(opts, q, { route: 'manual', targets: (opts.targets as Target[]).filter((t) => t.name === 'box-b'), deps: { transportFor: () => inFlightThere(() => void (during = jsonNames(q))) } })
    expect(during).toEqual(['r1.box-b.json'])
  })
  const LOCK_BUSY = Symbol.for('dvitest.test.limitLockBusy')
  const COUNTED = Symbol.for('dvitest.test.limitCounted')
  const seams = globalThis as Record<symbol, unknown>
  afterEach(() => {
    delete seams[LOCK_BUSY]
    delete seams[COUNTED]
  })
  const heldLock = (q: string) => {
    mkdirSync(join(q, 'remote'), { recursive: true })
    const l = tryKernelLock(join(q, 'remote', 'max.box-a.lock'), { create: true })
    if (l.kind !== 'held') throw new Error('the lock is not held')
    return l
  }
  const f = { runId: 'r1', target: 'box-a', since: 1, files: 1 }
  it('the lock frees as Ctrl-C wakes the wait on it: let go at once, no count, no ticket', async () => {
    const q = tempDir()
    const l = heldLock(q)
    const ctl = new AbortController()
    seams[LOCK_BUSY] = () => {
      ctl.abort()
      l.release()
    }
    let counted = 0
    seams[COUNTED] = async () => void counted++
    let wrote = 0
    const p = await takePlace(q, f, 1, { now: Date.now, signal: ctl.signal, lockMs: 10_000, write: async (d, x) => (wrote++, enterInFlight(d, x, { unique: true })) })
    expect(p.kind).not.toBe('taken')
    expect({ counted, wrote }).toEqual({ counted: 0, wrote: 0 })
    expect(jsonNames(q)).toEqual([])
    const after = tryKernelLock(join(q, 'remote', 'max.box-a.lock'), { create: false })
    expect(after.kind, 'the lock was let go').toBe('held')
    if (after.kind === 'held') after.release()
  })
  it('the lock frees between two polls past its bound (a driven elapsed clock): let go at once, no count, no ticket', async () => {
    const q = tempDir()
    const l = heldLock(q)
    let e = 0
    let busy = 0
    seams[LOCK_BUSY] = () => {
      // past the bound (50 ms) on the elapsed clock, then free: the next poll finds it free
      busy++
      e += 100
      l.release()
    }
    let counted = 0
    seams[COUNTED] = async () => void counted++
    let wrote = 0
    const p = await takePlace(q, f, 1, { now: Date.now, lockMs: 50, elapsed: () => e, write: async (d, x) => (wrote++, enterInFlight(d, x, { unique: true })) })
    expect(busy, 'the past-bound-then-free path ran').toBe(1)
    expect(p).toMatchObject({ kind: 'lock' })
    expect({ counted, wrote }).toEqual({ counted: 0, wrote: 0 })
    expect(jsonNames(q)).toEqual([])
    const after = tryKernelLock(join(q, 'remote', 'max.box-a.lock'), { create: false })
    expect(after.kind, 'the lock was let go').toBe('held')
    if (after.kind === 'held') after.release()
  })
  it('a wall clock stepped back an hour while the lock is held: the bound still ends the wait', async () => {
    const q = tempDir()
    const l = heldLock(q)
    const real = Date.now.bind(Date)
    let calls = 0
    vi.spyOn(Date, 'now').mockImplementation(() => (calls++ === 0 ? real() : real() - 3_600_000))
    try {
      const p = await Promise.race([takePlace(q, f, 1, { now: () => 0, lockMs: 200 }), new Promise<'hung'>((r) => setTimeout(() => r('hung'), 3000))])
      expect(p === 'hung' ? 'hung' : p.kind).toBe('lock')
    } finally {
      vi.restoreAllMocks()
      l.release()
    }
  })
  it('CONTROL: an uncontended first attempt takes, however fast the elapsed clock runs', async () => {
    const q = tempDir()
    let e = 0
    const p = await takePlace(q, f, 1, { now: Date.now, lockMs: 1, elapsed: () => (e += 1000) })
    expect(p.kind).toBe('taken')
    if (p.kind === 'taken') p.ticket.leave()
  })
  it("a test writer of tickets (d.inFlight) inside takePlace is asked for the new name", async () => {
    const q = tempDir()
    const asked: unknown[] = []
    await dispatch(two({ 'box-a': 1 }), q, { deps: { inFlight: async (d: string, x: never, o?: unknown) => (asked.push(o), enterInFlight(d, x, o as never)) } as never })
    expect(asked).toEqual([{ unique: true }])
  })
  it('CONTROL: the lock frees within its bound: the place is taken', async () => {
    const q = tempDir()
    const l = heldLock(q)
    let n = 0
    seams[LOCK_BUSY] = () => void (++n === 3 && l.release())
    const p = await takePlace(q, f, 1, { now: Date.now, lockMs: 10_000 })
    expect(p.kind).toBe('taken')
    if (p.kind === 'taken') p.ticket.leave()
  })
  it('dvitest status: an unreadable old-shape ticket with no short lock is under in-flight files, with no limits heading', () => {
    const q = tempDir()
    fifoTicket(q, 'r0.box-c.json')
    const s = statusReport(q, 1)
    expect(s).not.toMatch(/^limits:/m)
    expect(s).toMatch(/^in-flight files:\n {2}box-c: a ticket cannot be read: r0\.box-c\.json \(a FIFO\)$/m)
  })
  it('CONTROL: a held short lock is under limits', () => {
    const q = tempDir()
    heldTicket(q, 'max.box-a.lock', '')
    expect(statusReport(q, 1)).toMatch(/^limits:\n {2}box-a: its lock is held$/m)
  })
})

describe('the ticket path is new per attempt', () => {
  it('a late sweep of an older attempt\'s path (probed free) never removes the newer live ticket', () => {
    const q = tempDir()
    const f = { runId: 'r1', target: 'box-a', since: 1, files: 1 }
    const first = enterInFlight(q, f, { unique: true })!
    const old = readdirSync(join(q, 'remote')).filter((n) => n.endsWith('.json'))
    expect(old).toHaveLength(1)
    first.leave()
    const second = enterInFlight(q, f, { unique: true })!
    // the older sweep unlinks the path it found free
    const p = join(q, 'remote', old[0]!)
    if (existsSync(p)) unlinkSync(p)
    expect(listInFlight(q).runs.map((r) => r.target)).toEqual(['box-a'])
    second.leave()
    expect(remoteNames(q).filter((n) => n.endsWith('.json'))).toEqual([])
  })
  it('the new shape (a limited target\'s ticket): <runId>.<target>+<12 hex>.json', () => {
    const q = tempDir()
    const t = enterInFlight(q, { runId: 'r1', target: 'box-a', since: 1, files: 1 }, { unique: true })!
    expect(remoteNames(q).filter((n) => n.endsWith('.json'))).toEqual([expect.stringMatching(/^r1\.box-a\+[0-9a-f]{12}\.json$/)])
    t.leave()
  })
})

describe('dvitest status shows the state of the limits', () => {
  it('each short lock and each unreadable ticket, also with no live run', () => {
    const q = tempDir()
    heldTicket(q, 'max.box-a.lock', '')
    mkdirSync(join(q, 'remote', 'max.box-b.lock'))
    fifoTicket(q, `r0.box-c+${TOKEN}.json`)
    const s = statusReport(q, 1)
    expect(s).toMatch(/^ {2}box-a: its lock is held$/m)
    expect(s).toMatch(/^ {2}box-b: its lock cannot be used \(a directory\)$/m)
    expect(s).toMatch(/^ {2}box-c: a ticket cannot be read: r0\.box-c\+0123456789ab\.json \(a FIFO\)$/m)
  })
  it('CONTROL: no limit state, no limits section', () => {
    expect(statusReport(tempDir(), 1)).not.toMatch(/limits:/)
  })
  it('a free short lock (left by a past run: it is never removed) is no limit state: no limits section', () => {
    const q = tempDir()
    mkdirSync(join(q, 'remote'))
    writeFileSync(join(q, 'remote', 'max.box-a.lock'), '')
    expect(statusReport(q, 1)).not.toMatch(/limits:/)
  })
})
