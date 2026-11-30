// Pins, at function level, what the plugin's admission does when vitest's hooks come in an order
// it does not rely on (cell 14): a globalSetup has run, or a dvitest worker has started, before
// the admission. It still admits (fail open), journals `late: true` and prints ONE warning line.
// Also: a queue module that cannot load lets the run go on, and says so once. The order check is
// made at the first admission of a start only: a later admission of the same start (a big run
// after a fast-lane run) is not late because of the earlier run's workers. Watch mode takes no
// slot: every start gets min(files, 2) workers and each run writes one row with its file count and
// how long it ran (round 3); the policy runs once, at the watch start, sees `watch: true` and can
// refuse there; no run of the watcher calls it (round 4). The public
// seam is bounded: an async annotate is awaited, and an annotate or a policy that never answers
// is cut after the seam bound, the run admitted and the error kind journaled (review P3-2).
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { QueueRun, type QueuePluginOptions, type RunDeps, type SeamContext, type WorkerTracker } from '../src/plugin.js'
import { acquireSlot, HELD_ENV, readAdmits, readHolds, type Slot } from '../src/queue/index.js'
import { cleanupFixtures, tempDir } from './support/fixture.js'
import { probe, sleep, slotFile } from './support/queue.js'

afterAll(cleanupFixtures)

// A cell that fails before it releases leaves the held marker in this process's env, and every
// later cell would then run as inherited: release every run after each cell.
const runs: QueueRun[] = []
afterEach(() => {
  for (const r of runs.splice(0)) r.close()
  delete process.env[HELD_ENV]
})

const spec = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ moduleId: `/x/f${i}.test.mjs`, project: { config: { maxWorkers: 4 } } })) as never[]

function harness(deps: Partial<RunDeps> = {}, o: { watch?: boolean; seam?: QueuePluginOptions } = {}) {
  const dir = tempDir()
  const lines: string[] = []
  const tracker: WorkerTracker = deps.tracker ?? { started: 0 }
  const run = new QueueRun({ config: { watch: o.watch === true } }, { queue: { dir, budget: 1, pollMs: 50 }, ...o.seam }, {
    tracker,
    globalSetupRan: () => false,
    out: (l) => lines.push(l),
    ...deps,
  })
  runs.push(run)
  return { dir, lines, tracker, run }
}

describe('cell 14: the hooks in the wrong order', () => {
  it('a globalSetup ran before the admission: admitted, journaled late, one warning', async () => {
    const h = harness({ globalSetupRan: () => true })
    await h.run.onTestRunStart(spec(2))
    const rows = readAdmits(h.dir, 0)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ late: true, slot: 'normal' })
    expect(h.lines.filter((l) => l.includes('late'))).toHaveLength(1)
    h.run.close()
  })

  it('a dvitest worker started before the admission: admitted, journaled late, one warning', async () => {
    // the plugin makes its QueueRun in configureVitest, before the pool exists: a worker that
    // starts too early starts after that and before the admission
    const h = harness()
    h.tracker.started += 1
    await h.run.onTestRunStart(spec(2))
    const rows = readAdmits(h.dir, 0)
    expect(rows[0]).toMatchObject({ late: true })
    expect(h.lines.filter((l) => l.includes('late'))).toHaveLength(1)
    h.run.close()
  })

  it('CONTROL: the right order: no late field, no warning', async () => {
    const h = harness()
    await h.run.onTestRunStart(spec(2))
    const rows = readAdmits(h.dir, 0)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.late).toBeUndefined()
    expect(h.lines).toEqual([])
    h.run.close()
  })
})

describe('fail open: the queue cannot load', () => {
  it('the run goes on, and it says so once over two runs', async () => {
    const h = harness({ loadQueue: async () => { throw new Error('no prebuild for this platform') } })
    await h.run.onTestRunStart(spec(2))
    await h.run.onTestRunStart(spec(2))
    expect(h.lines).toHaveLength(1)
    expect(h.lines[0]).toMatch(/queue unavailable \(no prebuild for this platform\).*running unqueued/)
    h.run.close()
  })
})

/** Another run of the machine holds this slot (in this process, on its own descriptor). */
const slots: Slot[] = []
afterEach(() => {
  for (const x of slots.splice(0)) x.release()
})
function hold(dir: string, o: { budget: number; fast?: boolean }): Slot {
  const x = acquireSlot(dir, { budget: o.budget, fast: o.fast, label: 'another run' })
  if (x === null || x.bypassed === true) throw new Error('could not take the slot for the cell')
  slots.push(x)
  return x
}

describe('the order check is made at the first admission only', () => {
  it('a later admission of the same start (a big run after a fast-lane run) is not late because of the earlier run\'s workers', async () => {
    const h = harness()
    const normal = hold(h.dir, { budget: 1 })
    await h.run.onTestRunStart(spec(2))
    // the fast-lane run starts its workers
    h.tracker.started += 2
    const big = h.run.onTestRunStart(spec(12))
    await sleep(100)
    normal.release()
    await big
    const rows = readAdmits(h.dir, 0)
    expect(rows.map((r) => r.slot)).toEqual(['fast', 'normal'])
    expect(rows[1]!.late).toBeUndefined()
    expect(h.lines.filter((l) => l.includes('late'))).toEqual([])
  })
})

/** n specs of ONE project, so a cell can read the project's worker count. */
function oneProject(maxWorkers: number) {
  const project = { config: { maxWorkers } }
  return { project, spec: (n: number) => Array.from({ length: n }, (_, i) => ({ moduleId: `/x/f${i}.test.mjs`, project })) as never[] }
}

describe('watch mode: no slot; the cap, the policy and one row per run', () => {
  it('three runs write three rows, each with its file count and how long it ran, and take no slot', async () => {
    const h = harness({}, { watch: true })
    const p = oneProject(4)
    for (const [n, ms] of [[1, 100], [2, 300], [3, 500]] as const) {
      await h.run.onTestRunStart(p.spec(n))
      await sleep(ms)
      await h.run.onTestRunEnd()
    }
    const rows = readAdmits(h.dir, 0)
    expect(rows.map((r) => r.specs)).toEqual([1, 2, 3])
    for (const r of rows) expect(r).toMatchObject({ kind: 'vitest', watch: true, unqueued: true, bypassed: false })
    for (const r of rows) expect(r.slot).toBeUndefined()
    const took = rows.map((r) => r.durationS as number)
    expect(took[0]).toBeGreaterThanOrEqual(0.1)
    expect(took[1]).toBeGreaterThanOrEqual(0.3)
    expect(took[2]).toBeGreaterThanOrEqual(0.5)
    expect(took[2]).toBeLessThan(1.5)
    expect(readHolds(h.dir, 0)).toEqual([])
    expect(['slot-0', 'fast-0'].map((n) => probe(slotFile(h.dir, n))).filter((x) => x === 'held')).toEqual([])
    expect(process.env[HELD_ENV]).toBeUndefined()
    expect(h.lines.filter((l) => l.includes('watch mode is not queued')), 'one line').toHaveLength(1)
  })

  it('a run that starts while another runs is timed from that run\'s end, not from its own start', async () => {
    const h = harness({}, { watch: true })
    const p = oneProject(4)
    await h.run.onTestRunStart(p.spec(2))
    await sleep(300)
    // vitest runs the second run after the first one has ended
    await h.run.onTestRunStart(p.spec(1))
    await sleep(300)
    await h.run.onTestRunEnd()
    await sleep(100)
    await h.run.onTestRunEnd()
    const took = readAdmits(h.dir, 0).map((r) => r.durationS as number)
    expect(took[0]).toBeGreaterThanOrEqual(0.6)
    // it ran for 0.1 s after the first one's end; timed from its own start it would be 0.4 s
    expect(took[1], 'the second run, from the first one\'s end').toBeLessThan(0.3)
  })

  it('the cap: every start sets min(files, 2) workers on its projects, whatever an earlier start set', async () => {
    const h = harness({}, { watch: true })
    const p = oneProject(4)
    const seen: number[] = []
    for (const n of [1, 5, 2, 12]) {
      await h.run.onTestRunStart(p.spec(n))
      seen.push(p.project.config.maxWorkers)
      await h.run.onTestRunEnd()
    }
    expect(seen).toEqual([1, 2, 2, 2])
  })

  it('CONTROL: run mode on a normal slot keeps the configured worker count', async () => {
    const h = harness()
    const p = oneProject(4)
    await h.run.onTestRunStart(p.spec(12))
    expect(p.project.config.maxWorkers).toBe(4)
  })

  it('a watch run calls no policy (round 4, P2-2): three runs, three rows, no call', async () => {
    let calls = 0
    const h = harness({}, { watch: true, seam: { policy: () => { calls++; return { refuse: 'never asked' } } } })
    for (const n of [1, 2, 3]) {
      await h.run.onTestRunStart(spec(n))
      await h.run.onTestRunEnd()
    }
    expect(calls).toBe(0)
    expect(readAdmits(h.dir, 0).map((r) => [r.specs, r.refused])).toEqual([[1, undefined], [2, undefined], [3, undefined]])
  })

  it('the watch start: the policy runs once, sees watch: true, and a refusal throws with one refused row, no slot', async () => {
    const seen: SeamContext[] = []
    const h = harness({}, { watch: true, seam: { policy: (_s, ctx) => { seen.push(ctx); return { refuse: 'no watch here' } } } })
    await expect(h.run.watchStart(spec(2))).rejects.toThrow('no watch here')
    expect(seen.map((c) => [c.watch, c.files])).toEqual([[true, 2]])
    expect(readAdmits(h.dir, 0)).toEqual([expect.objectContaining({ refused: true, refusal: 'no watch here', watch: true, specs: 2 })])
    expect(probe(slotFile(h.dir, 'slot-0'))).not.toBe('held')
  })

  it('CONTROL: the watch start with an admitting policy: no throw, no row', async () => {
    let calls = 0
    const h = harness({}, { watch: true, seam: { policy: () => { calls++; return 'admit' } } })
    await h.run.watchStart(spec(2))
    expect(calls).toBe(1)
    expect(readAdmits(h.dir, 0)).toEqual([])
  })
})

/** Resolves 'hung' if the promise has not settled in `ms`. */
const within = <T>(p: Promise<T>, ms: number) =>
  Promise.race([p.then(() => 'settled' as const), new Promise<'hung'>((r) => setTimeout(() => r('hung'), ms))])

const never = () => new Promise<never>(() => {})

describe('P3-2: the seam is bounded', () => {
  it('an async annotate is awaited: its fields are in the row', async () => {
    const h = harness({}, { seam: { annotate: async () => ({ team: 'web' }) } })
    await h.run.onTestRunStart(spec(2))
    const row = readAdmits(h.dir, 0)[0]!
    expect(row).toMatchObject({ team: 'web', slot: 'normal' })
    expect(row.annotateError).toBeUndefined()
    h.run.close()
  })

  it('an annotate that never answers: cut at the bound, the run admitted, the row names the kind', async () => {
    const h = harness({ seamMs: 200 }, { seam: { annotate: never } })
    expect(await within(h.run.onTestRunStart(spec(2)), 3000)).toBe('settled')
    expect(readAdmits(h.dir, 0)[0]).toMatchObject({ slot: 'normal', annotateError: 'TimeoutError' })
    h.run.close()
  })

  it('a policy that never answers: cut at the bound, the run admitted, one line, the row names the kind', async () => {
    const h = harness({ seamMs: 200 }, { seam: { policy: never } })
    expect(await within(h.run.onTestRunStart(spec(2)), 3000)).toBe('settled')
    expect(readAdmits(h.dir, 0)[0]).toMatchObject({ slot: 'normal', policyError: 'TimeoutError' })
    expect(h.lines.filter((l) => l.includes('policy'))).toHaveLength(1)
    h.run.close()
  })

  it('CONTROL: a policy that answers in time is not cut: an async refusal still refuses', async () => {
    const h = harness({ seamMs: 200 }, {
      seam: { policy: async () => { await new Promise((r) => setTimeout(r, 20)); return { refuse: 'not now' } } },
    })
    await expect(h.run.onTestRunStart(spec(2))).rejects.toThrow('not now')
    expect(readAdmits(h.dir, 0)).toEqual([expect.objectContaining({ refused: true, refusal: 'not now' })])
  })

  it('CONTROL: a fast policy that admits: no error kind, no line', async () => {
    const h = harness({ seamMs: 200 }, { seam: { policy: async () => 'admit' as const } })
    await h.run.onTestRunStart(spec(2))
    const row = readAdmits(h.dir, 0)[0]!
    expect(row).toMatchObject({ slot: 'normal' })
    expect(row.policyError).toBeUndefined()
    expect(h.lines).toEqual([])
    h.run.close()
  })
})
