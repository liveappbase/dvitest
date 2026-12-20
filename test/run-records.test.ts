// Pins, at function level, the run facts the queue's records carry for a reader of the machine's
// state, with temp queue folders:
// - R1 a hold row says how the run ended in ONE nested object, `dvitest: { result }`, when the
//   release is given one; CONTROL: a release with no argument writes no `dvitest` key.
// - R2 a remote row: `dvitest: { result, targetRunS }` (the target's own run time, seconds to one
//   decimal); CONTROL: no run time, a negative one or NaN gives no `targetRunS`.
// - R3 THE NESTED OBJECT: annotate fields named `result` or `targetRunS` stay top-level on every row,
//   and the row's own facts are only in `dvitest`; an annotate field `dvitest` is dropped on a row
//   that carries facts and kept on one that does not. CONTROL: another field is kept on both. An
//   annotate `dvitest` that is an OBJECT (a JavaScript caller) is dropped on every row, never
//   written as facts (an admission row, a hold row with no facts); CONTROL a plain value is kept.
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
// - FF-B THE BOUNDARY: a release (and releaseSlot's writer, and a remote row) takes file facts as
//   NAMES and re-checks each one: only a canonical project name is written. A bad error name is
//   counted in `errorFilesMore`; one bad name or state in `files` drops the whole map (never a part
//   of it); `errorFilesMore` given is kept only as a positive safe integer. CONTROL: a good map is
//   written whole, keys sorted. An annotate field `files` / `errorFiles` stays top-level.
// - FF-C THE CUT, at the row: a map of 21 files is not written, 20 is; 25 error names are written
//   as the first 20 (sorted) and `errorFilesMore: 5`.
// - FF-B2 a remote row whose result is `error` keeps its result and metadata and has none of the
//   three file facts, even when given (CONTROL `failed` keeps them); the exported recordHold()
//   checks a row's facts as runFacts does, and never throws (FF-B3: a `dvitest` getter, or a
//   getter in its facts, that throws appends no row; CONTROL a valid row appends; FF-B3c a NaN
//   timestamp: no throw, `written: false`, no row; CONTROL a valid explicit one appends; FF-B3b the same
//   for recordAdmit()'s remote facts and fields: no row, `written: false`); a caller's end variable `{ result, files: 2 }` (a count,
//   as admit() takes) still compiles for release() and the row writer and writes no map, and a map
//   given as `fileStates` is written (type-level, checked by `npm run typecheck`).
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, expectTypeOf, it } from 'vitest'
import { acquireSlot, admit, enterWaiting, listInFlight, listWaiters, readAdmits, readHolds, recordAdmit, recordHold, tryKernelLock, type LockAnswer, type Slot } from '../src/queue/index.js'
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

  it('an annotate dvitest that is an OBJECT (a JavaScript caller) is dropped on every row, never written as facts; CONTROL a plain value is kept', () => {
    for (const [given, kept] of [[{ files: { '/etc/x': 'passed' } }, false], ['custom', true]] as const) {
      const q = queue()
      recordAdmit(q, { budget: 1, kind: 'vitest', bypassed: false, fields: { dvitest: given, other: 1 } as never })
      const row = raw(q, 'admits.jsonl')[0]!
      expect(row.other).toBe(1)
      if (kept) expect(row.dvitest, JSON.stringify(given)).toBe(given)
      else expect('dvitest' in row, JSON.stringify(given)).toBe(false)
    }
  })

  it('a hold row with an annotate dvitest object and no facts: no dvitest key (it is never read as facts)', async () => {
    const q = queue()
    const a = await admit({ dir: q, budget: 1, ...quiet, fields: { dvitest: { result: 'passed' }, other: 1 } as never })
    a.release()
    const row = raw(q, 'holds.jsonl')[0]!
    expect(row.other).toBe(1)
    expect('dvitest' in row).toBe(false)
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

describe('FF-B: the boundary re-checks every name it is given', () => {
  it("release({ result: 'failed', errorFiles: ['/etc/x', '../y', 'ok.test.ts'] }): only ok.test.ts, and errorFilesMore 2", async () => {
    const q = queue()
    const a = await admit({ dir: q, budget: 1, ...quiet })
    a.release({ result: 'failed', errorFiles: ['/etc/x', '../y', 'ok.test.ts'] })
    expect(raw(q, 'holds.jsonl')[0]!.dvitest).toEqual({ result: 'failed', errorFiles: ['ok.test.ts'], errorFilesMore: 2 })
  })

  const BAD = ['.', './a', 'a//b', 'a\\b', 'C:x', '/etc/x', 'a/', '../y', 'a/../b', 'a\0b', '']
  for (const bad of BAD) {
    it(`a files map with the name ${JSON.stringify(bad)}: no files at all; as an error name: counted`, async () => {
      const q = queue()
      const a = await admit({ dir: q, budget: 1, ...quiet })
      a.release({ result: 'passed', fileStates: { 'tests/a.test.ts': 'passed', [bad]: 'failed' }, errorFiles: [bad] })
      expect(raw(q, 'holds.jsonl')[0]!.dvitest).toEqual({ result: 'passed', errorFilesMore: 1 })
    })
  }

  it('a files map with a state that is not one of the six: no files', async () => {
    const q = queue()
    const a = await admit({ dir: q, budget: 1, ...quiet })
    a.release({ result: 'passed', fileStates: { 'tests/a.test.ts': 'passed', 'tests/b.test.ts': 'green' as never } })
    expect(raw(q, 'holds.jsonl')[0]!.dvitest).toEqual({ result: 'passed' })
  })

  it('CONTROL: a good map is written whole, keys sorted, every state word kept', async () => {
    const q = queue()
    const a = await admit({ dir: q, budget: 1, ...quiet })
    const files = { 'z/q.test.ts': 'queued', 'tests/a.test.ts': 'passed', 'tests/b.test.ts': 'failed', '..foo/c.test.ts': 'skipped', 'd.test.ts': 'pending', 'e.test.ts': 'mixed' } as const
    a.release({ result: 'failed', fileStates: files })
    const row = raw(q, 'holds.jsonl')[0]!
    expect(row.dvitest).toEqual({ result: 'failed', files })
    expect(Object.keys((row.dvitest as { files: object }).files)).toEqual(Object.keys(files).sort())
  })

  it("releaseSlot()'s writer checks the same way", async () => {
    const q = queue()
    const a = await admit({ dir: q, budget: 1, ...quiet })
    a.releaseSlot()({ fileStates: { '/etc/passwd': 'passed' }, errorFiles: ['ok.test.ts', 'C:x'] })
    expect(raw(q, 'holds.jsonl')[0]!.dvitest).toEqual({ errorFiles: ['ok.test.ts'], errorFilesMore: 1 })
  })

  it('a remote row checks the same way; CONTROL its good map is written', () => {
    const q = queue()
    recordAdmit(q, { budget: 1, kind: 'vitest', bypassed: false, remote: { target: 'box', resultMs: 5000, result: 'failed', files: { '../x.test.ts': 'failed' }, errorFiles: ['../x.test.ts'] } })
    recordAdmit(q, { budget: 1, kind: 'vitest', bypassed: false, remote: { target: 'box', resultMs: 5000, result: 'failed', files: { 'tests/x.test.ts': 'failed' }, errorFiles: ['tests/x.test.ts'] } })
    expect(raw(q, 'admits.jsonl').map((r) => r.dvitest)).toEqual([
      { result: 'failed', errorFilesMore: 1 },
      { result: 'failed', files: { 'tests/x.test.ts': 'failed' }, errorFiles: ['tests/x.test.ts'] },
    ])
  })

  for (const more of [0, -1, 1.5, Number.NaN, '3', 2 ** 53]) {
    it(`errorFilesMore given as ${String(more)}: not written`, async () => {
      const q = queue()
      const a = await admit({ dir: q, budget: 1, ...quiet })
      a.release({ result: 'passed', errorFilesMore: more as never })
      expect(raw(q, 'holds.jsonl')[0]!.dvitest).toEqual({ result: 'passed' })
    })
  }

  it('CONTROL: errorFilesMore 3 is written, and the bad names given are added to it', async () => {
    const q = queue()
    const a = await admit({ dir: q, budget: 1, ...quiet })
    a.release({ errorFiles: ['../y'], errorFilesMore: 3 })
    expect(raw(q, 'holds.jsonl')[0]!.dvitest).toEqual({ errorFilesMore: 4 })
  })

  it('annotate fields named files and errorFiles stay top-level; the facts are only in dvitest', async () => {
    const q = queue()
    const a = await admit({ dir: q, budget: 1, ...quiet, fields: { files: 'mine', errorFiles: 2 } })
    a.release({ result: 'passed', fileStates: { 'a.test.ts': 'passed' } })
    expect(raw(q, 'holds.jsonl')[0]).toMatchObject({ files: 'mine', errorFiles: 2, dvitest: { result: 'passed', files: { 'a.test.ts': 'passed' } } })
  })
})

describe('FF-C: the cut, at the row', () => {
  const map = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`t/f${String(i).padStart(2, '0')}.test.ts`, 'passed' as const]))

  it('21 files: no files; CONTROL 20 files: all of them', async () => {
    for (const [n, written] of [[21, false], [20, true]] as const) {
      const q = queue()
      const a = await admit({ dir: q, budget: 1, ...quiet })
      a.release({ result: 'passed', fileStates: map(n) })
      expect(raw(q, 'holds.jsonl')[0]!.dvitest, `${n} files`).toEqual(written ? { result: 'passed', files: map(n) } : { result: 'passed' })
    }
  })

  it('25 error names: the first 20 (sorted) and errorFilesMore 5', async () => {
    const q = queue()
    const a = await admit({ dir: q, budget: 1, ...quiet })
    const names = Object.keys(map(25)).reverse()
    a.release({ result: 'failed', errorFiles: names })
    expect(raw(q, 'holds.jsonl')[0]!.dvitest).toEqual({ result: 'failed', errorFiles: names.slice().sort().slice(0, 20), errorFilesMore: 5 })
  })
})

describe('FF-B2: an error row, the exported hold writer, and the per-file input name', () => {
  it('a remote row with result error keeps its result and metadata and has no file facts, even when given; CONTROL failed keeps them', () => {
    for (const result of ['error', 'failed'] as const) {
      const q = queue()
      recordAdmit(q, { budget: 1, kind: 'vitest', bypassed: false, remote: { target: 'box', resultMs: 5000, waitMs: 1000, failed: 'no report', result, runMs: 1200, files: { 'tests/x.test.ts': 'failed' }, errorFiles: ['tests/x.test.ts'], errorFilesMore: 2 } })
      const row = raw(q, 'admits.jsonl')[0]!
      expect(row, result).toMatchObject({ remote: 'box', resultS: 5, targetWaitS: 1, remoteFailed: 'no report' })
      expect(row.dvitest, result).toEqual(result === 'error' ? { result: 'error', targetRunS: 1.2 } : { result: 'failed', targetRunS: 1.2, files: { 'tests/x.test.ts': 'failed' }, errorFiles: ['tests/x.test.ts'], errorFilesMore: 2 })
    }
  })

  it('recordHold() checks the facts it is given as runFacts does: a bad key drops the map, a bad error name is counted; CONTROL good facts are kept', () => {
    const row = { ts: new Date(2000).toISOString(), admitted: new Date(1000).toISOString(), heldS: 1, kind: 'vitest', tree: 'tree-1', pid: 1, load1: 0.5, slot: 'normal' as const }
    const q = queue()
    recordHold(q, { ...row, dvitest: { result: 'failed', files: { 'ok.test.ts': 'passed', '../x.test.ts': 'failed' }, errorFiles: ['ok.test.ts', '/etc/x'], errorFilesMore: 1 } })
    recordHold(q, { ...row, dvitest: { result: 'failed', files: { 'ok.test.ts': 'passed', 'b.test.ts': 'failed' }, errorFiles: ['ok.test.ts'], errorFilesMore: 1 } })
    recordHold(q, { ...row, dvitest: { files: { '/etc/passwd': 'passed' } } })
    recordHold(q, { ...row, dvitest: 'custom' })
    expect(raw(q, 'holds.jsonl').map((r) => r.dvitest)).toEqual([
      { result: 'failed', errorFiles: ['ok.test.ts'], errorFilesMore: 2 },
      { result: 'failed', files: { 'b.test.ts': 'failed', 'ok.test.ts': 'passed' }, errorFiles: ['ok.test.ts'], errorFilesMore: 1 },
      undefined,
      'custom',
    ])
  })

  it('FF-B3: recordHold() never throws: a row whose dvitest getter throws, or whose facts object has a getter that throws, appends no row; CONTROL a valid row appends', () => {
    const row = { ts: new Date(2000).toISOString(), admitted: new Date(1000).toISOString(), heldS: 1, kind: 'vitest', tree: 'tree-1', pid: 1, load1: 0.5, slot: 'normal' as const }
    const q = queue()
    const throwing = Object.defineProperty({ ...row }, 'dvitest', {
      enumerable: true,
      get() {
        throw new Error('getter')
      },
    })
    const innerThrowing = {
      ...row,
      dvitest: Object.defineProperty({ result: 'failed' }, 'files', {
        enumerable: true,
        get() {
          throw new Error('getter')
        },
      }),
    }
    expect(() => recordHold(q, throwing)).not.toThrow()
    expect(() => recordHold(q, innerThrowing as never)).not.toThrow()
    recordHold(q, { ...row, dvitest: { result: 'passed' } })
    expect(raw(q, 'holds.jsonl').map((r) => r.dvitest)).toEqual([{ result: 'passed' }])
  })

  it('FF-B3b: recordAdmit() never throws either: remote facts or fields with a getter that throws append no row and say written false; CONTROL a valid row appends', () => {
    const q = queue()
    const getter = <T extends object>(o: T, key: string): T =>
      Object.defineProperty(o, key, {
        enumerable: true,
        get() {
          throw new Error('getter')
        },
      })
    const remote = getter({ target: 'box', resultMs: 1000, result: 'failed' as const }, 'files')
    let out: { written: boolean } | undefined
    expect(() => (out = recordAdmit(q, { budget: 1, kind: 'vitest', bypassed: false, remote }))).not.toThrow()
    expect(out?.written).toBe(false)
    expect(() => (out = recordAdmit(q, { budget: 1, kind: 'vitest', bypassed: false, fields: getter({}, 'x') }))).not.toThrow()
    expect(out?.written).toBe(false)
    expect(recordAdmit(q, { budget: 1, kind: 'vitest', bypassed: false, remote: { target: 'box', resultMs: 1000, result: 'passed' } }).written).toBe(true)
    expect(raw(q, 'admits.jsonl').map((r) => r.dvitest)).toEqual([{ result: 'passed' }])
  })

  it('FF-B3c: recordAdmit() with a timestamp that is not a time (NaN) does not throw, says written false and appends no row; CONTROL a valid explicit timestamp appends', () => {
    const q = queue()
    let out: { written: boolean } | undefined
    expect(() => (out = recordAdmit(q, { budget: 1, kind: 'vitest', bypassed: false, at: Date.parse('nope') }))).not.toThrow()
    expect(out?.written).toBe(false)
    expect(existsSync(join(q, 'admits.jsonl')) ? raw(q, 'admits.jsonl') : []).toEqual([])
    const at = Date.parse('2026-01-02T03:04:05.000Z')
    expect(recordAdmit(q, { budget: 1, kind: 'vitest', bypassed: false, at }).written).toBe(true)
    expect(raw(q, 'admits.jsonl').map((r) => r.ts)).toEqual(['2026-01-02T03:04:05.000Z'])
  })

  it('a legacy end variable with files: 2 compiles for release() and the row writer and writes no per-file fact; a map given as fileStates is written', async () => {
    // `files` is a count on admit(); a caller's end variable that carries one still compiles
    const end = { result: 'passed', files: 2 } as const
    const q1 = queue()
    ;(await admit({ dir: q1, budget: 1, ...quiet })).release(end)
    const q2 = queue()
    ;(await admit({ dir: q2, budget: 1, ...quiet })).releaseSlot()(end)
    const q3 = queue()
    ;(await admit({ dir: q3, budget: 1, ...quiet })).release({ result: 'failed', fileStates: { 'a.test.ts': 'failed' } })
    expect([q1, q2, q3].map((q) => raw(q, 'holds.jsonl')[0]!.dvitest)).toEqual([{ result: 'passed' }, { result: 'passed' }, { result: 'failed', files: { 'a.test.ts': 'failed' } }])
  })
})
