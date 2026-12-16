// Pins, at function level, what the plugin's admission does when vitest's hooks come in an order
// it does not rely on (cell 14): a globalSetup has run, or a dvitest worker has started, before
// the admission. It still admits (fail open), journals `late: true` and prints ONE warning line.
// Also: a queue module that cannot load lets the run go on, and says so once. The order check is
// made at the first admission of a start only: a later admission of the same start (a big run
// after a fast-lane run) is not late because of the earlier run's workers. Watch mode takes no
// slot: every start gets min(files, 2) workers and each run writes one row with its file count and
// how long it ran (round 3). WATCH MODE MAKES NO POLICY CALL (round 6): not at the first run, not
// at a rerun, not at a new start (a config restart), not with `--standalone`; a refusing policy
// refuses nothing there, and every watch row says `policy: "skipped"`. CONTROL: the same policy in
// run mode is called once and its refusal throws. A nested run under a fast-lane marker (or one it
// does not know) gets the
// fast lane's cap; under `normal` it keeps its count (round 5, P2). The cap comes before the
// queue's settings are read: a throw from them, or a queue that is off, does not skip it (round 7,
// P3-1). The public
// seam is bounded: an async annotate is awaited, and an annotate or a policy that never answers
// is cut after the seam bound, the run admitted and the error kind journaled (review P3-2).
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { QueueRun, sayEnded, type QueuePluginOptions, type RunDeps, type RunHost, type SeamContext, type WorkerTracker } from '../src/plugin.js'
import { acquireSlot, HELD_ENV, readAdmits, readHolds, type Slot } from '../src/queue/index.js'
import { queueConfig } from '../src/queue/config.js'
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

function harness(deps: Partial<RunDeps> = {}, o: { watch?: boolean; standalone?: boolean; seam?: QueuePluginOptions } = {}) {
  const dir = tempDir()
  const lines: string[] = []
  const tracker: WorkerTracker = deps.tracker ?? { started: 0 }
  // vitest's own config has `standalone`; the queue reads none of it in watch mode
  const host: RunHost = { config: { watch: o.watch === true, standalone: o.standalone === true } as RunHost['config'] }
  const run = new QueueRun(host, { queue: { dir, budget: 1, pollMs: 50 }, ...o.seam }, {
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
    // no policy is set, and the row still says that no policy was asked
    for (const r of rows) expect(r).toMatchObject({ kind: 'vitest', watch: true, unqueued: true, bypassed: false, policy: 'skipped' })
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

  /** A counting policy that refuses every run. */
  function refuser() {
    const calls: SeamContext[] = []
    return { calls, seam: { policy: (_s: unknown, ctx: SeamContext) => { calls.push(ctx); return { refuse: 'no run here' } } } as QueuePluginOptions }
  }
  const skippedRows = (dir: string) => readAdmits(dir, 0).map((r) => [r.specs, r.refused, r.policy])

  it('a watch run makes no policy call (round 6): three runs of one start, no throw, three rows that say policy: "skipped"', async () => {
    const r = refuser()
    const h = harness({}, { watch: true, seam: r.seam })
    for (const n of [3, 1, 2]) {
      await h.run.onTestRunStart(spec(n))
      await h.run.onTestRunEnd()
    }
    expect(r.calls).toEqual([])
    expect(skippedRows(h.dir)).toEqual([[3, undefined, 'skipped'], [1, undefined, 'skipped'], [2, undefined, 'skipped']])
    expect(h.lines.filter((l) => l.includes('refused'))).toEqual([])
  })

  it('a new watch start (a config restart makes a new QueueRun) makes no call either', async () => {
    const r = refuser()
    for (let i = 0; i < 2; i++) {
      const h = harness({}, { watch: true, seam: r.seam })
      await h.run.onTestRunStart(spec(2))
      await h.run.onTestRunEnd()
      expect(skippedRows(h.dir)).toEqual([[2, undefined, 'skipped']])
    }
    expect(r.calls).toEqual([])
  })

  it('standalone: no run asks the policy, and every row says policy: "skipped"', async () => {
    const r = refuser()
    const h = harness({}, { watch: true, standalone: true, seam: r.seam })
    for (let i = 0; i < 2; i++) {
      await h.run.onTestRunStart(spec(1))
      await h.run.onTestRunEnd()
    }
    expect(r.calls).toEqual([])
    expect(skippedRows(h.dir)).toEqual([[1, undefined, 'skipped'], [1, undefined, 'skipped']])
  })

  it('CONTROL: the same policy in run mode is called exactly once, sees no `watch`, and its refusal throws with one refused row', async () => {
    const r = refuser()
    const h = harness({}, { seam: r.seam })
    await expect(h.run.onTestRunStart(spec(2))).rejects.toThrow('no run here')
    expect(r.calls).toHaveLength(1)
    expect(Object.keys(r.calls[0]!).sort()).toEqual(['files', 'inherited', 'small'])
    expect(readAdmits(h.dir, 0)).toEqual([expect.objectContaining({ refused: true, refusal: 'no run here', specs: 2 })])
    expect(readAdmits(h.dir, 0)[0]!.policy).toBeUndefined()
    expect(readAdmits(h.dir, 0)[0]!.watch).toBeUndefined()
    expect(probe(slotFile(h.dir, 'slot-0'))).not.toBe('held')
  })
})

describe('a nested run under the fast lane is capped (round 5, P2)', () => {
  for (const [marker, max] of [['fast', 2], ['1', 2], ['normal', 8]] as const) {
    it(`DVITEST_QUEUE_HELD=${marker}: a nested 12-file run of maxWorkers 8 gets ${max}${marker === 'normal' ? ' (CONTROL)' : ''}`, async () => {
      process.env[HELD_ENV] = marker
      const h = harness()
      const p = oneProject(8)
      await h.run.onTestRunStart(p.spec(12))
      expect(readAdmits(h.dir, 0)).toEqual([expect.objectContaining({ kind: 'vitest:inherited' })])
      expect(p.project.config.maxWorkers).toBe(max)
    })
  }

  // P3-1 (round 6): the nested cap holds no slot, so no release undoes it; the next run of the
  // same start restores the project's own count before it decides its own cap
  it('a later run of the same start under `normal` gets its own worker count back', async () => {
    const h = harness()
    const p = oneProject(8)
    process.env[HELD_ENV] = 'fast'
    await h.run.onTestRunStart(p.spec(12))
    expect(p.project.config.maxWorkers, 'under fast').toBe(2)
    process.env[HELD_ENV] = 'normal'
    await h.run.onTestRunStart(p.spec(12))
    expect(p.project.config.maxWorkers, 'under normal').toBe(8)
  })

  it('a later run of the same start after the marker is gone, on a path that holds no slot (the queue cannot load), gets its own worker count back', async () => {
    const h = harness({ loadQueue: async () => { throw new Error('no prebuild for this platform') } })
    const p = oneProject(8)
    process.env[HELD_ENV] = 'fast'
    await h.run.onTestRunStart(p.spec(12))
    expect(p.project.config.maxWorkers, 'under fast').toBe(2)
    delete process.env[HELD_ENV]
    await h.run.onTestRunStart(p.spec(12))
    expect(p.project.config.maxWorkers, 'no marker, unqueued').toBe(8)
  })

  // P3-1 (round 7): the cap comes before the queue's settings are read, so neither a throw from
  // them nor a queue that is off gets a nested run past it
  const throwing = { get dir(): string { throw new Error('the settings cannot be read') } }
  for (const [name, queue] of [['the queue settings throw', throwing], ['a relative queue.dir (the queue is off)', { dir: 'relative/queue' }]] as const) {
    for (const [marker, max] of [['fast', 2], ['normal', 8]] as const) {
      it(`${name}: DVITEST_QUEUE_HELD=${marker}: a nested 12-file run of maxWorkers 8 gets ${max}${marker === 'normal' ? ' (CONTROL)' : ''}`, async () => {
        process.env[HELD_ENV] = marker
        const h = harness({}, { seam: { queue } })
        const p = oneProject(8)
        await h.run.onTestRunStart(p.spec(12))
        expect(h.lines, 'the queue did not run').toEqual([expect.stringMatching(/queue unavailable|admission bypassed/)])
        expect(p.project.config.maxWorkers).toBe(max)
      })
    }
  }

  it('CONTROL: a later run of the same start under `fast` is still capped', async () => {
    const h = harness()
    const p = oneProject(8)
    process.env[HELD_ENV] = 'fast'
    for (let i = 0; i < 2; i++) {
      await h.run.onTestRunStart(p.spec(12))
      expect(p.project.config.maxWorkers, `run ${i + 1}`).toBe(2)
    }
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

// THE RUN RESULT ON THE HOLD ROW (step 4): what the plugin gives its slot's release. A fake queue
// module records each release's argument; its admit gives the fast lane to a small run and a
// normal slot to a big one, and a big run's admission waits for `gate` when one is set.
// - P1 one run that ended failed -> { result: 'failed' }; CONTROL passed.
// - P2 worst of the runs of one hold: failed > interrupted > passed.
// - P3 an unhandled error with reason passed -> failed; CONTROL dangerouslyIgnoreUnhandledErrors.
// - P4 a hold in which no run ended and none was left going (the fast lane given back while its run
//   goes on under the normal slot) -> no result.
// - P5 THE EXIT STATUS at the last release: a passed run with exit code 1 (a coverage threshold)
//   -> failed; 130 or another signal's code (Ctrl-C in `vitest run`: no run end) -> interrupted;
//   CONTROL exit 0 -> passed. An interrupted run with vitest's own exit code 1 stays interrupted
//   (P5c); with status 2 it is failed (P5d: the excuse is for 1 only).
// - P6 THE SWAP: the fast-lane release gets the runs that ended under it, and the normal hold
//   starts afresh.
// - P7 UNFINISHED: a run still going at the release -> interrupted; CONTROL every run ended.
// - W5 in the target role, `dvitest: ended <run>` comes once, AFTER the release returned, and only
//   when `started` was said; the whole order of a close and a second close is release, ended.
// - P8 THE ROW WAITS FOR VITEST TO HAVE CLOSED: the slot goes back at close, and the row is written
//   once the close promise resolves, with the exit status then (a teardown that threw sets 1 after
//   the onClose hooks): failed; CONTROL 0: passed. P8b the exit hook first: the row is written then,
//   with its code, once.
// - A1 the local wait gives admit() the run's file count (12, and 2 on the fast lane).
// - P9 a remote row after a merge that passed: exit 130 (Ctrl-C) gives "interrupted", as a hold row
//   does; CONTROL exit 1 gives "failed".
describe('the run result given to the release (step 4)', () => {
  type End = { result?: string } | undefined
  /** A fake queue module: each admission's release records its argument (`undefined` for none). */
  function fakeQueue(o: { gate?: Promise<void>; order?: string[] } = {}) {
    const released: { slot: string; end: End }[] = []
    const opts: Record<string, unknown>[] = []
    const mod = {
      admit: async (a: { small?: boolean }) => {
        opts.push(a as Record<string, unknown>)
        const slot = a.small === true ? 'fast' : 'normal'
        if (slot === 'normal' && o.gate !== undefined) await o.gate
        let freed = false
        let done = false
        // the slot goes back ('release' in the order), and the row is written once
        const free = () => {
          if (freed) return
          freed = true
          o.order?.push('release')
        }
        const write = (end?: End) => {
          if (done) return
          done = true
          released.push({ slot, end })
        }
        return {
          bypassed: false,
          aborted: false,
          waitedMs: 0,
          slot,
          index: slot === 'fast' ? -1 : 0,
          fd: -1,
          ts: null,
          release: (end?: End) => {
            free()
            write(end)
          },
          releaseSlot: () => {
            free()
            return write
          },
        }
      },
    }
    return { released, opts, loadQueue: async () => mod as never }
  }

  /** Run `fn` with process.exitCode set to `code`, and put the old value back. */
  async function withExit(code: number | undefined, fn: () => Promise<void> | void): Promise<void> {
    const saved = process.exitCode
    process.exitCode = code
    try {
      await fn()
    } finally {
      process.exitCode = saved
    }
  }

  const results = (r: { released: { slot: string; end: End }[] }) => r.released.map((x) => [x.slot, x.end?.result])

  it('P1: one run that ended failed -> failed; CONTROL passed -> passed', async () => {
    for (const reason of ['failed', 'passed']) {
      const q = fakeQueue()
      const h = harness({ loadQueue: q.loadQueue })
      await withExit(0, async () => {
        await h.run.onTestRunStart(spec(12))
        await h.run.onTestRunEnd(reason, [])
        h.run.close()
      })
      expect(results(q), reason).toEqual([['normal', reason]])
    }
  })

  it('P2: the worst of the runs of one hold', async () => {
    for (const [ends, worst] of [[['passed', 'failed'], 'failed'], [['failed', 'passed'], 'failed'], [['passed', 'interrupted'], 'interrupted'], [['interrupted', 'failed'], 'failed']] as const) {
      const q = fakeQueue()
      const h = harness({ loadQueue: q.loadQueue })
      await withExit(0, async () => {
        for (const reason of ends) {
          await h.run.onTestRunStart(spec(12))
          await h.run.onTestRunEnd(reason, [])
        }
        h.run.close()
      })
      expect(results(q), ends.join(' then ')).toEqual([['normal', worst]])
    }
  })

  it('P3: an unhandled error with reason passed -> failed; CONTROL dangerouslyIgnoreUnhandledErrors -> passed', async () => {
    for (const [ignore, want] of [[false, 'failed'], [true, 'passed']] as const) {
      const q = fakeQueue()
      const h = harness({ loadQueue: q.loadQueue })
      ;(h.run as unknown as { host: { config: Record<string, unknown> } }).host.config.dangerouslyIgnoreUnhandledErrors = ignore
      await withExit(0, async () => {
        await h.run.onTestRunStart(spec(12))
        await h.run.onTestRunEnd('passed', [new Error('unhandled')])
        h.run.close()
      })
      expect(results(q), `ignore ${ignore}`).toEqual([['normal', want]])
    }
  })

  it('P4: the fast lane given back while its run goes on: no result for that hold', async () => {
    let open = () => {}
    const q = fakeQueue({ gate: new Promise<void>((r) => (open = r)) })
    const h = harness({ loadQueue: q.loadQueue })
    await withExit(0, async () => {
      await h.run.onTestRunStart(spec(2))
      const big = h.run.onTestRunStart(spec(12))
      open()
      await big
      expect(results(q), 'the fast lane went back with no run ended under it').toEqual([['fast', undefined]])
      expect(q.released[0]!.end, 'no argument at all').toBeUndefined()
      await h.run.onTestRunEnd('passed', [])
      await h.run.onTestRunEnd('passed', [])
      h.run.close()
    })
    expect(results(q)).toEqual([['fast', undefined], ['normal', 'passed']])
  })

  it('P5: a passed run and exit code 1 (a coverage threshold) -> failed; CONTROL exit 0 -> passed', async () => {
    for (const [code, want] of [[1, 'failed'], [0, 'passed'], [undefined, 'passed']] as const) {
      const q = fakeQueue()
      const h = harness({ loadQueue: q.loadQueue })
      await withExit(undefined, async () => {
        await h.run.onTestRunStart(spec(12))
        await h.run.onTestRunEnd('passed', [])
        process.exitCode = code
        h.run.close()
      })
      expect(results(q), `exit ${code}`).toEqual([['normal', want]])
    }
  })

  it('P5b: exit status 130 (Ctrl-C) or 143 (SIGTERM) at close from the exit hook -> interrupted, with or without a run end', async () => {
    for (const code of [130, 143]) {
      for (const ended of [false, true]) {
        const q = fakeQueue()
        const h = harness({ loadQueue: q.loadQueue })
        await withExit(0, async () => {
          await h.run.onTestRunStart(spec(12))
          if (ended) await h.run.onTestRunEnd('passed', [])
          h.run.close(code)
        })
        expect(results(q), `exit ${code}, ended ${ended}`).toEqual([['normal', 'interrupted']])
      }
    }
  })

  it('CONTROL P5b: exit status 0 from the exit hook, the run ended passed -> passed; 1 -> failed', async () => {
    for (const [code, want] of [[0, 'passed'], [1, 'failed']] as const) {
      const q = fakeQueue()
      const h = harness({ loadQueue: q.loadQueue })
      await withExit(undefined, async () => {
        await h.run.onTestRunStart(spec(12))
        await h.run.onTestRunEnd('passed', [])
        h.run.close(code)
      })
      expect(results(q), `exit ${code}`).toEqual([['normal', want]])
    }
  })

  it('P5c: an interrupted run (--bail) with the exit code 1 vitest sets for it stays interrupted; a failed one stays failed', async () => {
    for (const [reason, want] of [['interrupted', 'interrupted'], ['failed', 'failed']] as const) {
      const q = fakeQueue()
      const h = harness({ loadQueue: q.loadQueue })
      await withExit(1, async () => {
        await h.run.onTestRunStart(spec(12))
        await h.run.onTestRunEnd(reason, [])
        h.run.close()
      })
      expect(results(q), reason).toEqual([['normal', want]])
    }
  })

  it('P5d: the --bail excuse is for status 1 only: an interrupted run with status 2 -> failed; CONTROL status 1 -> interrupted', async () => {
    for (const [status, want] of [[2, 'failed'], [1, 'interrupted']] as const) {
      const q = fakeQueue()
      const h = harness({ loadQueue: q.loadQueue })
      await withExit(status, async () => {
        await h.run.onTestRunStart(spec(12))
        await h.run.onTestRunEnd('interrupted', [])
        h.run.close()
      })
      expect(results(q), `status ${status}`).toEqual([['normal', want]])
    }
  })

  it('P8: THE ROW WAITS FOR VITEST TO HAVE CLOSED: the slot goes back at close, the result is read once it has (a teardown error sets 1 after the onClose hooks)', async () => {
    for (const [later, want] of [[1, 'failed'], [0, 'passed']] as const) {
      const order: string[] = []
      const q = fakeQueue({ order })
      const h = harness({ loadQueue: q.loadQueue })
      let closed = () => {}
      const settled = new Promise<void>((r) => (closed = r))
      await withExit(0, async () => {
        await h.run.onTestRunStart(spec(12))
        await h.run.onTestRunEnd('passed', [])
        h.run.close(undefined, settled)
        expect(order, 'the slot is back at close').toEqual(['release'])
        expect(q.released, 'no row before vitest has closed').toEqual([])
        process.exitCode = later
        closed()
        await settled
        await new Promise((r) => setImmediate(r))
      })
      expect(results(q), `exit ${later}`).toEqual([['normal', want]])
    }
  })

  it('P8b: the exit hook before vitest has closed: the row is written then, with the exit status, once', async () => {
    const q = fakeQueue()
    const h = harness({ loadQueue: q.loadQueue })
    let closed = () => {}
    const settled = new Promise<void>((r) => (closed = r))
    await withExit(0, async () => {
      await h.run.onTestRunStart(spec(12))
      await h.run.onTestRunEnd('passed', [])
      h.run.close(undefined, settled)
      h.run.close(1)
      expect(results(q)).toEqual([['normal', 'failed']])
      closed()
      await settled
      await new Promise((r) => setImmediate(r))
    })
    expect(results(q)).toEqual([['normal', 'failed']])
  })

  it('A1: the local wait gives admit the run\'s file count (the waiting file says it)', async () => {
    for (const n of [12, 2]) {
      const q = fakeQueue()
      const h = harness({ loadQueue: q.loadQueue })
      await withExit(0, async () => {
        await h.run.onTestRunStart(spec(n))
        h.run.close()
      })
      expect(q.opts.map((o) => o.files), `${n} files`).toEqual([n])
    }
  })

  it('P6: THE SWAP: a small run ended failed under the fast lane: the fast release gets failed, the normal hold starts afresh', async () => {
    let open = () => {}
    const q = fakeQueue({ gate: new Promise<void>((r) => (open = r)) })
    const h = harness({ loadQueue: q.loadQueue })
    await withExit(0, async () => {
      await h.run.onTestRunStart(spec(2))
      const big = h.run.onTestRunStart(spec(12))
      await h.run.onTestRunEnd('failed', [])
      open()
      await big
      await h.run.onTestRunEnd('passed', [])
      h.run.close()
    })
    expect(results(q)).toEqual([['fast', 'failed'], ['normal', 'passed']])
  })

  it('CONTROL P6: a small run that ended passed before the swap: passed, then passed', async () => {
    let open = () => {}
    const q = fakeQueue({ gate: new Promise<void>((r) => (open = r)) })
    const h = harness({ loadQueue: q.loadQueue })
    await withExit(0, async () => {
      await h.run.onTestRunStart(spec(2))
      const big = h.run.onTestRunStart(spec(12))
      await h.run.onTestRunEnd('passed', [])
      open()
      await big
      await h.run.onTestRunEnd('passed', [])
      h.run.close()
    })
    expect(results(q)).toEqual([['fast', 'passed'], ['normal', 'passed']])
  })

  it('P7: two runs started, one ended, exit 0: interrupted; CONTROL both ended: passed', async () => {
    for (const [ends, want] of [[1, 'interrupted'], [2, 'passed']] as const) {
      const q = fakeQueue()
      const h = harness({ loadQueue: q.loadQueue })
      await withExit(0, async () => {
        await h.run.onTestRunStart(spec(12))
        await h.run.onTestRunStart(spec(12))
        for (let i = 0; i < ends; i++) await h.run.onTestRunEnd('passed', [])
        h.run.close()
      })
      expect(results(q), `${ends} ended`).toEqual([['normal', want]])
    }
  })

  it('a run that went to a target: no hold, so no release (the remote row carries its result)', async () => {
    const q = fakeQueue()
    const h = harness({ loadQueue: q.loadQueue })
    h.run.markRemote({ target: 'box', resultMs: 1, rc: 0, fields: {}, cfg: null })
    await h.run.onTestRunStart(spec(12))
    await h.run.onTestRunEnd('passed', [])
    h.run.close()
    expect(q.released).toEqual([])
  })

  it('P9: a remote row after a merge that passed: exit 130 -> interrupted; CONTROL exit 1 -> failed', async () => {
    for (const [code, want] of [[130, 'interrupted'], [1, 'failed']] as const) {
      const h = harness()
      const dir = tempDir()
      h.run.markRemote({ target: 'box', resultMs: 1, rc: 0, fields: {}, cfg: queueConfig({ dir, budget: 1 }, {}) })
      await withExit(0, async () => {
        await h.run.onTestRunEnd('passed', [])
        h.run.close(code)
      })
      expect(readAdmits(dir, 0).map((a) => a.dvitest), `exit ${code}`).toEqual([{ result: want }])
    }
  })

  it('W5: `ended` is said after the release has returned, once, also when closed twice', async () => {
    const order: string[] = []
    const q = fakeQueue({ order })
    const h = harness({ loadQueue: q.loadQueue, sayEnded: () => order.push('ended') } as Partial<RunDeps>)
    await withExit(0, async () => {
      await h.run.onTestRunStart(spec(12))
      await h.run.onTestRunEnd('passed', [])
      h.run.close()
      h.run.close(0)
    })
    expect(order).toEqual(['release', 'ended'])
  })

  it('W5: sayEnded writes once, in the target role, after `started` was said; CONTROL no started, or not the target role: nothing', () => {
    const STARTED = Symbol.for('dvitest.startedSaid')
    const env = { DVITEST_ROLE: 'target', DVITEST_RUN: 'r9' }
    const out: string[] = []
    const g: Record<symbol, unknown> = { [STARTED]: true }
    sayEnded(env, (l) => out.push(l), g)
    sayEnded(env, (l) => out.push(l), g)
    expect(out).toEqual(['dvitest: ended r9\n'])
    const none: string[] = []
    sayEnded(env, (l) => none.push(l), {})
    sayEnded({ DVITEST_RUN: 'r9' }, (l) => none.push(l), { [STARTED]: true })
    sayEnded({ DVITEST_ROLE: 'target' }, (l) => none.push(l), { [STARTED]: true })
    expect(none).toEqual([])
  })
})
