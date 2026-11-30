// Pins the fast lane (cells 4 and 4b) with real vitest runs of the queue fixture, budget 1:
// a SMALL run (1 to 10 test files, counted from the specs vitest resolved) takes a free normal
// slot, else the separate slot file `fast-0`; a run that is not small never takes fast-0; and a
// run on the fast lane gets at most 2 workers, counted from the test files that ran at once. A run
// of NO test file takes no slot at all (round 4): it waits for nothing, and its row says specs 0.
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { cleanupFixtures, freshQueueFixture, maxConcurrent, runFixture, startFixture } from './support/fixture.js'
import { holder, kill, killChildren, probe, sleep, slotFile, waitFor } from './support/queue.js'
import { join } from 'node:path'

afterEach(killChildren)
afterAll(cleanupFixtures)

const many = (n: number) => Array.from({ length: n }, (_, i) => `many/f${String(i + 1).padStart(2, '0')}.test.mjs`)

/** A fixture whose slot-0 (the one normal slot at budget 1) is held by a big run elsewhere. */
async function busyFixture(queue: Record<string, unknown> = {}, test: Record<string, unknown> = {}) {
  const dir = freshQueueFixture({ opts: { queue: { budget: 1, pollMs: 50, ...queue } }, test })
  const q = join(dir, 'queue')
  const big = await holder('dvitest', q, { budget: 1, label: 'a big run' })
  expect(big.answer).toMatchObject({ held: true, index: 0 })
  return { dir, q, big }
}

describe('cell 4: the fast lane', () => {
  it('every normal slot held: a small run starts at once on fast-0', async () => {
    const { dir } = await busyFixture()
    const r = await runFixture(dir, { args: ['two/'] })
    expect(r.code).toBe(0)
    expect(r.intervals).toHaveLength(2)
    expect(r.admits).toHaveLength(1)
    expect(r.admits[0]).toMatchObject({ slot: 'fast', specs: 2, waitedS: 0, bypassed: false })
    expect(r.output).not.toContain('waiting for a slot')
  })

  it('every normal slot held: a big run waits, and never takes the free fast-0', async () => {
    const { dir, q, big } = await busyFixture()
    const run = startFixture(dir)
    await waitFor(() => run.output().includes('waiting for a slot'), 20_000, 'the waiting line')
    await sleep(1000)
    expect(probe(slotFile(q, 'fast-0')), 'fast-0 is not taken by the big run').not.toBe('held')
    expect(run.child.exitCode, 'the big run has not run').toBeNull()
    await kill(big)
    const r = await run.done
    expect(r.code).toBe(0)
    expect(r.intervals).toHaveLength(14)
    expect(r.admits[0]).toMatchObject({ slot: 'normal', specs: 14 })
  })

  // Not small: each decided from the specs vitest resolved, never from the argument's shape.
  // With slot-0 held and a short bound, a run that is not small ends on the overflow slot; a
  // small one ends on fast-0. So the journal row says which way each was decided.
  const NOT_SMALL: [string, string[], number][] = [
    ['11 named files', many(11), 11],
    ['a dir of 12 files', ['many/'], 12],
    ['a filter that matches 12 files', ['many'], 12],
    ['no argument (14 files)', [], 14],
  ]
  for (const [name, args, specs] of NOT_SMALL) {
    it(`not small: ${name}`, async () => {
      const { dir } = await busyFixture({ maxWaitMs: 300 })
      const r = await runFixture(dir, { args })
      expect(r.code).toBe(0)
      expect(r.admits[0]).toMatchObject({ slot: 'overflow', specs, forced: 'wait' })
    })
  }

  const SMALL: [string, string[], number][] = [
    ['10 named files', many(10), 10],
    ['a dir of 2 files', ['two/'], 2],
    ['one file', ['many/f07.test.mjs'], 1],
  ]
  for (const [name, args, specs] of SMALL) {
    it(`CONTROL, small: ${name}`, async () => {
      const { dir } = await busyFixture({ maxWaitMs: 300 })
      const r = await runFixture(dir, { args })
      expect(r.code).toBe(0)
      expect(r.admits[0]).toMatchObject({ slot: 'fast', specs })
    })
  }

  it('a free normal slot: a small run takes it and leaves the fast lane free', async () => {
    const dir = freshQueueFixture({ opts: { queue: { budget: 1, pollMs: 50 } } })
    const q = join(dir, 'queue')
    const run = startFixture(dir, { args: ['two/'], env: { DVT_SLEEP: '2000' } })
    await waitFor(() => probe(slotFile(q, 'slot-0')) === 'held', 20_000, 'the run to hold slot-0')
    expect(probe(slotFile(q, 'fast-0'))).not.toBe('held')
    const r = await run.done
    expect(r.code).toBe(0)
    expect(r.admits[0]).toMatchObject({ slot: 'normal', specs: 2 })
  })
})

describe('a run of no test file takes no slot (round 4, P2-1)', () => {
  // `vitest run --changed` with nothing changed, `vitest related x --run` with nothing related,
  // `--passWithNoTests` with no file: each runs nothing, so it waits for nothing
  it('slot-0 held elsewhere: it does not wait, takes no slot, and is journaled with specs 0', async () => {
    const { dir } = await busyFixture({ maxWaitMs: 5000 })
    const t0 = Date.now()
    const r = await runFixture(dir, { args: ['--passWithNoTests', 'no-such-file'] })
    expect(r.code, r.output).toBe(0)
    expect(r.admits).toEqual([expect.objectContaining({ kind: 'vitest', specs: 0, waitedS: 0, unqueued: true })])
    expect(r.admits[0]!.slot, 'no slot').toBeUndefined()
    expect(r.admits[0]!.forced).toBeUndefined()
    expect(r.holds).toEqual([])
    expect(r.output).not.toContain('waiting for a slot')
    expect(Date.now() - t0, 'it did not wait out the bound').toBeLessThan(5000)
  })

  it('CONTROL: one file in the same state takes fast-0 with no wait', async () => {
    const { dir } = await busyFixture({ maxWaitMs: 5000 })
    const r = await runFixture(dir, { args: ['many/f07.test.mjs'] })
    expect(r.code).toBe(0)
    expect(r.admits).toEqual([expect.objectContaining({ slot: 'fast', specs: 1, waitedS: 0 })])
  })

  it('CONTROL: 12 files in the same state wait (past a short bound: the overflow slot)', async () => {
    const { dir } = await busyFixture({ maxWaitMs: 300 })
    const r = await runFixture(dir, { args: ['many/'] })
    expect(r.code).toBe(0)
    expect(r.output).toContain('waiting for a slot')
    expect(r.admits).toEqual([expect.objectContaining({ slot: 'overflow', specs: 12, forced: 'wait' })])
  })
})

describe('cell 4b: the fast lane worker cap', () => {
  const SIX = many(6)

  it('a run on fast-0 runs at most 2 test files at once', async () => {
    const { dir } = await busyFixture({}, { maxWorkers: 4 })
    const r = await runFixture(dir, { args: SIX, env: { DVT_SLEEP: '800' } })
    expect(r.code).toBe(0)
    expect(r.admits[0]).toMatchObject({ slot: 'fast', specs: 6 })
    expect(r.intervals).toHaveLength(6)
    expect(maxConcurrent(r.intervals)).toBeLessThanOrEqual(2)
    expect(maxConcurrent(r.intervals)).toBeGreaterThanOrEqual(1)
  })

  it('CONTROL: the same files on a normal slot keep the configured worker count', async () => {
    const dir = freshQueueFixture({ opts: { queue: { budget: 1, pollMs: 50 } }, test: { maxWorkers: 4 } })
    const r = await runFixture(dir, { args: SIX, env: { DVT_SLEEP: '800' } })
    expect(r.code).toBe(0)
    expect(r.admits[0]).toMatchObject({ slot: 'normal', specs: 6 })
    expect(maxConcurrent(r.intervals)).toBeGreaterThanOrEqual(3)
  })
})
