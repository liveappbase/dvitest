// Pins watch mode (cells 5b and 12): an idle watcher holds NO slot, so another run is admitted
// while it idles; a rerun admits again (and waits for a slot like any run); during its rerun it
// holds one. With isolate: false the slot is still free within 2 s of the run's end (cell 12).
// Cell 12 does NOT exercise a shared runner that stays alive between reruns: vitest 5.1 stops its
// runners at the end of a task when nothing else is queued, so with isolate: false no runner
// outlives the run here either. If a later vitest keeps one alive, the watch release (which waits
// for this run's worker stops) is not measured against it by this file. After a config-file edit, vitest restarts in
// the same process with the same Vitest object; the queue is added again, so the next rerun
// still admits and holds a slot (review P2-1).
import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { cleanupFixtures, filesStarted, freshQueueFixture, startFixture, type StartedRun } from './support/fixture.js'
import { holder, kill, killChildren, probe, slotFile, waitFor } from './support/queue.js'
import { readAdmits, readHolds } from '../src/queue/index.js'

afterEach(killChildren)
afterAll(cleanupFixtures)

const watching: StartedRun[] = []
afterEach(async () => {
  for (const w of watching.splice(0)) {
    if (w.child.exitCode === null && w.child.signalCode === null) w.child.kill('SIGKILL')
    await w.done
  }
})

function watch(dir: string, env: Record<string, string> = {}): StartedRun {
  const w = startFixture(dir, { watch: true, args: ['two/'], reporters: ['--reporter=default'], env, timeoutMs: 120_000 })
  watching.push(w)
  return w
}

describe('cell 5b: watch mode', () => {
  it('idle: no slot held, another run is admitted; a rerun admits again and holds during the rerun', async () => {
    const dir = freshQueueFixture({ opts: { queue: { budget: 1, pollMs: 50 } } })
    const q = join(dir, 'queue')
    const w = watch(dir, { DVT_SLEEP: '1500' })
    // the first run: 2 files, admitted on slot-0, released at its end
    await waitFor(() => readHolds(q, 0).length === 1, 30_000, 'the first run to end')
    expect(readAdmits(q, 0)).toHaveLength(1)
    expect(probe(slotFile(q, 'slot-0')), 'idle: slot-0 is free').toBe('free')
    expect(probe(slotFile(q, 'fast-0')), 'idle: fast-0 is not held').not.toBe('held')
    // another run is admitted while it idles: it takes slot-0 and fast-0
    const other = await holder('dvitest', q, { budget: 1, label: 'another run' })
    const otherFast = await holder('dvitest', q, { budget: 0, fast: true, label: 'another small run' })
    expect(other.answer.held).toBe(true)
    expect(otherFast.answer.held).toBe(true)
    // a rerun waits for a slot
    const before = filesStarted(dir)
    appendFileSync(join(dir, 'two', 'g1.test.mjs'), '// edit\n')
    await waitFor(() => w.output().includes('waiting for a slot'), 30_000, 'the rerun to wait')
    expect(filesStarted(dir), 'the rerun has not started its file').toBe(before)
    await kill(other)
    await waitFor(() => filesStarted(dir) > before, 30_000, 'the rerun to start')
    // CONTROL: during its rerun it holds slot-0
    expect(probe(slotFile(q, 'slot-0'))).toBe('held')
    await waitFor(() => readHolds(q, 0).length === 2, 30_000, 'the rerun to end')
    expect(readAdmits(q, 0)).toHaveLength(2)
    expect(readAdmits(q, 0)[1]).toMatchObject({ slot: 'normal', specs: 1 })
    expect(probe(slotFile(q, 'slot-0')), 'idle again: free').toBe('free')
  }, 120_000)
})

describe('P2-1: watch mode after a config-file edit', () => {
  it('the restarted watcher still admits: a new row for the rerun, and slot-0 held during it', async () => {
    const dir = freshQueueFixture({ opts: { queue: { budget: 1, pollMs: 50 } } })
    const q = join(dir, 'queue')
    const w = watch(dir, { DVT_SLEEP: '1500' })
    await waitFor(() => readHolds(q, 0).length === 1, 30_000, 'the first run to end')
    appendFileSync(join(dir, 'vitest.config.mjs'), '// edit\n')
    await waitFor(() => w.output().includes('Restarting due to config changes'), 30_000, 'the restart')
    // a restart may rerun the files; wait until the restarted watcher is idle
    await waitFor(() => readHolds(q, 0).length === readAdmits(q, 0).length && probe(slotFile(q, 'slot-0')) === 'free', 30_000, 'idle after the restart')
    await new Promise((r) => setTimeout(r, 1000))
    const rows = readAdmits(q, 0).length
    const before = filesStarted(dir)
    appendFileSync(join(dir, 'two', 'g1.test.mjs'), '// edit\n')
    await waitFor(() => filesStarted(dir) > before, 30_000, 'the rerun to start')
    expect(probe(slotFile(q, 'slot-0')), 'during the rerun after the restart').toBe('held')
    await waitFor(() => readAdmits(q, 0).length > rows, 30_000, 'a new admission row')
    const row = readAdmits(q, 0)[rows]!
    expect(row).toMatchObject({ slot: 'normal', specs: 1 })
    expect(row.late, 'not late: the restart is a new start').toBeUndefined()
    expect(w.output()).not.toContain('admitted late')
  }, 120_000)
})

// What this cell does NOT measure: a shared runner that stays alive between reruns. vitest 5.1
// stops its runners at task end when nothing is queued, so none stays alive here to wait for.
describe('cell 12: watch mode with isolate: false', () => {
  it('the slot is free within 2 s of the run end', async () => {
    const dir = freshQueueFixture({ opts: { queue: { budget: 1, pollMs: 50 } }, test: { isolate: false, maxWorkers: 1 } })
    const q = join(dir, 'queue')
    const w = watch(dir, { DVT_SLEEP: '1000' })
    // CONTROL: during the run it holds slot-0
    await waitFor(() => filesStarted(dir) > 0, 30_000, 'the run to start')
    expect(probe(slotFile(q, 'slot-0'))).toBe('held')
    await waitFor(() => filesStarted(dir) === 2, 30_000, 'the second file to start')
    const ivFile = join(dir, 'out.iv')
    await waitFor(() => {
      try {
        return readFileSync(ivFile, 'utf8').trim().split('\n').length === 2
      } catch {
        return false
      }
    }, 30_000, 'both files to end')
    const ended = Date.now()
    await waitFor(() => probe(slotFile(q, 'slot-0')) === 'free', 2000, 'slot-0 to be free within 2 s')
    expect(Date.now() - ended).toBeLessThan(2000)
    expect(w.child.exitCode, 'the watcher is still running').toBeNull()
  }, 120_000)
})
