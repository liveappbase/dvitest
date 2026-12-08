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
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getEventListeners } from 'node:events'
import { QueueRun, queuePlugin } from '../src/plugin.js'
import { cacheDir, park, parkKey } from '../src/remote/health.js'
import { queueState, statusReport } from '../src/queue/status.js'
import { listWaiters } from '../src/queue/waiters.js'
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

function transport(sent: Sent[], queue: string, fail = false): Transport {
  return {
    name: 'fake',
    async probe() {},
    async run(r: TransportRun) {
      sent.push({ at: Date.now(), held: heldSlots(queue) })
      if (fail) throw new Error('the target could not start the run')
      r.onStderr(Buffer.from(`dvitest: started ${r.run}\n`))
      return { code: 0, stdout: tarOf({ [`blob/${r.run}.json`]: goodBlob(), rc: '0\n', top: '/target/top', modules: JSON.stringify({ run: r.run, modules: [], own: [] }) }) }
    },
  }
}

const heldSlots = (queue: string) => ['slot-0', 'slot-1', 'fast-0'].filter((n) => probe(slotFile(queue, n)) === 'held')

function fakeVitest(root: string, n: number) {
  const project = { name: '', config: { maxWorkers: 4 } }
  const specs = Array.from({ length: n }, (_, i) => ({ moduleId: join(root, 'tests', i === 0 ? 'b.test.mjs' : `f${i}.test.mjs`), project }))
  return {
    version: VERSION,
    config: { watch: false, reporters: [] as unknown[], root } as Record<string, any> & { watch: boolean; reporters: unknown[]; root: string },
    projects: [],
    globTestSpecifications: async () => specs as never[],
    clearSpecificationsCache: () => {},
    onClose: () => {},
    specs,
  }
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

function setup(n: number, o: { target?: Partial<Target>; extra?: Record<string, any>; queue?: Record<string, number>; failSend?: boolean } = {}): Setup {
  const dir = freshRemote()
  const queue = join(tempDir(), 'queue')
  const cache = join(tempDir(), 'cache')
  process.chdir(dir)
  process.argv = [process.execPath, join(dir, 'node_modules', 'vitest', 'vitest.mjs'), 'run']
  for (const k of ['DVITEST_ROLE', 'DVITEST_CHILD', 'DVITEST_QUEUE_HELD', 'DVITEST_LOCAL', 'DVITEST_TARGET', 'DVITEST_QUEUE_DIR', 'DVITEST_QUEUE_SLOTS']) delete process.env[k]
  process.env.DVITEST_CACHE_DIR = cache
  const sent: Sent[] = []
  const target: Target = { name: 'box', transport: transport(sent, queue, o.failSend), ...o.target }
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
  const run = new QueueRun(vitest as never, opts, { out: () => {} })
  const journal = join(queue, 'admits.jsonl')
  const rows = () => (existsSync(journal) ? readFileSync(journal, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [])
  return { queue, cache, vitest, opts, run, sent, target, rows, calls }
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

  /** The wait's sleep, driven by the cell: each call is counted, and waits until `wake()` (or not
   *  at all once `free` is set: a second sleep is then counted, never a hang). */
  function drivenSleep() {
    const d = { calls: [] as number[], wake: () => {}, free: false }
    const sleep = (ms: number, signal: AbortSignal) =>
      new Promise<void>((resolve) => {
        d.calls.push(ms)
        if (d.free) return resolve()
        d.wake = resolve
        signal.addEventListener('abort', () => resolve(), { once: true })
      })
    return { d, sleep }
  }

  it('a target unparked during the wait takes the run at the next re-check, with no local slot held at the send; traitsFor and localOnly asked once', async () => {
    const s = setup(1)
    expect(cacheDir(process.env)).toBe(s.cache)
    parkNow(s)
    await fill(s)
    const { d, sleep } = drivenSleep()
    const lines = stderrLines()
    const started = routeStart(s.vitest as never, s.opts, s.run, { sleep })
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
    const { d, sleep } = drivenSleep()
    const started = routeStart(s.vitest as never, s.opts, s.run, { sleep })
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
    const { d, sleep } = drivenSleep()
    const started = routeStart(s.vitest as never, s.opts, s.run, { sleep })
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
    const t0 = Date.now()
    const lines = stderrLines()
    await routeStart(s.vitest as never, s.opts, s.run)
    const said = lines.map((l) => l.line).join('')
    expect(said).toMatch(/dvitest: this run stays here — no healthy target, and no local slot after \d+s: past the queue's bound/)
    expect(said).not.toContain('a local slot is free')
    await s.run.onTestRunStart(s.vitest.specs as never)
    const took = Date.now() - t0
    expect(took).toBeGreaterThanOrEqual(BOUND)
    expect(took, 'the bound is counted once, from the route\'s wait').toBeLessThan(2 * BOUND)
    expect(admits(s.rows())).toEqual([expect.objectContaining({ forced: 'wait', slot: 'overflow', stayedHere: 'no healthy target' })])
    expect(heldSlots(s.queue)).toEqual(['slot-0', 'slot-1', 'fast-0'])
    expect(s.sent).toEqual([])
    s.run.close()
  })

  it('a run that needs a trait this machine lacks: a slot that frees with the target, on one poll -> the target', async () => {
    const s = setup(1, { target: { traits: ['elsewhere'] }, extra: { requires: { traits: ['elsewhere'] } } })
    parkNow(s)
    const [normal] = await fill(s)
    const { d, sleep } = drivenSleep()
    const started = routeStart(s.vitest as never, s.opts, s.run, { sleep })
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
    const BOUND = 4000
    const s = setup(1, { queue: { maxWaitMs: BOUND }, failSend: true })
    parkNow(s)
    await fill(s)
    const t0 = Date.now()
    const started = routeStart(s.vitest as never, s.opts, s.run)
    await waitFor(() => waitingHere(s.queue).length === 1, 30_000, 'the waiting entry')
    await sleep(2500)
    unpark(s)
    await started
    expect(s.sent).toHaveLength(1)
    await s.run.onTestRunStart(s.vitest.specs as never)
    expect(Date.now() - t0, 'one bound, from the start of the wait').toBeLessThan(BOUND + 1500)
    expect(admits(s.rows())).toEqual([expect.objectContaining({ forced: 'wait', slot: 'overflow' })])
    s.run.close()
  })

  const returnsWithoutWaiting = async (s: Setup) => {
    const lines = stderrLines()
    const started = routeStart(s.vitest as never, s.opts, s.run)
    const how = await Promise.race([started.then(() => 'returned'), waitFor(() => waitingHere(s.queue).length > 0, 30_000, 'a waiting entry').then(() => 'waited')])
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
    const { d, sleep } = drivenSleep()
    let takes = 0
    const take = async (real: () => Promise<unknown>) => {
      // the second try, after the slot freed: the start closes while the probe takes it
      if (++takes === 2) s.run.close()
      return real()
    }
    const started = routeStart(s.vitest as never, s.opts, s.run, { sleep, take: take as never })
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
