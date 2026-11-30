// Pins, at function level, what the plugin's admission does when vitest's hooks come in an order
// it does not rely on (cell 14): a globalSetup has run, or a dvitest worker has started, before
// the admission. It still admits (fail open), journals `late: true` and prints ONE warning line.
// Also: a queue module that cannot load lets the run go on, and says so once. In watch mode a
// rerun that took no slot does not make the next admitted rerun late (review P3-1). The public
// seam is bounded: an async annotate is awaited, and an annotate or a policy that never answers
// is cut after the seam bound, the run admitted and the error kind journaled (review P3-2).
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { QueueRun, type QueuePluginOptions, type RunDeps, type WorkerTracker } from '../src/plugin.js'
import { HELD_ENV, readAdmits } from '../src/queue/index.js'
import { cleanupFixtures, tempDir } from './support/fixture.js'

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
  const tracker: WorkerTracker = deps.tracker ?? { started: 0, stops: new Set() }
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

describe('P3-1: watch mode, a rerun that took no slot', () => {
  /** A first run that is bypassed (the slots folder is a file) and starts 2 workers. */
  async function bypassedFirstRun() {
    const h = harness({}, { watch: true })
    writeFileSync(join(h.dir, 'slots'), 'not a folder')
    await h.run.onTestRunStart(spec(2))
    h.tracker.started += 2
    await h.run.onTestRunEnd()
    rmSync(join(h.dir, 'slots'))
    expect(readAdmits(h.dir, 0), 'the first run was bypassed').toEqual([expect.objectContaining({ bypassed: true })])
    return h
  }

  it('the next rerun, which can use the queue, is not journaled late and prints no warning', async () => {
    const h = await bypassedFirstRun()
    await h.run.onTestRunStart(spec(1))
    const rows = readAdmits(h.dir, 0)
    expect(rows).toHaveLength(2)
    expect(rows[1]).toMatchObject({ bypassed: false, slot: 'normal', specs: 1 })
    expect(rows[1]!.late).toBeUndefined()
    expect(h.lines.filter((l) => l.includes('late'))).toEqual([])
    await h.run.onTestRunEnd()
  })

  it('CONTROL: a worker that starts after that run ended and before the next admission is still late', async () => {
    const h = await bypassedFirstRun()
    h.tracker.started += 1
    await h.run.onTestRunStart(spec(1))
    expect(readAdmits(h.dir, 0)[1]).toMatchObject({ late: true })
    expect(h.lines.filter((l) => l.includes('late'))).toHaveLength(1)
    await h.run.onTestRunEnd()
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
