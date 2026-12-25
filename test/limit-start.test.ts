// Pins a target's limit THROUGH THE ROUTE OF A START (routeStart, remote/start.ts), in this process,
// with a fake vitest, fake transport objects, a queue folder whose local slots are held by other
// processes, and the project's options merged with a machine file and its limits.json (box-a is
// limited to 1; another run's ticket is held with a real kernel lock when a cell fills it):
// - THE ROWS carry the facts in `dvitest` on every kind: a send to the limited target (merged:
//   maxInFlight, inFlightAtSend, sentAt, leftAt, limitPick); a RED after the start (with leftAt); a
//   route that skipped box-a (`limitNotes` at `route`); a stale hint (box-a filled between the route
//   and the send): the run stays here and its LOCAL admission row has limitPick and a `dispatch`
//   note; a run that never runs here fails with a refused row that has them; a refused row (the
//   writer) has them.
// - THE WAIT: every target full -> the run waits, zero transport calls while the count is full; the
//   ticket drops -> the next round sends (no second sleep). A full target is not in the list the wait
//   hands on: when the taker cannot start the run, the full one never reaches the send (no dispatch
//   note, no line).
// - BACK INTO THE WAIT: two waiters at N=1 released by one ticket drop both pass the hint; one sends,
//   the other finds box-a full at the send and waits again (no local run, no nowhere row, no transport
//   call while the first runs), then sends once the first's ticket drops. CONTROLS: a run whose wait
//   bound is spent by the send keeps today's result (it stays here; a run that never runs here fails).
// - A TARGET THAT CANNOT BE COUNTED AT ALL (the queue off, the lock module not loaded) is left out of
//   the run at once: one line, zero calls to it, the next target, or a prompt failure of a run that
//   never runs here.
// - AN UNREADABLE TICKET UNDER THE LIMIT: the run still sends, with ONE line for it across the route
//   and the send, and a note for each phase.
// - THE PICK IS KEPT when the wait returns it: a run whose files changed in the wait stays here, and
//   its local row (and a no-files row, for an empty selection) has limitPick and the notes.
// - ROUND 3: DVITEST_TARGET is checked against every configured target before any is left out (a
//   typo fails, naming them; a configured target that cannot be counted is taken, with one line). A
//   target the policy refused in a wait round is never in a later wait or its waiter file. "waiting
//   again" is said only when the run then waits. A tickets folder that cannot be read gives ONE line,
//   naming the folder. After a limit wait the run's line says the target has room, never "parked".
// - ROUND 4: a run that cannot send (DVITEST_LOCAL=1, route 'local', a nested run, a run on a
//   target) leaves no target out: no throw for a DVITEST_TARGET typo, no line, no limit notes. One
//   tickets folder that cannot be read gives ONE folder line per run, and the wait's banner names it
//   once. The skip line of a run that may wait again never says what comes next ("waiting again"),
//   so a send check that keeps it here on the way back is the last word.
// - ROUND 5: a bound spent during the send keeps the run here at once (no second send check, no
//   wait banner, no waiter); with time left it waits again (CONTROL). A run whose shape keeps it here
//   (watch, coverage) leaves no target out; a plain run still does (CONTROL). One folder line per
//   run, also when two limited targets hit it at the send.
// - ROUND 2: a DVITEST_TARGET that names an uncountable target under `auto` is still a configured name
//   (the run falls back, one line; with no backup it stays here with one line). A parked or refused
//   backup cannot veto a run that waits again (its outbound check is not asked before the wait; a
//   refused one is not waited for); a backup the wait picks is still checked at the send (CONTROL).
//   A run the route sent AT ONCE waits again when the target is full at the send (bound not spent):
//   for a local slot or a target, or, for a run that never runs here, for a target only (no local
//   slot taken). A FIFO that appears after the hint and fills the last place gives ONE line. The
//   short lock's bound is the caller's (routeStart's limitLockMs). A run that waits again never says
//   "running here".
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { QueueRun } from '../src/plugin.js'
import { park, parkKey } from '../src/remote/health.js'
import { routeStart } from '../src/remote/start.js'
import type { RemoteOptions, Target, Transport, TransportRun } from '../src/remote/types.js'
import { cleanupFixtures, tempDir } from './support/fixture.js'
import { heldTicket, labelFor, limitFiles, machineTarget, mergedOpts, releaseTickets } from './support/limits.js'
import { listWaiters } from '../src/queue/waiters.js'
import { fifoTicket } from './support/limits.js'
import { holder, kill, killChildren, sleep, waitFor, type Holder } from './support/queue.js'
import { freshRemote } from './support/remote.js'
import { tarOf } from './support/tar.js'

afterAll(cleanupFixtures)

const VERSION = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'node_modules', 'vitest', 'package.json'), 'utf8')).version as string
const goodBlob = () => JSON.stringify([['1', '3', '4', null, 1, '5'], VERSION, '/target/top/tests/b.test.mjs', ['6'], [], {}, { filepath: '2', projectName: '7' }, ''])
const AFTER_LIST = Symbol.for('dvitest.test.afterList')
const isRoot = process.getuid?.() === 0
const INFLIGHT_IMPORT = Symbol.for('dvitest.test.inflightImport')


let saved: { cwd: string; argv: string[]; env: NodeJS.ProcessEnv }
const holders: Holder[] = []
beforeEach(() => {
  saved = { cwd: process.cwd(), argv: process.argv, env: { ...process.env } }
})
afterEach(async () => {
  delete (globalThis as Record<symbol, unknown>)[AFTER_LIST]
  delete (globalThis as Record<symbol, unknown>)[INFLIGHT_IMPORT]
  releaseTickets()
  for (const h of holders.splice(0)) await kill(h)
  killChildren()
  process.chdir(saved.cwd)
  process.argv = saved.argv
  for (const k of Object.keys(process.env)) if (!(k in saved.env)) delete process.env[k]
  Object.assign(process.env, saved.env)
  vi.restoreAllMocks()
})

type Play = 'ok' | 'not-ready' | 'die-after'

function setup(o: { targets?: Record<string, unknown>[]; limits?: Record<string, number>; play?: Record<string, Play>; extra?: Record<string, unknown>; queue?: Record<string, unknown>; holdFirst?: boolean } = {}) {
  const dir = freshRemote()
  const queue = join(tempDir(), 'queue')
  const cache = join(tempDir(), 'cache')
  process.chdir(dir)
  process.argv = [process.execPath, join(dir, 'node_modules', 'vitest', 'vitest.mjs'), 'run']
  for (const k of ['DVITEST_ROLE', 'DVITEST_CHILD', 'DVITEST_QUEUE_HELD', 'DVITEST_LOCAL', 'DVITEST_TARGET', 'DVITEST_QUEUE_DIR', 'DVITEST_QUEUE_SLOTS']) delete process.env[k]
  process.env.DVITEST_CACHE_DIR = cache
  const sent: string[] = []
  const gate = { open: () => {}, held: false }
  const transport: Transport = {
    name: 'fake',
    async probe() {},
    async run(r: TransportRun) {
      sent.push(r.target.name)
      const play = o.play?.[r.target.name] ?? 'ok'
      if (play === 'not-ready') return { code: 125, stdout: Buffer.alloc(0) }
      r.onStderr(Buffer.from(`dvitest: started ${r.run}\n`))
      // the first run is held in transport until the cell opens the gate
      if (o.holdFirst === true && sent.length === 1) await new Promise<void>((resolve) => ((gate.held = true), (gate.open = resolve)))
      if (play === 'die-after') return { code: 255, stdout: Buffer.alloc(0) }
      return { code: 0, stdout: tarOf({ [`blob/${r.run}.json`]: goodBlob(), rc: '0\n', top: '/target/top', modules: JSON.stringify({ run: r.run, modules: [], own: [] }) }) }
    },
  }
  const f = limitFiles(o.targets ?? [machineTarget('box-a'), machineTarget('box-b')], { maxInFlight: o.limits ?? { 'box-a': 1 } })
  const merged = mergedOpts(f, { queue: { dir: queue, budget: 1, pollMs: 50, maxWaitMs: 60_000, heartbeatMs: 60_000, ...o.queue }, health: { rerouteEveryMs: 200 }, ...o.extra })
  merged.targets = (merged.targets ?? []).map((t) => ({ ...t, transport }))
  const opts = merged as RemoteOptions & Record<string, any>
  const project = { name: '', config: { maxWorkers: 4 } }
  const specs = [{ moduleId: join(dir, 'tests', 'b.test.mjs'), project }]
  const vitest = { version: VERSION, config: { watch: false, reporters: [] as unknown[], root: dir } as Record<string, any> & { watch: boolean; reporters: unknown[]; root: string }, projects: [], globTestSpecifications: async () => [...specs] as never[], clearSpecificationsCache: () => {}, onClose: () => {} }
  const run = new QueueRun(vitest as never, opts, { out: () => {} } as never)
  const journal = join(queue, 'admits.jsonl')
  const rows = () => (existsSync(journal) ? readFileSync(journal, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [])
  const err = vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never)
  const lines = () => err.mock.calls.map((c) => String(c[0]))
  return { dir, queue, cache, opts, run, vitest, specs, sent, rows, lines, gate }
}

/** Hold this machine's normal slot and fast lane (other processes), so an auto run may leave. */
async function fill(queue: string): Promise<void> {
  holders.push(await holder('dvitest', queue, { budget: 1, label: 'another run' }))
  holders.push(await holder('dvitest', queue, { budget: 0, fast: true, label: 'another run' }))
}
const fillBox = (queue: string) => heldTicket(queue, 'r0.box-a.json', labelFor('r0', 'box-a'))

describe('the rows carry the facts', () => {
  it('a send to the limited target: maxInFlight, inFlightAtSend, sentAt, leftAt and limitPick', async () => {
    const s = setup()
    await fill(s.queue)
    await routeStart(s.vitest as never, s.opts, s.run)
    expect(s.sent).toEqual(['box-a'])
    s.run.close(0)
    const row = s.rows().find((r) => r.remote === 'box-a')
    expect(row?.dvitest, JSON.stringify(s.rows())).toMatchObject({ maxInFlight: 1, inFlightAtSend: 0, limitPick: 'box-a' })
    expect(row.dvitest.leftAt).toBeGreaterThanOrEqual(row.dvitest.sentAt)
  })
  it('a route that skipped the full target: the row of the send to box-b has a route note, and no limitPick', async () => {
    const s = setup()
    await fill(s.queue)
    fillBox(s.queue)
    await routeStart(s.vitest as never, s.opts, s.run)
    expect(s.sent).toEqual(['box-b'])
    s.run.close(0)
    const row = s.rows().find((r) => r.remote === 'box-b')
    expect(row?.dvitest?.limitNotes, JSON.stringify(s.rows())).toEqual([{ target: 'box-a', why: 'full', at: 'route' }])
    expect(row.dvitest.limitPick).toBeUndefined()
    expect(row.dvitest.maxInFlight).toBeUndefined()
  })
  it('a RED after the start: the row has leftAt and limitPick', async () => {
    const s = setup({ targets: [machineTarget('box-a')], play: { 'box-a': 'die-after' } })
    await fill(s.queue)
    await expect(routeStart(s.vitest as never, s.opts, s.run)).rejects.toThrow(/the run is RED/)
    const row = s.rows().find((r) => r.remote === 'box-a')
    expect(row?.dvitest, JSON.stringify(s.rows())).toMatchObject({ maxInFlight: 1, inFlightAtSend: 0, limitPick: 'box-a' })
    expect(typeof row.dvitest.leftAt).toBe('number')
  })
  it('CONTROL: a stale hint (box-a filled after the route) with the wait bound spent by the send: the run stays here; its local admission row has limitPick and a dispatch note', async () => {
    const s = setup({ targets: [machineTarget('box-a')], queue: { maxWaitMs: 100 } })
    await fill(s.queue)
    ;(globalThis as Record<symbol, unknown>)[AFTER_LIST] = async () => {
      fillBox(s.queue)
      await sleep(300)
    }
    await routeStart(s.vitest as never, s.opts, s.run)
    expect(s.sent).toEqual([])
    expect(s.lines().filter((l) => /this run waits for/.test(l)), 'the bound is spent: no wait again').toEqual([])
    for (const h of holders.splice(0)) await kill(h)
    await s.run.onTestRunStart(s.specs as never)
    s.run.close(0)
    const row = s.rows().find((r) => r.slot !== undefined)
    expect(row?.dvitest, JSON.stringify(s.rows())).toMatchObject({ limitPick: 'box-a', limitNotes: [{ target: 'box-a', why: 'full', at: 'dispatch' }] })
  })
  it('CONTROL: a run that never runs here and finds box-a filled at the send, its wait bound spent: it fails, and its refused row has limitPick and the note', async () => {
    const s = setup({ targets: [machineTarget('box-a')], extra: { neverLocal: () => 'the whole suite' }, queue: { maxWaitMs: 100 } })
    ;(globalThis as Record<symbol, unknown>)[AFTER_LIST] = async () => {
      fillBox(s.queue)
      await sleep(300)
    }
    await expect(routeStart(s.vitest as never, s.opts, s.run)).rejects.toThrow(/never runs here/)
    expect(s.sent).toEqual([])
    expect(s.lines().filter((l) => /this run waits for/.test(l)), 'the bound is spent: no wait again').toEqual([])
    const row = s.rows().find((r) => r.refused === true)
    expect(row?.dvitest, JSON.stringify(s.rows())).toMatchObject({ limitPick: 'box-a', limitNotes: [{ target: 'box-a', why: 'full', at: 'dispatch' }] })
  })
  it('the refused row (its writer) carries the facts the start noted', async () => {
    const s = setup()
    s.run.noteLimits(() => ({ limitPick: 'box-a', limitNotes: [{ target: 'box-a', why: 'full', at: 'wait' }] }))
    expect(() => s.run.refuseRemote('no run goes there', {})).toThrow(/refused/)
    expect(s.rows().find((r) => r.refused === true)?.dvitest).toEqual({ limitPick: 'box-a', limitNotes: [{ target: 'box-a', why: 'full', at: 'wait' }] })
  })
})

/** The wait's sleep and clock, driven by the cell: each sleep moves the clock by what it asked, is
 *  counted, and waits until `wake()`. */
function driven() {
  const d = { t: Date.now(), wake: () => {} }
  const sleeps: number[] = []
  const now = () => d.t
  const sleep = (ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve) => {
      sleeps.push(ms)
      d.t += ms
      d.wake = resolve
      signal.addEventListener('abort', () => resolve(), { once: true })
    })
  return { sleeps, sleep, now, wake: () => d.wake() }
}

describe('the wait', () => {
  it('every target full: zero transport calls while full; the ticket drops -> the next round sends', async () => {
    const s = setup({ targets: [machineTarget('box-a')] })
    await fill(s.queue)
    const t = fillBox(s.queue)
    const { sleeps, sleep, now, wake } = driven()
    const started = routeStart(s.vitest as never, s.opts, s.run, { sleep, now })
    await waitFor(() => sleeps.length === 1 || s.sent.length > 0, 30_000, 'the first sleep of the wait')
    expect(s.sent, 'zero transport calls while the count is full').toEqual([])
    t.release()
    wake()
    await waitFor(() => s.sent.length > 0 || sleeps.length > 1, 30_000, 'the next round')
    expect(sleeps, 'no second sleep: the round after the drop sends').toHaveLength(1)
    await started
    expect(s.sent).toEqual(['box-a'])
    s.run.close(0)
    const row = s.rows().find((r) => r.remote === 'box-a')
    expect(row?.dvitest?.limitPick).toBe('box-a')
    expect(row.dvitest.limitNotes).toEqual(expect.arrayContaining([{ target: 'box-a', why: 'full', at: 'route' }, { target: 'box-a', why: 'full', at: 'wait' }]))
  })
  it('a full target is not in the list the wait hands on: the taker is not ready, and the full one never reaches the send', async () => {
    const s = setup({ targets: [machineTarget('box-b'), machineTarget('box-a')], play: { 'box-b': 'not-ready' } })
    await fill(s.queue)
    fillBox(s.queue)
    const b = (s.opts.targets as Target[]).find((t) => t.name === 'box-b')!
    park(s.cache, parkKey(b), Date.now() + 3_600_000)
    const { sleeps, sleep, now, wake } = driven()
    const started = routeStart(s.vitest as never, s.opts, s.run, { sleep, now })
    await waitFor(() => sleeps.length === 1 || s.sent.length > 0, 30_000, 'the first sleep of the wait')
    park(s.cache, parkKey(b), 0)
    wake()
    await waitFor(() => s.sent.length > 0, 30_000, 'the send to box-b')
    await started
    expect(s.sent).toEqual(['box-b'])
    expect(s.lines().filter((l) => /target "box-a" is full/.test(l)), 'box-a never reached the send').toEqual([])
    for (const h of holders.splice(0)) await kill(h)
    await s.run.onTestRunStart(s.specs as never)
    s.run.close(0)
    const notes = s.rows().flatMap((r) => r.dvitest?.limitNotes ?? [])
    expect(notes.filter((n: { at: string }) => n.at === 'dispatch'), JSON.stringify(s.rows())).toEqual([])
  })
})

describe('back into the wait', () => {
  it('two waiters at N=1 released by one ticket drop: one sends; the other waits again (no local run, no nowhere row, no call while the first runs) and sends after the first ends', async () => {
    const s = setup({ targets: [machineTarget('box-a')], holdFirst: true })
    await fill(s.queue)
    const t = fillBox(s.queue)
    // BOTH WAITERS PASS THE HINT: after the drop, each one's first take of the round waits for the other
    const bar = { armed: false, at: new Set<string>(), open: () => {}, opened: false }
    const both = new Promise<void>((resolve) => (bar.open = resolve))
    const take = (id: string) => async (real: () => Promise<never>) => {
      if (bar.armed && !bar.opened) {
        bar.at.add(id)
        if (bar.at.size === 2) {
          bar.opened = true
          bar.open()
        }
        await both
      }
      return real()
    }
    const v2 = { ...s.vitest, config: { ...s.vitest.config } }
    const run2 = new QueueRun(v2 as never, s.opts, { out: () => {} } as never)
    const settled = { one: false, two: false }
    const one = routeStart(s.vitest as never, s.opts, s.run, { take: take('one') as never, limitLockMs: 60_000 } as never).finally(() => (settled.one = true))
    const two = routeStart(v2 as never, s.opts, run2, { take: take('two') as never, limitLockMs: 60_000 } as never).finally(() => (settled.two = true))
    await waitFor(() => listWaiters(s.queue).waiters.length === 2, 30_000, 'both runs in the wait')
    bar.armed = true
    t.release()
    await waitFor(() => s.gate.held, 30_000, 'the first send, held in transport')
    // several rounds of the wait while the first runs
    await sleep(1500)
    expect(s.sent, 'no call while the first runs').toEqual(['box-a'])
    expect(settled.two || settled.one, 'the other run still waits').toBe(false)
    expect(s.rows().filter((r) => r.refused === true), 'no nowhere row').toEqual([])
    s.gate.open()
    await one
    await waitFor(() => s.sent.length === 2, 30_000, 'the second send, after the first ended')
    await two
    expect(s.sent).toEqual(['box-a', 'box-a'])
    s.run.close(0)
    run2.close(0)
    const sends = s.rows().filter((r) => r.remote === 'box-a')
    expect(sends, JSON.stringify(s.rows())).toHaveLength(2)
    expect(s.rows().filter((r) => r.remote === undefined && r.slot !== undefined), 'no local run').toEqual([])
    const late = sends.find((r) => (r.dvitest?.limitNotes ?? []).some((n: { at: string }) => n.at === 'dispatch'))
    expect(late?.dvitest, 'the run that went back into the wait carries its dispatch note').toMatchObject({ limitPick: 'box-a' })
    expect(late.dvitest.limitNotes.filter((n: { at: string }) => n.at === 'dispatch'), 'full, never a lock that timed out').toEqual([{ target: 'box-a', why: 'full', at: 'dispatch' }])
    expect(s.lines().filter((l) => /the lock of its limit cannot be taken/.test(l))).toEqual([])
    expect(s.lines().filter((l) => /is full .*running here/.test(l)), 'a run that waits again never says it runs here').toEqual([])
  })
})

describe('a target that cannot be counted at all', () => {
  it('the queue off (a run that never runs here): box-a is left out at once with one line, box-b takes the run, zero calls to box-a', async () => {
    const s = setup({ queue: { dir: 'relative-folder' }, extra: { neverLocal: () => 'the whole suite' } })
    await routeStart(s.vitest as never, s.opts, s.run)
    expect(s.sent).toEqual(['box-b'])
    expect(s.lines().filter((l) => /box-a/.test(l) && /cannot be counted/.test(l)), s.lines().join('')).toHaveLength(1)
  })
  it('the lock module not loaded (queue on): a run that never runs here fails at once (no sleep of a wait), zero calls, one line', async () => {
    ;(globalThis as Record<symbol, unknown>)[INFLIGHT_IMPORT] = () => Promise.reject(new Error('gone'))
    const s = setup({ targets: [machineTarget('box-a')], extra: { neverLocal: () => 'the whole suite' } })
    const { sleeps, sleep, now } = driven()
    let r: string | null = null
    const started = routeStart(s.vitest as never, s.opts, s.run, { sleep, now }).then(
      () => (r = 'resolved'),
      (e: Error) => (r = e.message),
    )
    await waitFor(() => r !== null || sleeps.length > 0, 30_000, 'the end of the start, or a sleep of its wait')
    if (r === null) {
      s.run.close(0)
      await started
    }
    expect(sleeps, 'no wait: the run ends before any sleep').toEqual([])
    expect(s.lines().filter((l) => /this run waits for/.test(l))).toEqual([])
    expect(r).toMatch(/never runs here/)
    expect(s.sent).toEqual([])
    expect(s.lines().filter((l) => /box-a/.test(l) && /cannot be counted/.test(l)), s.lines().join('')).toHaveLength(1)
  })
})

describe('an unreadable ticket under the limit', () => {
  it('the run still sends (under the cap), with ONE line for it across the route and the send, and a note per phase', async () => {
    const s = setup({ targets: [machineTarget('box-a')], limits: { 'box-a': 2 } })
    await fill(s.queue)
    fifoTicket(s.queue, 'r0.box-a+0123456789ab.json')
    await routeStart(s.vitest as never, s.opts, s.run)
    expect(s.sent).toEqual(['box-a'])
    expect(s.lines().filter((l) => /cannot be read/.test(l)), s.lines().join('')).toHaveLength(1)
    s.run.close(0)
    const row = s.rows().find((r) => r.remote === 'box-a')
    expect(row?.dvitest, JSON.stringify(s.rows())).toMatchObject({ maxInFlight: 2, inFlightAtSend: 1 })
    expect(row.dvitest.limitNotes).toEqual([{ target: 'box-a', why: 'unreadable', at: 'route' }, { target: 'box-a', why: 'unreadable', at: 'dispatch' }])
  })
})

describe('the pick is kept when the wait returns it', () => {
  async function waitThenChange(s: ReturnType<typeof setup>, change: () => void) {
    await fill(s.queue)
    const t = fillBox(s.queue)
    const { sleeps, sleep, now, wake } = driven()
    const started = routeStart(s.vitest as never, s.opts, s.run, { sleep, now })
    await waitFor(() => sleeps.length === 1 || s.sent.length > 0, 30_000, 'the first sleep of the wait')
    change()
    t.release()
    wake()
    await started
    expect(s.sent).toEqual([])
  }
  it('its files changed in the wait: it stays here, and its local row has limitPick and the notes', async () => {
    const s = setup({ targets: [machineTarget('box-a')] })
    await waitThenChange(s, () => s.specs.push({ moduleId: join(s.dir, 'tests', 'c.test.mjs'), project: s.specs[0]!.project }))
    for (const h of holders.splice(0)) await kill(h)
    await s.run.onTestRunStart(s.specs as never)
    s.run.close(0)
    const row = s.rows().find((r) => r.slot !== undefined)
    expect(row?.dvitest, JSON.stringify(s.rows())).toMatchObject({ limitPick: 'box-a' })
    expect(row.dvitest.limitNotes).toEqual(expect.arrayContaining([{ target: 'box-a', why: 'full', at: 'wait' }]))
  })
  it('its selection is empty after the wait: the no-files row has limitPick and the notes', async () => {
    const s = setup({ targets: [machineTarget('box-a')] })
    await waitThenChange(s, () => s.specs.splice(0))
    await s.run.onTestRunStart([] as never)
    s.run.close(0)
    const row = s.rows().find((r) => r.unqueued === true)
    expect(row?.dvitest, JSON.stringify(s.rows())).toMatchObject({ limitPick: 'box-a' })
    expect(row.dvitest.limitNotes).toEqual(expect.arrayContaining([{ target: 'box-a', why: 'full', at: 'wait' }]))
  })
})

describe('round 2', () => {
  const credential = { env: { BOX_SETTING: 'AKIAABCDEFGHIJKLMNOP' } }
  /** box-a filled once, at the first staging (after the route's hint said it was free). */
  const fillAtFirstSend = (queue: string) => {
    const held: { release: () => void }[] = []
    ;(globalThis as Record<symbol, unknown>)[AFTER_LIST] = () => {
      if (held.length === 0) held.push(fillBox(queue))
    }
    return { release: () => held[0]?.release(), filled: () => held.length > 0 }
  }
  it('auto with DVITEST_TARGET naming a target that cannot be counted: no throw, zero calls to it, one line, the backup takes the run', async () => {
    ;(globalThis as Record<symbol, unknown>)[INFLIGHT_IMPORT] = () => Promise.reject(new Error('gone'))
    const s = setup()
    process.env.DVITEST_TARGET = 'box-a'
    await fill(s.queue)
    await routeStart(s.vitest as never, s.opts, s.run)
    expect(s.sent).toEqual(['box-b'])
    expect(s.lines().filter((l) => /box-a/.test(l) && /cannot be counted/.test(l)), s.lines().join('')).toHaveLength(1)
  })
  it('no backup, a run that may stay here, no free local slot: it stays here, with one line that says why', async () => {
    ;(globalThis as Record<symbol, unknown>)[INFLIGHT_IMPORT] = () => Promise.reject(new Error('gone'))
    const s = setup({ targets: [machineTarget('box-a')] })
    await fill(s.queue)
    await routeStart(s.vitest as never, s.opts, s.run)
    expect(s.sent).toEqual([])
    expect(s.lines().filter((l) => /box-a/.test(l) && /cannot be counted/.test(l)), s.lines().join('')).toHaveLength(1)
  })
  it('a parked backup whose value looks like a credential cannot veto a run that waits again: box-a frees, and the run sends there', async () => {
    const s = setup({ targets: [machineTarget('box-a'), machineTarget('box-b', credential)] })
    const b = (s.opts.targets as Target[]).find((t) => t.name === 'box-b')!
    park(s.cache, parkKey(b), Date.now() + 3_600_000)
    await fill(s.queue)
    const f = fillAtFirstSend(s.queue)
    const started = routeStart(s.vitest as never, s.opts, s.run)
    await waitFor(() => s.lines().some((l) => /this run waits for/.test(l)) || s.lines().some((l) => /stays here/.test(l)), 30_000, 'the wait again')
    expect(s.lines().filter((l) => /stays here/.test(l)), s.lines().join('')).toEqual([])
    f.release()
    await started
    expect(s.sent).toEqual(['box-a'])
  })
  it('CONTROL: a backup the wait picks is still checked at the send: its credential-like value keeps the run here, zero calls to it', async () => {
    const s = setup({ targets: [machineTarget('box-a'), machineTarget('box-b', credential)] })
    const b = (s.opts.targets as Target[]).find((t) => t.name === 'box-b')!
    park(s.cache, parkKey(b), Date.now() + 3_600_000)
    await fill(s.queue)
    fillAtFirstSend(s.queue)
    const started = routeStart(s.vitest as never, s.opts, s.run)
    await waitFor(() => s.lines().some((l) => /this run waits for|stays here/.test(l)), 30_000, 'the wait again, or a stay')
    park(s.cache, parkKey(b), 0)
    await started
    expect(s.sent).toEqual([])
    expect(s.lines().some((l) => /looks like a credential/.test(l)), s.lines().join('')).toBe(true)
  })
  it('a backup the policy refused at the send is not waited for when the run waits again', async () => {
    const s = setup({ extra: { policy: (_s: unknown, ctx: { target?: string }) => (ctx.target === 'box-b' ? { refuse: 'not there' } : null) } })
    await fill(s.queue)
    const f = fillAtFirstSend(s.queue)
    const started = routeStart(s.vitest as never, s.opts, s.run)
    await waitFor(() => listWaiters(s.queue).waiters.length === 1 || s.lines().some((l) => /stays here/.test(l)), 30_000, 'the wait again')
    expect(listWaiters(s.queue).waiters.map((w) => w.targets), s.lines().join('')).toEqual([['box-a']])
    f.release()
    await started
    expect(s.sent).toEqual(['box-a'])
  })
  it('a run the route sent at once finds box-a full at the send (bound not spent): it waits, zero calls while full, then sends there', async () => {
    const s = setup({ targets: [machineTarget('box-a')] })
    await fill(s.queue)
    const f = fillAtFirstSend(s.queue)
    const started = routeStart(s.vitest as never, s.opts, s.run)
    await waitFor(() => s.lines().some((l) => /this run waits for/.test(l)) || s.lines().some((l) => /stays here/.test(l)), 30_000, 'the wait again')
    expect(s.lines().some((l) => /this run waits for a local slot or a target/.test(l)), s.lines().join('')).toBe(true)
    await sleep(600)
    expect(s.sent, 'zero calls while full').toEqual([])
    f.release()
    await started
    expect(s.sent).toEqual(['box-a'])
    s.run.close(0)
    const row = s.rows().find((r) => r.remote === 'box-a')
    expect(row?.dvitest, JSON.stringify(s.rows())).toMatchObject({ limitPick: 'box-a' })
    expect(row.dvitest.limitNotes).toEqual(expect.arrayContaining([{ target: 'box-a', why: 'full', at: 'dispatch' }]))
    expect(s.rows().filter((r) => r.remote === undefined && r.slot !== undefined), 'no local row').toEqual([])
  })
  it('the same for a run that never runs here, with a free local slot: it waits for a target only, takes no local slot, then sends', async () => {
    const s = setup({ targets: [machineTarget('box-a')], extra: { neverLocal: () => 'the whole suite' } })
    const f = fillAtFirstSend(s.queue)
    const started = routeStart(s.vitest as never, s.opts, s.run)
    await waitFor(() => s.lines().some((l) => /this run waits for/.test(l)) || s.lines().some((l) => /never runs here/.test(l)), 30_000, 'the wait again')
    expect(s.lines().some((l) => /this run waits for a target$|this run waits for a target\n/.test(l)), s.lines().join('')).toBe(true)
    await sleep(600)
    expect(s.sent).toEqual([])
    f.release()
    await started
    expect(s.sent).toEqual(['box-a'])
    expect(s.rows().filter((r) => r.refused === true), 'no nowhere row').toEqual([])
  })
  it('a FIFO that appears after the hint and fills the last place: ONE line for it, and a dispatch note', async () => {
    const s = setup()
    await fill(s.queue)
    ;(globalThis as Record<symbol, unknown>)[AFTER_LIST] = () => fifoTicket(s.queue, 'r0.box-a+0123456789ab.json')
    await routeStart(s.vitest as never, s.opts, s.run)
    expect(s.sent).toEqual(['box-b'])
    expect(s.lines().filter((l) => /cannot be read/.test(l)), s.lines().join('')).toHaveLength(1)
    s.run.close(0)
    const row = s.rows().find((r) => r.remote === 'box-b')
    expect(row?.dvitest?.limitNotes).toEqual(expect.arrayContaining([{ target: 'box-a', why: 'unreadable', at: 'dispatch' }]))
  })
  it("routeStart's limitLockMs: a short lock held for 6 s at the send is waited for, and the run sends to box-a", async () => {
    const s = setup({ targets: [machineTarget('box-a')] })
    await fill(s.queue)
    const { mkdirSync } = await import('node:fs')
    const { tryKernelLock } = await import('../src/queue/kernel-lock.js')
    mkdirSync(join(s.queue, 'remote'), { recursive: true })
    let l: ReturnType<typeof tryKernelLock> | null = null
    ;(globalThis as Record<symbol, unknown>)[AFTER_LIST] = () => {
      l = tryKernelLock(join(s.queue, 'remote', 'max.box-a.lock'), { create: true })
      setTimeout(() => l?.kind === 'held' && l.release(), 6000)
    }
    await routeStart(s.vitest as never, s.opts, s.run, { limitLockMs: 30_000 } as never)
    expect(s.sent, s.lines().join('')).toEqual(['box-a'])
    expect(s.lines().filter((l) => /the lock of its limit cannot be taken/.test(l))).toEqual([])
  })
})

describe('round 3', () => {
  it('auto, the queue off, DVITEST_TARGET=typo: the run fails, naming the configured targets', async () => {
    const s = setup({ targets: [machineTarget('box-a')], queue: { dir: 'relative-folder' } })
    process.env.DVITEST_TARGET = 'typo'
    await expect(routeStart(s.vitest as never, s.opts, s.run)).rejects.toThrow(/DVITEST_TARGET names "typo", but the targets are: box-a/)
    expect(s.sent).toEqual([])
  })
  it('CONTROL: auto, the queue off, DVITEST_TARGET=box-a (configured, cannot be counted): taken, zero sends, one line', async () => {
    const s = setup({ targets: [machineTarget('box-a')], queue: { dir: 'relative-folder' } })
    process.env.DVITEST_TARGET = 'box-a'
    await routeStart(s.vitest as never, s.opts, s.run)
    expect(s.sent).toEqual([])
    expect(s.lines().filter((l) => /box-a/.test(l) && /cannot be counted/.test(l)), s.lines().join('')).toHaveLength(1)
  })
  it('a target the policy refused in the first wait is not in the second wait, nor in its waiter file', async () => {
    let askedB = false
    const s = setup({ extra: { policy: (_s: unknown, ctx: { target?: string }) => (ctx.target === 'box-b' ? ((askedB = true), { refuse: 'not there' }) : null) } })
    const b = (s.opts.targets as Target[]).find((t) => t.name === 'box-b')!
    park(s.cache, parkKey(b), Date.now() + 3_600_000)
    await fill(s.queue)
    const first = fillBox(s.queue)
    const started = routeStart(s.vitest as never, s.opts, s.run)
    await waitFor(() => listWaiters(s.queue).waiters.length === 1, 30_000, 'the first wait')
    park(s.cache, parkKey(b), 0)
    await waitFor(() => askedB, 30_000, 'the refusal of box-b in the first wait')
    expect(s.sent, 'the route did not ask box-b (it was parked)').toEqual([])
    // box-a is filled again at its send: the run waits a second time
    const again: { release: () => void }[] = []
    ;(globalThis as Record<symbol, unknown>)[AFTER_LIST] = () => {
      if (again.length === 0) again.push(fillBox(s.queue))
    }
    first.release()
    await waitFor(() => s.lines().filter((l) => /this run waits for/.test(l)).length >= 2 || s.sent.length > 0, 30_000, 'the second wait')
    await waitFor(() => listWaiters(s.queue).waiters.length === 1, 30_000, 'the second waiter file')
    expect(listWaiters(s.queue).waiters.map((w) => w.targets), s.lines().join('')).toEqual([['box-a']])
    again[0]?.release()
    await started
    expect(s.sent).toEqual(['box-a'])
  })
  it('a bound spent during the send: the run stays here at once (no second send check, no banner), and its skip line claims nothing', async () => {
    const s = setup({ targets: [machineTarget('box-a')], queue: { maxWaitMs: 1000 } })
    await fill(s.queue)
    const d = { t: Date.now() }
    const now = () => d.t
    const COUNTED = Symbol.for('dvitest.test.limitCounted')
    ;(globalThis as Record<symbol, unknown>)[AFTER_LIST] = () => {
      fillBox(s.queue)
      // a value a second send check would refuse: its line is the witness that one ran
      process.env.BOX_SETTING = 'AKIAABCDEFGHIJKLMNOP'
    }
    // the bound is spent while the run is at its send (after the count that finds box-a full)
    ;(globalThis as Record<symbol, unknown>)[COUNTED] = async () => void (d.t += 5000)
    let waiters = 0
    const take = async (real: () => Promise<unknown>) => ((waiters += listWaiters(s.queue).waiters.length), real())
    try {
      await routeStart(s.vitest as never, { ...s.opts, env: ['BOX_SETTING'] }, s.run, { now, sleep: async () => {}, take } as never)
    } finally {
      delete (globalThis as Record<symbol, unknown>)[COUNTED]
    }
    expect(s.lines().filter((l) => /waiting again|running here/.test(l)), s.lines().join('')).toEqual([])
    expect(s.lines().some((l) => /target "box-a" is full \(1 of 1 runs of this machine in flight\) — no target is left to try/.test(l)), s.lines().join('')).toBe(true)
    expect(s.lines().filter((l) => /this run waits for|looks like a credential/.test(l)), 'no second send check, no wait').toEqual([])
    expect(waiters, 'no waiter file').toBe(0)
    expect(s.lines().at(-1)).toMatch(/this run stays here — no target could start the run/)
  })
  it.skipIf(isRoot)('a tickets folder that cannot be read at the route: ONE line, and it names the folder', async () => {
    const s = setup()
    await fill(s.queue)
    const { chmodSync, mkdirSync } = await import('node:fs')
    const rd = join(s.queue, 'remote')
    mkdirSync(rd, { recursive: true })
    chmodSync(rd, 0o300)
    try {
      await routeStart(s.vitest as never, s.opts, s.run)
    } finally {
      chmodSync(rd, 0o700)
    }
    const read = s.lines().filter((l) => /cannot be read/.test(l))
    expect(read, s.lines().join('')).toHaveLength(1)
    expect(read[0]).toMatch(/folder/)
    expect(read[0]).not.toMatch(/names it/)
  })
  it.skipIf(isRoot)('a tickets folder that cannot be read at the send: ONE line, naming the folder, and a dispatch note', async () => {
    const s = setup()
    await fill(s.queue)
    const { chmodSync, mkdirSync } = await import('node:fs')
    const rd = join(s.queue, 'remote')
    mkdirSync(rd, { recursive: true })
    ;(globalThis as Record<symbol, unknown>)[AFTER_LIST] = () => chmodSync(rd, 0o300)
    try {
      await routeStart(s.vitest as never, s.opts, s.run)
    } finally {
      chmodSync(rd, 0o700)
    }
    expect(s.sent).toEqual(['box-b'])
    const read = s.lines().filter((l) => /box-a/.test(l) && /cannot be read/.test(l))
    expect(read, s.lines().join('')).toHaveLength(1)
    expect(read[0]).toMatch(/folder/)
    s.run.close(0)
    const row = s.rows().find((r) => r.remote === 'box-b')
    expect(row?.dvitest?.limitNotes).toEqual(expect.arrayContaining([{ target: 'box-a', why: 'unreadable', at: 'dispatch' }]))
  })
  it('after a limit wait the line says the target has room, never that it was parked', async () => {
    const s = setup({ targets: [machineTarget('box-a')] })
    await fill(s.queue)
    const t = fillBox(s.queue)
    const { sleeps, sleep, now, wake } = driven()
    const started = routeStart(s.vitest as never, s.opts, s.run, { sleep, now })
    await waitFor(() => sleeps.length === 1 || s.sent.length > 0, 30_000, 'the first sleep of the wait')
    t.release()
    wake()
    await started
    expect(s.sent).toEqual(['box-a'])
    expect(s.lines().filter((l) => /no longer parked/.test(l)), s.lines().join('')).toEqual([])
    expect(s.lines().some((l) => /target "box-a" has room under its limit — this run goes there/.test(l)), s.lines().join('')).toBe(true)
  })
})

describe('round 4', () => {
  const facts = (s: ReturnType<typeof setup>) => (s.run as unknown as { limits: () => unknown }).limits()
  const leftOut = (s: ReturnType<typeof setup>) => s.lines().filter((l) => /left out|cannot be counted/.test(l))
  it('DVITEST_LOCAL=1, a typo in DVITEST_TARGET, a limited target, the queue off: it runs here, no throw, no line, no notes', async () => {
    const s = setup({ targets: [machineTarget('box-a')], queue: { dir: 'relative-folder' } })
    process.env.DVITEST_LOCAL = '1'
    process.env.DVITEST_TARGET = 'typo'
    await routeStart(s.vitest as never, s.opts, s.run)
    expect(s.sent).toEqual([])
    expect(leftOut(s), s.lines().join('')).toEqual([])
    expect(facts(s)).toBeUndefined()
  })
  it("route 'local', a typo, a limited target, the queue off: it runs here, no throw, no line, no notes", async () => {
    const s = setup({ targets: [machineTarget('box-a')], queue: { dir: 'relative-folder' }, extra: { route: 'local' } })
    process.env.DVITEST_TARGET = 'typo'
    await routeStart(s.vitest as never, s.opts, s.run)
    expect(s.sent).toEqual([])
    expect(leftOut(s), s.lines().join('')).toEqual([])
    expect(facts(s)).toBeUndefined()
  })
  it('a nested run, a limited target, the queue off: no line, no notes', async () => {
    const s = setup({ targets: [machineTarget('box-a')], queue: { dir: 'relative-folder' } })
    process.env.DVITEST_CHILD = '1'
    await routeStart(s.vitest as never, s.opts, s.run)
    expect(s.sent).toEqual([])
    expect(leftOut(s), s.lines().join('')).toEqual([])
    expect(facts(s)).toBeUndefined()
  })
  it('a run on a target, a limited target, the queue off: no line, no notes', async () => {
    const s = setup({ targets: [machineTarget('box-a')], queue: { dir: 'relative-folder' } })
    process.env.DVITEST_ROLE = 'target'
    await routeStart(s.vitest as never, s.opts, s.run)
    expect(s.sent).toEqual([])
    expect(leftOut(s), s.lines().join('')).toEqual([])
    expect(facts(s)).toBeUndefined()
  })
  it.skipIf(isRoot)('one tickets folder that cannot be read, two limited targets: ONE folder line, the banner names it once, a note per target', async () => {
    const s = setup({ limits: { 'box-a': 1, 'box-b': 1 } })
    await fill(s.queue)
    const { chmodSync, mkdirSync } = await import('node:fs')
    const rd = join(s.queue, 'remote')
    mkdirSync(rd, { recursive: true })
    chmodSync(rd, 0o300)
    const { sleeps, sleep, now, wake } = driven()
    try {
      const started = routeStart(s.vitest as never, s.opts, s.run, { sleep, now })
      await waitFor(() => sleeps.length === 1 || s.sent.length > 0, 30_000, 'the first sleep of the wait')
      chmodSync(rd, 0o700)
      wake()
      await started
    } finally {
      chmodSync(rd, 0o700)
    }
    expect(s.sent).toEqual(['box-a'])
    expect(s.lines().filter((l) => /folder/.test(l) && /cannot be read/.test(l)), s.lines().join('')).toHaveLength(1)
    const banner = s.lines().find((l) => /this run waits for/.test(l)) ?? ''
    expect(banner.match(/cannot be read/g) ?? [], banner).toHaveLength(1)
    const notes = (facts(s) as { limitNotes?: { target: string; why: string; at: string }[] }).limitNotes ?? []
    expect(notes).toEqual(expect.arrayContaining([{ target: 'box-a', why: 'unreadable', at: 'route' }, { target: 'box-b', why: 'unreadable', at: 'route' }]))
  })
  it('the send check keeps the run here on its way back into the wait: no line said it would wait again', async () => {
    const s = setup({ targets: [machineTarget('box-a')], extra: { env: ['BOX_SETTING'] } })
    await fill(s.queue)
    ;(globalThis as Record<symbol, unknown>)[AFTER_LIST] = () => {
      fillBox(s.queue)
      // a value the second send check refuses: the run stays here before any wait starts
      process.env.BOX_SETTING = 'AKIAABCDEFGHIJKLMNOP'
    }
    await routeStart(s.vitest as never, s.opts, s.run)
    expect(s.sent).toEqual([])
    expect(s.lines().filter((l) => /waiting again/.test(l)), s.lines().join('')).toEqual([])
    expect(s.lines().at(-1), s.lines().join('')).toMatch(/stays here/)
    expect(s.lines().some((l) => /this run waits for/.test(l))).toBe(false)
  })
})

describe('round 5', () => {
  const facts = (s: ReturnType<typeof setup>) => (s.run as unknown as { limits: () => unknown }).limits()
  const leftOut = (s: ReturnType<typeof setup>) => s.lines().filter((l) => /left out|cannot be counted/.test(l))
  it('CONTROL: time left after a full send: the run waits again, then sends', async () => {
    const s = setup({ targets: [machineTarget('box-a')] })
    await fill(s.queue)
    const held: { release: () => void }[] = []
    ;(globalThis as Record<symbol, unknown>)[AFTER_LIST] = () => {
      if (held.length === 0) held.push(fillBox(s.queue))
    }
    const started = routeStart(s.vitest as never, s.opts, s.run)
    await waitFor(() => s.lines().some((l) => /this run waits for/.test(l)) || s.lines().some((l) => /stays here/.test(l)), 30_000, 'the wait again')
    expect(s.lines().some((l) => /this run waits for/.test(l)), s.lines().join('')).toBe(true)
    held[0]!.release()
    await started
    expect(s.sent).toEqual(['box-a'])
  })
  for (const [what, set] of [
    ['watch mode', (s: ReturnType<typeof setup>) => void (s.vitest.config.watch = true)],
    ['coverage', (s: ReturnType<typeof setup>) => void (s.vitest.config.coverage = { enabled: true })],
  ] as const) {
    it(`${what}, a limited target, the queue off: no target left out, no notes, it stays here`, async () => {
      const s = setup({ targets: [machineTarget('box-a')], queue: { dir: 'relative-folder' } })
      set(s)
      await routeStart(s.vitest as never, s.opts, s.run)
      expect(s.sent).toEqual([])
      expect(leftOut(s), s.lines().join('')).toEqual([])
      expect(facts(s)).toBeUndefined()
    })
    it(`${what}, DVITEST_TARGET names the limited target: the usual stay line, no left-out line`, async () => {
      const s = setup({ targets: [machineTarget('box-a')], queue: { dir: 'relative-folder' } })
      set(s)
      process.env.DVITEST_TARGET = 'box-a'
      await routeStart(s.vitest as never, s.opts, s.run)
      expect(s.sent).toEqual([])
      expect(leftOut(s), s.lines().join('')).toEqual([])
      expect(s.lines().some((l) => l.includes(`this run stays here — ${what} runs here`)), s.lines().join('')).toBe(true)
    })
    it(`${what}, a DVITEST_TARGET typo: it throws, as without limits`, async () => {
      const s = setup({ targets: [machineTarget('box-a')], queue: { dir: 'relative-folder' } })
      set(s)
      process.env.DVITEST_TARGET = 'typo'
      await expect(routeStart(s.vitest as never, s.opts, s.run)).rejects.toThrow(/DVITEST_TARGET names "typo"/)
    })
  }
  it('CONTROL: a plain vitest run with the same inputs leaves the target out, with one line', async () => {
    const s = setup({ targets: [machineTarget('box-a')], queue: { dir: 'relative-folder' } })
    await routeStart(s.vitest as never, s.opts, s.run)
    expect(leftOut(s), s.lines().join('')).toHaveLength(1)
  })
  it.skipIf(isRoot)('two limited targets hit an unreadable folder at the send: ONE folder line, a dispatch note for each', async () => {
    const s = setup({ targets: [machineTarget('box-a'), machineTarget('box-b'), machineTarget('box-c')], limits: { 'box-a': 1, 'box-b': 1 } })
    await fill(s.queue)
    const { chmodSync, mkdirSync } = await import('node:fs')
    const rd = join(s.queue, 'remote')
    mkdirSync(rd, { recursive: true })
    ;(globalThis as Record<symbol, unknown>)[AFTER_LIST] = () => chmodSync(rd, 0o300)
    try {
      await routeStart(s.vitest as never, s.opts, s.run)
    } finally {
      chmodSync(rd, 0o700)
    }
    expect(s.sent).toEqual(['box-c'])
    expect(s.lines().filter((l) => /cannot be read/.test(l)), s.lines().join('')).toHaveLength(1)
    const notes = (facts(s) as { limitNotes?: unknown[] }).limitNotes ?? []
    expect(notes).toEqual(expect.arrayContaining([{ target: 'box-a', why: 'unreadable', at: 'dispatch' }, { target: 'box-b', why: 'unreadable', at: 'dispatch' }]))
  })
})
