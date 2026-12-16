// Pins, at function level, the run facts the queue's records carry for a reader of the machine's
// state, with temp queue folders:
// - R1 a hold row says how the run ended in ONE nested object, `dvitest: { result }`, when the
//   release is given one; CONTROL: a release with no argument writes no `dvitest` key.
// - R2 a remote row: `dvitest: { result, targetRunS }` (the target's own run time, seconds to one
//   decimal); CONTROL: no run time, a negative one or NaN gives no `targetRunS`.
// - R3 THE NESTED OBJECT: annotate fields named `result` or `targetRunS` stay top-level on every row,
//   and the row's own facts are only in `dvitest`; an annotate field `dvitest` is dropped on a row
//   that carries facts and kept on one that does not. CONTROL: another field is kept on both.
// - R4 a waiting run's file says its file count, `local: true` and `targets: []` (the local queue
//   can only give a local slot); CONTROL: no `files` option, no `files` key.
// - R5 the reader keeps `files` only as an integer >= 0, `local` only as a boolean and `targets`
//   only as a list of names; a bad field is dropped and the waiter kept. CONTROL: a good label keeps
//   all.
// - R6 the writer applies the reader's bounds: more than 64 names, a name over 255 bytes, or a label
//   over 4096 bytes is written with NO `targets` (never a cut list), and the waiter is still listed.
//   CONTROL: 64 short names, and 3 names, are kept whole.
// - R7 files of an older dvitest still read: a waiter label and an in-flight label with none of the
//   new fields are listed with them absent; a hold row with an annotate `result` has no facts.
// - R8 THE READER'S TYPE IS HONEST: a journal of mixed versions (an annotate `dvitest` scalar on a
//   factless row, old or new; a row with the facts object) reads each as written, and the type of
//   `dvitest` is the union a caller narrows: an object is the facts, a scalar the user's (type-level,
//   checked by `npm run typecheck`).
// - R10 releaseSlot(), the clock moves (also inside the load sample), then release({ result }): ONE
//   hold row, whose ts and heldS are those of the first unlock, before the sample.
// - R9 a `what` of 5 KB: the label still fits the reader's 4096 bytes, the waiter is listed, its
//   `what` cut, and `targets` absent only when the rest does not fit. CONTROL: a short `what` whole.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, expectTypeOf, it } from 'vitest'
import { acquireSlot, admit, enterWaiting, listInFlight, listWaiters, readAdmits, readHolds, recordAdmit, tryKernelLock, type LockAnswer, type Slot } from '../src/queue/index.js'
import type { RunFacts } from '../src/queue/record.js'
import { cleanupFixtures, tempDir } from './support/fixture.js'
import { tidyQueueDir } from './support/tidy.js'

const made: string[] = []
const held: Extract<LockAnswer, { kind: 'held' }>[] = []
const slots: Slot[] = []
const tickets: { leave: () => void }[] = []
afterEach(() => {
  for (const h of held.splice(0)) h.release()
  for (const s of slots.splice(0)) s.release()
  for (const t of tickets.splice(0)) t.leave()
})
afterAll(() => {
  for (const d of made.splice(0)) tidyQueueDir(d, ['remote'])
})
afterAll(cleanupFixtures)

const queue = (): string => {
  const q = tempDir()
  made.push(q)
  return q
}

const quiet = { heartbeatMs: 60_000, pollMs: 20, onLine: () => {} }

/** The raw rows of a journal, as JSON objects. */
const raw = (dir: string, name: string): Record<string, unknown>[] =>
  readFileSync(join(dir, name), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>)

describe('R1: a hold row says how the run ended', () => {
  it('release({ result: "failed" }): the hold row has dvitest: { result: "failed" }', async () => {
    const q = queue()
    const a = await admit({ dir: q, budget: 1, ...quiet })
    a.release({ result: 'failed' })
    expect(raw(q, 'holds.jsonl')).toEqual([expect.objectContaining({ dvitest: { result: 'failed' } })])
  })

  it('CONTROL: release() with no argument writes no dvitest key', async () => {
    const q = queue()
    const a = await admit({ dir: q, budget: 1, ...quiet })
    a.release()
    const rows = raw(q, 'holds.jsonl')
    expect(rows).toHaveLength(1)
    expect('dvitest' in rows[0]!).toBe(false)
  })

  it('a result that is not one of the set is not written', async () => {
    const q = queue()
    const a = await admit({ dir: q, budget: 1, ...quiet })
    a.release({ result: 'green' as never })
    expect('dvitest' in raw(q, 'holds.jsonl')[0]!).toBe(false)
  })
})

describe('R2: a remote row says how the run ended and its own time on the target', () => {
  it('result and runMs: dvitest: { result, targetRunS } to one decimal', () => {
    const q = queue()
    recordAdmit(q, { budget: 1, kind: 'vitest', bypassed: false, remote: { target: 'box', resultMs: 5000, result: 'passed', runMs: 1234 } })
    expect(raw(q, 'admits.jsonl')[0]).toMatchObject({ remote: 'box', dvitest: { result: 'passed', targetRunS: 1.2 } })
  })

  for (const [what, runMs] of [['no runMs', undefined], ['runMs -5', -5], ['runMs NaN', Number.NaN], ['runMs Infinity', Number.POSITIVE_INFINITY]] as const) {
    it(`CONTROL: ${what} gives no targetRunS`, () => {
      const q = queue()
      recordAdmit(q, { budget: 1, kind: 'vitest', bypassed: false, remote: { target: 'box', resultMs: 5000, result: 'failed', ...(runMs === undefined ? {} : { runMs }) } })
      expect(raw(q, 'admits.jsonl')[0]!.dvitest).toEqual({ result: 'failed' })
    })
  }

  it('a remote row with neither fact has no dvitest key', () => {
    const q = queue()
    recordAdmit(q, { budget: 1, kind: 'vitest', bypassed: false, remote: { target: 'box', resultMs: 5000 } })
    expect('dvitest' in raw(q, 'admits.jsonl')[0]!).toBe(false)
  })
})

describe('R3: the facts are in one nested object; user fields keep their names', () => {
  const fields = { result: 'x', targetRunS: 9, dvitest: 'u', other: 1 }

  it('a remote row with facts: annotate result and targetRunS stay top-level, dvitest is the facts, other is kept', () => {
    const q = queue()
    recordAdmit(q, { budget: 1, kind: 'vitest', bypassed: false, remote: { target: 'box', resultMs: 5000, result: 'passed', runMs: 2000 }, fields })
    const row = raw(q, 'admits.jsonl')[0]!
    expect(row).toMatchObject({ result: 'x', targetRunS: 9, other: 1, dvitest: { result: 'passed', targetRunS: 2 } })
  })

  it('a hold row with facts: the annotate dvitest is dropped, the others kept', async () => {
    const q = queue()
    const a = await admit({ dir: q, budget: 1, ...quiet, fields })
    a.release({ result: 'passed' })
    expect(raw(q, 'holds.jsonl')[0]).toMatchObject({ result: 'x', targetRunS: 9, other: 1, dvitest: { result: 'passed' } })
  })

  it('CONTROL: rows with no facts keep the annotate dvitest (the admission row, a plain hold row, a remote row with none)', async () => {
    const q = queue()
    const a = await admit({ dir: q, budget: 1, ...quiet, fields })
    a.release()
    recordAdmit(q, { budget: 1, kind: 'vitest', bypassed: false, remote: { target: 'box', resultMs: 5000 }, fields })
    for (const row of [...raw(q, 'admits.jsonl'), ...raw(q, 'holds.jsonl')]) expect(row).toMatchObject({ result: 'x', targetRunS: 9, dvitest: 'u', other: 1 })
  })
})

/** Hold the only normal slot and the fast lane, so an admission waits. */
function fill(q: string): void {
  for (const fast of [false, true]) {
    const s = acquireSlot(q, { budget: 1, fast, label: 'another run' })
    if (s === null || s.bypassed === true) throw new Error('could not take the slot for the cell')
    slots.push(s)
  }
}

async function waitingLabel(q: string, files?: number) {
  fill(q)
  const ctl = new AbortController()
  const waiting = admit({ dir: q, budget: 1, ...quiet, small: true, signal: ctl.signal, ...(files === undefined ? {} : { files }) })
  for (let i = 0; i < 500 && listWaiters(q).waiters.length === 0; i++) await new Promise((r) => setTimeout(r, 10))
  const list = listWaiters(q)
  ctl.abort()
  expect((await waiting).aborted).toBe(true)
  return list
}

describe('R4: a waiting run in the local queue says its file count and where it may run', () => {
  it('files: 7 -> files 7, local true, targets []', async () => {
    const list = await waitingLabel(queue(), 7)
    expect(list.unreadable).toBe(0)
    expect(list.waiters).toEqual([expect.objectContaining({ pid: process.pid, files: 7, local: true, targets: [] })])
  })

  it('CONTROL: no files option -> no files key (local and targets are still known)', async () => {
    const list = await waitingLabel(queue())
    expect(list.waiters).toHaveLength(1)
    expect('files' in list.waiters[0]!).toBe(false)
    expect(list.waiters[0]).toMatchObject({ local: true, targets: [] })
  })
})

/** A live waiter file with this label, written by hand and locked by this process. */
function liveWaiter(q: string, label: unknown, name = 'w-cell'): void {
  mkdirSync(join(q, 'waiting'), { recursive: true })
  const f = join(q, 'waiting', name)
  writeFileSync(f, `${typeof label === 'string' ? label : JSON.stringify(label)}\n`)
  const h = tryKernelLock(f, { create: false })
  expect(h.kind).toBe('held')
  held.push(h as Extract<LockAnswer, { kind: 'held' }>)
}

const base = { pid: 4242, since: 1000, what: 'vitest run', kind: 'vitest', tree: 'tree-1' }

describe('R5: the reader keeps a new field only in its type', () => {
  const bad: [string, Record<string, unknown>, string][] = [
    ['files -1', { files: -1 }, 'files'],
    ['files 1.5', { files: 1.5 }, 'files'],
    ['local "yes"', { local: 'yes' }, 'local'],
    ['targets "box"', { targets: 'box' }, 'targets'],
    ['targets [1]', { targets: [1] }, 'targets'],
    ['65 targets', { targets: Array.from({ length: 65 }, (_, i) => `t${i}`) }, 'targets'],
    ['a target name of 256 bytes', { targets: ['é'.repeat(128)] }, 'targets'],
  ]
  for (const [what, field, key] of bad) {
    it(`${what}: the field is dropped, the waiter kept`, () => {
      const q = queue()
      liveWaiter(q, { ...base, files: 3, local: true, targets: ['box-a'], ...field })
      const { waiters, unreadable } = listWaiters(q)
      expect(unreadable).toBe(0)
      expect(waiters).toHaveLength(1)
      expect(key in waiters[0]!).toBe(false)
      expect(waiters[0]).toMatchObject({ pid: 4242, tree: 'tree-1' })
    })
  }

  it('CONTROL: a well-formed label keeps every field', () => {
    const q = queue()
    liveWaiter(q, { ...base, files: 0, local: false, targets: ['box-a', 'box-b'] })
    expect(listWaiters(q)).toEqual({ waiters: [{ ...base, files: 0, local: false, targets: ['box-a', 'box-b'] }], unreadable: 0 })
  })
})

describe("R6: the writer applies the reader's bounds and never cuts the list", () => {
  const write = (q: string, targets: string[]) => {
    const t = enterWaiting(q, { since: 1000, what: 'vitest run', kind: 'vitest', tree: 'tree-1', files: 2, local: true, targets })
    expect(t).not.toBeNull()
    tickets.push(t!)
    const { waiters, unreadable } = listWaiters(q)
    expect(unreadable, 'listed, not unreadable').toBe(0)
    expect(waiters).toHaveLength(1)
    // the WRITER's bound, not only the reader's: what is on disk
    const files = readdirSync(join(q, 'waiting')).filter((n) => n.startsWith('w-'))
    const disk = JSON.parse(readFileSync(join(q, 'waiting', files[0]!), 'utf8')) as Record<string, unknown>
    expect('targets' in disk, 'on disk as listed').toBe('targets' in waiters[0]!)
    return waiters[0]!
  }

  it('R6a: 65 short names: no targets', () => {
    const w = write(queue(), Array.from({ length: 65 }, (_, i) => `box-${i}`))
    expect('targets' in w).toBe(false)
    expect(w).toMatchObject({ files: 2, local: true })
  })

  it('R6b: one name of 256 bytes (128 two-byte characters): no targets', () => {
    expect('targets' in write(queue(), ['é'.repeat(128)])).toBe(false)
  })

  it('R6c: names that take the label past 4096 bytes: no targets', () => {
    // 40 names of 120 bytes each: within 64 names and 255 bytes a name, but 4800 bytes in all
    const w = write(queue(), Array.from({ length: 40 }, (_, i) => `${String(i).padStart(3, '0')}${'x'.repeat(117)}`))
    expect('targets' in w).toBe(false)
  })

  it('CONTROL: 64 short names are kept whole', () => {
    const names = Array.from({ length: 64 }, (_, i) => `box-${i}`)
    expect(write(queue(), names).targets).toEqual(names)
  })

  it('CONTROL: 3 names are kept, and a name of 255 bytes too', () => {
    const names = ['box-a', 'box-b', 'a'.repeat(255)]
    expect(write(queue(), names).targets).toEqual(names)
  })
})

describe('R7: files and rows of an older dvitest still read', () => {
  it('a waiter label with none of the new fields: listed, the new fields absent', () => {
    const q = queue()
    liveWaiter(q, base)
    expect(listWaiters(q)).toEqual({ waiters: [base], unreadable: 0 })
  })

  it('an in-flight label with no tree: listed, tree absent', () => {
    const q = queue()
    mkdirSync(join(q, 'remote'))
    const f = join(q, 'remote', 'r1.box.json')
    writeFileSync(f, `${JSON.stringify({ runId: 'r1', target: 'box', since: 5, files: 3 })}\n`)
    const h = tryKernelLock(f, { create: false })
    expect(h.kind).toBe('held')
    held.push(h as Extract<LockAnswer, { kind: 'held' }>)
    expect(listInFlight(q)).toEqual({ runs: [{ runId: 'r1', target: 'box', since: 5, files: 3 }], unreadable: 0 })
  })

  it('a hold row with an annotate result and no dvitest object: read as it is, no facts', () => {
    const q = queue()
    const old = { ts: new Date(2000).toISOString(), admitted: new Date(1000).toISOString(), heldS: 1, kind: 'vitest', tree: 'tree-1', pid: 1, load1: 0.5, slot: 'normal', result: 'x' }
    writeFileSync(join(q, 'holds.jsonl'), `${JSON.stringify(old)}\n`)
    const rows = readHolds(q, 0)
    expect(rows).toEqual([old])
    expect(rows[0]!.dvitest).toBeUndefined()
    expect(readAdmits(q, 0)).toEqual([])
  })
})

describe("R8: the reader's type of `dvitest` is the union a caller narrows", () => {
  it('a mixed-version journal: a factless row keeps its annotate scalar, a row with facts has the object', () => {
    const q = queue()
    const row = { ts: new Date(2000).toISOString(), admitted: new Date(1000).toISOString(), heldS: 1, kind: 'vitest', tree: 'tree-1', pid: 1, load1: 0.5, slot: 'normal' }
    const lines = [{ ...row, dvitest: 'custom' }, { ...row, dvitest: { result: 'failed' } }, { ...row }]
    writeFileSync(join(q, 'holds.jsonl'), lines.map((l) => `${JSON.stringify(l)}\n`).join(''))
    const rows = readHolds(q, 0)
    expect(rows.map((r) => r.dvitest)).toEqual(['custom', { result: 'failed' }, undefined])
    const facts: (RunFacts | null)[] = []
    const users: string[] = []
    for (const r of rows) {
      const d = r.dvitest
      expectTypeOf(d).toEqualTypeOf<RunFacts | string | number | boolean | null | undefined>()
      if (typeof d === 'object' && d !== null) {
        expectTypeOf(d).toEqualTypeOf<RunFacts>()
        facts.push(d)
      } else if (typeof d === 'string') {
        expectTypeOf(d).toEqualTypeOf<string>()
        users.push(d)
      }
    }
    expect(facts).toEqual([{ result: 'failed' }])
    expect(users).toEqual(['custom'])
    const a = readAdmits(q, 0)[0]?.dvitest
    expectTypeOf(a).toEqualTypeOf<RunFacts | string | number | boolean | null | undefined>()
  })
})

describe('R9: a long `what` never takes the label past the reader\'s bound', () => {
  const onDisk = (q: string): string => {
    const files = readdirSync(join(q, 'waiting')).filter((n) => n.startsWith('w-'))
    return readFileSync(join(q, 'waiting', files[0]!), 'utf8')
  }

  it('a what of 5 KB: the label is at most 4096 bytes, the waiter listed, what cut, targets absent', () => {
    const q = queue()
    const what = `vitest run ${'x'.repeat(5000)}`
    const t = enterWaiting(q, { since: 1000, what, kind: 'vitest', tree: 'tree-1', files: 2, local: true, targets: ['box-a'] })
    expect(t).not.toBeNull()
    tickets.push(t!)
    expect(Buffer.byteLength(onDisk(q), 'utf8')).toBeLessThanOrEqual(4096)
    const { waiters, unreadable } = listWaiters(q)
    expect(unreadable).toBe(0)
    expect(waiters).toHaveLength(1)
    expect(waiters[0]).toMatchObject({ kind: 'vitest', tree: 'tree-1', files: 2, local: true })
    expect(waiters[0]!.what.startsWith('vitest run xxx')).toBe(true)
    expect(waiters[0]!.what.length).toBeLessThan(what.length)
  })

  it('a what of 5 KB of two-byte characters: still within 4096 bytes and listed', () => {
    const q = queue()
    const t = enterWaiting(q, { since: 1000, what: 'é'.repeat(2600), kind: 'vitest', tree: 'tree-1', local: true, targets: [] })
    tickets.push(t!)
    expect(Buffer.byteLength(onDisk(q), 'utf8')).toBeLessThanOrEqual(4096)
    expect(listWaiters(q).waiters).toHaveLength(1)
  })

  it('CONTROL: a short what is written whole, with its targets', () => {
    const q = queue()
    const t = enterWaiting(q, { since: 1000, what: 'vitest run a', kind: 'vitest', tree: 'tree-1', local: true, targets: ['box-a'] })
    tickets.push(t!)
    expect(listWaiters(q).waiters[0]).toMatchObject({ what: 'vitest run a', targets: ['box-a'] })
  })
})

describe('R10: the hold is timed at the first unlock', () => {
  it('releaseSlot(), then the clock moves, then release({ result }): one row, ts and heldS of the first unlock', async () => {
    const q = queue()
    let t = 1_000_000
    // the load sample after the unlock takes time too: it is not in the hold
    let sampling = false
    const a = await admit({ dir: q, budget: 1, ...quiet, now: () => t, probeLoad: () => ((t += sampling ? 5_000 : 0), 0.5) })
    t += 2_000
    sampling = true
    a.releaseSlot()
    sampling = false
    t += 60_000
    a.release({ result: 'passed' })
    const rows = raw(q, 'holds.jsonl')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ ts: new Date(1_002_000).toISOString(), heldS: 2, dvitest: { result: 'passed' } })
  })
})
