// Pins the fast lane (cells 4 and 4b) with real vitest runs of the queue fixture, budget 1:
// a SMALL run (1 to 10 test files, counted from the specs vitest resolved) takes a free normal
// slot, else the separate slot file `fast-0`; a run that is not small never takes fast-0; and a
// run on the fast lane gets at most 2 workers, counted from the test files that ran at once. A run
// of NO test file takes no slot at all (round 4): it waits for nothing, and its row says specs 0.
//
// A NESTED run under a fast-lane holder is capped too (round 5, P2): the marker says which kind of
// slot the ancestor holds (DVITEST_QUEUE_HELD=fast or =normal), and a nested run under `fast`, or
// under any value it does not know (the old `1` too), gets at most 2 workers, in-process (a
// globalSetup that starts vitest) and in a child process (the marker in its env). CONTROL: under
// `normal` the nested run keeps its own worker count.
import { writeFileSync } from 'node:fs'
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
    expect(r.heldEnv, 'the marker says the fast lane').toEqual(Array(6).fill('fast'))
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

describe('a nested run under a fast-lane holder is capped (round 5, P2)', () => {
  /** An outer run of ONE file whose globalSetup starts vitest in-process on a 12-file fixture of
   *  maxWorkers 8. With `busy`, slot-0 is held elsewhere, so the outer run takes fast-0. */
  async function nested(busy: boolean) {
    const o = { queue: { budget: 1, pollMs: 50, maxWaitMs: 4000 } }
    const inner = freshQueueFixture({ opts: o, test: { maxWorkers: 8 } })
    const outer = freshQueueFixture({ opts: o, test: { globalSetup: ['./nested-gs.mjs'] } })
    writeFileSync(join(outer, 'nested-gs.mjs'), [
      `import { startVitest } from 'vitest/node'`,
      `export default async function () {`,
      `  const v = await startVitest('test', ['many/'], { root: ${JSON.stringify(inner)}, config: ${JSON.stringify(join(inner, 'vitest.config.mjs'))}, watch: false, reporters: ['dot'] })`,
      `  await v.close()`,
      `}`,
    ].join('\n'))
    const q = join(outer, 'queue')
    const big = busy ? await holder('dvitest', q, { budget: 1, label: 'a big run' }) : null
    if (big !== null) expect(big.answer).toMatchObject({ held: true, index: 0 })
    const r = await runFixture(outer, { args: ['many/f07.test.mjs'], env: { DVT_SLEEP: '800' }, timeoutMs: 90_000 })
    expect(r.code, r.output).toBe(0)
    // the nested run's 12 files and the outer run's one (after the globalSetup: they never overlap)
    expect(r.intervals).toHaveLength(13)
    return r
  }

  it('in-process: under a fast-0 holder a nested 12-file run runs at most 2 files at once', async () => {
    const r = await nested(true)
    expect(r.admits.map((a) => [a.kind, a.slot])).toEqual([['vitest', 'fast'], ['vitest:inherited', undefined]])
    expect(new Set(r.heldEnv), 'the marker the nested workers saw').toEqual(new Set(['fast']))
    expect(maxConcurrent(r.intervals)).toBeLessThanOrEqual(2)
  }, 120_000)

  it('CONTROL, in-process: under a normal-slot holder the nested run keeps its configured count', async () => {
    const r = await nested(false)
    expect(r.admits.map((a) => [a.kind, a.slot])).toEqual([['vitest', 'normal'], ['vitest:inherited', undefined]])
    expect(new Set(r.heldEnv)).toEqual(new Set(['normal']))
    expect(maxConcurrent(r.intervals)).toBeGreaterThan(2)
  }, 120_000)

  /** A run of 12 files, maxWorkers 8, in a child process whose env carries the marker. */
  async function child(marker: string) {
    const dir = freshQueueFixture({ opts: { queue: { budget: 1, pollMs: 50 } }, test: { maxWorkers: 8 } })
    const r = await runFixture(dir, { args: ['many/'], env: { DVITEST_QUEUE_HELD: marker, DVT_SLEEP: '800' } })
    expect(r.code, r.output).toBe(0)
    expect(r.intervals).toHaveLength(12)
    expect(r.admits).toEqual([expect.objectContaining({ kind: 'vitest:inherited', specs: 12 })])
    return r
  }

  it('a child process with DVITEST_QUEUE_HELD=fast runs at most 2 files at once', async () => {
    expect(maxConcurrent((await child('fast')).intervals)).toBeLessThanOrEqual(2)
  })

  it('a marker value it does not know (the old `1`) is capped the same way', async () => {
    expect(maxConcurrent((await child('1')).intervals)).toBeLessThanOrEqual(2)
  })

  it('CONTROL: a child process with DVITEST_QUEUE_HELD=normal keeps its configured count', async () => {
    expect(maxConcurrent((await child('normal')).intervals)).toBeGreaterThan(2)
  })
})

