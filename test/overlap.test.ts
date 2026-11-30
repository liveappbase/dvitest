// Pins two or more test-run STARTS in one vitest start, in run mode: the public API
// (vitest.runTestSpecifications / rerunTestSpecifications) and the UI's rerun button can start a
// run while another one runs or still waits, and vitest calls the new run's onTestRunStart before
// it waits for the running one. (Watch mode takes no slot: test/watch.test.ts.)
//
// - A run that starts while another waits JOINS that wait: one wait, one slot at most (a run
//   that is not small makes it a wait for a normal slot). close() aborts the wait.
// - A run that starts while its own QueueRun is in the queue (waits or holds) is not nested
//   (review round 3, P1-1): the DVITEST_QUEUE_HELD marker it set for its own workers is not a
//   parent's marker. A DIFFERENT QueueRun of the process that starts while another holds IS nested
//   (round 4, P1-1): a vitest instance an admitted run starts in its own process takes no slot. It
//   shares a normal slot; a run that is not small never runs while the only slot is fast-0, also
//   when its seam answered after a small run's wait won fast-0 (P2-1): it waits for a normal slot,
//   and fast-0 goes back once it has one.
// - In run mode the slot goes back at close (after the teardown and the workers' exits), whatever
//   the runs that started did: a refused last run leaks nothing (P1-2).
// CONTROLS: a run that is not overlapped holds its slot from its start until close; a marker set
// by a parent (no holder in this process) is still inherited; a second start of a QueueRun that
// still waits joins its wait, though another QueueRun of the process holds; a big run alone is admitted on a
// normal slot.
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { QueueRun, type QueuePluginOptions, type SeamContext } from '../src/plugin.js'
import { acquireSlot, HELD_ENV, readAdmits, readHolds, type Slot } from '../src/queue/index.js'
import { cleanupFixtures, fixtureEnv, freshQueueFixture, REPO, tempDir } from './support/fixture.js'
import { holder, kill, killChildren, probe, sleep, slotFile, waitFor } from './support/queue.js'

afterAll(cleanupFixtures)

const runs: QueueRun[] = []
const slots: Slot[] = []
afterEach(() => {
  for (const r of runs.splice(0)) r.close()
  for (const s of slots.splice(0)) s.release()
  delete process.env[HELD_ENV]
  killChildren()
})

const spec = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ moduleId: `/x/f${i}.test.mjs`, project: { config: { maxWorkers: 4 } } })) as never[]

function harness(o: { watch?: boolean; seam?: QueuePluginOptions } = {}) {
  const dir = tempDir()
  const lines: string[] = []
  const run = new QueueRun({ config: { watch: o.watch === true } }, { queue: { dir, budget: 1, pollMs: 20 }, ...o.seam }, {
    globalSetupRan: () => false,
    out: (l) => lines.push(l),
  })
  runs.push(run)
  return { dir, lines, run }
}

/** Another run of the machine holds this slot (in this process, on its own descriptor). */
function hold(dir: string, o: { budget: number; fast?: boolean }): Slot {
  const s = acquireSlot(dir, { budget: o.budget, fast: o.fast, label: 'another run' })
  if (s === null || s.bypassed === true) throw new Error('could not take the slot for the cell')
  slots.push(s)
  return s
}

const NAMES = ['slot-0', 'slot-1', 'fast-0'] as const
const heldNow = (dir: string) => NAMES.filter((n) => probe(slotFile(dir, n)) === 'held')

/** Samples which slots are held until stopped; `max(mine)` is the most this process held at once,
 *  given which slots the other runs held at that moment. */
function sampler(dir: string, others: () => string[]) {
  let max = 0
  let on = true
  const loop = (async () => {
    while (on) {
      const theirs = new Set(others())
      max = Math.max(max, heldNow(dir).filter((n) => !theirs.has(n)).length)
      await sleep(5)
    }
  })()
  return { stop: async () => { on = false; await loop; return max } }
}

const settled = <T>(p: Promise<T>, ms: number) =>
  Promise.race([p.then(() => 'settled' as const, () => 'settled' as const), sleep(ms).then(() => 'pending' as const)])

const waiting = (lines: string[]) => lines.filter((l) => l.includes('waiting for a slot')).length

describe('two starts while an admission waits (run mode)', () => {
  it('a small run that starts while a big run waits joins its wait: one slot at most, a normal slot, free after close', async () => {
    const h = harness()
    const other = hold(h.dir, { budget: 1 })
    let otherHolds = true
    const s = sampler(h.dir, () => (otherHolds ? ['slot-0'] : []))
    const big = h.run.onTestRunStart(spec(12))
    await waitFor(() => waiting(h.lines) > 0, 5000, 'the big run to wait')
    const small = h.run.onTestRunStart(spec(2))
    await sleep(200)
    other.release()
    otherHolds = false
    await Promise.all([big, small])
    await h.run.onTestRunEnd()
    await h.run.onTestRunEnd()
    h.run.close()
    const most = await s.stop()
    expect(most, 'the most slots this process held at once').toBeLessThanOrEqual(1)
    expect(heldNow(h.dir), 'after close: no slot held').toEqual([])
    expect(waiting(h.lines), 'one wait, not two').toBe(1)
    const admits = readAdmits(h.dir, 0)
    expect(admits).toHaveLength(1)
    // a run that is not small never takes the fast lane, also when a small run joined its wait
    expect(admits[0]).toMatchObject({ slot: 'normal' })
    expect(readHolds(h.dir, 0)).toHaveLength(1)
  })

  it('a big run that starts while a small run waits makes it a wait for a normal slot', async () => {
    const h = harness()
    const normal = hold(h.dir, { budget: 1 })
    const fast = hold(h.dir, { budget: 0, fast: true })
    const small = h.run.onTestRunStart(spec(2))
    await waitFor(() => waiting(h.lines) > 0, 5000, 'the small run to wait')
    const big = h.run.onTestRunStart(spec(12))
    await sleep(100)
    // the fast lane frees first: the big run must not take it
    fast.release()
    await sleep(200)
    expect(heldNow(h.dir), 'nothing taken: a big run waits for a normal slot').toEqual(['slot-0'])
    normal.release()
    await Promise.all([small, big])
    expect(heldNow(h.dir)).toEqual(['slot-0'])
    expect(readAdmits(h.dir, 0)).toEqual([expect.objectContaining({ slot: 'normal' })])
    h.run.close()
    expect(heldNow(h.dir)).toEqual([])
  })

  it('close() during a wait aborts it: the start settles, no slot is taken after it, no admit row', async () => {
    const h = harness()
    const other = hold(h.dir, { budget: 1 })
    const start = h.run.onTestRunStart(spec(12))
    await waitFor(() => waiting(h.lines) > 0, 5000, 'the run to wait')
    h.run.close()
    expect(await settled(start, 2000), 'the waiting start settles after close').toBe('settled')
    other.release()
    await sleep(300)
    expect(heldNow(h.dir), 'no slot held after the close').toEqual([])
    expect(readAdmits(h.dir, 0)).toEqual([])
    expect(readHolds(h.dir, 0)).toEqual([])
  })

  it('close() while the policy is still answering: no slot, no marker, no admit row', async () => {
    const h = harness({ seam: { policy: async () => { await sleep(200); return 'admit' as const } } })
    const start = h.run.onTestRunStart(spec(2))
    await sleep(50)
    h.run.close()
    await start
    expect(heldNow(h.dir)).toEqual([])
    expect(process.env[HELD_ENV]).toBeUndefined()
    expect(readAdmits(h.dir, 0)).toEqual([])
  })

  it('CONTROL: a run that is not overlapped holds its slot from its start until close, also past its end', async () => {
    const h = harness()
    await h.run.onTestRunStart(spec(12))
    expect(heldNow(h.dir)).toEqual(['slot-0'])
    await h.run.onTestRunEnd()
    expect(heldNow(h.dir), 'run mode: still held after the run end (the teardown and the workers come later)').toEqual(['slot-0'])
    h.run.close()
    expect(heldNow(h.dir)).toEqual([])
    expect(readAdmits(h.dir, 0)).toHaveLength(1)
    expect(readHolds(h.dir, 0)).toHaveLength(1)
  })
})

describe('P1-1: a start while this process holds a slot is not nested', () => {
  it('the second start sees ctx.inherited false and writes no inherited row', async () => {
    const seen: SeamContext[] = []
    const h = harness({ seam: { policy: (_s, ctx) => { seen.push(ctx); return 'admit' } } })
    await h.run.onTestRunStart(spec(12))
    expect(process.env[HELD_ENV], 'the marker for this process\'s own workers').toBe('1')
    await h.run.onTestRunStart(spec(12))
    expect(seen.map((c) => c.inherited), 'neither start is nested').toEqual([false, false])
    expect(readAdmits(h.dir, 0).filter((r) => String(r.kind).includes('inherited')), 'no inherited row').toEqual([])
  })

  it('CONTROL: a big run that starts while a big run holds a normal slot shares it: no wait, no second row, freed at close', async () => {
    const h = harness()
    await h.run.onTestRunStart(spec(12))
    await h.run.onTestRunStart(spec(12))
    expect(waiting(h.lines)).toBe(0)
    expect(heldNow(h.dir)).toEqual(['slot-0'])
    await h.run.onTestRunEnd()
    await h.run.onTestRunEnd()
    expect(heldNow(h.dir), 'held until close').toEqual(['slot-0'])
    h.run.close()
    expect(heldNow(h.dir)).toEqual([])
    expect(readAdmits(h.dir, 0)).toEqual([expect.objectContaining({ slot: 'normal', kind: 'vitest' })])
    expect(readHolds(h.dir, 0)).toHaveLength(1)
  })

  it('CONTROL: a marker a parent set (no holder in this process) is inherited', async () => {
    process.env[HELD_ENV] = '1'
    const seen: SeamContext[] = []
    const h = harness({ seam: { policy: (_s, ctx) => { seen.push(ctx); return 'admit' } } })
    await h.run.onTestRunStart(spec(12))
    expect(seen[0]!.inherited).toBe(true)
    expect(heldNow(h.dir)).toEqual([])
    expect(readAdmits(h.dir, 0)).toEqual([expect.objectContaining({ kind: 'vitest:inherited' })])
  })

  it('a run of more than 10 files never runs while the only slot is fast-0: it waits for a normal slot, then fast-0 goes back', async () => {
    const h = harness()
    const normal = hold(h.dir, { budget: 1 })
    await h.run.onTestRunStart(spec(2))
    expect(heldNow(h.dir), 'the small run is on the fast lane').toEqual(['slot-0', 'fast-0'])
    const big = h.run.onTestRunStart(spec(12))
    expect(await settled(big, 400), 'the big run does not run on fast-0').toBe('pending')
    normal.release()
    expect(await settled(big, 3000)).toBe('settled')
    expect(heldNow(h.dir), 'a normal slot, and fast-0 given back').toEqual(['slot-0'])
    const admits = readAdmits(h.dir, 0)
    expect(admits.map((r) => r.slot)).toEqual(['fast', 'normal'])
    expect(readHolds(h.dir, 0).map((r) => r.slot), 'the fast lane\'s hold row').toEqual(['fast'])
    h.run.close()
    expect(heldNow(h.dir)).toEqual([])
  })

  it('a DIFFERENT QueueRun that starts while another of this process holds is nested: inherited, no slot, no wait (round 4, P1-1)', async () => {
    const older = harness()
    await older.run.onTestRunStart(spec(12))
    expect(process.env[HELD_ENV]).toBe('1')
    const seen: SeamContext[] = []
    const newer = harness({ seam: { policy: (_s, ctx) => { seen.push(ctx); return 'admit' } } })
    // its own queue folder: the older run holds slot-0 of another one, so a newer run that queued
    // would take a slot here
    expect(await settled(newer.run.onTestRunStart(spec(12)), 1000)).toBe('settled')
    expect(seen.map((c) => c.inherited)).toEqual([true])
    expect(heldNow(newer.dir), 'no slot of its own').toEqual([])
    expect(readAdmits(newer.dir, 0)).toEqual([expect.objectContaining({ kind: 'vitest:inherited', waitedS: 0 })])
    expect(waiting(newer.lines)).toBe(0)
  })

  it('CONTROL: a second start of a QueueRun that still WAITS is not nested, though another QueueRun of this process holds', async () => {
    const h = harness()
    const normal = hold(h.dir, { budget: 1 })
    const first = h.run.onTestRunStart(spec(12))
    await waitFor(() => waiting(h.lines) > 0, 5000, 'the first start to wait')
    const sibling = harness()
    await sibling.run.onTestRunStart(spec(2))
    expect(process.env[HELD_ENV], 'the sibling holds, and set the marker').toBe('1')
    const second = h.run.onTestRunStart(spec(12))
    expect(await settled(second, 400), 'it joins the wait').toBe('pending')
    normal.release()
    expect(await settled(Promise.all([first, second]), 3000)).toBe('settled')
    expect(readAdmits(h.dir, 0).map((r) => [r.kind, r.slot])).toEqual([['vitest', 'normal']])
  })

  it('two QueueRuns of one process that both hold: a release keeps the marker while the other still holds', async () => {
    // both start before either holds, so neither is nested in the other
    const older = harness()
    const newer = harness()
    await Promise.all([older.run.onTestRunStart(spec(2)), newer.run.onTestRunStart(spec(2))])
    expect(heldNow(older.dir)).toEqual(['slot-0'])
    expect(heldNow(newer.dir)).toEqual(['slot-0'])
    expect(process.env[HELD_ENV]).toBe('1')
    older.run.close()
    expect(process.env[HELD_ENV], 'the newer run still holds its slot').toBe('1')
    // CONTROL: the last holder's release removes it
    newer.run.close()
    expect(process.env[HELD_ENV]).toBeUndefined()
  })
})

describe('P2-1: a big run whose seam answers after a small run\'s wait won fast-0', () => {
  it('it waits for a normal slot, never runs on fast-0, and its admission is journaled', async () => {
    const slow: QueuePluginOptions = { annotate: async (s) => { if (s.length > 10) await sleep(300); return {} } }
    const h = harness({ seam: slow })
    const normal = hold(h.dir, { budget: 1 })
    const fast = hold(h.dir, { budget: 0, fast: true })
    const small = h.run.onTestRunStart(spec(2))
    await waitFor(() => waiting(h.lines) > 0, 5000, 'the small run to wait')
    const big = h.run.onTestRunStart(spec(12))
    // the small run's wait wins fast-0 while the big run's seam still answers
    fast.release()
    await small
    expect(heldNow(h.dir)).toEqual(['slot-0', 'fast-0'])
    await sleep(500)
    expect(await settled(big, 100), 'the big run does not run on fast-0').toBe('pending')
    normal.release()
    expect(await settled(big, 3000)).toBe('settled')
    expect(heldNow(h.dir)).toEqual(['slot-0'])
    expect(readAdmits(h.dir, 0).map((r) => r.slot), 'the big run\'s admission is journaled').toEqual(['fast', 'normal'])
    h.run.close()
  })

  it('CONTROL: the big run alone with the same slow seam is admitted on a normal slot', async () => {
    const h = harness({ seam: { annotate: async () => { await sleep(300); return {} } } })
    await h.run.onTestRunStart(spec(12))
    expect(heldNow(h.dir)).toEqual(['slot-0'])
    expect(readAdmits(h.dir, 0)).toEqual([expect.objectContaining({ slot: 'normal' })])
  })
})

describe('P1-2: a refused last start leaks no slot', () => {
  /** A is admitted; B starts with a policy that refuses slowly; A ends; then B is refused. */
  async function refusedAfterEnd(watch: boolean) {
    let n = 0
    const h = harness({ watch, seam: { policy: async () => (++n === 2 ? (await sleep(200), { refuse: 'not now' }) : 'admit') } })
    await h.run.onTestRunStart(spec(2))
    const b = h.run.onTestRunStart(spec(2))
    await h.run.onTestRunEnd()
    await expect(b).rejects.toThrow('not now')
    return h
  }

  it('watch: no slot is held, before or after the refusal, and no hold row', async () => {
    const h = await refusedAfterEnd(true)
    expect(heldNow(h.dir)).toEqual([])
    expect(readHolds(h.dir, 0)).toEqual([])
    expect(readAdmits(h.dir, 0).filter((r) => r.refused === true)).toHaveLength(1)
  })

  it('run mode: the slot is held until close, then given back, with exactly one hold row', async () => {
    const h = await refusedAfterEnd(false)
    expect(heldNow(h.dir), 'run mode releases at close').toEqual(['slot-0'])
    h.run.close()
    expect(heldNow(h.dir)).toEqual([])
    expect(readHolds(h.dir, 0)).toHaveLength(1)
  })

  it('CONTROL: B admitted shares the slot: held after A\'s end, freed at close', async () => {
    const h = harness()
    await h.run.onTestRunStart(spec(2))
    const b = h.run.onTestRunStart(spec(2))
    await h.run.onTestRunEnd()
    await b
    expect(heldNow(h.dir)).toEqual(['slot-0'])
    await h.run.onTestRunEnd()
    h.run.close()
    expect(heldNow(h.dir)).toEqual([])
    expect(readHolds(h.dir, 0)).toHaveLength(1)
  })
})

describe('P1-1 in a real run: an API rerun of every file during a fast-lane run', () => {
  it('two projects: the rerun waits for a normal slot and ends with no groupOrder error', async () => {
    const dir = freshQueueFixture({ opts: { queue: { budget: 1, pollMs: 50 } }, projects: true, test: { maxWorkers: 4 } })
    const q = join(dir, 'queue')
    const normal = await holder('dvitest', q, { budget: 1, label: 'another run' })
    expect(normal.answer.held).toBe(true)
    const child = spawn(process.execPath, [join(REPO, 'test', 'support', 'api-rerun.mjs'), dir], {
      cwd: dir,
      env: fixtureEnv(dir, { DVT_SLEEP: '500' }),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { out += d })
    const closed = new Promise<number | null>((r) => child.on('close', (c) => r(c)))
    try {
      // the small run took fast-0; the rerun of every file must not run on it
      await waitFor(() => out.includes('waiting for a slot') || out.includes('RESULT'), 60_000, 'the rerun to wait, or the run to end')
      await kill(normal)
      expect(await closed).toBe(0)
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL')
    }
    const line = out.split('\n').find((l) => l.startsWith('RESULT '))
    expect(line, out).toBeDefined()
    const result = JSON.parse(line!.slice('RESULT '.length))
    expect(out).not.toContain("different 'maxWorkers'")
    expect(result.second).toEqual({ errors: [], modules: 14 })
    expect(readAdmits(q, 0).map((r) => [r.kind, r.slot])).toEqual([['vitest', 'fast'], ['vitest', 'normal']])
  }, 120_000)
})
