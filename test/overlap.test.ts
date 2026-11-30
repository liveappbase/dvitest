// Pins that a vitest process holds AT MOST ONE slot, also when two runs start while an admission
// still waits (review round 2, P1-1). vitest calls a run's onTestRunStart before it marks the run
// as running, so in watch mode a key or a file save starts a second run while the first one waits
// for a slot. The plugin waits ONCE per process: a run that starts while another waits joins that
// wait (a bigger run makes the wait a wait for a normal slot: a run that is not small never takes
// the fast lane), and the slot is given back when the LAST of the runs ends. A close() during a
// wait (a config edit, vitest.close()) aborts the wait: no slot is taken after it and no admit row
// is written. At function level with QueueRun, and in a real `vitest watch` of the queue fixture.
// CONTROL: a run that is not overlapped holds its slot from its start to its end.
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { QueueRun, type WorkerTracker } from '../src/plugin.js'
import { acquireSlot, HELD_ENV, readAdmits, readHolds, type Slot } from '../src/queue/index.js'
import { cleanupFixtures, filesStarted, freshQueueFixture, startFixture, tempDir, type StartedRun } from './support/fixture.js'
import { holder, kill, killChildren, probe, sleep, slotFile, waitFor } from './support/queue.js'

afterAll(cleanupFixtures)

const runs: QueueRun[] = []
const slots: Slot[] = []
afterEach(() => {
  for (const r of runs.splice(0)) r.close()
  for (const s of slots.splice(0)) s.release()
  delete process.env[HELD_ENV]
})

const spec = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ moduleId: `/x/f${i}.test.mjs`, project: { config: { maxWorkers: 4 } } })) as never[]

function harness() {
  const dir = tempDir()
  const lines: string[] = []
  const tracker: WorkerTracker = { started: 0, stops: new Set() }
  const run = new QueueRun({ config: { watch: true } }, { queue: { dir, budget: 1, pollMs: 20 } }, {
    tracker,
    globalSetupRan: () => false,
    out: (l) => lines.push(l),
  })
  runs.push(run)
  return { dir, lines, run }
}

/** Another run of the machine holds this slot (in this process, on its own descriptor). */
function hold(dir: string, o: { budget: number; fast?: boolean }): Slot {
  const s = acquireSlot(dir, { budget: o.budget, fast: o.fast, label: 'another run' })
  if (s === null || s.bypassed === true) throw new Error('could not take the slot for the cell')
  slots.push(s)
  return s
}

const NAMES = ['slot-0', 'slot-1', 'fast-0'] as const
const heldNow = (dir: string) => NAMES.filter((n) => probe(slotFile(dir, n)) === 'held')

/** Samples which slots are held until stopped; `max(mine)` is the most this process held at once,
 *  given which slots the other runs held at that moment. */
function sampler(dir: string, others: () => string[]) {
  let max = 0
  let on = true
  const loop = (async () => {
    while (on) {
      const theirs = new Set(others())
      max = Math.max(max, heldNow(dir).filter((n) => !theirs.has(n)).length)
      await sleep(5)
    }
  })()
  return { stop: async () => { on = false; await loop; return max } }
}

const settled = <T>(p: Promise<T>, ms: number) =>
  Promise.race([p.then(() => 'settled' as const, () => 'settled' as const), sleep(ms).then(() => 'pending' as const)])

describe('P1-1: two runs that start while an admission waits', () => {
  it('a small run that starts while a big run waits: one slot at most, and both slots free after the last end', async () => {
    const h = harness()
    const other = hold(h.dir, { budget: 1 })
    let otherHolds = true
    const s = sampler(h.dir, () => (otherHolds ? ['slot-0'] : []))
    const big = h.run.onTestRunStart(spec(12))
    await waitFor(() => h.lines.some((l) => l.includes('waiting for a slot')), 5000, 'the big run to wait')
    const small = h.run.onTestRunStart(spec(2))
    await sleep(200)
    other.release()
    otherHolds = false
    await Promise.all([big, small])
    // both runs end, one after the other, as vitest runs them
    await h.run.onTestRunEnd()
    await h.run.onTestRunEnd()
    const most = await s.stop()
    expect(most, 'the most slots this process held at once').toBeLessThanOrEqual(1)
    expect(heldNow(h.dir), 'idle after the last end: no slot held').toEqual([])
    expect(h.lines.filter((l) => l.includes('waiting for a slot')), 'one wait, not two').toHaveLength(1)
    const admits = readAdmits(h.dir, 0)
    expect(admits).toHaveLength(1)
    // a run that is not small never takes the fast lane, also when a small run joined its wait
    expect(admits[0]).toMatchObject({ slot: 'normal' })
    expect(readHolds(h.dir, 0)).toHaveLength(1)
  })

  it('the slot is held until the LAST of the overlapped runs ends', async () => {
    const h = harness()
    const other = hold(h.dir, { budget: 1 })
    const first = h.run.onTestRunStart(spec(12))
    await waitFor(() => h.lines.some((l) => l.includes('waiting for a slot')), 5000, 'the first run to wait')
    const second = h.run.onTestRunStart(spec(12))
    await sleep(100)
    other.release()
    expect(await settled(Promise.all([first, second]), 3000), 'both starts admitted once the slot frees').toBe('settled')
    expect(heldNow(h.dir)).toEqual(['slot-0'])
    await h.run.onTestRunEnd()
    expect(heldNow(h.dir), 'one run ended, the other has still to run').toEqual(['slot-0'])
    await h.run.onTestRunEnd()
    expect(heldNow(h.dir)).toEqual([])
  })

  it('a big run that starts while a small run waits makes it a wait for a normal slot', async () => {
    const h = harness()
    const normal = hold(h.dir, { budget: 1 })
    const fast = hold(h.dir, { budget: 0, fast: true })
    const small = h.run.onTestRunStart(spec(2))
    await waitFor(() => h.lines.some((l) => l.includes('waiting for a slot')), 5000, 'the small run to wait')
    const big = h.run.onTestRunStart(spec(12))
    await sleep(100)
    // the fast lane frees first: the big run must not take it
    fast.release()
    await sleep(200)
    expect(heldNow(h.dir), 'nothing taken: a big run waits for a normal slot').toEqual(['slot-0'])
    normal.release()
    await Promise.all([small, big])
    expect(heldNow(h.dir)).toEqual(['slot-0'])
    expect(readAdmits(h.dir, 0)).toEqual([expect.objectContaining({ slot: 'normal' })])
    await h.run.onTestRunEnd()
    await h.run.onTestRunEnd()
    expect(heldNow(h.dir)).toEqual([])
  })

  it('close() during a wait aborts it: the start settles, no slot is taken after it, no admit row', async () => {
    const h = harness()
    const other = hold(h.dir, { budget: 1 })
    const start = h.run.onTestRunStart(spec(12))
    await waitFor(() => h.lines.some((l) => l.includes('waiting for a slot')), 5000, 'the run to wait')
    h.run.close()
    expect(await settled(start, 2000), 'the waiting start settles after close').toBe('settled')
    other.release()
    await sleep(300)
    expect(heldNow(h.dir), 'no slot held after the close').toEqual([])
    expect(readAdmits(h.dir, 0)).toEqual([])
    expect(readHolds(h.dir, 0)).toEqual([])
  })

  it('close() while the policy is still answering: no slot, no marker, no admit row', async () => {
    const dir = tempDir()
    const run = new QueueRun({ config: { watch: true } }, {
      queue: { dir, budget: 1, pollMs: 20 },
      policy: async () => { await sleep(200); return 'admit' as const },
    }, { tracker: { started: 0, stops: new Set() }, globalSetupRan: () => false, out: () => {} })
    runs.push(run)
    const start = run.onTestRunStart(spec(2))
    await sleep(50)
    run.close()
    await start
    expect(heldNow(dir)).toEqual([])
    expect(process.env[HELD_ENV]).toBeUndefined()
    expect(readAdmits(dir, 0)).toEqual([])
  })

  it('a closed run never deletes the held marker a newer run set', async () => {
    const make = () => {
      const run = new QueueRun({ config: { watch: true } }, { queue: { dir: tempDir(), budget: 1, pollMs: 20 } }, {
        tracker: { started: 0, stops: new Set() }, globalSetupRan: () => false, out: () => {},
      })
      runs.push(run)
      return run
    }
    const older = make()
    await older.onTestRunStart(spec(2))
    expect(process.env[HELD_ENV]).toBe('1')
    // a newer start of the same process takes over the marker (as after a restart)
    delete process.env[HELD_ENV]
    const newer = make()
    await newer.onTestRunStart(spec(2))
    expect(process.env[HELD_ENV]).toBe('1')
    older.close()
    expect(process.env[HELD_ENV], 'the newer run still holds its slot').toBe('1')
    // CONTROL: the newer run's own release removes it
    newer.close()
    expect(process.env[HELD_ENV]).toBeUndefined()
  })

  it('CONTROL: a run that is not overlapped holds its slot from its start to its end', async () => {
    const h = harness()
    await h.run.onTestRunStart(spec(12))
    expect(heldNow(h.dir)).toEqual(['slot-0'])
    await sleep(200)
    expect(heldNow(h.dir), 'still held before its end').toEqual(['slot-0'])
    await h.run.onTestRunEnd()
    expect(heldNow(h.dir)).toEqual([])
    expect(readAdmits(h.dir, 0)).toHaveLength(1)
    expect(readHolds(h.dir, 0)).toHaveLength(1)
  })
})

describe('P1-1 in a real vitest watch', () => {
  const watching: StartedRun[] = []
  afterEach(async () => {
    killChildren()
    for (const w of watching.splice(0)) {
      if (w.child.exitCode === null && w.child.signalCode === null) w.child.kill('SIGKILL')
      await w.done
    }
  })

  const count = (text: string, needle: string) => text.split(needle).length - 1
  const ended = (dir: string) => {
    try {
      return readFileSync(join(dir, 'out.iv'), 'utf8').trim().split('\n').filter(Boolean).length
    } catch {
      return 0
    }
  }

  /** A watcher on two/, idle after its first run, with both slots held by other runs. */
  async function blockedWatcher() {
    const dir = freshQueueFixture({ opts: { queue: { budget: 1, pollMs: 50 } } })
    const q = join(dir, 'queue')
    const w = startFixture(dir, { watch: true, args: ['two/'], reporters: ['--reporter=default'], env: { DVT_SLEEP: '300' }, timeoutMs: 120_000 })
    watching.push(w)
    await waitFor(() => readHolds(q, 0).length === 1, 30_000, 'the first run to end')
    const normal = await holder('dvitest', q, { budget: 1, label: 'another run' })
    const fast = await holder('dvitest', q, { budget: 0, fast: true, label: 'another small run' })
    expect(normal.answer.held && fast.answer.held).toBe(true)
    return { dir, q, w, normal, fast }
  }

  it('two file saves while the rerun waits: one wait, one slot at most, both free when idle', async () => {
    const { dir, q, w, normal, fast } = await blockedWatcher()
    const endedBefore = ended(dir)
    appendFileSync(join(dir, 'two', 'g1.test.mjs'), '// edit\n')
    await waitFor(() => w.output().includes('waiting for a slot'), 30_000, 'the first rerun to wait')
    const reruns = count(w.output(), 'RERUN')
    appendFileSync(join(dir, 'two', 'g2.test.mjs'), '// edit\n')
    await waitFor(() => count(w.output(), 'RERUN') > reruns, 30_000, 'the second rerun to start')
    await sleep(500)
    let othersHold = ['slot-0', 'fast-0']
    const s = sampler(q, () => othersHold)
    await kill(fast)
    othersHold = ['slot-0']
    await sleep(300)
    await kill(normal)
    othersHold = []
    await waitFor(() => ended(dir) >= endedBefore + 2, 30_000, 'both reruns to end')
    await waitFor(() => heldNow(q).length === 0, 5000, 'the watcher to give every slot back when idle')
    const most = await s.stop()
    expect(most, 'the most slots the watcher held at once').toBeLessThanOrEqual(1)
    expect(count(w.output(), 'waiting for a slot'), 'one wait, not two').toBe(1)
    expect(w.child.exitCode, 'the watcher is still running').toBeNull()
  }, 120_000)

  it('a config edit while a rerun waits: the closed start takes no slot; the restarted watcher admits as itself', async () => {
    const { dir, q, w, normal, fast } = await blockedWatcher()
    appendFileSync(join(dir, 'two', 'g1.test.mjs'), '// edit\n')
    await waitFor(() => w.output().includes('waiting for a slot'), 30_000, 'the rerun to wait')
    appendFileSync(join(dir, 'vitest.config.mjs'), '// edit\n')
    await waitFor(() => w.output().includes('Restarting due to config changes'), 30_000, 'the restart')
    await sleep(1000)
    let othersHold = ['slot-0', 'fast-0']
    const s = sampler(q, () => othersHold)
    // only the normal slot frees: the closed start must not take it from the restarted one
    await kill(normal)
    othersHold = ['fast-0']
    // the edit marks the file, so the cell sees THIS rerun start (not a file of the closed start)
    const mark = join(dir, 'out.g2')
    appendFileSync(join(dir, 'two', 'g2.test.mjs'), `\nimport { appendFileSync as mark } from 'node:fs'\nmark(${JSON.stringify(mark)}, 'ran\\n')\n`)
    // (b) the restarted watcher's run never waits behind its own process
    await waitFor(() => existsSync(mark), 10_000, 'the restarted watcher to run g2 after the holder died')
    await kill(fast)
    othersHold = []
    const own = () => readAdmits(q, 0).filter((r) => r.kind === 'vitest')
    // (a) idle: every slot free, and every admission of its own given back
    await waitFor(() => heldNow(q).length === 0 && own().length === readHolds(q, 0).length, 15_000, 'idle: every slot free and given back')
    await sleep(1000)
    expect(heldNow(q)).toEqual([])
    expect(own().length).toBe(readHolds(q, 0).length)
    // (c) the next edit rerun is admitted as itself and holds slot-0 during its run
    const rows = readAdmits(q, 0).length
    const started = filesStarted(dir)
    appendFileSync(join(dir, 'two', 'g1.test.mjs'), '// edit\n')
    await waitFor(() => filesStarted(dir) > started, 30_000, 'the next rerun to start')
    expect(probe(slotFile(q, 'slot-0')), 'during the next rerun').toBe('held')
    await waitFor(() => readAdmits(q, 0).length > rows, 10_000, 'its admission row')
    expect(readAdmits(q, 0)[rows]).toMatchObject({ kind: 'vitest', slot: 'normal' })
    // (d) never two slots at once
    expect(await s.stop(), 'the most slots the watcher held at once').toBeLessThanOrEqual(1)
    expect(w.child.exitCode, 'the watcher is still running').toBeNull()
  }, 120_000)
})
