// Pins a policy's refusal at function level (review round 2: P2-1, P2-2, and the two P3s on the
// seam). A refused run writes exactly ONE admits.jsonl row, marked `refused: true` with the
// message, with the annotate fields and the spec count, and no hold row; the row comes from the
// one row builder (recordAdmit) that also writes the admission, bypass and inherited rows. No
// setting gets a run past a refusal: a queue folder that is not absolute (DVITEST_QUEUE_DIR, the
// `queue.dir` option, no HOME), an empty DVITEST_QUEUE_DIR, DVITEST_CHILD=1, DVITEST_QUEUE_HELD=1,
// or a queue module that cannot load; the run is journaled whenever a journal folder is usable.
// CONTROL for each: an admitting policy lets the same run go on. The policy is told when a run is
// nested (`ctx.inherited`), so it can let a parent's nested run in.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import { QueueRun, type Decision, type QueuePluginOptions, type RunDeps, type SeamContext } from '../src/plugin.js'
import { HELD_ENV, readAdmits, readHolds } from '../src/queue/index.js'
import { cleanupFixtures, REPO, tempDir } from './support/fixture.js'
import { probe, slotFile } from './support/queue.js'

afterAll(cleanupFixtures)

const ENV = ['DVITEST_QUEUE_DIR', 'DVITEST_CHILD', HELD_ENV, 'HOME'] as const
let saved: Record<string, string | undefined> = {}
const runs: QueueRun[] = []
beforeEach(() => {
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]))
  delete process.env.DVITEST_QUEUE_DIR
  delete process.env.DVITEST_CHILD
  delete process.env[HELD_ENV]
})
afterEach(() => {
  for (const r of runs.splice(0)) r.close()
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
})

const spec = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ moduleId: `/x/f${i}.test.mjs`, project: { config: { maxWorkers: 4 } } })) as never[]

const refuse = (): Decision => ({ refuse: 'not now' })
const admitAll = (): Decision => 'admit'

function make(seam: QueuePluginOptions, deps: Partial<RunDeps> = {}) {
  const lines: string[] = []
  const run = new QueueRun({ config: { watch: false } }, seam, {
    tracker: { started: 0, stops: new Set() },
    globalSetupRan: () => false,
    out: (l) => lines.push(l),
    ...deps,
  })
  runs.push(run)
  return { run, lines }
}

describe('P2-1: a refusal is journaled, once, by the one row builder', () => {
  it('a refused run writes exactly one row marked refused, with the annotate fields and specs, and no hold row', async () => {
    const dir = tempDir()
    const { run } = make({ queue: { dir, budget: 1 }, annotate: () => ({ team: 'web' }), policy: refuse })
    await expect(run.onTestRunStart(spec(12))).rejects.toThrow('not now')
    const rows = readAdmits(dir, 0)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ refused: true, refusal: 'not now', kind: 'vitest', bypassed: false, budget: 1, team: 'web', specs: 12, waitedS: 0 })
    expect(rows[0]!.slot).toBeUndefined()
    expect(typeof rows[0]!.pid).toBe('number')
    expect(typeof rows[0]!.tree).toBe('string')
    expect(readHolds(dir, 0)).toEqual([])
    expect(probe(slotFile(dir, 'slot-0'))).not.toBe('held')
  })

  it('CONTROL: an admitting policy writes a normal row with no refusal mark', async () => {
    const dir = tempDir()
    const { run } = make({ queue: { dir, budget: 1 }, annotate: () => ({ team: 'web' }), policy: admitAll })
    await run.onTestRunStart(spec(12))
    const rows = readAdmits(dir, 0)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ slot: 'normal', team: 'web', specs: 12 })
    expect(rows[0]!.refused).toBeUndefined()
    expect(rows[0]!.refusal).toBeUndefined()
  })

  it('an annotate field cannot forge or clear the refusal mark', async () => {
    const dir = tempDir()
    const { run } = make({ queue: { dir, budget: 1 }, annotate: () => ({ refused: false, refusal: 'forged' }), policy: refuse })
    await expect(run.onTestRunStart(spec(2))).rejects.toThrow('not now')
    expect(readAdmits(dir, 0)[0]).toMatchObject({ refused: true, refusal: 'not now' })
    const ok = tempDir()
    await make({ queue: { dir: ok, budget: 1 }, annotate: () => ({ refused: true, refusal: 'forged' }) }).run.onTestRunStart(spec(2))
    expect(readAdmits(ok, 0)[0]!.refused).toBeUndefined()
  })

  it('every row of each kind has the same fields of the queue: admit, inherited, refused', async () => {
    const base = ['ts', 'waitedS', 'budget', 'load1', 'kind', 'bypassed', 'tree', 'pid', 'specs']
    const admitted = tempDir()
    await make({ queue: { dir: admitted, budget: 1 } }).run.onTestRunStart(spec(2))
    const refused = tempDir()
    await expect(make({ queue: { dir: refused, budget: 1 }, policy: refuse }).run.onTestRunStart(spec(2))).rejects.toThrow()
    runs.splice(0).forEach((r) => r.close())
    process.env[HELD_ENV] = '1'
    const inherited = tempDir()
    await make({ queue: { dir: inherited, budget: 1 } }).run.onTestRunStart(spec(2))
    for (const dir of [admitted, refused, inherited]) {
      const row = readAdmits(dir, 0)[0]!
      for (const k of base) expect(row, `${dir}: ${k}`).toHaveProperty(k)
    }
  })

  it('one builder: no module of src/ but record.ts writes an admission row', () => {
    // An admission row is the object with `waitedS` in it; record.ts's recordAdmit builds every one.
    const src = join(REPO, 'src')
    const files = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts'))
    const writers = files.filter((f) => /\bwaitedS\s*:/.test(readFileSync(join(src, f), 'utf8')))
    expect(writers).toEqual([join('queue', 'record.ts')])
    // CONTROL: the scan sees record.ts, so an empty answer is not a scan that read nothing
    expect(files).toContain(join('queue', 'record.ts'))
  })
})

describe('P2-2 and P3-R2b: no setting gets a run past a refusal', () => {
  const cases: { name: string; setup: () => { opts: QueuePluginOptions['queue']; journal: string | null }; deps?: Partial<RunDeps> }[] = [
    {
      name: 'DVITEST_QUEUE_DIR relative',
      setup: () => {
        process.env.DVITEST_QUEUE_DIR = 'rel/q'
        return { opts: { budget: 1 }, journal: null }
      },
    },
    {
      name: 'the queue.dir option relative',
      setup: () => ({ opts: { dir: 'rel/q', budget: 1 }, journal: null }),
    },
    {
      name: 'DVITEST_QUEUE_DIR empty (the HOME default is used)',
      setup: () => {
        const home = tempDir()
        process.env.HOME = home
        process.env.DVITEST_QUEUE_DIR = ''
        return { opts: { budget: 1 }, journal: join(home, '.dvitest', 'queue') }
      },
    },
    {
      name: 'DVITEST_QUEUE_DIR empty and no HOME',
      setup: () => {
        process.env.HOME = ''
        process.env.DVITEST_QUEUE_DIR = ''
        return { opts: { budget: 1 }, journal: null }
      },
    },
    {
      name: 'DVITEST_CHILD=1',
      setup: () => {
        process.env.DVITEST_CHILD = '1'
        const dir = tempDir()
        return { opts: { dir, budget: 1 }, journal: dir }
      },
    },
    {
      name: 'DVITEST_QUEUE_HELD=1',
      setup: () => {
        process.env[HELD_ENV] = '1'
        const dir = tempDir()
        return { opts: { dir, budget: 1 }, journal: dir }
      },
    },
    {
      name: 'a queue module that cannot load',
      setup: () => {
        const dir = tempDir()
        return { opts: { dir, budget: 1 }, journal: dir }
      },
      deps: { loadQueue: async () => { throw new Error('no prebuild for this platform') } },
    },
  ]

  for (const c of cases) {
    it(`${c.name}: a refusing policy stops the run, journaled when a folder is usable`, async () => {
      const { opts, journal } = c.setup()
      const { run } = make({ queue: opts, policy: refuse }, c.deps)
      await expect(run.onTestRunStart(spec(12))).rejects.toThrow('not now')
      if (journal !== null) expect(readAdmits(journal, 0)).toEqual([expect.objectContaining({ refused: true, refusal: 'not now', specs: 12 })])
    })

    it(`CONTROL: ${c.name}: an admitting policy lets the run go on`, async () => {
      const { opts, journal } = c.setup()
      const { run } = make({ queue: opts, policy: admitAll }, c.deps)
      await run.onTestRunStart(spec(12))
      if (journal !== null) for (const r of readAdmits(journal, 0)) expect(r.refused).toBeUndefined()
    })
  }

  it('DVITEST_CHILD=1: a nested run takes no slot of its own, and is journaled as inherited', async () => {
    process.env.DVITEST_CHILD = '1'
    const dir = tempDir()
    await make({ queue: { dir, budget: 1 } }).run.onTestRunStart(spec(2))
    expect(readAdmits(dir, 0)).toEqual([expect.objectContaining({ kind: 'vitest:inherited', bypassed: false, specs: 2 })])
    expect(probe(slotFile(dir, 'slot-0'))).not.toBe('held')
    expect(probe(slotFile(dir, 'fast-0'))).not.toBe('held')
  })

  it('the queue off: an admitting policy runs it unqueued, with the bypass line', async () => {
    const { run, lines } = make({ queue: { dir: 'rel/q', budget: 1 }, policy: admitAll })
    await run.onTestRunStart(spec(2))
    expect(lines.filter((l) => l.includes('running unqueued'))).toHaveLength(1)
  })
})

describe('P3-R2a: the policy is told when a run is nested', () => {
  async function seen(): Promise<SeamContext> {
    let ctx: SeamContext | undefined
    await make({ queue: { dir: tempDir(), budget: 1 }, policy: (_s, c) => { ctx = c; return 'admit' } }).run.onTestRunStart(spec(2))
    return ctx!
  }

  it('with DVITEST_QUEUE_HELD=1 ctx.inherited is true', async () => {
    process.env[HELD_ENV] = '1'
    expect((await seen()).inherited).toBe(true)
  })

  it('with DVITEST_CHILD=1 ctx.inherited is true', async () => {
    process.env.DVITEST_CHILD = '1'
    expect((await seen()).inherited).toBe(true)
  })

  it('CONTROL: without either ctx.inherited is false', async () => {
    expect((await seen()).inherited).toBe(false)
  })
})
