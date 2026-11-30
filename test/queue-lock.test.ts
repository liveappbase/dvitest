// Pins the queue's lock and wait, each with contenders in their own processes: exclusion under a
// start barrier (cell 1), a dead holder's slot is free at once while a live one is kept (cell 2),
// the bounded wait takes the ONE overflow slot and never a held normal slot (cell 3), and the
// slot files are compatible with another project's copy of the same queue code (cell 5), so a
// machine running both queues on one directory stays bounded.
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { admit, readAdmits } from '../src/queue/index.js'
import { acquireSlot as otherAcquire } from './fixtures/compat/other-queue.mjs'
import { cleanupFixtures } from './support/fixture.js'
import { holder, kill, killChildren, probe, queueDir, race, sleep, slotFile, stamp, waiter, waitFor } from './support/queue.js'

afterEach(killChildren)
afterAll(cleanupFixtures)

const quiet = { heartbeatMs: 60_000, pollMs: 50, onLine: () => {} }

describe('cell 1: exclusion under a barrier', () => {
  it('6 contenders at budget 1, after a holder that was SIGKILLed: exactly one wins, 25 rounds', async () => {
    const dir = queueDir()
    const winners: number[] = []
    for (let round = 0; round < 25; round++) {
      // a crashed holder: its label stays in the slot file, its lock goes with it
      const crashed = await holder('dvitest', dir, { budget: 1 })
      expect(crashed.answer.held).toBe(true)
      await kill(crashed)
      winners.push(await race('dvitest', dir, 6, 1))
    }
    expect(winners).toEqual(Array(25).fill(1))
  }, 240_000)

  it('CONTROL: at budget 2 the same race has exactly two winners', async () => {
    const dir = queueDir()
    const winners: number[] = []
    for (let round = 0; round < 5; round++) winners.push(await race('dvitest', dir, 6, 2))
    expect(winners).toEqual(Array(5).fill(2))
  }, 120_000)
})

describe('cell 2: death frees', () => {
  it('SIGKILL the holder: a waiter is admitted within 1 s', async () => {
    const dir = queueDir()
    const h = await holder('dvitest', dir, { budget: 1 })
    let admittedAt = 0
    const waiting = admit({ dir, budget: 1, ...quiet }).then((a) => {
      admittedAt = Date.now()
      return a
    })
    await sleep(300)
    expect(admittedAt, 'still waiting while the holder lives').toBe(0)
    const killedAt = Date.now()
    await kill(h)
    const a = await waiting
    expect(a.slot).toBe('normal')
    expect(a.index).toBe(0)
    expect(admittedAt - killedAt).toBeLessThan(1000)
    a.release()
  })

  it('CONTROL: a live holder keeps it; the waiter is still waiting after 1.5 s', async () => {
    const dir = queueDir()
    await holder('dvitest', dir, { budget: 1 })
    const stop = new AbortController()
    const waiting = admit({ dir, budget: 1, ...quiet, signal: stop.signal })
    await sleep(1500)
    stop.abort()
    const a = await waiting
    expect(a.aborted).toBe(true)
    expect(a.slot).toBeNull()
  })
})

describe('cell 3: the bounded wait', () => {
  it('past maxWaitMs the waiter takes the overflow slot, never the normal slot a live holder has', async () => {
    const dir = queueDir()
    const h = await holder('dvitest', dir, { budget: 1, label: 'the live holder' })
    let done = false
    const waiting = admit({ dir, budget: 1, maxWaitMs: 800, ...quiet }).then((a) => {
      done = true
      return a
    })
    await sleep(500)
    expect(done, 'CONTROL: before the bound it waits').toBe(false)
    const a = await waiting
    expect(a.slot).toBe('overflow')
    expect(a.index).toBe(1)
    expect(probe(slotFile(dir, 'slot-0'))).toBe('held')
    expect(JSON.parse(stamp(slotFile(dir, 'slot-0'))).pid, 'slot-0 is still the live holder').toBe(h.pid)
    expect(probe(slotFile(dir, 'slot-1'))).toBe('held')
    const rows = readAdmits(dir, 0)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ forced: 'wait', slot: 'overflow', bypassed: false })
    a.release()
  })

  it('the overflow slot held too: past the bound it keeps waiting, and says the bound ran out', async () => {
    const dir = queueDir()
    await holder('dvitest', dir, { budget: 1 })
    await holder('dvitest', dir, { budget: 2, from: 1 })
    const lines: string[] = []
    const stop = new AbortController()
    const waiting = admit({ dir, budget: 1, maxWaitMs: 200, heartbeatMs: 100, pollMs: 50, onLine: (l) => lines.push(l), signal: stop.signal })
    await waitFor(() => lines.some((l) => l.includes('PAST THE')), 5000, 'the past-the-bound line')
    stop.abort()
    expect((await waiting).aborted).toBe(true)
  })
})

const STAMP = /^\{"pid":\d+,"since":\d+,"what":"[^"\n]*"\}\n$/

describe('cell 5: compatible with another copy of the queue on the same directory', () => {
  it('(a) a slot-0 held by the other code blocks a dvitest waiter at budget 1', async () => {
    const dir = queueDir()
    const other = await holder('other', dir, { budget: 1 })
    expect(other.answer).toMatchObject({ held: true, index: 0 })
    expect(stamp(slotFile(dir, 'slot-0'))).toMatch(STAMP)
    const stop = new AbortController()
    const waiting = admit({ dir, budget: 1, ...quiet, signal: stop.signal })
    await sleep(800)
    stop.abort()
    expect((await waiting).aborted).toBe(true)
    // CONTROL: once it is gone, dvitest takes slot-0 at once
    await kill(other)
    const a = await admit({ dir, budget: 1, ...quiet })
    expect(a).toMatchObject({ slot: 'normal', index: 0 })
    a.release()
  })

  it('(a) the reverse: a slot-0 held by dvitest blocks the other code; its stamp is the same format', async () => {
    const dir = queueDir()
    const mine = await holder('dvitest', dir, { budget: 1 })
    expect(mine.answer).toMatchObject({ held: true, index: 0 })
    expect(stamp(slotFile(dir, 'slot-0'))).toMatch(STAMP)
    expect(JSON.parse(stamp(slotFile(dir, 'slot-0'))).pid).toBe(mine.pid)
    expect(otherAcquire(dir, { budget: 1 })).toBeNull()
    // CONTROL
    await kill(mine)
    const s = otherAcquire(dir, { budget: 1 })
    expect(s?.index).toBe(0)
    s?.release()
  })

  it('(b) the ONE overflow is the same file: the other code holding slot-0 and slot-1 keeps a dvitest overflow waiter waiting', async () => {
    const dir = queueDir()
    await holder('other', dir, { budget: 1 })
    const overflow = await holder('other', dir, { budget: 2, from: 1 })
    expect(overflow.answer).toMatchObject({ held: true, index: 1 })
    const lines: string[] = []
    const stop = new AbortController()
    const waiting = admit({ dir, budget: 1, maxWaitMs: 200, heartbeatMs: 100, pollMs: 50, onLine: (l) => lines.push(l), signal: stop.signal })
    await waitFor(() => lines.some((l) => l.includes('PAST THE')), 5000, 'the past-the-bound line')
    stop.abort()
    expect((await waiting).aborted).toBe(true)
    // CONTROL: with the other overflow holder gone, the dvitest waiter takes slot-1
    await kill(overflow)
    const a = await admit({ dir, budget: 1, maxWaitMs: 100, ...quiet })
    expect(a).toMatchObject({ slot: 'overflow', index: 1 })
    a.release()
  })

  it('(b) the reverse: dvitest holding slot-0 and the overflow keeps the other code\'s forced call out', async () => {
    const dir = queueDir()
    await holder('dvitest', dir, { budget: 1 })
    const w = waiter(dir, 1, false, 100)
    await waitFor(() => w.out().includes('admitted'), 10_000, 'the dvitest overflow admission')
    expect(w.out()).toContain('admitted overflow 1')
    expect(otherAcquire(dir, { budget: 2, from: 1 })).toBeNull()
    // CONTROL
    await kill(w)
    const s = otherAcquire(dir, { budget: 2, from: 1 })
    expect(s?.index).toBe(1)
    s?.release()
  })

  it('(c) the other code past its bound takes slot-<budget>, never fast-0', async () => {
    const dir = queueDir()
    await holder('dvitest', dir, { budget: 1 })
    const s = otherAcquire(dir, { budget: 2, from: 1 })
    expect(s?.index).toBe(1)
    expect(probe(slotFile(dir, 'fast-0'))).toBe('absent')
    // CONTROL: fast-0 is a real slot dvitest uses: a small run takes it while slot-0 and slot-1 are held
    const a = await admit({ dir, budget: 1, small: true, ...quiet })
    expect(a).toMatchObject({ slot: 'fast' })
    expect(probe(slotFile(dir, 'fast-0'))).toBe('held')
    a.release()
    s?.release()
  })
})
