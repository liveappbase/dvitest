// Pins what the route does with a LOCAL SLOT at the start of an auto run (remote/start.ts), in this
// process, with a fake vitest, a fake transport object and holders in their own processes:
// - KEEP THE PROBED SLOT: a run that stays because a local slot is free keeps the slot the probe
//   took. Between the decision and onTestRunStart another process cannot take it; onTestRunStart
//   admits on it (waited 0, no second slot); close() gives it back, also with no onTestRunStart and
//   after a refusal. A kept fast-lane slot under a run that is not small still waits for a normal
//   slot and then gives the fast lane back.
// - WAIT IN THE ROUTE: a run that stays because no target is healthy waits in the route. A target
//   that is unparked during the wait takes the run within one interval, with no local slot held at
//   the send, and traitsFor and localOnly asked once; the wait's sleep is the test's own, so "within
//   one interval" is counted in re-checks, not in time: after the unpark, no second sleep. CONTROL:
//   a sleep that ends with the target still parked -> a second sleep, no send. A target that stays
//   parked -> the run
//   keeps the first local slot that frees, and its row counts the wait. A slot that frees with the
//   target -> the slot wins and the run never sends. Ctrl-C during the wait: exit 130, no row, no
//   slot. close() during the wait: no row, no slot. THE BOUND: past queue.maxWaitMs, counted from the
//   route's wait, the run takes the overflow slot (one forced row), as a wait in the queue does.
//   THE WAIT IS VISIBLE, as the queue's: a "still waiting" line every queue.heartbeatMs (not every
//   re-check), and a waiting entry that `dvitest status` and `status --json` list while it waits;
//   the entry is gone after each exit (slot, target, Ctrl-C, close). CONTROL: a stay for maxFiles
//   does not wait: no line, no entry.
// - Review round 1: a run that needs a trait this machine lacks never takes a local slot in the
//   wait (a target that comes back wins; at the bound it runs here with the stay line). waitedS
//   counts the wait to the moment the slot was taken, never vitest's later start (a kept slot: 0).
//   A run that waited and then went to a target journals the wait (waitedS; 0 when sent at once),
//   and a send that falls back here keeps the wait's bound. A kept fast lane under a run that is
//   not small writes no fast row: one admission row. A run of no file, `--changed`,
//   `--last-failed` and `vitest related` do not wait in the route. A start closed before or during
//   the wait's probe waits for nothing and holds nothing. The bound and an unusable queue each say
//   their own line. The wait's sleep leaves no abort listener behind. health.rerouteEveryMs and
//   health.parkMs below 100 (or not finite) fail the config load.
// - Review round 2: a selection that changed during the wait is not sent (the run stays here, with
//   a line); CONTROL: an unchanged one is sent. A close while a probe answers "busy" sends nothing.
//   With an injected clock: the bound is checked before the targets on every round, so a target
//   that comes back only after the bound does not take the run, and the admission takes the
//   overflow slot on its first walk; heartbeat wakes print and do not probe (probes only at the
//   re-check ticks); the admission journals the captured wait, not a second clock read. A queue
//   that is off does not wait. A kept fast lane under a run found not small goes back before the
//   policy runs. A run the send check would keep here does not wait.
// - Review round 3: the bound starts once the send check has passed (a long send check leaves a
//   full wait). A fast lane won in the wait and given back by a run that is not small keeps the
//   wait's bound. The fake vitest caches its file list as vitest does, so the re-glob is pinned to
//   the cache invalidation. Each bound check has its own cell: a wake already past the bound does
//   not probe; a probe that answers after the bound does not send. A heartbeat wake checks no
//   target (a target back between ticks is taken at the next tick). The send check runs again at
//   the send, on the tree as it is then.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getEventListeners } from 'node:events'
import { QueueRun, queuePlugin } from '../src/plugin.js'
import { cacheDir, park, parkKey } from '../src/remote/health.js'
import { queueState, statusReport } from '../src/queue/status.js'
import { listWaiters } from '../src/queue/waiters.js'
import { enterInFlight } from '../src/queue/inflight.js'
import { abortableSleep, routeStart } from '../src/remote/start.js'
import type { RemoteOptions, Target, Transport, TransportRun } from '../src/remote/types.js'
import { cleanupFixtures, tempDir } from './support/fixture.js'
import { holder, kill, killChildren, probe, sleep, slotFile, waitFor, type Holder } from './support/queue.js'
import { freshRemote } from './support/remote.js'
import { tarOf } from './support/tar.js'

afterAll(cleanupFixtures)

const VERSION = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'node_modules', 'vitest', 'package.json'), 'utf8')).version as string
const goodBlob = () => JSON.stringify([['1', '3', '4', null, 1, '5'], VERSION, '/target/top/tests/b.test.mjs', ['6'], [], {}, { filepath: '2', projectName: '7' }, ''])

interface Sent {
  at: number
  /** The slot files held at the send, by anyone. */
  held: string[]
}

function transport(sent: Sent[], queue: string, fail?: { at: () => number }): Transport {
  return {
    name: 'fake',
    async probe() {},
    async run(r: TransportRun) {
      sent.push({ at: Date.now(), held: heldSlots(queue) })
      if (fail !== undefined) {
        while (Date.now() <= fail.at()) await sleep(20)
        throw new Error('the target could not start the run')
      }
      r.onStderr(Buffer.from(`dvitest: started ${r.run}\n`))
      return { code: 0, stdout: tarOf({ [`blob/${r.run}.json`]: goodBlob(), rc: '0\n', top: '/target/top', modules: JSON.stringify({ run: r.run, modules: [], own: [] }) }) }
    },
  }
}

const heldSlots = (queue: string) => ['slot-0', 'slot-1', 'fast-0'].filter((n) => probe(slotFile(queue, n)) === 'held')

/** A vitest as the route sees it. Like vitest, it keeps the file list it globbed until
 *  clearSpecificationsCache is called. `onConfigRead` runs when the send check reads the config
 *  files (a cell moves its clock there). */
function fakeVitest(root: string, n: number) {
  const project = { name: '', config: { maxWorkers: 4 } }
  const specs = Array.from({ length: n }, (_, i) => ({ moduleId: join(root, 'tests', i === 0 ? 'b.test.mjs' : `f${i}.test.mjs`), project }))
  let cached: typeof specs | null = null
  const v = {
    version: VERSION,
    config: { watch: false, reporters: [] as unknown[], root } as Record<string, any> & { watch: boolean; reporters: unknown[]; root: string },
    projects: [],
    globTestSpecifications: async () => (cached ??= [...specs]) as never[],
    clearSpecificationsCache: () => {
      cached = null
    },
    onClose: () => {},
    specs,
    onConfigRead: () => {},
    get viteConfig() {
      v.onConfigRead()
      return undefined
    },
  }
  return v
}

let saved: { cwd: string; argv: string[]; env: NodeJS.ProcessEnv }
const holders: Holder[] = []

beforeEach(() => {
  saved = { cwd: process.cwd(), argv: process.argv, env: { ...process.env } }
})

afterEach(async () => {
  for (const h of holders.splice(0)) await kill(h)
  killChildren()
  process.chdir(saved.cwd)
  process.argv = saved.argv
  for (const k of Object.keys(process.env)) if (!(k in saved.env)) delete process.env[k]
  Object.assign(process.env, saved.env)
  vi.restoreAllMocks()
})

const INTERVAL = 200

interface Setup {
  queue: string
  cache: string
  vitest: ReturnType<typeof fakeVitest>
  opts: RemoteOptions & Record<string, any>
  run: QueueRun
  sent: Sent[]
  target: Target
  rows: () => any[]
  calls: { traitsFor: number; localOnly: number }
  /** What the QueueRun printed. */
  out: string[]
}

/** This process's entries in the queue's waiting list. */
const waitingHere = (queue: string) => listWaiters(queue).waiters.filter((w) => w.pid === process.pid)

/** Every stderr line from now on, with its time. */
function stderrLines(): { at: number; line: string }[] {
  const lines: { at: number; line: string }[] = []
  const write = process.stderr.write.bind(process.stderr)
  vi.spyOn(process.stderr, 'write').mockImplementation(((c: string | Uint8Array, ...rest: never[]) => (lines.push({ at: Date.now(), line: String(c) }), write(c, ...rest))) as never)
  return lines
}

function setup(n: number, o: { target?: Partial<Target>; extra?: Record<string, any>; queue?: Record<string, number | string>; failAt?: () => number; now?: () => number } = {}): Setup {
  const dir = freshRemote()
  const queue = join(tempDir(), 'queue')
  const cache = join(tempDir(), 'cache')
  process.chdir(dir)
  process.argv = [process.execPath, join(dir, 'node_modules', 'vitest', 'vitest.mjs'), 'run']
  for (const k of ['DVITEST_ROLE', 'DVITEST_CHILD', 'DVITEST_QUEUE_HELD', 'DVITEST_LOCAL', 'DVITEST_TARGET', 'DVITEST_QUEUE_DIR', 'DVITEST_QUEUE_SLOTS']) delete process.env[k]
  process.env.DVITEST_CACHE_DIR = cache
  const sent: Sent[] = []
  const target: Target = { name: 'box', transport: transport(sent, queue, o.failAt === undefined ? undefined : { at: o.failAt }), ...o.target }
  const calls = { traitsFor: 0, localOnly: 0 }
  const opts = {
    route: 'auto' as const,
    targets: [target],
    queue: { dir: queue, budget: 1, pollMs: 50, ...o.queue },
    health: { rerouteEveryMs: INTERVAL },
    traitsFor: () => ((calls.traitsFor += 1), []),
    localOnly: () => ((calls.localOnly += 1), null),
    ...o.extra,
  }
  const vitest = fakeVitest(dir, n)
  const out: string[] = []
  const run = new QueueRun(vitest as never, opts, { out: (l: string) => out.push(l), ...(o.now === undefined ? {} : { now: o.now }) } as never)
  const journal = join(queue, 'admits.jsonl')
  const rows = () => (existsSync(journal) ? readFileSync(journal, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [])
  return { queue, cache, vitest, opts, run, sent, target, rows, calls, out }
}

const hold = async (queue: string, o: { budget: number; fast?: boolean }) => {
  const h = await holder('dvitest', queue, { ...o, label: 'another run' })
  holders.push(h)
  return h
}

const admits = (rows: any[]) => rows.filter((r) => r.waitedS !== undefined && r.heldS === undefined && r.refused !== true)

describe('keep the probed slot (a local slot is free)', () => {
  it('another process cannot take the slot between the decision and onTestRunStart; onTestRunStart admits on it, waited 0, no second slot', async () => {
    const s = setup(3)
    await routeStart(s.vitest as never, s.opts, s.run)
    expect(s.sent).toEqual([])
    const other = await hold(s.queue, { budget: 1 })
    expect(other.answer.held, 'the slot the probe found free is still held by this run').toBe(false)
    await s.run.onTestRunStart(s.vitest.specs as never)
    expect(heldSlots(s.queue), 'one slot, the probed one: no second slot').toEqual(['slot-0'])
    expect(admits(s.rows())).toEqual([expect.objectContaining({ waitedS: 0, slot: 'normal', stayedHere: 'local slot free' })])
    s.run.close()
    expect(heldSlots(s.queue)).toEqual([])
  })

  it('a kept fast lane under a run found not small goes back before annotate and the policy: another run can take it', async () => {
    let open = () => {}
    const gate = new Promise<void>((r) => (open = r))
    const s = setup(3, { extra: { annotate: async () => (await gate, {}) } })
    const other = await hold(s.queue, { budget: 1 })
    await routeStart(s.vitest as never, s.opts, s.run)
    expect(heldSlots(s.queue), 'CONTROL: the fast lane is kept').toEqual(['slot-0', 'fast-0'])
    const big = Array.from({ length: 11 }, (_, i) => ({ ...s.vitest.specs[0]!, moduleId: `/x/f${i}.test.mjs` }))
    const started = s.run.onTestRunStart(big as never)
    const second = await hold(s.queue, { budget: 0, fast: true })
    open()
    expect(second.answer.held, 'another run took the fast lane while this one was in annotate').toBe(true)
    await kill(other)
    await started
    expect(admits(s.rows())).toEqual([expect.objectContaining({ slot: 'normal' })])
    s.run.close()
  })

  it('a kept slot journals waitedS 0, whatever time vitest takes before onTestRunStart', async () => {
    const s = setup(3)
    await routeStart(s.vitest as never, s.opts, s.run)
    await sleep(1600)
    await s.run.onTestRunStart(s.vitest.specs as never)
    expect(admits(s.rows())).toEqual([expect.objectContaining({ waitedS: 0, slot: 'normal' })])
    s.run.close()
  })

  it('close() with no onTestRunStart gives the kept slot back', async () => {
    const s = setup(3)
    await routeStart(s.vitest as never, s.opts, s.run)
    expect(heldSlots(s.queue), 'CONTROL: held before close').toEqual(['slot-0'])
    s.run.close()
    expect(heldSlots(s.queue)).toEqual([])
    expect(admits(s.rows())).toEqual([])
  })

  it('a refused run gives the kept slot back', async () => {
    const s = setup(3, { extra: { policy: () => ({ refuse: 'not today' }) } })
    const run = new QueueRun(s.vitest as never, s.opts, { out: () => {} })
    await routeStart(s.vitest as never, s.opts, run)
    expect(heldSlots(s.queue), 'CONTROL: held after the decision').toEqual(['slot-0'])
    await expect(run.onTestRunStart(s.vitest.specs as never)).rejects.toThrow(/refused — not today/)
    expect(heldSlots(s.queue), 'given back by the refused start, before close()').toEqual([])
    run.close()
    expect(heldSlots(s.queue)).toEqual([])
    expect(admits(s.rows())).toEqual([])
    expect(s.rows().filter((r) => r.refused === true)).toHaveLength(1)
  })

  it('a kept fast-lane slot under a run that is not small: no fast row, one admission row (normal), every lock given back', async () => {
    const s = setup(3)
    const other = await hold(s.queue, { budget: 1 })
    expect(other.answer.held).toBe(true)
    await routeStart(s.vitest as never, s.opts, s.run)
    expect(heldSlots(s.queue), 'the fast lane the probe took is kept').toEqual(['slot-0', 'fast-0'])
    const big = Array.from({ length: 11 }, (_, i) => ({ ...s.vitest.specs[0]!, moduleId: `/x/f${i}.test.mjs` }))
    let done = false
    const started = s.run.onTestRunStart(big as never).then(() => (done = true))
    await waitFor(() => waitingHere(s.queue).length === 1, 30_000, 'the wait for a normal slot')
    expect(done, 'a run that is not small does not run on the fast lane').toBe(false)
    await kill(other)
    await started
    expect(heldSlots(s.queue), 'the normal slot, and the fast lane given back').toEqual(['slot-0'])
    expect(s.run.heldSlot()).toBe('normal')
    s.run.close()
    expect(heldSlots(s.queue)).toEqual([])
    expect(s.rows().filter((r) => r.slot === 'fast'), 'no fast admission or hold row').toEqual([])
    expect(admits(s.rows())).toEqual([expect.objectContaining({ slot: 'normal' })])
  })
})

describe('wait in the route (no healthy target)', () => {
  const parkNow = (s: Setup) => park(s.cache, parkKey(s.target), Date.now() + 60_000)
  const unpark = (s: Setup) => park(s.cache, parkKey(s.target), 0)
  const fill = async (s: Setup) => [await hold(s.queue, { budget: 1 }), await hold(s.queue, { budget: 0, fast: true })]

  /** The wait's sleep and clock, driven by the cell: each sleep moves the clock by what it asked,
   *  is counted, and waits until `wake()` (or not at all once `free` is set: a second sleep is
   *  then counted, never a hang). */
  function drivenSleep() {
    const d = { calls: [] as number[], wake: () => {}, free: false, t: Date.now() }
    const now = () => d.t
    const sleep = (ms: number, signal: AbortSignal) =>
      new Promise<void>((resolve) => {
        d.calls.push(ms)
        d.t += ms
        if (d.free) return resolve()
        d.wake = resolve
        signal.addEventListener('abort', () => resolve(), { once: true })
      })
    return { d, sleep, now }
  }

  it('a target unparked during the wait takes the run at the next re-check, with no local slot held at the send; traitsFor and localOnly asked once', async () => {
    const s = setup(1)
    expect(cacheDir(process.env)).toBe(s.cache)
    parkNow(s)
    await fill(s)
    const { d, sleep, now } = drivenSleep()
    const lines = stderrLines()
    const started = routeStart(s.vitest as never, s.opts, s.run, { sleep, now })
    await waitFor(() => d.calls.length === 1, 30_000, 'the first sleep of the wait')
    expect(d.calls, 'the sleep is the re-check interval').toEqual([INTERVAL])
    expect(waitingHere(s.queue), 'listed while it waits').toHaveLength(1)
    unpark(s)
    d.free = true
    d.wake()
    await started
    expect(d.calls, 'no second sleep: the first re-check after the unpark sends').toEqual([INTERVAL])
    expect(s.sent).toHaveLength(1)
    expect(lines.some((l) => l.line.includes('is no longer parked')), 'the line that says the run goes to the target').toBe(true)
    expect(s.sent[0]!.held, "only the other runs' slots").toEqual(['slot-0', 'fast-0'])
    expect(waitingHere(s.queue), 'no entry once it left for the target').toEqual([])
    expect(s.calls).toEqual({ traitsFor: 1, localOnly: 1 })
    s.run.close()
  })

  it('CONTROL: a sleep that ends with the target still parked -> a second sleep, and no send', async () => {
    const s = setup(1)
    parkNow(s)
    await fill(s)
    const { d, sleep, now } = drivenSleep()
    const started = routeStart(s.vitest as never, s.opts, s.run, { sleep, now })
    await waitFor(() => d.calls.length === 1, 30_000, 'the first sleep of the wait')
    d.wake()
    await waitFor(() => d.calls.length === 2, 30_000, 'the second sleep of the wait')
    expect(s.sent).toEqual([])
    s.run.close()
    await started
    expect(s.sent).toEqual([])
  })

  it('the wait is visible: a "still waiting" line every queue.heartbeatMs, and an entry in `dvitest status` and `status --json`', async () => {
    const HEARTBEAT = 600
    const s = setup(1, { queue: { heartbeatMs: HEARTBEAT } })
    s.opts.health!.rerouteEveryMs = 100
    parkNow(s)
    await fill(s)
    const lines = stderrLines()
    const started = routeStart(s.vitest as never, s.opts, s.run)
    const still = () => lines.filter((l) => /dvitest: still waiting — for a local slot or a target, waited \d+s/.test(l.line))
    await waitFor(() => still().length >= 2, 30_000, 'two "still waiting" lines')
    const [a, b] = still()
    expect(a!.at - lines.find((l) => l.line.includes('this run waits for a local slot or a target'))!.at).toBeGreaterThanOrEqual(HEARTBEAT - 5)
    expect(b!.at - a!.at, 'the heartbeat, not the re-check interval').toBeGreaterThanOrEqual(HEARTBEAT - 5)
    const here = waitingHere(s.queue)
    expect(here).toEqual([expect.objectContaining({ kind: 'vitest', what: expect.stringContaining('a local slot or a target') })])
    expect(statusReport(s.queue, 1)).toMatch(new RegExp(`waiting: 1\\n  pid ${process.pid} .*a local slot or a target`))
    const state = queueState({ enabled: true, offReason: null, dir: s.queue, budget: 1 })
    expect(state.schema).toBe(1)
    expect(state.waiting?.runs).toEqual([expect.objectContaining({ pid: process.pid, what: expect.stringContaining('a local slot or a target') })])
    s.run.close()
    await started
    const n = still().length
    expect(waitingHere(s.queue), 'no entry once it left').toEqual([])
    expect(statusReport(s.queue, 1)).toContain('waiting: nobody is waiting')
    await sleep(2 * HEARTBEAT)
    expect(still().length, 'no line once it left').toBe(n)
  })

  it('CONTROL: a target that stays parked -> the run keeps the first local slot that frees, and its row counts the wait', async () => {
    const s = setup(1)
    parkNow(s)
    const [normal] = await fill(s)
    let finished = false
    const t0 = Date.now()
    const started = routeStart(s.vitest as never, s.opts, s.run).finally(() => (finished = true))
    await waitFor(() => waitingHere(s.queue).length === 1, 30_000, 'the waiting entry')
    await sleep(1000)
    expect(finished, 'the run waits').toBe(false)
    await kill(normal!)
    await started
    const waited = Date.now() - t0
    expect(waitingHere(s.queue), 'no entry once it left with a slot').toEqual([])
    expect(s.sent).toEqual([])
    expect(heldSlots(s.queue), 'the freed slot, held by this run').toEqual(['slot-0', 'fast-0'])
    await sleep(2000)
    await s.run.onTestRunStart(s.vitest.specs as never)
    const rows = admits(s.rows())
    expect(rows).toEqual([expect.objectContaining({ slot: 'normal', stayedHere: 'no healthy target' })])
    expect(rows[0].waitedS).toBeGreaterThanOrEqual(1)
    expect(rows[0].waitedS, 'to the moment the slot was taken, not vitest\'s later start').toBeLessThanOrEqual(Math.ceil(waited / 1000))
    s.run.close()
    expect(heldSlots(s.queue)).toEqual(['fast-0'])
  })

  it('a slot that frees with the target, on one poll: the slot wins, and the run never sends', async () => {
    const s = setup(1)
    parkNow(s)
    const [normal] = await fill(s)
    const { d, sleep, now } = drivenSleep()
    const started = routeStart(s.vitest as never, s.opts, s.run, { sleep, now })
    await waitFor(() => d.calls.length === 1, 30_000, 'the first sleep of the wait')
    await kill(normal!)
    unpark(s)
    d.free = true
    d.wake()
    await started
    expect(d.calls, 'exactly one poll after both were ready').toEqual([INTERVAL])
    expect(heldSlots(s.queue), 'the freed slot, held by this run').toEqual(['slot-0', 'fast-0'])
    await s.run.onTestRunStart(s.vitest.specs as never)
    expect(s.sent).toEqual([])
    expect(s.run.heldSlot()).toBe('normal')
    s.run.close()
  })

  it('Ctrl-C during the wait: exit 130, no row, no slot held', async () => {
    const s = setup(1)
    parkNow(s)
    const [normal] = await fill(s)
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    const before = process.rawListeners('SIGINT')
    const started = routeStart(s.vitest as never, s.opts, s.run)
    await waitFor(() => waitingHere(s.queue).length === 1, 30_000, 'the waiting entry')
    process.emit('SIGINT')
    await started
    expect(waitingHere(s.queue), 'no entry once Ctrl-C ended the wait').toEqual([])
    expect(exit.mock.calls.map((c) => c[0])).toEqual([130])
    expect(process.rawListeners('SIGINT')).toEqual(before)
    await kill(normal!)
    await sleep(3 * INTERVAL)
    expect(heldSlots(s.queue), 'the freed slot is not taken').toEqual(['fast-0'])
    expect(s.rows()).toEqual([])
    expect(s.sent).toEqual([])
  })

  it('close() during the wait: no row, no slot held', async () => {
    const s = setup(1)
    parkNow(s)
    const [normal] = await fill(s)
    let finished = false
    const started = routeStart(s.vitest as never, s.opts, s.run).finally(() => (finished = true))
    await waitFor(() => waitingHere(s.queue).length === 1, 30_000, 'the waiting entry')
    expect(finished, 'CONTROL: the run waits').toBe(false)
    s.run.close()
    await started
    expect(waitingHere(s.queue), 'no entry once close() ended the wait').toEqual([])
    await kill(normal!)
    await sleep(3 * INTERVAL)
    expect(heldSlots(s.queue)).toEqual(['fast-0'])
    expect(s.rows()).toEqual([])
    expect(s.sent).toEqual([])
  })

  it('past queue.maxWaitMs, counted from the route\'s wait, the run takes the overflow slot', async () => {
    const BOUND = 1500
    const s = setup(1, { queue: { maxWaitMs: BOUND } })
    parkNow(s)
    await fill(s)
    const lines = stderrLines()
    await routeStart(s.vitest as never, s.opts, s.run)
    const said = lines.map((l) => l.line).join('')
    expect(said).toMatch(/dvitest: this run stays here — no healthy target, and no local slot after \d+s: past the queue's bound/)
    expect(said).not.toContain('a local slot is free')
    await s.run.onTestRunStart(s.vitest.specs as never)
    expect(s.out.filter((l) => l.includes('waiting for a slot')), 'the overflow slot on the first walk: the bound counted from the wait').toEqual([])
    expect(admits(s.rows())).toEqual([expect.objectContaining({ forced: 'wait', slot: 'overflow', stayedHere: 'no healthy target' })])
    expect(heldSlots(s.queue)).toEqual(['slot-0', 'slot-1', 'fast-0'])
    expect(s.sent).toEqual([])
    s.run.close()
  })

  it('a run that needs a trait this machine lacks: a slot that frees with the target, on one poll -> the target', async () => {
    const s = setup(1, { target: { traits: ['elsewhere'] }, extra: { requires: { traits: ['elsewhere'] } } })
    parkNow(s)
    const [normal] = await fill(s)
    const { d, sleep, now } = drivenSleep()
    const started = routeStart(s.vitest as never, s.opts, s.run, { sleep, now })
    await waitFor(() => d.calls.length === 1, 30_000, 'the first sleep of the wait')
    await kill(normal!)
    unpark(s)
    d.free = true
    d.wake()
    await started
    expect(s.sent, 'the target, not the local slot').toHaveLength(1)
    expect(s.sent[0]!.held).toEqual(['fast-0'])
    s.run.close()
  })

  it('a run that needs a trait this machine lacks: at the bound it runs here, with the stay line', async () => {
    const BOUND = 1200
    const s = setup(1, { target: { traits: ['elsewhere'] }, extra: { requires: { traits: ['elsewhere'] } }, queue: { maxWaitMs: BOUND } })
    parkNow(s)
    await fill(s)
    const lines = stderrLines()
    await routeStart(s.vitest as never, s.opts, s.run)
    expect(lines.some((l) => l.line === 'dvitest: this run stays here — no healthy target has elsewhere\n')).toBe(true)
    await s.run.onTestRunStart(s.vitest.specs as never)
    expect(admits(s.rows())).toEqual([expect.objectContaining({ forced: 'wait', slot: 'overflow' })])
    expect(s.sent).toEqual([])
    s.run.close()
  })

  it('a run that waited and then went to a target journals the wait in waitedS', async () => {
    const s = setup(1)
    parkNow(s)
    await fill(s)
    const started = routeStart(s.vitest as never, s.opts, s.run)
    await waitFor(() => waitingHere(s.queue).length === 1, 30_000, 'the waiting entry')
    await sleep(1600)
    unpark(s)
    await started
    s.run.close()
    const rows = s.rows().filter((r) => r.remote === 'box')
    expect(rows).toHaveLength(1)
    expect(rows[0].waitedS).toBeGreaterThanOrEqual(1)
  })

  it('CONTROL: a run sent at once journals waitedS 0', async () => {
    const s = setup(1)
    await fill(s)
    await routeStart(s.vitest as never, s.opts, s.run)
    s.run.close()
    expect(s.rows().filter((r) => r.remote === 'box')).toEqual([expect.objectContaining({ waitedS: 0 })])
  })

  it('a send that falls back here after a wait keeps the wait\'s bound: the overflow slot within what is left', async () => {
    const BOUND = 2000
    let since = Number.POSITIVE_INFINITY
    const s = setup(1, { queue: { maxWaitMs: BOUND }, failAt: () => since + BOUND })
    parkNow(s)
    await fill(s)
    const started = routeStart(s.vitest as never, s.opts, s.run)
    await waitFor(() => waitingHere(s.queue).length === 1, 30_000, 'the waiting entry')
    since = waitingHere(s.queue)[0]!.since
    unpark(s)
    await started
    expect(s.sent, 'the send failed after the bound').toHaveLength(1)
    await s.run.onTestRunStart(s.vitest.specs as never)
    expect(s.out.filter((l) => l.includes('waiting for a slot')), 'the overflow slot on the first walk: the bound counted from the wait').toEqual([])
    expect(admits(s.rows())).toEqual([expect.objectContaining({ forced: 'wait', slot: 'overflow' })])
    s.run.close()
  })

  const returnsWithoutWaiting = async (s: Setup) => {
    const lines = stderrLines()
    const started = routeStart(s.vitest as never, s.opts, s.run)
    let settled = false
    const waits = async () => {
      while (!settled) {
        if (waitingHere(s.queue).length > 0 || lines.some((l) => l.line.includes('this run waits for'))) return 'waited'
        await sleep(20)
      }
      return 'settled'
    }
    const how = await Promise.race([started.then(() => 'returned'), waits()])
    settled = true
    if (how !== 'returned') s.run.close()
    expect(how).toBe('returned')
    expect(lines.filter((l) => l.line.includes('waits for a local slot or a target'))).toEqual([])
    return started
  }

  it('a run of no test file does not wait in the route: its no-file row is written at once', async () => {
    const s = setup(0)
    parkNow(s)
    await fill(s)
    await returnsWithoutWaiting(s)
    await s.run.onTestRunStart([] as never)
    expect(s.rows()).toEqual([expect.objectContaining({ unqueued: true, specs: 0 })])
    s.run.close()
  })

  for (const [name, set] of [
    ['--changed', (s: Setup) => (s.vitest.config.changed = true)],
    ['--last-failed', (s: Setup) => (s.vitest.config.cliOptions = { lastFailed: true })],
    ['vitest related', () => (process.argv = [process.argv[0]!, process.argv[1]!, 'related', 'tests/b.test.mjs'])],
  ] as const) {
    it(`a ${name} run does not wait in the route: it goes to the local queue`, async () => {
      const s = setup(1)
      set(s)
      parkNow(s)
      await fill(s)
      await returnsWithoutWaiting(s)
      expect(s.sent).toEqual([])
      s.run.close()
    })
  }

  it('a start closed before the wait begins: no wait, no entry, no slot, no send, no row', async () => {
    const s = setup(1, { extra: { traitsFor: () => (s.run.close(), []) } })
    parkNow(s)
    await fill(s)
    await returnsWithoutWaiting(s)
    expect(heldSlots(s.queue)).toEqual(['slot-0', 'fast-0'])
    expect(s.sent).toEqual([])
    expect(s.rows()).toEqual([])
  })

  it('a start closed during the wait\'s probe: the slot it took goes back, no entry, no send, no row', async () => {
    const s = setup(1)
    parkNow(s)
    const [normal] = await fill(s)
    const { d, sleep, now } = drivenSleep()
    let takes = 0
    const take = async (real: () => Promise<unknown>) => {
      // the second try, after the slot freed: the start closes while the probe takes it
      if (++takes === 2) s.run.close()
      return real()
    }
    const started = routeStart(s.vitest as never, s.opts, s.run, { sleep, now, take: take as never })
    await waitFor(() => d.calls.length === 1, 30_000, 'the first sleep of the wait')
    await kill(normal!)
    d.wake()
    await started
    expect(takes, 'CONTROL: the second probe ran').toBe(2)
    expect(heldSlots(s.queue), 'the slot the probe took is given back').toEqual(['fast-0'])
    expect(waitingHere(s.queue)).toEqual([])
    expect(s.sent).toEqual([])
    expect(s.rows()).toEqual([])
  })

  it('an unusable queue during the wait says so: never "a local slot is free"', async () => {
    const s = setup(1)
    parkNow(s)
    await fill(s)
    const lines = stderrLines()
    await routeStart(s.vitest as never, s.opts, s.run, { take: (async () => 'free') as never })
    const said = lines.map((l) => l.line).join('')
    expect(said).toContain('dvitest: this run stays here — the queue could not be used while it waited')
    expect(said).not.toContain('a local slot is free')
    s.run.close()
  })

  it('a selection that changed during the wait is not sent: the run stays here, with a line', async () => {
    const s = setup(1)
    parkNow(s)
    await fill(s)
    const { d, sleep, now } = drivenSleep()
    const lines = stderrLines()
    const started = routeStart(s.vitest as never, s.opts, s.run, { sleep, now })
    await waitFor(() => d.calls.length === 1, 30_000, 'the first sleep of the wait')
    s.vitest.specs.push({ ...s.vitest.specs[0]!, moduleId: s.vitest.specs[0]!.moduleId.replace('b.test', 'added.test') })
    unpark(s)
    d.free = true
    d.wake()
    await started
    expect(s.sent, 'an out-of-date selection is not sent').toEqual([])
    expect(lines.some((l) => l.line.includes('dvitest: this run stays here — its test files changed while it waited'))).toBe(true)
    s.run.close()
  })

  it('a close while a probe answers "busy" sends nothing, even with a target back', async () => {
    const s = setup(1)
    parkNow(s)
    await fill(s)
    const take = async (real: () => Promise<unknown>) => {
      s.run.close()
      unpark(s)
      return real()
    }
    await routeStart(s.vitest as never, s.opts, s.run, { take: take as never })
    expect(s.sent).toEqual([])
    expect(waitingHere(s.queue)).toEqual([])
    expect(heldSlots(s.queue)).toEqual(['slot-0', 'fast-0'])
    expect(s.rows()).toEqual([])
  })

  /** The admission of a run whose bound has passed: 'admitted' on the first walk, or 'waited' when
   *  it printed a waiting line (the run is then closed). The losing watcher stops when it is over. */
  const firstWalk = async (s: Setup, specs: readonly unknown[]) => {
    const admitted = s.run.onTestRunStart(specs as never)
    let settled = false
    const waited = (async () => {
      while (!settled) {
        if (s.out.some((l) => l.includes('waiting for a slot'))) return 'waited'
        await sleep(20)
      }
      return 'settled'
    })()
    const how = await Promise.race([admitted.then(() => 'admitted'), waited])
    settled = true
    if (how !== 'admitted') {
      s.run.close()
      await admitted.catch(() => {})
    }
    return how
  }

  /** A clock the cell moves: each sleep of the wait moves it by what was asked, plus `late`. */
  function clocked(late = 0) {
    const c = { t: Date.now(), sleeps: 0, onSleep: (_t: number) => {} }
    const now = () => c.t
    const sleep = async (ms: number) => {
      if (++c.sleeps > 5000) throw new Error('a runaway wait')
      c.t += ms + late
      c.onSleep(c.t)
    }
    return { c, now, sleep }
  }

  it('a wake already past the bound does not probe again: the bound, and the overflow slot on the first walk', async () => {
    const BOUND = 60_000
    const { c, now, sleep } = clocked(BOUND)
    const s = setup(1, { queue: { maxWaitMs: BOUND }, now })
    park(s.cache, parkKey(s.target), c.t + 10 * BOUND)
    await fill(s)
    let probes = 0
    const take = async (real: () => Promise<unknown>) => ((probes += 1), real())
    await routeStart(s.vitest as never, s.opts, s.run, { sleep, now, take } as never)
    expect(probes, 'only the probe before the late wake').toBe(1)
    expect(s.sent).toEqual([])
    expect(await firstWalk(s, s.vitest.specs), 'the bound counted from the wait').toBe('admitted')
    expect(admits(s.rows())).toEqual([expect.objectContaining({ forced: 'wait', slot: 'overflow' })])
    s.run.close()
  })

  it('a probe that starts before the bound and answers "busy" after it, with the target back: no send', async () => {
    const BOUND = 60_000
    const { c, now, sleep } = clocked()
    const s = setup(1, { queue: { maxWaitMs: BOUND }, now })
    park(s.cache, parkKey(s.target), c.t + BOUND + 1)
    await fill(s)
    let probes = 0
    const take = async (real: () => Promise<unknown>) => {
      // the second probe takes long: it answers after the bound, when the park is over
      if (++probes === 2) c.t += BOUND + 10
      return real()
    }
    await routeStart(s.vitest as never, s.opts, s.run, { sleep, now, take } as never)
    expect(probes).toBe(2)
    expect(s.sent, 'the bound, not the target').toEqual([])
    s.run.close()
  })

  it('heartbeat wakes print and check nothing: a target back between ticks takes the run at the next re-check', async () => {
    const { c, now, sleep } = clocked()
    const s = setup(1, { queue: { heartbeatMs: 100 } })
    s.opts.health!.rerouteEveryMs = 15_000
    park(s.cache, parkKey(s.target), c.t + 7_000)
    await fill(s)
    const probes: number[] = []
    const take = async (real: () => Promise<unknown>) => (probes.push(c.t - start), real())
    const start = c.t
    const lines = stderrLines()
    await routeStart(s.vitest as never, s.opts, s.run, { sleep, now, take } as never)
    expect(s.sent, 'sent once').toHaveLength(1)
    expect(probes, 'at 0 and at 15 s').toEqual([0, 15_000])
    expect(c.t - start, 'the send decided at the 15 s re-check').toBe(15_000)
    const goes = lines.findIndex((l) => l.line.includes('is no longer parked'))
    const beats = lines.slice(0, goes).filter((l) => l.line.includes('still waiting')).length
    expect(beats, 'every heartbeat up to the 15 s re-check printed, and none checked the target').toBeGreaterThanOrEqual(140)
    s.run.close()
  })

  it('the admission journals the wait the route captured, not a second clock read', async () => {
    let a = Date.now()
    const admissionClock = () => (a += 700)
    const kept = setup(3, { now: admissionClock })
    await routeStart(kept.vitest as never, kept.opts, kept.run)
    await kept.run.onTestRunStart(kept.vitest.specs as never)
    expect(admits(kept.rows())).toEqual([expect.objectContaining({ waitedS: 0 })])
    kept.run.close()

    const { c, now } = clocked()
    const s = setup(1, { now: admissionClock })
    s.opts.health!.rerouteEveryMs = 1000
    parkNow(s)
    const [normal] = await fill(s)
    let sleeps = 0
    const sleep = async (ms: number) => {
      c.t += ms
      if (++sleeps === 2) await kill(normal!)
    }
    await routeStart(s.vitest as never, s.opts, s.run, { sleep, now } as never)
    expect(heldSlots(s.queue), 'the slot, taken on the third probe').toEqual(['slot-0', 'fast-0'])
    await s.run.onTestRunStart(s.vitest.specs as never)
    expect(admits(s.rows())).toEqual([expect.objectContaining({ waitedS: 2 })])
    s.run.close()
  })

  it('a queue that is off does not wait: the run stays here at once', async () => {
    const s = setup(1, { target: { traits: ['elsewhere'] }, extra: { requires: { traits: ['elsewhere'] } }, queue: { dir: 'relative/queue' } })
    parkNow(s)
    await returnsWithoutWaiting(s)
    expect(s.sent).toEqual([])
    s.run.close()
  })

  it('CONTROL: a queue that is off, and a healthy target: the target takes the run', async () => {
    const s = setup(1, { target: { traits: ['elsewhere'] }, extra: { requires: { traits: ['elsewhere'] } }, queue: { dir: 'relative/queue' } })
    await routeStart(s.vitest as never, s.opts, s.run)
    expect(s.sent).toHaveLength(1)
    s.run.close()
  })

  it('a run the send check would keep here does not wait (a sent file in the run folder)', async () => {
    const s = setup(1)
    mkdirSync(join(process.cwd(), '.dvitest-run'), { recursive: true })
    writeFileSync(join(process.cwd(), '.dvitest-run', 'notes.txt'), 'x\n')
    parkNow(s)
    await fill(s)
    await returnsWithoutWaiting(s)
    expect(s.sent).toEqual([])
    s.run.close()
  })

  it('the bound starts once the send check has passed: time spent late in the send check is not part of the wait', async () => {
    const BOUND = 59_000
    const LATE = 10_000
    const { c, now, sleep } = clocked()
    const s = setup(1, { queue: { maxWaitMs: BOUND, heartbeatMs: 1000 }, now })
    s.opts.health!.rerouteEveryMs = 15_000
    park(s.cache, parkKey(s.target), c.t + 10 * BOUND)
    await fill(s)
    // the send check's last read of the config (--shard) takes LATE
    let once = false
    Object.defineProperty(s.vitest.config, 'shard', {
      get() {
        if (!once) c.t += LATE
        once = true
        return undefined
      },
    })
    const checkEnd = c.t + LATE
    const probes: number[] = []
    const take = async (real: () => Promise<unknown>) => (probes.push(c.t - checkEnd), real())
    const lines = stderrLines()
    await routeStart(s.vitest as never, s.opts, s.run, { sleep, now, take } as never)
    expect(once, 'CONTROL: the send check read --shard').toBe(true)
    expect(probes, 'a re-check every interval from the end of the send check').toEqual([0, 15_000, 30_000, 45_000])
    const beats = lines.filter((l) => l.line.includes('still waiting'))
    expect(beats.at(-1)?.line, 'still waiting just before the bound').toContain('waited 58s')
    expect(c.t - checkEnd, 'the wait ends at the bound, counted from the end of the send check').toBe(BOUND)
    expect(s.sent).toEqual([])
    s.run.close()
  })

  it("a fast lane won in the wait and given back by a run that is not small keeps the wait's bound: the overflow slot on the first walk", async () => {
    const BOUND = 60_000
    const { d, sleep, now } = drivenSleep()
    const s = setup(1, { queue: { maxWaitMs: BOUND }, now })
    park(s.cache, parkKey(s.target), d.t + 10 * BOUND)
    const [, fast] = await fill(s)
    const waitStart = d.t
    const started = routeStart(s.vitest as never, s.opts, s.run, { sleep, now })
    await waitFor(() => d.calls.length === 1, 30_000, 'the first sleep of the wait')
    await kill(fast!)
    d.free = true
    d.wake()
    await started
    expect(heldSlots(s.queue), 'the fast lane, won in the wait').toEqual(['slot-0', 'fast-0'])
    const laneWon = d.t
    expect(laneWon, 'CONTROL: the lane is won after the wait began').toBe(waitStart + INTERVAL)
    // the wait's own bound, while a bound counted from the lane is still ahead
    d.t = waitStart + BOUND
    expect(d.t).toBeLessThan(laneWon + BOUND)
    const big = Array.from({ length: 11 }, (_, i) => ({ ...s.vitest.specs[0]!, moduleId: `/x/f${i}.test.mjs` }))
    expect(await firstWalk(s, big), 'the bound counted from the wait').toBe('admitted')
    expect(admits(s.rows())).toEqual([expect.objectContaining({ forced: 'wait', slot: 'overflow' })])
    s.run.close()
  })

  it('the send check runs again at the send, on the tree as it is then: a tree that became unsendable during the wait is not sent', async () => {
    const s = setup(1)
    parkNow(s)
    await fill(s)
    const { d, sleep, now } = drivenSleep()
    const lines = stderrLines()
    const started = routeStart(s.vitest as never, s.opts, s.run, { sleep, now })
    await waitFor(() => d.calls.length === 1, 30_000, 'the first sleep of the wait')
    mkdirSync(join(process.cwd(), '.dvitest-run'), { recursive: true })
    writeFileSync(join(process.cwd(), '.dvitest-run', 'notes.txt'), 'x\n')
    unpark(s)
    d.free = true
    d.wake()
    await started
    expect(s.sent).toEqual([])
    expect(lines.some((l) => l.line.includes('the folder the run uses on the target'))).toBe(true)
    s.run.close()
  })

  it('CONTROL: a stay for maxFiles does not wait', async () => {
    const s = setup(3, { target: { maxFiles: 1 } })
    s.opts.health!.rerouteEveryMs = 3_600_000
    parkNow(s)
    await fill(s)
    const lines = stderrLines()
    await routeStart(s.vitest as never, s.opts, s.run)
    expect(lines.filter((l) => l.line.includes('waits for a local slot or a target'))).toEqual([])
    expect(waitingHere(s.queue)).toEqual([])
    expect(heldSlots(s.queue)).toEqual(['slot-0', 'fast-0'])
    expect(s.sent).toEqual([])
    s.run.close()
  })
})

/** The blocking transport's run calls, counted as they come (before its gate opens). */
const started = new WeakMap<Setup, number>()
const calls = (s: Setup) => started.get(s) ?? 0

describe('preferFiles and neverLocal at the start', () => {
  const NEVER = 'the whole suite'
  const line = (why: string) => `dvitest: this run never runs here (${NEVER}), and no target takes it (${why})`
  const never = { neverLocal: () => NEVER }
  const failure = async (p: Promise<void>) => {
    const e = await p.then(() => null, (x: unknown) => x)
    if (!(e instanceof Error)) throw new Error('the start did not fail')
    return e.message
  }
  const refused = (s: Setup) => s.rows().filter((r) => r.refused === true)

  // the fixture tree tracks one test file: the size rule is the route's (prefer-never.test.ts)
  it('preferFiles: a run of preferFiles files goes to the quiet preferred target, a local slot free; its row says preferFiles', async () => {
    const s = setup(1, { target: { preferFiles: 1 } })
    await routeStart(s.vitest as never, s.opts, s.run)
    expect(s.sent).toHaveLength(1)
    expect(s.sent[0]!.held, 'no local slot held at the send').toEqual([])
    s.run.close()
    expect(s.rows().filter((r) => r.remote === 'box')).toEqual([expect.objectContaining({ routedBy: 'preferFiles' })])
  })

  it('preferFiles: a run of ours in flight on the target (a live in-flight file) -> the free local slot', async () => {
    const s = setup(1, { target: { preferFiles: 1 } })
    const ticket = enterInFlight(s.queue, { runId: 'r-other', target: 'box', since: Date.now(), files: 3 })
    expect(ticket, 'CONTROL: the in-flight file was made').not.toBeNull()
    try {
      await routeStart(s.vitest as never, s.opts, s.run)
    } finally {
      ticket?.leave()
    }
    expect(s.sent).toEqual([])
    expect(heldSlots(s.queue), 'the probed local slot, kept').toEqual(['slot-0'])
    s.run.close()
  })

  /** A preferred target A whose transport fails before the run starts, and a target B. */
  const two = (s: Setup, a: Partial<Target>) => {
    const A: Target = { name: 'a', transport: transport(s.sent, s.queue, { at: () => 0 }), preferFiles: 1, ...a }
    const B: Target = { ...s.target, name: 'b' }
    s.opts.targets = [A, B]
    return { A, B }
  }

  it('preferFiles: the preferred target fails before it starts -> the run goes to the next target, and the row says preferFiles', async () => {
    const s = setup(1)
    two(s, {})
    await routeStart(s.vitest as never, s.opts, s.run)
    expect(s.sent, 'a, then b').toHaveLength(2)
    s.run.close()
    expect(s.rows().filter((r) => r.remote !== undefined)).toEqual([expect.objectContaining({ remote: 'b', routedBy: 'preferFiles' })])
  })

  it('preferFiles: the policy refuses the preferred target -> the run goes to the next target, not refused', async () => {
    const s = setup(1)
    const { A } = two(s, {})
    A.transport = transport(s.sent, s.queue)
    s.opts.policy = (_specs: unknown, ctx: { target?: string }) => (ctx.target === 'a' ? { refuse: 'not a' } : undefined)
    await routeStart(s.vitest as never, s.opts, s.run)
    expect(s.sent, 'b only').toHaveLength(1)
    s.run.close()
    expect(s.rows().filter((r) => r.refused === true)).toEqual([])
    expect(s.rows().filter((r) => r.remote !== undefined)).toEqual([expect.objectContaining({ remote: 'b', routedBy: 'preferFiles' })])
  })

  it('CONTROL: the preferred target is the only target and fails -> the run comes back here', async () => {
    const s = setup(1, { target: { preferFiles: 1 }, failAt: () => 0 })
    await routeStart(s.vitest as never, s.opts, s.run)
    expect(s.sent).toHaveLength(1)
    expect(s.rows().filter((r) => r.remote !== undefined)).toEqual([])
    s.run.close()
  })

  it('after the run moves past the preferred target (the policy refused it), its claim is given back: a second big run may prefer it', async () => {
    const s = setup(1, { queue: { budget: 1 } })
    let open = () => {}
    const gate = new Promise<void>((r) => (open = r))
    const sentA: Sent[] = []
    const inner = transport(s.sent, s.queue)
    let onB = 0
    const blocking: Transport = { name: 'blocking', probe: async () => {}, run: async (r) => ((onB += 1), await gate, inner.run(r)) }
    s.opts.targets = [{ name: 'a', transport: transport(sentA, s.queue), preferFiles: 1 }, { name: 'b', transport: blocking }]
    let refused = false
    s.opts.policy = (_specs: unknown, ctx: { target?: string }) => (ctx.target === 'a' && !refused ? ((refused = true), { refuse: 'not now' }) : undefined)
    const first = routeStart(s.vitest as never, s.opts, s.run)
    await waitFor(() => onB === 1, 30_000, 'the first run on b')
    const v2 = fakeVitest(process.cwd(), 1)
    const run2 = new QueueRun(v2 as never, s.opts, { out: () => {} })
    await routeStart(v2 as never, s.opts, run2)
    open()
    await first
    expect(sentA, 'the second run went to a').toHaveLength(1)
    run2.close()
    s.run.close()
    expect(s.rows().filter((r) => r.remote === 'a')).toEqual([expect.objectContaining({ routedBy: 'preferFiles' })])
  })

  it('preferFiles is claimed at the decision: two runs at once -> one goes to the target, the other keeps the free local slot', async () => {
    const s = setup(1, { queue: { budget: 1 } })
    let open = () => {}
    const gate = new Promise<void>((r) => (open = r))
    const inner = transport(s.sent, s.queue)
    const blocking: Transport = { name: 'blocking', probe: async () => {}, run: async (r) => (started.set(s, calls(s) + 1), await gate, inner.run(r)) }
    s.opts.targets = [{ name: 'box', transport: blocking, preferFiles: 1 }]
    // BOTH AT ONCE: neither run's attempt is in flight when the other decides
    const v2 = fakeVitest(process.cwd(), 1)
    const run2 = new QueueRun(v2 as never, s.opts, { out: () => {} })
    const first = routeStart(s.vitest as never, s.opts, s.run)
    const second = routeStart(v2 as never, s.opts, run2)
    const how = await Promise.race([Promise.race([first, second]).then(() => 'decided'), waitFor(() => calls(s) >= 2, 30_000, 'a second send').then(() => 'sent')])
    open()
    await Promise.all([first, second])
    expect(how, 'one run did not go to the claimed target').toBe('decided')
    expect(calls(s), 'one run at the target').toBe(1)
    expect(heldSlots(s.queue), 'the other run keeps the free local slot').toEqual(['slot-0'])
    s.run.close()
    run2.close()
    expect(s.rows().filter((r) => r.routedBy === 'preferFiles')).toHaveLength(1)
  })

  it('CONTROL: one after the other (the first finished) -> both go to the preferred target', async () => {
    const s = setup(1, { target: { preferFiles: 1 } })
    await routeStart(s.vitest as never, s.opts, s.run)
    s.run.close()
    const v2 = fakeVitest(process.cwd(), 1)
    const run2 = new QueueRun(v2 as never, s.opts, { out: () => {} })
    await routeStart(v2 as never, s.opts, run2)
    run2.close()
    expect(s.sent).toHaveLength(2)
    expect(s.rows().filter((r) => r.routedBy === 'preferFiles')).toHaveLength(2)
  })

  it('neverLocal: a free local slot and a healthy target -> the target; its row says neverLocal', async () => {
    const s = setup(1, { extra: never })
    await routeStart(s.vitest as never, s.opts, s.run)
    expect(s.sent).toHaveLength(1)
    expect(s.sent[0]!.held).toEqual([])
    s.run.close()
    expect(s.rows().filter((r) => r.remote === 'box')).toEqual([expect.objectContaining({ routedBy: `neverLocal: ${NEVER}` })])
  })

  it('CONTROL: neverLocal returning nothing -> the free local slot', async () => {
    const s = setup(3, { extra: { neverLocal: () => null } })
    await routeStart(s.vitest as never, s.opts, s.run)
    expect(s.sent).toEqual([])
    expect(heldSlots(s.queue)).toEqual(['slot-0'])
    s.run.close()
  })

  it('neverLocal + every target paused: the start fails with the line, holds no slot, and its row says why', async () => {
    const s = setup(3, { target: { paused: true }, extra: never })
    const lines = stderrLines()
    expect(await failure(routeStart(s.vitest as never, s.opts, s.run))).toBe(line('every target is paused'))
    expect(heldSlots(s.queue)).toEqual([])
    expect(lines.filter((l) => l.line.includes('stays here'))).toEqual([])
    expect(refused(s)).toEqual([expect.objectContaining({ refusal: line('every target is paused'), routedBy: `neverLocal: ${NEVER}` })])
    s.run.close()
    expect(heldSlots(s.queue)).toEqual([])
  })

  it('neverLocal + a parked target: the wait never takes the free local slot, and at the bound the start fails, with no overflow slot', async () => {
    const BOUND = 1200
    const s = setup(1, { queue: { maxWaitMs: BOUND }, extra: never })
    park(s.cache, parkKey(s.target), Date.now() + 60_000)
    const lines = stderrLines()
    const msg = await failure(routeStart(s.vitest as never, s.opts, s.run))
    expect(msg).toMatch(/^dvitest: this run never runs here \(the whole suite\), and no target takes it \(no healthy target, and none came back in \d+s\)$/)
    expect(lines.some((l) => l.line.includes('this run waits for a target')), 'CONTROL: it waited').toBe(true)
    expect(heldSlots(s.queue), 'no slot: the free one was never taken, and no overflow').toEqual([])
    expect(s.sent).toEqual([])
    s.run.close()
    expect(admits(s.rows())).toEqual([])
  })

  it('neverLocal throws: the start fails with its message, holding no slot', async () => {
    const s = setup(3, { extra: { neverLocal: () => {
      throw new Error('boom')
    } } })
    expect(await failure(routeStart(s.vitest as never, s.opts, s.run))).toBe('dvitest: neverLocal failed (boom)')
    expect(heldSlots(s.queue)).toEqual([])
    s.run.close()
  })

  it('localOnly and neverLocal both give a reason: the start fails, holding no slot', async () => {
    const s = setup(3, { extra: { ...never, localOnly: () => 'needs the local docker' } })
    expect(await failure(routeStart(s.vitest as never, s.opts, s.run))).toBe(line('localOnly: needs the local docker'))
    expect(heldSlots(s.queue)).toEqual([])
    s.run.close()
  })

  it('neverLocal + a send check that would keep the run here: the start fails, never runs here', async () => {
    const s = setup(1, { extra: never })
    mkdirSync(join(process.cwd(), '.dvitest-run'), { recursive: true })
    writeFileSync(join(process.cwd(), '.dvitest-run', 'notes.txt'), 'x\n')
    const lines = stderrLines()
    expect(await failure(routeStart(s.vitest as never, s.opts, s.run))).toMatch(/^dvitest: this run never runs here \(the whole suite\), and no target takes it \(a sent file is in `\.dvitest-run\/`/)
    expect(lines.filter((l) => l.line.includes('stays here'))).toEqual([])
    expect(heldSlots(s.queue)).toEqual([])
    expect(s.sent).toEqual([])
    s.run.close()
  })

  it('the refused row of a start neverLocal failed has the annotate fields and stayedHere, as other refused rows', async () => {
    const s = setup(1, { extra: { ...never, annotate: () => ({ team: 'core' }) } })
    mkdirSync(join(process.cwd(), '.dvitest-run'), { recursive: true })
    writeFileSync(join(process.cwd(), '.dvitest-run', 'notes.txt'), 'x\n')
    await failure(routeStart(s.vitest as never, s.opts, s.run))
    expect(refused(s)).toEqual([expect.objectContaining({ team: 'core', stayedHere: 'run folder: .dvitest-run/notes.txt', routedBy: `neverLocal: ${NEVER}` })])
    s.run.close()
  })

  it('neverLocal + a target that cannot start the run: the start fails, never runs here', async () => {
    const s = setup(1, { extra: never, failAt: () => 0 })
    expect(await failure(routeStart(s.vitest as never, s.opts, s.run))).toMatch(/^dvitest: this run never runs here \(the whole suite\), and no target takes it \(.+\)$/)
    expect(s.sent, 'CONTROL: it was sent').toHaveLength(1)
    expect(heldSlots(s.queue)).toEqual([])
    s.run.close()
  })
})

describe('the wait\'s sleep and its settings', () => {
  it('a timed sleep leaves no abort listener behind', async () => {
    const ctl = new AbortController()
    for (let i = 0; i < 5; i++) await abortableSleep(1, ctl.signal)
    expect(getEventListeners(ctl.signal, 'abort')).toHaveLength(0)
  })

  for (const key of ['rerouteEveryMs', 'parkMs'] as const) {
    for (const bad of [50, 0, Number.NaN, Number.POSITIVE_INFINITY, '1000']) {
      it(`health.${key} = ${String(bad)}: the config load fails, naming it`, () => {
        expect(() => queuePlugin({ health: { [key]: bad } as never })).toThrow(new RegExp(`health\\.${key}`))
      })
    }
    it(`CONTROL: health.${key} = 100 passes`, () => {
      expect(() => queuePlugin({ health: { [key]: 100 } })).not.toThrow()
    })
  }
})

describe('RW1-RW3: the route waiter says where the run may go', () => {
  const box = (name: string, sent: Sent[], queue: string): Target => ({ name, transport: transport(sent, queue) })

  /** Start the route's wait, read this run's waiting entry, then close the start. */
  async function waiterOf(s: Setup, parked: string[]) {
    for (const name of parked) park(s.cache, parkKey(s.opts.targets!.find((x) => x.name === name)!), Date.now() + 60_000)
    await fill(s)
    const started = routeStart(s.vitest as never, s.opts, s.run)
    await waitFor(() => waitingHere(s.queue).length === 1, 30_000, 'the waiting entry')
    const w = waitingHere(s.queue)[0]!
    s.run.close()
    await started
    return w
  }
  const fill = async (s: Setup) => [await hold(s.queue, { budget: 1 }), await hold(s.queue, { budget: 0, fast: true })]

  it('RW1: the targets it waits for (a refused one absent), local true, and the file count', async () => {
    const s = setup(1)
    s.opts.targets = [box('box-a', s.sent, s.queue), box('box-b', s.sent, s.queue), box('box-c', s.sent, s.queue)]
    s.opts.policy = (_specs: unknown, ctx: { target?: string }) => (ctx.target === 'box-c' ? { refuse: 'not this one' } : 'admit')
    const w = await waiterOf(s, ['box-a', 'box-b'])
    expect(w).toMatchObject({ files: 1, local: true, targets: ['box-a', 'box-b'] })
    expect(s.sent).toEqual([])
  })

  it('RW2: a run neverLocal keeps from this machine: local false', async () => {
    const s = setup(1, { extra: { neverLocal: () => 'the whole suite' } })
    const w = await waiterOf(s, ['box'])
    expect(w).toMatchObject({ files: 1, local: false, targets: ['box'] })
  })

  for (const [shard, files] of [[true, 2], [false, 4]] as const) {
    it(`RW3${shard ? '' : ' CONTROL'}: a run of 4 files${shard ? ' with --shard 1/2' : ''}: files ${files}`, async () => {
      const s = setup(4)
      for (const spec of s.vitest.specs.slice(1)) writeFileSync(spec.moduleId, "import { test } from 'vitest'\ntest('x', () => {})\n")
      if (shard) {
        s.vitest.config.shard = { index: 1, count: 2 }
        ;(s.vitest as Record<string, unknown>)._shardSpecifications = async (all: unknown[]) => all.slice(0, 2)
      }
      const w = await waiterOf(s, ['box'])
      expect(w).toMatchObject({ files, local: true, targets: ['box'] })
    })
  }
})
