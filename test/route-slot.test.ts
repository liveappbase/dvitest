// Pins what the route does with a LOCAL SLOT at the start of an auto run (remote/start.ts), in this
// process, with a fake vitest, a fake transport object and holders in their own processes:
// - KEEP THE PROBED SLOT: a run that stays because a local slot is free keeps the slot the probe
//   took. Between the decision and onTestRunStart another process cannot take it; onTestRunStart
//   admits on it (waited 0, no second slot); close() gives it back, also with no onTestRunStart and
//   after a refusal. A kept fast-lane slot under a run that is not small still waits for a normal
//   slot and then gives the fast lane back.
// - WAIT IN THE ROUTE: a run that stays because no target is healthy waits in the route. A target
//   that is unparked during the wait takes the run within one interval, with no local slot held at
//   the send, and traitsFor and localOnly asked once; CONTROL: a target that stays parked -> the run
//   keeps the first local slot that frees, and its row counts the wait. A slot that frees with the
//   target -> the slot wins and the run never sends. Ctrl-C during the wait: exit 130, no row, no
//   slot. close() during the wait: no row, no slot. THE BOUND: past queue.maxWaitMs, counted from the
//   route's wait, the run takes the overflow slot (one forced row), as a wait in the queue does.
//   CONTROL: a stay for maxFiles does not wait.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { QueueRun } from '../src/plugin.js'
import { cacheDir, park, parkKey } from '../src/remote/health.js'
import { routeStart } from '../src/remote/start.js'
import type { RemoteOptions, Target, Transport, TransportRun } from '../src/remote/types.js'
import { cleanupFixtures, tempDir } from './support/fixture.js'
import { holder, kill, killChildren, probe, sleep, slotFile, type Holder } from './support/queue.js'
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

function transport(sent: Sent[], queue: string): Transport {
  return {
    name: 'fake',
    async probe() {},
    async run(r: TransportRun) {
      sent.push({ at: Date.now(), held: heldSlots(queue) })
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

function setup(n: number, o: { target?: Partial<Target>; extra?: Record<string, any>; queue?: Record<string, number> } = {}): Setup {
  const dir = freshRemote()
  const queue = join(tempDir(), 'queue')
  const cache = join(tempDir(), 'cache')
  process.chdir(dir)
  process.argv = [process.execPath, join(dir, 'node_modules', 'vitest', 'vitest.mjs'), 'run']
  for (const k of ['DVITEST_ROLE', 'DVITEST_CHILD', 'DVITEST_QUEUE_HELD', 'DVITEST_LOCAL', 'DVITEST_TARGET', 'DVITEST_QUEUE_DIR', 'DVITEST_QUEUE_SLOTS']) delete process.env[k]
  process.env.DVITEST_CACHE_DIR = cache
  const sent: Sent[] = []
  const target: Target = { name: 'box', transport: transport(sent, queue), ...o.target }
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
    run.close()
    expect(heldSlots(s.queue)).toEqual([])
    expect(admits(s.rows())).toEqual([])
  })

  it('a kept fast-lane slot under a run that is not small waits for a normal slot, then gives the fast lane back', async () => {
    const s = setup(3)
    const other = await hold(s.queue, { budget: 1 })
    expect(other.answer.held).toBe(true)
    await routeStart(s.vitest as never, s.opts, s.run)
    expect(heldSlots(s.queue), 'the fast lane the probe took is kept').toEqual(['slot-0', 'fast-0'])
    const big = Array.from({ length: 11 }, (_, i) => ({ ...s.vitest.specs[0]!, moduleId: `/x/f${i}.test.mjs` }))
    let done = false
    const started = s.run.onTestRunStart(big as never).then(() => (done = true))
    await sleep(300)
    expect(done, 'a run that is not small does not run on the fast lane').toBe(false)
    await kill(other)
    await started
    expect(heldSlots(s.queue), 'the normal slot, and the fast lane given back').toEqual(['slot-0'])
    expect(s.run.heldSlot()).toBe('normal')
    s.run.close()
    expect(heldSlots(s.queue)).toEqual([])
  })
})

describe('wait in the route (no healthy target)', () => {
  const parkNow = (s: Setup) => park(s.cache, parkKey(s.target), Date.now() + 60_000)
  const unpark = (s: Setup) => park(s.cache, parkKey(s.target), 0)
  const fill = async (s: Setup) => [await hold(s.queue, { budget: 1 }), await hold(s.queue, { budget: 0, fast: true })]

  it('a target unparked during the wait takes the run within one interval, with no local slot held at the send; traitsFor and localOnly asked once', async () => {
    const s = setup(1)
    expect(cacheDir(process.env)).toBe(s.cache)
    parkNow(s)
    await fill(s)
    let finished = false
    const started = routeStart(s.vitest as never, s.opts, s.run).finally(() => (finished = true))
    await sleep(3 * INTERVAL)
    expect(finished, 'the run waits').toBe(false)
    const lines: { at: number; line: string }[] = []
    const write = process.stderr.write.bind(process.stderr)
    vi.spyOn(process.stderr, 'write').mockImplementation(((c: string | Uint8Array, ...rest: never[]) => (lines.push({ at: Date.now(), line: String(c) }), write(c, ...rest))) as never)
    const at = Date.now()
    unpark(s)
    await started
    expect(s.sent).toHaveLength(1)
    const moved = lines.find((l) => l.line.includes('is no longer parked'))
    expect(moved, 'the line that says the run goes to the target').toBeDefined()
    expect(moved!.at - at).toBeLessThan(INTERVAL + 400)
    expect(s.sent[0]!.held, "only the other runs' slots").toEqual(['slot-0', 'fast-0'])
    expect(s.calls).toEqual({ traitsFor: 1, localOnly: 1 })
    s.run.close()
  })

  it('CONTROL: a target that stays parked -> the run keeps the first local slot that frees, and its row counts the wait', async () => {
    const s = setup(1)
    parkNow(s)
    const [normal] = await fill(s)
    let finished = false
    const started = routeStart(s.vitest as never, s.opts, s.run).finally(() => (finished = true))
    await sleep(1200)
    expect(finished, 'the run waits').toBe(false)
    await kill(normal!)
    await started
    expect(s.sent).toEqual([])
    expect(heldSlots(s.queue), 'the freed slot, held by this run').toEqual(['slot-0', 'fast-0'])
    await s.run.onTestRunStart(s.vitest.specs as never)
    const rows = admits(s.rows())
    expect(rows).toEqual([expect.objectContaining({ slot: 'normal', stayedHere: 'no healthy target' })])
    expect(rows[0].waitedS).toBeGreaterThanOrEqual(1)
    s.run.close()
    expect(heldSlots(s.queue)).toEqual(['fast-0'])
  })

  it('a slot that frees with the target: the slot wins, and the run never sends', async () => {
    const s = setup(1)
    parkNow(s)
    const [normal] = await fill(s)
    const started = routeStart(s.vitest as never, s.opts, s.run)
    await sleep(2 * INTERVAL)
    await kill(normal!)
    unpark(s)
    await started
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
    await sleep(2 * INTERVAL)
    process.emit('SIGINT')
    await started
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
    await sleep(2 * INTERVAL)
    expect(finished, 'CONTROL: the run waits').toBe(false)
    s.run.close()
    await started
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
    await routeStart(s.vitest as never, s.opts, s.run)
    await s.run.onTestRunStart(s.vitest.specs as never)
    const took = Date.now() - t0
    expect(took).toBeGreaterThanOrEqual(BOUND)
    expect(took, 'the bound is counted once, from the route\'s wait').toBeLessThan(BOUND + 1000)
    expect(admits(s.rows())).toEqual([expect.objectContaining({ forced: 'wait', slot: 'overflow', stayedHere: 'no healthy target' })])
    expect(heldSlots(s.queue)).toEqual(['slot-0', 'slot-1', 'fast-0'])
    expect(s.sent).toEqual([])
    s.run.close()
  })

  it('CONTROL: a stay for maxFiles does not wait', async () => {
    const s = setup(3, { target: { maxFiles: 1 } })
    parkNow(s)
    await fill(s)
    const t0 = Date.now()
    await routeStart(s.vitest as never, s.opts, s.run)
    expect(Date.now() - t0).toBeLessThan(INTERVAL)
    expect(heldSlots(s.queue)).toEqual(['slot-0', 'fast-0'])
    expect(s.sent).toEqual([])
    s.run.close()
  })
})
