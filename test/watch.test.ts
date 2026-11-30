// Pins watch mode OUT OF THE QUEUE, in real vitest runs of the queue fixture. A watch run takes no
// slot: it runs unqueued, says so in one line, gets at most min(files, 2) workers on EVERY run
// (also after a config-file edit restarts vitest in the same process), and writes one
// admits.jsonl row per run with its file count and how long it ran (`watch: true,
// unqueued: true`), so a project can add up the machine time of its watch runs.
//
// No escape through "watch": a bare `vitest` whose stdin is not a TTY (how an agent or CI starts
// it) resolves to run mode, and IS queued. CONTROL: `vitest --watch` is not queued. A config file
// with `watch: true` in such a shell is a watch run: capped and journaled like any other.
//
// A refused watch run does not end the watcher (review round 3, P2-2): vitest's rerun timer does
// not catch what onTestRunStart throws. The run-mode refusal still exits non-zero
// (test/plugin.test.ts, "policy refuses").
import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { readAdmits, readHolds } from '../src/queue/index.js'
import { cleanupFixtures, filesStarted, freshQueueFixture, maxConcurrent, runFixture, startFixture, type RunOptions, type StartedRun } from './support/fixture.js'
import { killChildren, probe, sleep, slotFile, waitFor } from './support/queue.js'

afterEach(killChildren)
afterAll(cleanupFixtures)

const watching: StartedRun[] = []
afterEach(async () => {
  for (const w of watching.splice(0)) {
    if (w.child.exitCode === null && w.child.signalCode === null) w.child.kill('SIGKILL')
    await w.done
  }
})

function start(dir: string, o: RunOptions): StartedRun {
  const w = startFixture(dir, { reporters: ['--reporter=default'], timeoutMs: 120_000, ...o })
  watching.push(w)
  return w
}

const opts = { queue: { budget: 1, pollMs: 50 } }
const NAMES = ['slot-0', 'fast-0'] as const

/** Samples the queue's slots until stopped: did this run ever hold one? */
function anySlot(q: string) {
  let seen = false
  let on = true
  const loop = (async () => {
    while (on) {
      if (NAMES.some((n) => probe(slotFile(q, n)) === 'held')) seen = true
      await sleep(10)
    }
  })()
  return { stop: async () => { on = false; await loop; return seen } }
}

function intervals(dir: string): [number, number, number][] {
  try {
    return readFileSync(join(dir, 'out.iv'), 'utf8').trim().split('\n').filter(Boolean).map((l) => l.split(' ').map(Number) as [number, number, number])
  } catch {
    return []
  }
}

const watchRows = (q: string) => readAdmits(q, 0).filter((r) => r.watch === true)

describe('no escape through "watch"', () => {
  it('a bare `vitest` with stdin not a TTY runs in run mode and IS queued', async () => {
    const dir = freshQueueFixture({ opts })
    const q = join(dir, 'queue')
    const run = start(dir, { bare: true, args: ['two/'], env: { DVT_SLEEP: '1500' } })
    await waitFor(() => filesStarted(dir) > 0, 30_000, 'the run to start its files')
    expect(probe(slotFile(q, 'slot-0')), 'during the run').toBe('held')
    const r = await run.done
    expect(r.code, r.output).toBe(0)
    expect(r.admits).toEqual([expect.objectContaining({ kind: 'vitest', slot: 'normal', specs: 2 })])
    expect(r.admits[0].watch).toBeUndefined()
    expect(r.holds).toHaveLength(1)
  }, 120_000)

  it('CONTROL: `vitest --watch` is not queued: no slot during its run, one watch row', async () => {
    const dir = freshQueueFixture({ opts })
    const q = join(dir, 'queue')
    const slots = anySlot(q)
    const w = start(dir, { bare: true, args: ['--watch', 'two/'], env: { DVT_SLEEP: '1500' } })
    await waitFor(() => intervals(dir).length === 2, 30_000, 'the watch run to end')
    await sleep(300)
    expect(await slots.stop(), 'a slot held during the watch run').toBe(false)
    await waitFor(() => watchRows(q).length === 1, 10_000, 'the watch run\'s row')
    expect(readAdmits(q, 0)).toEqual([expect.objectContaining({ kind: 'vitest', watch: true, unqueued: true, specs: 2 })])
    expect(readAdmits(q, 0)[0]!.slot).toBeUndefined()
    expect(readHolds(q, 0)).toEqual([])
    expect(w.output()).toContain('watch mode is not queued')
    expect(w.child.exitCode, 'the watcher is still running').toBeNull()
  }, 120_000)

  it('config `watch: true` in a shell with no TTY: capped at 2 workers and journaled like any watch run', async () => {
    const dir = freshQueueFixture({ opts, test: { watch: true, maxWorkers: 4 } })
    const q = join(dir, 'queue')
    const slots = anySlot(q)
    const w = start(dir, { bare: true, env: { DVT_SLEEP: '300' } })
    await waitFor(() => intervals(dir).length === 14, 60_000, 'the watch run to end')
    await sleep(300)
    expect(maxConcurrent(intervals(dir)), 'test files at once').toBeLessThanOrEqual(2)
    expect(await slots.stop(), 'a slot held during the watch run').toBe(false)
    await waitFor(() => watchRows(q).length === 1, 10_000, 'the watch run\'s row')
    expect(watchRows(q)[0]).toMatchObject({ unqueued: true, specs: 14 })
    expect(w.child.exitCode, 'the watcher is still running').toBeNull()
  }, 120_000)
})

describe('the cap on every watch run, also after a config restart; one row per run', () => {
  it('every run of 14 files runs at most 2 at once, before and after the restart, and each has its row', async () => {
    const dir = freshQueueFixture({ opts, test: { maxWorkers: 4 } })
    const q = join(dir, 'queue')
    const slots = anySlot(q)
    const w = start(dir, { watch: true, env: { DVT_SLEEP: '300' } })
    const runOf = async (what: string) => {
      const from = intervals(dir).length - (intervals(dir).length % 14)
      await waitFor(() => intervals(dir).length >= from + 14, 60_000, what)
      return intervals(dir).slice(from, from + 14)
    }
    const first = await runOf('the first run')
    expect(maxConcurrent(first), 'the first run').toBeLessThanOrEqual(2)
    await sleep(500)
    appendFileSync(join(dir, 'work.mjs'), '// edit\n')
    const rerun = await runOf('the rerun')
    expect(rerun).toHaveLength(14)
    expect(maxConcurrent(rerun), 'the rerun').toBeLessThanOrEqual(2)
    appendFileSync(join(dir, 'vitest.config.mjs'), '// edit\n')
    await waitFor(() => w.output().includes('Restarting due to config changes'), 30_000, 'the restart')
    // a restart may run the files again: wait until the restarted watcher is idle (whole runs
    // only, and no file ended for 1.5 s, twice)
    const until = Date.now() + 60_000
    for (let stable = 0; stable < 2; ) {
      if (Date.now() > until) throw new Error('timed out waiting for idle after the restart')
      const at = intervals(dir).length
      await sleep(1500)
      stable = at % 14 === 0 && intervals(dir).length === at ? stable + 1 : 0
    }
    const runs = intervals(dir).length / 14
    appendFileSync(join(dir, 'work.mjs'), '// edit\n')
    const after = await runOf('the rerun after the restart')
    expect(after).toHaveLength(14)
    expect(maxConcurrent(after), 'the rerun after the restart').toBeLessThanOrEqual(2)
    expect(await slots.stop(), 'a slot held by the watcher').toBe(false)
    // one row per run, each with its file count and how long it ran
    await waitFor(() => watchRows(q).length === runs + 1, 10_000, 'a row for each run')
    const all = watchRows(q)
    for (const r of all) expect(r).toMatchObject({ kind: 'vitest', unqueued: true, specs: 14 })
    // 14 files of 300 ms, 2 at once: each run took 2 s or more
    for (const r of all) expect(r.durationS as number).toBeGreaterThanOrEqual(2)
    expect(readHolds(q, 0)).toEqual([])
    expect(w.child.exitCode, 'the watcher is still running').toBeNull()
  }, 180_000)

  it('CONTROL: the same files in `vitest run` run more than 2 at once', async () => {
    const r = await runFixture(freshQueueFixture({ opts, test: { maxWorkers: 4 } }), { env: { DVT_SLEEP: '300' } })
    expect(r.code).toBe(0)
    expect(maxConcurrent(r.intervals)).toBeGreaterThan(2)
  }, 120_000)
})

describe('P2-2: a refused watch run does not end the watcher', () => {
  it('the watcher stays up, says why, writes one refused row, holds no slot, and the next save runs', async () => {
    const dir = freshQueueFixture({ opts, seam: true })
    const q = join(dir, 'queue')
    const slots = anySlot(q)
    const w = start(dir, { watch: true, args: ['two/'], env: { DVT_POLICY: 'refuse-second', DVT_SLEEP: '200' } })
    await waitFor(() => intervals(dir).length === 2, 30_000, 'the first watch run to end')
    await sleep(500)
    appendFileSync(join(dir, 'two', 'g1.test.mjs'), '// edit\n')
    await waitFor(() => w.output().includes('this run is refused — not this one'), 30_000, 'the refusal')
    await sleep(1500)
    expect(w.child.exitCode, `the watcher is still running\n${w.output()}`).toBeNull()
    expect(w.child.signalCode).toBeNull()
    expect(readAdmits(q, 0).filter((r) => r.refused === true)).toEqual([expect.objectContaining({ refusal: 'not this one', watch: true })])
    const before = filesStarted(dir)
    appendFileSync(join(dir, 'two', 'g1.test.mjs'), '// edit\n')
    await waitFor(() => filesStarted(dir) > before, 30_000, 'the next save to run')
    await waitFor(() => watchRows(q).filter((r) => r.refused !== true).length === 2, 10_000, 'its row')
    expect(await slots.stop(), 'a slot held by the watcher').toBe(false)
    expect(w.child.exitCode, 'the watcher is still running').toBeNull()
  }, 120_000)
})
