// Pins, at function level, what the plugin's admission does when vitest's hooks come in an order
// it does not rely on (cell 14): a globalSetup has run, or a dvitest worker has started, before
// the admission. It still admits (fail open), journals `late: true` and prints ONE warning line.
// Also: a queue module that cannot load lets the run go on, and says so once.
import { afterAll, describe, expect, it } from 'vitest'
import { QueueRun, type RunDeps, type WorkerTracker } from '../src/plugin.js'
import { readAdmits } from '../src/queue/index.js'
import { cleanupFixtures, tempDir } from './support/fixture.js'

afterAll(cleanupFixtures)

const spec = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ moduleId: `/x/f${i}.test.mjs`, project: { config: { maxWorkers: 4 } } })) as never[]

function harness(deps: Partial<RunDeps> = {}) {
  const dir = tempDir()
  const lines: string[] = []
  const tracker: WorkerTracker = { started: 0, stops: new Set() }
  const run = new QueueRun({ config: { watch: false } }, { queue: { dir, budget: 1, pollMs: 50 } }, {
    tracker,
    globalSetupRan: () => false,
    out: (l) => lines.push(l),
    ...deps,
  })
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
    const tracker: WorkerTracker = { started: 1, stops: new Set() }
    const h = harness({ tracker })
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
