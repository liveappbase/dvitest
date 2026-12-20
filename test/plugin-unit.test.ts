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
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { generateFileHash } from 'vitest/node'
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

function harness(deps: Partial<RunDeps> = {}, o: { watch?: boolean; standalone?: boolean; seam?: QueuePluginOptions; root?: string } = {}) {
  const dir = tempDir()
  const lines: string[] = []
  const tracker: WorkerTracker = deps.tracker ?? { started: 0 }
  // vitest's own config has `standalone`; the queue reads none of it in watch mode
  const host: RunHost = { config: { watch: o.watch === true, standalone: o.standalone === true, ...(o.root === undefined ? {} : { root: o.root }) } as RunHost['config'] }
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
// THE FILES OF THE RUNS (FF), what the release is given besides the result (names from the root):
// - FF-H1 two runs of one hold, `a` failed then `a` passed: `a` is `mixed`, and `b` of the second
//   run is added; CONTROL one ended run: its own facts.
// - FF-H2 THE SWAP: a run that ended before it goes to the fast row (with its named and unnamed
//   error), the big run that starts after it (no overlap) to the normal row, and the normal hold
//   starts empty (no error copied). FF-H3 the fast lane given back with no run ended: neither key
//   on the fast row; the later ends (two overlapping runs) give the normal row its result, no files.
// - FF-H4 exit 130 with no run end: `interrupted`, neither key. FF-H5 one run ended and the next
//   still open at the last release: neither key; and a run open at the final unlock whose end comes
//   before the deferred write: neither key. FF-H5c facts captured before vitest closed survive an
//   exit status of 1 (a teardown that threw) and of 0.
// - FF-F COMPLETE OR ABSENT: a run whose end does not cover every spec it started with (no module
//   at all: a globalSetup that threw; one file left out: a worker that never started), a module
//   that cannot be named (no root, a path outside it) or has a state vitest does not give, or more
//   than 20 files makes the whole hold's `files` absent, even when another run of it was good;
//   CONTROL two good runs: `files`. FF-F3 one run with the same file twice (two projects): two
//   states are `mixed`, one state is that state, and the module order does not change the row.
// - FF-E an unhandled error names a file only when its VITEST_TEST_PATH is a module of that run
//   (a stale timer naming another file is counted in `errorFilesMore`); an error in a file that
//   passed names it whatever the result; on a remote row too.
// - FF-C2 two runs of one hold with the same 25 error names: the row has 20 and errorFilesMore 5.
// - FF-R a remote row gets the merge end's files; a merge that never reached its end (close()
//   makes one up) gets neither key.
// - FF-F4 a runtime and a typecheck module of one file (two task ids): either one missing -> no
//   files; both with two states -> `mixed`, in either module order; one name toward the 20 cut.
// - OVERLAP MEANS UNKNOWN: a run that ENTERS its start (from the reporter entry) while another run
//   of the same start is starting or open makes every end unknown, a start then refused too, until
//   nothing is starting or open: no files on its hold, and its errors add nothing. FF-O1 X {a,b}
//   and Y {a} open on the fast lane, X ends with [a, b] and a named and an unnamed error, Y with
//   [a], then a swap: none of the three on the fast row; CONTROL the same runs and the same ends one
//   after the other: their files and both errors on the fast row; the normal row (the big run ends
//   under it) gets no error either way. FF-O2 a start
//   is starting from the reporter entry: B entering while A is open suppresses both runs' files,
//   also when B's annotate or policy resolves after A's end; CONTROL one after the other: their
//   files; a refused start clears its mark (alone before A: A's files; entering while A is open and
//   refused after A's end: the next big run still has its files). FF-H6 a bypassed run open together with
//   a slotted run, its end with a named and an unnamed error: the hold has none of the three;
//   CONTROL one after the other: the slotted run's files only (a bypassed run gives none).
//   FF-H7 two runs open at once, whichever ends first; FF-H8 a fast-lane run, a run waiting for a
//   normal slot and a run sharing the fast lane; FF-H10 two runs open, an end that matches neither
//   start or the second exactly: no files on any of their rows.
// - FF-S1 `slotted` is the run's OWN admission: a not-small run whose admission was bypassed while
//   the fast lane is held gives its files and its errors (a named and an unnamed one) to no row;
//   CONTROL it wins a normal slot: its files and errors there.
// - FF-F5 a module found by the task id whose path is not the spec's (two paths, one task id): no
//   files; CONTROL matching ids and paths: files. FF-F6 one file in both pools of an unnamed
//   project whose task ids collide (vitest's own hash): one module object, once or twice, covers
//   one spec only, so no files; CONTROL two distinct modules with two states: `mixed`.
// - FF-K1 PLACEHOLDER MODULES: `experimental.preParse` in the root config, browser mode in the root
//   config, in one project of the instance or in the run's own project, or a config that throws when
//   read: the hold has no files, its named and unnamed errors as usual; CONTROL both off: files.
//   FF-K1b the same on a remote row.
// - FF-H9 after a swap, an end with a named and an unnamed error, then the last unlock with the next
//   run open: none of the three; that run's end before the deferred write: still none; CONTROL
//   closed after both ends: all three.
describe('the run result given to the release (step 4)', () => {
  type End = { result?: string; fileStates?: Record<string, string>; errorFiles?: string[]; errorFilesMore?: number } | undefined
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

  // THE FILES OF THE RUNS (FF): a vitest root, test modules and specs as vitest gives them
  type Mod = { moduleId: string; project: { name: string }; state: () => string }
  const mod = (root: string, name: string, state: string, project = ''): Mod => ({ moduleId: join(root, name), project: { name: project }, state: () => state })
  const specs = (root: string, names: string[], project = '') => names.map((n) => ({ moduleId: join(root, n), project: { name: project, config: { maxWorkers: 4 } } })) as never[]
  const ends = (r: { released: { slot: string; end: End }[] }) => r.released.map((x) => [x.slot, x.end])
  const names = (n: number, dir = 't') => Array.from({ length: n }, (_, i) => `${dir}/f${String(i).padStart(2, '0')}.test.mjs`)
  const err = (path?: string) => Object.assign(new Error('unhandled'), path === undefined ? {} : { VITEST_TEST_PATH: path })

  it('FF-H1: two runs, a failed then a passed: a is mixed, b of the second run added; CONTROL one ended run: its facts', async () => {
    for (const both of [true, false]) {
      const root = tempDir()
      const q = fakeQueue()
      const h = harness({ loadQueue: q.loadQueue }, { root })
      await withExit(0, async () => {
        await h.run.onTestRunStart(specs(root, ['a.test.mjs']))
        await h.run.onTestRunEnd('failed', [], [mod(root, 'a.test.mjs', 'failed')])
        if (both) {
          await h.run.onTestRunStart(specs(root, ['a.test.mjs', 'b.test.mjs']))
          await h.run.onTestRunEnd('passed', [], [mod(root, 'a.test.mjs', 'passed'), mod(root, 'b.test.mjs', 'passed')])
        }
        h.run.close()
      })
      expect(ends(q), `two runs: ${both}`).toEqual([['fast', both ? { result: 'failed', fileStates: { 'a.test.mjs': 'mixed', 'b.test.mjs': 'passed' } } : { result: 'failed', fileStates: { 'a.test.mjs': 'failed' } }]])
    }
  })

  it('FF-H2: THE SWAP: a run that ended before it goes to the fast row with its named and unnamed error, the big run after it to the normal row, which starts empty (no error copied)', async () => {
    const root = tempDir()
    let open = () => {}
    const q = fakeQueue({ gate: new Promise<void>((r) => (open = r)) })
    const h = harness({ loadQueue: q.loadQueue }, { root })
    const big = names(12)
    await withExit(0, async () => {
      await h.run.onTestRunStart(specs(root, ['a.test.mjs', 'b.test.mjs']))
      await h.run.onTestRunEnd('failed', [err(join(root, 'b.test.mjs')), err()], [mod(root, 'a.test.mjs', 'failed'), mod(root, 'b.test.mjs', 'passed')])
      // the big run starts after the small one ended (no overlap) and waits for a normal slot
      const started = h.run.onTestRunStart(specs(root, big))
      open()
      await started
      await h.run.onTestRunEnd('passed', [], big.map((n) => mod(root, n, 'passed')))
      h.run.close()
    })
    expect(ends(q)).toEqual([
      ['fast', { result: 'failed', fileStates: { 'a.test.mjs': 'failed', 'b.test.mjs': 'passed' }, errorFiles: ['b.test.mjs'], errorFilesMore: 1 }],
      ['normal', { result: 'passed', fileStates: Object.fromEntries(big.map((n) => [n, 'passed'])) }],
    ])
  })

  it('FF-H3: the fast lane given back with no run ended: neither key on the fast row; the later ends of the two overlapping runs: the normal row has their result and no files', async () => {
    const root = tempDir()
    let open = () => {}
    const q = fakeQueue({ gate: new Promise<void>((r) => (open = r)) })
    const h = harness({ loadQueue: q.loadQueue }, { root })
    const big = names(12)
    await withExit(0, async () => {
      await h.run.onTestRunStart(specs(root, ['a.test.mjs']))
      const started = h.run.onTestRunStart(specs(root, big))
      open()
      await started
      expect(q.released[0]!.end, 'the fast row: no argument at all').toBeUndefined()
      await h.run.onTestRunEnd('passed', [], [mod(root, 'a.test.mjs', 'passed')])
      await h.run.onTestRunEnd('passed', [], big.map((n) => mod(root, n, 'skipped')))
      h.run.close()
    })
    expect(ends(q)).toEqual([
      ['fast', undefined],
      ['normal', { result: 'passed' }],
    ])
  })

  it('FF-H4: exit 130 with no run end: interrupted, and neither key', async () => {
    const root = tempDir()
    const q = fakeQueue()
    const h = harness({ loadQueue: q.loadQueue }, { root })
    await withExit(0, async () => {
      await h.run.onTestRunStart(specs(root, names(12)))
      h.run.close(130)
    })
    expect(ends(q)).toEqual([['normal', { result: 'interrupted' }]])
  })

  it('FF-H5: one run ended and the next still open at the last release: neither key; CONTROL both ended: the facts', async () => {
    for (const ended of [1, 2]) {
      const root = tempDir()
      const q = fakeQueue()
      const h = harness({ loadQueue: q.loadQueue }, { root })
      await withExit(0, async () => {
        await h.run.onTestRunStart(specs(root, ['a.test.mjs']))
        await h.run.onTestRunEnd('passed', [], [mod(root, 'a.test.mjs', 'passed')])
        await h.run.onTestRunStart(specs(root, ['b.test.mjs']))
        if (ended === 2) await h.run.onTestRunEnd('passed', [], [mod(root, 'b.test.mjs', 'passed')])
        h.run.close()
      })
      expect(ends(q), `${ended} ended`).toEqual([['fast', ended === 2 ? { result: 'passed', fileStates: { 'a.test.mjs': 'passed', 'b.test.mjs': 'passed' } } : { result: 'interrupted' }]])
    }
  })

  it('FF-H5b: a run open at the final unlock whose end comes before the deferred write: neither key', async () => {
    const root = tempDir()
    const q = fakeQueue()
    const h = harness({ loadQueue: q.loadQueue }, { root })
    let closed = () => {}
    const settled = new Promise<void>((r) => (closed = r))
    await withExit(0, async () => {
      await h.run.onTestRunStart(specs(root, ['a.test.mjs']))
      h.run.close(undefined, settled)
      await h.run.onTestRunEnd('passed', [], [mod(root, 'a.test.mjs', 'passed')])
      closed()
      await settled
      await new Promise((r) => setImmediate(r))
    })
    expect(q.released).toHaveLength(1)
    expect(q.released[0]!.end?.fileStates).toBeUndefined()
    expect(q.released[0]!.end).not.toHaveProperty('errorFiles')
  })

  it('FF-H5c: facts captured before vitest closed survive an exit status of 1 (a teardown that threw); CONTROL 0', async () => {
    for (const [later, want] of [[1, 'failed'], [0, 'passed']] as const) {
      const root = tempDir()
      const q = fakeQueue()
      const h = harness({ loadQueue: q.loadQueue }, { root })
      let closed = () => {}
      const settled = new Promise<void>((r) => (closed = r))
      await withExit(0, async () => {
        await h.run.onTestRunStart(specs(root, names(12)))
        await h.run.onTestRunEnd('passed', [], names(12).map((n) => mod(root, n, 'passed')))
        h.run.close(undefined, settled)
        process.exitCode = later
        closed()
        await settled
        await new Promise((r) => setImmediate(r))
      })
      expect(ends(q), `exit ${later}`).toEqual([['normal', { result: want, fileStates: Object.fromEntries(names(12).map((n) => [n, 'passed'])) }]])
    }
  })

  it('FF-F1: a run whose end does not cover every spec (a worker that never started left b out): no files; CONTROL it covers them', async () => {
    for (const covered of [false, true]) {
      const root = tempDir()
      const q = fakeQueue()
      const h = harness({ loadQueue: q.loadQueue }, { root })
      await withExit(0, async () => {
        await h.run.onTestRunStart(specs(root, ['a.test.mjs', 'b.test.mjs']))
        await h.run.onTestRunEnd('failed', [], [mod(root, 'a.test.mjs', 'passed'), ...(covered ? [mod(root, 'b.test.mjs', 'failed')] : [])])
        h.run.close()
      })
      expect(ends(q), `covered: ${covered}`).toEqual([['fast', covered ? { result: 'failed', fileStates: { 'a.test.mjs': 'passed', 'b.test.mjs': 'failed' } } : { result: 'failed' }]])
    }
  })

  it('FF-F1b: a globalSetup that threw (no module, one error with no file): no files, errorFilesMore 1', async () => {
    const root = tempDir()
    const q = fakeQueue()
    const h = harness({ loadQueue: q.loadQueue }, { root })
    await withExit(0, async () => {
      await h.run.onTestRunStart(specs(root, ['a.test.mjs']))
      await h.run.onTestRunEnd('failed', [err()], [])
      h.run.close()
    })
    expect(ends(q)).toEqual([['fast', { result: 'failed', errorFilesMore: 1 }]])
  })

  it('FF-F2: the first run has a file that cannot be named and the second is good: no files; CONTROL two good runs: files', async () => {
    for (const bad of [true, false]) {
      const root = tempDir()
      const q = fakeQueue()
      const h = harness({ loadQueue: q.loadQueue }, { root })
      const first = bad ? join(tempDir(), 'x.test.mjs') : join(root, 'x.test.mjs')
      await withExit(0, async () => {
        await h.run.onTestRunStart([{ moduleId: first, project: { name: '', config: { maxWorkers: 4 } } }] as never[])
        await h.run.onTestRunEnd('passed', [], [{ moduleId: first, project: { name: '' }, state: () => 'passed' }])
        await h.run.onTestRunStart(specs(root, ['a.test.mjs']))
        await h.run.onTestRunEnd('passed', [], [mod(root, 'a.test.mjs', 'passed')])
        h.run.close()
      })
      expect(ends(q), `bad: ${bad}`).toEqual([['fast', bad ? { result: 'passed' } : { result: 'passed', fileStates: { 'x.test.mjs': 'passed', 'a.test.mjs': 'passed' } }]])
    }
  })

  it('FF-F2b: no root, or a state vitest does not give: no files', async () => {
    for (const [root, state] of [[undefined, 'passed'], [tempDir(), 'weird']] as const) {
      const at = root ?? tempDir()
      const q = fakeQueue()
      const h = harness({ loadQueue: q.loadQueue }, root === undefined ? {} : { root })
      await withExit(0, async () => {
        await h.run.onTestRunStart(specs(at, ['a.test.mjs']))
        await h.run.onTestRunEnd('passed', [], [mod(at, 'a.test.mjs', state)])
        h.run.close()
      })
      expect(ends(q), `root ${root === undefined ? 'none' : 'given'}, state ${state}`).toEqual([['fast', { result: 'passed' }]])
    }
  })

  it('FF-F2c: a run of 21 files: no files; CONTROL 20 files: files', async () => {
    for (const n of [21, 20]) {
      const root = tempDir()
      const q = fakeQueue()
      const h = harness({ loadQueue: q.loadQueue }, { root })
      await withExit(0, async () => {
        await h.run.onTestRunStart(specs(root, names(n)))
        await h.run.onTestRunEnd('passed', [], names(n).map((x) => mod(root, x, 'passed')))
        h.run.close()
      })
      expect(ends(q), `${n} files`).toEqual([['normal', n === 20 ? { result: 'passed', fileStates: Object.fromEntries(names(n).map((x) => [x, 'passed'])) } : { result: 'passed' }]])
    }
  })

  it('FF-F3: one run with the same file in two projects: two states are mixed, one state is that state, whatever the module order', async () => {
    for (const [s1, s2, want] of [['passed', 'failed', 'mixed'], ['failed', 'failed', 'failed']] as const) {
      for (const reversed of [false, true]) {
        const root = tempDir()
        const q = fakeQueue()
        const h = harness({ loadQueue: q.loadQueue }, { root })
        const mods = [mod(root, 'a.test.mjs', s1, 'p1'), mod(root, 'a.test.mjs', s2, 'p2')]
        await withExit(0, async () => {
          await h.run.onTestRunStart([...specs(root, ['a.test.mjs'], 'p1'), ...specs(root, ['a.test.mjs'], 'p2')])
          await h.run.onTestRunEnd('failed', [], reversed ? mods.reverse() : mods)
          h.run.close()
        })
        expect(ends(q), `${s1}/${s2}, reversed ${reversed}`).toEqual([['fast', { result: 'failed', fileStates: { 'a.test.mjs': want } }]])
      }
    }
  })

  it('FF-E: an error in a file that passed names it (result failed); a stale timer naming a file not in the run is counted; an error with no file is counted', async () => {
    const root = tempDir()
    const q = fakeQueue()
    const h = harness({ loadQueue: q.loadQueue }, { root })
    await withExit(0, async () => {
      await h.run.onTestRunStart(specs(root, ['a.test.mjs', 'b.test.mjs']))
      await h.run.onTestRunEnd('passed', [err(join(root, 'b.test.mjs')), err(join(root, 'gone.test.mjs')), err()], [mod(root, 'a.test.mjs', 'passed'), mod(root, 'b.test.mjs', 'passed')])
      h.run.close()
    })
    expect(ends(q)).toEqual([['fast', { result: 'failed', fileStates: { 'a.test.mjs': 'passed', 'b.test.mjs': 'passed' }, errorFiles: ['b.test.mjs'], errorFilesMore: 2 }]])
  })

  it('FF-E2: dangerouslyIgnoreUnhandledErrors: passed, and the error file is still recorded', async () => {
    const root = tempDir()
    const q = fakeQueue()
    const h = harness({ loadQueue: q.loadQueue }, { root })
    ;(h.run as unknown as { host: { config: Record<string, unknown> } }).host.config.dangerouslyIgnoreUnhandledErrors = true
    await withExit(0, async () => {
      await h.run.onTestRunStart(specs(root, ['b.test.mjs']))
      await h.run.onTestRunEnd('passed', [err(join(root, 'b.test.mjs'))], [mod(root, 'b.test.mjs', 'passed')])
      h.run.close()
    })
    expect(ends(q)).toEqual([['fast', { result: 'passed', fileStates: { 'b.test.mjs': 'passed' }, errorFiles: ['b.test.mjs'] }]])
  })

  it('FF-C2: two runs of one hold with the same 25 error names: the row has 20 of them and errorFilesMore 5', async () => {
    const root = tempDir()
    const h = harness({}, { root })
    const all = names(25)
    await withExit(0, async () => {
      for (let i = 0; i < 2; i++) {
        await h.run.onTestRunStart(specs(root, all))
        await h.run.onTestRunEnd('failed', all.map((n) => err(join(root, n))), all.map((n) => mod(root, n, 'failed')))
      }
      h.run.close()
    })
    expect(readHolds(h.dir, 0).map((r) => r.dvitest)).toEqual([{ result: 'failed', errorFiles: all.slice(0, 20), errorFilesMore: 5 }])
  })

  it('FF-R: a remote row gets the merge end\'s files; an error naming a file that is not a module of the run is counted; CONTROL one that is: named', async () => {
    for (const named of [false, true]) {
      const root = tempDir()
      const h = harness({}, { root })
      const dir = tempDir()
      h.run.markRemote({ target: 'box', resultMs: 1, rc: 1, fields: {}, cfg: queueConfig({ dir, budget: 1 }, {}) })
      await withExit(0, async () => {
        await h.run.onTestRunStart(specs(root, ['a.test.mjs', 'b.test.mjs']))
        await h.run.onTestRunEnd('failed', [err(join(root, named ? 'b.test.mjs' : 'elsewhere.test.mjs'))], [mod(root, 'a.test.mjs', 'failed'), mod(root, 'b.test.mjs', 'queued')])
        h.run.close(1)
      })
      expect(readAdmits(dir, 0).map((a) => a.dvitest), `named: ${named}`).toEqual([{ result: 'failed', files: { 'a.test.mjs': 'failed', 'b.test.mjs': 'queued' }, ...(named ? { errorFiles: ['b.test.mjs'] } : { errorFilesMore: 1 }) }])
    }
  })

  it('FF-R2: a merge that never reached its end (close() makes one up): neither key', async () => {
    const root = tempDir()
    const h = harness({}, { root })
    const dir = tempDir()
    h.run.markRemote({ target: 'box', resultMs: 1, rc: 0, fields: {}, cfg: queueConfig({ dir, budget: 1 }, {}) })
    await withExit(0, async () => {
      await h.run.onTestRunStart(specs(root, ['a.test.mjs']))
      h.run.close(1)
    })
    const rows = readAdmits(dir, 0)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.dvitest).toBeUndefined()
  })

  // a runtime and a typecheck spec of one file in one project: vitest gives each its own task id
  const pooled = (root: string, name: string, pool: 'rt' | 'tc') => ({ moduleId: join(root, name), taskId: `${pool}:${name}`, project: { name: '', config: { maxWorkers: 4 } } })
  const pooledMod = (root: string, name: string, pool: 'rt' | 'tc', state: string) => ({ moduleId: join(root, name), id: `${pool}:${name}`, project: { name: '' }, state: () => state })

  it('FF-F4: a runtime and a typecheck module of one file: either one missing -> no files; both, two states -> mixed in either order; one name toward the cut', async () => {
    const cases: { what: string; mods: (root: string) => unknown[]; want: Record<string, string> | null }[] = [
      { what: 'runtime missing', mods: (r) => [pooledMod(r, 'a.test.ts', 'tc', 'passed')], want: null },
      { what: 'typecheck missing', mods: (r) => [pooledMod(r, 'a.test.ts', 'rt', 'passed')], want: null },
      { what: 'both, rt first', mods: (r) => [pooledMod(r, 'a.test.ts', 'rt', 'passed'), pooledMod(r, 'a.test.ts', 'tc', 'failed')], want: { 'a.test.ts': 'mixed' } },
      { what: 'both, tc first', mods: (r) => [pooledMod(r, 'a.test.ts', 'tc', 'failed'), pooledMod(r, 'a.test.ts', 'rt', 'passed')], want: { 'a.test.ts': 'mixed' } },
    ]
    for (const c of cases) {
      const root = tempDir()
      const q = fakeQueue()
      const h = harness({ loadQueue: q.loadQueue }, { root })
      await withExit(0, async () => {
        await h.run.onTestRunStart([pooled(root, 'a.test.ts', 'rt'), pooled(root, 'a.test.ts', 'tc')] as never[])
        await h.run.onTestRunEnd('passed', [], c.mods(root))
        h.run.close()
      })
      expect(ends(q), c.what).toEqual([['fast', c.want === null ? { result: 'passed' } : { result: 'passed', fileStates: c.want }]])
    }
    // 20 names, one of them in both pools: 21 modules, one name each
    const root = tempDir()
    const q = fakeQueue()
    const h = harness({ loadQueue: q.loadQueue }, { root })
    const twenty = names(20)
    await withExit(0, async () => {
      await h.run.onTestRunStart([...twenty.map((n) => pooled(root, n, 'rt')), pooled(root, twenty[0]!, 'tc')] as never[])
      await h.run.onTestRunEnd('passed', [], [...twenty.map((n) => pooledMod(root, n, 'rt', 'passed')), pooledMod(root, twenty[0]!, 'tc', 'passed')])
      h.run.close()
    })
    expect(ends(q)).toEqual([['normal', { result: 'passed', fileStates: Object.fromEntries(twenty.map((n) => [n, 'passed'])) }]])
  })

  /** A fake queue whose first admission is bypassed (the run goes on unqueued) and whose later ones
   *  are normal slots, given out once `gate` opens. */
  function bypassThenSlot(gate: Promise<void>) {
    const q = fakeQueue()
    let calls = 0
    const inner = q.loadQueue
    const loadQueue = async () => {
      const m = (await inner()) as unknown as { admit: (a: { small?: boolean }) => Promise<unknown> }
      return {
        admit: async (a: { small?: boolean }) => {
          calls += 1
          if (calls === 1) return { bypassed: true, aborted: false, waitedMs: 0, slot: null, index: -1, fd: -1, ts: null, release: () => {}, releaseSlot: () => () => {} }
          await gate
          return m.admit(a)
        },
      } as never
    }
    return { released: q.released, loadQueue }
  }

  it('FF-H6: a bypassed run open together with a slotted run, its end with a named and an unnamed error: the hold has none of the three; CONTROL one after the other: the slotted run\'s files only', async () => {
    for (const endsAfter of [false, true]) {
      const root = tempDir()
      let open = () => {}
      const q = bypassThenSlot(new Promise<void>((r) => (open = r)))
      const h = harness({ loadQueue: q.loadQueue }, { root })
      const first = names(12, 'one')
      const second = names(12, 'two')
      await withExit(0, async () => {
        await h.run.onTestRunStart(specs(root, first))
        const endFirst = () => h.run.onTestRunEnd('failed', [err(join(root, first[0]!)), err()], first.map((n) => mod(root, n, 'failed')))
        if (!endsAfter) await endFirst()
        const started = h.run.onTestRunStart(specs(root, second))
        open()
        await started
        if (endsAfter) await endFirst()
        await h.run.onTestRunEnd('passed', [], second.map((n) => mod(root, n, 'passed')))
        h.run.close()
      })
      const row = q.released.map((x) => [x.slot, x.end?.fileStates, x.end?.errorFiles, x.end?.errorFilesMore])
      expect(row, `ends after: ${endsAfter}`).toEqual([['normal', endsAfter ? undefined : Object.fromEntries(second.map((n) => [n, 'passed'])), undefined, undefined]])
    }
  })

  it('FF-H7: two complete runs open at once (their start hooks finish in reverse order): no files, whichever ends first', async () => {
    for (const xFirst of [true, false]) {
      const root = tempDir()
      const q = fakeQueue()
      // x's annotate is slow, so y's start finishes first
      const h = harness({ loadQueue: q.loadQueue }, { root, seam: { annotate: async (s) => (s.length === 1 ? sleep(60).then(() => ({})) : {}) } })
      await withExit(0, async () => {
        const x = h.run.onTestRunStart(specs(root, ['x.test.mjs']))
        const y = h.run.onTestRunStart(specs(root, ['y1.test.mjs', 'y2.test.mjs']))
        await Promise.all([x, y])
        const endX = () => h.run.onTestRunEnd('passed', [], [mod(root, 'x.test.mjs', 'failed')])
        const endY = () => h.run.onTestRunEnd('passed', [], [mod(root, 'y1.test.mjs', 'passed'), mod(root, 'y2.test.mjs', 'passed')])
        if (xFirst) {
          await endX()
          await endY()
        } else {
          await endY()
          await endX()
        }
        h.run.close()
      })
      expect(ends(q), `x first: ${xFirst}`).toEqual([['fast', { result: 'passed' }]])
    }
  })

  it('FF-H8: A on the fast lane, B waits for a normal slot, C shares the fast lane and ends before B: the runs overlap, so neither row has files, whether B is complete or not', async () => {
    for (const bComplete of [false, true]) {
      const root = tempDir()
      let open = () => {}
      const q = fakeQueue({ gate: new Promise<void>((r) => (open = r)) })
      const h = harness({ loadQueue: q.loadQueue }, { root })
      const big = names(12)
      // C's one file is also one of B's: paired with B's specs it would look complete
      const c = [big[0]!]
      await withExit(0, async () => {
        await h.run.onTestRunStart(specs(root, ['a.test.mjs']))
        const b = h.run.onTestRunStart(specs(root, big))
        await h.run.onTestRunStart(specs(root, c))
        await h.run.onTestRunEnd('passed', [], [mod(root, 'a.test.mjs', 'passed')])
        await h.run.onTestRunEnd('failed', [], [mod(root, c[0]!, 'failed')])
        open()
        await b
        await h.run.onTestRunEnd('passed', [], (bComplete ? big : big.slice(0, 11)).map((n) => mod(root, n, 'passed')))
        h.run.close()
      })
      expect(ends(q), `B complete: ${bComplete}`).toEqual([
        ['fast', { result: 'failed' }],
        ['normal', { result: 'passed' }],
      ])
    }
  })

  it('FF-H10: two runs open, an end that matches neither start exactly or one that matches the second exactly: unknown either way, so neither row has files', async () => {
    for (const whole of [false, true]) {
      const root = tempDir()
      let open = () => {}
      const q = fakeQueue({ gate: new Promise<void>((r) => (open = r)) })
      const h = harness({ loadQueue: q.loadQueue }, { root })
      const big = names(12)
      await withExit(0, async () => {
        await h.run.onTestRunStart(specs(root, ['a.test.mjs']))
        await h.run.onTestRunStart(specs(root, ['a.test.mjs', 'b.test.mjs', 'c.test.mjs']))
        // the second run's end: c left out (a worker that never started), or whole
        await h.run.onTestRunEnd('failed', [], [mod(root, 'a.test.mjs', 'failed'), mod(root, 'b.test.mjs', 'passed'), ...(whole ? [mod(root, 'c.test.mjs', 'passed')] : [])])
        const b = h.run.onTestRunStart(specs(root, big))
        open()
        await b
        await h.run.onTestRunEnd('passed', [], [mod(root, 'a.test.mjs', 'passed')])
        await h.run.onTestRunEnd('passed', [], big.map((n) => mod(root, n, 'passed')))
        h.run.close()
      })
      expect(ends(q), `whole: ${whole}`).toEqual([
        ['fast', { result: 'failed' }],
        ['normal', { result: 'passed' }],
      ])
    }
  })

  it('FF-H9: after a swap, an end with a named and an unnamed error, then the last unlock with the next run open: none of the three; its end before the deferred write: still none; CONTROL closed after both ends: all three', async () => {
    for (const mode of ['open', 'late-end', 'control'] as const) {
      const root = tempDir()
      let open = () => {}
      const q = fakeQueue({ gate: new Promise<void>((r) => (open = r)) })
      const h = harness({ loadQueue: q.loadQueue }, { root })
      const big = names(12)
      let closed = () => {}
      const settled = new Promise<void>((r) => (closed = r))
      await withExit(0, async () => {
        await h.run.onTestRunStart(specs(root, ['s.test.mjs']))
        await h.run.onTestRunEnd('passed', [], [mod(root, 's.test.mjs', 'passed')])
        const b = h.run.onTestRunStart(specs(root, big))
        open()
        await b
        await h.run.onTestRunEnd('failed', [err(join(root, big[0]!)), err()], big.map((n) => mod(root, n, 'passed')))
        // the next run shares the normal slot, and is open at the last unlock unless it ends first
        await h.run.onTestRunStart(specs(root, ['a.test.mjs']))
        const endA = () => h.run.onTestRunEnd('passed', [], [mod(root, 'a.test.mjs', 'passed')])
        if (mode === 'control') await endA()
        h.run.close(undefined, settled)
        if (mode === 'late-end') await endA()
        closed()
        await settled
        await new Promise((r) => setImmediate(r))
      })
      const last = q.released.at(-1)!
      expect(last.slot, mode).toBe('normal')
      const facts = [last.end?.fileStates, last.end?.errorFiles, last.end?.errorFilesMore]
      if (mode === 'control') expect(facts, mode).toEqual([{ 'a.test.mjs': 'passed', ...Object.fromEntries(big.map((n) => [n, 'passed'])) }, [big[0]!], 1])
      else expect(facts, mode).toEqual([undefined, undefined, undefined])
    }
  })

  it('FF-O1: OVERLAP MEANS UNKNOWN: X {a,b} and Y {a} open on the fast lane, X ends with [a, b] and a named and an unnamed error, Y with [a], then a swap: the fast row has none of the three; CONTROL the same runs and ends one after the other: their files and both errors; the normal row gets no error either way', async () => {
    for (const overlap of [true, false]) {
      const root = tempDir()
      let open = () => {}
      const q = fakeQueue({ gate: new Promise<void>((r) => (open = r)) })
      const h = harness({ loadQueue: q.loadQueue }, { root })
      const big = names(12)
      // the same complete ends in both arms: only the timing differs
      const endX = () => h.run.onTestRunEnd('passed', [err(join(root, 'a.test.mjs')), err()], [mod(root, 'a.test.mjs', 'passed'), mod(root, 'b.test.mjs', 'passed')])
      const endY = () => h.run.onTestRunEnd('passed', [], [mod(root, 'a.test.mjs', 'passed')])
      await withExit(0, async () => {
        await h.run.onTestRunStart(specs(root, ['a.test.mjs', 'b.test.mjs']))
        if (overlap) {
          await h.run.onTestRunStart(specs(root, ['a.test.mjs']))
          await endX()
          await endY()
        } else {
          await endX()
          await h.run.onTestRunStart(specs(root, ['a.test.mjs']))
          await endY()
        }
        const b = h.run.onTestRunStart(specs(root, big))
        open()
        await b
        // the big run ends under the normal slot: its row shows whether the swap carried an error
        await h.run.onTestRunEnd('passed', [], big.map((n) => mod(root, n, 'passed')))
        h.run.close()
      })
      expect(ends(q), `overlap: ${overlap}`).toEqual([
        ['fast', overlap ? { result: 'failed' } : { result: 'failed', fileStates: { 'a.test.mjs': 'passed', 'b.test.mjs': 'passed' }, errorFiles: ['a.test.mjs'], errorFilesMore: 1 }],
        ['normal', { result: 'passed', fileStates: Object.fromEntries(big.map((n) => [n, 'passed'])) }],
      ])
    }
  })

  it('FF-O2: a start counts as starting from the reporter entry: B entering while A is open suppresses both runs\' files even when B\'s annotate or policy resolves after A ends; CONTROL one after the other: their files; a refused start clears its mark', async () => {
    for (const mode of ['annotate-late', 'policy-late', 'sequential', 'refused-alone', 'refused-late'] as const) {
      const root = tempDir()
      let openB = () => {}
      const gateB = new Promise<void>((r) => (openB = r))
      let openNormal = () => {}
      const q = fakeQueue({ gate: new Promise<void>((r) => (openNormal = r)) })
      const isB = (s: readonly { moduleId: string }[]) => s[0]?.moduleId === join(root, 'b.test.mjs')
      const isR = (s: readonly { moduleId: string }[]) => s[0]?.moduleId === join(root, 'r.test.mjs')
      const seam: QueuePluginOptions = {
        annotate: async (s) => {
          if (mode === 'annotate-late' && isB(s as never)) await gateB
          return {}
        },
        policy: async (s) => {
          if (mode === 'policy-late' && isB(s as never)) await gateB
          if (isR(s as never)) {
            if (mode === 'refused-late') await gateB
            return { refuse: 'not this run' }
          }
          return 'admit'
        },
      }
      const h = harness({ loadQueue: q.loadQueue }, { root, seam })
      const big = names(12)
      await withExit(0, async () => {
        if (mode === 'refused-alone') await expect(h.run.onTestRunStart(specs(root, ['r.test.mjs']))).rejects.toThrow('not this run')
        await h.run.onTestRunStart(specs(root, ['a.test.mjs']))
        const endA = () => h.run.onTestRunEnd('passed', [], [mod(root, 'a.test.mjs', 'passed')])
        if (mode === 'sequential') await endA()
        // B (or R) enters the reporter start; its annotate or policy resolves after A's end
        const second = mode.startsWith('refused') ? (mode === 'refused-late' ? h.run.onTestRunStart(specs(root, ['r.test.mjs'])) : null) : h.run.onTestRunStart(specs(root, ['b.test.mjs']))
        const settled = second?.then(
          () => 'started',
          (e: unknown) => (e instanceof Error ? e.message : String(e)),
        )
        if (mode !== 'sequential') await endA()
        openB()
        if (mode === 'refused-late') expect(await settled).toContain('not this run')
        else if (second !== null) {
          expect(await settled).toBe('started')
          await h.run.onTestRunEnd('passed', [], [mod(root, 'b.test.mjs', 'passed')])
        }
        // then a big run, one after the other, on a normal slot: its files are known unless a
        // mark was left behind
        const b = h.run.onTestRunStart(specs(root, big))
        openNormal()
        await b
        await h.run.onTestRunEnd('passed', [], big.map((n) => mod(root, n, 'passed')))
        h.run.close()
      })
      const bigRow = ['normal', { result: 'passed', fileStates: Object.fromEntries(big.map((n) => [n, 'passed'])) }]
      const fast =
        mode === 'sequential' ? { result: 'passed', fileStates: { 'a.test.mjs': 'passed', 'b.test.mjs': 'passed' } } : mode === 'refused-alone' ? { result: 'passed', fileStates: { 'a.test.mjs': 'passed' } } : { result: 'passed' }
      expect(ends(q), mode).toEqual([['fast', fast], bigRow])
    }
  })

  it('FF-S1: a not-small run whose own admission was bypassed while the fast lane is held gives its files and its errors (named and unnamed) to no row; CONTROL it wins a normal slot: its files and errors on the normal row', async () => {
    for (const bypass of [true, false]) {
      const root = tempDir()
      const q = fakeQueue()
      const loadQueue = async () => {
        const m = (await q.loadQueue()) as unknown as { admit: (a: { small?: boolean }) => Promise<unknown> }
        return {
          admit: async (a: { small?: boolean }) =>
            bypass && a.small !== true ? { bypassed: true, aborted: false, waitedMs: 0, slot: null, index: -1, fd: -1, ts: null, release: () => {}, releaseSlot: () => () => {} } : m.admit(a),
        } as never
      }
      const h = harness({ loadQueue }, { root })
      const big = names(12)
      await withExit(0, async () => {
        await h.run.onTestRunStart(specs(root, ['s.test.mjs']))
        await h.run.onTestRunEnd('passed', [], [mod(root, 's.test.mjs', 'passed')])
        await h.run.onTestRunStart(specs(root, big))
        // its end has an error that names one of its files and one that names none
        await h.run.onTestRunEnd('passed', [err(join(root, big[0]!)), err()], big.map((n) => mod(root, n, 'passed')))
        h.run.close()
      })
      const facts = q.released.map((x) => [x.slot, x.end?.fileStates, x.end?.errorFiles, x.end?.errorFilesMore])
      const fastRow = ['fast', { 's.test.mjs': 'passed' }, undefined, undefined]
      expect(facts, `bypass: ${bypass}`).toEqual(bypass ? [fastRow] : [fastRow, ['normal', Object.fromEntries(big.map((n) => [n, 'passed'])), [big[0]!], 1]])
    }
  })

  it('FF-F5: a module found by the task id whose path is not the spec\'s path (a task id collision): no files; CONTROL matching ids and paths: files', async () => {
    for (const same of [false, true]) {
      const root = tempDir()
      const q = fakeQueue()
      const h = harness({ loadQueue: q.loadQueue }, { root })
      await withExit(0, async () => {
        await h.run.onTestRunStart([pooled(root, 'a.test.ts', 'rt')] as never[])
        await h.run.onTestRunEnd('passed', [], [{ ...pooledMod(root, same ? 'a.test.ts' : 'b.test.ts', 'rt', 'passed'), id: 'rt:a.test.ts' }])
        h.run.close()
      })
      expect(ends(q), `same path: ${same}`).toEqual([['fast', same ? { result: 'passed', fileStates: { 'a.test.ts': 'passed' } } : { result: 'passed' }]])
    }
  })

  it('FF-F6: one file in both pools of an unnamed project whose two task ids collide: one module object (once or twice) covers only one spec, so no files; CONTROL two distinct modules, two states: mixed', async () => {
    const file = 'tests/collision-2F8FEH8.test.ts'
    // vitest's own hash gives the runtime and the typecheck spec of this file the same task id
    const id = generateFileHash(file, '', { typecheck: false })
    expect(generateFileHash(file, '', { typecheck: true })).toBe(id)
    const spec = (root: string) => ({ moduleId: join(root, file), taskId: id, project: { name: '', config: { maxWorkers: 4 } } })
    const modOf = (root: string, state: string) => ({ moduleId: join(root, file), id, project: { name: '' }, state: () => state })
    const cases: { what: string; mods: (root: string) => unknown[]; want: Record<string, string> | null }[] = [
      { what: 'one module object twice', mods: (r) => { const m = modOf(r, 'passed'); return [m, m] }, want: null },
      { what: 'one module object once', mods: (r) => [modOf(r, 'passed')], want: null },
      { what: 'two distinct modules, two states', mods: (r) => [modOf(r, 'passed'), modOf(r, 'failed')], want: { [file]: 'mixed' } },
    ]
    for (const c of cases) {
      const root = tempDir()
      const q = fakeQueue()
      const h = harness({ loadQueue: q.loadQueue }, { root })
      await withExit(0, async () => {
        await h.run.onTestRunStart([spec(root), spec(root)] as never[])
        await h.run.onTestRunEnd('passed', [], c.mods(root))
        h.run.close()
      })
      expect(ends(q), c.what).toEqual([['fast', c.want === null ? { result: 'passed' } : { result: 'passed', fileStates: c.want }]])
    }
  })
  // PLACEHOLDER MODULES: under `experimental.preParse` (the root config) or browser mode (any
  // project), vitest registers modules no worker made, so the run's end cannot tell a file that ran
  // from one that never did: no `files`, the errors as usual
  type HostX = { config: Record<string, unknown>; projects?: unknown[] }
  const placeholderCases: { what: string; set: (host: HostX, root: string) => void; spec?: Record<string, unknown>; files: boolean }[] = [
    { what: 'the root config has experimental.preParse', set: (h) => void (h.config.experimental = { preParse: true }), files: false },
    { what: 'the root config is in browser mode', set: (h) => void (h.config.browser = { enabled: true }), files: false },
    { what: 'one project of the instance is in browser mode', set: (h) => void (h.projects = [{ config: { browser: { enabled: false } } }, { config: { browser: { enabled: true } } }]), files: false },
    { what: "the run's own project is in browser mode", set: () => {}, spec: { browser: { enabled: true } }, files: false },
    {
      what: 'a config that throws when read',
      set: (h) =>
        void Object.defineProperty(h.config, 'browser', {
          get: () => {
            throw new Error('no')
          },
        }),
      files: false,
    },
    { what: 'CONTROL: preParse and browser mode off everywhere', set: (h) => void Object.assign(h, { projects: [{ config: { browser: { enabled: false } } }] }, (h.config.experimental = { preParse: false }), (h.config.browser = { enabled: false })), files: true },
  ]

  it('FF-K1: under experimental.preParse or browser mode (any project) a hold gets no files; its named and unnamed errors as usual; CONTROL both off: files', async () => {
    for (const c of placeholderCases) {
      const root = tempDir()
      const q = fakeQueue()
      const h = harness({ loadQueue: q.loadQueue }, { root })
      c.set((h.run as unknown as { host: HostX }).host, root)
      const run = specs(root, ['a.test.mjs', 'b.test.mjs']).map((x: { project: { config: object } }) => ({ ...x, project: { ...x.project, config: { ...x.project.config, ...c.spec } } }))
      await withExit(0, async () => {
        await h.run.onTestRunStart(run as never[])
        await h.run.onTestRunEnd('passed', [err(join(root, 'a.test.mjs')), err()], [mod(root, 'a.test.mjs', 'passed'), mod(root, 'b.test.mjs', 'pending')])
        h.run.close()
      })
      const errors = { errorFiles: ['a.test.mjs'], errorFilesMore: 1 }
      expect(ends(q), c.what).toEqual([['fast', c.files ? { result: 'failed', fileStates: { 'a.test.mjs': 'passed', 'b.test.mjs': 'pending' }, ...errors } : { result: 'failed', ...errors }]])
    }
  })

  it('FF-K1b: a remote row under experimental.preParse or browser mode gets no files, its errors as usual; CONTROL both off: files', async () => {
    for (const c of placeholderCases) {
      const root = tempDir()
      const h = harness({}, { root })
      c.set((h.run as unknown as { host: HostX }).host, root)
      const dir = tempDir()
      h.run.markRemote({ target: 'box', resultMs: 1, rc: 1, fields: {}, cfg: queueConfig({ dir, budget: 1 }, {}) })
      const run = specs(root, ['a.test.mjs', 'b.test.mjs']).map((x: { project: { config: object } }) => ({ ...x, project: { ...x.project, config: { ...x.project.config, ...c.spec } } }))
      await withExit(0, async () => {
        await h.run.onTestRunStart(run as never[])
        await h.run.onTestRunEnd('failed', [err(join(root, 'b.test.mjs')), err()], [mod(root, 'a.test.mjs', 'failed'), mod(root, 'b.test.mjs', 'queued')])
        h.run.close(1)
      })
      const errors = { errorFiles: ['b.test.mjs'], errorFilesMore: 1 }
      expect(readAdmits(dir, 0).map((a) => a.dvitest), c.what).toEqual([c.files ? { result: 'failed', files: { 'a.test.mjs': 'failed', 'b.test.mjs': 'queued' }, ...errors } : { result: 'failed', ...errors }])
    }
  })
})
