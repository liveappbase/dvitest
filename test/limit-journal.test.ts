// Pins THE LIMIT FACTS OF A JOURNAL ROW (queue/record.ts recordAdmit, the one row builder): they go
// in the row's `dvitest` facts object, which no annotate field can write:
// - maxInFlight, inFlightAtSend, sentAt, leftAt (integers), limitPick (a target name) and limitNotes
//   ({ target, why, at }) are written on a remote row and on a row with no remote part;
// - limitNotes keeps every distinct (target, why, at), once each, so an `unreadable` note survives a
//   later `full`; a note whose why or at is not one of ours, or whose target is not a target name,
//   is dropped; a value that is not an integer >= 0 is dropped;
// - CONTROL: an annotate field named maxInFlight (a plain top-level value) does not mark a row: the
//   row has no `dvitest` facts; an annotate `dvitest` is dropped on a row that has limit facts.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { recordAdmit } from '../src/queue/record.js'
import { cleanupFixtures, tempDir } from './support/fixture.js'

afterAll(cleanupFixtures)

const rows = (q: string) => readFileSync(join(q, 'admits.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
const write = (parts: Record<string, unknown>) => {
  const q = tempDir()
  recordAdmit(q, { budget: 1, kind: 'vitest', bypassed: false, ...parts } as never)
  return rows(q)[0]
}

describe('the limit facts of a row', () => {
  it('a remote row: every fact in dvitest, next to the run facts', () => {
    const r = write({ remote: { target: 'box-a', resultMs: 1000, result: 'passed' }, limit: { maxInFlight: 2, inFlightAtSend: 1, sentAt: 1700000000000, leftAt: 1700000001000, limitPick: 'box-a', limitNotes: [{ target: 'box-b', why: 'full', at: 'route' }] } })
    expect(r.dvitest).toEqual({ result: 'passed', maxInFlight: 2, inFlightAtSend: 1, sentAt: 1700000000000, leftAt: 1700000001000, limitPick: 'box-a', limitNotes: [{ target: 'box-b', why: 'full', at: 'route' }] })
  })
  it('a row with no remote part (a local admission) gets them too', () => {
    const r = write({ slot: 'normal', limit: { limitPick: 'box-a', limitNotes: [{ target: 'box-a', why: 'full', at: 'dispatch' }] } })
    expect(r.dvitest).toEqual({ limitPick: 'box-a', limitNotes: [{ target: 'box-a', why: 'full', at: 'dispatch' }] })
  })
  it('every distinct note once: an unreadable note survives a later full; repeats are folded', () => {
    const notes = [
      { target: 'box-a', why: 'unreadable', at: 'route' },
      { target: 'box-a', why: 'full', at: 'route' },
      { target: 'box-a', why: 'full', at: 'route' },
      { target: 'box-a', why: 'full', at: 'wait' },
    ]
    expect(write({ limit: { limitNotes: notes } }).dvitest.limitNotes).toEqual([notes[0], notes[1], notes[3]])
  })
  it('a note that is not ours, and a value that is not a count, are dropped', () => {
    const r = write({ limit: { maxInFlight: 1.5, inFlightAtSend: -1, sentAt: 'x', limitPick: 'a b', limitNotes: [{ target: 'box-a', why: 'busy', at: 'route' }, { target: 'box-a', why: 'full', at: 'later' }, { target: '../x', why: 'full', at: 'route' }, { target: 'box-a', why: 'lock', at: 'dispatch' }] } })
    expect(r.dvitest).toEqual({ limitNotes: [{ target: 'box-a', why: 'lock', at: 'dispatch' }] })
  })
  it('CONTROL: an annotate field named maxInFlight does not mark a row', () => {
    const r = write({ remote: { target: 'box-a', resultMs: 1000 }, fields: { maxInFlight: 2, inFlightAtSend: 0 } })
    expect(r.dvitest).toBeUndefined()
  })
  it('an annotate dvitest is dropped on a row that has limit facts', () => {
    const r = write({ slot: 'normal', fields: { dvitest: 'mine' }, limit: { limitPick: 'box-a' } })
    expect(r.dvitest).toEqual({ limitPick: 'box-a' })
  })
})

describe('one bound for a limit (1 to 1000)', () => {
  it('CONTROL: a maxInFlight of 1000 is kept on the row', () => {
    expect(write({ slot: 'normal', limit: { maxInFlight: 1000 } }).dvitest).toEqual({ maxInFlight: 1000 })
  })
  it('a maxInFlight of 1001 is no limit of ours: dropped, as the file drops it', () => {
    expect(write({ slot: 'normal', limit: { maxInFlight: 1001 } }).dvitest).toBeUndefined()
  })
})
